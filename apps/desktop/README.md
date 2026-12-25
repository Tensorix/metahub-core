# Metahub Desktop

English · [简体中文](./README.zh-CN.md) · [Project README](../../README.md)

The desktop app for [metahub](../../README.md): a Notion-like GUI over the core
sync server, plus native surfaces around it:

- **Quick Notes** opens from the global hotkey, the tray, or the document
  toolbar. On first use the hotkey and tray open the most recent document,
  or create a blank one at the root if there is no history. Use the list
  icon to switch or pin documents on this device. The title bar pin keeps
  the window above other apps, including fullscreen apps on any Space.
- **Quick Board** float window — one database's board, kept live by the
  server's change feed, so agent-driven `mh record update` moves cards on
  screen.
- **"Open with" file editor** — Metahub registers as an alternate editor for
  `.md` / `.txt`; each opened file gets a standalone window editing the file on
  disk (⌘S writes back), with a one-click "import into MetaHub". File I/O stays
  in the main process, restricted to paths the app itself opened.

Both float windows come from one `MiniWindow` shell (shortcut, tray, bounds,
always-on-top persisted per window).

Under the hood it is an Electron shell; the window loads the WebUI served by a
Bun **sidecar** over loopback HTTP.

- **dev**: the sidecar runs from source via `bun run src/server-entry.ts`
  (WebUI builds lazily). Requires Bun on PATH.
- **prod**: the sidecar is a self-contained `bun build --compile` binary that
  embeds the Bun runtime, `bun:sqlite`, the core server, and the prebuilt WebUI
  bundle. The packaged app needs **neither Bun on PATH nor any source tree**.

Data lives in `~/.metahub` (shared with the `mh` CLI). Override via `METAHUB_HOME`.

## Install (Homebrew)

```sh
brew install --cask tensorix/tap/metahub-app
```

Unsigned (open-source). Via Homebrew the app isn't browser-quarantined; if
Gatekeeper still blocks it, add `--no-quarantine`. The CLI is a separate formula:
`brew install tensorix/tap/metahub-cli`. Both are kept current by CI on each
release (see `apps/desktop/scripts/gen-cask.ts`, `scripts/gen-formula.ts`, and
the `update-tap` jobs). Tap repo: <https://github.com/Tensorix/homebrew-tap>.

## Open a document from a browser

Install a desktop build containing the `mh` protocol registration, then link to
`mh://doc/<document-id>`, for example:

```html
<a href="mh://doc/doc_meeting-notes-a1b2c3">Open in Metahub</a>
```

`mh://document/open?id=<document-id>` is also supported. Use the actual `doc_…`
ID of a document available in this app's current hub. These links do not grant
access, import documents, or switch hubs; missing documents use the existing
document view's error handling. Other routes/parameters are rejected.

macOS delivers links via `open-url`; Windows/Linux pass them in launch arguments
or `second-instance`. Cold launches wait for the sidecar and renderer, and warm
launches restore/focus the main window and open the document. When several links
arrive before the UI is ready, the latest document wins.

Protocol registration ships with the **desktop shell**, so updating only the
core sidecar is insufficient. Install/update the desktop app (on Linux use the
deb or a desktop-integrated AppImage). Development/scratch instances do not claim
the installed app's protocol; test the launch-argument path with
`bun run dev -- mh://doc/<document-id>`. For an installed macOS build, test
`open 'mh://doc/<document-id>'` both while the app is running and after quitting.
Browsers may ask permission before opening the app.

## Develop

From the repository root:

```sh
bun install
bun install --cwd apps/desktop
bun run desktop    # build main/preload and the file editor, then launch Electron
```

Or, from `apps/desktop`:

```sh
bun install
bun run dev        # build main/preload, launch Electron, spawn sidecar from source
```

## Build artifacts

```sh
bun run build      # build:main + build:icon + build:sidecars
bun run dist:mac   # → release/*.dmg, *.zip (arm64 + x64)
bun run dist:win   # → release/*.exe (NSIS)
bun run dist:linux # → release/*.AppImage, *.deb
bun run dist       # current platform
```

`build:sidecars` cross-compiles all four sidecar binaries into `resources/`
(named to match electron-builder's `${arch}` macro). It runs the root
`bun run build` first if `dist/webui.js` is missing.

`build:icon` writes `build/icon.png` (1024×1024 placeholder). electron-builder
derives `.icns` / `.ico` / `.png` from it — replace that file with a real logo
to rebrand. Tray icon stays `assets/trayTemplate.png`.

## Cross-platform notes

`bun build --compile` cross-compiles all sidecar binaries from a single host.
Installer creation is more constrained:

- **macOS** dmg/zip (incl. x64) build directly on a Mac. Unsigned / ad-hoc for
  now (`identity: null` in `electron-builder.yml`) — to sign/notarize later, set
  an identity + entitlements there; no code changes needed.
- **Windows** NSIS from macOS needs **wine**. Without it, run `dist:win` on
  Windows or in CI.
- **Linux** `.deb` from macOS may need `dpkg`/`fakeroot` (AppImage usually
  builds fine). If unreliable, run `dist:linux` on Linux or in CI.

## Core auto-update

The app ships **independently** from `core` (CLI + sync server). The packaged
app embeds one sidecar as an offline fallback, but on every launch it checks the
core GitHub Releases for a newer sidecar and downloads it into
`<userData>/core/` — applied on the **next** launch (never hot-swapping the
running one). See `src/core-updater.ts`. This lets core release frequently
without repackaging the (slow, 3-OS) Electron app.

- Channel: GitHub Releases (`v*` tags), verified against `SHA256SUMS-sidecars.txt`.
- Unsigned-safe: a binary fetched programmatically isn't macOS-quarantined; we
  strip the attribute defensively anyway.
- `resolveSidecarCommand()` prefers the cached binary over the bundled one. The
  Settings footer shows the **App** (shell) and **Core** (running sidecar, via
  `/api/version`) versions.

## Releasing

Versions are independent. Bump the version, commit on `main`, then push the tag:

```sh
# desktop shell (3-OS installers → release-desktop.yml)
#   bump apps/desktop/package.json, commit, then:
cd apps/desktop && bun run release      # tags desktop-v<version>

# core (CLI + sidecar binaries → release.yml; also the auto-update source)
#   bump root package.json, commit, then:
bun run release                          # tags v<version>
```

Out of scope for now: code signing/notarization (unsigned/ad-hoc by design).

## License

[AGPL-3.0-only](../../LICENSE).
