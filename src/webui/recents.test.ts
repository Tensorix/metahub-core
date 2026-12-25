import { test, expect } from "bun:test";
import { clearRecentDocuments, listRecents, recentDocumentIds, recordRecent } from "./recents.ts";

function mem() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
}

test("recordRecent: newest first, deduped, capped at 8, docs and dbs only", () => {
  const s = mem();
  recordRecent({ kind: "doc", id: "doc_a" }, s);
  recordRecent({ kind: "db", id: "db_b" }, s);
  recordRecent({ kind: "db", id: "db_b", rec: "rec_x" }, s);
  recordRecent({ kind: "settings" }, s);
  recordRecent({ kind: "doc", id: "doc_a" }, s);
  expect(listRecents(s)).toEqual([
    { kind: "doc", id: "doc_a" },
    { kind: "db", id: "db_b" },
  ]);
  for (let i = 0; i < 10; i++) recordRecent({ kind: "doc", id: `doc_${i}` }, s);
  const got = listRecents(s);
  expect(got.length).toBe(8);
  expect(got[0]).toEqual({ kind: "doc", id: "doc_9" });
});

test("listRecents tolerates bad or missing storage", () => {
  const s = mem();
  s.setItem("mh.recent", "{not json");
  expect(listRecents(s)).toEqual([]);
  s.setItem("mh.recent", JSON.stringify([{ kind: "nope", id: 1 }, { kind: "doc", id: "doc_ok" }]));
  expect(listRecents(s)).toEqual([{ kind: "doc", id: "doc_ok" }]);
  expect(listRecents(null)).toEqual([]);
});

test("clearing recent documents preserves database history and accepts new visits", () => {
  const s = mem();
  recordRecent({ kind: "db", id: "db_a" }, s);
  recordRecent({ kind: "doc", id: "doc_b" }, s);
  recordRecent({ kind: "db", id: "db_c" }, s);
  recordRecent({ kind: "doc", id: "doc_d" }, s);
  expect(clearRecentDocuments(s)).toBe(true);
  expect(recentDocumentIds(s)).toEqual([]);
  expect(listRecents(s)).toEqual([{ kind: "db", id: "db_c" }, { kind: "db", id: "db_a" }]);
  recordRecent({ kind: "doc", id: "doc_b" }, s);
  expect(recentDocumentIds(s)).toEqual(["doc_b"]);
});

test("clearing recent documents reports unavailable storage without dropping history", () => {
  const s = mem();
  recordRecent({ kind: "doc", id: "doc_a" }, s);
  const unavailable = () => { throw new Error("unavailable"); };
  expect(clearRecentDocuments(null)).toBe(false);
  expect(clearRecentDocuments({ ...s, getItem: unavailable })).toBe(false);
  expect(clearRecentDocuments({ ...s, setItem: unavailable })).toBe(false);
  expect(recentDocumentIds(s)).toEqual(["doc_a"]);
});

test("the quick window preserves document history across database visits without changing palette results", () => {
  const s = mem();
  s.setItem("mh.recent", JSON.stringify([{ kind: "doc", id: "doc_legacy" }]));
  recordRecent({ kind: "doc", id: "doc_other" }, s);
  for (let i = 0; i < 12; i++) recordRecent({ kind: "db", id: `db_${i}` }, s);
  expect(listRecents(s).map(r => r.id)).toEqual(["db_11", "db_10", "db_9", "db_8", "db_7", "db_6", "db_5", "db_4"]);
  expect(recentDocumentIds(s)).toEqual(["doc_other", "doc_legacy"]);
  recordRecent({ kind: "doc", id: "doc_legacy" }, s);
  expect(recentDocumentIds(s)).toEqual(["doc_legacy", "doc_other"]);
  expect(listRecents(s)[0]).toEqual({ kind: "doc", id: "doc_legacy" });
});

test("recent document ids are bounded, deduplicated and resilient to broken storage", () => {
  const s = mem();
  s.setItem("mh.recent", '[null,{},{"kind":"doc","id":"a"},{"kind":"doc","id":"a"},{"kind":"doc","id":""}]');
  expect(recentDocumentIds(s)).toEqual(["a"]);
  expect(recentDocumentIds(null)).toEqual([]);
  for (let i = 0; i < 50; i++) recordRecent({ kind: "doc", id: `doc_${i}` }, s);
  expect(recentDocumentIds(s)).toEqual(Array.from({ length: 32 }, (_, i) => `doc_${49 - i}`));
});
