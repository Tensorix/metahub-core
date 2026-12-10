import { test, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { launchLocalCore } from "./sidecar-client";
import { APP_ORIGIN } from "./local-transport";

test("real Bun sidecar starts with private IPC and serves version without TCP", async () => {
  const home = await mkdtemp(join(tmpdir(), "mh-core-ipc-test-"));
  let core: Awaited<ReturnType<typeof launchLocalCore>> | undefined;
  try {
    core = await launchLocalCore(
      {
        cmd: process.execPath,
        args: [resolve(import.meta.dir, "server-entry.ts")],
      },
      { ...process.env, METAHUB_HOME: home },
    );
    const response = await core.fetch(new Request(APP_ORIGIN + "/docs.json"));
    expect(response.status).toBe(200);
    expect(((await response.json()) as any).info.version).toBeTruthy();
  } finally {
    await core?.stop();
    try {
      await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (error) {
      // Bun SQLite can retain mapped pages until this test process exits on
      // Windows. Keep only that isolated temp directory for the OS cleanup.
      if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EBUSY") throw error;
    }
  }
}, 20000);

test("missing executable fails promptly instead of hanging while stopping", async () => {
  await expect(
    launchLocalCore({ cmd: "/nonexistent/metahub-core-test", args: [] }),
  ).rejects.toThrow();
}, 3000);
test("legacy cached core is rejected instead of silently using its TCP port", async () => {
  await expect(
    launchLocalCore({
      cmd: process.execPath,
      args: [
        "-e",
        'console.log("METAHUB_PORT=1234"); setInterval(()=>{},1000)',
      ],
    }),
  ).rejects.toThrow("does not support desktop IPC");
}, 5000);

test("offline IPC preserves a known incompatible workspace write lock", async () => {
  const { openMetahub } = await import("../../../src/core/db");
  const { createDocument } = await import("../../../src/core/documents");
  const { observeDataVersion } =
    await import("../../../src/core/sync/data-version");
  const home = await mkdtemp(join(tmpdir(), "mh-ipc-version-lock-"));
  const db = openMetahub(home);
  const doc = createDocument(db, {
    title: "offline readable",
    body: "keep me",
  });
  expect(() => observeDataVersion(db, "test-workspace", 999)).toThrow();
  db.close();
  let core: Awaited<ReturnType<typeof launchLocalCore>> | undefined;
  try {
    core = await launchLocalCore(
      {
        cmd: process.execPath,
        args: [resolve(import.meta.dir, "server-entry.ts")],
      },
      { ...process.env, METAHUB_HOME: home },
    );
    const read = await core.fetch(
      new Request(APP_ORIGIN + "/api/document?id=" + doc.id),
    );
    expect(((await read.json()) as any).body).toBe("keep me");
    const write = await core.fetch(
      new Request(APP_ORIGIN + "/api/documents", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "blocked" }),
      }),
    );
    expect(write.ok).toBe(false);
    expect(((await write.json()) as any).code).toBe("client_update_required");
  } finally {
    await core?.stop();
    try {
      await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (error) {
      // Bun SQLite can retain mapped pages until this test process exits on
      // Windows. Keep only that isolated temp directory for the OS cleanup.
      if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EBUSY") throw error;
    }
  }
}, 20000);
