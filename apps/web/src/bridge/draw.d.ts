/** Types for draw.js (plain ES5 so it can be inlined into the bridge). */
import type { DrawBox, DrawColor, DrawShape, DrawSize } from "@sharedoc/shared";

/** A stroked and / or filled SVG path; `stroke` or `fill` may be "none". Draw with round caps and joins. */
export interface PathNode {
  type: "path";
  d: string;
  stroke: string;
  strokeWidth: number;
  fill: string;
}
/** A text label: `x` is its left edge, `y` its alphabetic baseline. Sans-serif, weight 600. */
export interface TextNode {
  type: "text";
  x: number;
  y: number;
  text: string;
  fill: string;
  fontSize: number;
}
export type ShapeNode = PathNode | TextNode;
export interface PxRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function colorOf(name: DrawColor): string;
export function strokeWidthOf(size: DrawSize, scale?: number): number;
export function fontSizeOf(size: DrawSize, scale?: number): number;
/** Scale of stroke widths and labels for a sketch made on `madeOn` and rendered on `box` (0.5..2). */
export function drawScale(madeOn: DrawBox | undefined, box: DrawBox): number;
export function toPx(units: number, extent: number): number;
export function toUnits(px: number, extent: number): number;
/** SVG nodes of `shape` on a box of `box` px, in px relative to the box's top-left corner. */
export function shapeNodes(shape: DrawShape, box: DrawBox, scale?: number): ShapeNode[];
export function shapeBounds(shape: DrawShape, box: DrawBox, scale?: number): PxRect | null;
export function shapesBounds(shapes: readonly DrawShape[], box: DrawBox, scale?: number): PxRect | null;

/** Width in px of a pen stroke of nominal `width` at `pressure` 0..100 (0.3× … 1.7×). */
export function pressureWidth(width: number, pressure: number): number;
export interface Stroke {
  points: number[];
  pressure: number[] | null;
}
/** 1-2-1 smoothing of a flat px point list (end points kept), `passes` times. */
export function smoothStroke(
  points: readonly number[],
  pressure: readonly number[] | null,
  passes: number,
): Stroke;
/** Ramer–Douglas–Peucker with `tolerance` px (repeats dropped, end points kept). */
export function simplifyStroke(
  points: readonly number[],
  pressure: readonly number[] | null,
  tolerance: number,
): Stroke;
/** Smoothed + simplified stroke with at most `maxPoints` points; null when that is impossible. */
export function fitStroke(
  points: readonly number[],
  pressure: readonly number[] | null,
  maxPoints: number,
  tolerance: number,
): Stroke | null;
/** Filled outline (SVG path data) of a pressure stroke through `pts` (px), round caps. */
export function strokeOutline(
  pts: readonly number[],
  pressure: readonly number[] | null,
  width: number,
): string;
/** (dx, dy) snapped to a multiple of `stepDeg` degrees, same length. */
export function snapAngle(dx: number, dy: number, stepDeg?: number): [number, number];
/** (dx, dy) made square, keeping the signs. */
export function squareDelta(dx: number, dy: number): [number, number];
/** Distance in px from (x, y) (relative to the box) to the ink of `shape`; 0 on the ink. */
export function shapeDistance(
  shape: DrawShape,
  box: DrawBox,
  scale: number | undefined,
  x: number,
  y: number,
): number;
