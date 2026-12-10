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
  const [openDetail, setOpenDetail] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const places = snapshot?.places.filter(p => p.url && p.freshness !== "disabled") ?? [];
  const summary = syncStatusLabel(snapshot, unavailable);
  const hasWarning = unavailable || places.some(p => p.freshness === "error" || failures.has(p.url!));
  const allCurrent = Boolean(snapshot) && places.length > 0 && !hasWarning && places.every(p => p.freshness === "current");

  const toggleDetail = (url: string) => setOpenDetail(cur => (cur === url ? null : url));
  const copyDetail = async (url: string) => {
    try {
      await navigator.clipboard.writeText(connectionDetails(url));
      setCopiedUrl(url);
      setTimeout(() => setCopiedUrl(cur => (cur === url ? null : cur)), 1600);
    } catch { /* Details remain selectable. */ }
  };

  return <section class="desktop-sync-panel" aria-label={t("同步状态")}>
    <header class="desktop-sync-head">
      <div class="desktop-sync-head-row">
        <strong>{t("同步状态")}</strong>
        <span class={`desktop-sync-badge${hasWarning ? " is-warning" : allCurrent ? " is-current" : ""}`}>
          <span class="desktop-sync-dot" aria-hidden="true" />
          {statusText(summary || (allCurrent ? "当前版本已确认" : "等待确认"))}
        </span>
      </div>
      <p class={unavailable ? "is-warning" : undefined} role="status">
        {statusText(unavailable ? "状态暂不可用" : "可继续使用本地内容")}
      </p>
    </header>
    <div class="desktop-sync-sep" />
    <div class="desktop-sync-list">
      {!snapshot && !unavailable && <p class="desktop-sync-empty">{t("正在读取状态…")}</p>}
      {places.map(p => {
        const url = p.url!;
        const isBusy = busy.has(url);
        const failed = failures.has(url);
        const isWarning = p.freshness === "error" || failed;
        const isCurrent = p.freshness === "current" && !failed;
        const hasDetails = Boolean(p.error || failed);
        const expanded = hasDetails && openDetail === url;
        const statusKey = failed
          ? "重试未完成，请稍后再试"
          : p.freshness === "error"
            ? "同步暂未完成"
            : p.freshness === "behind"
              ? "等待同步"
              : p.freshness === "current"
                ? "当前版本已确认"
                : "等待确认";
        return <div class={`desktop-sync-row${isWarning ? " is-warning" : isCurrent ? " is-current" : ""}${expanded ? " is-expanded" : ""}`} key={url}>
          <span class="desktop-sync-place-icon" aria-hidden="true"><Icon name={p.kind === "bucket" ? "bucket" : "server"} cls="ico sm" /></span>
          <div class="desktop-sync-place-body">
            <div class="desktop-sync-row-head">
              <strong title={p.label}>{p.label}</strong>
              {(isBusy || p.freshness !== "current") ? (
                <button
                  type="button"
                  class={`desktop-sync-action${isWarning ? " is-primary" : ""}`}
                  disabled={unavailable || isBusy}
                  onClick={e => { e.stopPropagation(); void retry(url); }}
                >
                  {isBusy && <span class="sync-ring" aria-hidden="true" />}
                  <span>{statusText(isBusy ? "同步中" : p.freshness === "error" || failed ? "重试同步" : "立即同步")}</span>
                </button>
              ) : (
                <span class="desktop-sync-ok-mark" aria-hidden="true"><Icon name="check" cls="ico" /></span>
              )}
            </div>
            <div class="desktop-sync-status-line">
              <span class="desktop-sync-dot" aria-hidden="true" />
              <span class="desktop-sync-place-status" role="status">{statusText(statusKey)}</span>
            </div>
            <div class="desktop-sync-foot-line">
              <small>{p.syncedAt ? t("上次同步成功") + " · " + timeAgo(p.syncedAt) : t("尚未完成首次同步")}</small>
              {hasDetails && (
                <button
                  type="button"
                  class="desktop-sync-detail-btn"
                  aria-expanded={expanded}
                  onClick={() => toggleDetail(url)}
                >
                  <span>{t("技术详情")}</span>
                  <Icon name="chevron" cls="ico" />
                </button>
              )}
            </div>
            {expanded && (
              <div class="desktop-sync-diag">
                <p>{connectionDetails(url)}</p>
                <button type="button" class="desktop-sync-copy" onClick={() => void copyDetail(url)}>
                  {copiedUrl === url ? t("已复制") : t("复制详情")}
                </button>
              </div>
            )}
          </div>
        </div>;
      })}
      {snapshot && !places.length && <p class="desktop-sync-empty">{t("尚未设置同步")}</p>}
    </div>
    <div class="desktop-sync-sep" />
    <button type="button" class="desktop-sync-manage" onClick={() => { close(); location.hash = "/settings?sec=backup"; }}><Icon name="settings" cls="ico sm" /><span>{t("管理同步连接")}</span><Icon name="chevron" cls="ico sm" /></button>
  </section>;
}
export function DesktopSyncIndicator({ variant }: { variant: string }) {
  const { snapshot, unavailable } = useStatus();
  const isSyncing = busy.size > 0;
  const raw = syncStatusLabel(snapshot, unavailable);
  const loading = !snapshot && !unavailable;
  const label = isSyncing ? "同步中" : raw;
  const attention = Boolean(raw) && !loading && !isSyncing;
  const shownLabel = isSyncing || attention ? label : "";
  return <button type="button" class={`sync-ind sync-ind-${variant}${attention ? " desktop-sync-attention" : ""}`} aria-label={statusText(label || "同步状态")} title={statusText(label || "同步状态")}
    onClick={e => { void refresh(); openMenu(e.currentTarget, close => <StatusPanel close={close} />, { label: t("同步状态"), placement: variant === "footer" ? "above" : undefined }); }}>
    {isSyncing || loading ? <span class="sync-ring" aria-hidden="true" /> : <Icon name={raw === "等待同步" ? "cloudUp" : attention ? "cloudOff" : "cloudCheck"} cls="ico sm" />}
    {shownLabel && <span>{statusText(shownLabel)}</span>}
  </button>;
}
