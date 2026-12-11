import { fieldMirror, measureSelection } from "./measure";
import { selectionOutline, type Rect } from "./outline";

const svgNS = "http://www.w3.org/2000/svg";

function focusedHost(): HTMLElement | null {
  const el = document.activeElement;
  if (!(el instanceof HTMLElement)) return null;
  if (el instanceof HTMLInputElement) return el.selectionStart !== null ? el : null;
  return el instanceof HTMLTextAreaElement || el.isContentEditable ? el : null;
}

function visibleBox(host: HTMLElement): Rect {
  const box = host.getBoundingClientRect();
  let left = Math.max(0, box.left), right = Math.min(innerWidth, box.right);
  let top = Math.max(0, box.top), bottom = Math.min(innerHeight, box.bottom);
  for (let parent = host.parentElement; parent; parent = parent.parentElement) {
    const style = getComputedStyle(parent);
    if (style.overflowX === "visible" && style.overflowY === "visible") continue;
    const r = parent.getBoundingClientRect();
    if (style.overflowX !== "visible") {
      left = Math.max(left, r.left + parent.clientLeft);
      right = Math.min(right, r.left + parent.clientLeft + parent.clientWidth);
    }
    if (style.overflowY !== "visible") {
      top = Math.max(top, r.top + parent.clientTop);
      bottom = Math.min(bottom, r.top + parent.clientTop + parent.clientHeight);
    }
  }
  return { left, right, top, bottom };
}

/** One passive painter per Web UI window. Native selection owns all editing,
 * navigation, clipboard and accessibility. Only a measured host opts into CSS. */
export function installSelectionPaint() {
  const layer = document.createElement("div");
  layer.className = "mh-selection-layer";
  layer.setAttribute("aria-hidden", "true");
  layer.inert = true;
  const svg = document.createElementNS(svgNS, "svg");
  const path = document.createElementNS(svgNS, "path");
  const cursor = document.createElement("div");
  cursor.className = "mh-text-cursor";
  svg.append(path);
  layer.append(svg, cursor);
  const mirror = fieldMirror();
  const forced = matchMedia("(forced-colors: active)");
  const coarse = matchMedia("(pointer: coarse)");
  let host: HTMLElement | null = null;
  let frame = 0, composing = false, touch = coarse.matches, snap = true;
  let cursorPosition = "";
  const resize = new ResizeObserver(reposition);
  const mutations = new MutationObserver(schedule);

  function clearPaint() {
    host?.removeAttribute("data-mh-text-paint");
    layer.remove();
    mirror.remove();
    cursorPosition = "";
    snap = true;
  }
  function release() {
    clearPaint();
    mutations.disconnect();
    resize.disconnect();
    host = null;
  }
  function schedule() {
    if (!frame && (host || focusedHost())) frame = requestAnimationFrame(draw);
  }
  function reposition() {
    snap = true;
    schedule();
  }
  function draw() {
    frame = 0;
    const target = focusedHost();
    if (target !== host) release();
    if (!target || touch || forced.matches || composing || !document.hasFocus()) {
      release();
      return;
    }
    if (!host) {
      host = target;
      resize.observe(host);
      mutations.observe(host, { childList: true, subtree: true, characterData: true });
      // Syntax highlighting is coalesced into a separate frame after input.
      const code = host.matches(".code-input") && host.parentElement?.querySelector(".code-hl code");
      if (code) mutations.observe(code, { childList: true });
    }
    const clip = visibleBox(host);
    if (clip.right <= clip.left || clip.bottom <= clip.top) { clearPaint(); return; }
    const result = measureSelection(host, mirror, clip);
    if (!result?.rects.length) { clearPaint(); return; }

    // Keep the overlay in the field's stacking context (e.g. a modal or
    // an embedded code editor), but outside the editable DOM and its history.
    const parent = host.matches(".cm-content") ? host.closest(".cm-editor") : host.parentElement;
    if (!parent) { clearPaint(); return; }
    if (layer.parentElement !== parent) parent.append(layer);
    const origin = layer.getBoundingClientRect();
    // A transformed ancestor may establish a fixed containing block.
    const scaleX = origin.width / layer.offsetWidth, scaleY = origin.height / layer.offsetHeight;
    if (!scaleX || !scaleY) { clearPaint(); return; }
    layer.style.clipPath = `inset(${(clip.top-origin.top)/scaleY}px ${(origin.right-clip.right)/scaleX}px ${(origin.bottom-clip.bottom)/scaleY}px ${(clip.left-origin.left)/scaleX}px)`;
    const rects = result.rects.filter(r => r.bottom > clip.top && r.top < clip.bottom &&
      r.right >= clip.left && r.left <= clip.right).map(r => ({
        left: (r.left - origin.left) / scaleX, right: (r.right - origin.left) / scaleX,
        top: (r.top - origin.top) / scaleY, bottom: (r.bottom - origin.top) / scaleY,
      }));
    if (!rects.length) { clearPaint(); return; }
    if (result.caret && host.dataset.mhTextPaint !== "caret") {
      const style = getComputedStyle(host);
      const color = style.caretColor === "auto" ? style.color : style.caretColor;
      if (color === "rgba(0, 0, 0, 0)") { clearPaint(); return; }
      cursor.style.backgroundColor = color;
    }
    if (result.caret) {
      const r = rects[0]!;
      svg.style.display = "none";
      cursor.hidden = false;
      cursor.style.transitionDuration = snap || !cursorPosition ? "0ms" : "";
      const position = `translate(${r.left}px, ${r.top}px)`;
      if (cursorPosition !== position) {
        cursor.style.transform = position;
        cursorPosition = position;
        // Restart the idle blink on movement, including repeated arrow keys.
        for (const anim of cursor.getAnimations()) {
          if (anim instanceof CSSAnimation) anim.currentTime = 0;
        }
      }
      cursor.style.height = (r.bottom - r.top) + "px";
    } else {
      cursor.hidden = true;
      cursorPosition = "";
      svg.style.display = "block";
      path.setAttribute("d", selectionOutline(rects));
      if (host.dataset.mhTextPaint !== "range") {
        // Sample before suppressing native paint. CM styles its text lines;
        // form controls (including colored option labels) style themselves.
        const sample = host.matches(".cm-content") ? host.querySelector(".cm-line") ?? host : host;
        const color = getComputedStyle(sample, "::selection").backgroundColor;
        svg.style.fill = color && color !== "rgba(0, 0, 0, 0)" ? color : "var(--accent-soft)";
      }
    }
    layer.dataset.kind = result.caret ? "caret" : "range";
    host.setAttribute("data-mh-text-paint", layer.dataset.kind);
    snap = false;
  }

  document.addEventListener("focusin", reposition);
  document.addEventListener("focusout", () => { composing = false; release(); });
  for (const event of ["selectionchange", "select", "keyup", "pointerup"]) {
    document.addEventListener(event, schedule, true);
  }
  document.addEventListener("input", event => {
    // The code widget queues its highlight repaint in its input handler. Put
    // our measurement after it, even if selectionchange already queued a frame.
    if (frame && event.target instanceof Element && event.target.matches(".code-input")) {
      cancelAnimationFrame(frame);
      frame = 0;
    }
    schedule();
  });
  document.addEventListener("pointerdown", e => {
    touch = e.pointerType === "touch" || e.pointerType === "pen";
    if (touch) release();
    else schedule();
  }, true);
  document.addEventListener("keydown", e => {
    if (touch && !e.isComposing && !coarse.matches) { touch = false; schedule(); }
  }, true);
  document.addEventListener("compositionstart", () => { composing = true; release(); }, true);
  document.addEventListener("compositionend", () => { composing = false; reposition(); }, true);
  document.addEventListener("scroll", reposition, { capture: true, passive: true });
  window.addEventListener("blur", release);
  window.addEventListener("focus", reposition);
  window.addEventListener("resize", reposition);
  document.fonts?.addEventListener("loadingdone", reposition);
  document.addEventListener("transitionend", event => {
    if (host && event.target instanceof Element && event.target.contains(host)) reposition();
  });
  forced.addEventListener("change", reposition);
  new MutationObserver(() => { clearPaint(); reposition(); }).observe(document.documentElement,
    { attributes: true, attributeFilter: ["data-resolved"] });
  schedule();
}
