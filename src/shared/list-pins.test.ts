import { expect, test } from "bun:test";
import { decodePins, togglePin, movePin } from "./list-pins";

test("pinning prepends, unpinning preserves order, and stored IDs reload safely", () => {
  expect(decodePins("broken")).toEqual([]);
  expect(decodePins(null)).toEqual([]);
  const ids = decodePins('["child","table","child",3]');
  expect(ids).toEqual(["child", "table"]);
  const pinned = togglePin(ids, "site");
  expect(decodePins(JSON.stringify(pinned))).toEqual(["site", "child", "table"]);
  expect(togglePin(pinned, "child")).toEqual(["site", "table"]);
});

test("moves only the chosen pin, before or after a stable target", () => {
  const ids = ["a", "hidden", "b", "c"];
  expect(movePin(ids, "a", "c", "after")).toEqual(["hidden", "b", "c", "a"]);
  expect(movePin(ids, "c", "a", "before")).toEqual(["c", "a", "hidden", "b"]);
  expect(movePin(ids, "a", "c", "before")).toEqual(["hidden", "b", "a", "c"]);
  expect(movePin(ids, "c", "a", "after")).toEqual(["a", "c", "hidden", "b"]);
  expect(movePin(ids, "b", "c", "before")).toBe(ids);
  expect(movePin(ids, "missing", "a", "after")).toBe(ids);
  expect(movePin(ids, "b", "missing", "before")).toBe(ids);
  expect(movePin(ids, "a", "a", "after")).toBe(ids);
});
