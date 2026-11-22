import type { BridgeMessage } from "@/bridge/protocol";
import type { DrawingAnchor } from "@sharedoc/shared";
import { useEffect, useRef, useState, type RefObject } from "react";
import { toast } from "sonner";
import { nextSketch, type SketchDraft } from "./annotate";
import type { DocFrameHandle } from "./doc-frame";

type DraftData = Extract<BridgeMessage, { type: "draft" }>["data"];

/** A frame that never answers `setDraft` does not block posting longer than this. */
export const RESTORE_TIMEOUT_MS = 5_000;

const tellLost = () =>
  toast("Your sketch could not be put back", {
    id: "sketch-lost",
    description: "The part of the page it was drawn on is gone in this version.",
  });

/**
 * The unsent sketch. The bridge owns and draws it; the app mirrors it from `draft` messages
 * (untrusted: they only ever change what is shown, never what the user typed), keeps unsent sketches
 * per page of the latest version (a page change or an old version reloads the frame; the sketch comes
 * back with `setDraft` when its page is shown again), and posts it: exactly the anchor the app shows,
 * with the sketch locked in its frame while the post is in flight.
 *
 * Frame instances: every `ready` of the document frame starts a new one (`frameGen`). A post
 * remembers the instance it started on; its completion clears the sketch there only if that instance
 * is still the mounted one (else it just forgets the page's kept sketch).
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
  /** A `setDraft` is out and its `restored` answer pending: the sketch cannot be posted meanwhile. */
  const [restoring, setRestoring] = useState(false);
  const restoreTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** The document frame instance (bumped on every `ready`). */
  const [frameGen, setFrameGen] = useState(0);
  const frameGenRef = useRef(0);
  /** The frame instance a post in flight started on (null: none). */
  const [postingGen, setPostingGen] = useState<number | null>(null);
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
  useEffect(() => () => clearTimeout(restoreTimer.current), []);

  const command = (cmd: "undo" | "redo" | "clear") => {
    if (!frame.current) return false;
    frame.current.drawCommand(cmd);
    return true;
  };

  const restore = (anchor: DrawingAnchor) => {
    clearTimeout(restoreTimer.current);
    setRestoring(true);
    frame.current?.setDraft(anchor);
    restoreTimer.current = setTimeout(() => {
      // no answer: let the user go on (the sketch stays kept for the page)
      setRestoring(false);
      tellLost();
    }, RESTORE_TIMEOUT_MS);
  };

  const posting = postingGen !== null;

  return {
    /** The mirrored sketch (null: no ink and no history). */
    mirror,
    /** The ink of the sketch (null when it is empty). */
    ink: mirror?.anchor ?? null,
    restoring,
    /** A sketch is being posted (from any page). */
    posting,
    /** The mounted frame's sketch is being posted: the frame must refuse every change to it. */
    locked: posting && postingGen === frameGen,
    /** Unsent ink exists (on this page or kept on another): don't swap the document under it. */
    unsent: () => !!mirror?.anchor || kept.current.size > 0,
    command,

    /** A `draft` message from the current frame. Reports about another page are ignored. */
    onDraft(data: DraftData) {
      if (readOnly) return;
      if (data.anchor && data.anchor.page !== currentPage) return;
      const page = currentPage;
      if (data.anchor) kept.current.set(page, data.anchor);
      // while a restore is pending, only its `restored` answer decides about the kept sketch
      else if (!restoring) kept.current.delete(page);
      setMirror((prev) => nextSketch(prev, data));
      if (!data.anchor) onEmptied();
    },

    /** The answer to `setDraft`. */
    onRestored(ok: boolean) {
      if (!restoring) return;
      clearTimeout(restoreTimer.current);
      setRestoring(false);
      if (!ok) {
        tellLost();
        kept.current.delete(currentPage);
      }
    },

    /** A new frame is ready (page, version, reload): restore this page's sketch, if any. */
    onFrameReady() {
      frameGenRef.current = frameGenRef.current + 1;
      setFrameGen(frameGenRef.current);
      clearTimeout(restoreTimer.current);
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

    /**
     * Post `anchor` (the one the app shows) with `body`. The sketch is locked in its frame meanwhile;
     * when the post succeeds it is cleared there only if that frame instance is still mounted.
     */
    async post(body: string, anchor: DrawingAnchor) {
      if (readOnly || restoring || posting) return false;
      const page = anchor.page;
      const gen = frameGenRef.current;
      setPostingGen(gen);
      const ok = await createThread(body, anchor).catch(() => false);
      setPostingGen(null);
      if (!ok) return false;
      kept.current.delete(page);
      if (frameGenRef.current === gen) {
        command("clear");
        setMirror(null);
      }
      onPosted();
      return true;
    },

    /** Throw the sketch away; a toast offers it back (on its own page). */
    discard() {
      const anchor = mirror?.anchor;
      const page = anchor?.page ?? currentPage;
      command("clear");
      kept.current.delete(page);
      setMirror(null);
      onPosted();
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
