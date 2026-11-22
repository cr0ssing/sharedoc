/** Drawings for tests: a small sketch and the largest drawing the shared contract accepts. */
import { DRAW_UNITS, LIMITS, type DrawShape } from "@sharedoc/shared";

export const smallSketch: DrawShape[] = [
  { kind: "path", color: "red", size: 2, points: [100, 200, 900, 1500, 2000, 1800] },
  { kind: "arrow", color: "blue", size: 1, x1: 500, y1: 500, x2: 6000, y2: 4000 },
  { kind: "text", color: "black", size: 2, x: 6100, y: 4100, text: "fix this" },
];

/**
 * Worst case in bytes: every freehand point allowed (with pressure), at coordinates with the most
 * digits, and every other shape a label of the longest text whose characters JSON has to escape
 * (`\u0001` → 6 bytes each).
 */
export function maximalDrawingShapes(): DrawShape[] {
  const paths = LIMITS.maxDrawingPoints / LIMITS.maxStrokePoints;
  const shapes: DrawShape[] = [];
  for (let p = 0; p < paths; p++) {
    const points: number[] = [];
    for (let i = 0; i < LIMITS.maxStrokePoints; i++) points.push(-DRAW_UNITS + 1, -DRAW_UNITS + 1);
    shapes.push({
      kind: "path",
      color: "purple",
      size: 3,
      points,
      pressure: Array.from({ length: LIMITS.maxStrokePoints }, () => 100),
    });
  }
  while (shapes.length < LIMITS.maxDrawingShapes)
    shapes.push({
      kind: "text",
      color: "orange",
      size: 3,
      x: -DRAW_UNITS + 1,
      y: -DRAW_UNITS + 1,
      text: "\u0001".repeat(LIMITS.maxDrawingTextLength),
    });
  return shapes;
}
