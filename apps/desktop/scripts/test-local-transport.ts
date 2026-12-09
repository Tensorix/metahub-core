/** Native platform acceptance: renderer -> Electron Node -> compiled Bun core. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
const root = resolve(import.meta.dir, "../../..");
const directory = await mkdtemp(join(tmpdir(), "mh-ipc-acceptance-"));
async function run(args: string[], env = process.env) {
  const child = Bun.spawn(args, {
    cwd: root,
    env,
    stdout: "inherit",
    stderr: "inherit",
  });
  if ((await child.exited) !== 0)
    throw new Error(`Acceptance command failed: ${args[0]}`);
}
try {
  const binary = join(
    directory,
    process.platform === "win32" ? "core.exe" : "core",
  );
  await run([
    process.execPath,
    "build",
    "--compile",
    "apps/desktop/src/server-bundle.ts",
    "--outfile",
    binary,
  ]);
  const fixture = join(directory, "smoke.cjs");
  await run([
    process.execPath,
    "build",
    "apps/desktop/src/fixtures/ipc-electron-smoke.ts",
    "--target=node",
    "--format=cjs",
    "--external",
    "electron",
    "--outfile",
    fixture,
  ]);
  const electron = createRequire(resolve(import.meta.dir, "../package.json"))(
    "electron",
  ) as string;
  const env = {
    ...process.env,
    MH_SMOKE_CORE: binary,
    MH_SMOKE_HOME: join(directory, "session"),
  };
  delete env.ELECTRON_RUN_AS_NODE;
  await run(
    [
      electron,
      ...(process.platform === "linux" && process.env.CI
        ? ["--no-sandbox"]
        : []),
      fixture,
    ],
    env,
  );
} finally {
  await rm(directory, { recursive: true, force: true });
}
