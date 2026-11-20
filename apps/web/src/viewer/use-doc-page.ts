import { hasBridgeMarker } from "@/bridge/frame-html";
import { api, ApiRequestError, errorMessage } from "@/lib/api";
import { settle } from "@/lib/utils";
import type { PageContent } from "@sharedoc/shared";
import { useEffect, useEffectEvent, useState } from "react";
import type { GoneReason } from "./doc-viewer";

interface PageState {
  key: string;
  content: PageContent | null;
  error: string | null;
  /** Bumped on every successful load: part of the frame key, so a reload remounts the iframe. */
  seq: number;
}

/**
 * Loads the HTML of one page of one version. State is only set from the request's callbacks;
 * results of superseded requests are ignored.
 */
export function useDocPage(
  docId: string,
  /** null: not known yet (the version's page list is still loading) — nothing is fetched. */
  path: string | null,
  version: number,
  onGone: (why: GoneReason) => void,
) {
  const pageKey = `${version}:${path}`;
  const [page, setPage] = useState<PageState>({ key: "", content: null, error: null, seq: 0 });
  const [reloads, setReloads] = useState(0);

  const onError = useEffectEvent(async (err: unknown, key: string, isCurrent: () => boolean) => {
    if (err instanceof ApiRequestError && err.code === "locked") return onGone("locked");
    let message = errorMessage(err);
    if (err instanceof ApiRequestError && err.status === 404) {
      // A 404 for the page — or for the whole document? Only the latter leaves the workspace.
      const meta = await settle(api.getMeta(docId));
      if (!meta.ok && meta.error instanceof ApiRequestError && meta.error.status === 404)
        return onGone("not-found");
      message = `${path} does not exist in version ${version} of this document.`;
    }
    if (isCurrent()) setPage((p) => ({ key, content: null, error: message, seq: p.seq }));
  });

  useEffect(() => {
    if (path === null) return;
    let cancelled = false;
    api.getPage(docId, path, version).then(
      (content) => {
        if (cancelled) return;
        if (!hasBridgeMarker(content)) {
          setPage((p) => ({
            key: pageKey,
            content: null,
            error: "The server sent an unusable page.",
            seq: p.seq,
          }));
          return;
        }
        setPage((p) => ({ key: pageKey, content, error: null, seq: p.seq + 1 }));
      },
      (err: unknown) => {
        if (!cancelled) void onError(err, pageKey, () => !cancelled);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [docId, path, version, pageKey, reloads]);

  const current = page.key === pageKey;
  return {
    content: current ? page.content : null,
    error: current ? page.error : null,
    /** Identifies one loaded document instance (page, version, load). */
    frameKey: `${pageKey}:${page.seq}`,
    reload: () => setReloads((n) => n + 1),
  };
}
