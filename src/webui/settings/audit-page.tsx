/** @jsxImportSource preact */
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  api,
  type AuditEntity,
  type AuditEntry,
  type AuditEntryDetail,
  type NodeInfo,
} from "../api.ts";
import { Icon } from "../icons.tsx";
import { timeAgo } from "../date.ts";
import { t } from "../i18n/t.ts";
import { fmtDate } from "../i18n/fmt.ts";
import { toast, confirmDialog } from "../ui.tsx";
import { KindBadge, fmtVal } from "../history.tsx";
import { groupLabel } from "../hist-diff.ts";
import { SYNCED_EVENT } from "../data/replica.ts";
import { PageHeader } from "./primitives.tsx";
import { pageLabel } from "./nav.ts";
import { useSkeletonRows, SkelLines } from "../skeleton.tsx";

// The workspace audit page: the global change feed (core/audit.ts) rendered as
// a Notion-style activity list, with actor filtering and per-entry rollback.
// Its reason to exist: AI agents drive the CLI against the same hub — every
// agent-minted txn carries the "ai" actor tag, so this page is where you
// review what the agent did and undo a bad batch in one click.

const PAGE_SIZE = 50;

const DATASET_LABEL: Record<string, string> = {
  records: t("记录"),
  documents: t("文档"),
  properties: t("字段"),
  databases: t("数据库"),
  sites: t("站点"),
  site_channels: t("站点渠道"),
  site_files: t("站点文件"),
  doc_blocks: t("文档块"),
  blob_policy: t("附件策略"),
};

type Filter = "all" | "ai" | "self" | "others";

function entityVerb(e: AuditEntity): string {
  if (e.created) return t("创建");
  if (e.deleted) return t("删除");
  return t("修改##audit");
}

function entityHash(e: AuditEntity): string | null {
  if (e.dataset === "records" && e.database_id)
    return `#/db/${encodeURIComponent(e.database_id)}/${encodeURIComponent(e.id)}`;
  if (e.dataset === "documents") return `#/doc/${encodeURIComponent(e.id)}`;
  if (e.dataset === "databases") return `#/db/${encodeURIComponent(e.id)}`;
  if (e.dataset === "properties" && e.database_id)
    return `#/db/${encodeURIComponent(e.database_id)}`;
  return null;
}

/** Who did it — only when it is NOT the default (this device, by hand): AI
 *  runs and other devices get a badge, so the common case stays quiet. */
function ActorBadge({ entry, nodeName }: { entry: AuditEntry; nodeName: (id: string) => string | null }) {
  if (entry.actor === "ai") return <span class="audit-actor ai">AI</span>;
  if (entry.actor) return <span class="audit-actor">{entry.actor}</span>;
  const name = nodeName(entry.node_id);
  return name ? <span class="audit-actor node">{name}</span> : null;
}

/** One entity line inside an expanded entry: per-field old→new diffs. */
function EntityDiffs({ ent, created }: { ent: AuditEntryDetail["entities"][number]; created: boolean }) {
  const diffs = [...ent.diffs, ...ent.block_diffs];
  if (!diffs.length) return null;
  return (
    <div class="hist-fields">
      {diffs.map((d) => (
        <div key={d.col} class="hist-field">
          <span class="fname">{d.label === "block" ? t("段落") : d.label}</span>
          {!created && (
            <span class="old" title={d.before_unknown ? "?" : fmtVal(d.before)}>
              {d.before_unknown ? "?" : fmtVal(d.before)}
            </span>
          )}
          {!created && <span class="arr">→</span>}
          <span class="new" title={fmtVal(d.after)}>
            {fmtVal(d.after)}
          </span>
        </div>
      ))}
    </div>
  );
}

export function AuditPage() {
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [nodes, setNodes] = useState<NodeInfo[]>([]);
  const [details, setDetails] = useState<Map<string, AuditEntryDetail>>(new Map());
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [flash, setFlash] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  // Newest version currently shown — SYNCED_EVENT refetches flash-mark
  // anything newer ("the AI just did this" cue, same as quickboard).
  const headRef = useRef<string | null>(null);
  const [skelRows, rememberRows] = useSkeletonRows("audit", 6);

  // null = this device (unlabeled — it's the default actor).
  const nodeName = (id: string): string | null => {
    const n = nodes.find((n) => n.node_id === id);
    if (n?.self) return null;
    return n?.label || id.slice(0, 8);
  };
  const request = useRef(0);
  const filterEpoch = useRef(0);
  const [floor, setFloor] = useState<string | null>(null);
  const query = {
    limit: PAGE_SIZE,
    actor: filter === "ai" ? "ai" : undefined,
    device: filter === "self" || filter === "others" ? filter : undefined,
  };

  useEffect(() => {
    api.nodes().then(setNodes).catch(() => {});
  }, []);

  const load = (opts: { flashNew?: boolean } = {}) => {
    const generation = ++request.current;
    setLoadingMore(false);
    api
      .auditList(query)
      .then((page) => {
        if (generation !== request.current) return;
        setFloor(page.history_floor);
        if (opts.flashNew && headRef.current) {
          const head = headRef.current;
          const fresh = page.entries.filter((e) => e.version > head).map((e) => e.version);
          if (fresh.length) {
            setFlash(new Set(fresh));
            setTimeout(() => setFlash(new Set()), 1500);
          }
        }
        headRef.current = page.entries[0]?.version ?? headRef.current;
        setEntries(page.entries);
        rememberRows(page.entries.length);
        setNext(page.next);
      })
      .catch((e) => {
        if (generation !== request.current) return;
        setEntries((cur) => cur ?? []);
        toast(String((e as Error).message), { tone: "error" });
      });
  };

  useEffect(() => {
    setEntries(null);
    setNext(null);
    setDetails(new Map());
    setExpanded(new Set());
    headRef.current = null;
    load();
    // Live: any synced change (own edits, agent CLI writes via the SSE poke,
    // peer sync) re-pulls the first page. Debounced by live.ts already.
    const onSync = () => load({ flashNew: true });
    document.addEventListener(SYNCED_EVENT, onSync);
    return () => {
      filterEpoch.current++;
      request.current++;
      document.removeEventListener(SYNCED_EVENT, onSync);
    };
  }, [filter]);

  const [loadingMore, setLoadingMore] = useState(false);
  const loadMore = () => {
    if (!next || loadingMore) return;
    const generation = request.current;
    setLoadingMore(true);
    api
      .auditList({ ...query, before: next })
      .then((page) => {
        if (generation !== request.current) return;
        setEntries((cur) => [...(cur ?? []), ...page.entries]);
        setNext(page.next);
      })
      .catch((e) => { if (generation === request.current) toast(String((e as Error).message)); })
      .finally(() => {
        if (generation === request.current) setLoadingMore(false);
      });
  };

  const toggle = (e: AuditEntry) => {
    const key = e.txn ?? e.version;
    const open = new Set(expanded);
    if (open.has(key)) {
      open.delete(key);
      setExpanded(open);
      return;
    }
    open.add(key);
    setExpanded(open);
    if (e.txn && !details.has(e.txn)) {
      const epoch = filterEpoch.current;
      api
        .auditEntry(e.txn)
        .then((d) => { if (epoch === filterEpoch.current) setDetails((m) => new Map(m).set(e.txn!, d)); })
        .catch((err) => { if (epoch === filterEpoch.current) toast(String((err as Error).message)); });
    }
  };

  const revert = async (e: AuditEntry) => {
    if (!e.txn) return;
    const generation = request.current;
    const ok = await confirmDialog({
      title: t("撤销这组改动"),
      message: t(
        "会以一次新的正向修改还原到改动前的状态，本身也会记入审计，可以再撤销。之后被其他编辑覆盖过的字段会保留，不会被回退。",
      ),
      confirmLabel: t("撤销改动"),
      danger: true,
    });
    if (!ok) return;
    setBusy(e.txn);
    try {
      const r = await api.auditRevert(e.txn);
      const kept = r.skipped_registers + r.skipped_rows;
      toast(
        kept
          ? t("已恢复 {n} 项，保留了 {kept} 项更晚的编辑", {
              n: r.restored_registers + r.removed_rows,
              kept,
            })
          : r.changed
            ? t("已恢复 {n} 项", { n: r.restored_registers + r.removed_rows })
            : t("无需恢复：已是改动前的状态"),
      );
      if (generation === request.current) load();
    } catch (err) {
      toast(String((err as Error).message));
    } finally {
      setBusy(null);
    }
  };

  const visible = entries ?? [];

  // Time-bucketed like the doc history timeline (今天/昨天/本周/…).
  const groups = useMemo(() => {
    const out: { label: string; items: AuditEntry[] }[] = [];
    for (const e of visible) {
      const label = groupLabel(e.at);
      if (out[out.length - 1]?.label !== label) out.push({ label, items: [] });
      out[out.length - 1]!.items.push(e);
    }
    return out;
  }, [visible]);

  const FILTERS: { id: Filter; label: string }[] = [
    { id: "all", label: t("全部") },
    { id: "ai", label: t("AI 操作") },
    { id: "self", label: t("这台设备") },
    { id: "others", label: t("其他设备") },
  ];

  return (
    <>
      <PageHeader
        title={pageLabel("audit")}
        sub={t("工作区里每一次改动：谁、什么时候、改了什么。AI 通过命令行做的操作会标出来，可以逐条检查并撤销。")}
      />
      <div class="audit-filters">
        {FILTERS.map((f) => (
          <button
            key={f.id}
            class={"audit-chip" + (filter === f.id ? " on" : "")}
            onClick={() => setFilter(f.id)}
          >
            {f.id === "ai" && <span class="audit-chip-dot" />}
            {f.label}
          </button>
        ))}
      </div>
      <div class="audit-feed">
        {entries === null && (
          <div class="audit-group skel-list" role="status" aria-busy="true" aria-label={t("正在加载")}>
            <div class="audit-group-label">
              <span class="skel-b skel-s" style="width:4ch;height:11px;display:inline-block" />
            </div>
            {Array.from({ length: skelRows }, (_, i) => (
              <div class="audit-item skel" key={i} style={`--i:${Math.min(i, 4)}`}>
                <div class="audit-item-line">
                  <span class="skel-b skel-when" />
                  <span class="skel-b skel-t" />
                </div>
              </div>
            ))}
          </div>
        )}
        {entries !== null && visible.length === 0 && (
          <div class="muted pad">
            {filter === "ai" ? t("还没有 AI 操作的记录。") : t("暂无改动记录。")}
          </div>
        )}
        {groups.map((g) => (
          <div key={g.label} class="audit-group">
            <div class="audit-group-label">{g.label}</div>
            {g.items.map((e) => {
              const open = expanded.has(e.txn ?? e.version);
              const detail = e.txn ? details.get(e.txn) : undefined;
              return (
                <div
                  key={e.txn ?? e.version}
                  class={"audit-item" + (flash.has(e.version) ? " flash" : "")}
                >
                  <div class="audit-item-line" onClick={() => toggle(e)}>
                    <span class="audit-when" title={fmtDate(e.at, "dateTime")}>
                      {timeAgo(e.at)}
                    </span>
                    <ActorBadge entry={e} nodeName={nodeName} />
                    <KindBadge kind={e.kind} />
                    <span class="audit-summary">
                      {e.entities.map((ent, i) => (
                        <span key={ent.dataset + ent.id}>
                          {i > 0 && "、"}
                          {entityVerb(ent)}
                          {DATASET_LABEL[ent.dataset] ?? ent.dataset}
                          <a
                            class="audit-ent"
                            href={entityHash(ent) ?? undefined}
                            onClick={(ev) => ev.stopPropagation()}
                          >
                            {ent.label || ent.id.slice(0, 12)}
                          </a>
                          {ent.database_label && ent.dataset !== "databases" && (
                            <span class="audit-dbname">（{ent.database_label}）</span>
                          )}
                        </span>
                      ))}
                    </span>
                    <span class="audit-spacer" />
                    {e.txn && (
                      <button
                        class="btn btn-ghost audit-revert"
                        disabled={busy === e.txn || detail?.can_revert === false || Boolean(floor && e.version<=floor)}
                        title={t("以一次新的正向修改撤销这组改动")}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          void revert(e);
                        }}
                      >
                        <Icon name="history" cls="ico sm" />
                        {t("撤销##audit")}
                      </button>
                    )}
                    <Icon name={open ? "chevronDown" : "chevron"} cls="ico sm audit-caret" />
                  </div>
                  {open && (
                    <div class="audit-detail">
                      {!e.txn && <div class="muted">{t("早期版本的改动，仅可查看摘要。")}</div>}
                      {e.txn && !detail && <SkelLines n={2} />}
                      {detail?.revert_reason && <div class="muted">{t("本机缺少完整历史，无法撤销这次操作。")}</div>}
                      {detail?.entities.map((ent) => (
                        <div key={ent.dataset + ent.id} class="audit-detail-ent">
                          {detail.entities.length > 1 && (
                            <div class="audit-detail-ent-name">
                              {DATASET_LABEL[ent.dataset] ?? ent.dataset}·{ent.label || ent.id}
                            </div>
                          )}
                          {(ent.blocks_changed > 0 || ent.blocks_deleted > 0) && (
                            <div class="audit-blocks muted">
                              {ent.blocks_changed > 0 && t("{n} 块修改", { n: ent.blocks_changed })}
                              {ent.blocks_changed > 0 && ent.blocks_deleted > 0 && t("，")}
                              {ent.blocks_deleted > 0 && t("{n} 块删除", { n: ent.blocks_deleted })}
                            </div>
                          )}
                          <EntityDiffs ent={ent} created={ent.created} />
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ))}
        {/* Quiet tail: a text button while there is more, an end-of-list rule
            once exhausted — the retention note only matters when you've hit it. */}
        {next ? (
          <button class={"audit-more" + (loadingMore ? " loading" : "")} onClick={loadMore} disabled={loadingMore}>
            <Icon name={loadingMore ? "spinner" : "chevronDown"} cls={"ico sm" + (loadingMore ? " spin" : "")} />
            {t("显示更早的记录")}
          </button>
        ) : (
          entries !== null && visible.length > 0 && (
            <div class="audit-end">{floor ? t("已显示本机记录，部分早期历史已合并。") : t("已显示本机全部操作记录。")}</div>
          )
        )}
      </div>
    </>
  );
}
