import { docHref, navigate } from "@/lib/router";
import type { PresenceState } from "@sharedoc/shared";
import { useRef, type RefObject } from "react";
import { toast } from "sonner";
import type { DocFrameHandle } from "./doc-frame";
import type { UnlockedMeta } from "./doc-viewer";
import { findPage, resolveDocLink } from "./links";

/** The page and version the route asks for, falling back to the entry page / latest version. */
export function resolveView(meta: UnlockedMeta, routePage: string | null, routeVersion: number | null) {
  const page = routePage && meta.pages.some((p) => p.path === routePage) ? routePage : meta.entry;
  const version =
    routeVersion && meta.versions.some((v) => v.version === routeVersion) ? routeVersion : meta.version;
  return { currentPage: page, viewVersion: version, readOnly: version !== meta.version };
}

/**
 * Moving around the document: page URLs, links clicked inside it (other pages, #fragments),
 * mirroring a followed peer, and restoring position once a newly loaded frame is ready.
 */
export function useFrameNavigation({
  meta,
  frame,
  currentPage,
  viewVersion,
  readOnly,
}: {
  meta: UnlockedMeta;
  frame: RefObject<DocFrameHandle | null>;
  currentPage: string;
  viewVersion: number;
  readOnly: boolean;
}) {
  /** A #fragment to scroll to once the next page has loaded. */
  const pendingHash = useRef<string | null>(null);
  const pageHref = (path: string, version: number | null) =>
    docHref(meta.id, { page: path === meta.entry ? null : path, version });
  const goToPage = (path: string, opts: { replace?: boolean } = {}) =>
    navigate(pageHref(path, readOnly ? viewVersion : null), opts);

  return {
    pageHref,
    goToPage,
    /** A link inside the document was clicked. `beforeLeave` runs when it opens another page. */
    followLink(href: string, beforeLeave: () => void) {
      const link = resolveDocLink(href, currentPage);
      if (!link) return;
      if (!link.path || link.path === currentPage) {
        if (link.hash) frame.current?.scrollToHash(link.hash);
        return;
      }
      const target = findPage(meta.pages, link.path);
      if (!target) {
        toast.error("This link points to a file that is not part of the document", {
          description: link.path,
        });
        return;
      }
      beforeLeave();
      pendingHash.current = link.hash || null;
      goToPage(target.path);
    },
    /** Show what a followed peer sees: their page, then their viewport. */
    mirror(state: PresenceState) {
      if (state.page && state.page !== currentPage && meta.pages.some((p) => p.path === state.page)) {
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
