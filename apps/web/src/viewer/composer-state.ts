import { createStore } from "@/lib/store";

/** Ids of composers that currently hold unsent text — used to avoid auto-refreshing under the user's feet. */
export const dirtyComposers = createStore<ReadonlySet<string>>(new Set());

export function setComposerDirty(id: string, dirty: boolean) {
  dirtyComposers.set((prev) => {
    if (prev.has(id) === dirty) return prev;
    const next = new Set(prev);
    if (dirty) next.add(id);
    else next.delete(id);
    return next;
  });
}
