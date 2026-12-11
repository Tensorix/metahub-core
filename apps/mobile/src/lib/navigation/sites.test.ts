import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { initSchema } from "../../../../../src/core/schema-init.ts";
import { createSite, deleteSite, putFileInline, writeFileRow } from "../../../../../src/core/sites-core.ts";
import {
  putSiteChannel,
  setSiteChannelDesiredState,
} from "../../../../../src/core/site-channel-store.ts";
import { mobileSites, safeSiteUrl, siteIconUris } from "./sites";

test("site icons resolve in priority order as local files become available", () => {
  const db = new Database(":memory:");
  try {
    initSchema(db);
    const { id } = createSite(db, { name: "icons" });
    const pngHash = "a".repeat(32);
    const icoHash = "b".repeat(32);
    writeFileRow(db, id, "favicon.png", "image/png", "blob", pngHash);
    writeFileRow(db, id, "favicon.ico", "image/vnd.microsoft.icon", "blob", icoHash);
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><title>站点</title></svg>';
    putFileInline(db, id, "favicon.svg", { data: svg });
    putFileInline(db, id, "favicon.jpeg", { data: Uint8Array.of(2) });
    putFileInline(db, id, "favicon.jpg", { data: Uint8Array.of(1) });
    const icons = mobileSites(db)[0]!.icons;
    const cached = new Map<string, string>();
    const resolve = () => siteIconUris(icons, (hash) => cached.get(hash) ?? null);
    const svgUri = "data:image/svg+xml;base64," + Buffer.from(svg).toString("base64");
    expect(resolve()).toEqual([svgUri, "data:image/jpeg;base64,AQ==", "data:image/jpeg;base64,Ag=="]);
    cached.set(icoHash, "file:///cache/ico");
    cached.set(pngHash, "file:///cache/png");
    expect(resolve()).toEqual(["file:///cache/png", svgUri, "file:///cache/ico", "data:image/jpeg;base64,AQ==", "data:image/jpeg;base64,Ag=="]);
  } finally {
    db.close();
  }
});

test("inline icons keep MIME and size checks and support legacy base64 files", () => {
  const db = new Database(":memory:");
  try {
    initSchema(db);
    const { id } = createSite(db, { name: "inline" });
    const uris = () => siteIconUris(mobileSites(db)[0]!.icons, () => null);
    writeFileRow(db, id, "favicon.png", "image/png", "base64", "AQ==");
    writeFileRow(db, id, "favicon.svg", "image/svg+xml; charset=utf-8", "base64", "Ag==");
    writeFileRow(db, id, "favicon.ico", "image/x-icon", "base64", "Aw==");
    expect(uris()).toEqual(["data:image/png;base64,AQ==", "data:image/svg+xml;base64,Ag==", "data:image/x-icon;base64,Aw=="]);
    writeFileRow(db, id, "favicon.png", "text/html", "utf8", "<html/>");
    writeFileRow(db, id, "favicon.svg", "image/svg+xml", "utf8", "图".repeat(50000));
    writeFileRow(db, id, "favicon.ico", "image/x-icon", "base64", "A".repeat(200000));
    expect(uris()).toEqual([]);
  } finally {
    db.close();
  }
});

test("Site opening never turns private replicas or unsafe channels into public links", () => {
  const db = new Database(":memory:");
  try {
    initSchema(db);
    const privateSite = createSite(db, { name: "private" });
    const publicSite = createSite(db, { name: "public", visibility: "public" });
    expect(mobileSites(db).map(site => site.id)).toEqual([publicSite.id, privateSite.id]);
    expect(
      mobileSites(db, "https://workspace.example").find(
        (s) => s.id === privateSite.id,
      )?.url,
    ).toBeNull();
    expect(
      mobileSites(db, "https://workspace.example").find(
        (s) => s.id === publicSite.id,
      )?.url,
    ).toBe("https://workspace.example/sites/public/");
    expect(mobileSites(db).every((s) => !s.url)).toBe(true);
    const channel = putSiteChannel(db, {
      siteId: publicSite.id,
      audience: "public",
      hosting: "edge",
      controllerNodeId: "test",
      targetRef: "test",
      canonicalUrl: "https://published.example/sites/public/",
    });
    expect(mobileSites(db).find((s) => s.id === publicSite.id)?.url).toBe(
      "https://published.example/sites/public/",
    );
    setSiteChannelDesiredState(db, channel.id, "revoked");
    expect(mobileSites(db).find((s) => s.id === publicSite.id)?.url).toBeNull();
    deleteSite(db, publicSite.id);
    expect(mobileSites(db).map((s) => s.id)).toEqual([privateSite.id]);
  } finally {
    db.close();
  }
});

test("Site navigation rejects executable schemes and URL credentials", () => {
  for (const url of [
    "javascript:alert(1)",
    "file:///private/data",
    "https://secret:token@example.com",
    "data:text/html,test",
    "invalid",
  ])
    expect(safeSiteUrl(url)).toBeNull();
  expect(safeSiteUrl("https://example.com/app/")).toBe(
    "https://example.com/app/",
  );
});
