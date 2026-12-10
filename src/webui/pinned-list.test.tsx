/** @jsxImportSource preact */
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, expect, test } from "bun:test";
import { render } from "preact";
import { act } from "preact/test-utils";
import { api, type Site } from "./api.ts";
import { PinnedSite } from "./pinned-list.tsx";

GlobalRegistrator.register({ url: "https://workspace.example/" });
afterAll(() => GlobalRegistrator.unregister());

test("pinned shortcuts try available root icons in order and fall back to the initial", async () => {
  const host = document.createElement("div");
  const site: Site = { id: "id", name: "demo", title: "图册", file_count: 5, created_hlc: "",
    visibility: "private", spa: 0, public_grants: null };
  site.favicon_versions = Object.fromEntries(["jpeg", "ico", "png", "jpg", "svg"].map(ext => [`favicon.${ext}`, "1"]));
  async function show() {
    await act(async () => { render(<PinnedSite site={{ ...site }} onOpen={() => {}} onMenu={() => {}} />, host); });
    await act(async () => { await Promise.resolve(); });
  }
  try {
    await show();
    for (const ext of ["png", "svg", "ico", "jpg", "jpeg"]) {
      const image = host.querySelector("img")!;
      expect(new URL(image.src).pathname).toBe(`/sites/demo/favicon.${ext}`);
      act(() => { image.dispatchEvent(new Event("error")); });
    }
    expect(host.querySelector(".sb-site-circle")?.textContent).toBe("图");
    site.favicon_versions = { "favicon.jpg": "2" };
    await show();
    expect(new URL(host.querySelector("img")!.src).pathname).toBe("/sites/demo/favicon.jpg");
  } finally {
    render(null, host);
  }
});

test("the sidebar and management cards show the same favicon and recover to a globe", async () => {
  const { Sidebar } = await import("./sidebar.tsx");
  const { SitesView } = await import("./sites.tsx");
  const host = document.createElement("div");
  const noop = () => {};
  const site: Site = { id: "id", name: "demo", title: "Demo", file_count: 2, created_hlc: "",
    visibility: "private", spa: 0, public_grants: null, favicon_versions: { "favicon.ico": "1" } };
  const original = { listSites: api.listSites, listShares: api.listShares,
    getSiteHosting: api.getSiteHosting, version: api.version };
  api.listSites = async () => [site];
  api.listShares = async () => [];
  api.getSiteHosting = async () => { throw new Error("offline"); };
  api.version = async () => ({ version: "test" });
  try {
    await act(async () => { render(<>
      <Sidebar databases={[]} docs={[]} view={{ kind: "sites" }} navigate={noop}
        width={240} collapsed={false} onResize={noop} onExpand={noop} onCollapse={noop}
        onError={noop} onOpenPalette={noop} />
      <SitesView navigate={noop} />
    </>, host); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    for (const selector of [".navitem .emoji", ".site-card-head .si"]) {
      const holder = host.querySelector(selector);
      if (!holder) throw new Error(`Missing ${selector} in ${host.textContent}`);
      const image = holder.querySelector("img")!;
      expect(image.getAttribute("src")).toBe("/sites/demo/favicon.ico?v=1");
      act(() => { image.dispatchEvent(new Event("error")); });
      expect(holder.querySelector("img")).toBeNull();
      expect(holder.querySelector("svg")).not.toBeNull();
    }
  } finally {
    render(null, host);
    Object.assign(api, original);
  }
});
