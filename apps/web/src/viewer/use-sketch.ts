import type { PostPicture } from "./use-composer-picture";
import type { BridgeMessage } from "@/bridge/protocol";
import type { DrawingAnchor } from "@sharedoc/shared";
import { useEffect, useRef, useState, type RefObject } from "react";
import { toast } from "sonner";
import { nextSketch, type SketchDraft } from "./annotate";
import type { DocFrameHandle } from "./doc-frame";
import { postCompletion, RestoreTracker, type PostStart } from "./restore-tracker";

type DraftData = Extract<BridgeMessage, { type: "draft" }>["data"];

const tellLost = () =>
  toast("Your sketch could not be put back", {
    id: "sketch-lost",
    description: "The part of the page it was drawn on is gone in this version.",
  });

/** A post in flight: the page and frame instance it started on, and what it submitted. */
type PendingPost = PostStart;

/**
 * The unsent sketch. The bridge owns and draws it; the app mirrors it from `draft` messages
 * (untrusted: they only ever change what is shown, never what the user typed), keeps unsent sketches
 * per page of the latest version (a page change or an old version reloads the frame; the sketch comes
 * back with `setDraft` when its page is shown again), and posts it: exactly the anchor the app shows,
 * locked in its frame while the post is in flight.
 *
 * Frame instances are identified by `frameKey` (one per mounted document frame, from its mount). A
 * post remembers the instance and the sketch it submitted: on success it clears the sketch only in
 * that instance and only if it still shows that sketch; while it is pending, the page's kept sketch
 * is not restored into another instance (it comes back only if the post fails).
 */
export function useSketch({
  frame,
  frameKey,
  currentPage,
  readOnly,
  createThread,
  onPosted,
  onEmptied,
}: {
  frame: RefObject<DocFrameHandle | null>;
  /** Identity of the mounted document frame (changes with every new frame). */
  frameKey: string;
  currentPage: string;
  /** An old version: no sketching, nothing restored (kept sketches wait for the latest version). */
  readOnly: boolean;
  createThread: (
    body: string,
    anchor: DrawingAnchor,
    picture: PostPicture,
    images: Blob[],
  ) => Promise<boolean>;
  /**
   * The sketch was posted or discarded. `here`: the user is still where it started (same page and
   * frame instance), so the interaction may end there (composer, tool).
   */
  onPosted: (here: boolean) => void;
  /** The frame reports no ink any more (a composer on it may have to say so). */
  onEmptied: () => void;
}) {
  const [mirror, setMirror] = useState<SketchDraft | null>(null);
  const mirrorJson = useRef<string | null>(null);
  /** A `setDraft` is out and its `restored` answer pending: the sketch cannot be posted meanwhile. */
  const [restoring, setRestoring] = useState(false);
  const [restores] = useState(() => new RestoreTracker());
  /** The post in flight (null: none); its frame key is state too (the lock depends on it). */
  const pendingPost = useRef<PendingPost | null>(null);
  const [postingKey, setPostingKey] = useState<string | null>(null);
  /** Unsent sketches per page (latest version only). */
  const kept = useRef(new Map<string, DrawingAnchor>());
  /** The page (and whether it was the latest version) the frame showed before the current one. */
  const lastView = useRef<{ page: string; latest: boolean } | null>(null);
  const toldKept = useRef(false);
  /** Where the user is now, for callbacks that run later (posts, toasts). */
  const here = useRef({ page: currentPage, readOnly, frameKey });

  const cancelRestore = () => {
    restores.cancel();
    setRestoring(false);
  };

  useEffect(() => {
    here.current = { page: currentPage, readOnly, frameKey };
  }, [currentPage, readOnly, frameKey]);
  // a replaced or unmounted frame takes its pending restore (and its timer) with it
  useEffect(() => () => restores.frameGone(frameKey), [restores, frameKey]);

  const command = (cmd: "undo" | "redo" | "clear") => {
    if (!frame.current) return false;
    frame.current.drawCommand(cmd);
    return true;
  };

  const restore = (anchor: DrawingAnchor) => {
    const req = restores.start(anchor.page, here.current.frameKey, (timedOut) => {
      // no answer: let the user go on (the sketch stays kept for the page)
      setRestoring(false);
      if (here.current.frameKey === timedOut.frameKey) tellLost();
    });
    setRestoring(true);
    frame.current?.setDraft(anchor, req.id);
  };

  const posting = postingKey !== null;

  return {
    /** The mirrored sketch (null: no ink and no history). */
    mirror,
    /** The ink of the sketch (null when it is empty). */
    ink: mirror?.anchor ?? null,
    restoring,
    /** A sketch is being posted (from any page). */
    posting,
    /** The mounted frame's sketch is being posted: the frame must refuse every change to it. */
    locked: posting && postingKey === frameKey,
    /** Unsent ink exists (on this page or kept on another): don't swap the document under it. */
    unsent: () => !!mirror?.anchor || kept.current.size > 0,
    command,

    /** A `draft` message from the current frame. Reports naming another page are ignored. */
    onDraft(data: DraftData) {
      if (readOnly) return;
      if (data.anchor && data.anchor.page !== currentPage) return;
      if (data.region && data.region.page !== currentPage) return;
      const page = currentPage;
      if (data.anchor) kept.current.set(page, data.anchor);
      // while a restore is pending, only its `restored` answer decides about the kept sketch
      else if (!restores.busy) kept.current.delete(page);
      mirrorJson.current = data.anchor ? JSON.stringify(data.anchor) : null;
      setMirror((prev) => nextSketch(prev, data));
      if (!data.anchor) onEmptied();
    },

    /** The answer to `setDraft`: only the reply to the pending request counts. */
    onRestored(ok: boolean, id: string | undefined) {
      const req = restores.answer(id, frameKey);
      if (!req) return;
      setRestoring(false);
      if (!ok) {
        tellLost();
        kept.current.delete(req.page);
      }
    },

    /** A new frame is ready (page, version, reload): restore this page's sketch, if any. */
    onFrameReady() {
      cancelRestore();
      setMirror(null);
      mirrorJson.current = null;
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
      // a sketch whose post is still in flight stays out (it comes back only if the post fails)
      const held = pendingPost.current?.page === currentPage;
      const anchor = latest && !held ? kept.current.get(currentPage) : undefined;
      if (anchor) restore(anchor);
      else if (!readOnly) onEmptied();
    },

    /**
     * Post `anchor` (the one the app shows) with `body`. The sketch is locked in its frame meanwhile.
     * On success it is cleared only in the frame instance it started on, if that still shows it; on
     * failure a held-back copy is restored where the user is now.
     */
    async post(body: string, anchor: DrawingAnchor, picture: PostPicture = null, images: Blob[] = []) {
      if (readOnly || restoring || posting) return false;
      const start: PendingPost = {
        page: anchor.page,
        frameKey: here.current.frameKey,
        json: JSON.stringify(anchor),
      };
      pendingPost.current = start;
      setPostingKey(start.frameKey);
      const ok = await createThread(body, anchor, picture, images).catch(() => false);
      pendingPost.current = null;
      setPostingKey(null);
      const done = postCompletion(ok, start, here.current, mirrorJson.current);
      if (!ok) {
        // held back while the post was pending: put it back where the user is now
        const back = kept.current.get(start.page);
        if (done.restore && back) restore(back);
        return false;
      }
      kept.current.delete(start.page);
      if (done.clear) {
        command("clear");
        setMirror(null);
        mirrorJson.current = null;
      }
      onPosted(done.here);
      return true;
    },

    /** Throw the sketch away; a toast offers it back (on its own page). */
    discard() {
      const anchor = mirror?.anchor;
      const page = anchor?.page ?? currentPage;
      command("clear");
      kept.current.delete(page);
      setMirror(null);
      mirrorJson.current = null;
      onPosted(true);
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
