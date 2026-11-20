import { DEFAULT_SOURCE_URL, type AboutResponse } from "@sharedoc/shared";
import { api } from "./api";
import { createStore, useStore } from "./store";

/** The operator of this instance and its source code; `imprint` is undefined while loading. */
export interface About {
  imprint: AboutResponse["imprint"] | undefined;
  sourceUrl: string;
}

const aboutStore = createStore<About>({ imprint: undefined, sourceUrl: DEFAULT_SOURCE_URL });
let requested = false;

function load() {
  if (requested) return;
  requested = true;
  api.about().then(
    (res) => aboutStore.set(res),
    // Show "not available" rather than loading forever; the upstream source link stays.
    () => aboutStore.set((prev) => ({ ...prev, imprint: null })),
  );
}

/** Loads `/api/about` once per page load, on first use. */
export function useAbout(): About {
  load();
  return useStore(aboutStore);
}
