import { writeTx } from "../driver.ts";
import { markAuditBaseline } from "../audit-coverage.ts";
import { finishVersionCheck, requireSupportedVersion, localDataVersion, knownDataVersion } from "./data-version.ts";
import { decodeUtf8 } from "./portable-json.ts";
import { syncWithStorageV2 } from "./storage-v2.ts";
import { readReplicaGeneration } from "./retention-protocol.ts";
// Storage-sync: use an S3-compatible bucket as dumb store-and-forward, so two
// devices sync without either running a publicly reachable server and without
// being online at the same time. The bucket only needs list/get/put/del — no
// metahub code runs there. This is a second transport behind the same peer
// model and the same CRDT primitives; core replication is unchanged.
//
// Each node publishes ONLY its own ops (crdt.ts changesAfterSeq onlyNode) under
// its own bucket prefix, as append-only segments. Pulling = list every other
// node's prefix, download new segments, ingest() them — order-independent and
// idempotent, so segments arriving out of order or twice converge regardless.
//
// Bucket layout (prefix = user-configured path within the bucket):
//   <prefix>/spaces/default/keys/main.json          E2EE: master key wrapped by passphrase
//   <prefix>/spaces/default/snapshot/<hlc>~<hash>.snap  winners-only baseline (any node publishes)
//   <prefix>/spaces/default/oplog/<node>/HEAD        latest segment key (cheap "anything new?" poll)
//   <prefix>/spaces/default/oplog/<node>/<seq>.seg   that node's ops, JSONL→gzip→AES-GCM
// The spaces/default/ level is reserved now so future per-space sharing needs
// no storage migration.

import type { DbDriver } from "../driver.ts";
import { withSyncBudget } from "./transport.ts";
import { getNodeId } from "../node.ts";
import { changesAfterSeq, ingestDetailed, CHANGE_SELECT, type Change } from "../crdt.ts";
import { isElectedPublisher } from "./publisher-lease.ts";
import { MhError, errorCode } from "../errors.ts";
import { skewWarnings, type SyncResult } from "./client.ts";
import {
  encryptBytes,
  decryptBytes,
  generateMasterKey,
  wrapMasterKey,
  unwrapMasterKey,
  toB64,
  fromB64,
  type KeyEnvelope,
} from "./e2ee.ts";
import {
  filterExpiredIntentReceipts,
  pruneExpiredIntentReceipts,
} from "../intent-retention.ts";

// ---- config + client surface ---------------------------------------------------

/** An 's3' peer's bucket settings, stored as JSON in peers.config (local-only). */
export interface S3Config {
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** When false (`--no-encrypt`) segments are gzip-only plaintext. */
  encrypt: boolean;
  /** base64 raw 32-byte master key; present iff encrypt. Resolved at peer-add. */
  masterKey?: string;
  /**
   * Address objects as `<bucket>.<host>/<key>` (virtual-hosted) instead of
   * `<host>/<bucket>/<key>` (path-style). Some providers (Tencent COS) reject
   * path-style outright. When undefined, the clients auto-detect: virtual-hosted
   * iff the endpoint host already starts with `<bucket>.` (see
   * isVirtualHostedStyle). R2/MinIO keep using path-style.
   */
  virtualHostedStyle?: boolean;
  /** Provider preset chosen when the bucket was connected (r2 / s3 / cos /
   *  minio / …). Display-only: the settings page names the vendor from it and
   *  falls back to host-suffix detection, then to the bare host. */
  provider?: string;
  /**
   * Node-role hints for this bucket (not bucket settings — safe to omit from
   * shared enroll links). `publish` marks this node as the bucket's publisher
   * (writes whole-hub snapshots; see StorageSyncOpts.publish): true for the data
   * home (a server, or a no-origin PWA which IS the home), false for a replica
   * that only attaches the bucket for its own away-sync. `priority` ranks
   * publisher candidates when several are eligible (higher wins; see
   * publisher-lease.ts) — server > desktop > laptop > phone.
   */
  publish?: boolean;
  priority?: number;
}

/** Whether to use virtual-hosted addressing for this bucket: the explicit flag,
 *  or — when unset — auto-detected from an endpoint whose host already carries
 *  the bucket (e.g. COS's `<bucket>.cos.<region>.myqcloud.com`). */
export function isVirtualHostedStyle(config: S3Config): boolean {
  if (config.virtualHostedStyle != null) return config.virtualHostedStyle;
  try {
    return new URL(config.endpoint).hostname.startsWith(`${config.bucket}.`);
  } catch {
    return false;
  }
}

export interface StorageObject {
  key: string;
  etag?: string;
}

/** Options for a conditional/typed put. */
export interface StoragePutOpts {
  contentType?: string;
  /** Conditional create (S3 `If-None-Match: *`): fail with an MhError("conflict")
   *  if the object already exists. Used to make first-time key provisioning a
   *  compare-and-set so two devices initializing the same empty bucket can't
   *  clobber each other's master key. */
  ifNoneMatch?: boolean;
  /** Conditional overwrite (S3 `If-Match: <etag>`): fail with MhError("conflict")
   *  if the object's current ETag differs from this one — a compare-and-set for
   *  read-modify-write updates (drop-key rotation) so a concurrent writer can't
   *  silently clobber the loser's freshly-appended key. Both real clients honor
   *  it; a mock that ignores it simply performs an unconditional put. */
  ifMatch?: string;
}

/** The minimal object-store surface storage-sync needs. Implemented per runtime:
 *  Bun.S3Client on the CLI/desktop (storage-s3-bun.ts), aws4fetch SigV4 + fetch
 *  in the browser worker (webui/data/storage-s3-browser.ts). */
export interface StorageReadResult {
  bytes: Uint8Array;
  serverDate: number | null;
  lastModified: number | null;
  etag: string | null;
}

export interface StorageClient {
  /** Verified provider preconditions; absence means destructive GC unsupported. */
  conditionalCreateCapability?(): Promise<boolean>;
  /** Metadata is from the same response as bytes, never a separate HEAD. */
  getWithMetadata?(key: string, options: { maxBytes: number }): Promise<StorageReadResult | null>;
  /** Keys under `prefix`, ascending, optionally only those strictly after
   *  `startAfter`. With `delimiter` ("/"), collapse one level into common
   *  prefixes (their keys end in the delimiter) to discover child "folders"
   *  cheaply — callers must tolerate a backend that ignores it and returns full
   *  keys instead. */
  list(prefix: string, startAfter?: string, delimiter?: string): Promise<StorageObject[]>;
  get(key: string, options?: { maxBytes?: number }): Promise<Uint8Array | null>;
  put(key: string, body: Uint8Array, opts?: StoragePutOpts): Promise<void>;
  del(key: string): Promise<void>;
}

export interface StorageClientOptions { signal?: AbortSignal }
type StorageClientFactory = (config: S3Config, options?: StorageClientOptions) => StorageClient;
let factory: StorageClientFactory | null = null;

/** Register this runtime's S3 client builder (see the per-runtime impls). */
export function setStorageClientFactory(f: StorageClientFactory): void {
  factory = f;
}

export function storageClientFor(config: S3Config, options?: StorageClientOptions): StorageClient {
  if (!factory)
    throw new MhError("network", "no S3 storage client is registered for this runtime");
  return factory(config, options);
}

/** Open a bucket's CORS for browser origins (PutBucketCors). Same runtime-adapter
 *  shape as the client factory, but unlike list/get/put/del this one has NO
 *  browser implementation and never will: PutBucketCors needs a Content-MD5 that
 *  WebCrypto can't produce, and the call would itself be a cross-origin request
 *  the bucket hasn't whitelisted yet. So a device holding the credentials opens
 *  CORS on the browser's behalf (see storage-s3-bun.ts). */
export type BucketCorsAdmin = (
  config: S3Config,
  origins: string[],
  opts?: { merge?: boolean },
) => Promise<void>;
let corsAdmin: BucketCorsAdmin | null = null;

export function setBucketCorsAdmin(f: BucketCorsAdmin): void {
  corsAdmin = f;
}

/** null on runtimes that structurally can't do this (the browser replica) —
 *  callers report that honestly instead of pretending CORS was opened. */
export function bucketCorsAdmin(): BucketCorsAdmin | null {
  return corsAdmin;
}

// ---- bucket key layout ----------------------------------------------------------

/** Reserved cursor key for "which snapshots have we already ingested". Real node
 *  ids are 8-char random suffixes, so this sentinel can't collide with one. */
const SNAPSHOT_CURSOR = "__snapshot__";
const SEG_PAD = 16;
/** Separator between the snapshot's max-HLC and its content hash in the object
 *  key. Must not appear in an HLC (which is digits + '-'); '~' sorts above every
 *  HLC char so keys still order by max-HLC then hash. */
const SNAP_SEP = "~";

// ---- snapshot/truncation policy defaults (log-structured; see ⑤) ----------------
/** Keep this many of our most recent own segments alive past a snapshot so a
 *  consumer behind by < a window catches up incrementally instead of re-pulling
 *  the whole-hub snapshot. Older segments are truncated → bucket stays bounded. */
const DEFAULT_RETAIN_SEGMENTS = 40;
/** Publish a new snapshot once the whole-hub delta since the newest snapshot
 *  reaches max(MIN_DELTA ops, hub_size × DELTA_RATIO) — a checkpoint that "pays
 *  for itself", instead of a short wall-clock timer that re-checkpoints every 60s
 *  and strands consumers on full downloads. */
const DEFAULT_SNAPSHOT_MIN_DELTA = 200;
const DEFAULT_SNAPSHOT_DELTA_RATIO = 0.5;
/** Safety cap: publish anyway if the hub advanced and this long passed since the
 *  newest snapshot, so a slow trickle of edits still gets a fresh baseline. */
const DEFAULT_SNAPSHOT_MAX_INTERVAL_MS = 30 * 60_000;

function basePrefix(prefix: string): string {
  const p = (prefix || "").replace(/^\/+|\/+$/g, "");
  return p ? `${p}/spaces/default` : "spaces/default";
}
const oplogRoot = (base: string) => `${base}/oplog/`;
const nodePrefix = (base: string, node: string) => `${base}/oplog/${node}/`;
const headKey = (base: string, node: string) => `${base}/oplog/${node}/HEAD`;
const segKey = (base: string, node: string, seq: number) =>
  `${base}/oplog/${node}/${String(seq).padStart(SEG_PAD, "0")}.seg`;
const snapshotRoot = (base: string) => `${base}/snapshot/`;
const mainKeyPath = (base: string) => `${base}/keys/main.json`;

/** The bucket's normalized namespace root for a configured prefix — exported so
 *  sibling namespaces (drop keys, publisher lease) key off the same layout. */
export function storageBasePrefix(prefix: string): string {
  return basePrefix(prefix);
}

/** Object key of the write-inbox recipient keyring (drop-keys.ts): the wrapped
 *  P-256 private keys live next to keys/main.json, bucket-authoritative so any
 *  elected device can decrypt inbox envelopes. */
export function dropKeysObjectKey(prefix: string): string {
  return `${basePrefix(prefix)}/keys/drop.json`;
}

// ---- segment codec (Change[] ⇄ bytes) -------------------------------------------

function ab(u: Uint8Array): ArrayBuffer {
  const out = new Uint8Array(u.byteLength);
  out.set(u);
  return out.buffer;
}

/** Runtime adapter for gzip; the wire format stays JSONL → gzip → AES-GCM. */
export interface StorageCompressionCodec {
  gzip(bytes: Uint8Array): Promise<Uint8Array>;
  gunzip(bytes: Uint8Array, maxBytes?: number): Promise<Uint8Array>;
}

let compressionCodec: StorageCompressionCodec | null = null;

/** Native runtimes install a codec before syncing; null restores web streams. */
export function setStorageCompressionCodec(codec: StorageCompressionCodec | null): void {
  compressionCodec = codec;
}

async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  if (compressionCodec) return compressionCodec.gzip(bytes);
  const stream = new Response(ab(bytes)).body!.pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
async function gunzip(bytes: Uint8Array, maxBytes = Infinity): Promise<Uint8Array> {
  if (compressionCodec) return compressionCodec.gunzip(bytes, maxBytes);
  const reader = new Response(ab(bytes)).body!.pipeThrough(new DecompressionStream("gzip")).getReader();
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read(); if (chunk.done) break;
      size += chunk.value.length;
      if (size > maxBytes) { await reader.cancel(); throw new MhError("invalid_input", "decompressed object exceeds limit"); }
      chunks.push(chunk.value);
    }
  } finally { reader.releaseLock(); }
  const output = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.length; }
  return output;
}
export { gzip as gzipStorageBytes, gunzip as gunzipStorageBytes };

/** Serialize changes to the canonical JSONL the segment/snapshot codec stores. */
function toJsonl(changes: Change[]): string {
  return changes.map((c) => JSON.stringify(c)).join("\n");
}

async function encodeSegment(changes: Change[], key: Uint8Array | null): Promise<Uint8Array> {
  const gz = await gzip(new TextEncoder().encode(toJsonl(changes)));
  return key ? encryptBytes(key, gz) : gz;
}

async function decodeSegment(bytes: Uint8Array, key: Uint8Array | null, opts: { batchSize?: number; signal?: AbortSignal } = {}): Promise<Change[]> {
  const checkActive = () => { if (opts.signal?.aborted) throw opts.signal.reason ?? new Error("sync request aborted"); };
  checkActive();
  const gz = key ? await withSyncBudget(() => decryptBytes(key, bytes), undefined, opts.signal) : bytes;
  checkActive();
  const jsonl = decodeUtf8(await withSyncBudget(() => gunzip(gz), undefined, opts.signal));
  checkActive();
  if (!jsonl) return [];
  const changes: Change[] = [];
  let start = 0;
  let lines = 0;
  let sliceStarted = performance.now();
  // Avoid split/map over a whole-hub snapshot on Hermes. Parsing and ingestion
  // each yield in bounded batches; no command transaction spans an await.
  while (start < jsonl.length) {
    const end = jsonl.indexOf("\n", start);
    const line = jsonl.slice(start, end < 0 ? jsonl.length : end);
    if (line) changes.push(JSON.parse(line) as Change);
    start = end < 0 ? jsonl.length : end + 1;
    if (opts.batchSize && ++lines % opts.batchSize === 0 && start < jsonl.length) {
      checkActive();
      // Native timers can wait for a frame. Yield by elapsed work, not every
      // tiny batch, or a large snapshot spends seconds waiting rather than parsing.
      if (performance.now() - sliceStarted >= 8) {
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        checkActive();
        sliceStarted = performance.now();
      }
    }
  }
  return changes;
}

function masterKeyOf(config: S3Config): Uint8Array | null {
  if (!config.encrypt) return null;
  // encrypt is on but the key is absent: provisioning partially failed or a
  // config migration dropped masterKey. Refuse loudly — silently returning null
  // here would let encodeSegment/decodeSegment write/read *plaintext* segments
  // to an "encrypted" bucket.
  if (!config.masterKey)
    throw new MhError(
      "invalid_input",
      "encrypted bucket but master key missing — refusing to read/write plaintext",
    );
  return fromB64(config.masterKey);
}

// ---- blob byte transport (content-addressed objects in the same bucket) --------
// Doc images / large files never enter the oplog (only their hash does). A node
// may publish a blob's bytes at <base>/blobs/<hash> (encrypted with the same
// master key) so other nodes pull them on demand. A separate namespace from
// oplog/snapshot — never listed during a sync round.

const blobsKey = (base: string, hash: string) => `${base}/blobs/${hash}`;

/** Upload a blob's bytes to the bucket (idempotent via If-None-Match). Returns
 *  true when actually written, false when the object already existed. */
export interface BucketBlobOptions {
  db?: DbDriver;
  signal?: AbortSignal;
  /** Limit plaintext attachment size; encryption overhead is accounted separately. */
  maxBytes?: number;
}
function blobLimit(options: BucketBlobOptions): number | undefined {
  if (options.maxBytes != null && (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 0 || options.maxBytes > Number.MAX_SAFE_INTEGER - 28))
    throw new RangeError("blob maxBytes must be a nonnegative safe integer");
  return options.maxBytes;
}
function checkBlobActive(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason ?? new Error("blob transfer aborted");
}
function checkBlobSize(bytes: Uint8Array, maxBytes?: number): void {
  if (maxBytes != null && bytes.byteLength > maxBytes) throw new MhError("invalid_input", "Attachment exceeds the size limit");
}
export async function putBucketBlob(
  config: S3Config,
  hash: string,
  bytes: Uint8Array,
  options: BucketBlobOptions = {},
): Promise<boolean> {
  const maxBytes = blobLimit(options);
  checkBlobSize(bytes, maxBytes);
  return withSyncBudget(async (signal) => {
    const client = storageClientFor(config, { signal });
    if (options.db) {
      const { createV2Bucket } = await import("./bucket-v2.ts");
      const bucket = createV2Bucket(client, config, options.db);
      const root = await bucket.root();
      if (root) await bucket.log(root).read();
    }
    const key = blobsKey(basePrefix(config.prefix), hash);
    const mk = masterKeyOf(config);
    const body = mk ? await encryptBytes(mk, bytes) : bytes;
    checkBlobActive(signal);
    try {
      await client.put(key, body, { ifNoneMatch: true, contentType: "application/octet-stream" });
      checkBlobActive(signal);
      return true;
    } catch (e) {
      checkBlobActive(signal);
      if (errorCode(e) === "conflict") return false; // already present
      throw e;
    }
  }, undefined, options.signal);
}

/** Every blob hash the bucket durably holds — one paginated LIST of the `blobs/`
 *  namespace (the client loops continuation tokens internally). Used by the
 *  on-demand clear-presence verify; keeps the `<base>/blobs/<hash>` key layout
 *  encapsulated here. Throws if the bucket is unreachable (caller treats the
 *  anchor as unverified). */
export async function listBucketBlobHashes(config: S3Config): Promise<Set<string>> {
  const client = storageClientFor(config);
  const prefix = blobsKey(basePrefix(config.prefix), "");
  const objs = await client.list(prefix);
  const out = new Set<string>();
  for (const o of objs) {
    const tail = o.key.slice(prefix.length);
    if (tail) out.add(tail); // key tail after `blobs/` is the hash
  }
  return out;
}

/** Fetch a blob's bytes from the bucket, or null if absent. */
export async function getBucketBlob(config: S3Config, hash: string, options: BucketBlobOptions = {}): Promise<Uint8Array | null> {
  const maxBytes = blobLimit(options);
  return withSyncBudget(async (signal) => {
    const client = storageClientFor(config, { signal });
    const mk = masterKeyOf(config);
    // AES-GCM adds a 12-byte IV and 16-byte authentication tag to the wire body.
    const wireLimit = maxBytes == null ? undefined : maxBytes + (mk ? 28 : 0);
    const obj = await client.get(blobsKey(basePrefix(config.prefix), hash), { maxBytes: wireLimit });
    checkBlobActive(signal);
    if (!obj) return null;
    checkBlobSize(obj, wireLimit); // Guard custom clients that do not honor the limit.
    const bytes = mk ? await decryptBytes(mk, obj) : obj;
    checkBlobActive(signal);
    checkBlobSize(bytes, maxBytes);
    return bytes;
  }, undefined, options.signal);
}

/** Short content hash (hex) for snapshot keying — runtime-agnostic (WebCrypto). */
async function contentHash(s: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    ab(new TextEncoder().encode(s)),
  );
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
}

// ---- cursors --------------------------------------------------------------------

function getPushCursor(db: DbDriver, url: string): number {
  const r = db.query("SELECT push_cursor FROM peers WHERE url = ?").get(url) as
    | { push_cursor: number }
    | null;
  return r?.push_cursor ?? 0;
}
function setPushCursor(db: DbDriver, url: string, c: number): void {
  db.query("UPDATE peers SET push_cursor = ? WHERE url = ?").run(c, url);
}
function getStorageCursor(db: DbDriver, url: string, node: string): string | null {
  const r = db
    .query("SELECT last_key FROM storage_cursors WHERE peer_url = ? AND node_id = ?")
    .get(url, node) as { last_key: string | null } | null;
  return r?.last_key ?? null;
}
function setStorageCursor(db: DbDriver, url: string, node: string, key: string): void {
  db.query(
    "INSERT INTO storage_cursors (peer_url, node_id, last_key) VALUES (?, ?, ?) " +
      "ON CONFLICT(peer_url, node_id) DO UPDATE SET last_key = excluded.last_key",
  ).run(url, node, key);
}

/** Snapshot keys we've already ingested for this peer (newline-joined set in the
 *  SNAPSHOT_CURSOR sentinel row). A set, not a single "latest" key: two nodes
 *  can publish different-content snapshots at the same max-HLC, and a single
 *  lexicographic cursor would skip one of them. */
function getSnapshotConsumed(db: DbDriver, url: string): Set<string> {
  const raw = getStorageCursor(db, url, SNAPSHOT_CURSOR);
  return new Set(raw ? raw.split("\n").filter(Boolean) : []);
}
function setSnapshotConsumed(db: DbDriver, url: string, keys: Iterable<string>): void {
  setStorageCursor(db, url, SNAPSHOT_CURSOR, [...keys].join("\n"));
}

// ---- winners snapshot -----------------------------------------------------------

/** The current winner (max-HLC row) of every register — the head state as oplog
 *  rows. Mirrors compact.ts's "collapse to as-of-cutoff winner": a consumer that
 *  ingests this reaches the same materialized state. Tombstone winners included. */
function winnersSnapshot(db: DbDriver, now = Date.now()): Change[] {
  const rows = db
    .query(
      `SELECT ${CHANGE_SELECT} FROM crdt_changes c
       WHERE NOT EXISTS (
         SELECT 1 FROM crdt_changes k
         WHERE k.dataset = c.dataset AND k.row_id = c.row_id AND k.col = c.col AND k.hlc > c.hlc
       )`,
    )
    .all() as Change[];
  return filterExpiredIntentReceipts(rows, now);
}

// ---- snapshot frontier (vector clock) for incremental skip -----------------------

/** Per-node HLC frontier: node_id → max HLC reflected for that node. A consumer
 *  whose own frontier dominates a snapshot's already holds every winner in it. */
type Frontier = Record<string, string>;

/** Frontier of a winner set: per author node, the max winner HLC. */
function frontierOfWinners(winners: Change[]): Frontier {
  const f: Frontier = {};
  for (const c of winners) if (!f[c.node_id] || c.hlc > f[c.node_id]!) f[c.node_id] = c.hlc;
  return f;
}

/** This node's local frontier from its oplog (per node, max ingested HLC). Cheap
 *  GROUP BY; segments are pulled gap-free per node so this is a true prefix. */
function localFrontier(db: DbDriver): Frontier {
  const rows = db
    .query("SELECT node_id, MAX(hlc) AS h FROM crdt_changes GROUP BY node_id")
    .all() as { node_id: string; h: string }[];
  const f: Frontier = {};
  for (const r of rows) f[r.node_id] = r.h;
  return f;
}

/** True when `local` already covers every node frontier in `snap` (∀ node n:
 *  local[n] ≥ snap[n]). Then ingesting the snapshot would add nothing → skip it. */
function dominates(local: Frontier, snap: Frontier): boolean {
  for (const n in snap) if (!local[n] || local[n]! < snap[n]!) return false;
  return true;
}

/** Sidecar object carrying a snapshot's frontier so a caught-up consumer can skip
 *  the (whole-hub) body GET, plus the publisher's own latest seg key at snapshot
 *  time so a consumer that DID ingest the snapshot can advance its cursor past the
 *  publisher's retained segments (⑤c) instead of re-pulling them. */
interface SnapMeta {
  frontier: Frontier;
  ownNode: string;
  ownSegHigh: string | null;
}
const vcKey = (snapKey: string) => `${snapKey}.vc`;

async function encodeVc(meta: SnapMeta, key: Uint8Array | null): Promise<Uint8Array> {
  const gz = await gzip(new TextEncoder().encode(JSON.stringify(meta)));
  return key ? encryptBytes(key, gz) : gz;
}
async function decodeVc(bytes: Uint8Array, key: Uint8Array | null): Promise<SnapMeta | null> {
  try {
    const gz = key ? await decryptBytes(key, bytes) : bytes;
    return JSON.parse(decodeUtf8(await gunzip(gz))) as SnapMeta;
  } catch {
    return null; // unreadable/legacy snapshot with no .vc → caller falls back to GET
  }
}

// ---- node-prefix discovery ------------------------------------------------------

function nodesFromKeys(objs: StorageObject[], root: string): string[] {
  const nodes = new Set<string>();
  for (const o of objs) {
    const rest = o.key.slice(root.length); // "<node>/" (delimiter) or "<node>/<file>"
    const slash = rest.indexOf("/");
    if (slash > 0) nodes.add(rest.slice(0, slash));
  }
  return [...nodes];
}

/** Discover the node prefixes under oplog/. Asks for a delimited (one-level)
 *  listing so a backend that honors it returns just the "<node>/" folders
 *  instead of every segment; nodesFromKeys derives the same node set whether the
 *  backend collapsed them or returned full keys. Exported for the device roster
 *  (sync/devices.ts refreshBucketPresence). */
export async function listRemoteNodes(client: StorageClient, base: string): Promise<string[]> {
  const root = oplogRoot(base);
  return nodesFromKeys(await client.list(root, undefined, "/"), root);
}

// ---- master-key provisioning (peer-add time) ------------------------------------

/**
 * Resolve the master key for a bucket at setup: read keys/main.json and unwrap
 * with the passphrase, or — when absent — generate a key, wrap it, and upload
 * it with `If-None-Match` so a concurrent first-time init can't clobber it.
 * Returns base64(K) to store in peers.config, or null when encryption is off.
 * Wrong passphrase throws `auth` (from unwrapMasterKey).
 */
export async function provisionMasterKey(
  client: StorageClient,
  config: S3Config,
  passphrase: string,
): Promise<string | null> {
  if (!config.encrypt) return null;
  const base = basePrefix(config.prefix);
  const path = mainKeyPath(base);
  const unwrap = async (bytes: Uint8Array) =>
    toB64(await unwrapMasterKey(JSON.parse(decodeUtf8(bytes)) as KeyEnvelope, passphrase));

  const existing = await client.get(path);
  if (existing) return unwrap(existing);

  const K = generateMasterKey();
  const env = await wrapMasterKey(K, passphrase);
  try {
    await client.put(path, new TextEncoder().encode(JSON.stringify(env)), {
      contentType: "application/json",
      ifNoneMatch: true,
    });
    return toB64(K);
  } catch (e) {
    // Lost a first-init race: another device created the key between our GET and
    // PUT. Adopt theirs (unwraps with the same passphrase, or fails `auth`).
    if (errorCode(e) === "conflict") {
      const winner = await client.get(path);
      if (winner) return unwrap(winner);
    }
    throw e;
  }
}

/** Current ETag of one object via a targeted list, or null when absent / the
 *  client doesn't surface etags (callers then forgo CAS). */
export async function objectEtag(client: StorageClient, key: string): Promise<string | null> {
  const objs = await client.list(key);
  return objs.find((o) => o.key === key)?.etag ?? null;
}

/** The bucket's wrapped-master-key envelope, or null when absent. Read-only —
 *  unlike provisionMasterKey this never creates one (rotate flows must not
 *  mint a fresh K that mismatches existing ciphertext). */
export async function readMasterKeyEnvelope(
  client: StorageClient,
  config: S3Config,
): Promise<KeyEnvelope | null> {
  const bytes = await client.get(mainKeyPath(basePrefix(config.prefix)));
  if (!bytes) return null;
  try {
    return JSON.parse(decodeUtf8(bytes)) as KeyEnvelope;
  } catch {
    throw new MhError("invalid_input", "bucket keys/main.json is malformed");
  }
}

/**
 * Prove `rawKey` is THIS bucket's master key by decrypting a small existing
 * ciphertext object (a snapshot's .vc sidecar, else any segment, else a
 * snapshot body) — the GCM tag makes success a cryptographic verdict. Returns
 * "no_ciphertext" for a bucket holding no encrypted objects yet (fresh/empty);
 * callers proceed with a warning. Throws MhError("auth") on a mismatch — the
 * guard that keeps a *valid key for the wrong bucket* (recovery-code mixups)
 * from rewrapping this bucket's envelope and bricking future joins.
 */
export async function verifyMasterKey(
  client: StorageClient,
  config: S3Config,
  rawKey: Uint8Array,
): Promise<"verified" | "no_ciphertext"> {
  if (!config.encrypt) return "no_ciphertext";
  const base = basePrefix(config.prefix);
  const attempt = async (key: string): Promise<boolean> => {
    const bytes = await client.get(key);
    if (!bytes) return false;
    try {
      await decryptBytes(rawKey, bytes);
      return true;
    } catch {
      throw new MhError("auth", "master key does not match this bucket's data");
    }
  };
  const snaps = await client.list(snapshotRoot(base));
  const vc = snaps.find((o) => o.key.endsWith(".vc"));
  if (vc && (await attempt(vc.key))) return "verified";
  for (const node of await listRemoteNodes(client, base)) {
    const seg = (await client.list(nodePrefix(base, node))).find((o) => o.key.endsWith(".seg"));
    if (seg && (await attempt(seg.key))) return "verified";
  }
  const snap = snaps.find((o) => o.key.endsWith(".snap"));
  if (snap && (await attempt(snap.key))) return "verified";
  return "no_ciphertext";
}

/**
 * Rewrap keys/main.json under a NEW passphrase, keeping K unchanged — all
 * ciphertext and every device's cached K stay valid; only devices joining
 * later need the new passphrase. Compare-and-set: If-Match on the current
 * envelope's ETag (If-None-Match create when absent — which also restores a
 * deleted envelope). Throws "conflict" when a concurrent rewrap won; callers
 * retry against the winner (idempotent — same K).
 */
export async function rewrapMasterKey(
  client: StorageClient,
  config: S3Config,
  rawKey: Uint8Array,
  newPassphrase: string,
): Promise<void> {
  if (!config.encrypt)
    throw new MhError("invalid_input", "bucket is not encrypted — no passphrase to change");
  const base = basePrefix(config.prefix);
  const path = mainKeyPath(base);
  const env = await wrapMasterKey(rawKey, newPassphrase);
  const etag = await objectEtag(client, path);
  await client.put(path, new TextEncoder().encode(JSON.stringify(env)), {
    contentType: "application/json",
    ...(etag ? { ifMatch: etag } : { ifNoneMatch: true }),
  });
}

// ---- snapshot publish + truncation ----------------------------------------------

/**
 * Publish a winners-only snapshot and truncate this node's own segments. Every
 * op we've uploaded so far is in the local oplog now, so the snapshot (winners
 * as-of the current max HLC) supersedes all of them — they're safe to delete
 * (compact.ts invariant #1). Ops produced afterwards go into fresh, higher-keyed
 * segments; consumers reach our pre-snapshot state via the snapshot itself.
 *
 * The key is `<maxHlc>~<hash>.snap`: the hash (over the canonical winner set)
 * makes converged nodes collide on one key (deduped) while two nodes that are
 * NOT converged — same max HLC but different extra winners — get distinct keys,
 * so neither overwrites the other. Then old snapshots (strictly lower max-HLC)
 * are GC'd so the bucket stays bounded.
 *
 * Returns the snapshot key + change count, or null when the oplog is empty.
 */
export async function publishSnapshot(
  db: DbDriver,
  client: StorageClient,
  config: S3Config,
  retainSegments: number = DEFAULT_RETAIN_SEGMENTS,
): Promise<{ key: string; changes: number } | null> {
  const now = Date.now();
  pruneExpiredIntentReceipts(db, now);
  const key = masterKeyOf(config);
  const base = basePrefix(config.prefix);
  const node = getNodeId(db);

  // Cut the segment frontier BEFORE reading winners. If another local sync uploads
  // a segment while we are publishing, it either lands before this list and is in
  // the snapshot, or after it and remains below the consumer's cursor.
  const ownSegs = (await client.list(nodePrefix(base, node)))
    .map((o) => o.key)
    .filter((k) => k.endsWith(".seg"))
    .sort();
  const ownSegHigh = ownSegs.length ? ownSegs[ownSegs.length - 1]! : null;

  const winners = winnersSnapshot(db, now);
  if (winners.length === 0) return null;
  const maxHlc = winners.reduce((m, c) => (c.hlc > m ? c.hlc : m), "");
  // Hash a deterministic (sorted) view so row order can't change the key.
  const hash = await contentHash(winners.map((c) => JSON.stringify(c)).sort().join("\n"));
  const snapKey = `${snapshotRoot(base)}${maxHlc}${SNAP_SEP}${hash}.snap`;

  await client.put(snapKey, await encodeSegment(winners, key), {
    contentType: "application/octet-stream",
  });
  // Frontier sidecar (⑤b): pullSnapshots reads it to skip the whole-hub body GET
  // when already caught up, and to advance its cursor past our retained segments.
  await client.put(
    vcKey(snapKey),
    await encodeVc({ frontier: frontierOfWinners(winners), ownNode: node, ownSegHigh }, key),
    { contentType: "application/octet-stream" },
  );

  // GC: drop snapshots (and their .vc) from a strictly older frontier (keep this
  // max-HLC and any concurrent sibling/newer one). maxHlc is fixed width, so a
  // basename compare before SNAP_SEP is the max-HLC compare.
  for (const o of await client.list(snapshotRoot(base))) {
    if (!o.key.endsWith(".snap")) continue;
    const mh = o.key.slice(snapshotRoot(base).length).split(SNAP_SEP)[0]!;
    if (mh < maxHlc) {
      await client.del(o.key);
      await client.del(vcKey(o.key));
    }
  }

  // Truncate our own superseded segments but RETAIN the most recent
  // `retainSegments` (⑤c): a consumer behind by < a window catches up via segments
  // (incremental) instead of re-downloading the whole-hub snapshot.
  const toDelete = ownSegs.slice(0, Math.max(0, ownSegs.length - retainSegments));
  for (const k of toDelete) await client.del(k);
  return { key: snapKey, changes: winners.length };
}

// ---- one sync round -------------------------------------------------------------

export interface StorageSyncOpts {
  signal?: AbortSignal;
  /** Limit own ops uploaded per round. Desktop callers retain the full-push default. */
  pushLimit?: number;
  /** Yield between these bounded synchronous ingest transactions. */
  ingestBatchSize?: number;
  /** Bound snapshot/segment downloads per round; omitted keeps desktop full pulls. */
  pullObjectLimit?: number;
  /** Notify a local owner after each committed ingestion chunk. */
  onIngest?: () => void;
  /** Publisher-only: publish a snapshot + truncate once this node's own segment
   *  count reaches this. Default 200 — high enough that typical use rarely hits
   *  it, low enough to keep the bucket bounded under heavy publisher use. */
  snapshotEverySegments?: number;
  /** Push-batching: defer uploading our pending own ops until there are at least
   *  this many (default 1 → push every round). Coalesces a burst of edits into
   *  one segment instead of many tiny ones (each is a billed request + a GET for
   *  every puller). */
  minPushChanges?: number;
  /** …or until the oldest pending op is at least this old (ms; default 0 → no
   *  age bound). Bounds how long a small trailing edit waits. */
  maxPushAgeMs?: number;
  /** Push regardless of the batching thresholds — use on explicit "sync now" and
   *  when the app is backgrounding, so edits are never stranded unsynced. */
  forcePush?: boolean;
  /**
   * This node is the bucket's *publisher*: keep the bucket a complete, fresh
   * whole-hub mirror by writing a winners-only snapshot (publishSnapshot) when
   * the bucket has none yet, or when the hub has advanced past the newest
   * snapshot. The snapshot spans the WHOLE db, so it captures data authored by
   * nodes that never push to this bucket themselves (e.g. a server holding the
   * canonical hub while browsers only window onto it) — fixing the "attached a
   * bucket but it stays empty" footgun. Any node holding the full hub can be the
   * publisher; who is one is decided above storage.ts (server by default, else a
   * lease — see publisher-lease.ts). Correctness never depends on a single
   * publisher: concurrent snapshots are content-addressed and idempotent. */
  publish?: boolean;
  /** ⑤d snapshot trigger: publish once the whole-hub delta since the newest
   *  snapshot reaches max(`snapshotMinDelta` ops, hub_size × `snapshotDeltaRatio`),
   *  or `snapshotMaxIntervalMs` elapsed (safety). Replaces the old 60s timer that
   *  re-checkpointed constantly and forced full re-downloads. Defaults:
   *  DEFAULT_SNAPSHOT_MIN_DELTA / _DELTA_RATIO / _MAX_INTERVAL_MS. */
  snapshotMinDelta?: number;
  snapshotDeltaRatio?: number;
  snapshotMaxIntervalMs?: number;
  /** ⑤c: keep this many of our most recent own segments alive past a snapshot so
   *  slightly-behind consumers catch up incrementally (default DEFAULT_RETAIN_SEGMENTS). */
  snapshotRetainSegments?: number;
  /** This node's publisher priority when contending for the lease (higher wins;
   *  see publisher-lease.ts). Only consulted when `publish` is set. */
  priority?: number;
  /**
   * Run the PULL half of the round (snapshots + other nodes' segments). Default
   * true. Set false for *push-only* rounds: an origin-backed replica gets a
   * superset of bucket contents from its origin (HTTP), so it never needs to PULL
   * the bucket — it only PUSHes its own segments here for independent durability
   * (Path B). Skipping PULL drops the two unconditional LISTs (snapshot/, oplog/)
   * that dominate idle bucket cost. A *publisher* must always PULL (it needs the
   * snapshot list to decide what to publish), so callers never combine
   * `publish:true` with `pull:false`.
   */
  pull?: boolean;
}

/** Epoch millis encoded in an HLC's first 15 chars (hlc.ts formatHlc). */
function hlcMs(hlc: string): number {
  return parseInt(hlc.slice(0, 15), 10);
}

/** Wall-clock age (ms) of a change from its HLC. */
function changeAgeMs(c: Change): number {
  return Date.now() - hlcMs(c.hlc);
}

/** The max-HLC of the newest snapshot present in the bucket, or null when none.
 *  Parsed from the `<maxHlc>~<hash>.snap` key, so it needs no GET. */
function newestSnapshotHlc(snapKeys: string[], base: string): string | null {
  const root = snapshotRoot(base);
  let max: string | null = null;
  for (const k of snapKeys) {
    const mh = k.slice(root.length).split(SNAP_SEP)[0]!;
    if (max === null || mh > max) max = mh;
  }
  return max;
}

/**
 * One push/pull round against a storage peer. Push uploads this node's pending
 * own ops as a new segment (subject to batching); pull hydrates from snapshots
 * (any not yet ingested) then drains each other node's new segments. Returns
 * { pushed, pulled } like syncWithPeer so peers.ts status writeback is shared.
 */
export async function syncWithStorage(
  db: DbDriver,
  peerUrl: string,
  client: StorageClient,
  config: S3Config,
  opts: StorageSyncOpts = {},
): Promise<SyncResult> {
  requireSupportedVersion(localDataVersion(db));
  if (!client.getWithMetadata && knownDataVersion(db)) throw new MhError("busy", "Cannot verify known workspace version");
  if (db.query("SELECT 1 FROM meta WHERE key='sync_v2_baseline_http'").get())
    throw new MhError("rebootstrap_required", "请先安装存储桶检查点，HTTP 接收进度不能作为存储桶覆盖证明");
  if (readReplicaGeneration(db)) {
    const key = `sync_v2_rebuild_required:${peerUrl}`;
    try {
      const result = await syncWithStorageV2(db, client, config, opts);
      finishVersionCheck(db, peerUrl);
      if (!opts.signal?.aborted) db.query("DELETE FROM meta WHERE key=?").run(key);
      return result;
    } catch (error) {
      if (!opts.signal?.aborted && errorCode(error) === "rebootstrap_required") {
        db.query("INSERT OR REPLACE INTO meta(key,value) VALUES(?, '1')").run(key);
        const { setWorkspaceAccess } = await import("./workspace-access.ts");
        setWorkspaceAccess(db, { url: peerUrl, kind: "rebuild", dataVersion: localDataVersion(db) });
      }
      throw error;
    }
  }
  if (client.getWithMetadata) {
    const { inspectBucketAccess } = await import("./workspace-bucket.ts");
    const access = await inspectBucketAccess(db, peerUrl, client, config);
    if (access.kind === "client-update") requireSupportedVersion(access.dataVersion ?? 2);
    if (access.kind === "error") throw new MhError("busy", access.reason ?? "工作区连接尚未确认");
    if (access.kind === "initializing") throw new MhError("busy", "正在初始化工作区，请稍候");
    if (access.kind === "migration" && access.reason !== "legacy-layout")
      throw new MhError("upgrade_required", "此副本需要保全编辑并更新本地同步格式");
  }
  const checkActive = () => { if (opts.signal?.aborted) throw opts.signal.reason ?? new Error("sync request aborted"); };
  checkActive();
  for (const value of [opts.pushLimit, opts.ingestBatchSize, opts.pullObjectLimit])
    if (value != null && (!Number.isSafeInteger(value) || value <= 0)) throw new RangeError("storage batch sizes must be positive integers");
  // Guard after every transport completion, even when a custom client ignores
  // cancellation. No late completion can write to a disposed replica.
  const transport = client;
  client = {
    list: async (...args) => { checkActive(); const result = await withSyncBudget(() => transport.list(...args), undefined, opts.signal); checkActive(); return result; },
    get: async (...args) => { checkActive(); const result = await withSyncBudget(() => transport.get(...args), undefined, opts.signal); checkActive(); return result; },
    put: async (...args) => { checkActive(); await withSyncBudget(() => transport.put(...args), undefined, opts.signal); checkActive(); },
    del: async (...args) => { checkActive(); await withSyncBudget(() => transport.del(...args), undefined, opts.signal); checkActive(); },
  };
  // Parsing is finite cooperative CPU work, not a stalled network operation.
  // Bound decrypt/decompress individually; an overall deadline would restart
  // healthy large snapshots after time spent yielding to the native UI.
  const decode = (bytes: Uint8Array) => decodeSegment(bytes, masterKeyOf(config), { batchSize: opts.ingestBatchSize, signal: opts.signal });
  const ingest = async (changes: Change[], baseline = false) => {
    let received = 0;
    const size = opts.ingestBatchSize ?? Math.max(1, changes.length);
    for (let offset = 0; offset < changes.length; offset += size) {
      checkActive();
      const part = changes.slice(offset, offset + size);
      const result = baseline ? writeTx(db, () => {
        const start = db.query("SELECT COALESCE(MAX(seq),0) AS seq FROM crdt_changes").get() as {seq:number};
        const applied = ingestDetailed(db,part);
        const row = db.query("SELECT MAX(hlc) AS hlc FROM crdt_changes WHERE seq>?").get(start.seq) as {hlc:string|null};
        if (row.hlc) markAuditBaseline(db,row.hlc);
        return applied;
      }) : ingestDetailed(db,part);
      received += collectSkew(skewed,result);
      opts.onIngest?.();
      if (offset + size < changes.length) await new Promise<void>(resolve => setTimeout(resolve, 0));
    }
    checkActive();
    return received;
  };
  pruneExpiredIntentReceipts(db);
  const node = getNodeId(db);
  const key = masterKeyOf(config);
  const base = basePrefix(config.prefix);

  // PUSH: our own un-uploaded ops → one new segment + HEAD pointer.
  const pushCursor = getPushCursor(db, peerUrl);
  const batch = changesAfterSeq(db, pushCursor, { onlyNode: node, limit: opts.pushLimit });
  let pushed = 0;
  let pendingPush = false;
  if (batch.changes.length === 0) {
    // No own ops pending: still advance past any ingested foreign rows so they
    // aren't rescanned every round (changesAfterSeq's high-water on exhaustion).
    setPushCursor(db, peerUrl, batch.cursor);
  } else {
    const minChanges = opts.minPushChanges ?? 1;
    const maxAge = opts.maxPushAgeMs ?? 0;
    const ready =
      opts.forcePush || batch.changes.length >= minChanges || changeAgeMs(batch.changes[0]!) >= maxAge;
    if (ready) {
      // Write HEAD *before* the segment: a crash between the two then leaves HEAD
      // pointing at a not-yet-present key, which only makes a puller LIST once
      // more (safe) — the reverse order could leave HEAD behind a written
      // segment and make the cheap-skip below silently miss it.
      const k = segKey(base, node, batch.cursor);
      await client.put(headKey(base, node), new TextEncoder().encode(k), {
        contentType: "text/plain",
      });
      await client.put(k, await encodeSegment(batch.changes, key), {
        contentType: "application/octet-stream",
      });
      setPushCursor(db, peerUrl, batch.cursor);
      pushed = batch.changes.length;
      pendingPush = changesAfterSeq(db, batch.cursor, { onlyNode: node, limit: 1 }).changes.length > 0;
    } else {
      pendingPush = true;
    }
    // Pending but below threshold → leave the cursor, retry next round.
  }

  // PULL: snapshots first (every one we haven't ingested)…then each other node's
  // new segments. Skipped entirely in push-only mode (opts.pull === false) — see
  // StorageSyncOpts.pull. `snapKeys` stays [] then; the PUBLISHER block below only
  // runs when opts.publish, and a publisher always pulls, so it never sees [].
  let snapKeys: string[] = [];
  let pulled = 0;
  const pullBudget = { remaining: opts.pullObjectLimit ?? Infinity, pending: false };
  const skewed: Record<string, number> = {};
  if (opts.pull ?? true) {
    snapKeys = (await client.list(snapshotRoot(base)))
      .map((o) => o.key)
      .filter((k) => k.endsWith(".snap"));
    pulled += await pullSnapshots(db, peerUrl, snapKeys, client, key, changes => ingest(changes,true), decode, pullBudget);

    // …then each other node's new segments.
    for (const remote of await listRemoteNodes(client, base)) {
      if (remote === node) continue; // never pull our own prefix back in
      const cursor = getStorageCursor(db, peerUrl, remote);
      // Cheap skip: HEAD names the latest segment key; if we're already at/after
      // it there's nothing new. HEAD is written before its segment, so it's never
      // behind the real latest — this can't skip a present-but-newer segment.
      const head = await client.get(headKey(base, remote));
      if (head) {
        const latest = decodeUtf8(head);
        if (cursor && latest <= cursor) continue;
      }
      const segs = (await client.list(nodePrefix(base, remote), cursor ?? undefined)).filter(
        (o) => o.key.endsWith(".seg"),
      );
      for (const seg of segs) {
        if (pullBudget.remaining <= 0) { pullBudget.pending = true; break; }
        pullBudget.remaining--;
        const bytes = await client.get(seg.key);
        // A disappearing object can be concurrent GC. Retry from this cursor
        // so a newer snapshot is read before later segments are acknowledged.
        if (!bytes) throw new MhError("network", "Storage segment disappeared during synchronization");
        const changes = await decode(bytes);
        // Count only changes NEW to our oplog (ingest's return), not the segment's
        // raw size — a re-read of already-known data is not sync progress and must
        // not keep the auto-sync backoff (server.ts) flagged "busy".
        pulled += await ingest(changes);
        setStorageCursor(db, peerUrl, remote, seg.key);
      }
    }
  }

  // PUBLISHER: keep the bucket a complete, fresh whole-hub mirror. The snapshot
  // spans the whole db, so it carries data authored by nodes that never push
  // here — and an empty bucket gets its first snapshot immediately (the
  // "attached but empty" fix). Rate-limited so a steady edit stream doesn't
  // snapshot every round; `snapKeys` was already listed above, so no extra LIST.
  let didSnapshot = false;
  if (opts.publish) {
    const hubSize = (db.query("SELECT COUNT(*) AS n FROM crdt_changes").get() as { n: number }).n;
    if (hubSize > 0) {
      const newest = newestSnapshotHlc(snapKeys, base);
      // ⑤d: checkpoint when the whole-hub delta since the newest snapshot is worth
      // a fresh baseline — max(min ops, hub_size × ratio) — or a safety time cap.
      // Local-only queries; no extra bucket calls. (⑤a: forcePush no longer forces
      // a snapshot — it only forces the PUSH above — so a steady "sync now" / user
      // refresh can't trigger whole-hub re-publishes.)
      const minDelta = opts.snapshotMinDelta ?? DEFAULT_SNAPSHOT_MIN_DELTA;
      const ratio = opts.snapshotDeltaRatio ?? DEFAULT_SNAPSHOT_DELTA_RATIO;
      const maxInterval = opts.snapshotMaxIntervalMs ?? DEFAULT_SNAPSHOT_MAX_INTERVAL_MS;
      const delta =
        newest === null
          ? hubSize
          : (db.query("SELECT COUNT(*) AS n FROM crdt_changes WHERE hlc > ?").get(newest) as {
              n: number;
            }).n;
      const due =
        newest === null || // empty bucket → first snapshot now
        delta >= Math.max(minDelta, hubSize * ratio) ||
        (delta > 0 && Date.now() - hlcMs(newest) >= maxInterval); // trickle → safety cap
      // Only publish when we're the elected publisher among live candidates, so
      // multiple publishers don't all upload the same snapshot. Election is
      // best-effort (idempotent snapshots make a double-elect harmless).
      if (due && (await isElectedPublisher(client, base, node, opts.priority ?? 0))) {
        await publishSnapshot(db, client, config, opts.snapshotRetainSegments);
        didSnapshot = true;
      }
    }
  }

  // Publisher-only bucket bounding: snapshot + truncate once our own prefix grows
  // large. Non-publishers may push their own segments, but `publish:false` is a
  // hard promise that this node never writes a whole-hub snapshot.
  if (opts.publish && !didSnapshot && pushed > 0) {
    const threshold = opts.snapshotEverySegments ?? 200;
    const ownCount = (await client.list(nodePrefix(base, node))).filter((o) =>
      o.key.endsWith(".seg"),
    ).length;
    if (ownCount >= threshold) await publishSnapshot(db, client, config, opts.snapshotRetainSegments);
  }

  finishVersionCheck(db, peerUrl);
  const warnings = skewWarnings(peerUrl, skewed);
  return { pushed, pulled, pendingPush, pendingPull: pullBudget.pending, ...(warnings.length ? { warnings } : {}) };
}

/** Ingest only the snapshots we don't already cover, then prune the consumed set
 *  to keys still present so it stays bounded as old snapshots GC. ⑤b: a small
 *  frontier sidecar (.vc) lets a caught-up consumer skip the whole-hub body GET;
 *  newest-first so ingesting the latest dominates (and thus skips) older ones. */
function collectSkew(into: Record<string, number>, r: { received: number; skewed: Record<string, number> }): number {
  for (const [n, k] of Object.entries(r.skewed)) into[n] = (into[n] ?? 0) + k;
  return r.received;
}

async function pullSnapshots(
  db: DbDriver,
  peerUrl: string,
  present: string[],
  client: StorageClient,
  key: Uint8Array | null,
  ingest: (changes: Change[]) => Promise<number>,
  decode?: (bytes: Uint8Array) => Promise<Change[]>,
  budget = { remaining: Infinity, pending: false },
): Promise<number> {
  if (present.length === 0) return 0;
  const consumed = getSnapshotConsumed(db, peerUrl);
  const local = localFrontier(db);
  let pulled = 0;
  for (const k of [...present].sort().reverse()) {
    if (consumed.has(k)) continue;
    if (budget.remaining <= 0) { budget.pending = true; break; }
    budget.remaining--;
    // Read the small frontier sidecar. If our local frontier already dominates
    // this snapshot we hold every winner in it → skip the whole-hub body GET.
    const metaBytes = await client.get(vcKey(k));
    const meta = metaBytes ? await decodeVc(metaBytes, key) : null;
    if (meta && dominates(local, meta.frontier)) {
      consumed.add(k);
      continue;
    }
    const bytes = await client.get(k);
    if (!bytes) throw new MhError("network", "Storage snapshot disappeared during synchronization");
    const changes = decode ? await decode(bytes) : await decodeSegment(bytes, key);
    // A whole-hub snapshot mostly carries data we already hold; count only the
    // rows new to our oplog (ingest's return), not the snapshot's full size, so a
    // puller that's barely behind doesn't report a huge false "pulled" that pins
    // the auto-sync backoff at full cadence. The frontier advance below still
    // walks all changes (idempotent max).
    pulled += await ingest(changes);
    consumed.add(k);
    for (const c of changes)
      if (!local[c.node_id] || c.hlc > local[c.node_id]!) local[c.node_id] = c.hlc;
    // ⑤c: the snapshot already covers the publisher's retained segments up to
    // ownSegHigh — advance our cursor past them so the segment loop won't re-pull.
    if (meta?.ownSegHigh) {
      const cur = getStorageCursor(db, peerUrl, meta.ownNode);
      if (!cur || cur < meta.ownSegHigh)
        setStorageCursor(db, peerUrl, meta.ownNode, meta.ownSegHigh);
    }
  }
  // Forget keys no longer in the bucket (GC'd) so the set can't grow unbounded.
  const presentSet = new Set(present);
  setSnapshotConsumed(db, peerUrl, [...consumed].filter((k) => presentSet.has(k)));
  return pulled;
}
