import type { Author } from "@sharedoc/shared";
import { LIMITS } from "@sharedoc/shared";
import { getMe } from "./session";
import { createStore, readJSON, useStore, writeJSON } from "./store";

const KEY = "sharedoc:identity";

export interface Identity {
  /** Stable random client id (Author.id). */
  id: string;
  /** Chosen display name; null until the user picks one. */
  name: string | null;
  /** Stable "Guest <animal>" name used for presence before a name is chosen. */
  guestName: string;
}

const ANIMALS = [
  "fox",
  "otter",
  "lynx",
  "heron",
  "badger",
  "panda",
  "koala",
  "falcon",
  "orca",
  "bison",
  "gecko",
  "ibis",
  "yak",
  "marten",
  "puffin",
  "walrus",
  "llama",
  "wombat",
  "tapir",
  "egret",
];

function randomId() {
  return typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
}

function load(): Identity {
  const stored = readJSON<Partial<Identity>>(KEY, {});
  const id = typeof stored.id === "string" && stored.id.length >= 8 ? stored.id : randomId();
  const animal = ANIMALS[crypto.getRandomValues(new Uint32Array(1))[0]! % ANIMALS.length]!;
  const identity: Identity = {
    id,
    name:
      typeof stored.name === "string" && stored.name.trim()
        ? stored.name.trim().slice(0, LIMITS.maxNameLength)
        : null,
    guestName:
      typeof stored.guestName === "string" && stored.guestName ? stored.guestName : `Guest ${animal}`,
  };
  writeJSON(KEY, identity);
  return identity;
}

export const identityStore = createStore<Identity>(load());

export function setDisplayName(name: string) {
  const clean = name.trim().slice(0, LIMITS.maxNameLength);
  if (!clean) return;
  identityStore.set((prev) => {
    const next = { ...prev, name: clean };
    writeJSON(KEY, next);
    return next;
  });
}

export function useIdentity() {
  return useStore(identityStore);
}

export function displayName(identity: Identity) {
  return identity.name ?? identity.guestName;
}

/**
 * The author sent with comments. Logged in, the name is the account's (the server forces it anyway and
 * adds `account`); the client id stays, so comments made before logging in remain this browser's.
 */
export function authorOf(identity: Identity): Author {
  const me = getMe();
  return {
    id: identity.id,
    name: me ? me.name.slice(0, LIMITS.maxNameLength) : displayName(identity),
    kind: "human",
  };
}

// ── "Ask for a name before the first comment" ─────────────────────────────────

type NameRequest = { resolve: (ok: boolean) => void } | null;
export const nameRequestStore = createStore<NameRequest>(null);

/** Resolves true once the user has a chosen name (opening the name dialog if needed). */
export function ensureName(): Promise<boolean> {
  // Logged in: the account's name is used; there is nothing to choose.
  if (identityStore.get().name || getMe()) return Promise.resolve(true);
  return new Promise((resolve) => {
    nameRequestStore.get()?.resolve(false);
    nameRequestStore.set({ resolve });
  });
}

export function finishNameRequest(ok: boolean) {
  const req = nameRequestStore.get();
  nameRequestStore.set(null);
  req?.resolve(ok);
}

/** Open the name dialog explicitly (rename). */
export function requestRename() {
  nameRequestStore.set({ resolve: () => {} });
}
