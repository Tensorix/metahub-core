# Desktop local transport v1

The desktop shell loads `metahub-app://desktop/`. Electron forwards requests to
the Bun sidecar over an authenticated local byte stream (`node:net`): Unix domain
sockets on macOS/Linux and named pipes on Windows. There is no TCP listener in
`--desktop-ipc-v1` mode. CLI/browser and older desktop shells retain HTTP mode.

The core's optional `ServerOptions.listen` adapter supplies a listener to the
existing request handler. `http://127.0.0.1:1` is only an internal Request URL for
existing route/auth semantics; no connection is made to that address. Internal
redirects are mapped back to the desktop origin. Native window checks explicitly
validate scheme and authority instead of Node's opaque URL.origin.

## Wire and lifecycle

Every frame has a one-byte type and four-byte big-endian payload length. Types:
0 = JSON metadata, 1 = bytes, 2 = end. Frames are limited to 64 KiB. Request
metadata carries transport version 1, per-launch token, method, path and headers;
response metadata carries version, status and headers. Request bodies are bounded
to 128 MiB, matching the existing Bun server default; route limits still apply.
Bodies are streamed with backpressure and never Base64 encoded.

Each request owns one connection, including SSE. This intentionally replaces the
initial plan's connection pool: cancellation and core replacement cannot reuse a
partially consumed stream. Reconsider pooling only with measured evidence; the
native benchmark covers the extra connection cost. Closing the client aborts the
server Request and cancels response production. In-flight writes are never
replayed by this transport. Requests made after a core exit can restart it without
reloading windows. Replica rebuild temporarily suspends that automatic restart.

Startup requires `METAHUB_IPC_READY=1` and a local health response. The launcher
rejects legacy port announcements and incompatible versions. Cached-core failure
falls back to the bundled core; there is no silent TCP fallback in the new shell.
The updater verifies staged binaries with the same launcher in an isolated
METAHUB_HOME. Publish a new desktop shell to activate this change.

## Offline behavior and errors

Desktop health, assets and local document requests no longer await the remote
startup version probe. Compatibility requests return persisted state immediately
and schedule a coalesced background refresh, with bounded remote probes. Existing
workspace version locks and initial enrollment protections remain in place.

Missing remote attachments/history still require connectivity. Native connection
errors are classified as `network` with a request ID; local transport failures
return `local_service_unavailable`. Diagnostic messages omit credentials and
query parameters. Local failure does not reload the renderer or discard edits.
The new stable origin starts with its own browser preferences; old Chromium
storage, SQLite and attachment data are not deleted or migrated.

## Verification

Run `bun run build` and `bun run apps/desktop/scripts/test-local-transport.ts` from
the repository root after installing root and desktop dependencies. The script
compiles the real sidecar, launches Electron with a disposable profile, verifies
renderer document creation/read, XHR Blob-slice upload/download, SSE cancellation,
and persistence after a core restart. It compares 50 warmed document reads over
IPC and the legacy HTTP path. Linux CI uses xvfb-run.

On the development macOS machine, the native test passed with Electron 33.4.11 and
Bun 1.3.14; read p50/p95 were 0.5/1.0 ms over IPC and 0.4/0.6 ms over TCP. These are
small-document measurements, not a general throughput or memory benchmark.
The new CI workflow runs on macOS, Windows and Linux; Windows/Linux results must
be checked before release. A full signed installer/VPN-product matrix and large
workspace performance validation remain release acceptance tasks.
