/** @jsxImportSource preact */
import { createContext } from "preact";
import { useCallback, useContext, useEffect, useRef, useState } from "preact/hooks";
import { api, NAV_INVALIDATE } from "../api.ts";
import { DOCUMENT_RECOVER, flushDocument } from "../document-lifecycle.ts";
import type { DocumentSaveState } from "../document-save.ts";
import { DocView } from "../editor.tsx";
import { Icon } from "../icons.tsx";
import { t } from "../i18n/t.ts";
import { clearRecentDocuments, recentDocumentIds, RECENTS_KEY, recordRecent } from "../recents.ts";
import { readPins, useSidebarPins } from "../sidebar-pins.ts";
import { SkelLines } from "../skeleton.tsx";
import { pressed, tip } from "../shortcuts.ts";
import { undoableDelete } from "../undo.ts";
import { parseHash, viewToHash } from "../view.ts";
import { closeMenu, ErrorBar, UiHost, openMenu, MenuItem, MenuLabel, MenuSep, toast } from "../ui.tsx";

// The menu lives in UiHost. Keep its titles live across renames and deletes
// without fetching document bodies or storing copies of titles in history.
type Titles = ReadonlyMap<string, string>;
const DocumentTitles = createContext<Titles>(new Map());

function switcherIds(titles: Titles, pins: string[], keyboardAnchor?: string) {
  const ids = new Set([...pins, ...recentDocumentIds()]);
  // After clearing history the editor stays open, but only keyboard traversal
  // needs its ID as a starting point. Don't put it back into the menu.
  if (keyboardAnchor) ids.add(keyboardAnchor);
  return [...ids].filter(id => titles.has(id));
}

function RecentDocuments({ active, select }: { active: string | null; select(id: string): void }) {
  const titles = useContext(DocumentTitles);
  const pins = useSidebarPins("recentDocs");
  const [, refresh] = useState(0);
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === RECENTS_KEY || event.key === null) refresh(n => n + 1);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const clear = () => {
    if (clearRecentDocuments()) refresh(n => n + 1);
    else toast(t("无法清空最近打开的文档记录"), { tone: "error" });
  };
  const ids = switcherIds(titles, pins.ids);
  const pinned = new Set(pins.ids);
  const firstRecent = ids.findIndex(id => !pinned.has(id));
  return (
    <div class="qn-recents">
      {!ids.length && <MenuLabel>{t("暂无最近打开的文档")}</MenuLabel>}
      {ids.map((id, i) => {
        const title = titles.get(id) || t("无标题");
        const fixed = pinned.has(id);
        return (
          <div key={id}>
            {i === 0 && fixed && <MenuLabel>{t("已置顶")}</MenuLabel>}
            {i === firstRecent && (
              <MenuLabel>
                <span>{t("最近打开")}</span>
                <button class="qn-clear" {...tip(t("清空本机的文档打开记录，保留置顶项"))} onClick={clear}>
                  {t("清空")}
                </button>
              </MenuLabel>
            )}
            <div class="qn-recent-row">
              <button class="item" aria-current={active === id} onClick={() => select(id)} title={title}>
                <span class="lico plain"><Icon name="file" cls="ico sm" /></span>
                <span class="meta"><span class="t">{title}</span></span>
              </button>
              <button
                class="iconbtn qn-pin"
                {...tip(fixed ? t("取消置顶") : t("置顶"))}
                aria-label={fixed ? t("取消置顶「{title}」", { title }) : t("置顶「{title}」", { title })}
                aria-pressed={fixed}
                onClick={() => pins.toggle(id)}
              >
                <Icon name="pin" cls="ico sm" />
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

// Auto-title belongs to documents created here. A regular document can also
// have a blank title or one matching its first line, which must stay untouched.
const sessionAutoTitles = new Set<string>();
function usesAutoTitle(id: string) {
  if (sessionAutoTitles.has(id)) return true;
  try { return localStorage.getItem(`mh.quicknote.autoTitle.${id}`) === "1"; }
  catch { return false; }
}

export function QuickNote() {
  const qn = window.metahubDesktop?.quicknote;
  const [titles, setTitles] = useState<Titles>(new Map());
  const [activeId, setActiveId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [alwaysOnTop, setAlwaysOnTop] = useState(false);
  const [creating, setCreating] = useState(false);
  const currentId = useRef<string | null>(null);
  const saveState = useRef<DocumentSaveState | null>(null);
  const creatingRef = useRef(false);
  const request = useRef(0);
  const read = useRef(0);
  const traversal = useRef<string[] | null>(null);

  const clearSelection = useCallback(() => {
    currentId.current = null;
    saveState.current = null;
    setActiveId(null);
    closeMenu();
  }, []);

  const reload = useCallback(async () => {
    const seq = ++read.current;
    const id = currentId.current;
    try {
      const docs = await api.listDocuments();
      if (seq !== read.current) return;
      const next = new Map(docs.map(d => [d.id, d.title]));
      setTitles(next);
      // Never drop a dirty buffer if another window deletes its document.
      if (id && id === currentId.current && !next.has(id) && saveState.current === "saved") {
        clearSelection();
      }
      return next;
    } catch (error) {
      if (seq === read.current) setError((error as Error).message);
    }
  }, [clearSelection]);

  const select = useCallback((id: string, stepping = false) => {
    ++request.current;
    closeMenu();
    if (!stepping) traversal.current = null;
    if (currentId.current === id) {
      if (saveState.current) recordRecent({ kind: "doc", id });
      return;
    }
    currentId.current = id;
    saveState.current = null;
    setError("");
    setActiveId(id);
  }, []);

  const newNote = useCallback(async () => {
    if (creatingRef.current) return;
    creatingRef.current = true;
    const seq = ++request.current;
    setCreating(true);
    try {
      const doc = await api.createDocument({ title: "" });
      try { localStorage.setItem(`mh.quicknote.autoTitle.${doc.id}`, "1"); }
      catch { sessionAutoTitles.add(doc.id); }
      setTitles(previous => new Map(previous).set(doc.id, doc.title));
      if (seq === request.current) select(doc.id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  }, [select]);

  useEffect(() => {
    let shown = false;
    let resolving: Promise<Titles | undefined> | null = null;
    let timer: ReturnType<typeof setTimeout>;
    const fail = (e: Error) => setError(e.message);
    const refresh = () => {
      if (!shown) return;
      clearTimeout(timer);
      // Do not supersede the directory read that chooses the initial document.
      timer = setTimeout(async () => {
        if (resolving) await resolving;
        if (shown) void reload();
      }, 80);
    };
    // The desktop prewarms #quick hidden. Resolve history only on the first
    // real reveal. An explicit target always wins over an in-flight lookup.
    const show = async (id: string | null) => {
      shown = true;
      traversal.current = null;
      if (id) {
        select(id);
        await reload();
        return;
      }
      if (creatingRef.current || resolving) return;
      const seq = ++request.current;
      resolving = reload();
      const live = await resolving;
      resolving = null;
      if (!live || seq !== request.current || currentId.current) return;
      const latest = recentDocumentIds().find(key => live.has(key));
      if (latest) select(latest);
      else await newNote();
    };
    const reveal = (id: string | null) => void show(id).catch(fail);
    const unsubscribe = qn?.onShow?.(reveal);
    // Older desktop shells have no reveal bridge. A prewarmed Electron window
    // may report visibilityState=visible, but doesn't own focus.
    const focus = () => reveal(null);
    if (!qn?.onShow) {
      window.addEventListener("focus", focus);
      if (document.hasFocus()) focus();
    }
    const recover = (event: Event) => select((event as CustomEvent<{ id: string }>).detail.id);
    const onStorage = (event: StorageEvent) => {
      if (event.key === RECENTS_KEY || event.key === null) traversal.current = null;
    };
    const route = () => {
      const target = parseHash(location.hash);
      window.history.replaceState(null, "", "#quick");
      if (target.kind === "doc") select(target.id);
      if (target.kind === "db") {
        void qn?.openMain?.(viewToHash(target)).then(() => {
          const channel = new BroadcastChannel("mh-open-db");
          channel.postMessage({ dbId: target.id });
          channel.close();
        }).catch(fail);
      }
    };
    document.addEventListener(NAV_INVALIDATE, refresh);
    window.addEventListener(DOCUMENT_RECOVER, recover);
    window.addEventListener("hashchange", route);
    window.addEventListener("storage", onStorage);
    return () => {
      shown = false;
      ++request.current;
      ++read.current;
      clearTimeout(timer);
      unsubscribe?.();
      window.removeEventListener("focus", focus);
      window.removeEventListener("hashchange", route);
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(DOCUMENT_RECOVER, recover);
      document.removeEventListener(NAV_INVALIDATE, refresh);
    };
  }, [qn, select, reload, newNote]);

  useEffect(() => {
    qn?.getAlwaysOnTop().then(setAlwaysOnTop).catch(() => {});
  }, [qn]);

  const toggleWindowPin = async () => {
    if (!qn) return;
    try {
      setAlwaysOnTop(await qn.setAlwaysOnTop(!alwaysOnTop));
    } catch (error) { setError((error as Error).message); }
  };

  const openInMain = async () => {
    if (!activeId) return;
    try {
      const saved = await flushDocument(activeId);
      if (!saved.ok) throw new Error(saved.error);
      if (currentId.current !== activeId) return;
      if (window.metahubDesktop?.documents) {
        await window.metahubDesktop.documents.openMain(activeId);
      } else {
        const channel = new BroadcastChannel("mh-open-doc");
        channel.postMessage({ id: activeId });
        channel.close();
        if (qn?.openMain) await qn.openMain(viewToHash({ kind: "doc", id: activeId }));
        else await window.metahubDesktop?.file?.focusMain();
      }
      await qn?.hide();
    } catch (e) { setError((e as Error).message); }
  };

  const keysRef = useRef<(e: KeyboardEvent) => void>(() => {});
  keysRef.current = (e) => {
    if (pressed(e, "qnHide")) {
      void qn?.hide();
    } else if (pressed(e, "qnNew")) {
      e.preventDefault();
      void newNote();
    } else if (pressed(e, "qnOpenMain")) {
      e.preventDefault();
      void openInMain();
    } else {
      const step = pressed(e, "qnPrev") ? -1 : pressed(e, "qnNext") ? 1 : 0;
      if (!step || !activeId) return;
      e.preventDefault();
      // A switch moves its document to the front of history. Walk a snapshot
      // so repeated shortcuts continue past the first two documents.
      const order = traversal.current ?? switcherIds(titles, readPins("recentDocs"), activeId);
      const i = order.indexOf(activeId);
      if (i < 0) return;
      for (let j = i + step; j >= 0 && j < order.length; j += step) {
        const id = order[j]!;
        if (!titles.has(id)) continue;
        traversal.current = order;
        select(id, true);
        break;
      }
    }
  };
  useEffect(() => {
    const on = (e: KeyboardEvent) => keysRef.current(e);
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, []);

  const deleteActive = async () => {
    if (!activeId) return;
    try {
      const saved = await flushDocument(activeId);
      if (!saved.ok) throw new Error(saved.error);
      if (currentId.current !== activeId) return;
      await undoableDelete({
        label: t("已删除「{title}」", { title: titles.get(activeId) || t("无标题") }),
        run: () => api.deleteDocument(activeId),
        after: () => {
          if (currentId.current !== activeId) return;
          const next = recentDocumentIds().find(id => id !== activeId && titles.has(id));
          if (next) select(next);
          else clearSelection();
        },
        onRestored: () => { select(activeId); void reload(); },
      });
    } catch (e) { setError((e as Error).message); }
  };

  const openList = (button: HTMLButtonElement) => {
    traversal.current = null;
    openMenu(button, close => (
      <>
        <RecentDocuments active={activeId} select={select} />
        <MenuSep />
        <MenuItem icon="plus" label={t("新建笔记")} shortcut="qnNew" onClick={() => { close(); void newNote(); }} />
        {activeId && <>
          <MenuItem icon="externalLink" label={t("在主窗口中打开")} shortcut="qnOpenMain" onClick={() => { close(); void openInMain(); }} />
          <MenuItem icon="trash" label={t("删除当前文档")} danger onClick={() => { close(); void deleteActive(); }} />
        </>}
      </>
    ), { label: t("最近打开"), placement: "above", minWidth: 220 });
  };

  return (
    <div class="qn">
      <div class="qn-bar">
        <span class="qn-brand">{activeId ? titles.get(activeId) || t("无标题") : t("快速笔记")}</span>
        <div class="qn-actions">
          <button class="iconbtn" {...tip(t("新建笔记"), "qnNew")} disabled={creating} onClick={() => void newNote()}>
            <Icon name="plus" />
          </button>
          <button class="iconbtn" {...tip(t("最近打开"))} aria-haspopup="dialog" onClick={e => openList(e.currentTarget)}>
            <Icon name="list" />
          </button>
          {qn && (
            <button class={"iconbtn" + (alwaysOnTop ? " active" : "")}
              {...tip(alwaysOnTop ? t("取消窗口置顶") : t("窗口始终置顶"))}
              aria-pressed={alwaysOnTop} onClick={toggleWindowPin}>
              <Icon name="pin" />
            </button>
          )}
        </div>
      </div>
      {error && <ErrorBar msg={error} onClose={() => setError("")} />}
      <div class="qn-body">
        {activeId ? (
          <DocView
            key={activeId} docId={activeId} autoTitle={usesAutoTitle(activeId)}
            onSaveState={state => {
              if (currentId.current === activeId) saveState.current = state;
            }}
            onError={message => {
              if (currentId.current !== activeId) return;
              if (!saveState.current) clearSelection();
              setError(message);
            }}
          />
        ) : (
          <div class="empty">
            {creating ? <SkelLines n={3} /> : <button class="btn btn-secondary" onClick={newNote}>{t("＋ 新建文档")}</button>}
          </div>
        )}
      </div>
      <DocumentTitles.Provider value={titles}><UiHost /></DocumentTitles.Provider>
    </div>
  );
}
