import { useEffect, useState } from "react";

const NONE = { w: 0, h: 0 };

/**
 * The border-box size of `el` (0×0 until measured, or without an element), kept up to date. Pass
 * the element from a callback ref kept in state (`const [el, setEl] = useState(null)`, `ref={setEl}`),
 * so an element that mounts later is measured too.
 */
export function useElementSize(el: HTMLElement | null) {
  const [measured, setMeasured] = useState<{ el: HTMLElement; w: number; h: number } | null>(null);
  useEffect(() => {
    if (!el) return;
    // a ResizeObserver reports the initial size too
    const ro = new ResizeObserver(() => {
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      setMeasured((s) => (s && s.el === el && s.w === w && s.h === h ? s : { el, w, h }));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return measured && measured.el === el ? measured : NONE;
}
