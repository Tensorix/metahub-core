import type { DbDriver } from "./driver.ts";
import type { Change } from "./crdt.ts";

/** At or below this local HLC we may only have register winners. A logical
 * operation that crosses the boundary is also unsafe to reverse. */
export function auditHistoryFloor(db: DbDriver): string | null {
  const row = db.query("SELECT value FROM meta WHERE key='audit_history_floor'").get() as {
    value: string;
  } | null;
  return row?.value || null;
}

export function markAuditBaseline(db: DbDriver, hlc: string): void {
  db.query(
    `INSERT INTO meta(key,value) VALUES('audit_history_floor',?)
    ON CONFLICT(key) DO UPDATE SET value=MAX(value,excluded.value)`,
  ).run(hlc);
}

export function markSnapshotBaseline(db: DbDriver, changes: readonly Change[]): void {
  let max = "";
  for (const change of changes) if (change.hlc > max) max = change.hlc;
  markAuditBaseline(db, max);
}
