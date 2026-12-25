/** Keep the last request until the WebUI subscribes. Quick Notes also uses
 * null for an ordinary shortcut/tray reveal, so only undefined means empty. */
export function createDocumentLinkInbox<T extends string | null = string>() {
  let pending: T | undefined;
  const listeners = new Set<(id: T) => void>();
  return {
    receive(id: T): void {
      if (listeners.size === 0) pending = id;
      else for (const listener of listeners) listener(id);
    },
    subscribe(listener: (id: T) => void): () => void {
      listeners.add(listener);
      if (pending !== undefined) {
        const id = pending;
        pending = undefined;
        listener(id);
      }
      return () => { listeners.delete(listener); };
    },
  };
}
