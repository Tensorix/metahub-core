import { readReplicaGeneration } from "./sync/retention-protocol.ts";
import { isBlockManaged } from "./crdt.ts";
import type { DbDriver } from "./driver.ts";
import { newId } from "./ids.ts";
import { emit, grouped } from "./crdt.ts";
import { parseDocBlocks, serializeDocBlocks, reconcile, type DocBlock } from "./blocks.ts";
import { keyBetween, keysBetween } from "./fracdex.ts";
import { MhError } from "./errors.ts";
import type { ColumnsOf } from "./sqlcols.ts";

export interface DocumentRow {
  id: string;
  title: string;
  body: string | null;
  database_id: string | null;
  parent_id: string | null;
  created_hlc: string;
  order_key: string | null;
}

export type DocumentSummary = Omit<DocumentRow, "body">;

export const DOCUMENT_COLS = [
  "id", "title", "body", "database_id", "parent_id", "created_hlc", "order_key",
] as const;
const _documentCols: ColumnsOf<DocumentRow, typeof DOCUMENT_COLS> = DOCUMENT_COLS;
const DOCUMENT_SELECT = DOCUMENT_COLS.join(", ");

const DOC_SUMMARY_COLS = [
  "id", "title", "database_id", "parent_id", "created_hlc", "order_key",
] as const;
const _docSummaryCols: ColumnsOf<DocumentSummary, typeof DOC_SUMMARY_COLS> = DOC_SUMMARY_COLS;
const DOC_SUMMARY_SELECT = DOC_SUMMARY_COLS.join(", ");

interface BlockRow {
  id: string;
  text: string;
  order_key: string;
  blank_after: number;
}

// ---- block helpers ---------------------------------------------------------

function liveBlocks(db: DbDriver, docId: string): BlockRow[] {
  return db
    .query(
      "SELECT id, text, order_key, blank_after FROM doc_blocks WHERE doc_id = ? AND __deleted = 0 ORDER BY order_key, id",
    )
    .all(docId) as BlockRow[];
}

function makeBlockId(text: string): string {
  return newId("blk", text.split("\n", 1)[0] ?? "");
}

/** Emit a new block's fields; text last so the final body recompute is complete.
 *  blank_after is only emitted when non-zero (0 is the column default). */
function emitBlock(
  db: DbDriver,
  docId: string,
  fields: { text: string; order_key: string; blankAfter: number },
): void {
  const id = makeBlockId(fields.text);
  emit(db, "doc_blocks", id, "doc_id", docId);
  emit(db, "doc_blocks", id, "order_key", fields.order_key);
  if (fields.blankAfter) emit(db, "doc_blocks", id, "blank_after", fields.blankAfter);
  emit(db, "doc_blocks", id, "text", fields.text);
}

function insertBlocks(
  db: DbDriver,
  docId: string,
  blocks: readonly DocBlock[],
  after: string | null,
  before: string | null,
): void {
  const keys = keysBetween(after, before, blocks.length);
  blocks.forEach((b, i) =>
    emitBlock(db, docId, { text: b.text, order_key: keys[i]!, blankAfter: b.blankAfter }),
  );
}

/** Lazily migrate a legacy body-only document into blocks (idempotent). */
function ensureBlocks(db: DbDriver, docId: string): void {
  if (isBlockManaged(db, docId))
    return;
  const row = db.query("SELECT body FROM documents WHERE id = ?").get(docId) as
    | { body: string | null }
    | null;
  const blocks = parseDocBlocks(row?.body ?? "");
  if (blocks.length) insertBlocks(db, docId, blocks, null, null);
}

/** Diff a full new body against current blocks; keep unchanged, delete/insert the rest. */
function reconcileBody(db: DbDriver, docId: string, body: string, preserveReplacements = !!readReplicaGeneration(db)): void {
  const old = liveBlocks(db, docId);
  const next = parseDocBlocks(body);
  const plan = reconcile(
    old.map((b) => b.text),
    next.map((b) => b.text),
    { preserveReplacements },
  );

  for (const oi of plan.deleted) emit(db, "doc_blocks", old[oi]!.id, "__deleted", 1);

  const { items } = plan;
  let i = 0;
  while (i < items.length) {
    const it = items[i]!;
    if ("keep" in it) {
      // Reused identity: write only fields which actually changed.
      const oldB = old[it.keep]!;
      if (oldB.text !== next[i]!.text) emit(db, "doc_blocks", oldB.id, "text", next[i]!.text);
      const want = next[i]!.blankAfter;
      if ((oldB.blank_after ?? 0) !== want) emit(db, "doc_blocks", oldB.id, "blank_after", want);
      i++;
      continue;
    }
    let j = i;
    while (j < items.length && "insert" in items[j]!) j++;
    const left = i > 0 ? old[(items[i - 1] as { keep: number }).keep]!.order_key : null;
    const right = j < items.length ? old[(items[j] as { keep: number }).keep]!.order_key : null;
    insertBlocks(db, docId, next.slice(i, j), left, right);
    i = j;
  }
}

/** Max HLC over a document's own register and all its blocks — a read/edit token. */
export function documentVersion(db: DbDriver, id: string): string {
  const row = db
    .query(
      `SELECT MAX(hlc) AS h FROM crdt_changes
       WHERE (dataset = 'documents' AND row_id = ?)
          OR (dataset = 'doc_blocks' AND row_id IN (SELECT id FROM doc_blocks WHERE doc_id = ?))`,
    )
    .get(id, id) as { h: string | null };
  const baseline = db.query("SELECT value FROM meta WHERE key=?").get(`sync_v2_doc_version:${id}`) as { value: string } | null;
  return (baseline?.value ?? "") > (row.h ?? "") ? baseline!.value : row.h ?? "";
}

// ---- public API ------------------------------------------------------------

export const createDocument = grouped(function createDocument(
  db: DbDriver,
  opts: { title: string; body?: string; database_id?: string; parent_id?: string },
): DocumentRow {
  const id = newId("doc", opts.title);
  const first = emit(db, "documents", id, "title", opts.title);
  emit(db, "documents", id, "created_hlc", first.hlc);
  if (opts.database_id !== undefined) emit(db, "documents", id, "database_id", opts.database_id);
  if (opts.parent_id !== undefined) emit(db, "documents", id, "parent_id", opts.parent_id);
  placeInSiblings(db, id, opts.parent_id ?? null, { createdHlc: first.hlc });
  if (opts.body !== undefined) {
    const blocks = parseDocBlocks(opts.body);
    if (blocks.length) insertBlocks(db, id, blocks, null, null);
  }
  return getDocument(db, id)!;
});

export function getDocument(db: DbDriver, id: string): DocumentRow | null {
  return db
    .query(`SELECT ${DOCUMENT_SELECT} FROM documents WHERE id = ? AND __deleted = 0`)
    .get(id) as DocumentRow | null;
}

/** Display order among siblings: explicit order_key first, NULLs fall back to
 *  creation time so an un-backfilled tree still renders in its historical order. */
const ORDER_BY = "ORDER BY order_key IS NULL, order_key, created_hlc, id";

export function listDocuments(
  db: DbDriver,
  opts: { database_id?: string; parent_id?: string } = {},
): DocumentSummary[] {
  const cols = `SELECT ${DOC_SUMMARY_SELECT} FROM documents WHERE __deleted = 0`;
  if (opts.parent_id !== undefined)
    return db
      .query(`${cols} AND parent_id = ? ${ORDER_BY}`)
      .all(opts.parent_id) as DocumentSummary[];
  if (opts.database_id)
    return db
      .query(`${cols} AND database_id = ? ${ORDER_BY}`)
      .all(opts.database_id) as DocumentSummary[];
  return db.query(`${cols} ${ORDER_BY}`).all() as DocumentSummary[];
}

/** docId → non-empty title for every live document — the shared lookup for
 *  rendering doc-cell values readably (CSV export, CLI pretty output).
 *  Documents with an empty title are omitted so consumers fall back to the raw
 *  id — the only form that round-trips for them anyway (mirrors
 *  records.recordTitleMap). */
export function documentTitleMap(db: DbDriver): Map<string, string> {
  const map = new Map<string, string>();
  const rows = db
    .query("SELECT id, title FROM documents WHERE __deleted = 0")
    .all() as { id: string; title: string | null }[];
  for (const r of rows) if (r.title) map.set(r.id, String(r.title));
  return map;
}

// ---- sibling ordering (fractional index scoped per parent_id) --------------

interface SiblingRow {
  id: string;
  order_key: string | null;
}

/** WHERE fragment + args selecting siblings under `parentId` (null = top level). */
function siblingWhere(parentId: string | null): { clause: string; args: string[] } {
  return parentId === null
    ? { clause: "parent_id IS NULL", args: [] }
    : { clause: "parent_id = ?", args: [parentId] };
}

function canEmitOrderKeys(db: DbDriver): boolean {
  return tableExists(db, "meta") && tableExists(db, "crdt_changes");
}

function tableExists(db: DbDriver, table: string): boolean {
  return (
    db
      .query("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table) != null
  );
}

function siblingBoundaryKey(
  db: DbDriver,
  parentId: string | null,
  edge: "first" | "last",
  excludeId?: string,
): string | null {
  const w = siblingWhere(parentId);
  const exclude = excludeId ? " AND id <> ?" : "";
  const row = db
    .query(
      `SELECT order_key FROM documents WHERE ${w.clause}${exclude}
       AND __deleted = 0 AND order_key IS NOT NULL
       ORDER BY order_key ${edge === "first" ? "ASC" : "DESC"} LIMIT 1`,
    )
    .get(...w.args, ...(excludeId ? [excludeId] : [])) as { order_key: string | null } | null;
  return row?.order_key ?? null;
}

function orderedSiblings(db: DbDriver, parentId: string | null): SiblingRow[] {
  const w = siblingWhere(parentId);
  return db
    .query(`SELECT id, order_key FROM documents WHERE ${w.clause} AND __deleted = 0 ${ORDER_BY}`)
    .all(...w.args) as SiblingRow[];
}

/** Re-space every sibling's key evenly — escape hatch when fractional keys collide. */
function rebalanceSiblings(db: DbDriver, parentId: string | null): void {
  const rows = orderedSiblings(db, parentId);
  const keys = keysBetween(null, null, rows.length);
  rows.forEach((row, i) => {
    if (row.order_key !== keys[i]) emit(db, "documents", row.id, "order_key", keys[i]!);
  });
}

/** Assign keys to siblings that still lack one, appending in creation order. */
function backfillSiblings(db: DbDriver, parentId: string | null): void {
  const emitChange = canEmitOrderKeys(db);
  const w = siblingWhere(parentId);
  const missing = db
    .query(
      `SELECT id FROM documents WHERE ${w.clause} AND __deleted = 0 AND order_key IS NULL
       ORDER BY created_hlc, id`,
    )
    .all(...w.args) as { id: string }[];
  if (!missing.length) return;
  const keys = keysBetween(siblingBoundaryKey(db, parentId, "last"), null, missing.length);
  missing.forEach((row, i) => {
    if (emitChange) emit(db, "documents", row.id, "order_key", keys[i]!);
    else db.query("UPDATE documents SET order_key = ? WHERE id = ?").run(keys[i]!, row.id);
  });
}

/** Backfill order_key for every parent group that has un-keyed live documents. */
export const backfillDocumentOrderKeys = grouped(function backfillDocumentOrderKeys(
  db: DbDriver,
): void {
  const parents = db
    .query("SELECT DISTINCT parent_id FROM documents WHERE __deleted = 0 AND order_key IS NULL")
    .all() as { parent_id: string | null }[];
  for (const p of parents) backfillSiblings(db, p.parent_id);
});

/** Give offline creates distinct, newest-first fractional keys even when both
 *  replicas see the same first sibling. Inverted hex bytes reverse HLC order;
 *  a terminator above 'f' reverses prefix order and keeps the last digit nonzero. */
function newDocumentOrderKey(createdHlc: string, firstKey: string | null): string {
  const bytes = new TextEncoder().encode(createdHlc);
  const clockKey = Array.from(bytes, byte => (255 - byte).toString(16).padStart(2, "0")).join("") + "z";
  if (!firstKey) return clockKey;
  // A manual move may have placed the head before the usual clock keys.
  // Reuse its leading zeros, adding one only when needed to sort before it.
  const prefix = firstKey.match(/^0*/)![0];
  const key = prefix + clockKey;
  return key < firstKey ? key : "0" + key;
}

/**
 * Place `id` under `parentId` at the given position — the single point where a
 * document's parent_id and order_key are kept consistent (reparent always
 * implies a new sibling scope). No `anchor` appends to the end of the group.
 */
function placeInSiblings(
  db: DbDriver,
  id: string,
  parentId: string | null,
  anchor?: { createdHlc: string } | { targetId: string; where: "before" | "after" },
): void {
  // Walk the prospective ancestor chain; reaching `id` would form a cycle and
  // make the tree unrenderable. Guarded here so every caller is protected.
  let cur: string | null | undefined = parentId;
  while (cur) {
    if (cur === id) throw new MhError("invalid_input", `cannot set parent_id: would create a cycle (${id})`);
    cur = getDocument(db, cur)?.parent_id ?? null;
  }

  const current = getDocument(db, id);
  if (current && (current.parent_id ?? null) !== parentId)
    emit(db, "documents", id, "parent_id", parentId);

  let key: string;
  if (!anchor) {
    key = keyBetween(siblingBoundaryKey(db, parentId, "last", id), null);
  } else if ("createdHlc" in anchor) {
    key = newDocumentOrderKey(anchor.createdHlc, siblingBoundaryKey(db, parentId, "first", id));
  } else {
    backfillSiblings(db, parentId); // ensure neighbors carry comparable keys
    const neighbors = (): [string | null, string | null] => {
      const rows = orderedSiblings(db, parentId).filter((r) => r.id !== id);
      const to = rows.findIndex((r) => r.id === anchor.targetId);
      if (to < 0) throw new MhError("not_found", `no such target document: ${anchor.targetId}`);
      return anchor.where === "before"
        ? [rows[to - 1]?.order_key ?? null, rows[to]!.order_key]
        : [rows[to]!.order_key, rows[to + 1]?.order_key ?? null];
    };
    let [left, right] = neighbors();
    if (left !== null && right !== null && left >= right) {
      rebalanceSiblings(db, parentId);
      [left, right] = neighbors();
    }
    key = keyBetween(left, right);
  }
  emit(db, "documents", id, "order_key", key);
}

/**
 * Move a document next to / into another, atomically updating both its parent
 * and its order_key. `into` nests it as the last child of `targetId`;
 * `before`/`after` re-orders (and reparents if needed) among the target's siblings.
 */
export const moveDocument = grouped(function moveDocument(
  db: DbDriver,
  id: string,
  targetId: string,
  where: "before" | "after" | "into",
): DocumentRow {
  const src = getDocument(db, id);
  if (!src) throw new MhError("not_found", `no such document: ${id}`);
  if (id === targetId) return src;
  const target = getDocument(db, targetId);
  if (!target) throw new MhError("not_found", `no such target document: ${targetId}`);

  if (where === "into") placeInSiblings(db, id, targetId);
  else placeInSiblings(db, id, target.parent_id, { targetId, where });
  return getDocument(db, id)!;
});

/**
 * Copy a document — title, every block (verbatim, with fresh block ids so the
 * copy edits independently) and its `database_id`/`parent_id`. The copy lands
 * right after its source in the same sibling scope. Blocks are cloned at the
 * block level (not via a markdown round-trip) so empty list items / blank-line
 * runs survive losslessly. `title`/`parentId` override the defaults; the locale
 * "copy" suffix is the caller's job. `created_hlc` is the copy's own birth time.
 */
export const duplicateDocument = grouped(function duplicateDocument(
  db: DbDriver,
  id: string,
  opts: { title?: string; parentId?: string | null } = {},
): DocumentRow {
  const src = getDocument(db, id);
  if (!src) throw new MhError("not_found", `no such document: ${id}`);
  ensureBlocks(db, id);
  const blocks = liveBlocks(db, id);
  const parentId = opts.parentId !== undefined ? opts.parentId : src.parent_id;
  const dup = createDocument(db, {
    title: opts.title ?? src.title,
    database_id: src.database_id ?? undefined,
    parent_id: parentId ?? undefined,
  });
  if (blocks.length)
    insertBlocks(
      db,
      dup.id,
      blocks.map((b) => ({ text: b.text, blankAfter: b.blank_after })),
      null,
      null,
    );
  // Sit the copy right after its source when they share a sibling scope.
  if (parentId === src.parent_id) moveDocument(db, dup.id, src.id, "after");
  return getDocument(db, dup.id)!;
});

export const updateDocument = grouped(function updateDocument(
  db: DbDriver,
  id: string,
  fields: { title?: string; body?: string; database_id?: string; parent_id?: string | null },
  // Versioned full saves reuse reliable one-to-one identities in v2.
  // Unversioned legacy callers retain conservative replacement behavior.
  opts: { ifMatch?: string; preserveBlockIdentity?: boolean } = {},
): DocumentRow {
  if (opts.preserveBlockIdentity && opts.ifMatch === undefined)
    throw new MhError("invalid_input", "stable block edits require ifMatch");
  const doc = getDocument(db, id);
  if (!doc) throw new MhError("not_found", `no such document: ${id}`);
  // Same staleness backstop as editDocument: a version from documentVersion()
  // rejects the write if the doc changed since the caller read it.
  if (opts.ifMatch !== undefined && documentVersion(db, id) !== opts.ifMatch)
    throw new MhError("stale", `stale: document changed since ${opts.ifMatch}; re-read first`);
  // Only emit registers that actually change. Editors send the full field set
  // on every autosave; re-asserting an unchanged value would bloat the oplog
  // AND advance the register's HLC, letting a no-op save on one device beat a
  // real concurrent edit from another in the LWW merge.
  if (fields.title !== undefined && fields.title !== (doc.title ?? ""))
    emit(db, "documents", id, "title", fields.title);
  if (fields.database_id !== undefined && fields.database_id !== (doc.database_id ?? null))
    emit(db, "documents", id, "database_id", fields.database_id);
  if (fields.parent_id !== undefined) {
    // Reparenting moves the document into a new sibling scope, so its order_key
    // must be reassigned too — placeInSiblings keeps both consistent (and guards
    // against cycles) for every caller: CLI, WebUI, sync. Only act on a real
    // change so a no-op PATCH doesn't silently jump the document to the end.
    const next = fields.parent_id ?? null;
    if ((getDocument(db, id)!.parent_id ?? null) !== next) placeInSiblings(db, id, next);
  }
  if (fields.body !== undefined) {
    ensureBlocks(db, id);
    reconcileBody(db, id, fields.body, opts.preserveBlockIdentity ?? (opts.ifMatch !== undefined && !!readReplicaGeneration(db)));
  }
  return getDocument(db, id)!;
});

export interface EditDocResult {
  id: string;
  changed: boolean;
  replaced: number;
  version: string;
}

/**
 * Anchored find/replace, like the Edit tool. `old` must occur exactly once
 * (or pass `replaceAll`); supplying it is the read-before-edit guarantee — you
 * cannot author it without current content, and drift surfaces as "not found".
 * `ifMatch` is an optional staleness backstop (a version from documentVersion).
 */
export const editDocument = grouped(function editDocument(
  db: DbDriver,
  id: string,
  opts: { old: string; new: string; replaceAll?: boolean; ifMatch?: string },
): EditDocResult {
  if (!getDocument(db, id)) throw new MhError("not_found", `no such document: ${id}`);
  if (opts.ifMatch !== undefined && documentVersion(db, id) !== opts.ifMatch)
    throw new MhError("stale", `stale: document changed since ${opts.ifMatch}; re-read first`);
  if (opts.old === "") throw new MhError("invalid_input", "--old must not be empty");

  ensureBlocks(db, id);
  const blocks = liveBlocks(db, id);
  const body = serializeDocBlocks(blocks.map((b) => ({ text: b.text, blankAfter: b.blank_after })));
  const count = countOccurrences(body, opts.old);
  if (count === 0) throw new MhError("invalid_input", `anchor not found: no match for --old`);
  if (count > 1 && !opts.replaceAll)
    throw new MhError(
      "ambiguous",
      `${count} matches for --old; add surrounding context or use --replace-all`,
    );

  // Function replacer → the new text is written verbatim; a string replacement
  // would expand `$&`/`$$`/`` $` ``/`$'` in the user's value.
  const newBody = opts.replaceAll
    ? body.replaceAll(opts.old, () => opts.new)
    : body.replace(opts.old, () => opts.new);
  reconcileBody(db, id, newBody);
  return { id, changed: newBody !== body, replaced: opts.replaceAll ? count : 1, version: documentVersion(db, id) };
});

/** One anchored find/replace within a batch; `new`/`replaceAll` default like the single-pair form. */
export interface EditPair {
  old: string;
  new?: string;
  replaceAll?: boolean;
}

/**
 * Apply several anchored find/replaces in one single-versioned pass — the batch
 * form of {@link editDocument}. Pairs fold left-to-right over the evolving body
 * (a later `old` can match an earlier `new`), EVERY pair is validated before
 * anything is written (validate-all-before-write), so any failing pair (empty/
 * missing/ambiguous anchor) aborts with the document untouched. The writes then
 * land in one oplog change-group (one revision, one version bump). `ifMatch` is
 * checked once up front, so callers need only a single `doc read` for N deltas.
 * NB: "one pass" here is validate-before-write + single-version, NOT a DB
 * transaction — like every `grouped` mutator, there is no cross-process lock or
 * rollback; concurrent writers reconcile via the block-level CRDT / LWW.
 */
export const editDocumentBatch = grouped(function editDocumentBatch(
  db: DbDriver,
  id: string,
  opts: { edits: EditPair[]; ifMatch?: string },
): EditDocResult {
  if (!getDocument(db, id)) throw new MhError("not_found", `no such document: ${id}`);
  if (opts.edits.length === 0) throw new MhError("invalid_input", "no edits given");
  if (opts.ifMatch !== undefined && documentVersion(db, id) !== opts.ifMatch)
    throw new MhError("stale", `stale: document changed since ${opts.ifMatch}; re-read first`);

  ensureBlocks(db, id);
  const orig = serializeDocBlocks(
    liveBlocks(db, id).map((b) => ({ text: b.text, blankAfter: b.blank_after })),
  );

  // Validate + fold every pair over the evolving string first; any throw here
  // happens before the single reconcileBody below, so a bad pair leaves the doc
  // untouched (no emit) — atomicity without a rollback.
  let body = orig;
  let total = 0;
  opts.edits.forEach((e, i) => {
    if (e.old === "") throw new MhError("invalid_input", `edit[${i}]: old must not be empty`);
    const count = countOccurrences(body, e.old);
    if (count === 0) throw new MhError("invalid_input", `edit[${i}]: anchor not found: no match for old`);
    if (count > 1 && !e.replaceAll)
      throw new MhError(
        "ambiguous",
        `edit[${i}]: ${count} matches for old; add surrounding context or set replaceAll`,
      );
    const repl = e.new ?? "";
    // Function replacer → `repl` is written verbatim (no `$&`/`$$` expansion).
    body = e.replaceAll ? body.replaceAll(e.old, () => repl) : body.replace(e.old, () => repl);
    total += e.replaceAll ? count : 1;
  });

  if (body !== orig) reconcileBody(db, id, body);
  return { id, changed: body !== orig, replaced: total, version: documentVersion(db, id) };
});

export const appendDocument = grouped(function appendDocument(
  db: DbDriver,
  id: string,
  body: string,
): EditDocResult {
  if (!getDocument(db, id)) throw new MhError("not_found", `no such document: ${id}`);
  ensureBlocks(db, id);
  const next = parseDocBlocks(body);
  if (next.length) {
    const blocks = liveBlocks(db, id);
    const last = blocks.length ? blocks[blocks.length - 1]!.order_key : null;
    insertBlocks(db, id, next, last, null);
  }
  return { id, changed: next.length > 0, replaced: next.length, version: documentVersion(db, id) };
});

export const prependDocument = grouped(function prependDocument(
  db: DbDriver,
  id: string,
  body: string,
): EditDocResult {
  if (!getDocument(db, id)) throw new MhError("not_found", `no such document: ${id}`);
  ensureBlocks(db, id);
  const next = parseDocBlocks(body);
  if (next.length) {
    const blocks = liveBlocks(db, id);
    const first = blocks.length ? blocks[0]!.order_key : null;
    insertBlocks(db, id, next, null, first);
  }
  return { id, changed: next.length > 0, replaced: next.length, version: documentVersion(db, id) };
});

export const deleteDocument = grouped(function deleteDocument(db: DbDriver, id: string): boolean {
  if (!getDocument(db, id)) return false;
  emit(db, "documents", id, "__deleted", 1);
  // Cascade off the tombstone, mirroring repairHub: the doc's blocks are derived
  // content -> tombstone them; live child documents survive as roots -> unparent.
  for (const b of liveChildIds(db, "doc_blocks", "doc_id", id))
    emit(db, "doc_blocks", b, "__deleted", 1);
  for (const c of liveChildIds(db, "documents", "parent_id", id))
    emit(db, "documents", c, "parent_id", null);
  return true;
});

/** Ids of live rows in `table` whose `col` references `parentId`. */
function liveChildIds(db: DbDriver, table: string, col: string, parentId: string): string[] {
  return (
    db
      .query(`SELECT id FROM ${table} WHERE ${col} = ? AND __deleted = 0`)
      .all(parentId) as { id: string }[]
  ).map((r) => r.id);
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle === "") return 0;
  let n = 0;
  let i = haystack.indexOf(needle);
  while (i !== -1) {
    n++;
    i = haystack.indexOf(needle, i + needle.length);
  }
  return n;
}

export type BlockEdit =
  | { type: "update"; id: string; text: string; blankAfter?: number }
  | { type: "insert"; after: string | null; text: string; blankAfter?: number }
  | { type: "delete"; id: string }
  | { type: "move"; id: string; after: string | null }
  | { type: "split"; id: string; parts: { text: string; blankAfter?: number }[] }
  | { type: "merge"; ids: string[]; text: string; blankAfter?: number };

/** Atomic identity-aware edits. Deleted block identities are never reused. */
export const editDocumentBlocks = grouped(function editDocumentBlocks(
  db: DbDriver, docId: string, edits: readonly BlockEdit[], opts: { ifMatch: string },
): { document: DocumentRow; version: string; inserted: string[] } {
  const doc = getDocument(db, docId);
  if (!doc) throw new MhError("not_found", `no such document: ${docId}`);
  if (!opts?.ifMatch) throw new MhError("invalid_input", "block edits require ifMatch");
  if (documentVersion(db, docId) !== opts.ifMatch) throw new MhError("stale", "document changed; re-read first");
  ensureBlocks(db, docId);
  const inserted: string[] = [];
  const get = (id: string) => {
    const b = liveBlocks(db, docId).find(b => b.id === id);
    if (!b) throw new MhError("not_found", "block is missing, deleted, or belongs to another document");
    return b;
  };
  const validate = (text: string, blankAfter?: number) => {
    if (typeof text !== "string" || !text.length || parseDocBlocks(text).length !== 1)
      throw new MhError("invalid_input", "expected one nonempty block");
    if (blankAfter !== undefined && (!Number.isSafeInteger(blankAfter) || blankAfter < 0))
      throw new MhError("invalid_input", "blankAfter must be a nonnegative integer");
  };
  const update = (id: string, text: string, blankAfter?: number) => {
    validate(text, blankAfter);
    const b = get(id);
    if (b.text !== text) emit(db, "doc_blocks", id, "text", text);
    if (blankAfter !== undefined && b.blank_after !== blankAfter) emit(db, "doc_blocks", id, "blank_after", blankAfter);
  };
  const position = (after: string | null, exclude?: string) => {
    const blocks = liveBlocks(db, docId).filter(b => b.id !== exclude);
    const i = after === null ? -1 : blocks.findIndex(b => b.id === after);
    if (after !== null && i === -1) throw new MhError("not_found", "insertion anchor is missing");
    return keyBetween(blocks[i]?.order_key ?? null, blocks[i + 1]?.order_key ?? null);
  };
  const insert = (after: string | null, text: string, blankAfter = 0) => {
    validate(text, blankAfter);
    const id = makeBlockId(text);
    const order = position(after);
    emit(db, "doc_blocks", id, "doc_id", docId);
    emit(db, "doc_blocks", id, "order_key", order);
    if (blankAfter) emit(db, "doc_blocks", id, "blank_after", blankAfter);
    emit(db, "doc_blocks", id, "text", text);
    inserted.push(id);
    return id;
  };
  for (const edit of edits) {
    switch (edit.type) {
      case "update": update(edit.id, edit.text, edit.blankAfter); break;
      case "insert": insert(edit.after, edit.text, edit.blankAfter); break;
      case "delete": get(edit.id); emit(db, "doc_blocks", edit.id, "__deleted", 1); break;
      case "move": {
        const b = get(edit.id);
        if (edit.after === edit.id) throw new MhError("invalid_input", "cannot move after itself");
        const blocks = liveBlocks(db, docId);
        if ((blocks[blocks.findIndex(x => x.id === b.id) - 1]?.id ?? null) === edit.after) break;
        emit(db, "doc_blocks", edit.id, "order_key", position(edit.after, edit.id));
        break;
      }
      case "split": {
        const original = get(edit.id);
        if (edit.parts.length < 2) throw new MhError("invalid_input", "split requires at least two parts");
        edit.parts.forEach(p => validate(p.text, p.blankAfter));
        update(edit.id, edit.parts[0]!.text, edit.parts[0]!.blankAfter ?? 0);
        let after = edit.id;
        for (let i = 1; i < edit.parts.length; i++) {
          const p = edit.parts[i]!;
          after = insert(after, p.text, p.blankAfter ?? (i === edit.parts.length - 1 ? original.blank_after : 0));
        }
        break;
      }
      case "merge": {
        if (edit.ids.length < 2 || new Set(edit.ids).size !== edit.ids.length)
          throw new MhError("invalid_input", "merge requires distinct adjacent blocks");
        const blocks = liveBlocks(db, docId), start = blocks.findIndex(b => b.id === edit.ids[0]);
        if (start < 0 || !edit.ids.every((id, i) => blocks[start + i]?.id === id))
          throw new MhError("invalid_input", "merge blocks must be adjacent and ordered");
        update(edit.ids[0]!, edit.text, edit.blankAfter ?? blocks[start + edit.ids.length - 1]!.blank_after);
        for (const id of edit.ids.slice(1)) emit(db, "doc_blocks", id, "__deleted", 1);
        break;
      }
      default: throw new MhError("invalid_input", "unknown block edit");
    }
  }
  return { document: getDocument(db, docId)!, version: documentVersion(db, docId), inserted };
}, "block-edit");
