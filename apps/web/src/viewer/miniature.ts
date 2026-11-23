import { shapesBounds, toUnits } from "@/bridge/draw.js";
import { DRAW_UNITS, type DrawingAnchor, type RegionAnchor } from "@sharedoc/shared";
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
 * `tile` px. Only the part of the bounds inside the viewport counts (the frame shows nothing outside
 * it): its context box (grown by `CONTEXT_GROW` of its size per side and `CONTEXT_PAD`, at least
 * `MIN_CONTEXT`) is fitted into the tile, never scaled above 1 — and never showing more than the
 * viewport, so a part of an anchor larger than the frame fills the tile. The window is centred on that
 * part and kept inside the viewport.
 */
export function miniatureView(bounds: Rect, tile: Size, viewport: Size): MiniView {
  const x0 = Math.max(0, bounds.x);
  const y0 = Math.max(0, bounds.y);
  const x1 = Math.min(viewport.w, bounds.x + bounds.w);
  const y1 = Math.min(viewport.h, bounds.y + bounds.h);
  const vis = x1 > x0 && y1 > y0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : bounds;
  const cw = Math.max(vis.w * (1 + 2 * CONTEXT_GROW) + 2 * CONTEXT_PAD, MIN_CONTEXT.w);
  const ch = Math.max(vis.h * (1 + 2 * CONTEXT_GROW) + 2 * CONTEXT_PAD, MIN_CONTEXT.h);
  const fitScale = Math.min(1, tile.w / cw, tile.h / ch);
  // the window never extends past what the frame displays (as far as that keeps the scale ≤ 1)
  const scale = Math.min(1, Math.max(fitScale, tile.w / viewport.w, tile.h / viewport.h));
  const w = tile.w / scale;
  const h = tile.h / scale;
  const fit = (center: number, size: number, extent: number) =>
    size >= extent ? (extent - size) / 2 : Math.max(0, Math.min(extent - size, center - size / 2));
  const left = fit(vis.x + vis.w / 2, w, viewport.w);
  const top = fit(vis.y + vis.h / 2, h, viewport.h);
  return { scale, x: -left * scale, y: -top * scale, window: { x: left, y: top, w, h } };
}

/**
 * What a miniature frame is told about a drawing: a region on the same base element covering the
 * ink's bounding box (in the anchor's units). Never the shapes — the frame (and the document's
 * scripts in it) only lays out the page; the app draws the ink itself.
 */
export function inkRegion(anchor: DrawingAnchor | RegionAnchor): RegionAnchor {
  const base = {
    type: "region" as const,
    page: anchor.page,
    selector: anchor.selector,
    ...(anchor.tag !== undefined ? { tag: anchor.tag } : {}),
    ...(anchor.text !== undefined ? { text: anchor.text } : {}),
  };
  if (anchor.type === "region")
    return { ...base, rect: anchor.rect, ...(anchor.box ? { box: anchor.box } : {}) };
  const box = anchor.box;
  const b = shapesBounds(anchor.shapes, box, 1) ?? { x: 0, y: 0, w: 1, h: 1 };
  const clampC = (n: number) => Math.max(-DRAW_UNITS, Math.min(2 * DRAW_UNITS, n));
  const clampE = (n: number) => Math.max(1, Math.min(3 * DRAW_UNITS, n));
  return {
    ...base,
    rect: {
      x: clampC(toUnits(b.x, box.w)),
      y: clampC(toUnits(b.y, box.h)),
      w: clampE(toUnits(b.w, box.w)),
      h: clampE(toUnits(b.h, box.h)),
    },
    box,
  };
}
