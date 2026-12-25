// Device-local open history shared by the palette, link picker and Quick Notes.
import type { View } from "./view.ts";

export interface RecentRef {
  kind: "doc" | "db";
  id: string;
}

export const RECENTS_KEY = "mh.recent";
const CAP = 8;
const DOCUMENT_CAP = 32;

interface Store {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
}

function store(): Store | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function history(s: Store | null): RecentRef[] {
  if (!s) return [];
  try {
    const raw = JSON.parse(s.getItem(RECENTS_KEY) ?? "[]");
    if (!Array.isArray(raw)) return [];
    return raw.filter((r): r is RecentRef =>
      !!r && (r.kind === "doc" || r.kind === "db") && typeof r.id === "string" && r.id.length > 0);
  } catch {
    return [];
  }
}

export function listRecents(s: Store | null = store()): RecentRef[] {
  return history(s).slice(0, CAP);
}

export function recentDocumentIds(s: Store | null = store()): string[] {
  return [...new Set(history(s).filter(r => r.kind === "doc").map(r => r.id))].slice(0, DOCUMENT_CAP);
}

export function recordRecent(v: View, s: Store | null = store()): void {
  if (!s) return;
  if (v.kind !== "doc" && v.kind !== "db") return;
  const next: RecentRef = { kind: v.kind, id: v.id };
  const rest = history(s).filter((r) => r.id !== next.id);
  // Keep the original eight mixed results. Database visits must not evict
  // documents from the longer quick-window history.
  let docs = 0;
  const items = [next, ...rest].filter((r, i) => r.kind === "doc" ? ++docs <= DOCUMENT_CAP : i < CAP);
  try {
    s.setItem(RECENTS_KEY, JSON.stringify(items));
  } catch {
    /* private mode */
  }
}
