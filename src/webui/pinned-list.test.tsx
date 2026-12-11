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

test("site lists show newest first, preserve pin order and share favicon fallback", async () => {
  const { Sidebar } = await import("./sidebar.tsx");
  const { SitesView } = await import("./sites.tsx");
  const host = document.createElement("div");
  const noop = () => {};
  const site: Site = { id: "id", name: "demo", title: "Demo", file_count: 2, created_hlc: "",
    visibility: "private", spa: 0, public_grants: null, favicon_versions: { "favicon.ico": "1" } };
  const original = { listSites: api.listSites, listShares: api.listShares,
    getSiteHosting: api.getSiteHosting, version: api.version };
  const older = { ...site, id: "older", name: "older", title: "Older", created_hlc: "1" };
  api.listSites = async () => [older, { ...site, created_hlc: "2" }];
  localStorage.setItem("mh.sb.pins.sites", JSON.stringify([older.id, site.id]));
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
    const titles = (selector: string) => Array.from(host.querySelectorAll(selector), el => el.textContent);
    expect(titles(".sb-pane > .navitem .label")).toEqual(["Demo", "Older"]);
    expect(titles(".site-card .slug")).toEqual(["demo", "older"]);
    expect(titles(".sb-pane .sb-shortcut-name")).toEqual(["Older", "Demo"]);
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
    localStorage.removeItem("mh.sb.pins.sites");
    render(null, host);
    Object.assign(api, original);
  }
});

test("all databases show new entries first and keep the saved pin order", async () => {
  const { Sidebar } = await import("./sidebar.tsx");
  const host = document.createElement("div");
  const noop = () => {};
  const makeDb = (name: string, time: string) => ({ id: name, name, created_hlc: time, icon: null, meta: null });
  const dbs = [makeDb("First", "1"), makeDb("Second", "2")];
  const originalVersion = api.version;
  api.version = async () => ({ version: "test" });
  localStorage.setItem("mh.sb.pins.db", JSON.stringify(["First", "Second"]));
  async function show(databases: typeof dbs) {
    await act(async () => { render(<Sidebar databases={databases} docs={[]} view={{ kind: "db", id: "First" }}
      navigate={noop} width={240} collapsed={false} onResize={noop} onExpand={noop}
      onCollapse={noop} onError={noop} onOpenPalette={noop} />, host); });
  }
  const names = (selector: string) => Array.from(host.querySelectorAll(selector), el => el.textContent);
  try {
    await show(dbs);
    await show([...dbs, makeDb("Third", "3")]);
    expect(names(".sb-pane > .navitem .label")).toEqual(["Third", "Second", "First"]);
    expect(names(".sb-pins .label")).toEqual(["First", "Second"]);
  } finally {
    render(null, host);
    localStorage.removeItem("mh.sb.pins.db");
    api.version = originalVersion;
  }
});
