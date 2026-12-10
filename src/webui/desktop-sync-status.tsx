/** @jsxImportSource preact */
import { useEffect, useState } from "preact/hooks";
import type { WorkspaceAccess } from "../core/sync/workspace-access.ts";
import { api, type DataMap } from "./api.ts";
import { Icon } from "./icons.tsx";
import { openMenu } from "./ui.tsx";
import { timeAgo } from "./date.ts";
import { t } from "./i18n/t.ts";

const statusText = (key: string) => ({
  "状态暂不可用": t("状态暂不可用"),
  "同步暂不可用": t("同步暂不可用"),
  "部分连接不可用": t("部分连接不可用"),
  "等待同步": t("等待同步"),
  "可继续使用本地内容": t("可继续使用本地内容"),
  "重试同步": t("重试同步"),
  "同步暂未完成": t("同步暂未完成"),
  "等待确认": t("等待确认"),
  "重试未完成，请稍后再试": t("重试未完成，请稍后再试"),
}[key] ?? t(key));

let snapshot: DataMap | null = null;
let unavailable = false;
let access: WorkspaceAccess[] = [];
let reading: Promise<void> | undefined;
const busy = new Set<string>();
const failures = new Set<string>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach(fn => fn());
async function refresh() {
  if (reading) return reading;
  reading = api.syncHealth().then(value => { snapshot = value; unavailable = false;
    for (const place of value.places) if (place.url && place.freshness === "current") failures.delete(place.url); })
    .catch(() => { unavailable = true; }).finally(() => { reading = undefined; emit(); });
  return reading;
}
function useStatus() {
  const [, render] = useState(0);
  useEffect(() => {
    const update = () => render(n => n + 1);
    listeners.add(update);
    const check = () => { if (!document.hidden) void refresh(); };
    check();
    const timer = setInterval(check, 30_000);
    window.addEventListener("focus", check);
    return () => { listeners.delete(update); clearInterval(timer); window.removeEventListener("focus", check); };
  }, []);
  return { snapshot, unavailable };
}
export function syncStatusLabel(map: DataMap | null, unavailable: boolean): string {
  if (unavailable) return "状态暂不可用";
  if (!map) return "正在读取状态…";
  const peers = map.places.filter(p => p.url && p.freshness !== "disabled");
  const failed = peers.filter(p => p.freshness === "error").length;
  if (failed) return failed === peers.length ? "同步暂不可用" : "部分连接不可用";
  if (map.state.state === "unsynced_changes" || map.state.state === "pending_blobs") return "等待同步";
  return "";
}
async function retry(url: string) {
  if (busy.has(url)) return;
  busy.add(url); failures.delete(url); emit();
  try {
    const result = await api.syncPeer(url);
    if (result.ok === false) failures.add(url);
    const checked = await fetch("/api/local-recovery/check?url=" + encodeURIComponent(url), { method: "POST", signal: AbortSignal.timeout(20_000) });
    if (checked.ok) access = (await checked.json()).workspaceAccess ?? [];
  }
  catch { failures.add(url); }
  finally { busy.delete(url); await refresh(); emit(); }
}
function connectionDetails(url: string) {
  const state = access.find(s => s.url === url);
  let host = "";
  try { host = new URL(url).host; } catch { /* Never expose malformed URLs. */ }
  return [host, state?.errorKind ?? "unknown", state?.checkedAt ? new Date(state.checkedAt).toLocaleString() : ""].filter(Boolean).join(" · ");
}
function StatusPanel({ close }: { close: () => void }) {
  const { snapshot, unavailable } = useStatus();
  return <section class="desktop-sync-panel" aria-label={t("同步状态")}>
    <header class="desktop-sync-heading"><Icon name="cloudCheck" cls="ico sm" /><strong>{t("同步状态")}</strong></header>
    <p role="status">{statusText(unavailable ? "状态暂不可用" : "可继续使用本地内容")}</p>
    {!snapshot && !unavailable && <p>{t("正在读取状态…")}</p>}
    {snapshot?.places.filter(p => p.url && p.freshness !== "disabled").map(p => <div class={`desktop-sync-row${p.freshness === "error" ? " is-warning" : ""}`} key={p.url!}>
      <span class="desktop-sync-place-icon"><Icon name={p.kind === "bucket" ? "cloudCheck" : "server"} cls="ico sm" /></span><div class="desktop-sync-place-body">
      <div class="desktop-sync-row-head"><strong title={p.label}>{p.label}</strong>
        {(busy.has(p.url!) || p.freshness !== "current") && <button class="desktop-sync-action" disabled={unavailable || busy.has(p.url!)} onClick={() => void retry(p.url!)}>{statusText(busy.has(p.url!) ? "同步中" : p.freshness === "error" || failures.has(p.url!) ? "重试同步" : "立即同步")}</button>}</div>
      <div class="desktop-sync-place-status" role="status">{statusText(failures.has(p.url!) ? "重试未完成，请稍后再试" : p.freshness === "error" ? "同步暂未完成" : p.freshness === "behind" ? "等待同步" : p.freshness === "current" ? "当前版本已确认" : "等待确认")}</div>
      <small>{p.syncedAt ? t("上次同步成功") + " · " + timeAgo(p.syncedAt) : t("尚未完成首次同步")}</small>
      {p.error && <details><summary>{t("技术详情")}</summary><p>{connectionDetails(p.url!)}</p><button class="btn btn-ghost" onClick={async e => { const button = e.currentTarget; try { await navigator.clipboard.writeText(connectionDetails(p.url!)); button.textContent = t("已复制"); } catch { /* Details remain selectable. */ } }}>{t("复制详情")}</button></details>}
    </div></div>)}
    {snapshot && !snapshot.places.some(p => p.url && p.freshness !== "disabled") && <p>{t("尚未设置同步")}</p>}
    <button class="desktop-sync-manage" onClick={() => { close(); location.hash = "/settings?sec=backup"; }}><Icon name="settings" cls="ico sm" /><span>{t("管理同步连接")}</span><Icon name="chevron" cls="ico sm" /></button>
  </section>;
}
export function DesktopSyncIndicator({ variant }: { variant: string }) {
  const { snapshot, unavailable } = useStatus();
  const label = busy.size ? "同步中" : syncStatusLabel(snapshot, unavailable);
  return <button class={`sync-ind sync-ind-${variant}${label ? " desktop-sync-attention" : ""}`} aria-label={statusText(label || "同步状态")} title={statusText(label || "同步状态")}
    onClick={e => { void refresh(); openMenu(e.currentTarget, close => <StatusPanel close={close} />, { label: t("同步状态"), placement: variant === "footer" ? "above" : undefined }); }}>
    <Icon name={label ? "cloudOff" : "cloudCheck"} cls="ico sm" />{label && <span>{statusText(label)}</span>}
  </button>;
}
