import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMetahub } from "../db.ts";
import { startServer } from "./server.ts";

test("desktop health and local assets do not wait for a stalled remote version probe", async () => {
  if (!process.env.MH_OFFLINE_TEST_CHILD) {
    const child = Bun.spawn([process.execPath, "test", import.meta.path], {
      env: { ...process.env, MH_OFFLINE_TEST_CHILD: "1" }, stdout: "pipe", stderr: "pipe",
    });
    const [code, output] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect({ code, error: code ? output : "" }).toEqual({ code: 0, error: "" });
    return;
  }
  const home = await mkdtemp(join(tmpdir(), "mh-offline-start-"));
  const previous = process.env.METAHUB_HOME;
  process.env.METAHUB_HOME = home;
  let release!: () => void;
  const stalled = new Promise<void>((resolve) => {
    release = resolve;
  });
  let contacted!: () => void;
  const contact = new Promise<void>((resolve) => {
    contacted = resolve;
  });
  const remote = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      contacted();
      await stalled;
      return new Response(null, { status: 404 });
    },
  });
  let running: ReturnType<typeof startServer> | undefined;
  try {
    const db = openMetahub();
    db.query("INSERT INTO peers(url,kind,config,enabled) VALUES(?,?,?,1)").run(
      "s3://offline",
      "s3",
      JSON.stringify({
        endpoint: `http://127.0.0.1:${remote.port}`,
        region: "us-east-1",
        bucket: "test",
        prefix: "mh",
        accessKeyId: "test",
        secretAccessKey: "test",
        encrypt: false,
      }),
    );
    db.close();
    running = startServer({
      port: 0,
      host: "127.0.0.1",
      debug: true,
      loopbackUiOnly: true,
      autoSync: false,
      ui: {
        routes: [],
        async serveAssets(req) {
          return new URL(req.url).pathname === "/"
            ? new Response("local shell")
            : null;
        },
      },
    });
    await Promise.race([
      contact,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("probe did not start")), 2000),
      ),
    ]);
    const origin = `http://127.0.0.1:${running.port}`;
    const health = await fetch(`${origin}/health`, {
      signal: AbortSignal.timeout(1000),
    });
    expect(health.ok).toBe(true);
    const shell = await fetch(origin, { signal: AbortSignal.timeout(1000) });
    expect(await shell.text()).toBe("local shell");
  } finally {
    release();
    running?.stop();
    remote.stop(true);
    if (previous === undefined) delete process.env.METAHUB_HOME;
    else process.env.METAHUB_HOME = previous;
    // The server retains its database handle; do not unlink its WAL while the
    // released background inspection is still completing.
    // This isolated test directory is left for the operating system temp sweep.
  }
}, 15000);
