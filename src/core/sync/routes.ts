import { z } from "zod";
import { editBases, ingestPeerChanges } from "./peer-v2.ts";
import { assertWorkspaceWritable, dataVersionRange, localDataVersion, requireSupportedVersion, saveVersionDraft } from "./data-version.ts";
import { assertReplicaGeneration, readReplicaGeneration } from "./retention-protocol.ts";
import type { ZodType } from "zod";
import type { Database } from "bun:sqlite";
import { changesAfterSeq } from "../crdt.ts";
import {
  SyncRequestSchema,
  SyncResponseSchema,
  HealthResponseSchema,
  SYNC_PATH,
  HEALTH_PATH,
  type SyncRequest,
} from "./protocol.ts";
import { sitesRoutes } from "./sites-routes.ts";
import { peersRoutes } from "./peers-routes.ts";
import { blobRoutes } from "./blob-routes.ts";
import { asMhError, MhError, errorCode, type MhErrorCode } from "../errors.ts";
import { pickLocale } from "./locale.ts";
import { localizeError } from "./page-messages.ts";
import pkg from "../../../package.json" with { type: "json" };
import { BOOTSTRAP_PATH, BOOTSTRAP_CAPABILITY, BootstrapRequestSchema, BootstrapResponseSchema, captureHttpBootstrap } from "./http-bootstrap.ts";

/** Injected at server startup; handlers reuse the open DB connection. */
export interface RouteCtx {
  db: Database;
  node: string;
  /** Desktop's unauthenticated loopback sidecar may preview locally but must
   *  never be accepted as a LAN/public hosting origin. */
  allowRemoteSiteHosting?: boolean;
}

/** HTTP status per error code (see core/errors.ts). Uncategorized errors stay
 *  400, matching the historical catch-all behavior. */
const HTTP_STATUS: Record<MhErrorCode, number> = {
  client_update_required: 426,
  upgrade_required: 426,
  rebootstrap_required: 409,
  history_unavailable: 410,
  invalid_input: 400,
  not_found: 404,
  ambiguous: 400,
  stale: 409,
  conflict: 409,
  auth: 401,
  network: 502,
  rate_limited: 429,
  busy: 503,
  clock_skew: 409,
  port_in_use: 500,
};

/** Turn a thrown handler error into a JSON response: `{error, code?}` with a
 *  semantic status, so HTTP clients can dispatch on `code` like CLI users
 *  dispatch on exit codes. */
export function errorResponse(e: unknown, req?: Request, workspaceId?: string): Response {
  const nativeCode = (e as { code?: string; cause?: { code?: string } } | null)?.code ?? (e as { cause?: { code?: string } } | null)?.cause?.code;
  if (["FailedToOpenSocket", "ConnectionRefused", "ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "EADDRNOTAVAIL"].includes(nativeCode ?? "")) {
    const requestId = req?.headers.get("x-request-id")?.match(/^[a-f0-9-]{36}$/)?.[0] ?? crypto.randomUUID();
    console.warn("[request failed]", JSON.stringify({ requestId, code: nativeCode, method: req?.method, path: req ? new URL(req.url).pathname : undefined }));
    const english = req && pickLocale(req) === "en";
    return Response.json({ code: "network", requestId, error: english ? "The requested network resource is unavailable. Local content remains available; retry when connected." : "网络资源暂时无法访问。本地内容仍可使用，请恢复连接后重试。" }, { status: 502, headers: { "x-request-id": requestId } });
  }
  const message = req ? localizeError(pickLocale(req), e) : e instanceof Error ? e.message : String(e);
  const code = errorCode(e);
  return Response.json(code ? { error: message, code, ...(code === "client_update_required" ? { ...asMhError(e)?.i18n?.params, workspaceId } : {}) } : { error: message }, {
    status: code ? HTTP_STATUS[code] : 400,
    ...(code === "busy" ? { headers: { "retry-after": "1" } } : {}),
  });
}

/**
 * One entry per endpoint. `request`/`response` are Zod schemas that double as
 * the OpenAPI source (see ./openapi.ts). Add an endpoint here and it shows up
 * in /docs automatically — no generate step, no separate spec file.
 */
export interface Route {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  summary: string;
  request?: ZodType;
  response: ZodType;
  handler: (req: Request, ctx: RouteCtx) => Promise<Response> | Response;
}

const VersionDraftSchema = z.object({ editor: z.string().min(1).max(64), doc_id: z.string().min(1), title: z.string(), body: z.string(), version: z.string().nullable() });

const syncRoutes: Route[] = [
  { method: "POST", path: BOOTSTRAP_PATH, summary: "Download a consistent v2 workspace snapshot for a new replica",
    request: BootstrapRequestSchema, response: BootstrapResponseSchema,
    async handler(req, { db, node }) {
      return Response.json(await captureHttpBootstrap(db, node, await req.json()), { headers: { "cache-control": "no-store" } });
    } },
  { method: "POST", path: "/api/local-recovery/version-draft", summary: "Protect editor text locally while a client update is required",
    request: VersionDraftSchema, response: z.object({ saved: z.boolean() }),
    async handler(req, { db }) {
      saveVersionDraft(db, VersionDraftSchema.parse(await req.json()));
      return Response.json({ saved: true });
    } },
  {
    method: "POST",
    path: SYNC_PATH,
    summary: "CRDT replication: push local changes and pull server changes",
    request: SyncRequestSchema,
    response: SyncResponseSchema,
    async handler(req, { db, node }) {
      const body = (await req.json()) as SyncRequest;
      const version = localDataVersion(db);
      requireSupportedVersion(version, body.maxSupportedDataVersion ?? 2, body.minSupportedDataVersion ?? 1);
      assertWorkspaceWritable(db);
      assertReplicaGeneration(db, body.generation);
      requireSupportedVersion(body.dataVersion ?? 2);
      if ((body.dataVersion ?? version) !== version)
        throw new MhError("rebootstrap_required", "workspace data version differs");
      const r = ingestPeerChanges(db, body.changes ?? [], body.bases);
      const skewed = Object.values(r.skewed).reduce((a, b) => a + b, 0);
      const batch = changesAfterSeq(db, body.since ?? 0, {
        limit: body.limit,
        excludeDatasets: body.exclude_datasets,
      });
      return Response.json({
        ...dataVersionRange, dataVersion: localDataVersion(db),
        ...(readReplicaGeneration(db) ? { generation: readReplicaGeneration(db), bases: editBases(db, batch.changes) } : {}),
        node_id: node,
        changes: batch.changes,
        cursor: batch.cursor,
        ...(skewed ? { skewed_rejected: skewed } : {}),
      });
    },
  },
  {
    method: "GET",
    path: HEALTH_PATH,
    summary: "Health check",
    response: HealthResponseSchema,
    handler(_req, { node, db }) {
      return Response.json({
        ok: true,
        ...dataVersionRange, dataVersion: localDataVersion(db),
        ...(readReplicaGeneration(db) ? { generation: readReplicaGeneration(db) } : {}),
        node,
        capabilities: ["site_channels", BOOTSTRAP_CAPABILITY],
        version: pkg.version,
      });
    },
  },
];

// CRDT sync protocol routes + read-only site endpoints (sites are authored via
// the `mh site` CLI) + peer pairing/management endpoints. The WebUI's data API
// is not part of core: it is injected via startServer's `ui` option.
export const routes: Route[] = [...syncRoutes, ...sitesRoutes, ...peersRoutes, ...blobRoutes];
