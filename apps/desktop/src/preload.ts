/**
 * Preload script. The WebUI talks to the sidecar over HTTP, so it needs almost
 * no IPC. We expose a tiny, read-only environment surface plus the `quicknote`
 * bridge the Quick Notes window and the settings page use to drive the native
 * global shortcut / always-on-top behaviour (see src/webui/desktop.d.ts).
 */
import { contextBridge, ipcRenderer } from "electron";
import { createDocumentLinkInbox } from "./document-link-inbox";

// did-finish-load can precede the WebUI's effect subscription. Listen now so
// links received during cold startup or renderer loading are not lost.
const documentLinkInbox = createDocumentLinkInbox();
ipcRenderer.on("mh:open-doc", (_event, payload: { id?: unknown }) => {
  if (typeof payload?.id === "string" && payload.id) documentLinkInbox.receive(payload.id);
});
const quickNoteInbox = createDocumentLinkInbox<string | null>();
ipcRenderer.on("qn:shown", (_event, id: unknown) => {
  if (id === null || (typeof id === "string" && id)) quickNoteInbox.receive(id);
});

// File-editor windows get their path via additionalArguments; read the content
// synchronously HERE, before any page script runs, so the renderer's first
// render already has the text (no 加载中 state). Path only in argv — content
// travels over the allowlisted sync IPC (file:read-sync in main.ts).
const preloadStart = Date.now();
const openFileArg = process.argv.find((a) => a.startsWith("--mh-open-file="));
let initialFile: { path: string; text: string; name: string } | null = null;
let syncReadMs = -1;
if (openFileArg) {
  const p = openFileArg.slice("--mh-open-file=".length);
  try {
    const t = Date.now();
    initialFile = ipcRenderer.sendSync("file:read-sync", p) ?? null;
    syncReadMs = Date.now() - t;
  } catch {
    initialFile = null; // fall back to the async read in file-editor.tsx
  }
}

// Renderer paint milestones → the main process's [perf] log (numbers are
// relative to this renderer's timeOrigin). Sent once FCP is observed, or on a
// timeout fallback for pages that never paint contentful frames.
window.addEventListener("load", () => {
  let sent = false;
  const send = () => {
    if (sent) return;
    sent = true;
    const nav = performance.getEntriesByType("navigation")[0] as
      | PerformanceNavigationTiming
      | undefined;
    const paints = Object.fromEntries(
      performance.getEntriesByType("paint").map((p) => [p.name, Math.round(p.startTime)]),
    );
    ipcRenderer.send("perf:renderer", {
      dcl: nav ? Math.round(nav.domContentLoadedEventStart) : -1,
      load: nav ? Math.round(nav.loadEventStart) : -1,
      fp: paints["first-paint"] ?? -1,
      fcp: paints["first-contentful-paint"] ?? -1,
      preloadMs: Date.now() - preloadStart,
      syncReadMs,
    });
  };
  try {
    const po = new PerformanceObserver(() => {
      if (performance.getEntriesByType("paint").some((p) => p.name === "first-contentful-paint")) {
        send();
        po.disconnect();
      }
    });
    po.observe({ type: "paint", buffered: true });
  } catch {
    /* paint timing unsupported — timeout fallback below */
  }
  setTimeout(send, 3000);
});

contextBridge.exposeInMainWorld("metahubDesktop", {
  rebuildReplica: (url: string, automatic = false) => ipcRenderer.invoke("replica:rebuild", url, automatic),
  documents: {
    initialId: process.argv.find((arg) => arg.startsWith("--mh-document="))?.slice("--mh-document=".length) ?? null,
    open: (id: string) => ipcRenderer.invoke("documents:open", id),
    openMain: (id: string) => ipcRenderer.invoke("documents:open-main", id),
    setDirty: (dirty: boolean) => ipcRenderer.send("documents:dirty", dirty),
    saveDone: (requestId: number, result: { ok: boolean; error?: string }) => ipcRenderer.send("documents:saved", requestId, result),
    onRequestSave: (cb: (requestId: number) => void) => {
      const listener = (_event: unknown, id: number) => cb(id);
      ipcRenderer.on("documents:save", listener);
      return () => ipcRenderer.removeListener("documents:save", listener);
    },
    onResume: (cb: () => void) => {
      ipcRenderer.on("documents:resume", cb);
      return () => ipcRenderer.removeListener("documents:resume", cb);
    },
  },
  platform: process.platform,
  versions: {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
  },
  appVersion: () => ipcRenderer.invoke("app:get-version"),
  app: {
    setLocale: (locale: "zh-CN" | "en") => ipcRenderer.invoke("app:set-locale", locale),
  },
  coreUpdate: {
    installedVersion: () => ipcRenderer.invoke("core:installed-version"),
    check: () => ipcRenderer.invoke("core:check"),
    download: () => ipcRenderer.invoke("core:download"),
    restart: () => ipcRenderer.invoke("core:restart"),
    onDownloadProgress: (cb: (p: { received: number; total: number }) => void) => {
      const l = (_e: unknown, p: { received: number; total: number }) => cb(p);
      ipcRenderer.on("core:download-progress", l);
      return () => ipcRenderer.removeListener("core:download-progress", l);
    },
  },
  quicknote: {
    getSettings: () => ipcRenderer.invoke("qn:get-settings"),
    setShortcut: (accelerator: string) => ipcRenderer.invoke("qn:set-shortcut", accelerator),
    getAlwaysOnTop: () => ipcRenderer.invoke("qn:get-always-on-top"),
    setAlwaysOnTop: (on: boolean) => ipcRenderer.invoke("qn:set-always-on-top", on),
    hide: () => ipcRenderer.invoke("qn:hide"),
    show: () => ipcRenderer.invoke("qn:show"),
    openDocument: (id: string) => ipcRenderer.invoke("qn:open-document", id),
    onShow: (cb: (id: string | null) => void) => quickNoteInbox.subscribe(cb),
    openMain: (hash: string) => ipcRenderer.invoke("main:open-at", hash),
  },
  quickboard: {
    getSettings: () => ipcRenderer.invoke("qb:get-settings"),
    setShortcut: (accelerator: string) => ipcRenderer.invoke("qb:set-shortcut", accelerator),
    getAlwaysOnTop: () => ipcRenderer.invoke("qb:get-always-on-top"),
    setAlwaysOnTop: (on: boolean) => ipcRenderer.invoke("qb:set-always-on-top", on),
    hide: () => ipcRenderer.invoke("qb:hide"),
    show: () => ipcRenderer.invoke("qb:show"),
    openMain: (hash: string) => ipcRenderer.invoke("main:open-at", hash),
  },
  preview: {
    open: (p: { src: string; name?: string; blockId: string }) => ipcRenderer.invoke("preview:open", p),
  },
  file: {
    read: (path: string) => ipcRenderer.invoke("file:read", path),
    write: (path: string, text: string) => ipcRenderer.invoke("file:write", path, text),
    setDirty: (path: string, dirty: boolean) => ipcRenderer.invoke("file:set-dirty", path, dirty),
    saveDone: (result?: { ok: boolean; error?: string }) =>
      ipcRenderer.invoke("file:save-done", result),
    focusMain: (docId?: string) => ipcRenderer.invoke("file:focus-main", docId),
    onRequestSave: (cb: () => void) => {
      const l = () => cb();
      ipcRenderer.on("file:request-save", l);
      return () => ipcRenderer.removeListener("file:request-save", l);
    },
    initial: initialFile,
  },
  server: {
    // Resolves once the sidecar is healthy — lets the disk-loaded file-editor
    // window attach API-dependent features late instead of waiting to open.
    origin: () => ipcRenderer.invoke("server:origin"),
  },
  // Main window: external mh:// links and file-editor 「在 MetaHub 中打开」.
  onOpenDoc: (cb: (id: string) => void) => documentLinkInbox.subscribe(cb),
  onCommand: (cb: (p: { name: "palette" | "openById" }) => void) => {
    const l = (_e: unknown, p: { name?: string }) => {
      if (p?.name === "palette" || p?.name === "openById") cb({ name: p.name });
    };
    ipcRenderer.on("mh:command", l);
    return () => ipcRenderer.removeListener("mh:command", l);
  },
  oauth: {
    // Open a Cloudflare consent URL in the system browser (main-process validated).
    openExternal: (url: string): Promise<boolean> => ipcRenderer.invoke("oauth:open-external", url),
  },
});
