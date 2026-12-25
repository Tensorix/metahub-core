/** @jsxImportSource preact */
import { installSelectionPaint } from "./text-selection/paint";
import { dataVersionRange } from "../core/sync/data-version.ts";
import { UpgradePrompt, UpgradeWarning } from "./settings/upgrade-prompt.tsx";
import { render, type ComponentChildren } from "preact";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { api, type Db, type DocSummary, type Hit, NAV_INVALIDATE } from "./api.ts";
import { primeDocTitles } from "./doc-titles.ts";
import {
  resumeReplicaIfEnabled,
  replicaActive,
  replicaEnabled,
  clientMode,
  detectOriginMode,
  ensurePwaRegistration,
  startReplica,
  onReplicaStatus,
  replicaStatus,
  syncReplicaNow,
  isNoOrigin,
  REPLICA_LIFECYCLE_EVENT,
  type ReplicaLifecycle,
} from "./data/replica.ts";
import { Enroll } from "./enroll.tsx";
import { Icon } from "./icons.tsx";
import { Sidebar } from "./sidebar.tsx";
import { DatabaseView } from "./table.tsx";
import { DocView, type DocMode, type DocViewHandle } from "./editor.tsx";
import { SettingsView } from "./settings.tsx";
import { resolvePage, pageLabel } from "./settings/nav.ts";
import { LANG_KEY, resolveLocale } from "./i18n/locale.ts";
import { t, tIn } from "./i18n/t.ts";
import { cmpVer } from "./version.ts";
import { SitesView, SiteView, openSiteMenu } from "./sites.tsx";
import type { Site } from "./api.ts";
import { openShareModal } from "./share-modal.tsx";
import { ShareView } from "./shares-view.tsx";
import { SyncIndicator } from "./sync-indicator.tsx";
import { syncBrandFavicon } from "./brand.tsx";
import { subscribeBrand } from "./brand-preference.ts";
import { syncResolvedTheme, syncThemeColor } from "./theme.ts";
import { useHistoryNav, goBack, goForward } from "./nav-history.ts";
import { pressed, tip } from "./shortcuts.ts";
import { OPEN_PALETTE, openEntry, openPalette, type PaletteMode } from "./palette.tsx";
import { registerCommands } from "./commands.ts";
import { recordRecent } from "./recents.ts";
import { docPath } from "./crumb.ts";
import { undoableDelete } from "./undo.ts";
import { SkelLines } from "./skeleton.tsx";
import { type Navigate, type View, parseHash, viewToHash } from "./view.ts";
import { QuickNote } from "./quicknote/quicknote.tsx";
import { OpenInQuickNote } from "./quicknote/open-button.tsx";
import { QuickBoard } from "./quickboard/quickboard.tsx";
import { ensureLive } from "./live.ts";
import { ImagePreviewWindow } from "./media/image-preview-window.tsx";
import { DocumentWindow } from "./document-window.tsx";
import { openDocumentWindow } from "./document-window-actions.ts";
import { DOCUMENT_RECOVER } from "./document-lifecycle.ts";
import { FileEditorWindow } from "./fileviewer/file-editor.tsx";
import { DocHistoryPanel } from "./history.tsx";
import { DbActivityPanel } from "./history-record.tsx";
import { databaseToCsv, relationTitleMaps, downloadText, safeFilename } from "./export.ts";
import {
  UiHost,
  openMenu,
  MenuItem,
  MenuSep,
  confirmDialog,
  promptDialog,
  toast,
  MOBILE_MQ,
  SnippetText,
  ErrorBar,
} from "./ui.tsx";

// Single-page Preact app: browse/edit databases (Notion-like tables) and
// documents (block WYSIWYG). All writes go through /api/*, which call the same
// core functions the CLI uses, so changes land in the CRDT oplog and replicate.
// The View type and its hash mapping live in src/webui/view.ts.

// Drive the mobile navigation model off device capability, not UA sniffing: a
// narrow window only flips to the full-page-sidebar layout on a *touch* device
// (coarse pointer) — so resizing a desktop window never snaps it into mobile,
// which was the source of the size jitter. Rotation/resize still update live.
// Same query the mobile CSS in src/webui/styles.css keys off, so JS+CSS lockstep.
function useIsMobile(): boolean {
  const [m, setM] = useState(
    () => typeof window !== "undefined" && window.matchMedia(MOBILE_MQ).matches,
  );
  useEffect(() => {
    const mq = window.matchMedia(MOBILE_MQ);
    const on = () => setM(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return m;
}

function App() {
  useEffect(() => {
    syncBrandFavicon();
    return subscribeBrand(syncBrandFavicon);
  }, []);
  const [databases, setDatabases] = useState<Db[]>([]);
  const [docs, setDocs] = useState<DocSummary[]>([]);
  const [view, setView] = useState<View>(() => parseHash(location.hash));
  const [error, setError] = useState("");
  const [sbCollapsed, setSbCollapsed] = useState(false);
  const [sbWidth, setSbWidth] = useState(268);
  const [docMode, setDocMode] = useState<DocMode>("blocks");
  const [docWide, setDocWide] = useState(false);
  // Deep links can name a db before the nav lists arrive (or a bogus id);
  // distinguishes "still loading" from "genuinely not found" below.
  const [navReady, setNavReady] = useState(false);
  const [updatePending, setUpdatePending] = useState(false);
  const [docHistory, setDocHistory] = useState(false);
  const [dbActivity, setDbActivity] = useState(false);
  const [replicaSt, setReplicaSt] = useState(() => replicaStatus());
  const [saveFlash, setSaveFlash] = useState(false);
  const [kbdPulse, setKbdPulse] = useState(false);
  const docHandleRef = useRef<DocViewHandle | null>(null);
  const pendingFocusTitle = useRef(false);
  const hadBucketWork = useRef(false);
  // Holds the latest ⌘S/Ctrl+S handler so the once-bound keydown listener below
  // always sees current saveState/view without re-subscribing. Returns true when
  // it handled the key (caller then preventDefaults the browser "save page").
  const saveHotkeyRef = useRef<(() => boolean) | null>(null);
  const isMobile = useIsMobile();
  // Desktop windows have no browser chrome, so the topbar grows back/forward
  // buttons (and shortcuts below); the actual traversal is the browser's own.
  const isDesktop = typeof window !== "undefined" && !!window.metahubDesktop;
  const { canGoBack, canGoForward } = useHistoryNav();

  const onError = useCallback((m: string) => setError(m), []);
  const registerDocHandle = useCallback((handle: DocViewHandle | null) => {
    docHandleRef.current = handle;
    if (handle && pendingFocusTitle.current) {
      pendingFocusTitle.current = false;
      handle.focusTitle();
    }
  }, []);

  const reloadNav = useCallback(async () => {
    const [d, o] = await Promise.all([api.listDatabases(), api.listDocuments()]);
    setDatabases(d);
    setDocs(o);
    primeDocTitles(o, d); // free ride for [[doclink]] title resolution
    setNavReady(true);
  }, []);

  useEffect(() => {
    reloadNav().catch((e) => onError(String(e.message)));
  }, [reloadNav]);

  // Any successful database/document mutation (api.ts dispatches NAV_INVALIDATE)
  // refreshes the nav here — the single subscription replaces the manual
  // reloadNav() calls that used to be scattered across every mutation site.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const on = () => {
      clearTimeout(timer);
      timer = setTimeout(() => reloadNav().catch((e) => onError(String(e.message))), 80);
    };
    document.addEventListener(NAV_INVALIDATE, on);
    return () => {
      clearTimeout(timer);
      document.removeEventListener(NAV_INVALIDATE, on);
    };
  }, [reloadNav, onError]);

  // Offline replica: if this browser enabled it (settings → 离线副本), boot
  // the DB worker and nudge a sync; api.ts routes data calls to it once ready.
  // Skip inside the desktop shell: there the local sidecar is the data home, so
  // the renderer stays a pure window onto it — a renderer-side OPFS replica would
  // be redundant and (via api.ts's replicaActive() routing) shadow the sidecar's
  // on-disk DB. A leftover mh_replica flag from a prior version is ignored here.
  useEffect(() => {
    if (clientMode().surface === "desktop") return;
    resumeReplicaIfEnabled();
  }, []);

  useEffect(() => onReplicaStatus((s) => setReplicaSt({ ...s })), []);

  useEffect(() => {
    const pending = Boolean(replicaSt.bucketDirty || replicaSt.bucketSyncing);
    if (pending) {
      hadBucketWork.current = true;
      setSaveFlash(false);
      return;
    }
    if (!hadBucketWork.current || replicaSt.bucketError) return;
    hadBucketWork.current = false;
    setSaveFlash(true);
    const timer = setTimeout(() => setSaveFlash(false), 900);
    return () => clearTimeout(timer);
  }, [replicaSt.bucketDirty, replicaSt.bucketSyncing, replicaSt.bucketError]);

  // PWA: register the service worker only for a replica-holding client (trusted
  // device or no-origin bucket home). A lightweight online-only window keeps no
  // SW — a leftover one would intercept /api/* and surface a raw offline
  // ERR_CONNECTION_REFUSED — so ensurePwaRegistration() tears any stale one down.
  // Deferred behind detectOriginMode() so clientMode() (isNoOrigin) is settled
  // first; it also wires the one-shot auto-reload when a new SW version takes over.
  useEffect(() => {
    void detectOriginMode().then(() => ensurePwaRegistration());
  }, []);

  // Online/offline indicator: phase 1 offline is a stale read-only mirror, so
  // surface the state instead of letting writes fail mysteriously.
  const [offline, setOffline] = useState(typeof navigator !== "undefined" && !navigator.onLine);
  useEffect(() => {
    const on = () => setOffline(false);
    const off = () => setOffline(true);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, []);

  // Desktop only, no network: light the "设置" sidebar dot if a newer core is
  // already staged on disk (installed > running) — typically downloaded by the
  // app's silent startup auto-updater — and only waiting for a restart.
  useEffect(() => {
    const cu = typeof window !== "undefined" ? window.metahubDesktop?.coreUpdate : undefined;
    if (!cu) return;
    Promise.all([
      api.version().then((v) => v.version).catch(() => null),
      cu.installedVersion().catch(() => null),
    ]).then(([running, installed]) => {
      if (running && installed && cmpVer(installed, running) > 0) setUpdatePending(true);
    });
  }, []);

  // Single-writer rule: every view change goes through navigate() (which keeps
  // the hash in sync), except the hashchange listener below reacting to the
  // browser's own back/forward. pushState doesn't fire hashchange, so the two
  // writers never echo each other.
  const navigate = (v: View, opts?: { replace?: boolean; focusTitle?: boolean }) => {
    const h = viewToHash(v);
    if (location.hash !== h) {
      history[opts?.replace ? "replaceState" : "pushState"](null, "", h);
    }
    pendingFocusTitle.current = !!opts?.focusTitle && v.kind === "doc";
    setView(v);
  };
  // DocView records successful document opens in all three windows.
  useEffect(() => { if (view.kind === "db") recordRecent(view); }, [view]);
  useEffect(() => {
    const recover = (event: Event) => navigate({ kind: "doc", id: (event as CustomEvent<{ id: string }>).detail.id });
    window.addEventListener(DOCUMENT_RECOVER, recover);
    return () => window.removeEventListener(DOCUMENT_RECOVER, recover);
  }, []);

  useEffect(() => {
    // Normalize a stray non-route hash (e.g. a browser opening /#quick) so
    // later pushes don't stack on top of it.
    if (location.hash && !location.hash.startsWith("#/")) {
      history.replaceState(null, "", "#/");
    }
    const on = () => setView(parseHash(location.hash));
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);

  // The desktop file-editor window's 「在 MetaHub 中打开」: it broadcasts the id
  // of the freshly imported document (same origin) and raises this window via
  // IPC; deep-link straight to the doc.
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const ch = new BroadcastChannel("mh-open-doc");
    ch.onmessage = (e) => {
      const id = (e.data as { id?: unknown })?.id;
      if (typeof id === "string" && id) navigate({ kind: "doc", id });
    };
    return () => ch.close();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Same deep-link via IPC: the disk-loaded (file://) file-editor window can't
  // reach the same-origin BroadcastChannel above, so the main process forwards
  // the id (mh:open-doc). Double delivery from an http #file window is
  // harmless — both navigate to the same doc.
  useEffect(() => {
    const sub = typeof window !== "undefined" ? window.metahubDesktop?.onOpenDoc : undefined;
    if (!sub) return;
    return sub((id) => navigate({ kind: "doc", id }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ⌘⇧P palette (latest-closure refs).
  const databasesRef = useRef(databases);
  databasesRef.current = databases;
  const docsRef = useRef(docs);
  docsRef.current = docs;
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const showPalette = useCallback((mode: PaletteMode) => {
    openPalette(mode, {
      navigate: (v, o) => navigateRef.current(v, o),
      docs: () => docsRef.current,
      databases: () => databasesRef.current,
    });
  }, []);

  // Desktop app-menu commands (mh:command).
  useEffect(() => {
    const sub = typeof window !== "undefined" ? window.metahubDesktop?.onCommand : undefined;
    if (!sub) return;
    return sub(({ name }) => showPalette(name === "openById" ? "open" : "commands"));
  }, [showPalette]);
  useEffect(() => {
    const on = () => showPalette("commands");
    document.addEventListener(OPEN_PALETTE, on);
    return () => document.removeEventListener(OPEN_PALETTE, on);
  }, [showPalette]);

  // Same for the quick-board window's 「在主窗口中打开」: deep-link to the
  // database, optionally requesting a view tab (consumed by DatabaseView).
  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const ch = new BroadcastChannel("mh-open-db");
    ch.onmessage = (e) => {
      const d = e.data as { dbId?: unknown; view?: unknown } | null;
      if (typeof d?.dbId === "string" && d.dbId)
        navigate({ kind: "db", id: d.dbId, tab: d.view === "board" ? "board" : undefined });
    };
    return () => ch.close();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const newEmptyDoc = () =>
    api.createDocument({ title: "" })
      .then((d) => navigate({ kind: "doc", id: d.id }, { focusTitle: true }))
      .catch((e) => onError(String(e.message)));

  const activeDb = view.kind === "db" ? databases.find((d) => d.id === view.id) : undefined;
  const activeDoc = view.kind === "doc" ? docs.find((d) => d.id === view.id) : undefined;
  const activeDocId = view.kind === "doc" ? view.id : null;
  const activeDbId = view.kind === "db" ? view.id : null;

  useEffect(() => {
    setDocMode("blocks");
    setDocHistory(false);
    setDocWide(!!activeDocId && localStorage.getItem(`mh.doc-wide.${activeDocId}`) === "1");
  }, [activeDocId]);

  useEffect(() => {
    setDbActivity(false);
  }, [activeDbId]);

  // Reflect the mobile navigation state onto <body> (same body-class pattern as
  // `desktop`/`quicknote`): `mobile` swaps to the full-page sidebar layout, and
  // `mobile-content` shows the picked view instead of it. Both views share the
  // *document* scroll (the layout is in normal flow on mobile — structural for
  // iOS 26 Safari's chrome, see styles.css), so hide/show drops the position:
  // remember the home list offset across a detour into content, and start every
  // newly opened view at the top. `view` is a dep so doc→doc jumps reset too.
  const contentActive = view.kind !== "empty";
  const homeScroll = useRef(0);
  useEffect(() => {
    const nowContent = isMobile && contentActive;
    if (nowContent && !document.body.classList.contains("mobile-content"))
      homeScroll.current = window.scrollY;
    document.body.classList.toggle("mobile", isMobile);
    document.body.classList.toggle("mobile-content", nowContent);
    syncThemeColor();
    if (isMobile) window.scrollTo(0, nowContent ? 0 : homeScroll.current);
  }, [isMobile, contentActive, view]);

  // App-level shortcuts; bindings and labels live in shortcuts.ts.
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (isDesktop) {
        const back = pressed(e, "back");
        if (back || pressed(e, "forward")) {
          e.preventDefault();
          (back ? goBack : goForward)();
          return;
        }
      }
      if (pressed(e, "search")) {
        e.preventDefault();
        showPalette("commands");
        return;
      }
      if (pressed(e, "palette")) {
        e.preventDefault();
        showPalette("commands");
        return;
      }
      if (pressed(e, "sidebar")) {
        if (window.matchMedia(MOBILE_MQ).matches) return;
        e.preventDefault();
        setSbCollapsed((v) => !v);
        return;
      }
      if (pressed(e, "settings")) {
        e.preventDefault();
        if (parseHash(location.hash).kind !== "settings") navigate({ kind: "settings" });
        return;
      }
      if (pressed(e, "save")) {
        if (saveHotkeyRef.current?.()) e.preventDefault();
      }
      if (pressed(e, "toggleSource")) {
        const h = docHandleRef.current;
        if (h) {
          e.preventDefault();
          h.setMode(h.getMode() === "source" ? "blocks" : "source");
        }
      }
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, []);

  // When following the system theme, the OS flipping dark/light must re-resolve
  // <html data-resolved> (CSS keys off it alone — see theme.ts) and then retint
  // the status bar to the surface that just changed under it.
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const on = () => {
      syncResolvedTheme();
      syncThemeColor();
    };
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);

  useEffect(() => {
    const on = (e: StorageEvent) => {
      if (e.key === LANG_KEY && e.newValue !== e.oldValue) location.reload();
    };
    window.addEventListener("storage", on);
    return () => window.removeEventListener("storage", on);
  }, []);

  // Export actions, shared between the "…" menu and the share menu.
  const exportDocMarkdown = (doc: DocSummary) => {
    const body = docHandleRef.current?.snapshotMarkdown();
    docHandleRef.current?.flushSave();
    const fallback = body == null ? api.getDocument(doc.id).then((d) => d.body ?? "") : Promise.resolve(body);
    fallback
      .then((text) => downloadText(safeFilename(doc.title || doc.id, ".md"), text, "text/markdown;charset=utf-8"))
      .catch((err) => onError(String(err.message)));
  };
  const exportDbCsv = (db: Db) => {
    Promise.all([api.listProperties(db.id), api.listRecords(db.id)])
      .then(async ([props, records]) =>
        downloadText(
          safeFilename(db.name || db.id, ".csv"),
          databaseToCsv(props, records, await relationTitleMaps(props)),
          "text/csv;charset=utf-8",
        ),
      )
      .catch((err) => onError(String(err.message)));
  };

  const shareMenu = (e: MouseEvent) => {
    openMenu(e, (close) => (
      <>
        <MenuItem icon="link" label={t("复制链接")} onClick={() => {
          close();
          // The hash route *is* the shareable address (same host).
          navigator.clipboard.writeText(location.origin + location.pathname + viewToHash(view))
            .then(() => toast(t("链接已复制")))
            .catch((err) => onError(String(err.message)));
        }} />
        {(view.kind === "doc" || view.kind === "db") && (
          <MenuItem icon="file" label={t("复制内链")} onClick={() => {
            close();
            // `[[id]]` — origin-free internal reference; pasting it into any
            // document renders a live link to this target on every device.
            navigator.clipboard.writeText(`[[${view.id}]]`)
              .then(() => toast(t("内链已复制，可粘贴到任意文档")))
              .catch((err) => onError(String(err.message)));
          }} />
        )}
        {view.kind === "doc" && activeDoc && (
          <MenuItem icon="link" label={t("通过设备分享…")} onClick={() => { close(); openShareModal({ kind: "doc", ref: activeDoc.id, title: activeDoc.title }); }} />
        )}
        {view.kind === "db" && activeDb && (
          <MenuItem icon="link" label={t("通过设备分享…")} onClick={() => { close(); openShareModal({ kind: "database", ref: activeDb.id, title: activeDb.name }); }} />
        )}
        {view.kind === "doc" && activeDoc && (
          <MenuItem icon="download" label={t("导出 Markdown")} onClick={() => { close(); exportDocMarkdown(activeDoc); }} />
        )}
        {view.kind === "db" && activeDb && (
          <MenuItem icon="download" label={t("导出 CSV")} onClick={() => { close(); exportDbCsv(activeDb); }} />
        )}
      </>
    ));
  };

  const saveState =
    replicaActive() && (replicaSt.bucketDirty || replicaSt.bucketSyncing || replicaSt.bucketError || saveFlash)
      ? replicaSt.bucketSyncing
        ? "saving"
        : saveFlash
          ? "saved"
          : replicaSt.bucketError
            ? "error"
            : "dirty"
      : "share";
  const saveLabel =
    saveState === "saving"
      ? t("保存中…")
      : saveState === "saved"
        ? t("已保存")
        : saveState === "share"
          ? t("分享")
          : t("保存");
  const saveIcon =
    saveState === "share"
      ? "share"
      : saveState === "saved"
        ? "cloudCheck"
        : saveState === "saving"
          ? "spinner"
          : saveState === "error"
            ? "cloudOff"
            : "cloudUp";
  const shareSaveTitle =
    saveState === "share"
      ? t("分享")
      : saveState === "error"
        ? t("保存到同步存储桶失败：{msg}", { msg: replicaSt.bucketError ?? "" })
        : t("保存到同步存储桶");

  // Quiet success / loud failure: success rides on the inline "已保存" flash
  // (saveFlash, see above), so no success toast — we only shout on failure.
  // Shared by the button click and the ⌘S shortcut.
  const saveToBucket = async () => {
    try {
      const result = await docHandleRef.current?.flushSave();
      if (result && !result.ok) throw new Error(result.error);
      await syncReplicaNow();
      const st = replicaStatus();
      if (st.bucketError) throw new Error(st.bucketError);
      if (st.bucketDirty) throw new Error(t("仍有改动尚未保存到同步存储桶"));
    } catch (err) {
      toast(t("保存失败：{msg}", { msg: (err as Error).message }));
    }
  };

  const triggerKbdPulse = () => {
    setKbdPulse(true);
    window.setTimeout(() => setKbdPulse(false), 320);
  };

  const shareSaveClick = (e: MouseEvent) => {
    if (saveState === "share") {
      shareMenu(e);
      return;
    }
    if (saveState === "saving" || saveState === "saved") return;
    void saveToBucket();
  };

  // ⌘S / Ctrl+S — re-bound each render so the once-bound listener sees fresh state.
  saveHotkeyRef.current = () => {
    if (view.kind !== "doc" && view.kind !== "db") return false; // leave default elsewhere
    if (saveState === "saving" || saveState === "saved") return true; // already in flight
    if (saveState === "dirty" || saveState === "error") {
      void saveToBucket();
      triggerKbdPulse();
    } else if (replicaActive()) {
      toast(t("已是最新")); // synced — nothing to push, just acknowledge
      triggerKbdPulse();
    }
    return true; // doc/db view → swallow the browser "save page" regardless
  };

  // Wide mode lifts the 740px column cap (.doc.wide-mode). Remembered
  // per-document but device-local: documents carry no UI metadata in core,
  // so localStorage is the store.
  const toggleDocWide = () => {
    if (!activeDocId) return;
    const next = !docWide;
    setDocWide(next);
    try {
      if (next) localStorage.setItem(`mh.doc-wide.${activeDocId}`, "1");
      else localStorage.removeItem(`mh.doc-wide.${activeDocId}`);
    } catch { /* private mode: the toggle just doesn't persist */ }
  };

  // Palette commands owned by the app shell.
  const cmdRef = useRef<Record<string, () => void>>({});
  cmdRef.current = {
    openById: () => showPalette("open"),
    settings: () => { if (parseHash(location.hash).kind !== "settings") navigate({ kind: "settings" }); },
    shortcuts: () => navigate({ kind: "settings", sec: "shortcuts" }),
    sidebar: () => { if (!window.matchMedia(MOBILE_MQ).matches) setSbCollapsed((v) => !v); },
    back: goBack,
    forward: goForward,
    toggleSource: () => docHandleRef.current?.setMode(docHandleRef.current.getMode() === "source" ? "blocks" : "source"),
    docWide: toggleDocWide,
    docHistory: () => { docHandleRef.current?.flushSave(); setDocHistory(true); },
    copyDocId: () => { if (activeDocId) navigator.clipboard?.writeText(activeDocId).then(() => toast(t("已复制 ID"))); },
  };
  const run = (k: string) => () => cmdRef.current[k]?.();
  useEffect(() => registerCommands([
    { id: "openById", label: t("按 ID 打开…"), en: tIn("en", "按 ID 打开…"), group: "nav", icon: "hash", order: 0, run: run("openById") },
    { id: "settings", label: t("打开设置"), en: tIn("en", "打开设置"), group: "nav", icon: "settings", shortcut: "settings", run: run("settings") },
    { id: "shortcuts", label: t("键盘快捷键"), en: tIn("en", "键盘快捷键"), group: "nav", icon: "keyboard", run: run("shortcuts") },
    { id: "sidebar", label: t("折叠 / 展开侧栏"), en: tIn("en", "折叠 / 展开侧栏"), group: "nav", icon: "monitor", shortcut: "sidebar", run: run("sidebar") },
    ...(isDesktop ? [
      { id: "back", label: t("后退"), en: tIn("en", "后退"), group: "nav" as const, icon: "arrowLeft", shortcut: "back", run: run("back") },
      { id: "forward", label: t("前进"), en: tIn("en", "前进"), group: "nav" as const, icon: "arrowRight", shortcut: "forward", run: run("forward") },
    ] : []),
  ]), [isDesktop]);
  useEffect(() => {
    if (!activeDocId) return;
    return registerCommands([
      ...(window.metahubDesktop?.documents ? [{ id: "openDocumentWindow", label: t("在独立窗口中打开"), en: tIn("en", "在独立窗口中打开"), group: "doc" as const, icon: "externalLink" as const, run: () => void openDocumentWindow(activeDocId) }] : []),
      { id: "toggleSource", label: t("块 / 代码方式切换"), en: tIn("en", "块 / 代码方式切换"), group: "doc", icon: "code", shortcut: "toggleSource", run: run("toggleSource") },
      { id: "docWide", label: t("宽屏模式"), en: tIn("en", "宽屏模式"), group: "doc", icon: "maximize", run: run("docWide") },
      { id: "docHistory", label: t("版本历史"), en: tIn("en", "版本历史"), group: "doc", icon: "history", run: run("docHistory") },
      { id: "copyDocId", label: t("复制 ID"), en: tIn("en", "复制 ID"), group: "doc", icon: "hash", run: run("copyDocId") },
    ]);
  }, [activeDocId]);

  const moreMenu = (e: MouseEvent) => {
    if (view.kind === "doc" && activeDoc) {
      openMenu(e, (close) => (
        <>
          {window.metahubDesktop?.documents && <>
            <MenuItem icon="externalLink" label={t("在独立窗口中打开")} onClick={() => { close(); void openDocumentWindow(activeDoc.id); }} />
            <MenuSep />
          </>}
          <MenuItem icon="code" label={docMode === "source" ? t("块方式显示") : t("代码方式显示")} shortcut="toggleSource" checked={docMode === "source"} onClick={() => {
            close();
            docHandleRef.current?.setMode(docMode === "source" ? "blocks" : "source");
          }} />
          <MenuItem icon="maximize" label={t("宽屏模式")} checked={docWide} onClick={() => {
            close();
            toggleDocWide();
          }} />
          <MenuItem icon="copy" label={t("创建副本")} onClick={async () => {
            close();
            // The copy is made server-side, so flush pending edits first.
            docHandleRef.current?.flushSave();
            try {
              const d = await api.duplicateDocument(activeDoc.id, { title: t("{title} 副本", { title: activeDoc.title || t("无标题") }) });
              navigate({ kind: "doc", id: d.id });
              toast(t("已创建副本"));
            } catch (err) { onError(String((err as Error).message)); }
          }} />
          <MenuItem icon="history" label={t("版本历史")} onClick={() => {
            close();
            // Flush pending edits first so the history list includes them.
            docHandleRef.current?.flushSave();
            setDocHistory(true);
          }} />
          <MenuSep />
          <MenuItem icon="hash" label={t("复制 ID")} onClick={() => {
            close();
            navigator.clipboard?.writeText(activeDoc.id).then(() => toast(t("已复制 ID")));
          }} />
          <MenuItem icon="settings" label={t("重命名…")} onClick={async () => {
            close();
            const title = await promptDialog({ title: t("重命名文档"), value: activeDoc.title });
            if (title) await api.updateDocument(activeDoc.id, { title });
          }} />
          <MenuSep />
          <MenuItem icon="trash" label={t("删除文档")} danger onClick={async () => {
            close();
            const id = activeDoc.id;
            await undoableDelete({
              label: t("已删除「{title}」", { title: activeDoc.title || t("无标题") }),
              run: () => api.deleteDocument(id),
              after: () => navigate({ kind: "empty" }, { replace: true }),
              onRestored: () => navigate({ kind: "doc", id }),
            });
          }} />
        </>
      ));
    } else if (view.kind === "db" && activeDb) {
      openMenu(e, (close) => (
        <>
          <MenuItem icon="copy" label={t("创建副本")} onClick={async () => {
            close();
            try {
              const nd = await api.duplicateDatabase(activeDb.id, { name: t("{title} 副本", { title: activeDb.name }) });
              navigate({ kind: "db", id: nd.id });
              toast(t("已创建副本"));
            } catch (err) { onError(String((err as Error).message)); }
          }} />
          <MenuItem icon="history" label={t("最近动态")} onClick={() => { close(); setDbActivity(true); }} />
          <MenuSep />
          <MenuItem icon="hash" label={t("复制 ID")} onClick={() => {
            close();
            navigator.clipboard?.writeText(activeDb.id).then(() => toast(t("已复制 ID")));
          }} />
          <MenuItem icon="settings" label={t("重命名…")} onClick={async () => {
            close();
            const name = await promptDialog({ title: t("重命名数据库"), value: activeDb.name });
            if (name && name !== activeDb.name) await api.updateDatabase(activeDb.id, { name });
          }} />
          <MenuSep />
          <MenuItem icon="trash" label={t("删除数据库")} danger onClick={async () => {
            close();
            const ok = await confirmDialog({ title: t("删除数据库？"), message: t("「{name}」及其所有记录将被永久删除。", { name: activeDb.name }), confirmLabel: t("删除"), danger: true });
            if (!ok) return;
            const id = activeDb.id;
            await undoableDelete({
              label: t("已删除「{title}」", { title: activeDb.name }),
              run: () => api.deleteDatabase(id),
              after: () => navigate({ kind: "empty" }, { replace: true }),
              onRestored: () => navigate({ kind: "db", id }),
            });
          }} />
        </>
      ));
    }
  };

  // Visit mode is immersive: the served site owns the whole content column, no
  // topbar. The floating overlay reveals history/sidebar controls at the top
  // left and config at the top right. Config mode keeps the normal topbar.
  const siteImmersive = view.kind === "site" && view.tab !== "config";
  // Resolved Site for the current #/site/<name> view (reported by SiteView) —
  // the config-mode topbar carries its global actions, mirroring doc/db.
  const [activeSite, setActiveSite] = useState<Site | null>(null);

  return (
    <>
      <Sidebar
        databases={databases}
        docs={docs}
        view={view}
        navigate={navigate}
        width={sbWidth}
        collapsed={sbCollapsed}
        onResize={setSbWidth}
        onCollapse={() => setSbCollapsed(true)}
        onExpand={() => setSbCollapsed(false)}
        updatePending={updatePending}
        onError={onError}
        onOpenPalette={() => showPalette("commands")}
      />
      <div class="main">
        {siteImmersive && view.kind === "site" && (
          <div class="fnav">
            <div class="fnav-zone">
              <div class="fnav-controls">
                {(isMobile || sbCollapsed) && (
                  <button
                    class="fnav-btn icon"
                    {...(isMobile ? tip(t("返回")) : tip(t("展开侧栏"), "sidebar"))}
                    onClick={() => (isMobile ? navigate({ kind: "empty" }) : setSbCollapsed(false))}
                  >
                    <Icon name={isMobile ? "arrowLeft" : "panelLeft"} />
                  </button>
                )}
                <button class="fnav-btn icon" {...tip(t("后退"), "back")} disabled={!canGoBack} onClick={goBack}>
                  <Icon name="arrowLeft" />
                </button>
                <button class="fnav-btn icon" {...tip(t("前进"), "forward")} disabled={!canGoForward} onClick={goForward}>
                  <Icon name="arrowRight" />
                </button>
              </div>
            </div>
            <div class="fnav-zone">
              <div class="fnav-controls">
                <button
                  class="fnav-btn"
                  {...tip(t("站点配置"))}
                  onClick={() => navigate({ kind: "site", name: view.name, tab: "config" })}
                >
                  <Icon name="settings" cls="ico sm" />
                  {t("配置")}
                </button>
              </div>
            </div>
          </div>
        )}
        {!siteImmersive && (
        <div class={"topbar" + (view.kind === "empty" ? " bare" : "")}>
          <button
            class={"iconbtn hamburger" + (sbCollapsed ? " show-collapsed" : "")}
            {...(isMobile ? tip(t("返回")) : tip(sbCollapsed ? t("展开侧栏") : t("菜单"), "sidebar"))}
            onClick={() => (isMobile ? navigate({ kind: "empty" }) : setSbCollapsed(false))}
          >
            <Icon name={isMobile ? "arrowLeft" : "panelLeft"} />
          </button>
          {isDesktop && !isMobile && (
            <>
              <button class="iconbtn navbtn" {...tip(t("后退"), "back")} disabled={!canGoBack} onClick={goBack}>
                <Icon name="arrowLeft" />
              </button>
              <button class="iconbtn navbtn" {...tip(t("前进"), "forward")} disabled={!canGoForward} onClick={goForward}>
                <Icon name="arrowRight" />
              </button>
            </>
          )}
          <TopbarCrumb key={view.kind === "doc" ? view.id : view.kind} scrollable={isMobile && view.kind === "doc"}>
            {view.kind === "doc" && (
              <>
                <span class="emoji"><Icon name="fileText" cls="ico sm" /></span>
                <DocCrumb id={view.id} docs={docs} databases={databases} navigate={navigate} />
                <button class="crumb-link crumb-title" {...tip(t("命令面板"), "palette")} onClick={() => showPalette("commands")}>
                  {activeDoc?.title || t("无标题")}
                </button>
              </>
            )}
            {view.kind === "db" && <><span class="emoji">{activeDb?.icon || "🗂️"}</span><span>{activeDb?.name}</span></>}
            {view.kind === "search" && <span>{t("搜索：“{q}”", { q: view.q })}</span>}
            {view.kind === "settings" && (
              <>
                <span class="emoji"><Icon name="settings" cls="ico sm" /></span>
                {view.sec !== undefined ? (
                  <>
                    <button class="crumb-link" onClick={() => navigate({ kind: "settings" })}>{t("设置")}</button>
                    <span class="crumb-sep">›</span>
                    <span>{pageLabel(resolvePage(view.sec))}</span>
                  </>
                ) : (
                  <span>{t("设置")}</span>
                )}
              </>
            )}
            {view.kind === "sites" && <><span class="emoji"><Icon name="globe" cls="ico sm" /></span><span>{t("站点管理")}</span></>}
            {view.kind === "site" && (
              <>
                <span class="emoji"><Icon name="globe" cls="ico sm" /></span>
                <button class="crumb-link" onClick={() => navigate({ kind: "sites" })}>{t("站点")}</button>
                <span class="crumb-sep">›</span>
                {/* The topbar only exists in config mode; the site name links
                    back to the immersive visit page. */}
                <button class="crumb-link" onClick={() => navigate({ kind: "site", name: view.name })}>{view.name}</button>
                <span class="crumb-sep">›</span>
                <span>{t("配置")}</span>
              </>
            )}
            {view.kind === "shares" && <><span class="emoji"><Icon name="link" cls="ico sm" /></span><span>{t("分享")}</span></>}
          </TopbarCrumb>
          {sbCollapsed && !isMobile && (
            <SyncIndicator variant="topbar" onOpen={() => navigate({ kind: "settings", sec: "offline" })} />
          )}
          {view.kind === "site" && (
            <>
              <button
                class="btn site-publish"
                disabled={!activeSite}
                onClick={() =>
                  activeSite &&
                  openShareModal({ kind: "site", ref: activeSite.id, title: activeSite.title ?? activeSite.name })}
              >
                <Icon name="link" cls="ico sm" />
                <span class="site-publish-label">{t("发布与分享")}</span>
              </button>
              <button
                class="iconbtn"
                {...tip(t("更多"))}
                disabled={!activeSite}
                onClick={(e) =>
                  activeSite &&
                  openSiteMenu(e as unknown as MouseEvent, activeSite, {
                    onRenamed: (n) => navigate({ kind: "site", name: n, tab: "config" }, { replace: true }),
                    onDeleted: () => navigate({ kind: "sites" }, { replace: true }),
                  })}
              >
                <Icon name="dots" />
              </button>
            </>
          )}
          {(view.kind === "doc" || view.kind === "db") && (
            <>
              {activeDoc && <OpenInQuickNote id={activeDoc.id} />}
              <button
                class={`btn share-save share-save-${saveState}${kbdPulse ? " share-save-kbd" : ""}`}
                {...tip(shareSaveTitle, saveState === "share" || isMobile ? undefined : "save")}
                disabled={saveState === "saving" || saveState === "saved"}
                onClick={shareSaveClick}
              >
                <span class="share-save-ico"><Icon name={saveIcon} cls="ico sm" /></span>
                <span class="share-save-label">{saveLabel}</span>
              </button>
              <button class="iconbtn" onClick={moreMenu}><Icon name="dots" /></button>
            </>
          )}
        </div>
        )}

        {(view.kind !== "settings" || resolvePage(view.sec) !== "backup") && <UpgradeWarning />}
        {offline && !window.metahubDesktop && (
          <div class="offline-bar">
            {replicaActive()
              ? t("⚡ 离线 — 本地副本模式:可正常查看和编辑全部内容,恢复连接后自动同步")
              : t("⚡ 离线 — 可浏览已缓存的内容,修改会失败;恢复网络后自动恢复")}
          </div>
        )}
        {error && <ErrorBar msg={error} onClose={() => setError("")} />}

        <div class="content">
          {view.kind === "empty" && <EmptyState onNewDoc={newEmptyDoc} />}
          {view.kind === "db" && activeDb && (
            <DatabaseView
              key={activeDb.id}
              db={activeDb}
              rec={view.rec ?? null}
              onRecNav={(r) => navigate({ kind: "db", id: activeDb.id, rec: r ?? undefined }, { replace: true })}
              tabReq={view.tab ?? null}
              onTabReq={(tab) => navigate({ kind: "db", id: activeDb.id, rec: view.rec, tab: tab ?? undefined }, { replace: true })}
              onError={onError}
            />
          )}
          {view.kind === "db" && !activeDb && (navReady ? <div class="empty">{t("数据库不存在或已被删除。")}</div> : <SkelLines n={6} cls="pad" />)}
          {view.kind === "doc" && (
            <DocView
              key={view.id}
              docId={view.id}
              wide={docWide}
              onError={onError}
              onModeChange={setDocMode}
              onHandle={registerDocHandle}
            />
          )}
          {view.kind === "search" && (
            <SearchView q={view.q} navigate={navigate} />
          )}
          {view.kind === "settings" && <SettingsView onUpdatePending={setUpdatePending} updatePending={updatePending} focusSec={view.sec} />}
          {view.kind === "sites" && <SitesView navigate={navigate} />}
          {view.kind === "site" && (
            <SiteView key={view.name} name={view.name} tab={view.tab} navigate={navigate} onResolved={setActiveSite} />
          )}
          {view.kind === "shares" && <ShareView onNavigate={navigate} />}
        </div>
      </div>

      {docHistory && view.kind === "doc" && (
        <DocHistoryPanel
          docId={view.id}
          onClose={() => setDocHistory(false)}
          onReverted={() => docHandleRef.current?.reload()}
        />
      )}
      {dbActivity && view.kind === "db" && (
        <DbActivityPanel dbId={view.id} onClose={() => setDbActivity(false)} />
      )}

      <UiHost />
    </>
  );
}

/** Right-pane placeholder shown when nothing is selected: a "knowledge growth"
 *  illustration (a sprout growing from a document card) that animates in, then
 *  gently sways. Pure CSS/SVG — styles live in src/webui/styles.css. */
function EmptyState({ onNewDoc }: { onNewDoc: () => void }) {
  return (
    <div class="empty">
      <svg class="estate-art" viewBox="0 0 220 190" fill="none" aria-hidden="true">
        <ellipse class="kg-ground ground" cx="110" cy="176" rx="62" ry="8" />
        <circle class="kg-glow fill-soft" cx="116" cy="88" r="42" />
        <g class="kg-plant">
          <path class="kg-stem stroke-a draw" pathLength="100" d="M110 134 C110 117 108 106 113 92 C116 83 122 77 128 72" />
          <g class="kg-leaf l1"><g class="kg-grow"><path class="fill-a" d="M108 108 C90 100 86 88 88 80 C102 80 111 90 108 108 Z" /></g></g>
          <g class="kg-leaf l2"><g class="kg-grow"><path class="fill-a" d="M118 90 C133 83 144 86 150 94 C139 105 125 104 118 90 Z" /></g></g>
          <g class="kg-leaf l3"><g class="kg-grow"><path class="fill-a" d="M128 72 C128 57 136 48 146 45 C150 58 144 69 128 72 Z" /></g></g>
        </g>
        <rect class="kg-cardB fill-soft" x="76" y="124" width="68" height="44" rx="8" transform="rotate(7 110 146)" />
        <g class="kg-cardA">
          <rect class="fill-surface stroke" x="66" y="128" width="76" height="46" rx="9" transform="rotate(-5 104 151)" />
          <rect class="fill-a" x="74" y="136" width="18" height="18" rx="5" transform="rotate(-5 104 151)" />
          <rect class="fill-soft" x="98" y="139" width="34" height="6" rx="3" transform="rotate(-5 104 151)" />
          <rect class="fill-soft" x="98" y="150" width="24" height="6" rx="3" transform="rotate(-5 104 151)" />
        </g>
        <circle class="kg-particle p1 fill-a" cx="44" cy="62" r="2.6" />
        <circle class="kg-particle p2 fill-soft" cx="178" cy="74" r="3" />
        <circle class="kg-particle p3 fill-a" cx="40" cy="120" r="2" />
        <circle class="kg-particle p4 fill-soft" cx="182" cy="126" r="2.4" />
        <circle class="kg-particle p5 fill-a" cx="150" cy="44" r="2.2" />
      </svg>
      <p class="estate-title">{t("空空如也")}</p>
      <p class="estate-hint">{t("从左侧选择一个数据库或文档，或新建一个开始。")}</p>
      <button class="estate-link" onClick={onNewDoc}>{t("＋ 新建文档")}</button>
    </div>
  );
}

function TopbarCrumb({ children, scrollable }: { children: ComponentChildren; scrollable: boolean }) {
  const viewport = useRef<HTMLDivElement>(null);
  const path = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el || !path.current) return;
    const updateEdges = () => {
      // The RTL scrollport starts at zero on the right; the path itself reads LTR.
      const fromRight = -el.scrollLeft;
      el.toggleAttribute("data-fade-left", el.scrollWidth - el.clientWidth - fromRight > 1);
      el.toggleAttribute("data-fade-right", fromRight > 1);
    };
    updateEdges();
    const observer = new ResizeObserver(updateEdges);
    observer.observe(el);
    observer.observe(path.current);
    el.addEventListener("scroll", updateEdges, { passive: true });
    return () => {
      observer.disconnect();
      el.removeEventListener("scroll", updateEdges);
    };
  }, [scrollable]);

  const crumb = <div class="crumb" ref={path}>{children}</div>;
  return scrollable ? <div class="crumb-scroll" ref={viewport}>{crumb}</div> : crumb;
}

/** Topbar ancestry for a document: db › … › parent, collapsing the middle of
 *  deep chains into a menu. */
function DocCrumb({ id, docs, databases, navigate }: { id: string; docs: DocSummary[]; databases: Db[]; navigate: Navigate }) {
  const path = docPath(id, docs, databases);
  if (!path.length) return null;
  const go = (s: { kind: "db" | "doc"; id: string }) => navigate(s.kind === "db" ? { kind: "db", id: s.id } : { kind: "doc", id: s.id });
  const seg = (s: (typeof path)[number]) => (
    <button key={s.id} class="crumb-link" onClick={() => go(s)}>{s.label}</button>
  );
  const shown = path.length > 3 ? [path[0]!, null, path[path.length - 1]!] : path;
  return (
    <>
      {shown.map((s, i) =>
        s ? (
          <>{seg(s)}<span class="crumb-sep">›</span></>
        ) : (
          <>
            <button
              key={"more" + i}
              class="crumb-link crumb-more"
              onClick={(e) => openMenu(e, (close) => (
                <>{path.slice(1, -1).map((p) => <MenuItem key={p.id} icon={p.kind === "db" ? "database" : "fileText"} label={p.label} onClick={() => { close(); go(p); }} />)}</>
              ))}
            >
              …
            </button>
            <span class="crumb-sep">›</span>
          </>
        ),
      )}
    </>
  );
}

function SearchView({ q, navigate }: { q: string; navigate: Navigate }) {
  const [hits, setHits] = useState<Hit[] | null>(null);
  useEffect(() => {
    let live = true;
    api.search(q).then((h) => live && setHits(h)).catch(() => live && setHits([]));
    return () => { live = false; };
  }, [q]);
  return (
    <div class="db">
      <div class="db-title" style={{ marginBottom: 14 }}>{t("搜索：“{q}”", { q })}</div>
      {hits === null && <SkelLines n={4} />}
      {hits?.length === 0 && (
        <div class="site-empty">
          <div class="ei"><Icon name="search" /></div>
          <div class="et">{t("没有找到“{q}”", { q })}</div>
          <div class="ed">{t("换个关键词试试，或用命令面板按标题、ID 直达。")}</div>
          <button class="btn btn-secondary" onClick={() => document.dispatchEvent(new CustomEvent(OPEN_PALETTE))}>
            <Icon name="search" cls="ico sm" />
            {t("打开命令面板")}
          </button>
        </div>
      )}
      {hits?.map((h) => (
        <div
          key={h.id}
          class="search-hit"
          onClick={() => openEntry({ kind: h.type === "document" ? "doc" : "rec", id: h.id, database_id: h.database_id }, navigate)}
        >
          <div class="search-hit-head">
            <strong>{h.title || h.id}</strong>
            <span class="muted">{h.type === "document" ? t("文档") : t("记录")}</span>
          </div>
          <div class="muted"><SnippetText text={h.snippet} /></div>
        </div>
      ))}
    </div>
  );
}

// ---- no-origin bootstrap (data-blind static shell) -------------------------
// When the shell is served by a metahub server (origin mode) Root renders <App>
// unchanged. When it's served from a data-blind static host (no-origin), there's
// no HTTP backend to fall back on, so Root gates: enroll a bucket first, hydrate
// the local replica, then render the app (all data routes to the replica). The
// shell never hardcodes a domain — it works off its own self.location.origin.

function Splash({ text }: { text: string }) {
  return (
    <div class="enroll-splash">
      <div class="enroll-spinner" />
      <div class="muted">{text}</div>
    </div>
  );
}

function HydratingReplica() {
  const [status,setStatus] = useState(replicaStatus);
  useEffect(() => {
    setStatus(replicaStatus());
    return onReplicaStatus(setStatus);
  },[]);
  if (!status.recoveryRequired?.length && (status.dataVersion ?? 2) <= dataVersionRange.maxSupportedDataVersion) return <Splash text={t("正在从同步存储桶恢复本地副本…")} />;
  return <main>
    <UpgradeWarning />
    <UiHost />
  </main>;
}

function Root() {
  const [mode, setMode] = useState<"detecting" | "app" | "enroll" | "hydrating">("detecting");

  useEffect(() => {
    void detectOriginMode().then((m) => {
      if (m === "server") return setMode("app"); // origin mode: unchanged behavior
      if (!replicaEnabled()) return setMode("enroll"); // no-origin, not yet connected
      startReplica(); // no-origin + already connected: boot replica, gate on hydration
      setMode(replicaActive() ? "app" : "hydrating");
    });
  }, []);

  // Window (HTTP) mode: open the live change feed so CLI/agent writes refresh
  // open views without a manual reload. ensureLive() itself no-ops for replica
  // and no-origin holds.
  useEffect(() => {
    if (mode === "app") ensureLive();
  }, [mode]);

  // Reset/disable can happen while <App> is already mounted. A no-origin shell
  // has no HTTP fallback, so transition immediately back to enrollment instead
  // of leaving a dead settings screen whose "enable" path calls /api/pair/new.
  useEffect(() => {
    const onLifecycle = (event: Event) => {
      const state = (event as CustomEvent<ReplicaLifecycle>).detail;
      if (state === "enabled") return;
      if (isNoOrigin()) setMode("enroll");
    };
    document.addEventListener(REPLICA_LIFECYCLE_EVENT, onLifecycle);
    return () => document.removeEventListener(REPLICA_LIFECYCLE_EVENT, onLifecycle);
  }, []);

  // Flip to the app once the bucket hydration completes.
  useEffect(() => {
    if (mode !== "hydrating") return;
    if (replicaActive()) return setMode("app");
    return onReplicaStatus(() => {
      if (replicaActive()) setMode("app");
    });
  }, [mode]);

  if (mode === "detecting") return <Splash text={t("加载中…")} />;
  if (mode === "enroll")
    return <Enroll onDone={() => setMode(replicaActive() ? "app" : "hydrating")} />;
  return <UpgradePrompt>{mode === "hydrating" ? <HydratingReplica /> : <App />}</UpgradePrompt>;
}

// Inside the desktop shell, tag <body> so the WebUI can adapt its chrome: the
// frameless macOS window drops the sidebar logo and reserves a draggable strip
// for the inset traffic lights. A browser leaves these classes off entirely.
if (typeof window !== "undefined" && window.metahubDesktop) {
  void window.metahubDesktop.app?.setLocale(resolveLocale());
  document.body.classList.add("desktop");
  if (window.metahubDesktop.platform === "darwin") document.body.classList.add("desktop-mac");
  // Self-heal a leftover SW in EVERY desktop window, not just the main app:
  // the quicknote/preview windows never mount <Root/> (whose effect runs this),
  // so a SW registered by an older build would keep controlling them and could
  // serve a stale cached shell after a restart (network-first timeout fallback).
  ensurePwaRegistration(); // desktop surface → teardownPwa()
}

// The desktop Quick Notes window loads this same bundle at `…/#quick`. Mount the
// compact note view there — but only inside the desktop shell (guarded on the
// preload bridge), so a browser hitting `/#quick` just gets the full app.
// The desktop image-preview window loads this same bundle at `…/#preview?…`. It's
// a standalone full-window viewer — never boot the sidebar/replica app there.
installSelectionPaint();

if (window.metahubDesktop?.documents?.initialId) {
  document.body.classList.add("document-window-shell");
  render(<DocumentWindow id={window.metahubDesktop.documents.initialId} />, document.getElementById("app")!);
} else if (location.hash.startsWith("#preview")) {
  document.body.classList.add("preview-window");
  render(<ImagePreviewWindow />, document.getElementById("app")!);
} else if (location.hash.startsWith("#file") && clientMode().surface === "desktop") {
  // The desktop file-editor window (.txt/.md "open with") — standalone editor
  // over an on-disk file; desktop-gated because it needs the preload file bridge.
  document.body.classList.add("file-window");
  render(<FileEditorWindow />, document.getElementById("app")!);
} else if (location.hash === "#quick" && clientMode().surface === "desktop") {
  document.body.classList.add("quicknote");
  ensureLive(); // CLI/agent edits refresh the open note + note list
  render(<QuickNote />, document.getElementById("app")!);
} else if (location.hash === "#board" && clientMode().surface === "desktop") {
  // The desktop Quick Board window — same bundle, same desktop-only gating as
  // the Quick Notes window above. Live feed is its whole point: agent-driven
  // `mh record update` calls move cards without a manual refresh.
  document.body.classList.add("quickboard");
  ensureLive();
  render(<QuickBoard />, document.getElementById("app")!);
} else {
  render(<Root />, document.getElementById("app")!);
}
