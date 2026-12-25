import { useEffect, useState } from "preact/hooks";
import { decodePins, togglePin, movePin, type MovePin } from "../shared/list-pins.ts";

export type ListKind = "docs" | "db" | "sites";
type PinKind = ListKind | "recentDocs";
const prefix = "mh.sb.pins.";
const foldPrefix = "mh.sb.pins-folded.";
const allFoldPrefix = "mh.sb.all-folded.";
const foldFallback = new Map<string, boolean>();
const changed = "mh-sidebar-pins";
const fallback = new Map<PinKind, string[]>();

export function readPins(kind: PinKind): string[] {
  const memory = fallback.get(kind);
  if (memory) return memory;
  try { return decodePins(localStorage.getItem(prefix + kind)); } catch { return []; }
}

function foldPreference(key: string) {
  let collapsed = foldFallback.get(key) ?? false;
  if (!foldFallback.has(key)) {
    try { collapsed = localStorage.getItem(key) === "1"; } catch { /* session default */ }
  }
  function toggle() {
    try {
      localStorage.setItem(key, collapsed ? "0" : "1");
      foldFallback.delete(key);
    } catch { foldFallback.set(key, !collapsed); }
    window.dispatchEvent(new Event(changed));
  }
  return { collapsed, toggle };
}

export function useSidebarPins(kind: PinKind) {
  const [, refresh] = useState(0);
  useEffect(() => {
    const update = () => refresh(n => n + 1);
    const stored = (event: StorageEvent) => {
      if (event.key === null) {
        foldFallback.clear();
        fallback.clear();
      } else if (event.key === foldPrefix + kind || event.key === allFoldPrefix + kind) {
        foldFallback.delete(event.key);
      } else if (event.key === prefix + kind) {
        fallback.delete(kind);
      } else return;
      update();
    };
    window.addEventListener(changed, update);
    window.addEventListener("storage", stored);
    return () => {
      window.removeEventListener(changed, update);
      window.removeEventListener("storage", stored);
    };
  }, [kind]);

  function updatePins(change: (ids: string[]) => string[]) {
    const current = readPins(kind);
    const next = change(current);
    if (next === current) return;
    try {
      localStorage.setItem(prefix + kind, JSON.stringify(next));
      fallback.delete(kind);
    } catch { fallback.set(kind, next); }
    window.dispatchEvent(new Event(changed));
  }
  const toggle = (id: string) => updatePins(ids => togglePin(ids, id));
  const move: MovePin = (source, target, position) => updatePins(ids => movePin(ids, source, target, position));
  const pinned = foldPreference(foldPrefix + kind);
  return { ids: readPins(kind), toggle, move, collapsed: pinned.collapsed, toggleCollapsed: pinned.toggle,
    all: foldPreference(allFoldPrefix + kind) };
}
