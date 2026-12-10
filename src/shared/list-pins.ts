/** A device-local list of stable IDs in the user’s preferred order. */
export function decodePins(raw: string | null | undefined): string[] {
  try {
    const value: unknown = JSON.parse(raw ?? "[]");
    return Array.isArray(value) ? [...new Set(value.filter((id): id is string => typeof id === "string"))] : [];
  } catch { return []; }
}

export function togglePin(ids: readonly string[], id: string): string[] {
  return ids.includes(id) ? ids.filter(pin => pin !== id) : [id, ...ids];
}

export type PinPosition = "before" | "after";
export type MovePin = (source: string, target: string, position: PinPosition) => void;

/** Move relative to a stable ID in the latest saved list, including hidden pins. */
export function movePin(ids: string[], source: string, target: string, position: PinPosition): string[] {
  const from = ids.indexOf(source);
  const anchor = ids.indexOf(target);
  if (from < 0 || anchor < 0 || source === target) return ids;
  const to = anchor + (position === "after" ? 1 : 0) - (from < anchor ? 1 : 0);
  if (from === to) return ids;
  const next = ids.slice();
  next.splice(from, 1);
  next.splice(to, 0, source);
  return next;
}
