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
