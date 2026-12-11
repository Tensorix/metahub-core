/** @jsxImportSource preact */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { newestFirst } from "../shared/library-order.ts";
import { api, type Db, type DocSummary, type PropType, type PropConfig, type Site } from "./api.ts";
import { NewSiteModal, SITES_CHANGED, openSiteMenu } from "./sites.tsx";
import { t, tIn } from "./i18n/t.ts";
import { openDocumentWindow } from "./document-window-actions.ts";
import { Icon } from "./icons.tsx";
import { PinnedList, PinnedSite } from "./pinned-list.tsx";
import { SiteFavicon } from "./site-favicon.tsx";
import { useSidebarPins, type ListKind } from "./sidebar-pins.ts";
import { BrandMark } from "./brand.tsx";
import { SyncIndicator } from "./sync-indicator.tsx";
import { clearDropMarks } from "./pointer-drag.ts";
import type { Navigate, View } from "./view.ts";
import { IS_DESKTOP_APP, pressed, tip } from "./shortcuts.ts";
import { Kbd } from "./kbd.tsx";
import { registerCommands } from "./commands.ts";
import { imeGhost } from "./keys.ts";
import { docPath } from "./crumb.ts";
import { undoableDelete } from "./undo.ts";
import {
  openMenu,
  MenuItem,
  MenuSep,
  openModal,
  closeModal,
  Modal,
  confirmDialog,
  promptDialog,
  toast,
} from "./ui.tsx";

interface SidebarProps {
  databases: Db[];
  docs: DocSummary[];
  /** Current view + the app's single navigation entry point (see view.ts). */
  view: View;
  navigate: Navigate;
  width: number;
  collapsed: boolean;
  onResize: (w: number) => void;
  onCollapse: () => void;
  onExpand: () => void;
  /** Show a dot on the settings entry: a core update is staged or available. */
  updatePending?: boolean;
  onError: (msg: string) => void;
  onOpenPalette: () => void;
}

let dragId: string | null = null;

// Sidebar list state — a purely local UI preference (per device, never
// replicated). Keys: "tab" (which list the sidebar shows: docs | db | sites;
// defaults to docs) and "dbHidden" (true = the collapsed-databases group is
// OPEN; it defaults to closed). Legacy "db"/"docs" fold booleans may linger in
// old storage; they're simply ignored.
const SEC_KEY = "mh.sb.sections";
type SbTab = ListKind;
interface SecState {
  tab?: SbTab;
  dbHidden?: boolean;
}
function loadSec(): SecState {
  try {
    return JSON.parse(localStorage.getItem(SEC_KEY) || "{}");
  } catch {
    return {};
  }
}

// The sidebar lists, in tab order (docs first — it's the primary surface).
const TABS: { key: SbTab; icon: string; label: string }[] = [
  { key: "docs", icon: "fileText", label: t("文档") },
  { key: "db", icon: "table", label: t("数据表") },
  { key: "sites", icon: "globe", label: t("站点") },
];

/** The replicated per-database fold flag (meta.collapsed): tucks site-facing /
 *  rarely-browsed tables into the section's tail "已折叠" group. */
function isDbCollapsed(db: Db): boolean {
  return db.meta?.collapsed === true;
}

export function Sidebar(props: SidebarProps) {
  const { view, navigate } = props;
  const databases = useMemo(() => newestFirst(props.databases), [props.databases]);
  const [expanded, setExpanded] = useState<Set<string>>(loadExpanded);
  const [version, setVersion] = useState<string | null>(null);
  const startResize = useResize(props.onResize);

  useEffect(() => {
    api.version().then((v) => setVersion(v.version)).catch(() => setVersion(null));
  }, []);

  const toggle = (id: string) => {
    const next = new Set(expanded);
    next.has(id) ? next.delete(id) : next.add(id);
    setExpanded(next);
    saveExpanded(next);
  };

  const [sec, setSec] = useState<SecState>(loadSec);
  const patchSec = (patch: Partial<SecState>) => {
    const next = { ...sec, ...patch };
    setSec(next);
    try {
      localStorage.setItem(SEC_KEY, JSON.stringify(next));
    } catch {
      /* private mode: list state just doesn't persist */
    }
  };

  // Which list the sidebar shows. Switching remounts the pane (key={tab}) with
  // a direction-aware slide; the ref gate keeps the very first render still.
  const tab = sec.tab ?? "docs";
  const pins = useSidebarPins(tab);
  const paneDir = useRef<"r" | "l">("r");
  const paneAnim = useRef(false);
  const setTab = (next: SbTab) => {
    if (next === tab) return;
    const idx = (k: SbTab) => TABS.findIndex((x) => x.key === k);
    paneDir.current = idx(next) > idx(tab) ? "r" : "l";
    paneAnim.current = true;
    patchSec({ tab: next });
  };

  // Sidebar-owned shortcuts (desktop shell only).
  const keysRef = useRef<(e: KeyboardEvent) => void>(() => {});
  keysRef.current = (e) => {
    const tabKey = pressed(e, "tabDocs") ? "docs" : pressed(e, "tabDb") ? "db" : pressed(e, "tabSites") ? "sites" : null;
    if (tabKey) {
      e.preventDefault();
      if (props.collapsed) props.onExpand();
      setTab(tabKey);
      return;
    }
    if (pressed(e, "newDb")) {
      e.preventDefault();
      openCreateDb((id) => navigate({ kind: "db", id }), props.onError);
      return;
    }
    if (pressed(e, "newDoc")) {
      e.preventDefault();
      newDoc(null);
    }
  };
  useEffect(() => {
    if (!IS_DESKTOP_APP) return;
    const on = (e: KeyboardEvent) => keysRef.current(e);
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, []);
  // Palette entries for sidebar-owned actions.
  const cmdRef = useRef<Record<string, () => void>>({});
  cmdRef.current = {
    newDoc: () => newDoc(null),
    newDb: () => openCreateDb((id) => navigate({ kind: "db", id }), props.onError),
    tabDocs: () => { if (props.collapsed) props.onExpand(); setTab("docs"); },
    tabDb: () => { if (props.collapsed) props.onExpand(); setTab("db"); },
    tabSites: () => { if (props.collapsed) props.onExpand(); setTab("sites"); },
  };
  useEffect(() => {
    const run = (k: string) => () => cmdRef.current[k]?.();
    return registerCommands([
      { id: "newDoc", label: t("新建文档"), en: tIn("en", "新建文档"), group: "create", icon: "fileText", shortcut: "newDoc", run: run("newDoc") },
      { id: "newDb", label: t("新建数据库"), en: tIn("en", "新建数据库"), group: "create", icon: "database", shortcut: "newDb", run: run("newDb") },
      { id: "tabDocs", order: 80, label: t("侧栏：文档"), en: tIn("en", "侧栏：文档"), group: "nav", icon: "fileText", shortcut: "tabDocs", run: run("tabDocs") },
      { id: "tabDb", order: 80, label: t("侧栏：数据表"), en: tIn("en", "侧栏：数据表"), group: "nav", icon: "table", shortcut: "tabDb", run: run("tabDb") },
      { id: "tabSites", order: 80, label: t("侧栏：站点"), en: tIn("en", "侧栏：站点"), group: "nav", icon: "globe", shortcut: "tabSites", run: run("tabSites") },
    ]);
  }, []);
  // Follow navigation: opening a doc (search result, backlink, history) should
  // reveal it in the list. Manual tab switches don't change the view, so they
  // never get yanked back. The id dep matters — doc→doc back/forward must
  // retrigger even though kind stays "doc".
  useEffect(() => {
    if (view.kind === "doc") {
      setTab("docs");
      const chain = docPath(view.id, props.docs, []).filter((s) => s.kind === "doc").map((s) => s.id);
      if (chain.some((id) => !expanded.has(id))) {
        const next = new Set(expanded);
        for (const id of chain) next.add(id);
        setExpanded(next);
        saveExpanded(next);
      }
    } else if (view.kind === "db") setTab("db");
    else if (view.kind === "site" || view.kind === "sites") setTab("sites");
  }, [view.kind, "id" in view ? view.id : "", props.docs]);

  // The 站点 pane's list. Fetched on each activation (cheap — keeps it honest
  // after CLI-side changes) and on SITES_CHANGED broadcasts from SitesView's
  // create/delete/rename flows. On error the pane just stays as it was.
  const [sites, setSites] = useState<Site[] | null>(null);
  useEffect(() => {
    if (tab !== "sites") return;
    const load = () => api.listSites().then(rows => setSites(newestFirst(rows))).catch(() => undefined);
    load();
    document.addEventListener(SITES_CHANGED, load);
    return () => document.removeEventListener(SITES_CHANGED, load);
  }, [tab]);

  // Sliding pill under the active tab. The label expands via a CSS 0fr→1fr
  // grid transition, so a one-shot measurement would capture a mid-flight
  // width; instead a ResizeObserver keeps retargeting the indicator's
  // transition while the button grows — it chases the label open, Notion-style.
  const tabsRef = useRef<HTMLDivElement>(null);
  const indReady = useRef(false);
  useLayoutEffect(() => {
    const wrap = tabsRef.current;
    const ind = wrap?.querySelector<HTMLElement>(".sb-tab-ind");
    if (!wrap || !ind) return;
    const move = () => {
      const btn = wrap.querySelector<HTMLElement>(".sb-tab.on");
      if (!btn) return;
      ind.style.transform = `translateX(${btn.offsetLeft}px)`;
      ind.style.width = `${btn.offsetWidth}px`;
    };
    if (indReady.current) move();
    else {
      // First paint: place the pill without a slide-in from x=0.
      ind.style.transition = "none";
      move();
      requestAnimationFrame(() => {
        ind.style.transition = "";
        indReady.current = true;
      });
    }
    const ro = new ResizeObserver(move);
    wrap.querySelectorAll(".sb-tab").forEach((b) => ro.observe(b));
    return () => ro.disconnect();
  }, [tab]);

  const guard = (fn: () => Promise<void>) => fn().catch((e) => props.onError(String(e.message)));

  // After deleting the entity currently on screen, replace (not push) to the
  // home view: a deleted entity must not stay reachable via forward.
  const leaveIfActive = (id: string) => {
    if ("id" in view && view.id === id) navigate({ kind: "empty" }, { replace: true });
  };

  const newDoc = (parent: string | null) =>
    guard(async () => {
      const doc = await api.createDocument({ title: "", ...(parent ? { parent_id: parent } : {}) });
      if (parent) expanded.add(parent);
      navigate({ kind: "doc", id: doc.id }, { focusTitle: true });
    });

  const onDrop = (srcId: string, tgt: DocSummary, where: "into" | "before" | "after") =>
    guard(async () => {
      if (srcId === tgt.id) return;
      if (isAncestor(props.docs, srcId, tgt.id)) return; // no cycles
      // One call handles both reparenting and sibling ordering — the core keeps
      // parent_id and order_key consistent for every drop position.
      await api.moveDocument(srcId, tgt.id, where);
      if (where === "into") expanded.add(tgt.id);
    });

  const pinMenuItem = (id: string, close: () => void) => (
    <MenuItem icon="pin" label={pins.ids.includes(id) ? t("取消置顶") : t("置顶")}
      onClick={() => { close(); pins.toggle(id); }} />
  );

  const dbMenu = (e: MouseEvent, db: Db) => {
    e.stopPropagation();
    openMenu(e, (close) => (
      <>
        {pinMenuItem(db.id, close)}
        <MenuItem
          icon="hash"
          label={t("复制 ID")}
          onClick={() => {
            close();
            navigator.clipboard?.writeText(db.id).then(() => toast(t("已复制 ID")));
          }}
        />
        <MenuItem
          icon="settings"
          label={t("重命名…")}
          onClick={async () => {
            close();
            const name = await promptDialog({ title: t("重命名数据库"), value: db.name });
            if (name && name !== db.name)
              guard(async () => {
                await api.updateDatabase(db.id, { name });
              });
          }}
        />
        <MenuItem
          icon={isDbCollapsed(db) ? "chevronDown" : "chevron"}
          label={isDbCollapsed(db) ? t("移出折叠组") : t("折叠此数据库")}
          onClick={() => {
            close();
            guard(async () => {
              await api.updateDatabase(db.id, { meta: { collapsed: !isDbCollapsed(db) } });
            });
          }}
        />
        <MenuSep />
        <MenuItem
          icon="trash"
          label={t("删除数据库")}
          danger
          onClick={async () => {
            close();
            const ok = await confirmDialog({
              title: t("删除数据库？"),
              message: t("「{name}」及其所有记录将被永久删除。", { name: db.name }),
              confirmLabel: t("删除"),
              danger: true,
            });
            if (ok)
              guard(() =>
                undoableDelete({
                  label: t("已删除「{title}」", { title: db.name }),
                  ids: [db.id],
                  run: () => api.deleteDatabase(db.id),
                  after: () => leaveIfActive(db.id),
                }),
              );
          }}
        />
      </>
    ));
  };

  const siteMenu = (e: MouseEvent, s: Site) => {
    e.stopPropagation();
    openSiteMenu(e, s, {
      pinAction: { pinned: pins.ids.includes(s.id), toggle: () => pins.toggle(s.id) },
      onOpenConfig: () => navigate({ kind: "site", name: s.name, tab: "config" }),
      onRenamed: (n) => {
        if (view.kind === "site" && view.name === s.name)
          navigate({ kind: "site", name: n, tab: view.tab }, { replace: true });
      },
      onDeleted: () => {
        if (view.kind === "site" && view.name === s.name)
          navigate({ kind: "empty" }, { replace: true });
      },
    });
  };

  const dbItem = (db: Db, dim = false) => (
    <div
      key={db.id}
      class={"navitem" + (dim ? " dim" : "") + (view.kind === "db" && view.id === db.id ? " active" : "")}
      onClick={() => navigate({ kind: "db", id: db.id })}
      onContextMenu={(e) => { e.preventDefault(); dbMenu(e, db); }}
    >
      <span class="emoji">{db.icon || "🗂️"}</span>
      <button class="label" style={{ textAlign: "left" }}>{db.name}</button>
      <span class="acts">
        <button {...tip(t("新建记录"))} onClick={e => {
          e.stopPropagation();
          guard(async () => {
            const rec = await api.createRecord(db.id, {});
            navigate({ kind: "db", id: db.id, rec: rec.id });
          });
        }}><Icon name="plus" cls="ico sm" /></button>
        <button {...tip(t("更多"))} onClick={(e) => dbMenu(e, db)}>
          <Icon name="dots" cls="ico sm" />
        </button>
      </span>
    </div>
  );

  const docMenu = (e: MouseEvent, d: DocSummary) => {
    e.stopPropagation();
    const row = (e.currentTarget as HTMLElement).closest<HTMLElement>(".navitem");
    const childCount = props.docs.filter((x) => x.parent_id === d.id).length;
    openMenu(e, (close) => (
      <>
        {pinMenuItem(d.id, close)}
        {window.metahubDesktop?.documents && <>
          <MenuItem icon="externalLink" label={t("在独立窗口中打开")} onClick={() => { close(); void openDocumentWindow(d.id); }} />
          <MenuSep />
        </>}
        <MenuItem icon="plus" label={t("新建子页")} onClick={() => { close(); newDoc(d.id); }} />
        <MenuItem
          icon="hash"
          label={t("复制 ID")}
          onClick={() => {
            close();
            navigator.clipboard?.writeText(d.id).then(() => toast(t("已复制 ID")));
          }}
        />
        <MenuItem
          icon="settings"
          label={t("重命名…")}
          onClick={async () => {
            close();
            const title = await promptDialog({ title: t("重命名文档"), value: d.title });
            if (title)
              guard(async () => {
                await api.updateDocument(d.id, { title });
              });
          }}
        />
        {d.parent_id && (
          <MenuItem
            icon="cornerUpRight"
            label={t("移到顶层")}
            onClick={() => {
              close();
              guard(async () => {
                await api.updateDocument(d.id, { parent_id: null });
              });
            }}
          />
        )}
        <MenuSep />
        <MenuItem
          icon="trash"
          label={t("删除")}
          danger
          onClick={async () => {
            close();
            const ids = docTreeIds(props.docs, d.id);
            guard(() =>
              undoableDelete({
                label: childCount
                  ? t("已删除「{title}」及 {n} 个子页", { title: d.title || t("无标题"), n: childCount })
                  : t("已删除「{title}」", { title: d.title || t("无标题") }),
                ids,
                run: () => deleteDocTree(props.docs, d.id),
                after: () => leaveIfActive(d.id),
              }),
            );
          }}
        />
      </>
    ), { highlightTarget: row });
  };

  const renderTree = (parentId: string | null, depth = 0) => {
    const children = props.docs.filter((d) => d.parent_id === parentId);
    return children.map(d => docItem(d, depth));
  };

  function docItem(d: DocSummary, depth: number, pinned = false) {
    const kids = props.docs.filter((x) => x.parent_id === d.id);
    const open = kids.length > 0 && expanded.has(d.id);
    return (
      <div key={d.id} class={depth ? "navchildren" : ""}>
        <div
          class={"navitem" + (view.kind === "doc" && view.id === d.id ? " active" : "")}
          draggable={!pinned}
          onClick={() => navigate({ kind: "doc", id: d.id })}
          onContextMenu={(e) => { e.preventDefault(); docMenu(e, d); }}
          onDragStart={(e) => { e.stopPropagation(); dragId = d.id; (e.currentTarget as HTMLElement).classList.add("dragging"); }}
          onDragEnd={(e) => { dragId = null; (e.currentTarget as HTMLElement).classList.remove("dragging"); clearDrop(); }}
          onDragOver={(e) => { e.preventDefault(); e.stopPropagation(); markDrop(e.currentTarget as HTMLElement, e); }}
          onDrop={(e) => {
            e.preventDefault(); e.stopPropagation();
            const where = dropWhere(e.currentTarget as HTMLElement, e);
            const src = dragId; dragId = null; clearDrop();
            if (src) onDrop(src, d, where);
          }}
        >
          <span
            class={"tw" + (open ? " open" : "")}
            onClick={(e) => { e.stopPropagation(); if (kids.length) toggle(d.id); }}
          >
            {kids.length > 0 && <Icon name="chevron" cls="ico sm" />}
          </span>
          <span class="emoji">
            <Icon name="file" cls="ico sm" />
          </span>
          <button class="label" style={{ textAlign: "left" }}>{d.title || t("无标题")}</button>
          <span class="acts">
            <button {...tip(t("新建子页"))} onClick={(e) => { e.stopPropagation(); newDoc(d.id); }}>
              <Icon name="plus" cls="ico sm" />
            </button>
            <button {...tip(t("更多"))} onClick={(e) => docMenu(e, d)}>
              <Icon name="dots" cls="ico sm" />
            </button>
          </span>
        </div>
        {open && renderTree(d.id, depth + 1)}
      </div>
    );
  }

  return (
    <div
      class={"sidebar" + (props.collapsed ? " collapsed" : "")}
      style={{ width: props.width, marginLeft: props.collapsed ? -props.width : undefined }}
    >
      <div class="sb-head">
        <div class="brand">
          <span class="mark"><BrandMark /></span>Metahub
        </div>
        {/* Mobile-only slot (CSS-gated): the phone home is the sidebar, so the
            ambient sync indicator lives up here; desktop uses the footer slot. */}
        <SyncIndicator variant="head" onOpen={() => navigate({ kind: "settings", sec: "offline" })} />
        {/* Mobile-only (CSS-gated, like the collapse button below): on the
            full-page home the shares/settings entries live up here as icon
            buttons instead of the desktop .sb-footer rows, freeing the bottom.
            The search button reveals the (mobile-hidden) search box below.
            Sites has no entry here — it's a first-class .sb-tabs tab now. */}
        <button class="sb-act" {...tip(t("搜索"), "search")} onClick={props.onOpenPalette}>
          <Icon name="search" cls="ico" />
        </button>
        <button
          class={"sb-act" + (view.kind === "shares" ? " active" : "")}
          {...tip(t("分享"))}
          onClick={() => navigate({ kind: "shares" })}
        >
          <Icon name="link" cls="ico" />
        </button>
        <button
          class={"sb-act" + (view.kind === "settings" ? " active" : "")}
          {...tip(t("设置"), "settings")}
          onClick={() => navigate({ kind: "settings" })}
        >
          <Icon name="settings" cls="ico" />
          {props.updatePending && <span class="nav-dot" {...tip(t("有可用更新"))} />}
        </button>
        <button class="iconbtn" {...tip(t("收起侧栏"), "sidebar")} onClick={props.onCollapse}>
          <Icon name="panelLeft" />
        </button>
      </div>

      {/* List switcher (Notion-style): active tab = icon+label pill, inactive
          = icon only. The + creates whatever the active tab holds. */}
      <div class="sb-tabs" role="tablist" ref={tabsRef}>
        <span class="sb-tab-ind" aria-hidden="true" />
        {TABS.map((tb) => (
          <button
            key={tb.key}
            role="tab"
            aria-selected={tab === tb.key}
            class={"sb-tab" + (tab === tb.key ? " on" : "")}
            {...tip(tb.label, tb.key === "docs" ? "tabDocs" : tb.key === "db" ? "tabDb" : "tabSites")}
            onClick={() => setTab(tb.key)}
          >
            <Icon name={tb.icon} cls="ico sm" />
            <span class="tab-label"><span>{tb.label}</span></span>
          </button>
        ))}
        <button
          class="add"
          {...(tab === "docs" ? tip(t("新建文档"), "newDoc") : tab === "db" ? tip(t("新建数据库"), "newDb") : tip(t("新建站点")))}
          onClick={() =>
            tab === "docs"
              ? newDoc(null)
              : tab === "db"
                ? openCreateDb((id) => navigate({ kind: "db", id }), props.onError)
                : openModal(<NewSiteModal onCreated={(s) => navigate({ kind: "site", name: s.name, tab: "config" })} />)}
        >
          <Icon name="plus" cls="ico sm" />
        </button>
      </div>

      <button class="sb-search" onClick={props.onOpenPalette}>
        <Icon name="search" cls="ico sm" />
        <span class="sb-search-ph">{t("搜索…")}</span>
        <Kbd id="search" />
      </button>

      <div class="sb-scroll">
        <div
          key={tab}
          class={"sb-pane" + (paneAnim.current ? (paneDir.current === "r" ? " in-r" : " in-l") : "")}
        >
          {tab === "docs" ? (
            <>
              <PinnedList kind="docs" source={props.docs} pins={pins} renderItem={d => docItem(d, 0, true)} />
              {!pins.all.collapsed && renderTree(null)}
              {props.docs.length === 0 && (
                <button class="navitem sb-empty" onClick={() => newDoc(null)}>
                  <Icon name="plus" cls="ico sm" />
                  <span>{t("还没有文档，新建一个")}</span>
                </button>
              )}
            </>
          ) : tab === "db" ? (
            <>
              <PinnedList kind="db" source={props.databases} pins={pins} renderItem={db => dbItem(db)} />
              {!pins.all.collapsed && databases.filter((db) => !isDbCollapsed(db)).map((db) => dbItem(db))}
              {props.databases.length === 0 && (
                <button class="navitem sb-empty" onClick={() => openCreateDb((id) => navigate({ kind: "db", id }), props.onError)}>
                  <Icon name="plus" cls="ico sm" />
                  <span>{t("还没有数据表，新建一个")}</span>
                </button>
              )}
              {!pins.all.collapsed && props.databases.some(isDbCollapsed) && (
                <>
                  <button class="sb-subfold" onClick={() => patchSec({ dbHidden: !sec.dbHidden })} aria-expanded={!!sec.dbHidden}>
                    <Icon name="chevron" cls={"ico sm chev" + (sec.dbHidden ? " open" : "")} />
                    <span>{t("已折叠 · {n}", { n: props.databases.filter(isDbCollapsed).length })}</span>
                  </button>
                  {sec.dbHidden && databases.filter(isDbCollapsed).map((db) => dbItem(db, true))}
                </>
              )}
            </>
          ) : (
            <>
              <PinnedList kind="sites" source={sites ?? []} pins={pins} renderItem={s =>
                <PinnedSite key={s.id} site={s} active={view.kind === "site" && view.name === s.name}
                  onOpen={() => navigate({ kind: "site", name: s.name })} onMenu={siteMenu} />} />
              {!pins.all.collapsed && (sites ?? []).map((s) => (
                <div
                  key={s.id}
                  class={"navitem" + (view.kind === "site" && view.name === s.name ? " active" : "")}
                  onClick={() => navigate({ kind: "site", name: s.name })}
                  onContextMenu={(e) => { e.preventDefault(); siteMenu(e, s); }}
                >
                  <span class="emoji">
                    <SiteFavicon site={s} fallback={<Icon name="globe" cls="ico sm" />} />
                  </span>
                  <span class="label">{s.title || s.name}</span>
                  <span class="acts">
                    <button {...tip(t("更多"))} onClick={(e) => siteMenu(e, s)}>
                      <Icon name="dots" cls="ico sm" />
                    </button>
                  </span>
                </div>
              ))}
              {sites?.length === 0 && (
                <button class="navitem sb-empty" onClick={() => openModal(<NewSiteModal onCreated={(s) => navigate({ kind: "site", name: s.name, tab: "config" })} />)}>
                  <Icon name="plus" cls="ico sm" />
                  <span>{t("还没有站点，新建一个")}</span>
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {/* Desktop-only slim status row (mobile hides it and uses the .sb-head
          icons): shares/settings as icon buttons, core version at the right. */}
      <div class="sb-footer">
        <button
          class={"sb-act" + (view.kind === "settings" ? " active" : "")}
          {...tip(t("设置"), "settings")}
          onClick={() => navigate({ kind: "settings" })}
        >
          <Icon name="settings" cls="ico sm" />
          {props.updatePending && <span class="nav-dot" {...tip(t("有可用更新"))} />}
        </button>
        <button
          class={"sb-act" + (view.kind === "shares" ? " active" : "")}
          {...tip(t("分享"))}
          onClick={() => navigate({ kind: "shares" })}
        >
          <Icon name="link" cls="ico sm" />
        </button>
        <SyncIndicator variant="footer" onOpen={() => navigate({ kind: "settings", sec: "offline" })} />
        {version && <span class="sbf-ver" {...tip(`Metahub Core v${version}`)}>v{version}</span>}
      </div>

      <div class="sb-resizer" onMouseDown={startResize} />
    </div>
  );
}

// ---- drag-drop visual helpers ----
// The sidebar tree has a three-way drop (into/before/after), so it marks
// targets itself; only the clearing is shared.
const clearDrop = clearDropMarks;
function dropWhere(el: HTMLElement, e: DragEvent): "into" | "before" | "after" {
  const r = el.getBoundingClientRect();
  const y = e.clientY - r.top;
  return y < r.height * 0.28 ? "before" : y > r.height * 0.72 ? "after" : "into";
}
function markDrop(el: HTMLElement, e: DragEvent) {
  clearDrop();
  el.classList.add("drop-" + dropWhere(el, e));
}

// ---- tree utilities ----
function isAncestor(docs: DocSummary[], ancestorId: string, nodeId: string): boolean {
  let cur = docs.find((d) => d.id === nodeId);
  while (cur) {
    if (cur.parent_id === ancestorId) return true;
    cur = docs.find((d) => d.id === cur!.parent_id);
  }
  return false;
}
const EXPANDED_KEY = "mh.sb.expanded";
function loadExpanded(): Set<string> {
  try {
    const raw = JSON.parse(localStorage.getItem(EXPANDED_KEY) || "[]");
    return new Set(Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}
function saveExpanded(s: Set<string>): void {
  try {
    localStorage.setItem(EXPANDED_KEY, JSON.stringify([...s]));
  } catch {
    /* private mode */
  }
}

function docTreeIds(docs: DocSummary[], id: string): string[] {
  return [id, ...docs.filter((d) => d.parent_id === id).flatMap((d) => docTreeIds(docs, d.id))];
}

async function deleteDocTree(docs: DocSummary[], id: string) {
  for (const child of docs.filter((d) => d.parent_id === id)) await deleteDocTree(docs, child.id);
  await api.deleteDocument(id);
}

// ---- sidebar resize ----
function useResize(onResize: (w: number) => void) {
  return (e: MouseEvent) => {
    e.preventDefault();
    const handle = e.currentTarget as HTMLElement;
    handle.classList.add("dragging");
    document.body.classList.add("col-resizing");
    const move = (ev: MouseEvent) => onResize(Math.max(210, Math.min(460, ev.clientX)));
    const up = () => {
      handle.classList.remove("dragging");
      document.body.classList.remove("col-resizing");
      removeEventListener("mousemove", move);
      removeEventListener("mouseup", up);
    };
    addEventListener("mousemove", move);
    addEventListener("mouseup", up);
  };
}

// ---- create-database modal ----
const TEMPLATES: Record<string, { name: string; type: PropType; config?: PropConfig }[]> = {
  blank: [{ name: t("名称"), type: "text" }],
  tasks: [
    { name: t("名称"), type: "text" },
    { name: t("状态"), type: "select", config: { options: [t("待办"), t("进行中"), t("已完成")] } },
    { name: t("优先级"), type: "select", config: { options: [t("高"), t("中"), t("低")] } },
    { name: t("截止"), type: "date" },
  ],
  crm: [
    { name: t("姓名"), type: "text" },
    { name: t("公司"), type: "text" },
    { name: t("分类"), type: "select", config: { options: [t("客户"), t("合作"), t("潜在")] } },
    { name: t("邮箱"), type: "url" },
  ],
};

function openCreateDb(
  onOpenDb: (id: string) => void,
  onError: (m: string) => void,
) {
  openModal(<CreateDbForm onOpenDb={onOpenDb} onError={onError} />);
}

function CreateDbForm(props: {
  onOpenDb: (id: string) => void;
  onError: (m: string) => void;
}) {
  const ICONS = ["🗂️", "🎯", "🤝", "📦", "📚", "💡", "🧩", "📊", "🗓️", "✅"];
  const TMPLS: [string, string, string][] = [
    ["blank", t("空白"), t("仅一个「名称」列")],
    ["tasks", t("任务"), t("状态·优先级·截止")],
    ["crm", t("联系人"), t("公司·分类·邮箱")],
  ];
  const [name, setName] = useState("");
  const [icon, setIcon] = useState(ICONS[0]!);
  const [tmpl, setTmpl] = useState("blank");
  const busy = useRef(false);

  const create = async () => {
    if (busy.current) return;
    busy.current = true;
    try {
      const db = await api.createDatabase({ name: name.trim() || t("未命名数据库"), icon });
      for (const spec of TEMPLATES[tmpl] ?? TEMPLATES.blank!)
        await api.createProperty({ db: db.id, name: spec.name, type: spec.type, config: spec.config });
      closeModal();
      props.onOpenDb(db.id);
      toast(t("已创建数据库「{name}」", { name: db.name }));
    } catch (e) {
      props.onError(String((e as Error).message));
    } finally {
      busy.current = false;
    }
  };

  return (
    <Modal
      title={t("新建数据库")}
      sub={t("创建一个带属性列的结构化数据表。")}
      footer={
        <>
          <button class="btn btn-secondary" onClick={closeModal}>{t("取消")}</button>
          <button class="btn btn-primary" onClick={create}>{t("创建")}</button>
        </>
      }
    >
      <div class="field-label">{t("名称")}</div>
      <input
        class="text-input"
        autofocus
        placeholder={t("例如：项目、客户、库存…")}
        value={name}
        onInput={(e) => setName((e.target as HTMLInputElement).value)}
        onKeyDown={(e) => e.key === "Enter" && !imeGhost(e) && create()}
      />
      <div class="field-label">{t("图标")}</div>
      <div class="icon-pick">
        {ICONS.map((ic) => (
          <button key={ic} class={ic === icon ? "sel" : ""} onClick={() => setIcon(ic)}>{ic}</button>
        ))}
      </div>
      <div class="field-label">{t("模板")}</div>
      <div class="tmpl">
        {TMPLS.map(([k, t, d]) => (
          <button key={k} class={k === tmpl ? "sel" : ""} onClick={() => setTmpl(k)}>
            <div class="tt">{t}</div>
            <div class="td">{d}</div>
          </button>
        ))}
      </div>
    </Modal>
  );
}
