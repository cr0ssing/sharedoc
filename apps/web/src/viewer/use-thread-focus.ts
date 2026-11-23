import type { CommentThread } from "@sharedoc/shared";
import { useRef, useState, type RefObject } from "react";
import type { DocFrameHandle } from "./doc-frame";
import { matchesFilter, type AnchorResults, type ThreadFilter, type ThreadPlacement } from "./thread-groups";

/**
 * Which thread is selected, the sidebar filter, and getting a thread on screen: scrolling the
 * document to its anchor (also after switching to its page) or the sidebar to its card.
 */
export function useThreadFocus({
  threads,
  frame,
  frameKey,
  showSidebar,
  showDocument,
  openPage,
}: {
  threads: CommentThread[] | null;
  frame: RefObject<DocFrameHandle | null>;
  /** The loaded document instance; anchor results of other instances are ignored. */
  frameKey: string;
  showSidebar: () => void;
  /** Make the document visible (close a drawer, stop following). */
  showDocument: () => void;
  openPage: (path: string) => void;
}) {
  const [filter, setFilter] = useState<ThreadFilter>("open");
  const [activeId, setActiveId] = useState<string | null>(null);
  const [anchorState, setAnchorState] = useState<{ key: string; results: AnchorResults } | null>(null);
  const pendingScroll = useRef<string | null>(null);

  const openPageForThread = (path: string, threadId: string) => {
    showDocument();
    setActiveId(threadId);
    pendingScroll.current = threadId;
    openPage(path);
  };

  return {
    filter,
    setFilter,
    activeId,
    anchorResults: anchorState?.key === frameKey ? anchorState.results : null,
    openPageForThread,
    /** Selected in the sidebar. */
    activate(t: CommentThread, placement: ThreadPlacement) {
      setActiveId(t.id);
      if (placement === "page") {
        showDocument();
        frame.current?.scrollToThread(t.id);
      } else if (placement === "other-page" && t.anchor) {
        openPageForThread(t.anchor.page, t.id);
      }
    },
    /** Selected in the document (a highlight or pin was clicked): show its card. */
    focus(id: string) {
      const t = threads?.find((x) => x.id === id);
      if (!t) return;
      setActiveId(id);
      if (!matchesFilter(t, filter)) setFilter("all");
      showSidebar();
      requestAnimationFrame(() => {
        setTimeout(() => {
          document.getElementById(`thread-${id}`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
        }, 60);
      });
    },
    /** The bridge resolved the anchors of the current page. */
    anchorsResolved(list: { id: string; ok: boolean; top: number; heading: number }[]) {
      const results: AnchorResults = new Map(
        list.map((r) => [r.id, { ok: r.ok, top: r.top, heading: r.heading }]),
      );
      setAnchorState({ key: frameKey, results });
      const pending = pendingScroll.current;
      if (pending && results.get(pending)?.ok) {
        pendingScroll.current = null;
        frame.current?.scrollToThread(pending);
      }
    },
    created(id: string) {
      setActiveId(id);
      setFilter((f) => (f === "resolved" ? "open" : f));
    },
    resolved(id: string) {
      setActiveId((a) => (a === id ? null : a));
    },
  };
}
