import { api, ApiRequestError, errorMessage } from "@/lib/api";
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
export function useDocPage(docId: string, path: string, version: number, onGone: (why: GoneReason) => void) {
  const pageKey = `${version}:${path}`;
  const [page, setPage] = useState<PageState>({ key: "", content: null, error: null, seq: 0 });
  const [reloads, setReloads] = useState(0);

  const onError = useEffectEvent((err: unknown, key: string) => {
    if (err instanceof ApiRequestError && err.code === "locked") onGone("locked");
    else if (err instanceof ApiRequestError && err.status === 404 && err.code !== "page-not-found")
      onGone("not-found");
    else setPage((p) => ({ key, content: null, error: errorMessage(err), seq: p.seq }));
  });

  useEffect(() => {
    let cancelled = false;
    api.getPage(docId, path, version).then(
      (content) => {
        if (!cancelled) setPage((p) => ({ key: pageKey, content, error: null, seq: p.seq + 1 }));
      },
      (err: unknown) => {
        if (!cancelled) onError(err, pageKey);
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
