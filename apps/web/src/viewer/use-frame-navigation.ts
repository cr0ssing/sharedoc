import { docHref, navigate } from "@/lib/router";
import type { PageInfo, PresenceState } from "@sharedoc/shared";
import { useRef, type RefObject } from "react";
import { toast } from "sonner";
import type { DocFrameHandle } from "./doc-frame";
import type { UnlockedMeta } from "./doc-viewer";
import { findPage, resolveDocLink } from "./links";
import type { PageInventory } from "./use-version-pages";

/** The version the route asks for, falling back to the latest. */
export function resolveVersion(meta: UnlockedMeta, routeVersion: number | null) {
  const version =
    routeVersion && meta.versions.some((v) => v.version === routeVersion) ? routeVersion : meta.version;
  return { viewVersion: version, readOnly: version !== meta.version };
}

/**
 * The page the route asks for within the viewed version's pages; its entry page when there is no such
 * page there (`missing` then names the page that was asked for).
 */
export function resolvePage(inventory: PageInventory, routePage: string | null) {
  if (!routePage || inventory.pages.some((p) => p.path === routePage))
    return { currentPage: routePage ?? inventory.entry, missing: null };
  return { currentPage: inventory.entry, missing: routePage };
}

/**
 * Moving around the document: page URLs, links clicked inside it (other pages, #fragments),
 * mirroring a followed peer, and restoring position once a newly loaded frame is ready.
 */
export function useFrameNavigation({
  docId,
  pages,
  entry,
  frame,
  currentPage,
  viewVersion,
  readOnly,
}: {
  docId: string;
  /** Pages and entry page of the version being viewed. */
  pages: PageInfo[];
  entry: string;
  frame: RefObject<DocFrameHandle | null>;
  currentPage: string;
  viewVersion: number;
  readOnly: boolean;
}) {
  /** A #fragment to scroll to once the next page has loaded. */
  const pendingHash = useRef<string | null>(null);
  const pageHref = (path: string, version: number | null) =>
    docHref(docId, { page: path === entry ? null : path, version });
  const goToPage = (path: string, opts: { replace?: boolean } = {}) =>
    navigate(pageHref(path, readOnly ? viewVersion : null), opts);

  return {
    pageHref,
    goToPage,
    /**
     * A link inside the document was clicked (untrusted: the document can post this too — the frame's
     * inbox lets through one per second). Only pages of this version are opened. `beforeLeave` runs
     * when it opens another page; a #fragment is scrolled to once that page has loaded.
     */
    followLink(href: string, beforeLeave: () => void) {
      const link = resolveDocLink(href, currentPage);
      if (!link) return;
      const isDir = link.path === "" || link.path.endsWith("/");
      // a directory without an index page → the entry page
      const target = findPage(pages, link.path) ?? (isDir ? pages.find((p) => p.path === entry) : undefined);
      if (!target) {
        toast.error("This link points to a file that is not part of the document", {
          id: "missing-link-target",
          description: link.path || "/",
        });
        return;
      }
      if (target.path === currentPage) {
        if (link.hash) frame.current?.scrollToHash(link.hash);
        return;
      }
      beforeLeave();
      pendingHash.current = link.hash || null;
      goToPage(target.path);
    },
    /** Show what a followed peer sees: their page, then their viewport. */
    mirror(state: PresenceState) {
      if (state.page && state.page !== currentPage && pages.some((p) => p.path === state.page)) {
        goToPage(state.page, { replace: true });
      } else if (state.viewport && state.page === currentPage) frame.current?.applyViewport(state.viewport);
    },
    /** The bridge in a newly loaded frame is ready. */
    frameReady(followState: PresenceState | null) {
      if (followState?.viewport && followState.page === currentPage)
        frame.current?.applyViewport(followState.viewport);
      if (pendingHash.current) frame.current?.scrollToHash(pendingHash.current);
      pendingHash.current = null;
      frame.current?.requestViewport();
    },
  };
}
