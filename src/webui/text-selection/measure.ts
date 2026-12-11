import { EditorView } from "@codemirror/view";
import type { Rect } from "./outline";

export type MeasuredSelection = { caret: boolean; rects: Rect[] };
type Field = HTMLInputElement | HTMLTextAreaElement;

function rangeBoxes(range: Pick<Range, "getClientRects">): Rect[] {
  return Array.from(range.getClientRects()).filter(r => r.height > 0);
}

function caretBox(rect: Rect): Rect {
  return { left: rect.left, right: rect.left + 1.5, top: rect.top, bottom: rect.bottom };
}

// A selected newline has zero advance. Give it a small visible end cap.
function textBox(rect: Rect): Rect {
  return rect.right > rect.left ? rect : { ...caretBox(rect), right: rect.left + 3 };
}

// Selection backgrounds follow the visual line box, including its leading.
// DOM Range still supplies the exact horizontal extents (including bidi runs).
function lineBoxes(rects: Rect[], host: HTMLElement, bounds: DOMRect, scaleY = 1): Rect[] {
  if (!rects.length) return rects;
  const style = getComputedStyle(host);
  const height = parseFloat(style.lineHeight) * scaleY;
  if (!(height > 0) || style.writingMode !== "horizontal-tb") return rects;
  const insetTop = (parseFloat(style.borderTopWidth) + parseFloat(style.paddingTop)) * scaleY;
  let origin = bounds.top + insetTop;
  let step = height;
  if (host instanceof HTMLInputElement) {
    const insetBottom = (parseFloat(style.borderBottomWidth) + parseFloat(style.paddingBottom)) * scaleY;
    origin += (bounds.height - insetTop - insetBottom - height) / 2;
  } else {
    origin -= host.scrollTop * scaleY;
    // Use the actual laid-out pitch for long soft-wrapped lines. CSS line
    // heights can differ from the browser's fractional layout units.
    if (host.matches(".cm-line, .code-hl-line")) {
      const insetBottom = (parseFloat(style.borderBottomWidth) + parseFloat(style.paddingBottom)) * scaleY;
      const contentHeight = bounds.height - insetTop - insetBottom;
      const count = Math.max(1, Math.round(contentHeight / height));
      if (Math.abs(contentHeight / count - height) < 1) step = contentHeight / count;
    }
  }
  return rects.map(rect => {
    const center = (rect.top + rect.bottom) / 2;
    const row = host instanceof HTMLInputElement ? 0 : Math.floor((center - origin) / step);
    const top = origin + row * step;
    return { left: rect.left, right: rect.right, top, bottom: top + step };
  });
}

function measureCM(view: EditorView, clip: Rect): MeasuredSelection | null {
  const sel = view.state.selection.main;
  if (view.composing || view.state.selection.ranges.length !== 1) return null;
  if (sel.empty) {
    const rect = view.coordsAtPos(sel.head, sel.assoc || 1);
    return rect && { caret: true, rects: [caretBox(rect)] };
  }
  // Read individual rendered text lines so an atomic widget keeps its own
  // selection ring, even when a range spans both prose and embedded editors.
  const rects: Rect[] = [];
  for (const line of view.contentDOM.querySelectorAll<HTMLElement>(":scope > .cm-line")) {
    const bounds = line.getBoundingClientRect();
    if (bounds.bottom < clip.top || bounds.top > clip.bottom) continue;
    const from = view.posAtDOM(line), to = view.posAtDOM(line, line.childNodes.length);
    if (sel.to <= from || sel.from > to) continue;
    const range = document.createRange();
    range.selectNodeContents(line);
    if (sel.from > from) {
      const start = view.domAtPos(sel.from, 1);
      range.setStart(start.node, start.offset);
    }
    if (sel.to < to) {
      const end = view.domAtPos(sel.to, -1);
      range.setEnd(end.node, end.offset);
    }
    const boxes = rangeBoxes(range).map(textBox);
    if (sel.to > to) {
      const edge = view.coordsAtPos(to, -1);
      if (edge) boxes.push(textBox(edge));
    }
    // Replaced list markers include a margin between the marker and the text.
    for (const marker of line.querySelectorAll(".cm-mk-sel")) {
      const r = marker.getBoundingClientRect();
      boxes.push({ left: r.left, right: r.right + parseFloat(getComputedStyle(marker).marginRight || "0"),
        top: r.top, bottom: r.bottom });
    }
    rects.push(...lineBoxes(boxes, line, bounds, view.scaleY));
  }
  return { caret: false, rects };
}

function codePointAt(line: Element, offset: number): [Node, number] {
  const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const length = (node as Text).length;
    if (offset <= length) return [node, offset];
    offset -= length;
  }
  return [line, line.childNodes.length];
}

function measureCode(field: HTMLTextAreaElement, start: number, end: number, clip: Rect): Rect[] | null {
  const lines = field.parentElement?.querySelector(".code-hl code")?.children;
  if (!lines?.length) return null;
  // Find the first visible selected line without walking the highlighted file.
  let low = 0, high = lines.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const next = lines[mid + 1];
    if ((next && Number((next as HTMLElement).dataset.from) <= start) ||
        lines[mid]!.getBoundingClientRect().bottom < clip.top) low = mid + 1;
    else high = mid;
  }
  const rects: Rect[] = [];
  for (let i = low; i < lines.length; i++) {
    const line = lines[i] as HTMLElement, from = Number(line.dataset.from);
    const bounds = line.getBoundingClientRect();
    if (from > end || (start < end && from === end) || bounds.top > clip.bottom) break;
    const length = line.textContent?.length ?? 0;
    const range = document.createRange();
    range.setStart(...codePointAt(line, Math.max(0, start - from)));
    range.setEnd(...codePointAt(line, Math.min(length, end - from)));
    const boxes = rangeBoxes(range);
    if (boxes.length) rects.push(...(start === end ? boxes.map(caretBox) : lineBoxes(boxes.map(textBox), line, bounds)));
    else if (!length) rects.push({ left: bounds.left, right: bounds.left + (start === end ? 1.5 : 3),
      top: bounds.top, bottom: bounds.bottom });
    if (start === end) break;
  }
  return rects;
}

// A single inert layout mirror handles the native controls whose UA text
// nodes cannot be addressed by DOM Range. It lives only while a field is active.
export function fieldMirror() {
  const el = document.createElement("div");
  el.setAttribute("aria-hidden", "true");
  el.className = "mh-field-mirror";
  const node = document.createTextNode("");
  el.append(node);
  return {
    remove: () => el.remove(),
    measure(field: Field, start: number, end: number, clip: Rect): Rect[] {
      const style = getComputedStyle(field), box = field.getBoundingClientRect();
      const single = field instanceof HTMLInputElement;
      for (const prop of ["font-family", "font-size", "font-weight", "font-style", "font-stretch",
        "font-kerning", "font-variant", "font-feature-settings", "font-variation-settings",
        "letter-spacing", "word-spacing", "text-align", "text-indent", "text-transform",
        "direction", "tab-size", "line-height", "overflow-wrap", "word-break",
        "padding-top", "padding-right", "padding-bottom", "padding-left"]) {
        el.style.setProperty(prop, style.getPropertyValue(prop));
      }
      const password = single && field.type === "password";
      el.style.setProperty("-webkit-text-security", password ? "disc" : "none");
      el.style.whiteSpace = single || field.wrap === "off" ? "pre" : "pre-wrap";
      el.style.width = field.clientWidth + "px";
      el.style.height = single ? field.clientHeight + "px" : "auto";
      el.style.alignContent = single ? "center" : "normal";
      const scaleX = box.width / field.offsetWidth, scaleY = box.height / field.offsetHeight;
      el.style.transform = `scale(${scaleX}, ${scaleY})`;
      el.style.left = box.left + (field.clientLeft - field.scrollLeft) * scaleX + "px";
      el.style.top = box.top + (field.clientTop - field.scrollTop) * scaleY + "px";
      // A final newline/empty value needs a last line box. Password text
      // never enters the mirror; the browser masks the placeholder glyphs.
      const value = password ? "x".repeat(field.value.length) : field.value;
      const text = !value || value.endsWith("\n") ? value + "\u200b" : value;
      if (node.data !== text) node.data = text;
      if (!el.isConnected) document.body.append(el);
      const range = document.createRange();
      // For a large textarea selection, locate the visible slice before asking
      // layout for individual line rectangles. Keep one code unit at each edge.
      if (!single && end - start > 4096) {
        const offsetAtY = (y: number, edge: "top" | "bottom") => {
          let low = start, high = end;
          while (low < high) {
            const mid = (low + high) >>> 1;
            range.setStart(node, mid);
            range.collapse(true);
            if (range.getBoundingClientRect()[edge] < y) low = mid + 1;
            else high = mid;
          }
          return low;
        };
        const first = offsetAtY(clip.top, "bottom"), last = offsetAtY(clip.bottom, "top");
        end = Math.min(end, last + 1);
        start = Math.max(start, first - 1);
      }
      range.setStart(node, start);
      range.setEnd(node, end);
      return rangeBoxes(range).map(start === end ? caretBox : textBox);
    },
  };
}

export function measureSelection(host: HTMLElement, mirror: ReturnType<typeof fieldMirror>, clip: Rect): MeasuredSelection | null {
  if (host instanceof HTMLInputElement || host instanceof HTMLTextAreaElement) {
    const start = host.selectionStart, end = host.selectionEnd;
    if (start == null || end == null) return null;
    // Prefer the browser's own value geometry when available. It includes UA
    // control decorations, masking, scroll offsets, and the true wrap affinity.
    const field = host as Field & { createValueRange?(a: number, b: number): Pick<Range, "getClientRects"> };
    if (field.createValueRange && !host.matches(".code-input")) {
      try {
        const boxes = rangeBoxes(field.createValueRange(start, end));
        if (boxes.length) {
          const bounds = host.getBoundingClientRect();
          return { caret: start === end, rects: start === end ? boxes.map(caretBox)
            : lineBoxes(boxes.map(textBox), host, bounds, bounds.height / host.offsetHeight) };
        }
      } catch (error) {
        // Some engines expose the method on inputs but restrict field types.
        if (!(error instanceof DOMException)) throw error;
      }
    }
    const rects = host instanceof HTMLTextAreaElement && host.matches(".code-input")
      ? measureCode(host, start, end, clip) : null;
    if (rects) return { caret: start === end, rects };
    const boxes = mirror.measure(host, start, end, clip);
    const bounds = host.getBoundingClientRect();
    return { caret: start === end, rects: start === end ? boxes
      : lineBoxes(boxes, host, bounds, bounds.height / host.offsetHeight) };
  }
  if (host.matches(".cm-content")) {
    const view = EditorView.findFromDOM(host);
    return view ? measureCM(view, clip) : null;
  }
  const selection = document.getSelection();
  if (selection?.rangeCount !== 1) return null;
  const range = selection.getRangeAt(0);
  if (!host.contains(range.commonAncestorContainer)) return null;
  const boxes = rangeBoxes(range);
  return { caret: range.collapsed, rects: range.collapsed ? boxes.map(caretBox)
    : lineBoxes(boxes.map(textBox), host, host.getBoundingClientRect()) };
}
