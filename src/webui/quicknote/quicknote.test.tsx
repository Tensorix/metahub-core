/** @jsxImportSource preact */
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { render } from "preact";
import { act } from "preact/test-utils";
import { api, NAV_INVALIDATE, type Doc, type DocSummary } from "../api.ts";
import { recordRecent, recentDocumentIds, RECENTS_KEY } from "../recents.ts";
import { IS_MAC } from "../shortcuts.ts";
import { closeMenu } from "../ui.tsx";
import { QuickNote } from "./quicknote.tsx";

GlobalRegistrator.register({ url: "https://desktop.example/#quick" });
afterAll(() => GlobalRegistrator.unregister());
const original = {
  listDocuments: api.listDocuments, getDocument: api.getDocument, createDocument: api.createDocument,
  listLocalShares: api.listLocalShares, listPeers: api.listPeers, listServerS3Peers: api.listServerS3Peers,
  deleteDocument: api.deleteDocument, auditRevert: api.auditRevert,
};
const doc = (id: string): Doc => ({ id, title: id, body: "", created_hlc: "", parent_id: null, database_id: null, order_key: null });
let host: HTMLDivElement;
let reveal: (id: string | null) => void;
let docs: Doc[];
let creates: Parameters<typeof api.createDocument>[0][];
const button = (s: string) => host.querySelector<HTMLButtonElement>(s)!;
const click = (s: string) => act(() => button(s).click());
const rows = () => Array.from(host.querySelectorAll(".qn-recent-row .t"), el => el.textContent);
const settle = () => act(async () => { await Bun.sleep(1); });
const show = async (id: string | null) => {
  await act(async () => { reveal(id); });
  await settle();
};

beforeEach(async () => {
  docs = [doc("doc_a"), { ...doc("doc_b"), parent_id: "doc_a" }, doc("doc_c"), doc("doc_unseen")];
  creates = [];
  api.listDocuments = async () => docs;
  api.listLocalShares = async () => [];
  api.listPeers = async () => [];
  api.listServerS3Peers = async () => [];
  api.getDocument = async id => docs.find(d => d.id === id)!;
  api.createDocument = async input => {
    creates.push(input);
    const created = { ...doc("doc_new"), ...input };
    docs.push(created);
    return created;
  };
  window.metahubDesktop = {
    platform: "darwin", versions: { electron: "", chrome: "", node: "" },
    quicknote: {
      getSettings: async () => ({ shortcut: "", alwaysOnTop: false }),
      setShortcut: async shortcut => ({ shortcut, alwaysOnTop: false }),
      getAlwaysOnTop: async () => false,
      setAlwaysOnTop: async on => on, hide: async () => {},
      onShow: cb => { reveal = cb; return () => {}; },
    },
  };
  host = document.createElement("div");
  document.body.append(host);
  await act(async () => { render(<QuickNote />, host); });
});

afterEach(() => {
  act(() => { closeMenu(); render(null, host); });
  host.remove();
  localStorage.clear();
  delete window.metahubDesktop;
  Object.assign(api, original);
});

test("a hidden prewarm never creates a document; empty or stale history creates one at root on first show", async () => {
  expect(creates).toEqual([]);
  recordRecent({ kind: "doc", id: "doc_gone" });
  recordRecent({ kind: "db", id: "db_a" });
  await show(null);
  await show(null);
  expect(creates).toEqual([{ title: "" }]);
  expect(recentDocumentIds()[0]).toBe("doc_new");
});

test("pins are local to this list, survive history eviction and do not override the most recent selection", async () => {
  localStorage.setItem("mh.sb.pins.docs", '["doc_unseen"]');
  localStorage.setItem("mh.sb.pins.recentDocs", '["doc_gone","doc_a"]');
  recordRecent({ kind: "doc", id: "doc_c" });
  recordRecent({ kind: "doc", id: "doc_b" });
  await show(null);
  expect(host.querySelector(".qn-brand")?.textContent).toBe("doc_b");
  click('[aria-label="最近打开"]');
  expect(rows()).toEqual(["doc_a", "doc_b", "doc_c"]);
  expect(button('.qn-recent-row .item[aria-current="true"]').textContent).toBe("doc_b");
  expect(host.querySelector(".qn-recent-row .chk")).toBeNull();
  click('[aria-label="置顶「doc_c」"]');
  expect(rows()).toEqual(["doc_c", "doc_a", "doc_b"]);
  expect(button(".qn-pin").getAttribute("aria-pressed")).toBe("true");
  expect(localStorage.getItem("mh.sb.pins.docs")).toBe('["doc_unseen"]');
  expect(recentDocumentIds()).toEqual(["doc_b", "doc_c"]);
  click('[aria-label="取消置顶「doc_c」"]');
  expect(rows()).toEqual(["doc_a", "doc_b", "doc_c"]);
  click('.qn-recent-row .item');
  await settle();
  expect(recentDocumentIds()[0]).toBe("doc_a");
  await show(null);
  expect(host.querySelector(".qn-brand")?.textContent).toBe("doc_a");
  expect(creates).toEqual([]);
});

test("clearing the menu keeps pins and the open editor without re-adding the current document", async () => {
  await show("doc_a");
  await show("doc_b");
  const editor = host.querySelector(".doc-title");
  expect(editor).not.toBeNull();
  click('[aria-label="最近打开"]');
  click('[aria-label="置顶「doc_a」"]');
  expect(button(".qn-clear").textContent).toBe("清空");
  click(".qn-clear");
  expect(recentDocumentIds()).toEqual([]);
  expect(rows()).toEqual(["doc_a"]);
  expect(host.querySelector(".qn-clear")).toBeNull();
  expect(host.querySelector(".doc-title")).toBe(editor);
  expect(host.querySelector(".qn-brand")?.textContent).toBe("doc_b");
  act(() => closeMenu());
  click('[aria-label="最近打开"]');
  expect(rows()).toEqual(["doc_a"]);
  click(".qn-pin");
  expect(rows()).toEqual([]);
  expect(host.querySelector(".qn-recents")?.textContent).toBe("暂无最近打开的文档");
  expect(creates).toEqual([]);
});

test("explicit requests supersede startup and shortcuts walk a stable list", async () => {
  let resolve!: (value: DocSummary[]) => void;
  const pending = new Promise<DocSummary[]>(ok => { resolve = ok; });
  api.listDocuments = () => pending;
  reveal(null);
  api.listDocuments = async () => docs;
  await show("doc_c");
  resolve([]);
  await settle();
  expect(creates).toEqual([]);
  expect(host.querySelector(".qn-brand")?.textContent).toBe("doc_c");
  await show("doc_b");
  await show("doc_a");
  const step = async (key: string) => {
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key, metaKey: IS_MAC, ctrlKey: !IS_MAC })); });
    await settle();
    return host.querySelector(".qn-brand")?.textContent;
  };
  expect(await step("]")).toBe("doc_b");
  expect(await step("]")).toBe("doc_c");
  expect(await step("[")).toBe("doc_b");
});

test("the open menu updates across windows; a deleted document is skipped on reveal", async () => {
  await show("doc_a");
  click('[aria-label="最近打开"]');
  recordRecent({ kind: "doc", id: "doc_b" });
  act(() => { window.dispatchEvent(new StorageEvent("storage", { key: RECENTS_KEY })); });
  expect(rows()).toEqual(["doc_b", "doc_a"]);
  docs = docs.filter(d => d.id !== "doc_a");
  docs[0]!.title = "Renamed";
  await show(null);
  expect(host.querySelector(".qn-brand")?.textContent).toBe("Renamed");
  click('[aria-label="最近打开"]');
  expect(rows()).toEqual(["Renamed"]);
  expect(creates).toEqual([]);
});

test("deleting the last recent and undoing restores the selection and pin without creating a replacement", async () => {
  api.deleteDocument = async id => {
    docs = docs.filter(d => d.id !== id);
    document.dispatchEvent(new Event(NAV_INVALIDATE));
    return { ok: true, txn: "del" };
  };
  api.auditRevert = async txn => {
    docs.push(doc("doc_a"));
    return { txn, changed: true, restored_registers: 1, skipped_registers: 0, removed_rows: 0, skipped_rows: 0 };
  };
  await show("doc_a");
  click('[aria-label="最近打开"]');
  click(".qn-pin");
  click(".item.danger");
  await act(async () => { await Bun.sleep(100); });
  expect(host.querySelector(".doc-title")).toBeNull();
  const toast = Array.from(host.querySelectorAll(".toast")).find(item => item.textContent?.includes("doc_a"));
  act(() => { toast!.querySelector<HTMLButtonElement>(".toast-act")!.click(); });
  await settle();
  expect(host.querySelector(".qn-brand")?.textContent).toBe("doc_a");
  click('[aria-label="最近打开"]');
  expect(rows()).toEqual(["doc_a"]);
  expect(button(".qn-pin").getAttribute("aria-pressed")).toBe("true");
  expect(creates).toEqual([]);
});

test("failed reads do not enter history or create a document and can be retried", async () => {
  const get = api.getDocument;
  api.getDocument = async () => { throw new Error("unavailable"); };
  await show("doc_b");
  expect(host.querySelector(".error-msg")?.textContent).toBe("unavailable");
  expect(recentDocumentIds()).toEqual([]);
  api.getDocument = get;
  await show("doc_b");
  expect(recentDocumentIds()).toEqual(["doc_b"]);
  expect(creates).toEqual([]);
});
