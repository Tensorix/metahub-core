import { deleteDocumentTree, deleteRecords, deleteWithUndo } from "./replica/undo.ts";
import { installCurrentCheckpoint, captureCurrentCheckpoint } from "./sync/current-checkpoint.ts";
import { ingestV2Batch } from "./sync/v2-ingest.ts";
import { test, expect, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { runSchema } from "./db.ts";
import { setActorTag, withTxnId, emit, changesAfterSeq, withNodeId } from "./crdt.ts";
import { parseTxn, revertDocument } from "./history.ts";
import { createDatabase } from "./databases.ts";
import { addProperty } from "./properties.ts";
import { createRecord, getRecord, updateRecord, deleteRecord } from "./records.ts";
import { createDocument, getDocument, updateDocument } from "./documents.ts";
import { listAuditEntries, auditEntryDetail, revertChangeGroup } from "./audit.ts";

function makeNode(id: string): Database {
  const db = new Database(":memory:");
  runSchema(db);
  db.query("INSERT INTO meta (key, value) VALUES ('node_id', ?)").run(id);
  return db;
}

function lastTxn(db: Database): string {
  const row = db
    .query("SELECT txn FROM crdt_changes WHERE txn IS NOT NULL ORDER BY hlc DESC LIMIT 1")
    .get() as { txn: string };
  return row.txn;
}

function oplogCount(db: Database): number {
  return (db.query("SELECT COUNT(*) AS n FROM crdt_changes").get() as { n: number }).n;
}

// The actor slot is process-global — never leak a tag into other test files.
afterEach(() => setActorTag(null));

// ---- txn grammar -------------------------------------------------------------

test("parseTxn splits actor and kind segments", () => {
  expect(parseTxn(null)).toEqual({ actor: null, kind: "user" });
  expect(parseTxn("abc12345")).toEqual({ actor: null, kind: "user" });
  expect(parseTxn("revert:abc12345")).toEqual({ actor: null, kind: "revert" });
  expect(parseTxn("repair:abc12345")).toEqual({ actor: null, kind: "repair" });
  expect(parseTxn("ai/abc12345")).toEqual({ actor: "ai", kind: "user" });
  expect(parseTxn("ai/revert:abc12345")).toEqual({ actor: "ai", kind: "revert" });
  expect(parseTxn("ai/repair:abc12345")).toEqual({ actor: "ai", kind: "repair" });
});

test("setActorTag stamps minted txns; invalid tags throw", () => {
  const db = makeNode("nodeA");
  setActorTag("ai");
  const d = createDatabase(db, { name: "t" });
  expect(lastTxn(db)).toMatch(/^ai\//);
  setActorTag(null);
  addProperty(db, d.id, { name: "x", type: "text" });
  expect(lastTxn(db)).not.toMatch(/^ai\//);
  expect(() => setActorTag("has/slash")).toThrow();
  expect(() => setActorTag("UPPER")).toThrow();
});

// ---- audit feed --------------------------------------------------------------

function seed(db: Database) {
  const d = createDatabase(db, { name: "tasks" });
  const title = addProperty(db, d.id, { name: "title", type: "text" });
  const rec = createRecord(db, d.id, { title: "Buy milk" });
  return { d, title, rec };
}

test("listAuditEntries groups by txn, resolves entities, filters by actor", () => {
  const db = makeNode("nodeA");
  const { d, rec } = seed(db);
  setActorTag("ai");
  updateRecord(db, rec.id, { title: "Buy oat milk" });

  const page = listAuditEntries(db);
  // newest first: the ai update leads
  expect(page.entries[0]!.actor).toBe("ai");
  expect(page.entries[0]!.kind).toBe("user");
  expect(page.entries[0]!.entities).toEqual([
    expect.objectContaining({
      dataset: "records",
      id: rec.id,
      label: "Buy oat milk",
      database_id: d.id,
      database_label: "tasks",
      fields: 1,
    }),
  ]);
  // untagged seeding entries carry no actor; creation flags are set
  const created = page.entries.find(
    (e) => e.entities[0]?.created && e.entities[0]?.dataset === "records",
  );
  expect(created).toBeDefined();
  expect(created!.actor).toBeNull();
  const prop = page.entries.find((e) => e.entities[0]?.dataset === "properties");
  expect(prop!.entities[0]!.created).toBe(true);

  // actor narrow: only the tagged entry remains
  const ai = listAuditEntries(db, { actor: "ai" });
  expect(ai.entries.length).toBe(1);
  expect(ai.entries[0]!.txn).toMatch(/^ai\//);
  expect(() => listAuditEntries(db, { actor: "bad%like" })).toThrow();
});

test("pagination pages older entries via the next cursor", () => {
  const db = makeNode("nodeA");
  const { rec } = seed(db);
  for (let i = 0; i < 5; i++) updateRecord(db, rec.id, { title: `v${i}` });
  const p1 = listAuditEntries(db, { limit: 2 });
  expect(p1.entries.length).toBe(2);
  expect(p1.next).not.toBeNull();
  const p2 = listAuditEntries(db, { limit: 100, before: p1.next! });
  // no overlap, strictly older
  const versions1 = new Set(p1.entries.map((e) => e.version));
  for (const e of p2.entries) {
    expect(versions1.has(e.version)).toBe(false);
    expect(e.version < p1.entries[1]!.version).toBe(true);
  }
});

test("auditEntryDetail ships per-field before/after diffs", () => {
  const db = makeNode("nodeA");
  const { title, rec } = seed(db);
  updateRecord(db, rec.id, { title: "Buy oat milk" });
  const txn = lastTxn(db);
  const detail = auditEntryDetail(db, txn);
  expect(detail.entities.length).toBe(1);
  expect(detail.entities[0]!.diffs).toEqual([
    { col: title.id, label: "title", before: "Buy milk", after: "Buy oat milk" },
  ]);
  expect(() => auditEntryDetail(db, "nope")).toThrow();
});

test("document edits fold doc_blocks into the document entity", () => {
  const db = makeNode("nodeA");
  const doc = createDocument(db, { title: "Notes", body: "hello" });
  updateDocument(db, doc.id, { body: "hello\n\nworld" });
  const page = listAuditEntries(db);
  const e = page.entries[0]!;
  expect(e.entities.length).toBe(1);
  expect(e.entities[0]!.dataset).toBe("documents");
  expect(e.entities[0]!.id).toBe(doc.id);
  expect(e.entities[0]!.label).toBe("Notes");
  expect(e.entities[0]!.blocks_changed).toBeGreaterThan(0);
});

// ---- revertChangeGroup -------------------------------------------------------

test("revert restores changed cells to their pre-group values", () => {
  const db = makeNode("nodeA");
  const { rec } = seed(db);
  updateRecord(db, rec.id, { title: "WRONG" });
  const txn = lastTxn(db);
  const r = revertChangeGroup(db, txn);
  expect(r.changed).toBe(true);
  expect(r.restored_registers).toBe(1);
  expect(getRecord(db, rec.id)!.values.title).toBe("Buy milk");
  // the revert is itself a tagged revision on top of history
  expect(parseTxn(lastTxn(db)).kind).toBe("revert");
});

test("reverting a creation tombstones the row; reverting a deletion resurrects it", () => {
  const db = makeNode("nodeA");
  const { d, rec } = seed(db);
  // creation revert
  const oops = createRecord(db, d.id, { title: "Oops" });
  const createTxn = lastTxn(db);
  const r1 = revertChangeGroup(db, createTxn);
  expect(r1.removed_rows).toBe(1);
  expect(getRecord(db, oops.id)).toBeNull();
  // deletion revert
  deleteRecord(db, rec.id);
  const delTxn = lastTxn(db);
  const r2 = revertChangeGroup(db, delTxn);
  expect(r2.restored_registers).toBe(1);
  expect(getRecord(db, rec.id)!.values.title).toBe("Buy milk");
});

test("registers overwritten after the group are kept (skipped)", () => {
  const db = makeNode("nodeA");
  const { rec } = seed(db);
  updateRecord(db, rec.id, { title: "WRONG" });
  const txn = lastTxn(db);
  updateRecord(db, rec.id, { title: "Fixed by user" }); // later foreign intent
  const r = revertChangeGroup(db, txn);
  expect(r.changed).toBe(false);
  expect(r.skipped_registers).toBe(1);
  expect(getRecord(db, rec.id)!.values.title).toBe("Fixed by user");
});

test("a created row edited by someone else afterwards is kept whole", () => {
  const db = makeNode("nodeA");
  const { d } = seed(db);
  setActorTag("ai");
  const oops = createRecord(db, d.id, { title: "Oops" });
  const createTxn = lastTxn(db);
  setActorTag(null);
  updateRecord(db, oops.id, { title: "Actually keep this" });
  const r = revertChangeGroup(db, createTxn);
  expect(r.removed_rows).toBe(0);
  expect(r.skipped_rows).toBe(1);
  expect(getRecord(db, oops.id)!.values.title).toBe("Actually keep this");
});

test("a revert can itself be reverted", () => {
  const db = makeNode("nodeA");
  const { rec } = seed(db);
  updateRecord(db, rec.id, { title: "v2" });
  const editTxn = lastTxn(db);
  revertChangeGroup(db, editTxn);
  expect(getRecord(db, rec.id)!.values.title).toBe("Buy milk");
  const revertTxn = lastTxn(db);
  revertChangeGroup(db, revertTxn);
  expect(getRecord(db, rec.id)!.values.title).toBe("v2");
});

test("reverting a document edit restores the body via doc_blocks", () => {
  const db = makeNode("nodeA");
  const doc = createDocument(db, { title: "Notes", body: "hello" });
  updateDocument(db, doc.id, { body: "broken by agent" });
  const txn = lastTxn(db);
  const r = revertChangeGroup(db, txn);
  expect(r.changed).toBe(true);
  expect(getDocument(db, doc.id)!.body).toBe("hello");
});

test("actor filter treats '_' literally, not as a LIKE wildcard", () => {
  const db = makeNode("nodeA");
  const { rec } = seed(db);
  setActorTag("my_bot");
  updateRecord(db, rec.id, { title: "a" });
  setActorTag("myxbot");
  updateRecord(db, rec.id, { title: "b" });
  setActorTag("my-bot");
  updateRecord(db, rec.id, { title: "c" });
  setActorTag(null);
  const page = listAuditEntries(db, { actor: "my_bot" });
  expect(page.entries.length).toBe(1);
  expect(page.entries[0]!.actor).toBe("my_bot");
});

test("a txn larger than the fetch window lists whole, without cross-page duplicates", () => {
  const db = makeNode("nodeA");
  const { d } = seed(db);
  const rec = createRecord(db, d.id, { title: "big" });
  // 900 registers in one txn > the limit:1 fetch window (chunk = 800).
  withTxnId(db, "bigtxn00", () => {
    for (let i = 0; i < 900; i++) emit(db, "records", rec.id, `p${i}`, i);
  });
  const p1 = listAuditEntries(db, { limit: 1 });
  expect(p1.entries.length).toBe(1);
  expect(p1.entries[0]!.txn).toBe("bigtxn00");
  expect(p1.entries[0]!.changes).toBe(900); // completed, not cut at the window edge
  const p2 = listAuditEntries(db, { limit: 100, before: p1.next! });
  expect(p2.entries.length).toBeGreaterThan(0);
  expect(p2.entries.some((e) => e.txn === "bigtxn00")).toBe(false);
});

test("revert and detail exclude protocol rows minted under the same txn", () => {
  const db = makeNode("nodeA");
  const { d } = seed(db);
  // A share-guest intent: business write + intent receipt share one txn.
  let recId = "";
  withTxnId(db, "intent:guest:i1:fp", () => {
    recId = createRecord(db, d.id, { title: "From guest" }).id;
    emit(db, "intent_receipts", "guest:i1", "result", { ok: true });
  });

  const detail = auditEntryDetail(db, "intent:guest:i1:fp");
  expect(detail.entities.some((e) => e.dataset === "intent_receipts")).toBe(false);

  const r = revertChangeGroup(db, "intent:guest:i1:fp");
  expect(r.removed_rows).toBe(1); // the created record only, not the receipt
  expect(getRecord(db, recId)).toBeNull();
  // the receipt row is untouched: no tombstone register was minted for it
  const junk = db
    .query(
      "SELECT COUNT(*) AS n FROM crdt_changes WHERE dataset = 'intent_receipts' AND col = '__deleted'",
    )
    .get() as { n: number };
  expect(junk.n).toBe(0);
});

// ---- no-op hygiene (updateRecordPrepared) ------------------------------------

test("same-value record updates emit nothing", () => {
  const db = makeNode("nodeA");
  const { rec } = seed(db);
  const before = oplogCount(db);
  updateRecord(db, rec.id, { title: "Buy milk" }); // identical value
  expect(oplogCount(db)).toBe(before);
  // and the audit feed grows no entry for it
  const page = listAuditEntries(db);
  expect(page.entries[0]!.entities[0]!.created).toBe(true); // still the creation on top
});

test("interleaved txns stay whole across pages and preserve interleaved foreign writes on undo", () => {
  const db = makeNode("local");
  const { rec, title } = seed(db);
  const write = (txn: string, value: string) =>
    withTxnId(db, txn, () => emit(db, "records", rec.id, title.id, value));
  write("first", "one");
  write("other", "two");
  write("first", "three");
  const a = listAuditEntries(db, { limit: 1 });
  const b = listAuditEntries(db, { limit: 1, before: a.next! });
  const rest = listAuditEntries(db, { before: b.next! });
  expect(a.entries.map((e) => [e.txn, e.changes])).toEqual([["first", 2]]);
  expect(auditEntryDetail(db, "first").changes).toBe(2);
  expect(b.entries[0]!.txn).toBe("other");
  expect(rest.entries.some((e) => e.txn === "first")).toBe(false);
  revertChangeGroup(db, "first");
  expect(getRecord(db, rec.id)?.values.title).toBe("two");
  db.close();
});

test("a checkpoint-only txn cannot clear an unknown title, but later writes remain reversible", () => {
  const source = makeNode("original"),
    replica = makeNode("replica");
  const doc = createDocument(source, { title: "old", body: "body" });
  updateDocument(source, doc.id, { title: "new" });
  const txn = lastTxn(source);
  installCurrentCheckpoint(replica, captureCurrentCheckpoint(source, "workspace", 0), "workspace");
  const n = oplogCount(replica);
  const detail = auditEntryDetail(replica, txn);
  expect(detail.revert_reason).toBe("history_unavailable");
  expect(detail.entities[0]?.diffs[0]?.before_unknown).toBe(true);
  expect(() => revertChangeGroup(replica, txn)).toThrow(
    expect.objectContaining({ code: "history_unavailable" }),
  );
  expect(oplogCount(replica)).toBe(n);
  expect(getDocument(replica, doc.id)?.title).toBe("new");
  updateDocument(replica, doc.id, { title: "third" });
  revertChangeGroup(replica, lastTxn(replica));
  expect(getDocument(replica, doc.id)?.title).toBe("new");
  source.close();
  replica.close();
});

test("undo recreates deleted blocks once and converges through v2 delivery including whitespace", () => {
  const a = makeNode("author"),
    b = makeNode("reader");
  let cursor = 0;
  const deliver = () => {
    const batch = changesAfterSeq(a, cursor);
    ingestV2Batch(b, {
      protocolVersion: 2,
      workspaceId: "w",
      epoch: 0,
      member: "author",
      first: cursor + 1,
      last: batch.cursor,
      changes: batch.changes,
    });
    cursor = batch.cursor;
  };
  const body = "first\n\n\nsecond\n\nthird";
  const doc = createDocument(a, { title: "doc", body });
  deliver();
  const receipt = deleteWithUndo(a, "document", doc.id);
  deliver();
  revertChangeGroup(a, receipt.txn);
  deliver();
  const live = (db: Database) =>
    db
      .query(
        "SELECT id,text,order_key,blank_after FROM doc_blocks WHERE __deleted=0 ORDER BY order_key,id",
      )
      .all();
  expect(getDocument(a, doc.id)?.body).toBe(body);
  expect(getDocument(b, doc.id)?.body).toBe(body);
  expect(live(a)).toEqual(live(b));
  const n = oplogCount(a);
  expect(revertChangeGroup(a, receipt.txn).changed).toBe(false);
  expect(oplogCount(a)).toBe(n);
  a.close();
  b.close();
});

test("device filters apply before paging and legacy changes have their own summary", () => {
  const db = makeNode("local");
  const { rec, title } = seed(db);
  withNodeId("remote", () => updateRecord(db, rec.id, { title: "remote edit" }));
  const remote = lastTxn(db);
  emit(db, "records", rec.id, title.id, "legacy");
  updateRecord(db, rec.id, { title: "local edit" });
  const page = listAuditEntries(db, { device: "others", limit: 1 });
  expect(page.entries.map((e) => e.txn)).toEqual([remote]);
  expect(page.next).toBeNull();
  expect(
    listAuditEntries(db, { device: "self" }).entries.find((e) => e.txn === null)?.changes,
  ).toBe(1);
  db.close();
});

test("known missing and explicit JSON null round-trip independently", () => {
  const db = makeNode("local"),
    { rec } = seed(db);
  withTxnId(db, "with-null", () => emit(db, "records", rec.id, "nullable", null));
  withTxnId(db, "both", () => {
    emit(db, "records", rec.id, "nullable", "changed");
    emit(db, "records", rec.id, "absent", "new");
  });
  const [oldNull, oldAbsent] = auditEntryDetail(db, "both").entities[0]!.diffs;
  expect(oldNull).toHaveProperty("before", null);
  expect(oldAbsent).not.toHaveProperty("before");
  revertChangeGroup(db, "both");
  const row = db.query("SELECT data FROM records WHERE id=?").get(rec.id) as { data: string };
  expect(JSON.parse(row.data)).toHaveProperty("nullable", null);
  expect(JSON.parse(row.data)).not.toHaveProperty("absent");
  db.close();
});

test("batch deletion rolls back on failure and returns one receipt for its complete selection", () => {
  const db = makeNode("owner"),
    { d, rec } = seed(db);
  const second = createRecord(db, d.id, { title: "second" });
  const n = oplogCount(db);
  expect(() => deleteRecords(db, d.id, [rec.id, "missing"])).toThrow();
  expect(oplogCount(db)).toBe(n);
  const receipt = deleteRecords(db, d.id, [rec.id, second.id]);
  expect(auditEntryDetail(db, receipt.txn).entities).toHaveLength(2);
  revertChangeGroup(db, receipt.txn);
  expect(getRecord(db, rec.id)).not.toBeNull();
  expect(getRecord(db, second.id)).not.toBeNull();
  const root = createDocument(db, { title: "root" });
  const child = createDocument(db, { title: "child", parent_id: root.id });
  const tree = deleteDocumentTree(db, root.id);
  expect(getDocument(db, child.id)).toBeNull();
  revertChangeGroup(db, tree.txn);
  expect(getDocument(db, child.id)?.parent_id).toBe(root.id);
  deleteWithUndo(db, "document", root.id);
  expect(getDocument(db, child.id)?.parent_id).toBeNull();
  db.close();
});

test("audit summaries keep document and site file bodies inside SQLite", () => {
  const db = makeNode("owner");
  const body = "large-audit-payload".repeat(100_000);
  createDocument(db, { title: "Large document", body });
  withTxnId(db, "site-file", () => {
    emit(db, "site_files", "sf_large", "path", "large.txt");
    emit(db, "site_files", "sf_large", "content", body);
  });
  // Instrument the driver boundary. Checking only the serialized API page
  // would miss a large value fetched and then discarded inside core.
  const driver: import("./driver.ts").DbDriver = {
    transaction: db.transaction.bind(db),
    exec: db.exec.bind(db),
    query(sql) {
      const stmt = db.query(sql);
      function measured<T>(result: T): T {
        expect(JSON.stringify(result) ?? "").not.toContain("large-audit-payload".repeat(4));
        return result;
      }
      return {
        run: (...args) => stmt.run(...args),
        all: (...args) => measured(stmt.all(...args)),
        get: (...args) => measured(stmt.get(...args)),
      };
    },
  };
  expect(listAuditEntries(driver).entries.map((e) => e.entities[0]?.label)).toEqual([
    "large.txt",
    "Large document",
  ]);
  db.close();
});

test("undoing a deletion already restored through document history preserves later body edits", () => {
  const db = makeNode("owner");
  const doc = createDocument(db, {title:"Restored",body:"Original text"});
  const version = listAuditEntries(db).entries[0]!.version;
  const receipt = deleteWithUndo(db,"document",doc.id);
  revertDocument(db,doc.id,version);
  updateDocument(db,doc.id,{body:"Later edit"});
  const n = oplogCount(db);
  expect(revertChangeGroup(db,receipt.txn).changed).toBe(false);
  expect(getDocument(db,doc.id)?.body).toBe("Later edit");
  expect(oplogCount(db)).toBe(n);
  db.close();
});
