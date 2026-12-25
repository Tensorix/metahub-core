import type { DbDriver } from "../driver.ts";
import { withChangeGroup } from "../crdt.ts";
import { deleteDocument } from "../documents.ts";
import { deleteDatabase } from "../databases.ts";
import { deleteRecord } from "../records.ts";
import { MhError } from "../errors.ts";

const deletions = { document: deleteDocument, database: deleteDatabase, record: deleteRecord };
type Kind = keyof typeof deletions;

export function deleteItem(db: DbDriver, kind: Kind, id: string) {
  if (!Object.hasOwn(deletions, kind)) throw new MhError("invalid_input", "unknown deletion kind");
  return withChangeGroup(db, null, (txn) => {
    const ok = deletions[kind](db, id);
    return { ok, txn: ok ? txn : null };
  });
}

export function deleteWithUndo(db: DbDriver, kind: Kind, id: string) {
  const receipt = deleteItem(db, kind, id);
  if (!receipt.txn) throw new MhError("not_found", "内容不存在，可能已被删除");
  return { ok: true, txn: receipt.txn };
}

export function deleteRecords(db: DbDriver, database: string, ids: string[]) {
  if (!Array.isArray(ids) || !ids.length || !ids.every((id) => typeof id === "string" && id.length))
    throw new MhError("invalid_input", "expected record ids");
  return withChangeGroup(db, null, (txn) => {
    const belongs = db.query("SELECT 1 FROM records WHERE id=? AND database_id=? AND __deleted=0");
    for (const id of new Set(ids)) {
      if (!belongs.get(id, database))
        throw new MhError("not_found", "record missing from database");
      deleteRecord(db, id);
    }
    return { ok: true, txn };
  });
}

export function deleteDocumentTree(db: DbDriver, id: string) {
  return withChangeGroup(db, null, (txn) => {
    const tree = db
      .query(
        `WITH RECURSIVE tree(id) AS (
      SELECT id FROM documents WHERE id=? AND __deleted=0 UNION
      SELECT d.id FROM documents d JOIN tree ON d.parent_id=tree.id WHERE d.__deleted=0
    ) SELECT id FROM tree`,
      )
      .all(id) as { id: string }[];
    if (!tree.length) throw new MhError("not_found", "document missing");
    for (const row of tree.reverse()) deleteDocument(db, row.id);
    return { ok: true, txn };
  });
}
