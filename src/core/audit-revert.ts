import type { DbDriver } from "./driver.ts";
import { flagSet, type RawChange } from "./history.ts";
import { auditHistoryFloor } from "./audit-coverage.ts";
import { MhError } from "./errors.ts";

export interface RevertGroupResult {
  txn: string;
  changed: boolean;
  /** Registers written back to their pre-group value. */
  restored_registers: number;
  /** Registers left alone because a later write from outside the group won. */
  skipped_registers: number;
  /** Rows the group created that were tombstoned by this revert. */
  removed_rows: number;
  /** Created rows left alone because someone edited them after the group. */
  skipped_rows: number;
}

/** Compute the complete inverse before emitting any writes. Detail calls the
 * same planner so the reason an operation is unavailable agrees with undo. */
export function prepareRevert(db: DbDriver, txn: string, group: RawChange[]) {
  const floor = auditHistoryFloor(db);
  if (floor && group[0]!.hlc <= floor)
    throw new MhError("history_unavailable", "Local history does not cover this entire operation");

  const byRow = new Map<string, RawChange[]>();
  for (const ch of group) {
    const key = ch.dataset + "\0" + ch.row_id;
    let list = byRow.get(key);
    if (!list) byRow.set(key, (list = []));
    list.push(ch);
  }

  const writes: { dataset: string; id: string; col: string; value: unknown }[] = [];
  const stage = (dataset: string, id: string, col: string, value: unknown) =>
    writes.push({ dataset, id, col, value });
  let restored = 0;
  let skippedRegisters = 0;
  let removedRows = 0;
  let skippedRows = 0;

  for (const rowChanges of byRow.values()) {
    const { dataset, row_id } = rowChanges[0]!;
    const earliest = rowChanges[0]!.hlc;

    const preexisting = db
      .query("SELECT 1 AS x FROM crdt_changes WHERE dataset = ? AND row_id = ? AND hlc < ? LIMIT 1")
      .get(dataset, row_id, earliest);
    if (!preexisting) {
      // The group created this row. A later write from anyone else means the
      // row now carries foreign intent — keep it whole rather than deleting.
      const hasCreation = rowChanges.some(
        (ch) =>
          ch.col === "created_hlc" ||
          (dataset === "doc_blocks" && ch.col === "doc_id") ||
          (dataset === "properties" && ch.col === "database_id"),
      );
      if (!hasCreation)
        throw new MhError("history_unavailable", "Missing history for the original row");
      const foreign = db
        .query(
          "SELECT 1 AS x FROM crdt_changes WHERE dataset = ? AND row_id = ? AND txn IS NOT ? LIMIT 1",
        )
        .get(dataset, row_id, txn);
      if (foreign) {
        skippedRows++;
        continue;
      }
      const lastDeleted = [...rowChanges].reverse().find((c) => c.col === "__deleted");
      if (lastDeleted && flagSet(lastDeleted.value)) continue; // already a tombstone
      stage(dataset, row_id, "__deleted", 1);
      removedRows++;
      continue;
    }

    // v2 block deletion is terminal. Rebuild a block under an identity
    // derived from its deletion event, so retries and peers agree.
    const deletion = rowChanges.findLast((c) => c.col === "__deleted");
    if (dataset === "doc_blocks" && deletion && flagSet(deletion.value)) {
      const replacement = row_id.split("_restore_")[0] + "_restore_" + deletion.hlc;
      const winner = db
        .query(
          "SELECT txn FROM crdt_changes WHERE dataset=? AND row_id=? AND col='__deleted' ORDER BY hlc DESC LIMIT 1",
        )
        .get(dataset, row_id) as { txn: string | null };
      if (winner.txn !== txn || db.query("SELECT 1 FROM doc_blocks WHERE id=?").get(replacement)) {
        skippedRows++;
        continue;
      }
      const regs = db
        .query(
          `SELECT col,value,MAX(hlc) FROM crdt_changes WHERE dataset=? AND row_id=?
        AND txn IS NOT ? AND hlc<? AND col IN ('doc_id','order_key','blank_after','text') GROUP BY col ORDER BY col='doc_id' DESC,col`,
        )
        .all(dataset, row_id, txn, deletion.hlc) as { col: string; value: string | null }[];
      if (
        !["doc_id", "text", "order_key"].every((col) =>
          regs.some((r) => r.col === col && r.value !== null),
        )
      )
        throw new MhError("history_unavailable", "Missing historical block content");
      const docId = JSON.parse(regs.find((r) => r.col === "doc_id")!.value!);
      const parent = db
        .query(
          `SELECT d.__deleted, (
        SELECT txn FROM crdt_changes WHERE dataset='documents' AND row_id=d.id
        AND col='__deleted' ORDER BY hlc DESC LIMIT 1
      ) AS txn FROM documents d WHERE id=?`,
        )
        .get(docId) as { __deleted: number; txn: string | null } | null;
      const deletedParent = byRow
        .get("documents\0" + docId)
        ?.some((c) => c.col === "__deleted" && flagSet(c.value));
      if (!parent || (parent.txn !== txn && (deletedParent || parent.__deleted))) {
        skippedRows++;
        continue;
      }
      for (const reg of regs)
        stage(
          dataset,
          replacement,
          reg.col,
          reg.value === null ? undefined : JSON.parse(reg.value),
        );
      restored++;
      continue;
    }

    // Pre-existing row: per-register restore.
    if (
      dataset === "doc_blocks" &&
      db.query("SELECT 1 FROM doc_blocks WHERE id=? AND __deleted=1").get(row_id)
    ) {
      skippedRows++;
      continue;
    }
    for (const col of new Set(rowChanges.map((ch) => ch.col))) {
      const winner = db
        .query(
          "SELECT value, txn FROM crdt_changes WHERE dataset = ? AND row_id = ? AND col = ? ORDER BY hlc DESC LIMIT 1",
        )
        .get(dataset, row_id, col) as { value: string | null; txn: string | null };
      if (winner.txn !== txn) {
        skippedRegisters++;
        continue;
      }
      const prev = db
        .query(
          `SELECT value FROM crdt_changes WHERE dataset=? AND row_id=? AND col=?
        AND txn IS NOT ? ORDER BY hlc DESC LIMIT 1`,
        )
        .get(dataset, row_id, col, txn) as { value: string | null } | null;
      // No pre-group winner: __deleted falls back to its schema default (0) —
      // clearing a NOT NULL flag would be coerced anyway; be explicit. Other
      // registers clear (json_remove), matching "the cell did not exist".
      const target: unknown =
        prev == null
          ? col === "__deleted"
            ? 0
            : undefined
          : prev.value === null
            ? undefined
            : JSON.parse(prev.value);
      const targetJson = target === undefined ? null : JSON.stringify(target);
      if (targetJson === winner.value) continue; // already converged back
      stage(dataset, row_id, col, target);
      restored++;
    }
  }

  return {
    writes,
    result: {
      txn,
      changed: restored > 0 || removedRows > 0,
      restored_registers: restored,
      skipped_registers: skippedRegisters,
      removed_rows: removedRows,
      skipped_rows: skippedRows,
    },
  };
}
