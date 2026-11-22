import { DRAW_UNITS, drawingAnchorSchema, LIMITS, type DrawShape } from "@sharedoc/shared";
import { describe, expect, it } from "vitest";
import {
  colorOf,
  drawScale,
  fitStroke,
  pressureWidth,
  shapeBounds,
  shapeDistance,
  shapeNodes,
  shapesBounds,
  simplifyStroke,
  smoothStroke,
  snapAngle,
  squareDelta,
  strokeOutline,
  toPx,
  toUnits,
} from "./draw.js";

const box = { w: 1000, h: 500 };
const u = (px: number, extent: number) => toUnits(px, extent);

function path(pts: number[], extra: Partial<DrawShape> = {}): DrawShape {
  const points: number[] = [];
  for (let i = 0; i < pts.length; i += 2) points.push(u(pts[i]!, box.w), u(pts[i + 1]!, box.h));
  return { kind: "path", color: "blue", size: 2, points, ...extra } as DrawShape;
}

/** All coordinates of an SVG path (M/L/Q/z with absolute numbers only). */
function coords(d: string) {
  const nums = d.match(/-?\d+(\.\d+)?/g)!.map(Number);
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i + 1 < nums.length; i += 2) {
    xs.push(nums[i]!);
    ys.push(nums[i + 1]!);
  }
  return { xs, ys };
}

describe("units", () => {
  it("round-trips px through units", () => {
    expect(toUnits(250, 1000)).toBe(2500);
    expect(toPx(2500, 1000)).toBe(250);
    expect(toUnits(5, 0)).toBe(0);
    expect(DRAW_UNITS).toBe(10_000);
  });
  it("scales between 0.5 and 2", () => {
    expect(drawScale({ w: 100, h: 100 }, { w: 100, h: 100 })).toBe(1);
    expect(drawScale({ w: 100, h: 100 }, { w: 1000, h: 1000 })).toBe(2);
    expect(drawScale({ w: 100, h: 100 }, { w: 10, h: 10 })).toBe(0.5);
    expect(drawScale(undefined, box)).toBe(1);
  });
  it("maps unknown colours to red", () => {
    expect(colorOf("nope" as never)).toBe(colorOf("red"));
  });
});

describe("shapeNodes", () => {
  it("draws a freehand stroke as a smooth stroked path", () => {
    const [n] = shapeNodes(path([10, 10, 50, 40, 90, 10]), box);
    expect(n).toMatchObject({ type: "path", stroke: colorOf("blue"), fill: "none", strokeWidth: 4 });
    expect((n as { d: string }).d).toMatch(/^M10 10Q50 40 70 25L90 10$/);
  });
  it("draws a pen stroke with pressure as a filled outline that gets wider with pressure", () => {
    const light = shapeNodes(path([0, 100, 400, 100], { pressure: [10, 10] }), box)[0] as { d: string };
    const heavy = shapeNodes(path([0, 100, 400, 100], { pressure: [100, 100] }), box)[0] as { d: string };
    expect(shapeNodes(path([0, 100, 400, 100], { pressure: [10, 10] }), box)[0]).toMatchObject({
      stroke: "none",
      fill: colorOf("blue"),
    });
    const h = (d: string) => {
      const { ys } = coords(d);
      return Math.max(...ys) - Math.min(...ys);
    };
    expect(h(light.d)).toBeCloseTo(pressureWidth(4, 10), 1);
    expect(h(heavy.d)).toBeCloseTo(pressureWidth(4, 100), 1);
    // round caps: the outline reaches past both end points by half the width
    const { xs } = coords(heavy.d);
    expect(Math.min(...xs)).toBeCloseTo(-pressureWidth(4, 100) / 2, 1);
    expect(Math.max(...xs)).toBeCloseTo(400 + pressureWidth(4, 100) / 2, 1);
  });
  it("draws a single pen point as a dot", () => {
    const [n] = shapeNodes(path([100, 100], { pressure: [50] }), box) as { d: string }[];
    expect(n!.d).toMatch(/a2 2 0 1 0 4 0/);
  });
  it("ignores pressure whose length does not match", () => {
    const [n] = shapeNodes(path([0, 0, 10, 10], { pressure: [50] }), box);
    expect(n).toMatchObject({ fill: "none" });
  });
  it("draws arrows with a head, rects with round corners, ellipses and labels", () => {
    const arrow = shapeNodes(
      { kind: "arrow", color: "red", size: 2, x1: 0, y1: 0, x2: u(100, 1000), y2: 0 },
      box,
    )[0] as { d: string };
    expect(arrow.d.split("M")).toHaveLength(3);
    const rect = shapeNodes(
      { kind: "rect", color: "red", size: 1, x: 0, y: 0, w: u(100, 1000), h: u(50, 500) },
      box,
    )[0] as { d: string };
    expect(rect.d).toContain("q");
    const text = shapeNodes({ kind: "text", color: "black", size: 3, x: 0, y: 0, text: "<b>hi</b>" }, box);
    expect(text[0]).toMatchObject({ type: "text", text: "<b>hi</b>", fontSize: 26 });
  });
});

describe("bounds", () => {
  it("includes the stroke width, wider for pressure strokes", () => {
    expect(shapeBounds(path([10, 10, 110, 10]), box)).toEqual({ x: 8, y: 8, w: 104, h: 4 });
    const b = shapeBounds(path([10, 10, 110, 10], { pressure: [50, 50] }), box)!;
    expect(b.h).toBeCloseTo(pressureWidth(4, 100), 5);
  });
  it("unions shapes", () => {
    const b = shapesBounds([path([10, 10, 20, 20]), path([100, 100, 110, 120])], box)!;
    expect(b).toEqual({ x: 8, y: 8, w: 104, h: 114 });
    expect(shapesBounds([], box)).toBeNull();
  });
});

describe("strokes", () => {
  it("smooths inner points and keeps the ends", () => {
    const s = smoothStroke([0, 0, 10, 10, 20, 0], [0, 100, 0], 1);
    expect(s.points).toEqual([0, 0, 10, 5, 20, 0]);
    expect(s.pressure).toEqual([0, 50, 0]);
  });
  it("simplifies a straight run to its ends, keeps corners and drops repeats", () => {
    const line: number[] = [];
    for (let i = 0; i <= 100; i++) line.push(i, 0.1 * Math.sin(i));
    expect(simplifyStroke(line, null, 0.5).points).toEqual([0, 0, 100, 0.1 * Math.sin(100)]);
    const corner = simplifyStroke([0, 0, 5, 0, 10, 0, 10, 5, 10, 10], [1, 2, 3, 4, 5], 0.5);
    expect(corner.points).toEqual([0, 0, 10, 0, 10, 10]);
    expect(corner.pressure).toEqual([1, 3, 5]);
    expect(simplifyStroke([3, 3, 3, 3, 3, 3], [10, 40, 20], 0.5)).toEqual({ points: [3, 3], pressure: [40] });
  });
  it("fits a long scribble into the point budget", () => {
    const pts: number[] = [];
    for (let i = 0; i < 20_000; i++) pts.push(i * 0.3, 40 * Math.sin(i / 7) + 5 * Math.sin(i * 1.3));
    const r = fitStroke(pts, null, LIMITS.maxStrokePoints, 0.5)!;
    expect(r.points.length / 2).toBeLessThanOrEqual(LIMITS.maxStrokePoints);
    expect(r.points.length / 2).toBeGreaterThan(100);
    expect(fitStroke(pts, null, 1, 0.5)).toBeNull();
    expect(fitStroke([5, 5], [50], 1, 0.5)).toEqual({ points: [5, 5], pressure: [50] });
  });
  it("produces a valid drawing anchor from a fitted stroke", () => {
    const pts: number[] = [];
    const pr: number[] = [];
    for (let i = 0; i < 3000; i++) {
      pts.push(100 + i * 0.25, 200 + 30 * Math.sin(i / 20));
      pr.push(50 + 40 * Math.sin(i / 50));
    }
    const r = fitStroke(pts, pr, LIMITS.maxStrokePoints, 0.4)!;
    const shape = {
      kind: "path" as const,
      color: "red" as const,
      size: 2 as const,
      points: r.points.map((v, i) => toUnits(v, i % 2 ? box.h : box.w)),
      pressure: r.pressure!.map((p) => Math.round(p)),
    };
    const parsed = drawingAnchorSchema.safeParse({
      type: "drawing",
      page: "index.html",
      selector: "body",
      box,
      shapes: [shape],
      pen: true,
    });
    expect(parsed.success).toBe(true);
  });
  it("outlines follow the smoothed centre line", () => {
    const d = strokeOutline([0, 0, 100, 0, 100, 100], [50, 50, 50], 4);
    const { xs, ys } = coords(d);
    expect(Math.max(...xs)).toBeLessThanOrEqual(102.01);
    expect(Math.max(...ys)).toBeCloseTo(102, 0);
    expect(d.endsWith("z")).toBe(true);
  });
});

describe("geometry", () => {
  it("snaps angles to 15° steps", () => {
    const [x, y] = snapAngle(100, 3);
    expect(x).toBeCloseTo(Math.hypot(100, 3));
    expect(y).toBe(0);
    const [x2, y2] = snapAngle(100, 95);
    expect(x2).toBeCloseTo(y2);
    expect(snapAngle(0, 0)).toEqual([0, 0]);
  });
  it("squares boxes keeping direction", () => {
    expect(squareDelta(10, -30)).toEqual([30, -30]);
    expect(squareDelta(-40, 5)).toEqual([-40, 40]);
  });
  it("measures the distance to the ink of every kind", () => {
    const stroke = path([100, 100, 200, 100]);
    expect(shapeDistance(stroke, box, 1, 150, 101)).toBe(0);
    expect(shapeDistance(stroke, box, 1, 150, 112)).toBeCloseTo(10);
    const rect = { kind: "rect", color: "red", size: 2, x: 0, y: 0, w: u(100, 1000), h: u(100, 500) };
    expect(shapeDistance(rect as DrawShape, box, 1, 50, 50)).toBeCloseTo(48); // inside, away from the outline
    expect(shapeDistance(rect as DrawShape, box, 1, 100, 50)).toBe(0);
    const ell = { kind: "ellipse", color: "red", size: 2, x: 0, y: 0, w: u(100, 1000), h: u(100, 500) };
    expect(shapeDistance(ell as DrawShape, box, 1, 50, 50)).toBeCloseTo(48, 0);
    expect(shapeDistance(ell as DrawShape, box, 1, 100, 50)).toBe(0);
    const arrow = { kind: "arrow", color: "red", size: 2, x1: 0, y1: 0, x2: u(100, 1000), y2: 0 };
    expect(shapeDistance(arrow as DrawShape, box, 1, 50, 0)).toBe(0);
    // on the arrow head's barb, off the shaft
    const head = (shapeNodes(arrow as DrawShape, box)[0] as { d: string }).d.split("M")[2]!;
    const [hx, hy] = head.split("L")[0]!.split(" ").map(Number);
    expect(shapeDistance(arrow as DrawShape, box, 1, hx!, hy!)).toBe(0);
    const text = { kind: "text", color: "red", size: 2, x: u(10, 1000), y: u(10, 500), text: "Hello" };
    expect(shapeDistance(text as DrawShape, box, 1, 15, 15)).toBe(0);
    expect(shapeDistance(text as DrawShape, box, 1, 15, 0)).toBeCloseTo(10);
  });
});
