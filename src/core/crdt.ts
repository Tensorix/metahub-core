import { assertWorkspaceWritable, assertUserEditAllowed } from "./sync/data-version.ts";
import { writeTx, type DbDriver } from "./driver.ts";
import { getNodeId } from "./node.ts";
import { nextHlc, observeHlcs, isSkewedHlc } from "./hlc.ts";
import { serializeDocBlocks } from "./blocks.ts";
import { randomSuffix } from "./ids.ts";
import { noteChange } from "./history-cache.ts";
import type { ColumnsOf } from "./sqlcols.ts";
import {
  filterExpiredIntentReceipts,
  intentReceiptCutoffHlc,
  INTENT_RECEIPT_DATASET,
  isExpiredIntentReceipt,
  pruneExpiredIntentReceipts,
} from "./intent-retention.ts";

// A single field assignment — the unit of replication. `value` is JSON-encoded
// (or null). `dataset`/`row_id`/`col` identify the CRDT register. `txn` groups
// the changes of one logical mutation (one save / one API call) so history can
// render them as a single revision; it replicates but plays no role in LWW.
export interface Change {
  hlc: string;
  node_id: string;
  dataset: string;
  row_id: string;
  col: string;
  value: string | null;
  txn?: string | null;
}

/** Oplog SELECT list, locked to the Change interface (also reused by history). */
export const CHANGE_COLS = ["hlc", "node_id", "dataset", "row_id", "col", "value", "txn"] as const;
const _changeCols: ColumnsOf<Change, typeof CHANGE_COLS> = CHANGE_COLS;
export const CHANGE_SELECT = CHANGE_COLS.join(", ");

// Current change group. Core mutations are synchronous and single-threaded, so
// a module-level slot (set around each public mutator via grouped()) is enough.
let currentTxn: string | null = null;

// Process-wide actor tag baked into every minted txn id (`ai/xxxxxxxx`,
// `ai/revert:xxxxxxxx`). Orthogonal to the kind label: the actor segment says
// WHO drove the mutation, the label says WHAT machinery wrote it. Core carries
// the tag as an opaque string — the CLI decides the value (e.g. "ai" when a
// non-TTY agent is driving), the UI decides how to render it. It replicates
// inside txn, so no schema or wire-format change is needed. Never set in
// server mode: the desktop sidecar runs startServer() without a TTY and would
// otherwise mis-attribute every WebUI write.
let currentActor: string | null = null;

/** Legal actor tag: a short lowercase slug without "/" or ":" (those delimit
 *  txn segments). Shared with the audit feed's actor filter. */
export const ACTOR_TAG_RE = /^[a-z0-9_-]{1,16}$/;

/**
 * Set the actor tag for all txns minted by this process from now on. Tags must
 * be short lowercase slugs without "/" or ":" (those delimit txn segments).
 */
export function setActorTag(tag: string | null): void {
  if (tag !== null && !ACTOR_TAG_RE.test(tag)) {
    throw new Error(`invalid actor tag: ${tag}`);
  }
  currentActor = tag;
}

/** Current process-wide actor tag (null = untagged / human). */
export function actorTag(): string | null {
  return currentActor;
}

// Optional node-id override for the next emits, same single-threaded-mutator
// assumption as currentTxn above. Used by edit-share write handlers so a write
// made through a public share is attributed to that share's synthetic "guest"
// node (see core/shares.ts, sync/share-serve.ts) instead of this host node —
// the edit then replicates to the owner's devices as a distinct author.
let currentNodeOverride: string | null = null;

/**
 * Run `fn` with every emit stamped with `node` as its node_id (and HLC node
 * segment) instead of the host node. INVARIANT: relies on core mutators being
 * synchronous (set/clear around one synchronous call) — do not make the wrapped
 * mutators async or the slot can leak across requests.
 */
export function withNodeId<T>(node: string | null, fn: () => T): T {
  const prev = currentNodeOverride;
  currentNodeOverride = node;
  try {
    return fn();
  } finally {
    currentNodeOverride = prev;
  }
}

/**
 * Run `fn` with all emits stamped with one shared txn id. Nested calls keep the
 * outermost group (a revert that calls updateDocument is ONE revision). `label`
 * prefixes the id ("repair:", "revert:") so history can classify the source,
 * and the process actor tag (if set) prefixes both as its own segment
 * ("ai/revert:xxxxxxxx") — see parseTxn() in history.ts for the grammar.
 */
export function withChangeGroup<T>(db: DbDriver, label: string | null, fn: (txn: string) => T): T {
  if (currentTxn !== null) return fn(currentTxn);
  currentTxn =
    (currentActor ? currentActor + "/" : "") + (label ? label + ":" : "") + randomSuffix(8);
  try {
    const txn = currentTxn;
    return writeTx(db, () => fn(txn));
  } finally {
    currentTxn = null;
  }
}

/**
 * Run `fn` with all emits stamped with an EXPLICIT, caller-supplied txn id (no
 * random suffix) — the deterministic sibling of withChangeGroup. A guest write
 * carries a client-minted intentId; stamping its ops with the GuestIntent
 * executor's guest-scoped txn key makes a retried submission idempotent instead
 * of double-creating. Same single-threaded-mutator invariant as
 * withNodeId/withChangeGroup — set/clear around one synchronous mutator call.
 * Nested inside its own group (createRecord's grouped()) the explicit id wins,
 * because withChangeGroup early-returns when a txn is already set.
 */
export function withTxnId<T>(db: DbDriver, txn: string, fn: () => T): T {
  const prev = currentTxn;
  currentTxn = txn;
  try {
    return writeTx(db, fn);
  } finally {
    currentTxn = prev;
  }
}

/** Wrap a mutator so its body runs inside one change group. */
export function grouped<D extends DbDriver, A extends unknown[], R>(
  fn: (db: D, ...args: A) => R,
  label: string | null = null,
): (db: D, ...args: A) => R {
  return (db, ...args) => withChangeGroup(db, label, () => fn(db, ...args));
}

// Domain tables addressable by id, with their write-allowed columns. `col` is
// interpolated into SQL, so it MUST be validated against these allowlists
// (changes can arrive from untrusted sync peers). Exported (read-only by
// convention) for the NOT_NULL_ZERO_COLS schema-parity test.
export const DOMAIN: Record<string, { table: string; cols: Set<string> }> = {
  databases: {
    table: "databases",
    cols: new Set(["name", "icon", "meta", "created_hlc", "__deleted"]),
  },
  properties: {
    table: "properties",
    cols: new Set(["database_id", "name", "type", "config", "position", "__deleted"]),
  },
  documents: {
    table: "documents",
    cols: new Set(["title", "body", "database_id", "parent_id", "created_hlc", "order_key", "__deleted"]),
  },
  doc_blocks: {
    table: "doc_blocks",
    cols: new Set(["doc_id", "text", "order_key", "blank_after", "__deleted"]),
  },
  sites: {
    table: "sites",
    cols: new Set(["name", "title", "created_hlc", "visibility", "spa", "public_grants", "__deleted"]),
  },
  site_channels: {
    table: "site_channels",
    cols: new Set([
      "site_id",
      "audience",
      "hosting",
      "controller_node_id",
      "target_ref",
      "canonical_url",
      "policy_json",
      "desired_state",
      "created_hlc",
      "__deleted",
    ]),
  },
  site_files: {
    table: "site_files",
    cols: new Set([
      "site_id",
      "path",
      "content_type",
      "encoding",
      "content",
      "created_hlc",
      "__deleted",
    ]),
  },
  // blob_policy designates the durable full-blob device(s); it replicates so
  // every node agrees on the anchor. blob_cache (incl. the local `pending` gate
  // that governs clearing) is node-local and deliberately absent — clearing is
  // decided purely locally, never synced. (The old synced blob_presence is gone.)
  blob_policy: {
    table: "blob_policy",
    cols: new Set(["full_nodes", "redundancy", "__deleted"]),
  },
  // nodes: the synced device roster (node.ts describeSelf / setNodeLabel).
  // System tier — replicated, never partitioned, hidden from the audit feed.
  nodes: {
    table: "nodes",
    cols: new Set(["label", "platform", "form", "app", "first_seen", "__deleted"]),
  },
};

// The `records` dataset is special: these cols hit the `records` table, any
// other col is a property cell (col == property id) folded into records.data JSON.
// Exported for the NOT_NULL_ZERO_COLS schema-parity test.
export const RECORD_META = new Set(["database_id", "created_hlc", "order_key", "__deleted"]);

/** Replicated registers that intentionally have no materialized state table.
 * They remain in the oplog/snapshots as protocol state; a protocol may impose
 * its own retention window at the replication boundary. */
export const OPLOG_ONLY_DATASETS: ReadonlySet<string> = new Set([
  INTENT_RECEIPT_DATASET,
]);

type SqlValue = string | number | null;

// Synced NOT NULL columns whose schema default is 0. A well-formed op never sets
// these to null, but a malformed/hostile winning register carrying null would hit
// the SQLite NOT NULL constraint and abort the WHOLE ingest transaction (cursor
// never advances → that peer's sync wedges, re-failing the same batch forever).
// materialize() coerces null → 0 (the column default) for these; ingest()'s
// per-change guard is the backstop for anything not enumerated here.
// Hand-maintained BUT test-pinned: crdt.test.ts derives the same set from
// PRAGMA table_info over the synced tables and asserts equality, so adding a
// NOT NULL DEFAULT 0 synced column without updating this set fails loudly
// instead of silently dropping that column's null registers as poison.
export const NOT_NULL_ZERO_COLS = new Set([
  "records:__deleted",
  "databases:__deleted",
  "properties:__deleted",
  "documents:__deleted",
  "doc_blocks:__deleted",
  "doc_blocks:blank_after",
  "sites:__deleted",
  "sites:spa",
  "site_channels:__deleted",
  "site_files:__deleted",
  "blob_policy:__deleted",
  "nodes:__deleted",
]);

/** Decode a register's JSON value for materialization, coalescing a null on a
 *  NOT NULL synced column to its 0 default (see NOT_NULL_ZERO_COLS). */
function decodeMaterializeValue(dataset: string, col: string, valueJson: string | null): unknown {
  if (valueJson !== null) return JSON.parse(valueJson);
  return NOT_NULL_ZERO_COLS.has(`${dataset}:${col}`) ? 0 : null;
}

function encodeScalar(val: unknown): SqlValue {
  if (val === null || val === undefined) return null;
  if (typeof val === "boolean") return val ? 1 : 0;
  if (typeof val === "number") return val;
  if (typeof val === "string") return val;
  return JSON.stringify(val);
}

function ensureRow(db: DbDriver, table: string, id: string): void {
  db.query(`INSERT OR IGNORE INTO ${table} (id) VALUES (?)`).run(id);
}

/** A doc is "block-managed" once it has any block row; blocks then own its body. */
export function isBlockManaged(db: DbDriver, docId: string): boolean {
  if (db.query("SELECT 1 FROM meta WHERE key=?").get(`sync_v2_managed:${docId}`)) return true;
  return (
    db.query("SELECT 1 AS x FROM doc_blocks WHERE doc_id = ? LIMIT 1").get(docId) !=
    null
  );
}

/** Rebuild a document's materialized body from its live blocks (ordered). */
function recomputeDocBody(db: DbDriver, docId: string): void {
  const rows = db
    .query(
      "SELECT text, blank_after FROM doc_blocks WHERE doc_id = ? AND __deleted = 0 ORDER BY order_key, id",
    )
    .all(docId) as { text: string | null; blank_after: number | null }[];
  ensureRow(db, "documents", docId);
  db.query("UPDATE documents SET body = ? WHERE id = ?").run(
    serializeDocBlocks(rows.map((r) => ({ text: r.text, blankAfter: r.blank_after ?? 0 }))),
    docId,
  );
}

function materialize(
  db: DbDriver,
  dataset: string,
  rowId: string,
  col: string,
  valueJson: string | null,
): void {
  if (OPLOG_ONLY_DATASETS.has(dataset)) return;

  if (dataset === "records") {
    if (RECORD_META.has(col)) {
      ensureRow(db, "records", rowId);
      const v = decodeMaterializeValue("records", col, valueJson);
      db.query(`UPDATE records SET "${col}" = ? WHERE id = ?`).run(
        encodeScalar(v),
        rowId,
      );
    } else {
      // Property cell -> a key in the record's JSON `data`. ensureRow first:
      // a cell write can arrive before database_id (out-of-order sync).
      ensureRow(db, "records", rowId);
      if (valueJson === null) {
        db.query(
          `UPDATE records SET data = json_remove(data, '$."' || ? || '"') WHERE id = ?`,
        ).run(col, rowId);
      } else {
        // json(?) embeds the value with its real JSON type (number/array/object),
        // not as a quoted string.
        db.query(
          `UPDATE records SET data = json_set(coalesce(data, '{}'), '$."' || ? || '"', json(?)) WHERE id = ?`,
        ).run(col, valueJson, rowId);
      }
    }
    return;
  }

  if (dataset === "databases" && col.startsWith("meta.")) {
    ensureRow(db, "databases", rowId);
    const key = col.slice(5);
    if (valueJson === null) {
      db.query(`UPDATE databases SET meta = json_remove(coalesce(meta, '{}'), '$."' || ? || '"') WHERE id = ?`).run(key, rowId);
    } else {
      db.query(`UPDATE databases SET meta = json_set(coalesce(meta, '{}'), '$."' || ? || '"', json(?)) WHERE id = ?`).run(key, valueJson, rowId);
    }
    return;
  }

  const d = DOMAIN[dataset];
  if (!d || !d.cols.has(col)) return; // unknown dataset/column -> ignore (forward-compat)

  // Legacy documents.body register is ignored once the doc is block-managed:
  // blocks are authoritative and recompute the body cache themselves.
  if (dataset === "documents" && col === "body" && isBlockManaged(db, rowId)) return;

  ensureRow(db, d.table, rowId);
  const v = decodeMaterializeValue(dataset, col, valueJson);
  db.query(`UPDATE ${d.table} SET "${col}" = ? WHERE id = ?`).run(
    encodeScalar(v),
    rowId,
  );

  // A block change re-derives its document's body cache. doc_id may not have
  // materialized yet (out-of-order sync) — the later doc_id write recomputes.
  if (dataset === "doc_blocks") {
    const blk = db
      .query("SELECT doc_id FROM doc_blocks WHERE id = ?")
      .get(rowId) as { doc_id: string | null } | null;
    if (blk?.doc_id) recomputeDocBody(db, blk.doc_id);
  }
}

/** Outcome of applying one change to the oplog. `inserted` reports whether the
 *  oplog actually gained a NEW row (false when we already had this exact change —
 *  the INSERT OR IGNORE was a no-op); it is the honest "did we receive new data"
 *  signal, distinct from `winner` (whether this change now wins its register and
 *  was materialized). Re-applying a change we already hold still returns
 *  `winner:true` if it's the current max-HLC, so callers that want progress (not
 *  re-materialization) must key off `inserted`. */
export interface ApplyResult {
  inserted: boolean;
  winner: boolean;
}

/**
 * Record a change in the oplog (idempotent) and, if it is the latest write for
 * its register, materialize it. Order-independent: convergence holds regardless
 * of the order changes are applied, because the winner is recomputed as the max
 * HLC over the full oplog for that register.
 */
function applyChangeInternal(db: DbDriver, c: Change, rematerializeKnown: boolean): ApplyResult {
  const inserted =
    db
      .query(
        "INSERT OR IGNORE INTO crdt_changes (hlc, node_id, dataset, row_id, col, value, txn) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(c.hlc, c.node_id, c.dataset, c.row_id, c.col, c.value, c.txn ?? null).changes > 0;

  // The ingest boundary only needs new rows; replaying known changes should
  // not repeat materialization and native bridge calls. Explicit applyChange
  // keeps re-materialization for upgrade/migration repair of retained oplogs.
  if (!inserted && !rematerializeKnown) return { inserted: false, winner: false };

  const cur = db
    .query(
      "SELECT MAX(hlc) AS h FROM crdt_changes WHERE dataset = ? AND row_id = ? AND col = ?",
    )
    .get(c.dataset, c.row_id, c.col) as { h: string | null };

  if (inserted) noteChange(db, c.dataset, c.row_id, c.col, c.value);
  if (cur.h !== c.hlc) return { inserted, winner: false }; // a newer write already wins
  try {
    materialize(db, c.dataset, c.row_id, c.col, c.value);
  } catch (e) {
    // Reject-don't-strand: a change that cannot materialize must not stay in the
    // oplog as the register's winner — changesAfterSeq would export it to peers
    // while our own table kept the old value (permanent cross-node divergence
    // that nothing repairs: integrity.ts never compares oplog vs state). If WE
    // just inserted it, delete it wholesale (seq gaps are already a fact —
    // compact.ts deletes superseded rows; readers scan rowid > cursor). If the
    // row pre-existed (a re-materialization of a change we already held and
    // already exported), leave the oplog untouched — deleting history the world
    // has seen would be worse than the stale cell. Known residue, accepted: the
    // ensureRow blank domain row (defaults only, no oplog backing).
    if (inserted) {
      db.query("DELETE FROM crdt_changes WHERE dataset = ? AND row_id = ? AND col = ? AND hlc = ?").run(
        c.dataset,
        c.row_id,
        c.col,
        c.hlc,
      );
    }
    throw e; // ingest counts it poisoned; a local emit() fails loudly and clean
  }
  return { inserted, winner: true };
}

/** Explicit application also re-materializes an already-known winning change.
 * Upgrade migrations use this to materialize newly understood datasets. */
export function applyChange(db: DbDriver, c: Change): ApplyResult {
  return applyChangeInternal(db, c, true);
}

/** Apply a local write: assign a fresh HLC, append to oplog, materialize. */
export function emit(
  db: DbDriver,
  dataset: string,
  rowId: string,
  col: string,
  value: unknown,
): Change {
  if (dataset === "nodes" && rowId === getNodeId(db)) assertWorkspaceWritable(db);
  else assertUserEditAllowed(db);
  const mint = (): Change => {
    const node = currentNodeOverride ?? getNodeId(db);
    const change: Change = {
      hlc: nextHlc(db, node),
      node_id: node,
      dataset,
      row_id: rowId,
      col,
      value: value === undefined ? null : JSON.stringify(value),
      txn: currentTxn,
    };
    if (db.query("SELECT 1 FROM meta WHERE key='sync_v2_generation'").get()) {
      const baseline = db.query("SELECT MAX(hlc) AS h FROM crdt_changes WHERE dataset=? AND row_id=? AND col=?").get(dataset,rowId,dataset === "doc_blocks" && col === "__deleted" && value === 1 ? "text" : col) as { h: string | null };
      db.query("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)").run(`sync_v2_base:${change.hlc}:${dataset}:${rowId}:${col}`, JSON.stringify(baseline.h));
    }
    applyChange(db, change);
    return change;
  };
  return currentTxn !== null ? mint() : writeTx(db, mint);
}

/** Apply multiple local field writes to the same row. */
export function emitFields(
  db: DbDriver,
  dataset: string,
  rowId: string,
  fields: Record<string, unknown>,
): Change[] {
  const out: Change[] = [];
  for (const [col, value] of Object.entries(fields)) {
    out.push(emit(db, dataset, rowId, col, value));
  }
  return out;
}

/** Apply remote changes from a sync peer (advances clock, then merges). Returns
 *  the number of changes that were NEW to our oplog (rows actually inserted) —
 *  the honest "received" count. Re-ingesting data we already hold returns 0, so
 *  this is a reliable progress signal for the auto-sync backoff (a round that
 *  only re-reads known data must not count as activity). */
export interface IngestResult {
  received: number;
  /** Changes refused for claiming a time > HLC_MAX_SKEW_MS in the future, by author node. */
  skewed: Record<string, number>;
  poisoned?: number;
}

export function ingest(
  db: DbDriver,
  changes: Change[],
  opts: { now?: number } = {},
): number {
  return ingestDetailed(db, changes, opts).received;
}

export function ingestDetailed(
  db: DbDriver,
  changes: Change[],
  opts: { now?: number } = {},
): IngestResult {
  assertWorkspaceWritable(db);
  const now = opts.now ?? Date.now();
  pruneExpiredIntentReceipts(db, now);
  const node = getNodeId(db);
  let received = 0;
  let poisoned = 0;
  const skewed: Record<string, number> = {};
  const tx = () => {
    const observed: string[] = [];
    for (const c of changes) {
      if (isExpiredIntentReceipt(c, now)) continue;
      if (isSkewedHlc(c.hlc, now)) {
        skewed[c.node_id] = (skewed[c.node_id] ?? 0) + 1;
        continue;
      }
      observed.push(c.hlc);
      // Isolate a poison change (e.g. a malformed register that trips a NOT NULL
      // or other SQLite constraint) to that one change instead of aborting the
      // whole batch: SQLite's default ABORT rolls back only the failed statement,
      // so the transaction stays usable and the cursor still advances. Fail
      // loudly (logged + counted) — never silently.
      try {
        if (applyChangeInternal(db, c, false).inserted) received++;
      } catch (e) {
        // Advance past only recognized invalid data. Unexpected driver/native
        // failures must roll back the batch so a caller cannot acknowledge it.
        const message = e instanceof Error ? e.message : String(e);
        const invalidJson = e instanceof SyntaxError;
        const invalidConstraint = /(?:NOT NULL|UNIQUE|CHECK|FOREIGN KEY) constraint failed(?:[: ]|$)|datatype mismatch|malformed JSON|JSON path error near/i.test(message);
        if (!invalidJson && !invalidConstraint) throw e;
        poisoned++;
        console.error(
          `[ingest] skipped a change that failed to apply (dataset=${c.dataset} col=${c.col} row=${c.row_id}): ${(e as Error).message}`,
        );
      }
    }
    if (observed.length) observeHlcs(db, node, observed, now);
  };
  writeTx(db, tx);
  if (poisoned) console.error(`[ingest] ${poisoned} change(s) skipped this batch (see above)`);
  for (const [n, k] of Object.entries(skewed))
    console.error(`[ingest] refused ${k} change(s) from node ${n}: stamped more than 5 min in the future (that device should run mh repair --clock)`);
  return { received, skewed, ...(poisoned ? { poisoned } : {}) };
}

/** All oplog changes with HLC strictly greater than `since` (test/debug helper). */
export function changesSince(
  db: DbDriver,
  since: string,
  opts: { now?: number } = {},
): Change[] {
  const rows = db
    .query(`SELECT ${CHANGE_SELECT} FROM crdt_changes WHERE hlc > ? ORDER BY hlc`)
    .all(since) as Change[];
  return filterExpiredIntentReceipts(rows, opts.now ?? Date.now());
}

export interface ChangeBatch {
  changes: Change[];
  cursor: number;
}

export interface ChangesAfterOpts {
  /** Max rows to return — pagination for large pulls (initial hydration). */
  limit?: number;
  /** Datasets to omit (partial replicas, e.g. a phone skipping site_files). */
  excludeDatasets?: string[];
  /**
   * Return only changes this node produced itself. Storage-sync (see
   * sync/storage.ts) publishes each node's own ops under its own bucket prefix,
   * so it must not re-upload ops it merely ingested from peers. The cursor still
   * advances over the filtered-out rows (high-water on exhaustion), so ingested
   * ops are skipped once, not rescanned every round.
   */
  onlyNode?: string;
  /** Test hook and receipt-retention reference time. */
  now?: number;
}

/**
 * Changes inserted after `seq` (a local rowid), in insertion order, plus the
 * new high-water cursor. Used for replication: insertion order never skips a
 * change even when clocks are skewed.
 *
 * With `limit`, the cursor stops at the last returned row so the next pull
 * resumes there; when the scan is exhausted (fewer rows than the limit, or no
 * limit) the cursor jumps to the table's high-water rowid so excluded-dataset
 * tails aren't rescanned every round.
 */
export function changesAfterSeq(
  db: DbDriver,
  seq: number,
  opts: ChangesAfterOpts = {},
): ChangeBatch {
  const exclude = opts.excludeDatasets ?? [];
  const clauses = ["rowid > ?"];
  const params: (string | number)[] = [seq];
  if (exclude.length) {
    clauses.push(`dataset NOT IN (${exclude.map(() => "?").join(", ")})`);
    params.push(...exclude);
  }
  if (opts.onlyNode != null) {
    clauses.push("node_id = ?");
    params.push(opts.onlyNode);
  }
  clauses.push("(dataset != ? OR hlc >= ?)");
  params.push(
    INTENT_RECEIPT_DATASET,
    intentReceiptCutoffHlc(opts.now ?? Date.now()),
  );
  const where = clauses.join(" AND ");
  const limitSql = opts.limit != null && opts.limit > 0 ? ` LIMIT ${Math.floor(opts.limit)}` : "";
  const rows = db
    .query(
      `SELECT rowid AS seq, ${CHANGE_SELECT} FROM crdt_changes WHERE ${where} ORDER BY rowid${limitSql}`,
    )
    .all(...params) as (Change & { seq: number })[];

  const exhausted = opts.limit == null || opts.limit <= 0 || rows.length < opts.limit;
  let cursor: number;
  if (exhausted) {
    // High-water on exhaustion. crdt_changes.seq is an AUTOINCREMENT PK (rowid
    // alias), stable across VACUUM and never reused, so MAX(rowid) no longer
    // drops below a cursor a client already holds — the Math.max is now just a
    // defensive floor (was load-bearing before the seq migration, see
    // migrateCrdtChangesSeq).
    const top = db.query("SELECT MAX(rowid) AS m FROM crdt_changes").get() as { m: number | null };
    cursor = Math.max(seq, top.m ?? seq);
  } else {
    cursor = rows[rows.length - 1]!.seq;
  }
  return { changes: rows.map(({ seq: _seq, ...c }) => c), cursor };
}
