import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  createEndpoint,
  localFetch,
  TRANSPORT_VERSION,
  INTERNAL_ORIGIN,
} from "./local-transport";

export async function launchLocalCore(
  command: { cmd: string; args: string[] },
  env: NodeJS.ProcessEnv = process.env,
) {
  const deadline = Date.now() + 15000;
  const endpoint = createEndpoint();
  const child = spawn(command.cmd, [...command.args, "--desktop-ipc-v1"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...env,
      METAHUB_APP: "desktop",
      METAHUB_IPC_PATH: endpoint.path,
      METAHUB_IPC_TOKEN: endpoint.token,
    },
  });
  child.once("exit", () => endpoint.dispose());
  const stop = async () => {
    if (
      child.pid != null &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      const exited = once(child, "exit").catch(() => {});
      child.kill();
      const force = setTimeout(() => child.kill("SIGKILL"), 2000);
      await exited;
      clearTimeout(force);
    }
    endpoint.dispose();
  };
  try {
    await new Promise<void>((resolve, reject) => {
      let output = "";
      const timer = setTimeout(
        () => finish(new Error("Desktop core handshake timed out")),
        15000,
      );
      const fail = () =>
        finish(new Error("Desktop core exited before becoming ready"));
      const error = (e: Error) => finish(e);
      function finish(e?: Error) {
        clearTimeout(timer);
        child.off("error", error);
        child.off("exit", fail);
        child.stdout.off("data", data);
        e ? reject(e) : resolve();
      }
      function data(chunk: Buffer) {
        output += chunk.toString();
        if (output.length > 65536) output = output.slice(-65536);
        for (;;) {
          const end = output.indexOf("\n");
          if (end < 0) break;
          const line = output.slice(0, end).trim();
          output = output.slice(end + 1);
          if (line.startsWith("METAHUB_PORT="))
            return finish(new Error("Core does not support desktop IPC"));
          if (line.startsWith("METAHUB_IPC_READY="))
            return finish(
              line === `METAHUB_IPC_READY=${TRANSPORT_VERSION}`
                ? undefined
                : new Error("Incompatible desktop IPC version"),
            );
        }
      }
      child.stdout.on("data", data);
      child.once("error", error);
      child.once("exit", fail);
      // Drain diagnostics without exposing potentially sensitive remote URLs.
      child.stderr.resume();
    });
    child.stdout.resume();
    const fetch = (request: Request) => localFetch(endpoint, request);
    const res = await fetch(
      new Request(INTERNAL_ORIGIN + "/health", {
        signal: AbortSignal.timeout(
          Math.max(1, Math.min(2000, deadline - Date.now())),
        ),
      }),
    );
    if (!res.ok || !((await res.json()) as { ok?: boolean }).ok)
      throw new Error("Desktop core local health check failed");
    return { child, fetch, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
export type LocalCore = Awaited<ReturnType<typeof launchLocalCore>>;
