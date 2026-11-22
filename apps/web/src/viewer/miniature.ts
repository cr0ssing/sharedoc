import type { Rect, Size } from "./annotate";

/**
 * Geometry of a live miniature: a copy of the page laid out at the document area's viewport size,
 * scaled and moved inside a clipped tile so the annotation plus some page around it fills the tile.
 */

/** Around the ink: a quarter of its own size on each axis, plus this many page px. */
export const CONTEXT_PAD = 24;
export const CONTEXT_GROW = 0.25;
/** At least this much page (px) is shown, so a small scribble sits in recognisable surroundings. */
export const MIN_CONTEXT: Size = { w: 320, h: 120 };

export interface MiniView {
  /** `transform: translate(x px, y px) scale(scale)` with `transform-origin: 0 0`. */
  scale: number;
  x: number;
  y: number;
  /** The part of the page (viewport px of the miniature frame) the tile shows. */
  window: Rect;
}

/**
 * How to show `bounds` (viewport px of the miniature, which has the size `viewport`) in a tile of
 * `tile` px: the context box (bounds grown by `CONTEXT_GROW` of their size per side and `CONTEXT_PAD`,
 * at least `MIN_CONTEXT`) is fitted into the tile, never scaled above 1, centred on the bounds and
 * kept inside the viewport where it fits (outside it the frame shows nothing).
 */
export function miniatureView(bounds: Rect, tile: Size, viewport: Size): MiniView {
  const cw = Math.max(bounds.w * (1 + 2 * CONTEXT_GROW) + 2 * CONTEXT_PAD, MIN_CONTEXT.w);
  const ch = Math.max(bounds.h * (1 + 2 * CONTEXT_GROW) + 2 * CONTEXT_PAD, MIN_CONTEXT.h);
  const scale = Math.min(1, tile.w / cw, tile.h / ch);
  const w = tile.w / scale;
  const h = tile.h / scale;
  const fit = (center: number, size: number, extent: number) =>
    size >= extent ? (extent - size) / 2 : Math.max(0, Math.min(extent - size, center - size / 2));
  const left = fit(bounds.x + bounds.w / 2, w, viewport.w);
  const top = fit(bounds.y + bounds.h / 2, h, viewport.h);
  return { scale, x: -left * scale, y: -top * scale, window: { x: left, y: top, w, h } };
}
