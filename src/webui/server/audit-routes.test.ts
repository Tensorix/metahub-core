import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMetahub } from "../../core/db";
import { createReplicaService } from "../../core/replica/service";
import { replicaRpcOps } from "../../core/replica/rpc";
import { mapApiRequest } from "../data/api-map";
import { webuiRoutes } from "./routes";
import type { RouteCtx } from "../../core/sync/routes";

test("CLI, HTTP and offline RPC share audit pages, details and reversal results", async () => {
  const home = mkdtempSync(join(tmpdir(), "mh-audit-parity-"));
  const db = openMetahub(home);
  const service = createReplicaService(db);
  const ops = replicaRpcOps(() => service);
  function cli(...args: string[]) {
    const child = Bun.spawnSync([process.execPath, "src/cli/index.ts", "audit", ...args], {
      env: { ...process.env, METAHUB_HOME: home, MH_ACTOR: "human" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(child.exitCode).toBe(0);
    return JSON.parse(child.stdout.toString());
  }
  async function request(method: string, path: string, params: URLSearchParams) {
    const route = webuiRoutes.find((r) => r.method === method && r.path === path)!;
    const response = (await route.handler(
      new Request("http://local" + path + "?" + params, { method }),
      { db } as RouteCtx,
    )) as Response;
    expect(response.ok).toBe(true);
    return response.json();
  }
  function offline(method: string, path: string, query: URLSearchParams) {
    const m = mapApiRequest(method, path, query, null)!;
    return ops[m.op]!(...m.args);
  }
  try {
    const doc = service.commands.createDocument({ title: "Before" });
    service.commands.updateDocument(doc.id, { title: "After" });
    const query = new URLSearchParams({ device: "self", limit: "1" });
    const page = cli("list", "--device", "self", "--limit", "1");
    expect(await request("GET", "/api/audit", query)).toEqual(page);
    expect(offline("GET", "/api/audit", query)).toEqual(page);
    const txn = page.entries[0].txn;
    const params = new URLSearchParams({ txn });
    const detail = cli("show", txn);
    expect(await request("GET", "/api/audit/entry", params)).toEqual(detail);
    expect(offline("GET", "/api/audit/entry", params)).toEqual(detail);
    expect(cli("revert", txn).changed).toBe(true);
    expect(service.commands.getDocument(doc.id).title).toBe("Before");
    // Each adapter now sees the same superseded edit.
    const repeat = cli("revert", txn);
    expect(repeat.changed).toBe(false);
    expect(await request("POST", "/api/audit/revert", params)).toEqual(repeat);
    expect(offline("POST", "/api/audit/revert", params)).toEqual(repeat);
  } finally {
    service.dispose();
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});
