import { createStore, readJSON, useStore, writeJSON } from "./store";

/** Docs created in this browser, with their edit tokens (owner features). */
export interface OwnedDoc {
  id: string;
  editToken: string;
  title: string;
  createdAt: string;
  /** The account that uploaded it while logged in: it owns the doc already, so it is not offered it for import. */
  accountId?: string;
}

const KEY = "sharedoc:docs";

export const ownedStore = createStore<OwnedDoc[]>(
  readJSON<OwnedDoc[]>(KEY, []).filter((d) => d && d.id && d.editToken),
);

export function addOwnedDoc(doc: OwnedDoc) {
  ownedStore.set((prev) => {
    const next = [doc, ...prev.filter((d) => d.id !== doc.id)].slice(0, 100);
    writeJSON(KEY, next);
    return next;
  });
}

export function removeOwnedDoc(id: string) {
  ownedStore.set((prev) => {
    const next = prev.filter((d) => d.id !== id);
    writeJSON(KEY, next);
    return next;
  });
}

export function getEditToken(id: string) {
  return ownedStore.get().find((d) => d.id === id)?.editToken ?? null;
}

export function useOwnedDocs() {
  return useStore(ownedStore);
}
