/** @jsxImportSource preact */
import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import { siteIconPaths } from "../shared/site-icons.ts";
import type { Site } from "./api.ts";

export function SiteFavicon({ site, fallback }: { site: Site; fallback: ComponentChildren }) {
  const versions = site.favicon_versions;
  const urls = site.file_count ? siteIconPaths.flatMap(path => {
    if (versions && !Object.hasOwn(versions, path)) return [];
    const url = `/sites/${encodeURIComponent(site.name)}/${path}`;
    return versions ? url + "?v=" + encodeURIComponent(versions[path]!) : url;
  }) : [];
  return <FaviconImage key={urls.join("|")} urls={urls} fallback={fallback} />;
}

function FaviconImage({ urls, fallback }: { urls: string[]; fallback: ComponentChildren }) {
  const [index, setIndex] = useState(0);
  const src = urls[index];
  if (!src) return <>{fallback}</>;
  return <img key={src} class="site-favicon" src={src} alt="" draggable={false}
    onError={() => setIndex(index + 1)} />;
}
