import { createStore, type Store } from "@/lib/store";
import { createContext } from "react";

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

/**
 * Unsent composer text, kept above the comments panel (which unmounts when the mobile drawer closes)
 * so closing it never loses a draft. Keys: `new` (the anchored new-thread composer — the text follows
 * the composer to a re-selected anchor), `general`, `reply:<threadId>`. A draft is cleared when it is
 * sent or explicitly discarded (Cancel / Escape in the composer).
 */
export type Drafts = Store<ReadonlyMap<string, string>>;

export const DraftsContext = createContext<Drafts | null>(null);

export function createDrafts(): Drafts {
  return createStore<ReadonlyMap<string, string>>(new Map());
}

export function setDraft(drafts: Drafts, key: string, text: string) {
  drafts.set((prev) => {
    if ((prev.get(key) ?? "") === text) return prev;
    const next = new Map(prev);
    if (text) next.set(key, text);
    else next.delete(key);
    return next;
  });
}

/** Whether the draft under `key` holds text. */
export function hasDraft(drafts: Drafts | null, key: string) {
  return !!drafts?.get().get(key)?.trim();
}
