import type { BridgeMessage } from "@/bridge/protocol";
import { withBusy } from "@/lib/utils";
import type { DrawingAnchor } from "@sharedoc/shared";
import { useEffect, useRef, useState, type RefObject } from "react";
import { toast } from "sonner";
import { nextSketch, type SketchDraft } from "./annotate";
import type { DocFrameHandle } from "./doc-frame";

type DraftData = Extract<BridgeMessage, { type: "draft" }>["data"];

/**
 * The unsent sketch. The bridge owns and draws it; the app mirrors it from `draft` messages
 * (untrusted: they only ever change what is shown, never what the user typed), keeps unsent sketches
 * per page of the latest version (a page change or an old version reloads the frame; the sketch comes
 * back with `setDraft` when its page is shown again), and posts it: exactly the anchor the app shows,
 * with no ink accepted while the post is in flight.
 */
export function useSketch({
  frame,
  currentPage,
  readOnly,
  createThread,
  onPosted,
  onEmptied,
}: {
  frame: RefObject<DocFrameHandle | null>;
  currentPage: string;
  /** An old version: no sketching, nothing restored (kept sketches wait for the latest version). */
  readOnly: boolean;
  createThread: (body: string, anchor: DrawingAnchor) => Promise<boolean>;
  /** The sketch was posted or discarded (back to reading). */
  onPosted: () => void;
  /** The frame reports no ink any more (a composer on it may have to say so). */
  onEmptied: () => void;
}) {
  const [mirror, setMirror] = useState<SketchDraft | null>(null);
  /** A `setDraft` is out and its answer pending: the sketch cannot be posted meanwhile. */
  const [restoring, setRestoring] = useState(false);
  const [posting, setPosting] = useState(false);
  /** Unsent sketches per page (latest version only). */
  const kept = useRef(new Map<string, DrawingAnchor>());
  /** The page (and whether it was the latest version) the frame showed before the current one. */
  const lastView = useRef<{ page: string; latest: boolean } | null>(null);
  const toldKept = useRef(false);
  /** Where the user is now, for callbacks that run later (toasts). */
  const here = useRef({ page: currentPage, readOnly });
  useEffect(() => {
    here.current = { page: currentPage, readOnly };
  }, [currentPage, readOnly]);

  const command = (cmd: "undo" | "redo" | "clear") => {
    if (!frame.current) return false;
    frame.current.drawCommand(cmd);
    return true;
  };

  const restore = (anchor: DrawingAnchor) => {
    setRestoring(true);
    frame.current?.setDraft(anchor);
  };

  /** Clear the sketch of the current page everywhere (after posting it, or discarding). */
  const finish = (page: string) => {
    command("clear");
    kept.current.delete(page);
    setMirror(null);
    onPosted();
  };

  return {
    /** The mirrored sketch (null: no ink and no history). */
    mirror,
    /** The ink of the sketch (null when it is empty). */
    ink: mirror?.anchor ?? null,
    restoring,
    posting,
    /** Unsent ink exists (on this page or kept on another): don't swap the document under it. */
    unsent: () => !!mirror?.anchor || kept.current.size > 0,
    command,

    /** A `draft` message from the current frame. */
    onDraft(data: DraftData) {
      if (readOnly) return;
      const wasRestoring = restoring;
      setRestoring(false);
      const page = data.anchor?.page ?? currentPage;
      if (data.anchor) kept.current.set(page, data.anchor);
      else {
        if (wasRestoring && kept.current.has(page))
          toast("Your sketch could not be put back", {
            id: "sketch-lost",
            description: "The part of the page it was drawn on is gone in this version.",
          });
        kept.current.delete(page);
      }
      setMirror((prev) => nextSketch(prev, data));
      if (!data.anchor) onEmptied();
    },

    /** A new frame is ready (page, version, reload): restore this page's sketch, if any. */
    onFrameReady() {
      setMirror(null);
      setRestoring(false);
      const prev = lastView.current;
      const latest = !readOnly;
      lastView.current = { page: currentPage, latest };
      if (prev?.latest && kept.current.has(prev.page) && (prev.page !== currentPage || !latest)) {
        if (!toldKept.current)
          toast("Your sketch is kept", {
            id: "sketch-kept",
            description: `It is waiting on ${prev.page} and comes back when you open that page${latest ? "" : " in the latest version"}.`,
          });
        toldKept.current = true;
      }
      const anchor = latest ? kept.current.get(currentPage) : undefined;
      if (anchor) restore(anchor);
      else if (!readOnly) onEmptied();
    },

    /** Post `anchor` (the one the app shows) with `body`; no ink is accepted meanwhile. */
    async post(body: string, anchor: DrawingAnchor) {
      if (readOnly || restoring || posting) return false;
      const page = anchor.page;
      const ok = await withBusy(setPosting, () => createThread(body, anchor));
      if (ok) finish(page);
      return ok;
    },

    /** Throw the sketch away; a toast offers it back (on its own page). */
    discard() {
      const anchor = mirror?.anchor;
      const page = anchor?.page ?? currentPage;
      finish(page);
      if (!anchor) return;
      toast("Sketch discarded", {
        id: "sketch-discarded",
        duration: 10_000,
        action: {
          label: "Undo",
          onClick: () => {
            const now = here.current;
            if (now.page === page && !now.readOnly && frame.current) restore(anchor);
            else kept.current.set(page, anchor);
          },
        },
      });
    },
  };
}
