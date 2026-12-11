// Viewport coordinates, as returned by DOM Range and CodeMirror.
export type Rect = Pick<DOMRect, "left" | "right" | "top" | "bottom">;
type Point = [number, number];

function roundedPolygon(points: Point[]): string {
  // Remove straight-through vertices before limiting radii to half an edge.
  const corners = points.filter(([x, y], i) => {
    const prev = points.at(i - 1)!;
    const next = points[(i + 1) % points.length]!;
    return !(prev[0] === x && next[0] === x || prev[1] === y && next[1] === y);
  });
  return corners.map(([x, y], i) => {
    const [px, py] = corners.at(i - 1)!;
    const [nx, ny] = corners[(i + 1) % corners.length]!;
    const r = Math.min(3, (Math.abs(px - x) + Math.abs(py - y)) / 2,
      (Math.abs(nx - x) + Math.abs(ny - y)) / 2);
    return `${i ? "L" : "M"}${x + Math.sign(px - x) * r} ${y + Math.sign(py - y) * r}Q${x} ${y} ${x + Math.sign(nx - x) * r} ${y + Math.sign(ny - y) * r}`;
  }).join("") + "Z";
}

function outline(rows: Rect[]): string {
  const first = rows[0]!, last = rows.at(-1)!;
  const points: Point[] = [[first.left, first.top], [first.right, first.top]];
  // Bridge the overlap across paragraph spacing. The exposed edge belongs
  // to its own row even when the neighboring selection grows or shrinks.
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1]!, b = rows[i]!;
    if (a.right === b.right) continue;
    const y = a.right > b.right ? a.bottom : b.top;
    points.push([a.right, y], [b.right, y]);
  }
  points.push([last.right, last.bottom], [last.left, last.bottom]);
  for (let i = rows.length - 1; i > 0; i--) {
    const a = rows[i - 1]!, b = rows[i]!;
    if (a.left === b.left) continue;
    const y = a.left < b.left ? a.bottom : b.top;
    points.push([b.left, y], [a.left, y]);
  }
  return roundedPolygon(points);
}

/** Join token fragments on the same visual row, then trace the outside of
 * adjoining rows. Separate bidi runs and gaps between blocks stay separate. */
export function selectionOutline(rects: readonly Rect[]): string {
  const sorted = rects.filter(r => r.right > r.left && r.bottom > r.top)
    .sort((a, b) => (a.top + a.bottom) - (b.top + b.bottom));
  const rows: Rect[][] = [];
  for (const rect of sorted) {
    const row = rows.at(-1), first = row?.[0];
    if (first && Math.min(first.bottom, rect.bottom) - Math.max(first.top, rect.top) >
        Math.min(first.bottom - first.top, rect.bottom - rect.top) / 2) row!.push(rect);
    else rows.push([rect]);
  }
  const shapes: Rect[][] = [];
  let previous: Rect[][] = [];
  for (const row of rows) {
    const runs: Rect[] = [];
    for (const rect of row.sort((a, b) => a.left - b.left)) {
      const last = runs.at(-1);
      if (last && rect.left <= last.right + 1) {
        runs[runs.length - 1] = { left: last.left, right: Math.max(last.right, rect.right),
          top: Math.min(last.top, rect.top), bottom: Math.max(last.bottom, rect.bottom) };
      } else runs.push(rect);
    }
    const next: Rect[][] = [];
    for (const run of runs) {
      const index = previous.findIndex(group => {
        const end = group.at(-1)!;
        return Math.min(end.right, run.right) > Math.max(end.left, run.left) &&
          run.top - end.bottom <= (end.bottom - end.top) * 0.9;
      });
      const group = index < 0 ? [] : previous.splice(index, 1)[0]!;
      if (!group.length) shapes.push(group);
      group.push(run);
      next.push(group);
    }
    previous = next;
  }
  return shapes.map(outline).join("");
}
