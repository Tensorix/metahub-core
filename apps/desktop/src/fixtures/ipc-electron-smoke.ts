import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
/** Run with Electron after bundling with Bun; always uses a disposable profile. */
import { app, protocol, BrowserWindow } from "electron";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchLocalCore, type LocalCore } from "../sidecar-client";
import { desktopProtocol } from "../desktop-protocol";
import { APP_ORIGIN } from "../local-transport";
const home =
  process.env.MH_SMOKE_HOME ?? mkdtempSync(join(tmpdir(), "mh-electron-ipc-"));
mkdirSync(home, { recursive: true });
app.setPath("userData", join(home, "profile"));
protocol.registerSchemesAsPrivileged([
  {
    scheme: "metahub-app",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);
let core: LocalCore | undefined;
let legacy: ChildProcess | undefined;
async function stopLegacy() {
  if (legacy?.pid && legacy.exitCode === null && legacy.signalCode === null) {
    const done = once(legacy, "exit");
    legacy.kill();
    await done;
  }
}
const command = process.env.MH_SMOKE_CORE
  ? { cmd: process.env.MH_SMOKE_CORE, args: [] }
  : { cmd: process.env.MH_SMOKE_BUN!, args: [process.env.MH_SMOKE_ENTRY!] };
const watchdog = setTimeout(() => {
  console.error("IPC smoke timed out");
  app.exit(1);
}, 30000);
void app
  .whenReady()
  .then(async () => {
    core = await launchLocalCore(command, {
      ...process.env,
      METAHUB_HOME: join(home, "db"),
    });
    protocol.handle(
      "metahub-app",
      desktopProtocol(
        (request) =>
          new URL(request.url).pathname === "/smoke"
            ? Promise.resolve(
                new Response("<!doctype html><title>IPC smoke</title>", {
                  headers: { "content-type": "text/html" },
                }),
              )
            : core!.fetch(request),
        async () => new Response("asset"),
      ),
    );
    const win = new BrowserWindow({
      show: false,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    await win.loadURL(APP_ORIGIN + "/smoke");
    const result = await win.webContents.executeJavaScript(`(async () => {
    const health = await (await fetch('/health')).json();
    const created = await (await fetch('/api/documents', { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify({title:'IPC smoke',body:'offline persisted'}) })).json();
    if (!created.id) throw new Error(JSON.stringify(created));
    const read = await (await fetch('/api/document?id='+created.id)).json();
    const upload = await new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest(); xhr.open('POST', '/api/blob');
      xhr.setRequestHeader('content-type', 'application/octet-stream');
      xhr.onload = () => xhr.status === 200 ? resolve(JSON.parse(xhr.responseText)) : reject(new Error(xhr.responseText));
      xhr.onerror = () => reject(new Error('XHR upload failed'));
      xhr.send(new Blob([new Uint8Array(1024 * 1024).fill(73)]).slice(0, 512 * 1024));
    });
    const bytes = new Uint8Array(await (await fetch(upload.url)).arrayBuffer());
    if (bytes.length !== 512 * 1024 || !bytes.every(v => v === 73)) throw new Error('binary upload/download mismatch');
    const ctrl = new AbortController();
    const events = await fetch('/api/changes', {signal:ctrl.signal});
    const first = await events.body.getReader().read(); ctrl.abort();
    return {ok:health.ok, id:created.id, body:read.body, eventBytes:first.value.length, origin:location.origin};
  })()`);
    if (
      !result.ok ||
      result.body !== "offline persisted" ||
      !result.eventBytes ||
      result.origin !== APP_ORIGIN
    )
      throw new Error(JSON.stringify(result));
    // Restart the core and verify the SQLite write survives.
    await core.stop();
    core = await launchLocalCore(command, {
      ...process.env,
      METAHUB_HOME: join(home, "db"),
    });
    const saved = (await (
      await core.fetch(
        new Request(APP_ORIGIN + "/api/document?id=" + result.id),
      )
    ).json()) as any;
    if (saved.body !== result.body)
      throw new Error("write did not survive core restart");
    const benchmark = `(async () => {
      const samples=[];
      for(let i=0;i<60;i++) { const start=performance.now(); const r=await fetch('/api/document?id=${result.id}'); if(!r.ok)throw new Error('benchmark request failed'); await r.json(); if(i>=10)samples.push(performance.now()-start); }
      samples.sort((a,b)=>a-b); return {p50:samples[25],p95:samples[47]};
    })()`;
    const ipc = await win.webContents.executeJavaScript(benchmark);
    legacy = spawn(command.cmd, command.args, {
      env: { ...process.env, METAHUB_HOME: join(home, "db") },
      stdio: ["ignore", "pipe", "pipe"],
    });
    legacy.stderr!.resume();
    const port = await new Promise<number>((resolve, reject) => {
      let out = "";
      const timer = setTimeout(
        () => reject(new Error("legacy benchmark startup timed out")),
        5000,
      );
      legacy!.once("error", reject);
      legacy!.stdout!.on("data", (chunk) => {
        out += chunk.toString();
        const match = out.match(/METAHUB_PORT=(\d+)/);
        if (match) {
          clearTimeout(timer);
          resolve(Number(match[1]));
        }
      });
    });
    try {
      await win.loadURL(`http://127.0.0.1:${port}/health`);
      const tcp = await win.webContents.executeJavaScript(benchmark);
      console.log("IPC_READ_BENCHMARK_MS", JSON.stringify({ ipc, tcp }));
      if (ipc.p95 > tcp.p95 + Math.max(tcp.p95 * 0.1, 5))
        throw new Error("IPC read latency exceeds regression budget");
    } catch (error) {
      // A VPN can break the old baseline. Never turn that into an IPC failure.
      if (String(error).includes("regression budget")) throw error;
      console.log(
        "IPC_READ_BENCHMARK_MS",
        JSON.stringify({
          ipc,
          tcp: "unavailable",
          reason: "legacy TCP baseline could not be measured",
        }),
      );
    }
    await stopLegacy();
    console.log("IPC_SMOKE_OK", JSON.stringify(result));
    win.destroy();
  })
  .then(
    async () => {
      await stopLegacy();
      await core?.stop();
      clearTimeout(watchdog);
      app.exit(0);
    },
    async (error) => {
      console.error(error);
      await stopLegacy();
      await core?.stop();
      clearTimeout(watchdog);
      app.exit(1);
    },
  );
