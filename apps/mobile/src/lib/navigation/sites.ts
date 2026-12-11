import type { DbDriver } from "../../../../../src/core/driver.ts";
import {
  listSites,
  isSitePublic,
  bytesToBase64,
  inferContentType,
  toBytes,
  type SiteFileRow,
} from "../../../../../src/core/sites-core.ts";
import { listSiteChannelRows } from "../../../../../src/core/site-channel-store.ts";
import { siteIconPaths } from "../../../../../src/shared/site-icons.ts";
import { newestFirst } from "../../../../../src/shared/library-order.ts";

const inlineIconLimit = 200_000;
const iconQuery = `SELECT path, content_type, encoding, content FROM site_files
  WHERE site_id = ? AND path IN (${siteIconPaths.map(() => "?").join(",")})
  AND __deleted = 0 AND length(content) < ? ORDER BY created_hlc`;
type IconSource = { uri: string } | { hash: string };
type IconRow = Pick<SiteFileRow, "path" | "content_type" | "encoding" | "content">;

function siteIcons(db: DbDriver, siteId: string): IconSource[] {
  const rows = db.query(iconQuery).all(siteId, ...siteIconPaths, inlineIconLimit) as IconRow[];
  const icons: IconSource[] = [];
  for (const path of siteIconPaths) {
    const row = rows.find((file) => file.path === path);
    if (!row?.content) continue;
    const mime = row.content_type?.split(";")[0]?.trim().toLowerCase();
    const expected = inferContentType(path);
    const icoAlias = path === "favicon.ico" && mime === "image/vnd.microsoft.icon";
    if (mime !== expected && !icoAlias) continue;
    if (row.encoding === "blob") {
      icons.push({ hash: row.content });
    } else if (row.encoding === "base64") {
      icons.push({ uri: `data:${expected};base64,${row.content}` });
    } else if (row.encoding === "utf8" && expected === "image/svg+xml") {
      const bytes = toBytes(row.content);
      if (4 * Math.ceil(bytes.length / 3) < inlineIconLimit) {
        icons.push({ uri: `data:image/svg+xml;base64,${bytesToBase64(bytes)}` });
      }
    }
  }
  return icons;
}

export function siteIconUris(icons: IconSource[], cached: (hash: string) => string | null) {
  const uris: string[] = [];
  for (const icon of icons) {
    const uri = "uri" in icon ? icon.uri : cached(icon.hash);
    if (uri) uris.push(uri);
  }
  return uris;
}

export function safeSiteUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) &&
      !url.username &&
      !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}
/** Use explicitly published public channels only; never forward workspace credentials. */
export function mobileSites(db: DbDriver, serverUrl?: string) {
  const channels = listSiteChannelRows(db);
  return newestFirst(listSites(db)).map((site) => {
    const channel = channels.find(
      (c) =>
        c.site_id === site.id &&
        c.audience === "public" &&
        c.desired_state === "active" &&
        safeSiteUrl(c.canonical_url),
    );
    const origin = serverUrl && safeSiteUrl(serverUrl);
    const url = channel
      ? safeSiteUrl(channel.canonical_url)
      : origin && isSitePublic(site)
        ? new URL(`/sites/${encodeURIComponent(site.name)}/`, origin).href
        : null;
    return {
      hasEntry: !!db
        .query(
          "SELECT 1 FROM site_files WHERE site_id=? AND path='index.html' AND __deleted=0 AND content IS NOT NULL AND content_type IS NOT NULL AND encoding IN ('utf8','base64','blob') LIMIT 1",
        )
        .get(site.id),
      icons: siteIcons(db, site.id),
      id: site.id,
      title: site.title || site.name,
      name: site.name,
      url,
    };
  });
}
export type MobileSite = ReturnType<typeof mobileSites>[number];
