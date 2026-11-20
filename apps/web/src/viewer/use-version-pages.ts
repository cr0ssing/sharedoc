import { api, errorMessage } from "@/lib/api";
import type { PageInfo } from "@sharedoc/shared";
import { useEffect, useState } from "react";
import type { UnlockedMeta } from "./doc-viewer";
import { resolvePage } from "./use-frame-navigation";

export interface PageInventory {
  version: number;
  entry: string;
  pages: PageInfo[];
}

type Loaded = { version: number; inventory: PageInventory | null; error: string | null };

/**
 * The pages (and entry page) of the version being viewed. The latest version's are in `meta`; an old
 * version can have other pages, so they are fetched (`GET /api/docs/:id?version=n`). Null while loading.
 */
function useVersionPages(meta: UnlockedMeta, version: number) {
  const latest = version === meta.version;
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [reloads, setReloads] = useState(0);

  useEffect(() => {
    if (latest) return;
    let cancelled = false;
    api.getMeta(meta.id, version).then(
      (m) => {
        if (cancelled) return;
        if (m.locked) setLoaded({ version, inventory: null, error: "This document is locked." });
        else setLoaded({ version, inventory: { version, entry: m.entry, pages: m.pages }, error: null });
      },
      (err: unknown) => {
        if (!cancelled) setLoaded({ version, inventory: null, error: errorMessage(err) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [latest, meta.id, version, reloads]);

  if (latest) {
    const inventory: PageInventory = { version, entry: meta.entry, pages: meta.pages };
    return { inventory, error: null, reload: () => {} };
  }
  const current = loaded?.version === version ? loaded : null;
  return {
    inventory: current?.inventory ?? null,
    error: current?.error ?? null,
    reload: () => setReloads((n) => n + 1),
  };
}

/**
 * The page being viewed and the page list it belongs to: `viewMeta` is `meta` with `pages` / `entry`
 * of the viewed version. `missing` names a requested page that version does not have (its entry page
 * is shown instead). `pagePath` is the page to load — null while an old version's page list loads.
 */
export function useViewedPage(meta: UnlockedMeta, routePage: string | null, version: number) {
  const { inventory, error, reload } = useVersionPages(meta, version);
  if (!inventory) {
    return {
      pagePath: null,
      currentPage: routePage ?? meta.entry,
      missing: null,
      viewMeta: meta,
      error,
      reload,
    };
  }
  const { currentPage, missing } = resolvePage(inventory, routePage);
  const viewMeta: UnlockedMeta = { ...meta, pages: inventory.pages, entry: inventory.entry };
  return { pagePath: currentPage, currentPage, missing, viewMeta, error, reload };
}
