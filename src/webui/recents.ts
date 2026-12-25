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

function history(s: Store | null): RecentRef[] | null {
  if (!s) return null;
  let data: string | null;
  try {
    data = s.getItem(RECENTS_KEY);
  } catch {
    // A failed read must not turn into a write of an empty history.
    return null;
  }
  try {
    const raw = JSON.parse(data ?? "[]");
    if (!Array.isArray(raw)) return [];
    return raw.filter((r): r is RecentRef =>
      !!r && (r.kind === "doc" || r.kind === "db") && typeof r.id === "string" && r.id.length > 0);
  } catch {
    return [];
  }
}

export function listRecents(s: Store | null = store()): RecentRef[] {
  return history(s)?.slice(0, CAP) ?? [];
}

export function recentDocumentIds(s: Store | null = store()): string[] {
  return [...new Set(history(s)?.filter(r => r.kind === "doc").map(r => r.id))].slice(0, DOCUMENT_CAP);
}

/** Leave database history in the palette and the separately stored pins intact. */
export function clearRecentDocuments(s: Store | null = store()): boolean {
  const items = history(s);
  if (!s || !items) return false;
  try {
    const databases = items.filter(r => r.kind === "db");
    s.setItem(RECENTS_KEY, JSON.stringify(databases));
    return true;
  } catch {
    return false;
  }
}

export function recordRecent(v: View, s: Store | null = store()): void {
  if (v.kind !== "doc" && v.kind !== "db") return;
  const previous = history(s);
  if (!s || !previous) return;
  const next: RecentRef = { kind: v.kind, id: v.id };
  const rest = previous.filter((r) => r.id !== next.id);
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
