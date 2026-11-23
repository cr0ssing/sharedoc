import { useEffect, useRef, useState } from "react";
import type { Rect } from "./annotate";

/** Hover this long over a highlight before its preview opens (intent, not a pass-by). */
export const PREVIEW_OPEN_MS = 350;
/** With a preview open, moving onto another highlight switches after this. */
export const PREVIEW_SWITCH_MS = 120;
/** Leaving the highlight (or the card) closes the preview after this, unless the pointer comes back. */
export const PREVIEW_CLOSE_MS = 300;

export interface PreviewState {
  /** Threads under the pointer, the hovered one first (already filtered to what the document shows). */
  ids: string[];
  index: number;
  /** The hovered / tapped part of the highlight, in document-area coordinates. */
  rect: Rect;
  /** Opened by a tap, or the user interacted with it: it stays until dismissed. */
  pinned: boolean;
}

/**
 * The thread preview's lifecycle: an intent delay before it opens on hover, a grace period so the
 * pointer can travel from the highlight into the card, pinning (by a tap or by using the card), and
 * closing.
 */
export function useThreadPreview() {
  const [state, setState] = useState<PreviewState | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const overCard = useRef(false);

  const cancel = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  };
  const later = (ms: number, fn: () => void) => {
    cancel();
    timer.current = setTimeout(() => {
      timer.current = null;
      fn();
    }, ms);
  };
  useEffect(() => cancel, []);

  const close = () => {
    cancel();
    overCard.current = false;
    setState(null);
  };

  // A pinned preview closes when the user turns to something else: a press outside it in the app, or
  // the focus moving into the document (a click there; taps there are reported by the bridge).
  const pinned = !!state?.pinned;
  useEffect(() => {
    if (!pinned) return;
    const down = (e: PointerEvent) => {
      const t = e.target as Element | null;
      if (!t?.closest?.("[data-thread-preview]")) setState(null);
    };
    const blur = () => setState(null);
    document.addEventListener("pointerdown", down, true);
    window.addEventListener("blur", blur);
    return () => {
      document.removeEventListener("pointerdown", down, true);
      window.removeEventListener("blur", blur);
    };
  }, [pinned]);

  return {
    state,
    close,
    /** The pointer is over highlight(s) `ids` (or over none: empty `ids` / no rect). */
    hover(ids: string[], rect: Rect | null) {
      if (state?.pinned) return;
      if (ids.length === 0 || !rect) {
        if (!state) cancel();
        else if (!overCard.current) later(PREVIEW_CLOSE_MS, close);
        return;
      }
      if (state && state.ids.join() === ids.join()) {
        cancel(); // back on the same highlight
        return;
      }
      later(state ? PREVIEW_SWITCH_MS : PREVIEW_OPEN_MS, () =>
        setState({ ids, index: 0, rect, pinned: false }),
      );
    },
    /** A tap on a highlight (no hover on touch screens): show the preview right away, pinned. */
    tap(ids: string[], rect: Rect) {
      cancel();
      setState({ ids, index: 0, rect, pinned: true });
    },
    setIndex(index: number) {
      setState((s) => (s ? { ...s, index } : s));
    },
    pin() {
      cancel();
      setState((s) => (s && !s.pinned ? { ...s, pinned: true } : s));
    },
    enterCard() {
      overCard.current = true;
      cancel();
    },
    leaveCard() {
      overCard.current = false;
      if (state && !state.pinned) later(PREVIEW_CLOSE_MS, close);
    },
  };
}
