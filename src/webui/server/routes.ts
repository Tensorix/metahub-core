import { referenceSummaries, type ReferenceSummaryQuery } from '../../core/replica/service.ts';
import { createRecordQuerySessions, type RecordQuery } from '../../shared/views/query.ts';
const queryOwners = new WeakMap<DbDriver,ReturnType<typeof createRecordQuerySessions>>();
function recordQueries(db:DbDriver) {
  let queries=queryOwners.get(db);
  if(!queries) { queries=createRecordQuerySessions(db,()=> (db.query('SELECT coalesce(max(seq),0) AS seq FROM crdt_changes').get() as {seq:number}).seq);queryOwners.set(db,queries); }
  return queries;
}
import { z } from "zod";
import { repairClock } from "../../core/integrity.ts";
import { MhError } from "../../core/errors.ts";
import { hydrateLocalHistory } from "../../core/sync/recovery-local.ts";
import { errorResponse, type Route, type RouteCtx } from "../../core/sync/routes.ts";
import {
  listDatabases,
  createDatabase,
  updateDatabase,
  describeDatabase,
  duplicateDatabase,
} from "../../core/databases.ts";
import {
  listProperties,
  addProperty,
  updateProperty,
  setPropertyWidth,
  removeProperty,
  renameSelectOption,
  removeSelectOption,
  type PropType,
  type PropertyConfig,
} from "../../core/properties.ts";
import {
  listRecords,
  getRecord,
  createRecord,
  updateRecord,
  unsetRecordFields,
  moveRecord,
} from "../../core/records.ts";
import {
  listDocuments,
  getDocument,
  createDocument,
  updateDocument,
  documentVersion,
  moveDocument,
  duplicateDocument,
} from "../../core/documents.ts";
import {
  listDocumentRevisions,
  documentAtVersion,
  revertDocument,
  listRecordRevisions,
  recordAtVersion,
  recordFieldHistory,
  revertRecord,
  listPropertyRevisions,
  revertProperty,
  listDatabaseActivity,
} from "../../core/history.ts";
import { deleteItem, deleteDocumentTree, deleteRecords } from "../../core/replica/undo.ts";
import { listAuditEntries, auditEntryDetail, revertChangeGroup } from "../../core/audit.ts";
import { search } from "../../core/search.ts";
import { lookupCandidates } from "../../core/resolve.ts";
import { getNodeId, setNodeLabel, displayNodes } from "../../core/node.ts";
import {
  cacheStats,
  cachedBlobs,
  readPolicy,
  knownNodes,
  knownBuckets,
  clearCache,
  clearBlobs,
  deleteOrphanBlobs,
  isClearable,
  referencedHashes,
  reconcileCache,
  setFullNodes,
  setRedundancy,
  setPinned,
  verifyAnchorPresence,
  readBlobVerifiedAt,
} from "../../core/blobs.ts";
import type { DbDriver } from "../../core/driver.ts";
import { getServerConfig } from "../../core/config.ts";
import { shareRoutes } from "./share-routes.ts";
import { changesRoutes, broadcast } from "./changes-route.ts";
import { onRemoteSharesChanged, refreshRemoteShares } from "../../core/sync/remote-shares-cache.ts";
import { siteHostingRoutes } from "./site-hosting-routes.ts";
import { edgeRoutes } from "./edge-routes.ts";
import pkg from "../../../package.json" with { type: "json" };

// Read-only viewer + light editing for the browser UI. These routes wrap the
// same core functions the CLI uses, so every write goes through `emit()` and
// replicates over /sync. Ids are carried as query params to keep the server's
// exact-path matcher (see ./routes.ts) and OpenAPI generation unchanged.

// --- pragmatic schemas (drive /docs; intentionally loose) -------------------

const DatabaseSchema = z.object({
  id: z.string(),
  name: z.string(),
  icon: z.string().nullable(),
  meta: z.record(z.string(), z.any()).nullable(),
  created_hlc: z.string(),
});
const PropertySchema = z.object({
  id: z.string(),
  database_id: z.string(),
  name: z.string(),
  type: z.string(),
  config: z.any().nullable(),
  position: z.number(),
});
const RecordSchema = z.object({
  id: z.string(),
  database_id: z.string(),
  values: z
    .record(z.string(), z.any())
    .describe(
      'Field values keyed by property name (e.g. {"Amount":35}). Reads nest cells here; writes take a flat {column: value} map. Lossy when two properties share a name — prefer `cells` then.',
    ),
  cells: z
    .record(z.string(), z.any())
    .describe(
      "Field values keyed by property id — lossless under duplicate property names. Writes accept property ids as keys too.",
    ),
});
const MoveRecordReq = z.object({
  target: z.string(),
  where: z.enum(["before", "after"]),
});
const DocumentSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  database_id: z.string().nullable(),
  parent_id: z.string().nullable(),
  created_hlc: z.string(),
  order_key: z.string().nullable(),
});
const MoveDocumentReq = z.object({
  target: z.string(),
  where: z.enum(["before", "after", "into"]),
});
const DocumentSchema = DocumentSummarySchema.extend({
  body: z.string().nullable(),
  // Read/edit token (max HLC over the doc + its blocks); echo it back as
  // `if_match` on PATCH to detect concurrent changes.
  version: z.string().optional(),
});
const SearchHitSchema = z.object({
  type: z.string(),
  id: z.string(),
  database_id: z.string().nullable(),
  title: z.string().optional(),
  snippet: z.string(),
});
const LookupHitSchema = z.object({
  kind: z.enum(["db", "doc", "rec"]),
  id: z.string(),
  label: z.string(),
  database_id: z.string().nullable(),
});
const ReceiptSchema = z.object({ ok: z.boolean(), txn: z.string().nullable() });
const OkSchema = z.object({ ok: z.boolean() });

const CreateDatabaseReq = z.object({ name: z.string(), icon: z.string().optional() });
const UpdateDatabaseReq = z.object({
  name: z.string().optional(),
  icon: z.string().nullable().optional(),
  meta: z.record(z.string(), z.any()).nullable().optional().describe("Merge patch over per-key metadata; null value deletes a key, null object clears all"),
});
const DuplicateDatabaseReq = z.object({
  name: z.string().optional().describe("Name for the copy (defaults to the source name)"),
  icon: z.string().optional(),
});
const CreatePropertyReq = z.object({
  db: z.string(),
  name: z.string(),
  type: z.string(),
  config: z.any().optional(),
});
const UpdatePropertyReq = z.object({
  name: z.string().optional(),
  type: z.string().optional(),
  config: z.any().optional(),
  position: z.number().optional(),
});
const SetWidthReq = z.object({ width: z.number() });
const RenameOptionReq = z.object({ from: z.string(), to: z.string() });
const RemoveOptionReq = z.object({ name: z.string() });
const RecordValuesReq = z
  .record(z.string(), z.any())
  .describe(
    'Flat { column: value } cell patch (keyed by property name or id). Optional "$unset": ["field",...] removes cell keys (json_remove; distinct from JSON null).',
  );
const CreateDocumentReq = z.object({
  title: z.string(),
  body: z.string().optional(),
  database_id: z.string().optional(),
  parent_id: z.string().optional(),
});
const UpdateDocumentReq = z.object({
  title: z.string().optional(),
  body: z.string().optional(),
  parent_id: z.string().nullable().optional(),
  // Optimistic concurrency: a `version` from GET /api/document. A concurrent
  // change (CLI, another window, sync) makes the PATCH fail 409 `stale`
  // instead of silently clobbering it.
  if_match: z.string().optional(),
});
const DuplicateDocumentReq = z.object({
  title: z.string().optional().describe("Title for the copy (defaults to the source title)"),
  parent_id: z.string().nullable().optional(),
});

const RevisionBase = z.object({
  // Version token (max HLC of the revision); pass as `to` on revert or
  // `version` on GET /api/document/at.
  version: z.string(),
  at: z.string().describe("Wall-clock time of the revision (ISO 8601)"),
  node_id: z.string(),
  kind: z.enum(["user", "repair", "revert"]).describe("Source of the revision"),
  actor: z
    .string()
    .nullable()
    .describe('Actor tag from the change group ("ai" = agent-driven CLI write)'),
  changes: z.number(),
  created: z.boolean(),
  deleted: z.boolean(),
});
const AuditEntitySchema = z.object({
  dataset: z.string(),
  id: z.string(),
  label: z.string().nullable(),
  database_id: z.string().nullable(),
  database_label: z.string().nullable(),
  created: z.boolean(),
  deleted: z.boolean(),
  fields: z.number(),
  blocks_changed: z.number(),
  blocks_deleted: z.number(),
});
const AuditEntryBase = z.object({
  version: z.string(),
  at: z.string(),
  node_id: z.string(),
  kind: z.enum(["user", "repair", "revert"]),
  actor: z.string().nullable(),
  txn: z.string().nullable().describe("Change-group id; null for legacy display-only entries"),
  changes: z.number(),
});
const AuditPageSchema = z.object({
  history_floor: z.string().nullable(),
  entries: z.array(AuditEntryBase.extend({ entities: z.array(AuditEntitySchema) })),
  next: z.string().nullable().describe("Pass as `before` for the next (older) page"),
});
const AuditDiffSchema = z.object({
  col: z.string(),
  label: z.string(),
  before_unknown: z.boolean().optional(),
  before: z.any().optional(),
  after: z.any().optional(),
});
const AuditEntryDetailSchema = AuditEntryBase.extend({
  can_revert: z.boolean(),
  revert_reason: z.literal("history_unavailable").nullable(),
  entities: z.array(
    AuditEntitySchema.extend({
      diffs: z.array(AuditDiffSchema),
      block_diffs: z.array(AuditDiffSchema),
    }),
  ),
});
const RevertGroupResultSchema = z.object({
  txn: z.string(),
  changed: z.boolean(),
  restored_registers: z.number(),
  skipped_registers: z.number(),
  removed_rows: z.number(),
  skipped_rows: z.number(),
});
const DocRevisionSchema = RevisionBase.extend({
  title_changed: z.boolean(),
  blocks_changed: z.number(),
  blocks_deleted: z.number(),
});
const RecordRevisionSchema = RevisionBase.extend({
  fields: z.array(z.string()).describe("Property ids of the cells written"),
  moved: z.boolean(),
});
const DatabaseActivityEntrySchema = RecordRevisionSchema.extend({
  record_id: z.string(),
  record_title: z
    .string()
    .nullable()
    .describe("Title-property value as of this revision (deleted records keep their last title)"),
  diffs: z
    .array(
      z.object({
        prop: z.string(),
        before: z.any().optional(),
        after: z.any().optional(),
      }),
    )
    .describe("Value-level cell changes; a missing side means the cell did not exist"),
});
const DocumentVersionStateSchema = z.object({
  id: z.string(),
  title: z.string(),
  body: z.string(),
  deleted: z.boolean(),
  version: z.string(),
});
const RevertDocumentReq = z.object({
  to: z.string().describe("Version token from /api/document/history"),
  if_match: z.string().optional(),
});
const RevertRecordReq = z.object({
  to: z.string().describe("Version token from /api/record/history"),
});
const RevertDocResultSchema = z.object({
  id: z.string(),
  changed: z.boolean(),
  restored: z.string(),
  version: z.string(),
  undeleted: z.boolean(),
});
const RevertRecordResultSchema = z.object({
  id: z.string(),
  changed: z.boolean(),
  fields: z.array(z.string()),
  undeleted: z.boolean(),
  restored: z.string(),
});
const PropertyRevisionSchema = RevisionBase.extend({
  fields: z.array(z.string()).describe("Definition columns touched (name/type/config/position)"),
  cells_cleared: z.number(),
});
const RevertPropertyReq = z.object({
  to: z.string().describe("Version token from /api/property/history"),
});
const RevertPropertyResultSchema = z.object({
  id: z.string(),
  changed: z.boolean(),
  fields: z.array(z.string()),
  restored_cells: z.number(),
  skipped_cells: z.number(),
  undeleted: z.boolean(),
  restored: z.string(),
});
const RecordVersionStateSchema = z.object({
  id: z.string(),
  database_id: z.string().nullable(),
  deleted: z.boolean(),
  data: z.record(z.string(), z.any()).describe("Cells at that version, keyed by property id"),
  version: z.string(),
});
const FieldHistoryEntrySchema = z.object({
  version: z.string(),
  at: z.string(),
  node_id: z.string(),
  value: z.any().optional(),
  cleared: z.boolean(),
});
const NodeInfoSchema = z.object({
  node_id: z.string(),
  label: z.string().nullable().describe("Synced roster name → pairing label → null when unnamed"),
  self: z.boolean().describe("True for the node serving this request"),
  platform: z.enum(["macos", "windows", "linux", "ios", "android", "web"]).nullable(),
  form: z.enum(["laptop", "desktop", "phone", "server", "browser"]).nullable(),
  app: z.enum(["cli", "server", "desktop", "web"]).nullable(),
});
const CacheStatsSchema = z.object({
  totalBytes: z.number(),
  clearableBytes: z.number(),
  retainedBytes: z.number(),
  count: z.number(),
  clearableCount: z.number(),
});
const BlobPolicySchema = z.object({
  fullNodes: z.array(z.string()),
  redundancy: z.enum(["all", "any"]),
});
const KnownNodeSchema = z.object({
  nodeId: z.string(),
  label: z.string().nullable(),
  self: z.boolean(),
});
const BucketAnchorSchema = z.object({
  url: z.string(),
  label: z.string().nullable(),
  bucket: z.string().nullable(),
});
const BlobCacheSchema = z.object({
  stats: CacheStatsSchema,
  policy: BlobPolicySchema,
  nodes: z.array(KnownNodeSchema),
  buckets: z.array(BucketAnchorSchema).describe("Attached object-storage buckets, selectable as full-blob anchors"),
  quotaBytes: z.number().describe("Auto-evict over this many bytes; 0 = disabled"),
  pinnedCount: z.number(),
  pinnedBytes: z.number(),
  lastVerifiedAt: z
    .number()
    .nullable()
    .describe("Epoch-ms of the last anchor-presence verify; null = never / invalidated"),
  unreachableAnchors: z
    .array(z.string())
    .describe("Anchors the last verify couldn't reach (only populated by /verify)"),
});
const PinReq = z.object({
  hash: z.string(),
  pinned: z.boolean(),
});
const PinResSchema = z.object({ hash: z.string(), pinned: z.boolean() });
const ClearResultSchema = z.object({
  cleared: z.number(),
  freedBytes: z.number(),
  skipped: z.number(),
});
const GcResultSchema = z.object({
  removed: z.number(),
  freedBytes: z.number(),
});
const BlobRowSchema = z.object({
  hash: z.string(),
  size: z.number(),
  contentType: z.string().nullable(),
  lastAccess: z.number().nullable(),
  pinned: z.boolean(),
  pending: z.boolean().describe("Produced here, not yet flushed to an anchor — protected"),
  clearable: z.boolean().describe("Safe to drop: durable on the designated full set"),
  referenced: z.boolean().describe("A live document/site still points at it; !referenced = orphan"),
});
const BlobListSchema = z.array(BlobRowSchema);
const HashListReq = z.object({ hashes: z.array(z.string()) });
const SetBlobPolicyReq = z.object({
  full_nodes: z
    .array(z.string())
    .optional()
    .describe("Full-blob anchors: node ids and/or bucket urls (s3://…)"),
  redundancy: z.enum(["all", "any"]).optional(),
});
const SetBlobPolicyResSchema = z.object({
  policy: BlobPolicySchema,
});

// --- helpers ----------------------------------------------------------------

function need(req: Request, key: string): string {
  const v = new URL(req.url).searchParams.get(key);
  if (!v) throw new Error(`missing query param: ${key}`);
  return v;
}

function opt(req: Request, key: string): string | undefined {
  return new URL(req.url).searchParams.get(key) ?? undefined;
}

/** Wrap a handler: serialize the return value, turn thrown errors into 400 JSON. */
function handle(
  fn: (req: Request, ctx: RouteCtx) => unknown | Promise<unknown>,
): Route["handler"] {
  return async (req, ctx) => {
    try {
      const out = await fn(req, ctx);
      if (out instanceof Response) return out;
      return Response.json(out ?? null);
    } catch (e) {
      return errorResponse(e, req);
    }
  };
}

// --- routes -----------------------------------------------------------------

const VersionSchema = z.object({ version: z.string() });

/** Shape the Settings storage-panel payload. `unreachable` is supplied by /verify
 *  (the anchors it couldn't reach); GET reports the stored last-verified stamp. */
function blobCacheInfo(db: DbDriver, unreachable: string[] = []) {
  reconcileCache(db);
  const pinned = cachedBlobs(db).filter((b) => b.pinned);
  return {
    stats: cacheStats(db),
    policy: readPolicy(db),
    nodes: knownNodes(db),
    buckets: knownBuckets(db),
    quotaBytes: getServerConfig(db).blobCacheQuotaBytes,
    pinnedCount: pinned.length,
    pinnedBytes: pinned.reduce((s, b) => s + b.size, 0),
    lastVerifiedAt: readBlobVerifiedAt(db),
    unreachableAnchors: unreachable,
  };
}

/** Per-blob detail for the Settings blob-manager popup: every cached blob with its
 *  size/type/last-access plus the two computed flags the UI gates actions on —
 *  `clearable` (safe to drop, durable elsewhere) and `referenced` (a live doc/site
 *  points at it; the inverse is an orphan, eligible for true deletion). */
function blobList(db: DbDriver) {
  reconcileCache(db);
  const refs = referencedHashes(db);
  return cachedBlobs(db).map((b) => ({
    hash: b.hash,
    size: b.size,
    contentType: b.content_type,
    lastAccess: b.last_access,
    pinned: !!b.pinned,
    pending: !!b.pending,
    clearable: isClearable(db, b.hash),
    referenced: refs.has(b.hash),
  }));
}

export const webuiRoutes: Route[] = [
 {method:'GET',path:'/api/record-query/status',summary:'Read progressive query status',response:z.unknown(),handler:handle((req,{db})=>recordQueries(db).status(need(req,'id')))},
  {
    method: "POST",
    path: "/api/records/delete",
    summary: "Delete selected records as one operation",
    response: ReceiptSchema,
    handler: handle(async (req, { db }) =>
      deleteRecords(
        db,
        need(req, "db"),
        ((await req.json()) as { ids: string[] } | null)?.ids ?? [],
      ),
    ),
  },
  {
    method: "POST",
    path: "/api/document/delete-tree",
    summary: "Delete document and descendants",
    response: ReceiptSchema,
    handler: handle((req, { db }) => deleteDocumentTree(db, need(req, "id"))),
  },
 {method:'POST',path:'/api/reference-summaries',summary:'Batch reference titles',response:z.unknown(),handler:handle(async(req,{db})=>referenceSummaries(db,(await req.json()) as ReferenceSummaryQuery))},
  {method:'POST',path:'/api/record-query',summary:'Open a disposable record query',response:z.unknown(),handler:handle(async(req,{db})=>recordQueries(db).open(need(req,'db'),(await req.json()) as RecordQuery,()=>!req.signal.aborted))},
  {method:'POST',path:'/api/record-query/page',summary:'Read a bounded query page',response:z.unknown(),handler:handle(async(req,{db})=>{const p=(await req.json()) as { offset?: number; limit?: number; partition?: string };return recordQueries(db).page(need(req,'id'),p.offset,p.limit,p.partition);})},
  {method:'GET',path:'/api/record-query/locate',summary:'Locate a reading anchor',response:z.number(),handler:handle((req,{db})=>recordQueries(db).locate(need(req,'id'),need(req,'record')))},
  {method:'DELETE',path:'/api/record-query',summary:'Close query',response:z.unknown(),handler:handle((req,{db})=>recordQueries(db).close(need(req,'id')))},
  {
    method: "GET",
    path: "/api/version",
    summary: "Version of the running core (sidecar). Used by the desktop app's settings footer.",
    response: VersionSchema,
    handler: () => Response.json({ version: pkg.version }),
  },
  {
    method: "GET",
    path: "/api/databases",
    summary: "List all databases",
    response: z.array(DatabaseSchema),
    handler: handle((_req, { db }) => listDatabases(db)),
  },
  {
    method: "POST",
    path: "/api/databases",
    summary: "Create a database",
    request: CreateDatabaseReq,
    response: DatabaseSchema,
    handler: handle(async (req, { db }) => {
      const body = (await req.json()) as { name: string; icon?: string };
      return createDatabase(db, body);
    }),
  },
  {
    method: "PATCH",
    path: "/api/database",
    summary: "Rename a database, change its icon or patch its metadata. Query: ?id=<id>",
    request: UpdateDatabaseReq,
    response: DatabaseSchema,
    handler: handle(async (req, { db }) => {
      const body = (await req.json()) as { name?: string; icon?: string | null };
      return updateDatabase(db, need(req, "id"), body);
    }),
  },
  {
    method: "POST",
    path: "/api/database/duplicate",
    summary: "Copy a database whole — schema and all records. Query: ?id=<id>",
    request: DuplicateDatabaseReq,
    response: DatabaseSchema,
    handler: handle(async (req, { db }) => {
      const body = (await req.json().catch(() => ({}))) as { name?: string; icon?: string };
      return duplicateDatabase(db, need(req, "id"), body);
    }),
  },
  {
    method: "DELETE",
    path: "/api/database",
    summary: "Delete a database (and stop it being the current one). Query: ?id=<id>",
    response: ReceiptSchema,
    handler: handle((req, { db }) => deleteItem(db, "database", need(req, "id"))),
  },
  {
    method: "GET",
    path: "/api/database/describe",
    summary:
      "Schema introspection for agents: database + properties + example create payload. Query: ?id=<id>",
    response: z.object({
      database: DatabaseSchema,
      properties: z.array(PropertySchema),
      example_create: z.record(z.string(), z.any()),
      query: z.object({
        filter: z.string(),
        sort: z.string(),
        operators: z.array(z.string()),
      }),
    }),
    handler: handle((req, { db }) => describeDatabase(db, need(req, "id"))),
  },
  {
    method: "GET",
    path: "/api/database/activity",
    summary:
      "Recent changes across all records of a database, newest first. Query: ?db=<id>&limit=<n>",
    response: z.array(DatabaseActivityEntrySchema),
    handler: handle((req, { db }) => {
      const limit = opt(req, "limit");
      return listDatabaseActivity(db, need(req, "db"), {
        limit: limit ? Number(limit) : undefined,
      });
    }),
  },
  {
    method: "GET",
    path: "/api/audit",
    summary:
      "The global audit feed: every change group across the whole hub, newest first. " +
      "Query: ?limit=<n>&before=<cursor>&actor=<tag>&device=self|others",
    response: AuditPageSchema,
    handler: handle((req, { db }) => {
      const limit = opt(req, "limit");
      return listAuditEntries(db, {
        limit: limit ? Number(limit) : undefined,
        before: opt(req, "before") || undefined,
        device: opt(req, "device") || undefined,
        actor: opt(req, "actor") || undefined,
      });
    }),
  },
  {
    method: "GET",
    path: "/api/audit/entry",
    summary: "Expand one audit entry with per-register before/after diffs. Query: ?txn=<id>",
    response: AuditEntryDetailSchema,
    handler: handle((req, { db }) => auditEntryDetail(db, need(req, "txn"))),
  },
  {
    method: "POST",
    path: "/api/audit/revert",
    summary:
      "Undo one change group as a new forward revision; registers overwritten since are kept. Query: ?txn=<id>",
    response: RevertGroupResultSchema,
    handler: handle((req, { db }) => revertChangeGroup(db, need(req, "txn"))),
  },
  {
    method: "GET",
    path: "/api/properties",
    summary: "List a database's properties (columns). Query: ?db=<id>",
    response: z.array(PropertySchema),
    handler: handle((req, { db }) => listProperties(db, need(req, "db"))),
  },
  {
    method: "POST",
    path: "/api/properties",
    summary: "Add a property to a database",
    request: CreatePropertyReq,
    response: PropertySchema,
    handler: handle(async (req, { db }) => {
      const body = (await req.json()) as {
        db: string;
        name: string;
        type: PropType;
        config?: PropertyConfig;
      };
      return addProperty(db, body.db, { name: body.name, type: body.type, config: body.config });
    }),
  },
  {
    method: "PATCH",
    path: "/api/property",
    summary:
      "Update a property: rename, change type, edit config, reorder. `config` is merged key-wise into the current config (set a key to null to remove it). Query: ?id=<id>",
    request: UpdatePropertyReq,
    response: PropertySchema,
    handler: handle(async (req, { db }) => {
      const body = (await req.json()) as {
        name?: string;
        type?: PropType;
        config?: PropertyConfig;
        position?: number;
      };
      return updateProperty(db, need(req, "id"), body);
    }),
  },
  {
    method: "POST",
    path: "/api/property/option/rename",
    summary:
      "Rename a select/multi_select option and rewrite every cell using the old name. Query: ?id=<id>",
    request: RenameOptionReq,
    response: z.object({ property: PropertySchema, renamed: z.number() }),
    handler: handle(async (req, { db }) => {
      const body = (await req.json()) as { from: string; to: string };
      return renameSelectOption(db, need(req, "id"), body.from, body.to);
    }),
  },
  {
    method: "POST",
    path: "/api/property/option/remove",
    summary:
      "Remove a select/multi_select option and clear it from every cell using it. Query: ?id=<id>",
    request: RemoveOptionReq,
    response: z.object({ property: PropertySchema, cleared: z.number() }),
    handler: handle(async (req, { db }) => {
      const body = (await req.json()) as { name: string };
      return removeSelectOption(db, need(req, "id"), body.name);
    }),
  },
  {
    method: "PATCH",
    path: "/api/property/width",
    summary: "Set a property's table column width (px). Query: ?id=<id>",
    request: SetWidthReq,
    response: PropertySchema,
    handler: handle(async (req, { db }) => {
      const body = (await req.json()) as { width: number };
      return setPropertyWidth(db, need(req, "id"), body.width);
    }),
  },
  {
    method: "DELETE",
    path: "/api/property",
    summary: "Delete a property (column) and its cells. Query: ?id=<id>",
    response: OkSchema,
    handler: handle((req, { db }) => ({ ok: removeProperty(db, need(req, "id")) })),
  },
  {
    method: "GET",
    path: "/api/property/history",
    summary: "List a property's definition revisions, newest first. Query: ?id=<id>",
    response: z.array(PropertyRevisionSchema),
    handler: handle((req, { db }) => listPropertyRevisions(db, need(req, "id"))),
  },
  {
    method: "POST",
    path: "/api/property/revert",
    summary:
      "Schema rollback: restore a property's definition and the cells its type-change/removal cleared (user edits since are kept). Query: ?id=<id>",
    request: RevertPropertyReq,
    response: RevertPropertyResultSchema,
    handler: handle(async (req, { db }) => {
      const body = (await req.json()) as { to: string };
      return revertProperty(db, need(req, "id"), body.to);
    }),
  },
  {
    method: "GET",
    path: "/api/records",
    summary: "List records in a database. Query: ?db=<id>&sort=<field>&limit=<n>",
    response: z.array(RecordSchema),
    handler: handle((req, { db }) => {
      const limit = opt(req, "limit");
      return listRecords(db, need(req, "db"), {
        sort: opt(req, "sort"),
        limit: limit ? Number(limit) : undefined,
      });
    }),
  },
  {
    method: "POST",
    path: "/api/records",
    summary: "Create a record. Query: ?db=<id>; body is a {field: value} map",
    request: RecordValuesReq,
    response: RecordSchema,
    handler: handle(async (req, { db }) => {
      const values = (await req.json()) as Record<string, unknown>;
      return createRecord(db, need(req, "db"), values);
    }),
  },
  {
    method: "GET",
    path: "/api/record",
    summary: "Get one record. Query: ?id=<id>",
    response: RecordSchema,
    handler: handle((req, { db }) => {
      const id = need(req, "id");
      const rec = getRecord(db, id);
      if (!rec) throw new MhError("not_found", `no such record: ${id}`);
      return rec;
    }),
  },
  {
    method: "PATCH",
    path: "/api/record",
    summary:
      "Update record fields. Query: ?id=<id>; body is a {field: value} map. Optional $unset:[fields] removes keys.",
    request: RecordValuesReq,
    response: RecordSchema,
    handler: handle(async (req, { db }) => {
      const body = (await req.json()) as Record<string, unknown>;
      const id = need(req, "id");
      const unsetRaw = body.$unset;
      delete body.$unset;
      let clear: string[] = [];
      if (unsetRaw !== undefined) {
        if (!Array.isArray(unsetRaw) || unsetRaw.some((x) => typeof x !== "string"))
          throw new MhError("invalid_input", "$unset must be an array of field names");
        clear = unsetRaw as string[];
      }
      if (!Object.keys(body).length && !clear.length)
        throw new MhError("invalid_input", "need fields to update and/or $unset");
      // Apply values first, then unset so an overlapping field ends up cleared.
      if (Object.keys(body).length) updateRecord(db, id, body);
      if (clear.length) return unsetRecordFields(db, id, clear);
      return getRecord(db, id)!;
    }),
  },
  {
    method: "PATCH",
    path: "/api/record/order",
    summary: "Move a record before or after another record. Query: ?id=<id>",
    request: MoveRecordReq,
    response: RecordSchema,
    handler: handle(async (req, { db }) => {
      const body = (await req.json()) as { target: string; where: "before" | "after" };
      return moveRecord(db, need(req, "id"), body.target, body.where);
    }),
  },
  {
    method: "GET",
    path: "/api/record/history",
    summary: "List a record's revisions, newest first. Query: ?id=<id>",
    response: z.array(RecordRevisionSchema),
    handler: handle((req, { db }) => listRecordRevisions(db, need(req, "id"))),
  },
  {
    method: "GET",
    path: "/api/record/at",
    summary: "A record's cells as of a past version. Query: ?id=<id>&version=<token>",
    response: RecordVersionStateSchema,
    handler: handle((req, { db }) => recordAtVersion(db, need(req, "id"), need(req, "version"))),
  },
  {
    method: "GET",
    path: "/api/record/field-history",
    summary: "The write trail of one record cell, newest first. Query: ?id=<id>&prop=<propertyId>",
    response: z.array(FieldHistoryEntrySchema),
    handler: handle((req, { db }) => recordFieldHistory(db, need(req, "id"), need(req, "prop"))),
  },
  {
    method: "POST",
    path: "/api/record/revert",
    summary:
      "Restore a record's cells to a past version, recorded as a new revision. Query: ?id=<id>",
    request: RevertRecordReq,
    response: RevertRecordResultSchema,
    handler: handle(async (req, { db }) => {
      const body = (await req.json()) as { to: string };
      return revertRecord(db, need(req, "id"), body.to);
    }),
  },
  {
    method: "DELETE",
    path: "/api/record",
    summary: "Delete a record. Query: ?id=<id>",
    response: ReceiptSchema,
    handler: handle((req, { db }) => deleteItem(db, "record", need(req, "id"))),
  },
  {
    method: "GET",
    path: "/api/documents",
    summary: "List documents. Optional query: ?db=<id> or ?parent=<id>",
    response: z.array(DocumentSummarySchema),
    handler: handle((req, { db }) =>
      listDocuments(db, { database_id: opt(req, "db"), parent_id: opt(req, "parent") }),
    ),
  },
  {
    method: "POST",
    path: "/api/documents",
    summary: "Create a document",
    request: CreateDocumentReq,
    response: DocumentSchema,
    handler: handle(async (req, { db }) => {
      const body = (await req.json()) as {
        title: string;
        body?: string;
        database_id?: string;
        parent_id?: string;
      };
      return createDocument(db, body);
    }),
  },
  {
    method: "GET",
    path: "/api/document",
    summary: "Get one document with full body. Query: ?id=<id>",
    response: DocumentSchema,
    handler: handle((req, { db }) => {
      const id = need(req, "id");
      const doc = getDocument(db, id);
      if (!doc) throw new MhError("not_found", `no such document: ${id}`);
      return { ...doc, version: documentVersion(db, doc.id) };
    }),
  },
  {
    method: "PATCH",
    path: "/api/document",
    summary: "Update a document's title/body/parent_id (null = top level). Query: ?id=<id>",
    request: UpdateDocumentReq,
    response: DocumentSchema,
    handler: handle(async (req, { db }) => {
      const body = (await req.json()) as {
        title?: string;
        body?: string;
        parent_id?: string | null;
        if_match?: string;
      };
      const { if_match, ...fields } = body;
      const doc = updateDocument(db, need(req, "id"), fields, { ifMatch: if_match });
      return { ...doc, version: documentVersion(db, doc.id) };
    }),
  },
  {
    method: "POST",
    path: "/api/document/duplicate",
    summary: "Copy a document — title and every block — next to the source. Query: ?id=<id>",
    request: DuplicateDocumentReq,
    response: DocumentSchema,
    handler: handle(async (req, { db }) => {
      const body = (await req.json().catch(() => ({}))) as {
        title?: string;
        parent_id?: string | null;
      };
      const doc = duplicateDocument(db, need(req, "id"), {
        title: body.title,
        parentId: body.parent_id,
      });
      return { ...doc, version: documentVersion(db, doc.id) };
    }),
  },
  {
    method: "PATCH",
    path: "/api/document/move",
    summary: "Move a document before/after another, or into it as a child. Query: ?id=<id>",
    request: MoveDocumentReq,
    response: DocumentSchema,
    handler: handle(async (req, { db }) => {
      const body = (await req.json()) as { target: string; where: "before" | "after" | "into" };
      return moveDocument(db, need(req, "id"), body.target, body.where);
    }),
  },
  {
    method: "GET",
    path: "/api/document/history",
    summary: "List a document's revisions, newest first. Query: ?id=<id>",
    response: z.array(DocRevisionSchema),
    handler: handle(async (req, { db }) => {
      const id = need(req, "id");
      await hydrateLocalHistory(db, id);
      return listDocumentRevisions(db, id);
    }),
  },
  {
    method: "GET",
    path: "/api/document/at",
    summary: "A document's title/body as of a past version. Query: ?id=<id>&version=<token>",
    response: DocumentVersionStateSchema,
    handler: handle(async (req, { db }) => {
      const id = need(req, "id");
      await hydrateLocalHistory(db, id);
      return documentAtVersion(db, id, need(req, "version"));
    }),
  },
  {
    method: "POST",
    path: "/api/document/revert",
    summary:
      "Restore a document's title/body to a past version, recorded as a new revision. Query: ?id=<id>",
    request: RevertDocumentReq,
    response: RevertDocResultSchema,
    handler: handle(async (req, { db }) => {
      const body = (await req.json()) as { to: string; if_match?: string };
      const id = need(req, "id");
      await hydrateLocalHistory(db, id);
      return revertDocument(db, id, body.to, { ifMatch: body.if_match });
    }),
  },
  {
    method: "DELETE",
    path: "/api/document",
    summary: "Delete a document. Query: ?id=<id>",
    response: ReceiptSchema,
    handler: handle((req, { db }) => deleteItem(db, "document", need(req, "id"))),
  },
  {
    method: "GET",
    path: "/api/nodes",
    summary: "Known nodes for display: this device plus paired peers with their labels",
    response: z.array(NodeInfoSchema),
    handler: handle((_req, { db }) => displayNodes(db)),
  },
  {
    method: "PATCH",
    path: "/api/node",
    summary: "Rename a device (default: this one). Writes the synced roster; empty/null clears",
    request: z.object({
      label: z.string().nullable().optional(),
      node_id: z.string().optional().describe("Target node; omitted = this device"),
    }),
    response: NodeInfoSchema,
    handler: handle(async (req, { db }) => {
      const body = (await req.json()) as { label?: string | null; node_id?: string };
      const id = body.node_id ?? getNodeId(db);
      setNodeLabel(db, body.label ?? null, id);
      return displayNodes(db).find((n) => n.node_id === id)!;
    }),
  },
  {
    method: "GET",
    path: "/api/search",
    summary: "Full-text search across documents and records. Query: ?q=<text>&limit=<n>",
    response: z.array(SearchHitSchema),
    handler: handle((req, { db }) => {
      const limit = opt(req, "limit");
      return search(db, need(req, "q"), { limit: limit ? Number(limit) : undefined });
    }),
  },
  {
    method: "GET",
    path: "/api/resolve",
    summary:
      "Navigable entities (db/doc/rec) matching a full id, id prefix, bare slug or name — the `mh get <ref>` rule. Query: ?ref=<text>&limit=<n>",
    response: z.array(LookupHitSchema),
    handler: handle((req, { db }) => {
      const limit = opt(req, "limit");
      return lookupCandidates(db, need(req, "ref"), { limit: limit ? Number(limit) : undefined });
    }),
  },
  {
    method: "GET",
    path: "/api/blob-cache",
    summary:
      "Local blob cache stats + clear policy + device/bucket roster (Settings storage panel). " +
      "A blob is clearable only once a presence verify confirmed a designated anchor holds it.",
    response: BlobCacheSchema,
    handler: handle((_req, { db }) => blobCacheInfo(db)),
  },
  {
    method: "POST",
    path: "/api/blob-cache/verify",
    summary:
      "Verify NOW which cached blobs the designated anchors durably hold (bucket LIST / " +
      "device /api/blobs/has), recording the per-blob `anchored` flag that gates clearing. " +
      "Returns the refreshed cache info incl. any unreachable anchors. Run on panel open / refresh.",
    response: BlobCacheSchema,
    handler: handle(async (_req, { db }) => {
      const r = await verifyAnchorPresence(db);
      return blobCacheInfo(db, r.unreachable);
    }),
  },
  {
    method: "POST",
    path: "/api/blob-cache/clear",
    summary:
      "Drop locally-cached blob bytes a full blob device durably holds (the reference stays; bytes re-download on demand). Returns bytes freed.",
    response: ClearResultSchema,
    handler: handle((_req, { db }) => clearCache(db)),
  },
  {
    method: "POST",
    path: "/api/repair/clock",
    summary:
      "Restamp oplog rows dated more than 5 min in the future with this clock and reset the logical clock (fixes clock_skew; local-only).",
    response: z.object({ restamped: z.number(), byNode: z.record(z.string(), z.number()) }),
    handler: handle(async (_req, { db }) => repairClock(db)),
  },
  {
    method: "POST",
    path: "/api/blob-cache/pin",
    summary:
      "Pin/unpin a cached blob by hash (node-local; never synced). Pinned blobs are kept by both manual clear and automatic quota eviction.",
    request: PinReq,
    response: PinResSchema,
    handler: handle(async (req, { db }) => {
      const body = (await req.json()) as { hash: string; pinned: boolean };
      reconcileCache(db);
      if (!setPinned(db, body.hash, body.pinned))
        throw new MhError("not_found", `blob not in cache: ${body.hash}`);
      return { hash: body.hash, pinned: body.pinned };
    }),
  },
  {
    method: "GET",
    path: "/api/blobs",
    summary:
      "Per-blob detail for the Settings blob manager: size, content type, last access, " +
      "and the pinned/pending/clearable/referenced flags the popup sorts, filters and acts on.",
    response: BlobListSchema,
    handler: handle((_req, { db }) => blobList(db)),
  },
  {
    method: "POST",
    path: "/api/blobs/clear",
    summary:
      "Drop bytes for a chosen subset of clearable blobs (the reference stays; bytes re-download on demand). " +
      "Pinned / non-clearable hashes are skipped. Returns bytes freed and skipped count.",
    request: HashListReq,
    response: ClearResultSchema,
    handler: handle(async (req, { db }) => {
      const body = (await req.json()) as { hashes: string[] };
      return clearBlobs(db, body.hashes ?? []);
    }),
  },
  {
    method: "POST",
    path: "/api/blobs/delete",
    summary:
      "Permanently delete a chosen subset of ORPHAN blobs (not referenced by any live document/site). " +
      "Still-referenced hashes are refused (skipped) so an in-use file is never removed. Returns bytes freed.",
    request: HashListReq,
    response: GcResultSchema,
    handler: handle(async (req, { db }) => {
      const body = (await req.json()) as { hashes: string[] };
      return deleteOrphanBlobs(db, body.hashes ?? []);
    }),
  },
  {
    method: "POST",
    path: "/api/blob-policy",
    summary:
      "Set the full blob device(s) and/or redundancy (all|any). Anchor designation only — clearing is decided locally per device.",
    request: SetBlobPolicyReq,
    response: SetBlobPolicyResSchema,
    handler: handle(async (req, { db }) => {
      const body = (await req.json()) as { full_nodes?: string[]; redundancy?: "all" | "any" };
      if (body.full_nodes) setFullNodes(db, body.full_nodes);
      if (body.redundancy) setRedundancy(db, body.redundancy);
      return { policy: readPolicy(db) };
    }),
  },
  ...shareRoutes,
  ...siteHostingRoutes,
  ...edgeRoutes,
  ...changesRoutes,
];

let remoteSharesWired = false;
export function webuiOnStart(db: DbDriver): void {
  if (!remoteSharesWired) {
    remoteSharesWired = true;
    onRemoteSharesChanged((d) => broadcast(d, ["shares"]));
  }
  void refreshRemoteShares(db);
}
