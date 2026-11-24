import { useEffect, useRef, useState, type FocusEvent, type PointerEvent } from "react";

/** How long the bottom bar stays after the pointer left it: a mouse, or a finger / pen (lifted). */
const HIDE_AFTER_MS = { mouse: 700, touch: 4_000 };

/** What gets the keyboard focus after entering (the Exit button) / leaving (the top bar's trigger). */
const EXIT_SELECTOR = '[data-testid="exit-fullscreen"]';
const TRIGGER_SELECTOR = "[data-fullscreen-trigger]";

/** Whether the focused element shows a keyboard focus ring (the action came from the keyboard). */
function keyboardFocused() {
  return document.activeElement?.matches(":focus-visible") ?? false;
}

/**
 * Focus `selector` once the new layout is in (after a closing menu has put the focus back on its
 * trigger, which the layout change removes).
 */
function focusSoon(selector: string) {
  setTimeout(() => requestAnimationFrame(() => document.querySelector<HTMLElement>(selector)?.focus()));
}

/**
 * Switch fullscreen with `apply`. From the keyboard the focus moves along: into the bottom bar's
 * Exit button on entering, back to the top bar's trigger on leaving (the activated control is gone).
 */
export function switchFullscreen(on: boolean, apply: () => void) {
  const keyboard = keyboardFocused();
  apply();
  if (keyboard) focusSoon(on ? EXIT_SELECTOR : TRIGGER_SELECTOR);
}

export type BottomDockState = ReturnType<typeof useBottomDock>;

/**
 * Visibility of the floating bars at the bottom of the document area. With `autoHide` (fullscreen)
 * they are hidden until the pointer reaches the bottom edge (a thin strip over the document: the
 * document's own pointer events stay in its frame) or a finger touches it, or the keyboard focuses
 * them; they stay while `keepOpen` (a drawing tool in use).
 */
export function useBottomDock(autoHide: boolean, keepOpen: boolean) {
  const [revealed, setRevealed] = useState(false);
  const [keyboardFocus, setKeyboardFocus] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  // leaving fullscreen forgets the reveal and the focus (the next fullscreen starts hidden)
  if (!autoHide && (revealed || keyboardFocus)) {
    setRevealed(false);
    setKeyboardFocus(false);
  }

  const reveal = () => {
    window.clearTimeout(timer.current);
    setRevealed(true);
  };
  const hideLater = (e: PointerEvent) => {
    window.clearTimeout(timer.current);
    const ms = e.pointerType === "mouse" ? HIDE_AFTER_MS.mouse : HIDE_AFTER_MS.touch;
    timer.current = window.setTimeout(() => setRevealed(false), ms);
  };
  return {
    autoHide,
    /** The bars are visible (always, outside fullscreen). */
    shown: !autoHide || revealed || keepOpen || keyboardFocus,
    reveal,
    hideLater,
    onFocus: (e: FocusEvent) => setKeyboardFocus(e.target.matches(":focus-visible")),
    onBlur: (e: FocusEvent) => {
      // focus moving within the bars (popovers included: React events bubble through portals) keeps them
      const next = e.relatedTarget;
      if (!(next instanceof Node) || !e.currentTarget.contains(next)) setKeyboardFocus(false);
    },
  };
}
