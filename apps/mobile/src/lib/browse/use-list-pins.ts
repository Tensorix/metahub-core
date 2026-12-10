import { useCallback, useMemo, useReducer } from "react";
import { useSession } from "../auth/session";
import { decodePins, togglePin, movePin, type MovePin } from "../../../../../src/shared/list-pins";
import type { LibraryKind } from "./library";

export function useListPins(kind: LibraryKind | "sites") {
  const session = useSession();
  const store = session.replica.service.drafts;
  const key = "list-pins." + kind;
  const [revision, refresh] = useReducer((n: number) => n + 1, 0);
  const read = useCallback(() => decodePins(store.readPreferences(key)[""]), [store, key]);
  // Re-read the local preference after a successful write.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const ids = useMemo(() => read(), [read, revision]);
  const updatePins = useCallback((change: (ids: string[]) => string[]) => {
    if (!session.isCurrent()) return;
    const current = read();
    const next = change(current);
    if (current === next) return;
    store.setPreference(key, JSON.stringify(next));
    refresh();
  }, [session, key, read, store]);
  const toggle = useCallback((id: string) => updatePins(ids => togglePin(ids, id)), [updatePins]);
  const move = useCallback<MovePin>((source, target, position) =>
    updatePins(ids => movePin(ids, source, target, position)), [updatePins]);
  // Both disclosure preferences use the same local revision as the pin list.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const folds = useMemo(() => store.readPreferences(key + "."), [store, key, revision]);
  const collapsed = folds.folded === "1";
  const allCollapsed = folds.allFolded === "1";
  const toggleFold = useCallback((name: "folded" | "allFolded") => {
    if (!session.isCurrent()) return;
    store.setPreference(key + "." + name, folds[name] === "1" ? "0" : "1");
    refresh();
  }, [session, store, key, folds]);
  return useMemo(() => ({
    ids, toggle, move, collapsed, toggleCollapsed: () => toggleFold("folded"),
    all: { collapsed: allCollapsed, toggle: () => toggleFold("allFolded") },
  }), [ids, toggle, move, collapsed, allCollapsed, toggleFold]);
}
