// Shape of the bridge the Electron preload exposes on `window.metahubDesktop`.
// Present only inside the desktop app; guard with `window.metahubDesktop?.…`
// in the browser WebUI. The `quicknote` surface drives the Quick Notes window
// (global shortcut + always-on-top), persisted by the Electron main process.

export interface QuickNoteSettings {
  shortcut: string;
  alwaysOnTop: boolean;
}

export interface MetahubDesktop {
  rebuildReplica?: (url: string, automatic?: boolean) => Promise<{ packageId: string; pending: number }>;
  documents?: {
    /** Set only on a native document window; routes cannot change its identity. */
    initialId: string | null;
    open: (id: string) => Promise<void>;
    openMain: (id: string) => Promise<void>;
    setDirty: (dirty: boolean) => void;
    saveDone: (requestId: number, result: { ok: boolean; error?: string }) => void;
    onRequestSave: (cb: (requestId: number) => void) => () => void;
    onResume: (cb: () => void) => () => void;
  };
  platform: NodeJS.Platform;
  versions: { electron: string; chrome: string; node: string };
  /** Electron shell (desktop app) version, from the main process. */
  appVersion?: () => Promise<string>;
  app?: { setLocale: (locale: "zh-CN" | "en") => Promise<void> };
  /**
   * Core sidecar auto-update bridge. `installedVersion` is the version staged on
   * disk (runs next launch); `check` hits GitHub for the latest release without
   * downloading — `latest: null` means the lookup FAILED (offline/rate-limited),
   * not "no update"; `download` downloads+verifies+stages it (returns the staged
   * version, or null if nothing newer); `restart` relaunches to apply a staged
   * core. Present only in the desktop app.
   */
  coreUpdate?: {
    installedVersion: () => Promise<string>;
    check: () => Promise<{ latest: string | null }>;
    download: () => Promise<string | null>;
    restart: () => Promise<void>;
    /**
     * Subscribe to download progress while `download()` runs. `total` is 0 when
     * the server sent no Content-Length (render an indeterminate bar). Returns an
     * unsubscribe fn. Optional — absent on older preload builds.
     */
    onDownloadProgress?: (cb: (p: { received: number; total: number }) => void) => () => void;
  };
  quicknote?: {
    getSettings: () => Promise<QuickNoteSettings>;
    setShortcut: (accelerator: string) => Promise<QuickNoteSettings>;
    getAlwaysOnTop: () => Promise<boolean>;
    setAlwaysOnTop: (on: boolean) => Promise<boolean>;
    hide: () => Promise<void>;
    /** Summon the window from another renderer. Optional — absent on older preload builds. */
    show?: () => Promise<void>;
    /** Show a document in the reusable Quick Notes window. Absent on older shells. */
    openDocument?: (id: string) => Promise<void>;
    /** Actual reveals only, never hidden prewarming. null means an ordinary reveal. */
    onShow?: (cb: (id: string | null) => void) => () => void;
    /** Open a db or doc route in the MAIN window: focuses it if it exists
     *  (navigation rides BroadcastChannel), else cold-creates it at this hash.
     *  The main process whitelists the hash (db/doc routes only); rejected → false.
     *  Optional — absent on older preload builds. */
    openMain?: (hash: string) => Promise<boolean>;
  };
  /** Same surface for the Quick Board window ("qb:*" IPC). Absent on older
   *  Electron shells (the core auto-updater refreshes the webui without
   *  repackaging the shell) — feature-detect before use. */
  quickboard?: {
    getSettings: () => Promise<QuickNoteSettings>;
    setShortcut: (accelerator: string) => Promise<QuickNoteSettings>;
    getAlwaysOnTop: () => Promise<boolean>;
    setAlwaysOnTop: (on: boolean) => Promise<boolean>;
    hide: () => Promise<void>;
    /** Summon the window from another renderer. Optional — absent on older preload builds. */
    show?: () => Promise<void>;
    /** See quicknote.openMain — the quick board's 「在主窗口中打开」 button. */
    openMain?: (hash: string) => Promise<boolean>;
  };
  /** Open the image preview in a frameless native window (vs the in-page lightbox
   *  in a browser). The window flattens+re-uploads annotations itself and reports
   *  the new /blob URL back over BroadcastChannel("mh-doc-image"). */
  preview?: {
    open: (p: { src: string; name?: string; blockId: string }) => Promise<void>;
  };
  /** Open a Cloudflare OAuth consent URL in the system browser (the loopback
   *  redirect is caught by the Bun sidecar). Main-process validated to the
   *  Cloudflare dash host. Returns false if the URL was rejected. */
  oauth?: {
    openExternal: (url: string) => Promise<boolean>;
  };
  /**
   * File-editor window bridge (the .txt/.md "open with" feature). read/write
   * are restricted by the main process to paths it opened itself (file
   * association / argv / open-file) — arbitrary paths reject. `setDirty` drives
   * the native unsaved-changes state (macOS close-button dot + close-confirm);
   * `onRequestSave` fires when the user picks 保存 in that confirm — write the
   * file, then call `saveDone` so the window may close. `focusMain` raises the
   * main window (used after 导入到 MetaHub).
   */
  file?: {
    read: (path: string) => Promise<{ text: string; name: string }>;
    write: (path: string, text: string) => Promise<void>;
    setDirty: (path: string, dirty: boolean) => Promise<void>;
    /** Report the close-flow save outcome. The main process trusts its own
     *  dirty flag to decide whether the window may close; `result` only feeds
     *  the failure dialog's message. Zero-arg calls stay valid (older shells). */
    saveDone: (result?: { ok: boolean; error?: string }) => Promise<void>;
    /** Raise the main window; with a doc id, also deep-link it there (the id is
     *  forwarded main-process-side as mh:open-doc — BroadcastChannel can't cross
     *  the file:// / http origins). Optional arg — older shells ignore it. */
    focusMain: (docId?: string) => Promise<void>;
    onRequestSave: (cb: () => void) => () => void;
    /** The opened file, read synchronously during preload for --mh-open-file
     *  windows so the first paint already shows the text. Absent elsewhere and
     *  on older shells. */
    initial?: { path: string; text: string; name: string } | null;
  };
  /** Resolves with the sidecar origin (http://127.0.0.1:<port>) once the server
   *  is healthy — the disk-loaded file-editor window uses it to attach API-
   *  dependent features late. Absent on older shells. */
  server?: {
    origin: () => Promise<string>;
  };
  /** Main window: doc deep-links pushed from the main process (file-editor
   *  「在 MetaHub 中打开」 across the file://→http origin gap). Returns an
   *  unsubscribe fn. Absent on older shells. */
  onOpenDoc?: (cb: (id: string) => void) => () => void;
  /** Main window: app-menu commands (文件 ▸ 按 ID 打开… / 命令面板). Returns an
   *  unsubscribe fn. Absent on older shells. */
  onCommand?: (cb: (p: { name: "palette" | "openById" }) => void) => () => void;
}

declare global {
  interface Window {
    metahubDesktop?: MetahubDesktop;
  }
}
