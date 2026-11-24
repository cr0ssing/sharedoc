import { useEffect } from "react";

/** Sonner's toast width and its offset from the right edge (`Toaster` in App.tsx). */
const TOAST_WIDTH = 356;
const TOAST_RIGHT = 24;
/** Below this width sonner shows toasts across the whole width. */
const MOBILE_MAX = 600;
const GAP = 8;

/**
 * Toasts sit in the bottom-right corner. When the annotate bars (floating at the bottom centre:
 * hint, tools, drawing options) reach into the toasts' column — on a phone, or a tablet without a
 * sidebar — toasts go above them (`--sd-toast-offset`), so they never cover the bars.
 */
export function useToastClearance(root: HTMLElement | null) {
  useEffect(() => {
    if (!root) return;
    const docStyle = document.documentElement.style;
    const update = () => {
      let top = Infinity;
      let right = -Infinity;
      for (const child of root.children) {
        const r = child.getBoundingClientRect();
        if (!r.width || !r.height) continue;
        top = Math.min(top, r.top);
        right = Math.max(right, r.right);
      }
      const vw = window.innerWidth;
      const toastLeft = vw < MOBILE_MAX ? 0 : vw - TOAST_RIGHT - TOAST_WIDTH;
      if (top === Infinity || right <= toastLeft) docStyle.removeProperty("--sd-toast-offset");
      else docStyle.setProperty("--sd-toast-offset", `${Math.max(0, window.innerHeight - top + GAP)}px`);
    };
    update();
    const resize = new ResizeObserver(update);
    resize.observe(root);
    const children = new MutationObserver(() => {
      resize.disconnect();
      resize.observe(root);
      for (const child of root.children) resize.observe(child);
      update();
    });
    children.observe(root, { childList: true });
    for (const child of root.children) resize.observe(child);
    window.addEventListener("resize", update);
    // a moved (not resized) bar, e.g. the fullscreen dock sliding in: measure once it got there
    const moved = (e: TransitionEvent) => {
      if (e.target instanceof Node && e.target.contains(root)) update();
    };
    document.addEventListener("transitionend", moved);
    return () => {
      document.removeEventListener("transitionend", moved);
      resize.disconnect();
      children.disconnect();
      window.removeEventListener("resize", update);
      docStyle.removeProperty("--sd-toast-offset");
    };
  }, [root]);
}
