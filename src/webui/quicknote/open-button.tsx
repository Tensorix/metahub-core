/** @jsxImportSource preact */
import { useState } from "preact/hooks";
import { flushDocument } from "../document-lifecycle.ts";
import { Icon } from "../icons.tsx";
import { t } from "../i18n/t.ts";
import { tip } from "../shortcuts.ts";
import { toast } from "../ui.tsx";

export function OpenInQuickNote({ id }: { id: string }) {
  const [opening, setOpening] = useState(false);
  const open = window.metahubDesktop?.quicknote?.openDocument;
  if (!open) return null;

  const show = async () => {
    setOpening(true);
    try {
      const result = await flushDocument(id);
      if (!result.ok) throw new Error(result.error);
      await open(id);
    } catch (error) {
      toast(t("无法打开小窗：{msg}", { msg: (error as Error).message }), { tone: "error" });
    } finally {
      setOpening(false);
    }
  };
  return (
    <button class="iconbtn" {...tip(t("在小窗中打开"))} disabled={opening} onClick={show}>
      <Icon name="smallWindow" />
    </button>
  );
}
