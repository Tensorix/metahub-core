// Delete now, offer 撤销 in the toast: the delete's audit txn is reverted
// (core revertChangeGroup resurrects tombstoned rows intact).
import { api, NAV_INVALIDATE, REC_INVALIDATE } from "./api.ts";
import { toast } from "./ui.tsx";
import { t } from "./i18n/t.ts";

export async function undoableDelete(o: {
  label: string;
  run: () => Promise<{ ok: boolean; txn: string | null }>;
  after?: () => void;
  onRestored?: () => void;
}): Promise<void> {
  const { ok, txn } = await o.run();
  if (!ok) return;
  o.after?.();
  if (!txn) {
    toast(o.label);
    return;
  }
  toast(o.label, {
    ms: 8000,
    action: {
      label: t("撤销##undo"),
      run: async () => {
        try {
          const result = await api.auditRevert(txn);
          const kept = result.skipped_registers + result.skipped_rows;
          document.dispatchEvent(new CustomEvent(NAV_INVALIDATE));
          document.dispatchEvent(new CustomEvent(REC_INVALIDATE));
          toast(
            kept
              ? t("已恢复 {n} 项，保留了 {kept} 项更晚的编辑", {
                  n: result.restored_registers + result.removed_rows,
                  kept,
                })
              : result.changed
                ? t("已恢复")
                : t("无需恢复：已是改动前的状态"),
          );
          if (result.changed) o.onRestored?.();
        } catch (e) {
          toast((e as Error).message, { tone: "error" });
        }
      },
    },
  });
}
