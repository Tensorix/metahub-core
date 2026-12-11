import { expect, test } from "bun:test";
import { selectionOutline } from "./outline";

const rect = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom });

test("narrow selections clamp the radius to half a character", () => {
  expect(selectionOutline([rect(0, 0, 2, 16)])).toBe("M0 1Q0 0 1 0L1 0Q2 0 2 1L2 15Q2 16 1 16L1 16Q0 16 0 15Z");
});

test("adjoining offset rows form a single contour with rounded inside corners", () => {
  const path = selectionOutline([rect(10, 0, 100, 14), rect(0, 18, 80, 32)]);
  expect(path.match(/M/g)).toHaveLength(1);
  expect(path.match(/Q/g)).toHaveLength(8);
  expect(path).toContain("Q80 16 80 19");
  expect(path).toContain("Q10 16 10 13");
});

test("overlapping inline fragments and aligned rows have no interior edges", () => {
  expect(selectionOutline([rect(0, 0, 10, 14), rect(8, 1, 20, 14), rect(0, 15, 20, 30)]))
    .toBe(selectionOutline([rect(0, 0, 20, 30)]));
});

test("selection does not fill bidi gaps or bridge an embedded block", () => {
  const path = selectionOutline([rect(5, 0, 15, 15), rect(25, 0, 35, 15), rect(5, 90, 15, 105)]);
  expect(path.match(/M/g)).toHaveLength(3);
  expect(selectionOutline([])).toBe("");
});
