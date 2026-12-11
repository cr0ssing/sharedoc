import { DEFAULT_SOURCE_URL, type AboutAuth, type AboutResponse } from "@sharedoc/shared";
import { api } from "./api";
import { createStore, useStore } from "./store";

/**
 * The operator of this instance, its source code and its login providers; `imprint` and `auth` are
 * undefined while loading. `auth: null` = login is off (nothing account-related is shown).
 */
export interface About {
  imprint: AboutResponse["imprint"] | undefined;
  sourceUrl: string;
  auth: AboutAuth | null | undefined;
  /** The MCP endpoints (null: MCP is off on this server; undefined while loading). */
  mcp: AboutResponse["mcp"] | undefined;
}

export const aboutStore = createStore<About>({
  imprint: undefined,
  sourceUrl: DEFAULT_SOURCE_URL,
  auth: undefined,
  mcp: undefined,
});
let requested = false;

function load() {
  if (requested) return;
  requested = true;
  api.about().then(
    // Servers from before accounts send no `auth`: login is off there.
    (res) => aboutStore.set({ ...res, auth: res.auth ?? null, mcp: res.mcp ?? null }),
    // Show "not available" rather than loading forever; the upstream source link stays.
    () => aboutStore.set((prev) => ({ ...prev, imprint: null, auth: null, mcp: null })),
  );
}

/** Loads `/api/about` once per page load (on first use, or right away from the session store). */
export function loadAbout() {
  load();
}

/** Loads `/api/about` once per page load, on first use. */
export function useAbout(): About {
  load();
  return useStore(aboutStore);
}
