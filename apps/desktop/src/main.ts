import { desktopProtocol } from "./desktop-protocol";
import { pathToFileURL } from "node:url";
import { APP_ORIGIN, isAppUrl } from "./local-transport";
import { launchLocalCore, type LocalCore } from "./sidecar-client";
import { LIGHT_THEME, DARK_THEME } from "../../../src/core/ui-theme.ts";
/**
 * Electron main process for the Metahub desktop app.
 *
 * Runs on Electron's bundled Node runtime. It spawns the Bun sidecar
 * (server-entry.ts) which serves the existing request handler over private
 * local IPC. After a versioned handshake and local health check, it loads
 * the embedded WebUI through the metahub-app protocol. No core logic lives here — this is just a shell.
 *
 * It also hosts the Quick Notes window: a small, optionally-translucent,
 * always-on-top markdown window summoned by a global shortcut or the tray
 * icon. It loads the same WebUI bundle at `…/#quick` (see src/webui/app.tsx).
 * Shortcut / always-on-top / window bounds are persisted locally as JSON.
 *
 * And the file-editor windows: Metahub registers as an "open with" handler for
 * .txt/.md (electron-builder fileAssociations); opened files get a standalone
 * editor window at `…/#file?path=…` with an 导入到 MetaHub button. File I/O
 * stays in this process (file: IPC, path-allowlisted).
 */
import {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  screen,
  shell,
  Tray,
  protocol,
  net,
} from "electron";
import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { getLocale, setLocale, tm, type Locale } from "./i18n.ts";
import {
  cachedBinaryPath,
  fetchLatestCoreRelease,
  getInstalledCoreVersion,
  maybeUpdateCore,
} from "./core-updater";
import {
  quarantineLegacyServiceWorkerStorage,
  removeQuarantinedServiceWorkerStorage,
} from "./service-worker-cleanup";
import { tagToVersion } from "./version-util";
import { DOCUMENT_PROTOCOL, installDocumentLinks } from "./document-links";
import { installDocumentWindows } from "./document-windows";

// Startup timing: one line per cold-start milestone, relative to process start.
// Cheap and permanent — this is how we keep the cold-start budget honest.
const t0 = Date.now();
function perf(event: string): void {
  console.log(`[perf] ${event} +${Date.now() - t0}ms`);
}

/** Per-window load milestones. Reading the segments:
 *  created→did-start-loading ≈ renderer spawn + preload;
 *  →dom-ready ≈ HTML + render-blocking CSS;
 *  →did-finish-load ≈ all sync subresources (webui.js — in dev incl. the
 *  server-side Bun.build); →ready-to-show ≈ JS execution + first frame. */
function perfWindow(win: BrowserWindow, label: string): void {
  perf(`${label} created`);
  const wc = win.webContents;
  wc.once("did-start-loading", () => perf(`${label} did-start-loading`));
  wc.once("dom-ready", () => perf(`${label} dom-ready`));
  wc.once("did-finish-load", () => perf(`${label} did-finish-load`));
}


const DEFAULT_NOTE_SHORTCUT = "CommandOrControl+Shift+Space";
const DEFAULT_BOARD_SHORTCUT = "CommandOrControl+Shift+B";

// Test-only isolation: point userData at a scratch dir so a second instance
// (integration debugging against a scratch METAHUB_HOME) never touches the
// real profile. No effect unless the env var is set.
if (process.env.MH_TEST_USER_DATA) {
  app.setPath("userData", process.env.MH_TEST_USER_DATA);
} else if (!app.isPackaged) {
  // Dev runs must NOT share the packaged app's userData (same package.json
  // name → same default dir). A resident packaged Metahub owns that profile's
  // cache databases; a dev instance that steals the stale single-instance lock
  // (the packaged socket in /var/folders gets purged by macOS) then runs a
  // SECOND Chromium against the same profile, and every dev renderer's first
  // JS load stalls ~4s in cross-process cache-lock recovery. Separate dir —
  // dev and the packaged app coexist cleanly, each with its own lock.
  app.setPath("userData", `${app.getPath("userData")}-dev`);
}

// Older desktop releases registered a Service Worker for every random sidecar
// port. Those origins share this Electron profile but cannot be enumerated from
// the current renderer, eventually leaving Chromium with a large/corrupt
// Service Worker database. Detach it before Chromium opens the profile; removal
// happens in the background once the app is ready.
const legacyServiceWorkerCleanup = quarantineLegacyServiceWorkerStorage(app.getPath("userData"));
if (legacyServiceWorkerCleanup.warning) {
  console.warn(
    "[desktop] could not detach legacy Service Worker storage:",
    legacyServiceWorkerCleanup.warning,
  );
}

// Single instance: a Win/Linux "打开方式" launch spawns a second process; forward
// its file args to the running instance instead of booting a second sidecar /
// tray / shortcut. The lock is scoped to userData, so an MH_TEST_USER_DATA
// scratch instance (redirected above) still coexists with the real app.
const ownsInstanceLock = app.requestSingleInstanceLock();
if (!ownsInstanceLock) {
  app.quit();
} else {
  // Installer metadata registers the scheme on every supported platform. Only
  // the packaged app claims it at runtime; development/scratch instances must
  // not replace the user's installed handler.
  if (app.isPackaged && !process.env.MH_TEST_USER_DATA) {
    if (!app.setAsDefaultProtocolClient(DOCUMENT_PROTOCOL)) {
      console.warn("[desktop] could not register mh URL protocol");
    }
  }
  app.on("second-instance", (_e, argv, workingDirectory) => {
    // Relative paths in the forwarded argv are relative to the SECOND
    // instance's cwd — resolve against it, not our own.
    const files = fileArgsFrom(argv, workingDirectory);
    const openedDocument = documentLinks.handleArguments(argv);
    if (files.length > 0) files.forEach(queueOpenFile);
    else if (!openedDocument) showMainWindow();
  });
}

// macOS file-association / dock-drop opens. Fires before app.whenReady() for
// launch-time opens, so this must be registered at module scope; paths queue
// until the sidecar is healthy (drained at the end of startup).
app.on("open-file", (e, path) => {
  e.preventDefault();
  queueOpenFile(path);
});

/**
 * Resolve a path inside the app bundle. NOTE: do not use `__dirname` here —
 * `bun build` inlines it to the *source* dir (apps/desktop/src) at build time,
 * so `join(__dirname, "preload.js")` would point at a nonexistent file and the
 * preload would silently fail to load (no window.metahubDesktop bridge).
 * `app.getAppPath()` is the real app root (apps/desktop) at runtime.
 */
function appFile(...segments: string[]): string {
  return join(app.getAppPath(), ...segments);
}

const desktopOrigin = (_port?: number) => APP_ORIGIN;
protocol.registerSchemesAsPrivileged([{ scheme: "metahub-app", privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }]);
let localCore: LocalCore | null = null;
let reconnecting: Promise<number> | null = null;
let coreSuspended = false;

let sidecar: ChildProcess | null = null;

// Sidecar readiness as an explicit state machine, not a port truthiness probe:
// "booting" (spawn / health poll in flight — a known port is NOT usable yet),
// "ready" (health passed — the only state where server URLs load), "failed"
// (spawn or health error — final). whenReady() is the awaitable form: it
// resolves with the healthy port and rejects on failure.
type ServerPhase = "booting" | "ready" | "failed";
const serverGate = (() => {
  let resolve!: (port: number) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<number>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  promise.catch(() => {}); // a failure with zero waiters must not be an unhandled rejection
  return {
    phase: "booting" as ServerPhase,
    port: 0,
    failure: null as Error | null,
    markReady(port: number): void {
      this.phase = "ready";
      this.port = port;
      resolve(port);
    },
    markFailed(err: Error): void {
      this.phase = "failed";
      this.failure = err;
      reject(err);
    },
    whenReady(): Promise<number> {
      return promise;
    },
  };
})();

let mainWin: BrowserWindow | null = null;
// A main-window request that arrived while the sidecar was still booting
// (second instance, dock activate, 「在主窗口中打开」…). Coalesced — N requests
// still yield one window, created when the server turns healthy.
type MainCommand = "palette" | "openById";
let pendingMainShow: { hash?: string; docId?: string; command?: MainCommand } | null = null;
let splashWin: BrowserWindow | null = null;
let previewWin: BrowserWindow | null = null;
// File-editor windows (the .txt/.md "open with" feature), one per absolute path.
const fileWins = new Map<string, BrowserWindow>();
const fileDirty = new Map<string, boolean>();
// Paths the app itself opened (file association / argv / open-file). The
// file:read/write IPC only accepts paths from this set, so a renderer can
// never reach arbitrary files on disk.
const allowedFilePaths = new Set<string>();
// open-file fires before the sidecar port is known — queue and drain later.
const pendingOpenFiles: string[] = [];
// Register before whenReady for macOS cold launches. The initial hash covers a
// newly created renderer; IPC also navigates an already-open main window.
const documentLinks = installDocumentLinks(app, (id) => {
  showMainWindow(`#/doc/${id}`, id);
});
// Consume launch argv before later OS events, so newer requests always win.
if (ownsInstanceLock) documentLinks.handleArguments(process.argv);
function serverOrigin(): string {
  return desktopOrigin(serverGate.port);
}
// close-flow "保存" waits for the renderer's file:save-done, keyed by WebContents id.
interface SaveResult {
  ok: boolean;
  error?: string;
}
const saveWaiters = new Map<number, (r?: SaveResult) => void>();
// Windows whose dirty-confirm dialog already ran; close() proceeds unprompted.
const forceClosing = new WeakSet<BrowserWindow>();
let tray: Tray | null = null;
let quitting = false;
let quitPending = false;
const documentWindows = installDocumentWindows({
  origin: () => serverGate.whenReady().then(serverOrigin),
  preload: () => appFile("dist", "preload.js"),
  openMain: (id) => showMainWindow(`#/doc/${id}`, id),
  openQuickNote: (id) => quickNote.show(id),
  routeLinks: routeExternalLinks,
  quitting: () => quitting,
});

// ---- sidecar ---------------------------------------------------------------

/** Locate a Bun executable: explicit override, PATH, then common install dirs. */
function resolveBun(): string {
  if (process.env.BUN_PATH) return process.env.BUN_PATH;
  for (const p of ["/opt/homebrew/bin/bun", "/usr/local/bin/bun"]) {
    if (existsSync(p)) return p;
  }
  return "bun"; // rely on PATH (dev is launched from a shell that has bun)
}

/** The compiled sidecar binary name shipped as an extraResource. */
function sidecarBinaryName(): string {
  return process.platform === "win32" ? "metahub-sidecar.exe" : "metahub-sidecar";
}

/**
 * Pick the packaged sidecar binary: prefer the auto-updated copy in the
 * user-data cache (written by core-updater on a prior launch), falling back to
 * the one bundled in Resources/. This is what gives us "core updates without
 * repackaging the app" — see core-updater.ts.
 */
function packagedSidecarPath(): string {
  const cached = cachedBinaryPath();
  if (existsSync(cached)) {
    try {
      accessSync(cached, constants.X_OK);
      return cached;
    } catch {
      /* not executable — fall back to the bundled copy */
    }
  }
  return join(process.resourcesPath, sidecarBinaryName());
}

/**
 * Resolve how to launch the sidecar.
 *  - packaged: run the self-contained compiled binary (cached update, else the
 *    one bundled in Resources/). No Bun on PATH, no source tree needed.
 *  - dev: `bun run src/server-entry.ts` from source (WebUI builds lazily).
 */
function resolveSidecarCommand(): { cmd: string; args: string[] } {
  if (app.isPackaged) {
    return { cmd: packagedSidecarPath(), args: [] };
  }
  return { cmd: resolveBun(), args: ["run", appFile("src", "server-entry.ts")] };
}

/** Start and verify the private sidecar; retain the gate’s numeric ready marker. */
async function startSidecar(_port = 0): Promise<number> {
  const command = resolveSidecarCommand();
  try { localCore = await launchLocalCore(command); }
  catch (error) {
    const bundled = join(process.resourcesPath ?? "", sidecarBinaryName());
    if (!app.isPackaged || command.cmd === bundled) throw error;
    console.warn("[desktop] cached core rejected; trying bundled core");
    localCore = await launchLocalCore({ cmd: bundled, args: [] });
  }
  sidecar = localCore.child;
  return 1; // Stable generation-independent address; no TCP port is allocated.
}
async function waitForHealth(_port: number): Promise<void> {
  if (!localCore) throw new Error("Local core unavailable");
  const res = await localCore.fetch(new Request(APP_ORIGIN + "/health", { signal: AbortSignal.timeout(2000) }));
  if (!res.ok || !(await res.json() as { ok?: boolean }).ok) throw new Error("Local core health check failed");
}

// ---- windows ---------------------------------------------------------------

/**
 * Show a tiny branded splash immediately at startup. It covers the whole cold
 * start — sidecar spawn, /health poll, and the WebUI's first paint — so the
 * user never stares at a blank/white window. It is self-contained (no sidecar,
 * no CDN) so it paints instantly; see apps/desktop/assets/splash.html.
 */
function createSplash(): void {
  const win = new BrowserWindow({
    width: 360,
    height: 240,
    frame: false,
    resizable: false,
    movable: true,
    center: true,
    show: false,
    skipTaskbar: true,
    title: "Metahub",
    backgroundColor: nativeTheme.shouldUseDarkColors ? DARK_THEME.bg : LIGHT_THEME.bg,
  });
  splashWin = win;
  perfWindow(win, "splash");
  win.on("closed", () => {
    if (splashWin === win) splashWin = null;
  });
  win.once("ready-to-show", () => win.show());
  void win.loadFile(appFile("assets", "splash.html"), { query: { lang: getLocale() } });
}

function closeSplash(): void {
  if (splashWin && !splashWin.isDestroyed()) splashWin.close();
  splashWin = null;
}

/**
 * Route target="_blank" links to the system browser. Without this Electron
 * opens a bare chrome-less child window for every external link the WebUI
 * renders (关于 page resources, site/share URLs). Only web URLs escape; anything
 * else is denied.
 */
function routeExternalLinks(win: BrowserWindow): void {
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
}

function createWindow(port: number, hash?: string): void {
  const isMac = process.platform === "darwin";
  const win = new BrowserWindow({
    width: 1280,
    height: 832,
    minWidth: 720,
    minHeight: 480,
    title: "Metahub",
    backgroundColor: nativeTheme.shouldUseDarkColors ? DARK_THEME.bg : LIGHT_THEME.bg,
    // Stay hidden until the renderer has painted its first frame, then reveal
    // and hand off from the splash — no white flash, no blank window.
    show: false,
    // macOS: hide the native title bar but keep the inset traffic lights; the
    // WebUI reserves space for them and defines its own drag regions. Other
    // platforms keep the default native frame.
    ...(isMac
      ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 18, y: 17 } }
      : {}),
    webPreferences: {
      preload: appFile("dist", "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWin = win;
  perfWindow(win, "main window");
  routeExternalLinks(win);
  win.on("closed", () => {
    if (mainWin === win) mainWin = null;
  });
  win.once("ready-to-show", () => {
    perf("main window shown");
    win.show();
    win.focus();
    onFirstWindowShown();
    prewarmMiniWindows();
  });
  void win.loadURL(`${desktopOrigin(port)}/${hash ?? ""}`);
}

// A file-only launch (opened via the .txt/.md file association) skips the main
// window, so the post-first-paint work can't live in createWindow alone —
// whichever window paints first (main or file editor) triggers it exactly once.
let firstWindowShown = false;
function onFirstWindowShown(): void {
  if (firstWindowShown) return;
  firstWindowShown = true;
  closeSplash();
  // Check for a newer core sidecar in the background; if found it's cached and
  // used on the NEXT launch (never hot-swapping the running one). Errors are
  // swallowed inside maybeUpdateCore — this must never disrupt the app.
  if (app.isPackaged) setTimeout(() => void maybeUpdateCore(), 3_000);
}

// Quietly warm the mini windows once the MAIN window is up, so their first
// open is instant (the board trails the note by a second so they never compete
// with the main window's first frame). Deliberately NOT tied to file-editor
// windows: a .md-only launch stays lean — two hidden full-bundle windows would
// compete with the sidecar boot running in its background.
let miniWindowsPrewarmed = false;
function prewarmMiniWindows(): void {
  if (miniWindowsPrewarmed) return;
  miniWindowsPrewarmed = true;
  setTimeout(() => quickNote.prewarm(), 0);
  setTimeout(() => quickBoard.prewarm(), 1000);
}

/**
 * Open (or reuse) the frameless image-preview window. Loads the same WebUI at
 * `…/#preview?…` so it's same-origin with the editor — it shares the auth token
 * and blob bytes, flattens+uploads annotations itself, and posts the new /blob URL
 * back to the editor over BroadcastChannel. No top bar on any platform.
 */
function openPreview(p: { src: string; name?: string; blockId: string }): void {
  if (serverGate.phase !== "ready") return;
  const isMac = process.platform === "darwin";
  const params = new URLSearchParams({ src: p.src, bid: p.blockId });
  if (p.name) params.set("name", p.name);
  const url = `${serverOrigin()}/#preview?${params.toString()}`;
  if (previewWin && !previewWin.isDestroyed()) {
    void previewWin.loadURL(url);
    previewWin.focus();
    return;
  }
  const win = new BrowserWindow({
    width: 1040,
    height: 760,
    minWidth: 480,
    minHeight: 360,
    title: p.name || tm("图片预览"),
    frame: false, // no top bar on any platform
    show: false,
    // macOS: translucent "popover" vibrancy behind a transparent window (the WebUI
    // tints it for image contrast — see body.preview-window.desktop-mac). Other
    // platforms get a plain opaque dark frameless window.
    ...(isMac
      ? { vibrancy: "popover" as const, visualEffectState: "active" as const, backgroundColor: "#00000000" }
      : { backgroundColor: nativeTheme.shouldUseDarkColors ? DARK_THEME.bg : LIGHT_THEME.bg }),
    webPreferences: {
      preload: appFile("dist", "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  previewWin = win;
  routeExternalLinks(win);
  win.on("closed", () => {
    if (previewWin === win) previewWin = null;
  });
  win.once("ready-to-show", () => {
    win.show();
    win.focus();
  });
  void win.loadURL(url);
}

// ---- file-editor windows (.txt/.md "open with") ----------------------------

const OPENABLE_EXT = /\.(md|markdown|txt)$/i;

/** Pick real .md/.markdown/.txt paths out of a raw argv (drops flags/dirs).
 *  `cwd` anchors relative paths (a forwarded second-instance argv is relative
 *  to THAT instance's working directory, not ours). */
function fileArgsFrom(argv: string[], cwd?: string): string[] {
  return argv
    .filter((a) => !a.startsWith("-") && OPENABLE_EXT.test(a))
    .map((a) => resolve(cwd ?? process.cwd(), a))
    .filter((a) => existsSync(a));
}

/** Absolute path of the disk-loaded file-editor shell (built by
 *  scripts/build-file-editor.ts), or null when absent — dev running from
 *  source without a desktop build falls back to the sidecar-served #file
 *  route. Checked per call: existsSync is trivial and dev builds appear live. */
function fileEditorShellPath(): string | null {
  const p = appFile("dist", "file-editor.html");
  return existsSync(p) ? p : null;
}

/** Open now if a window can be built (disk shell available, or server up),
 *  else queue for the post-health drain. Dev-without-a-build after a sidecar
 *  failure has no way to ever open the window — say so instead of queueing
 *  forever. */
function queueOpenFile(p: string): void {
  const abs = resolve(p);
  if (app.isReady() && (fileEditorShellPath() || serverGate.phase === "ready")) {
    openFileWindow(abs);
    return;
  }
  if (app.isReady() && serverGate.phase === "failed" && !fileEditorShellPath()) {
    notifyServerUnavailable();
    return;
  }
  pendingOpenFiles.push(abs);
}

function drainPendingFiles(): void {
  const files = pendingOpenFiles.splice(0);
  files.forEach(openFileWindow);
}

function setFileDirty(path: string, dirty: boolean): void {
  fileDirty.set(path, dirty);
  const win = fileWins.get(path);
  if (win && !win.isDestroyed() && process.platform === "darwin") win.setDocumentEdited(dirty);
}

/** Resolves with the renderer's file:save-done report, or `undefined` after
 *  `ms` (a wedged renderer must not hold the close flow forever). */
function waitForSaveDone(win: BrowserWindow, ms: number): Promise<SaveResult | undefined> {
  return new Promise((done) => {
    const id = win.webContents.id;
    const t = setTimeout(() => {
      saveWaiters.delete(id);
      done(undefined);
    }, ms);
    saveWaiters.set(id, (r) => {
      clearTimeout(t);
      saveWaiters.delete(id);
      done(r);
    });
  });
}

const pendingFileCloses = new Map<BrowserWindow, Promise<boolean>>();
function confirmFileClose(win: BrowserWindow, path: string): Promise<boolean> {
  if (!fileDirty.get(path) || win.isDestroyed()) return Promise.resolve(true);
  const pending = pendingFileCloses.get(win);
  if (pending) return pending;
  const task = (async () => {
    const { response } = await dialog.showMessageBox(win, {
      type: "warning", buttons: [tm("保存"), tm("不保存"), tm("取消")], defaultId: 0, cancelId: 2,
      message: tm("是否保存对「{name}」的更改？", { name: basename(path) }),
      detail: tm("不保存将丢弃自上次保存以来的更改。"),
    });
    if (response === 2) return false;
    if (response === 0 && !win.isDestroyed()) {
      const waiting = waitForSaveDone(win, 10_000);
      win.webContents.send("file:request-save");
      const result = await waiting;
      if (fileDirty.get(path)) {
        if (!win.isDestroyed()) await dialog.showMessageBox(win, {
          type: "error", message: tm("无法保存「{name}」", { name: basename(path) }),
          detail: result?.error ?? tm("保存未在限定时间内完成，文件未写入磁盘。"), buttons: [tm("确定")],
        });
        return false;
      }
    }
    return true;
  })();
  pendingFileCloses.set(win, task);
  void task.finally(() => pendingFileCloses.delete(win));
  return task;
}

/**
 * Open (or focus) the standalone file-editor window for a .txt/.md path.
 * Preferred: the disk-loaded shell (dist/file-editor.html + its own small
 * bundle, see src/webui/fileviewer/standalone.tsx) — no sidecar dependency, so
 * the window opens before the server is even up; the preload reads the file
 * synchronously (--mh-open-file) so the first paint already shows the text,
 * and API features (导入到 MetaHub, doclinks) attach via server:origin later.
 * Fallback: the sidecar-served `…/#file?path=…` route (dev without a desktop
 * build). One window per file; Cmd+S saves back to disk via the file: IPC.
 */
function openFileWindow(absPath: string): void {
  const shell = fileEditorShellPath();
  if (!shell && serverGate.phase !== "ready") {
    pendingOpenFiles.push(absPath);
    return;
  }
  allowedFilePaths.add(absPath);
  const existing = fileWins.get(absPath);
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    existing.show();
    existing.focus();
    return;
  }
  const isMac = process.platform === "darwin";
  const win = new BrowserWindow({
    width: 960,
    height: 720,
    minWidth: 480,
    minHeight: 360,
    title: basename(absPath),
    backgroundColor: nativeTheme.shouldUseDarkColors ? DARK_THEME.bg : LIGHT_THEME.bg,
    show: false,
    // Same chrome policy as the main window: inset traffic lights on macOS
    // (the .fw-bar reserves space for them), native frame elsewhere.
    ...(isMac
      ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 18, y: 17 } }
      : {}),
    webPreferences: {
      preload: appFile("dist", "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      // Path only (never content — argv leaks into `ps`): the preload reads the
      // file over the allowlisted sync IPC before the page's first render.
      additionalArguments: [`--mh-open-file=${absPath}`],
    },
  });
  fileWins.set(absPath, win);
  perfWindow(win, "file window");
  fileDirty.set(absPath, false);
  if (isMac) win.setRepresentedFilename(absPath);
  routeExternalLinks(win);

  // Unsaved changes: intercept close with a native 保存/不保存/取消 sheet. "保存"
  // asks the renderer to write (file:request-save → file:save-done) and closes
  // once it reports back (3 s cap so a wedged renderer can't hold the window).
  win.on("close", (e) => {
    if (quitting || forceClosing.has(win) || !fileDirty.get(absPath)) return;
    e.preventDefault();
    void confirmFileClose(win, absPath).then((ok) => {
      if (ok && !win.isDestroyed()) { forceClosing.add(win); win.close(); }
    });
  });
  win.on("closed", () => {
    fileWins.delete(absPath);
    fileDirty.delete(absPath);
  });
  win.once("ready-to-show", () => {
    perf("file window shown");
    win.show();
    win.focus();
    onFirstWindowShown();
  });
  if (shell) {
    // The packaged file editor is served before the core is ready. Resolve
    // its initial theme from the native setting to avoid a wrong-theme flash.
    void win.loadURL(`${APP_ORIGIN}/_desktop/file-editor.html?${new URLSearchParams({ path: absPath, theme: nativeTheme.shouldUseDarkColors ? "dark" : "light", lang: getLocale() })}`);
  } else {
    const params = new URLSearchParams({ path: absPath });
    void win.loadURL(`${serverOrigin()}/#file?${params.toString()}`);
  }
}

/** Non-fatal "server didn't start" notice for post-failure user actions that
 *  need the main window or a mini window. */
function notifyServerUnavailable(): void {
  dialog.showErrorBox(
    tm("Metahub 服务未启动"),
    tm("此窗口需要后台服务，但它未能启动：\n{msg}\n\n文件编辑窗口不受影响；可从托盘菜单退出后重新启动 Metahub。", {
      msg: serverGate.failure?.message ?? tm("未知错误"),
    }),
  );
}

/** Push a message to the main window's renderer (waits for a fresh window's load). */
function sendToMain(channel: string, payload: unknown): void {
  if (!mainWin || mainWin.isDestroyed()) return;
  const wc = mainWin.webContents;
  const send = () => {
    if (!wc.isDestroyed()) wc.send(channel, payload);
  };
  if (wc.isLoading()) wc.once("did-finish-load", send);
  else send();
}

/** Deliver a doc deep-link to the main window (mh:open-doc). */
function sendOpenDoc(docId: string): void {
  sendToMain("mh:open-doc", { id: docId });
}

/** App-menu command: raise the main window and open its palette. */
function sendMainCommand(command: MainCommand): void {
  showMainWindow();
  if (serverGate.phase === "booting" && pendingMainShow) pendingMainShow.command = command;
  else sendToMain("mh:command", { name: command });
}

/** macOS application menu: stock roles plus a 文件 menu with the palette entries. */
function buildAppMenu(): Menu {
  return Menu.buildFromTemplate([
    {
      role: "appMenu",
      submenu: [
        { role: "about", label: tm("关于 Metahub") },
        { type: "separator" },
        { role: "services", label: tm("服务") },
        { type: "separator" },
        { role: "hide", label: tm("隐藏 Metahub") },
        { role: "hideOthers", label: tm("隐藏其他") },
        { role: "unhide", label: tm("显示全部") },
        { type: "separator" },
        { role: "quit", label: tm("退出 Metahub") },
      ],
    },
    {
      label: tm("文件"),
      submenu: [
        { label: tm("按 ID 打开…"), click: () => sendMainCommand("openById") },
        { label: tm("命令面板"), accelerator: "CmdOrCtrl+Shift+P", click: () => sendMainCommand("palette") },
        { type: "separator" },
        { role: "close", label: tm("关闭窗口") },
      ],
    },
    {
      label: tm("编辑"),
      submenu: [
        { role: "undo", label: tm("撤销") },
        { role: "redo", label: tm("重做") },
        { type: "separator" },
        { role: "cut", label: tm("剪切") },
        { role: "copy", label: tm("复制") },
        { role: "paste", label: tm("粘贴") },
        { role: "pasteAndMatchStyle", label: tm("粘贴并匹配样式") },
        { role: "delete", label: tm("删除") },
        { role: "selectAll", label: tm("全选") },
      ],
    },
    {
      label: tm("显示"),
      submenu: [
        { role: "reload", label: tm("重新加载") },
        { role: "forceReload", label: tm("强制重新加载") },
        { role: "toggleDevTools", label: tm("开发者工具") },
        { type: "separator" },
        { role: "resetZoom", label: tm("实际大小") },
        { role: "zoomIn", label: tm("放大") },
        { role: "zoomOut", label: tm("缩小") },
        { type: "separator" },
        { role: "togglefullscreen", label: tm("切换全屏") },
      ],
    },
    {
      label: tm("窗口"),
      role: "window",
      submenu: [
        { role: "minimize", label: tm("最小化") },
        { role: "zoom", label: tm("缩放") },
        { type: "separator" },
        { role: "front", label: tm("全部置于顶层") },
      ],
    },
  ]);
}

/**
 * Bring the main window to the front, creating it if it was closed.
 * Used by the macOS dock-icon `activate` handler. Note: a hidden Quick Note
 * window keeps `getAllWindows()` non-empty, so we track the main window
 * explicitly rather than counting windows.
 *
 * While the sidecar is still booting the request is queued (coalesced) and
 * honored when it turns healthy; after a failed boot it surfaces the failure
 * instead of loading a dead URL. `hash` applies to cold creation; `docId` also
 * navigates an existing window over IPC (including external mh:// links).
 */
function showMainWindow(hash?: string, docId?: string): void {
  if (serverGate.phase === "booting") {
    pendingMainShow = {
      hash: hash ?? pendingMainShow?.hash,
      docId: docId ?? pendingMainShow?.docId,
    };
    if (splashWin && !splashWin.isDestroyed()) splashWin.focus();
    return;
  }
  if (serverGate.phase === "failed") {
    notifyServerUnavailable();
    return;
  }
  if (!mainWin || mainWin.isDestroyed()) {
    createWindow(serverGate.port, hash);
  } else {
    if (mainWin.isMinimized()) mainWin.restore();
    mainWin.show();
    mainWin.focus();
  }
  if (docId) sendOpenDoc(docId);
}

// ---- mini windows (quick note / quick board) --------------------------------
// Two hide-don't-close companion windows with one shared lifecycle: pre-warmed
// hidden once the main window is up (first reveal = already painted, no white
// flash), summoned by a global shortcut or the tray, hidden on close, really
// destroyed only at quit. Per-window settings (shortcut / pin / bounds) live in
// their own userData JSON — machine-local state, never in the CRDT.

interface MiniWindowSettings {
  shortcut: string;
  alwaysOnTop: boolean;
  bounds?: { x: number; y: number; width: number; height: number };
}

interface MiniWindowSpec {
  title: "快速笔记" | "快速看板";
  /** Bare-hash entry in the shared webui bundle (see src/webui/app.tsx). */
  hash: string;
  /** IPC channel prefix ("qn" keeps its historical name for compat). */
  ipcPrefix: string;
  defaultShortcut: string;
  /** The note keeps quicknote-settings.json so existing installs migrate nothing. */
  settingsFile: string;
  defaultSize: { width: number; height: number };
  minSize: { width: number; height: number };
}

class MiniWindow {
  win: BrowserWindow | null = null;
  /** Currently registered global accelerator (null when registration failed). */
  shortcut: string | null = null;
  settings: MiniWindowSettings;
  private ready = false; // has this window painted at least once?
  private pendingShow: { documentId: string | null } | null = null;
  private loaded = false;

  constructor(readonly spec: MiniWindowSpec) {
    this.settings = { shortcut: spec.defaultShortcut, alwaysOnTop: false };
  }

  private settingsPath(): string {
    return join(app.getPath("userData"), this.spec.settingsFile);
  }

  loadSettings(): void {
    try {
      const raw = readFileSync(this.settingsPath(), "utf8");
      this.settings = { ...this.settings, ...(JSON.parse(raw) as MiniWindowSettings) };
    } catch {
      // first run / unreadable — keep defaults
    }
    if (!this.settings.shortcut) this.settings.shortcut = this.spec.defaultShortcut;
  }

  saveSettings(): void {
    try {
      writeFileSync(this.settingsPath(), JSON.stringify(this.settings, null, 2));
    } catch (err) {
      console.error(`[${this.spec.ipcPrefix}] failed to save settings:`, (err as Error).message);
    }
  }

  /** Default bottom-right placement on the primary display's work area. */
  private defaultBounds(): { x: number; y: number; width: number; height: number } {
    const { workArea } = screen.getPrimaryDisplay();
    const { width, height } = this.spec.defaultSize;
    const margin = 24;
    return {
      width,
      height,
      x: workArea.x + workArea.width - width - margin,
      y: workArea.y + workArea.height - height - margin,
    };
  }

  private create(): BrowserWindow {
    const isMac = process.platform === "darwin";
    const bounds = this.settings.bounds ?? this.defaultBounds();

    const win = new BrowserWindow({
      ...bounds,
      minWidth: this.spec.minSize.width,
      minHeight: this.spec.minSize.height,
      title: tm(this.spec.title),
      show: false,
      resizable: true,
      alwaysOnTop: this.settings.alwaysOnTop,
      skipTaskbar: true,
      fullscreenable: false,
      // macOS: translucent vibrancy with a hidden-inset title bar (traffic lights
      // float over the draggable top bar). Other platforms: a plain frameless window.
      ...(isMac
        ? {
            // panel: non-activating NSPanel mask at runtime, so the window floats
            // over other apps' full-screen spaces and joins all spaces WITHOUT
            // activating Metahub (no jump back to the main window's desktop). The
            // main app keeps its dock icon — only this window behaves like a panel.
            type: "panel" as const,
            // Minimizing a panel can bring the main window forward.
            minimizable: false,
            vibrancy: "under-window" as const,
            visualEffectState: "active" as const,
            backgroundColor: "#00000000",
            titleBarStyle: "hiddenInset" as const,
          }
        : { frame: false, backgroundColor: "#ffffff" }),
      webPreferences: {
        preload: appFile("dist", "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    if (isMac) {
      // floating level (3) stays above normal windows but below the system IME
      // candidate window (~pop-up-menu, 101) — screen-saver (1000) covered it.
      // Fullscreen-space visibility comes from visibleOnFullScreen, not level;
      // skipTransformProcessType avoids the brief dock flicker of the default
      // process-type transform.
      win.setAlwaysOnTop(this.settings.alwaysOnTop, "floating");
      win.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
    }

    routeExternalLinks(win);
    this.ready = false;
    this.loaded = false;
    if (this.spec.ipcPrefix === "qn") {
      // A hidden prewarm is NOT an open. A visible reload needs a fresh
      // notification, and a request during reload belongs to the new preload.
      win.webContents.on("did-start-navigation", ({ isMainFrame, isSameDocument }) => {
        if (isMainFrame && !isSameDocument) this.loaded = false;
      });
      win.webContents.on("did-finish-load", () => {
        this.loaded = true;
        if (this.ready && this.pendingShow) this.reveal(win);
        else if (win.isVisible()) this.notifyShown(win, null);
      });
    }
    // Content loads once the sidecar is healthy (tray/shortcuts now exist
    // before it is): the normal prewarm path runs post-health so this resolves
    // immediately; a failed sidecar leaves the window blank-hidden and show()
    // surfaces the failure instead.
    void serverGate.whenReady().then(
      (port) => {
        if (!win.isDestroyed()) void win.loadURL(`${desktopOrigin(port)}/${this.spec.hash}`);
      },
      () => {},
    );
    // Decouple create from show: ready-to-show only reveals the window if a show
    // was actually requested. This lets us pre-warm it hidden at startup (render
    // in the background) without it popping up — the first real open is instant.
    win.once("ready-to-show", () => {
      this.ready = true;
      if (this.pendingShow && !win.isDestroyed()) this.reveal(win);
    });

    const persistBounds = debounce(() => {
      if (!win.isDestroyed()) {
        this.settings.bounds = win.getBounds();
        this.saveSettings();
      }
    }, 400);
    win.on("resize", persistBounds);
    win.on("move", persistBounds);

    // Closing just hides — the window stays warm for an instant reopen. It is
    // really destroyed only when the whole app is quitting.
    win.on("close", (e) => {
      if (!quitting) {
        e.preventDefault();
        this.hide();
      }
    });
    win.on("closed", () => {
      if (this.win === win) {
        this.win = null;
        this.ready = false;
        this.pendingShow = null;
      }
    });

    return win;
  }

  private notifyShown(win: BrowserWindow, documentId: string | null): void {
    if (win.webContents.getURL() === `${APP_ORIGIN}/#quick`) {
      win.webContents.send("qn:shown", documentId);
    }
  }

  private reveal(win: BrowserWindow): void {
    if (!this.pendingShow) return;
    if (this.spec.ipcPrefix === "qn") {
      if (!this.loaded) return;
      this.notifyShown(win, this.pendingShow.documentId);
    }
    this.pendingShow = null;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }

  /** Create hidden and render in the background; cheap no-op if already warm. */
  prewarm(): void {
    if (!this.win || this.win.isDestroyed()) this.win = this.create();
  }

  show(documentId: string | null = null): void {
    if (serverGate.phase === "failed") {
      notifyServerUnavailable();
      return;
    }
    if (!this.win || this.win.isDestroyed()) this.win = this.create();
    this.pendingShow = { documentId };
    // Pre-warmed at startup → already painted → reveal instantly. If the user is
    // fast enough to beat first paint, the ready-to-show handler reveals it then.
    if (this.ready) this.reveal(this.win);
  }

  toggle(): void {
    if (this.win && !this.win.isDestroyed() && this.win.isVisible() && this.win.isFocused()) {
      this.hide();
    } else {
      this.show();
    }
  }

  hide(): void {
    this.pendingShow = null;
    if (this.win && !this.win.isDestroyed()) this.win.hide();
  }

  setAlwaysOnTop(on: boolean): boolean {
    this.settings.alwaysOnTop = on;
    if (this.win && !this.win.isDestroyed()) {
      // floating level on macOS keeps the toggle above normal windows without
      // covering the system IME candidate window (see window creation above).
      this.win.setAlwaysOnTop(on, process.platform === "darwin" ? "floating" : "normal");
    }
    this.saveSettings();
    return on;
  }

  /** Register `accel` for this window, replacing its previous registration.
   *  Refuses an accelerator the sibling window holds (same-app re-register
   *  would silently steal it). Returns success. */
  registerShortcut(accel: string): boolean {
    if (miniWindows.some((m) => m !== this && m.shortcut === accel)) return false;
    if (this.shortcut) {
      globalShortcut.unregister(this.shortcut);
      this.shortcut = null;
    }
    let ok = false;
    try {
      ok = globalShortcut.register(accel, () => this.toggle());
    } catch {
      ok = false;
    }
    if (ok) this.shortcut = accel;
    return ok;
  }
}

const quickNote = new MiniWindow({
  title: "快速笔记",
  hash: "#quick",
  ipcPrefix: "qn",
  defaultShortcut: DEFAULT_NOTE_SHORTCUT,
  settingsFile: "quicknote-settings.json",
  defaultSize: { width: 420, height: 560 },
  minSize: { width: 280, height: 240 },
});

const quickBoard = new MiniWindow({
  title: "快速看板",
  hash: "#board",
  ipcPrefix: "qb",
  defaultShortcut: DEFAULT_BOARD_SHORTCUT,
  settingsFile: "quickboard-settings.json",
  defaultSize: { width: 720, height: 560 },
  minSize: { width: 400, height: 300 },
});

const miniWindows = [quickNote, quickBoard];

// ---- tray ------------------------------------------------------------------

function buildTrayMenu(): Menu {
  return Menu.buildFromTemplate([
    { label: tm("快速笔记"), click: () => quickNote.show() },
    { label: tm("快速看板"), click: () => quickBoard.show() },
    { type: "separator" },
    { label: tm("退出 Metahub"), click: () => app.quit() },
  ]);
}

function applyLocale(l: Locale, sender: Electron.WebContents | null): void {
  if (!setLocale(l)) return;
  if (process.platform === "darwin") Menu.setApplicationMenu(buildAppMenu());
  tray?.setContextMenu(buildTrayMenu());
  for (const m of miniWindows) m.win?.setTitle(tm(m.spec.title));
  for (const w of BrowserWindow.getAllWindows()) {
    if (w.isDestroyed() || w === splashWin) continue;
    if (sender && w.webContents === sender) continue;
    w.webContents.reload();
  }
}

function createTray(): void {
  const iconPath = appFile("assets", "trayTemplate.png");
  const image = nativeImage.createFromPath(iconPath);
  if (process.platform === "darwin") image.setTemplateImage(true);
  tray = new Tray(image);
  tray.setToolTip("Metahub");
  tray.setContextMenu(buildTrayMenu());
  // Left-click toggles the note (context menu still available via right-click).
  tray.on("click", () => quickNote.toggle());
}

// ---- IPC (preload bridge) --------------------------------------------------

function registerIpc(): void {
  ipcMain.handle("app:get-version", () => app.getVersion());
  ipcMain.handle("app:set-locale", (e, l: unknown) => {
    if (l === "zh-CN" || l === "en") applyLocale(l, e.sender);
  });

  // Renderer paint milestones (see preload.ts): numbers are renderer-timeOrigin
  // relative; the label resolves from the sending WebContents.
  ipcMain.on("perf:renderer", (e, p: Record<string, number>) => {
    let label = "window";
    if (mainWin && e.sender === mainWin.webContents) label = "main window";
    else if (splashWin && e.sender === splashWin.webContents) label = "splash";
    else {
      for (const w of fileWins.values()) {
        if (w.webContents === e.sender) {
          label = "file window";
          break;
        }
      }
    }
    perf(`${label} renderer ${JSON.stringify(p)}`);
  });

  // Core sidecar update (desktop-only; the WebUI's "软件更新" settings section).
  // `installed` is the version staged on disk (version.json) — what the NEXT
  // launch will run; compared against the running core (/api/version) it tells
  // the UI whether an already-downloaded update is waiting for a restart.
  ipcMain.handle("core:installed-version", () => getInstalledCoreVersion());
  // `latest: null` means the GitHub lookup failed (offline/rate-limited) — the
  // WebUI renders that as 检查失败, never as 已是最新.
  ipcMain.handle("core:check", async () => {
    const release = await fetchLatestCoreRelease();
    return { latest: release ? tagToVersion(release.tag_name) : null };
  });
  // Reuses the startup auto-updater: fetch latest, compare vs staged, download +
  // verify + stage. Returns the staged version, or null if nothing newer.
  // Streams download progress to the invoking window (WebUI footer progress bar);
  // throttled to whole-percent changes (or ~100ms) so a ~64 MB download's thousands
  // of chunks don't flood IPC.
  ipcMain.handle("core:download", (e) => {
    let lastPct = -1;
    let lastAt = 0;
    return maybeUpdateCore((received, total) => {
      const now = Date.now();
      const pct = total > 0 ? Math.floor((received / total) * 100) : -1;
      if (pct === lastPct && now - lastAt < 100) return;
      lastPct = pct;
      lastAt = now;
      // Best-effort: the window may be gone before the ~64 MB stream finishes;
      // sending to a destroyed WebContents must not throw into the download.
      if (!e.sender.isDestroyed()) e.sender.send("core:download-progress", { received, total });
    });
  });
  ipcMain.handle("core:restart", () => {
    app.relaunch();
    app.quit();
  });

  // One identical IPC surface per mini window ("qn:*" / "qb:*").
  for (const m of miniWindows) {
    const p = m.spec.ipcPrefix;
    ipcMain.handle(`${p}:get-settings`, () => ({
      shortcut: m.settings.shortcut,
      alwaysOnTop: m.settings.alwaysOnTop,
    }));

    ipcMain.handle(`${p}:set-shortcut`, (_e, accel: string) => {
      const sibling = miniWindows.find((o) => o !== m && o.shortcut === accel);
      if (sibling) throw new Error(tm("快捷键「{accel}」已被「{title}」占用", { accel, title: tm(sibling.spec.title) }));
      const prev = m.shortcut;
      if (!m.registerShortcut(accel)) {
        if (prev) m.registerShortcut(prev); // restore the working binding
        throw new Error(tm("快捷键「{accel}」无法注册（可能被占用）", { accel }));
      }
      m.settings.shortcut = accel;
      m.saveSettings();
      return { shortcut: m.settings.shortcut, alwaysOnTop: m.settings.alwaysOnTop };
    });

    ipcMain.handle(`${p}:get-always-on-top`, () =>
      m.win && !m.win.isDestroyed() ? m.win.isAlwaysOnTop() : m.settings.alwaysOnTop,
    );

    ipcMain.handle(`${p}:set-always-on-top`, (_e, on: boolean) => m.setAlwaysOnTop(on));

    ipcMain.handle(`${p}:hide`, () => m.hide());

    // Summon from another renderer (e.g. the main window's 浮窗看板 button).
    ipcMain.handle(`${p}:show`, () => m.show());
  }

  // Open the frameless image-preview window for a doc image (see openPreview).
  documentWindows.registerIpc();
  let rebuilding = false;
  ipcMain.handle("replica:rebuild", async (event, url: unknown, automatic: unknown = false) => {
    const origin = desktopOrigin(serverGate.port);
    if (event.sender !== mainWin?.webContents || event.senderFrame !== event.sender.mainFrame ||
        !isAppUrl(event.senderFrame.url) || new URL(event.senderFrame.url).pathname !== "/")
      throw new Error("Untrusted recovery request");
    if (typeof url !== "string" || typeof automatic !== "boolean" || rebuilding || !sidecar) throw new Error("桌面副本正忙");
    rebuilding = true;
    coreSuspended = true;
    let stopped = false;
    let rebuilt = false;
    const inputPaused: BrowserWindow[] = [];
    try {
      for (const win of BrowserWindow.getAllWindows()) {
        if (win.isEnabled() && win.webContents.getURL().startsWith(origin + "/")) {
          win.setEnabled(false);
          inputPaused.push(win);
        }
      }
      await documentWindows.freezeForRecovery();
      const existing = sidecar;
      if (existing && existing.exitCode === null) await new Promise<void>((resolve,reject) => {
        existing.once("exit",() => resolve());
        if (!existing.kill()) reject(new Error("无法暂停桌面同步"));
      });
      stopped = true;
      const { runRecoveryChild } = await import("./recovery-process");
      const result = await runRecoveryChild(resolveSidecarCommand(),url,automatic);
      rebuilt = true;
      return result;
    } finally {
      try {
        if (stopped) {
          const port = await startSidecar(serverGate.port);
          if (port !== serverGate.port) throw new Error("桌面服务地址已变化，请重新启动应用");
          await waitForHealth(port);
          if (rebuilt) {
            for (const win of BrowserWindow.getAllWindows()) {
              if (win.webContents !== event.sender && win.webContents.getURL().startsWith(origin + '/')) win.webContents.reload();
            }
          }
        }
      } finally {
        documentWindows.resumeAll();
        for (const win of inputPaused) if (!win.isDestroyed()) win.setEnabled(true);
        rebuilding = false;
        coreSuspended = false;
      }
    }
  });
  void documentWindows.ready().catch(() => {});
  ipcMain.handle("preview:open", (_e, p: { src: string; name?: string; blockId: string }) => openPreview(p));

  // File-editor window bridge. Reads/writes are gated on allowedFilePaths —
  // only paths the main process itself opened (association/argv/open-file) —
  // so the renderer cannot roam the filesystem.
  const assertAllowed = (p: string): string => {
    const abs = resolve(p);
    if (!allowedFilePaths.has(abs)) throw new Error(`file not opened by Metahub: ${abs}`);
    return abs;
  };
  ipcMain.handle("file:read", (_e, p: string) => {
    const abs = assertAllowed(p);
    return { text: readFileSync(abs, "utf8"), name: basename(abs) };
  });
  // Synchronous variant, called from the PRELOAD of --mh-open-file windows so
  // the page's very first render already has the text. Same allowlist gate;
  // errors become a null returnValue (renderer falls back to the async read).
  ipcMain.on("file:read-sync", (e, p: string) => {
    try {
      const abs = assertAllowed(p);
      e.returnValue = { path: abs, text: readFileSync(abs, "utf8"), name: basename(abs) };
    } catch {
      e.returnValue = null;
    }
  });
  ipcMain.handle("file:write", (_e, p: string, text: string) => {
    const abs = assertAllowed(p);
    writeFileSync(abs, text, "utf8");
    setFileDirty(abs, false);
  });
  ipcMain.handle("file:set-dirty", (_e, p: string, dirty: boolean) => {
    setFileDirty(assertAllowed(p), dirty);
  });
  ipcMain.handle("file:save-done", (e, r?: SaveResult) => {
    saveWaiters.get(e.sender.id)?.(r);
  });
  // 导入到 MetaHub → raise the main window. The doc id also travels renderer-
  // to-renderer over BroadcastChannel("mh-open-doc") when same-origin (#file
  // route); the disk-loaded file:// window can't reach that channel, so the id
  // rides this IPC and is forwarded as mh:open-doc (both deliveries navigate
  // to the same doc — idempotent; a pre-health request queues with the show).
  ipcMain.handle("file:focus-main", (_e, docId?: unknown) => {
    showMainWindow(undefined, typeof docId === "string" && docId ? docId : undefined);
  });

  // Sidecar origin for the disk-loaded file-editor window: resolves once the
  // server is healthy. Never rejects — a failed sidecar leaves it pending and
  // the window's API-dependent features simply stay dormant.
  ipcMain.handle("server:origin", () =>
    serverGate.whenReady().then(serverOrigin, () => new Promise<never>(() => {})),
  );

  // The mini windows' 「在主窗口中打开」: raise the main window, cold-creating it
  // AT the given hash — window creation is exactly when the renderer's
  // BroadcastChannel navigation is lost, so the initial URL covers it. Hash is
  // whitelisted to db/doc routes (id alphabet mirrors view.ts doclinkFromUrl) so
  // the renderer can't steer the shell anywhere else. Known residual race: a
  // second request while the window is still loading only focuses it (the
  // broadcast is lost and the hash isn't re-applied) — two clicks within the
  // first paint, acceptable.
  const MAIN_OPEN_HASH = /^#\/(db\/db_[a-z0-9][a-z0-9-]*(\?view=(table|board|calendar|timeline))?|doc\/doc_[a-z0-9][a-z0-9-]*)$/;
  ipcMain.handle("main:open-at", (_e, hash: unknown) => {
    if (typeof hash !== "string" || !MAIN_OPEN_HASH.test(hash)) return false;
    showMainWindow(hash);
    return true;
  });

  // Open the Cloudflare OAuth consent page in the user's real browser (never an
  // in-app window). Restricted to the Cloudflare dash host so the renderer can't
  // drive the shell to arbitrary external URLs.
  ipcMain.handle("oauth:open-external", async (_e, url: string) => {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return false;
    }
    if (u.protocol !== "https:" || u.hostname !== "dash.cloudflare.com") return false;
    await shell.openExternal(u.toString());
    return true;
  });
}

// ---- helpers ---------------------------------------------------------------

function debounce(fn: () => void, ms: number): () => void {
  let t: ReturnType<typeof setTimeout> | null = null;
  return () => {
    if (t) clearTimeout(t);
    t = setTimeout(fn, ms);
  };
}

function killSidecar(): void {
  if (sidecar && !sidecar.killed) sidecar.kill();
  sidecar = null;
}

// ---- lifecycle -------------------------------------------------------------

app.whenReady().then(() => {
  protocol.handle("metahub-app", desktopProtocol(async request => {
    if (quitting || coreSuspended) return Response.json({ code: "busy", error: "本地服务正在维护，请稍后重试。" }, { status: 503 });
    if (!localCore || localCore.child.exitCode !== null || localCore.child.signalCode !== null) {
      await (reconnecting ??= startSidecar().finally(() => { reconnecting = null; }));
    }
    return localCore!.fetch(request);
  }, name => net.fetch(pathToFileURL(appFile("dist", name)).href)));
  if (!ownsInstanceLock) return; // a protocol handoff must never start a second sidecar
  perf("app ready");
  if (legacyServiceWorkerCleanup.quarantined.length > 0) {
    void removeQuarantinedServiceWorkerStorage(legacyServiceWorkerCleanup.quarantined).then(
      (failures) => {
        if (failures.length > 0) {
          console.warn(
            "[desktop] could not remove detached Service Worker storage:",
            failures.join("; "),
          );
        }
      },
    );
  }
  // macOS: custom application menu; Windows/Linux: no menu bar.
  Menu.setApplicationMenu(process.platform === "darwin" ? buildAppMenu() : null);
  for (const m of miniWindows) m.loadSettings();
  // IPC first: the disk-loaded file-editor windows below need file:read-sync
  // and server:origin before any sidecar exists. Nothing in here touches the
  // server — handlers that need it (preview:open, …) guard on serverGate.
  registerIpc();
  // File-only launch (opened as a .txt/.md handler): show just the file
  // editor, not the whole app. Files arrive either in the launch argv
  // (Win/Linux association, CLI on any platform) or via the early macOS
  // open-file handler. With the disk-loaded editor shell available they open
  // IMMEDIATELY — before the sidecar — and there is no splash: the window
  // with the real text painted IS the startup feedback. The main window stays
  // lazy — dock/tray/「在 MetaHub 中打开」 all go through showMainWindow().
  const launchFiles = fileArgsFrom(process.argv);
  const fileOnlyLaunch = launchFiles.length > 0 || pendingOpenFiles.length > 0;
  const instantFileLaunch = fileOnlyLaunch && fileEditorShellPath() != null;
  if (instantFileLaunch) {
    launchFiles.forEach(queueOpenFile);
    drainPendingFiles();
  } else {
    // Branded feedback up front, before any slow startup work begins.
    createSplash();
  }
  // The sidecar spawns synchronously inside this call (same startup timing as
  // ever); health polling and the post-health window work continue async.
  void bootServer({ fileOnlyLaunch, instantFileLaunch, launchFiles });

  // Server-independent shell setup — deliberately OUTSIDE bootServer's
  // try/catch: a failed sidecar must still leave a controllable app (tray
  // 退出, global shortcuts, dock activate). The windows these summon load
  // their content through serverGate and surface a boot failure themselves.
  createTray();
  registerMiniWindowShortcuts();
  // macOS: re-open / focus the main window when the dock icon is clicked.
  app.on("activate", () => showMainWindow());
});

interface BootOpts {
  fileOnlyLaunch: boolean;
  instantFileLaunch: boolean;
  launchFiles: string[];
}

/** Spawn the sidecar, wait for health, and flip serverGate — the single writer
 *  of the server state machine. */
async function bootServer(opts: BootOpts): Promise<void> {
  try {
    const port = await (reconnecting ??= startSidecar().finally(() => { reconnecting = null; }));
    await waitForHealth(port);
    perf("server healthy");
    serverGate.markReady(port);
    onServerReady(opts);
  } catch (err) {
    serverGate.markFailed(err as Error);
    onServerFailed(err as Error, opts);
  }
}

function onServerReady({ fileOnlyLaunch, instantFileLaunch, launchFiles }: BootOpts): void {
  // (server:origin waiters resolve through serverGate.whenReady — nothing to drain.)
  const pending = pendingMainShow;
  pendingMainShow = null;
  if (!fileOnlyLaunch || pending) {
    createWindow(serverGate.port, pending?.hash);
    if (pending?.docId) sendOpenDoc(pending.docId);
    if (pending?.command) sendToMain("mh:command", { name: pending.command });
  }
  // Open launch files still waiting on the server (fallback #file route — the
  // instant path already opened them at startup). openFileWindow dedupes per
  // path, so a path that somehow arrives twice still gets one window. The
  // drain is unconditional: second-instance/open-file paths may have queued
  // while the server booted.
  if (!instantFileLaunch) launchFiles.forEach(queueOpenFile);
  drainPendingFiles();
}

function onServerFailed(err: Error, { instantFileLaunch }: BootOpts): void {
  closeSplash();
  killSidecar();
  pendingMainShow = null; // a queued show must not resurrect after failure
  // A file-only session whose editor window(s) are already up must not be
  // torn down because the background server failed — on-disk editing works
  // fully without it (导入/doclink features just stay dormant). Tray, menu and
  // shortcuts already exist, so the surviving session stays quittable.
  if (instantFileLaunch && fileWins.size > 0) {
    console.error("[desktop] sidecar failed to start:", err.message);
  } else {
    fatalStartupFailure(err);
  }
}

function fatalStartupFailure(err: Error): void {
  dialog.showErrorBox("Metahub failed to start", err.message);
  app.quit();
}

function registerMiniWindowShortcuts(): void {
  for (const m of miniWindows) {
    if (!m.registerShortcut(m.settings.shortcut) && m.settings.shortcut !== m.spec.defaultShortcut) {
      // Fall back to the default if a persisted custom shortcut is unavailable.
      m.registerShortcut(m.spec.defaultShortcut);
      m.settings.shortcut = m.spec.defaultShortcut;
      m.saveSettings();
    }
  }
}

// The Quick Notes window and tray mean the app intentionally outlives all
// regular windows; do not quit on window-all-closed (even off macOS).
app.on("window-all-closed", () => {
  // no-op: tray + global shortcut keep the app alive
});

app.on("before-quit", (event) => {
  if (quitting) return;
  event.preventDefault();
  if (quitPending) return;
  quitPending = true;
  void (async () => {
    try {
      if (!await documentWindows.prepareQuit()) return;
      for (const [path, win] of fileWins) if (!await confirmFileClose(win, path)) return;
      // Only stop the sidecar AFTER every renderer has confirmed durability.
      quitting = true;
      globalShortcut.unregisterAll();
      app.quit();
    } finally {
      quitPending = false;
      if (!quitting) documentWindows.resumeAll();
    }
  })().catch((error) => console.error("[desktop] quit save failed", error));
});
app.on("will-quit", killSidecar);
process.on("exit", killSidecar);
