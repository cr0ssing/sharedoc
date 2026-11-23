import { describe, expect, it } from "vitest";
import { regionAnchorSchema } from "@sharedoc/shared";
import { inkRegion, MIN_CONTEXT, miniatureView } from "./miniature";
import { withFetched } from "./miniature-env";

const viewport = { w: 960, h: 800 };
const tile = { w: 300, h: 112 };
const inside = (inner: { x: number; y: number; w: number; h: number }, outer: typeof inner) =>
  inner.x >= outer.x - 1e-6 &&
  inner.y >= outer.y - 1e-6 &&
  inner.x + inner.w <= outer.x + outer.w + 1e-6 &&
  inner.y + inner.h <= outer.y + outer.h + 1e-6;

describe("miniatureView", () => {
  it("shows a small scribble with clearly more page around it, never enlarged", () => {
    const ink = { x: 470, y: 390, w: 20, h: 20 };
    const v = miniatureView(ink, tile, viewport);
    expect(v.scale).toBeLessThanOrEqual(1);
    expect(v.window.w).toBeGreaterThanOrEqual(MIN_CONTEXT.w);
    expect(v.window.h).toBeGreaterThanOrEqual(MIN_CONTEXT.h * 0.99);
    expect(v.window.w).toBeGreaterThan(ink.w * 5);
    expect(inside(ink, v.window)).toBe(true);
    // centred on the ink
    expect(v.window.x + v.window.w / 2).toBeCloseTo(480);
    expect(v.window.y + v.window.h / 2).toBeCloseTo(400);
  });

  it("fits a large drawing with its context into the tile (scaled down)", () => {
    const ink = { x: 100, y: 300, w: 600, h: 200 };
    const v = miniatureView(ink, tile, viewport);
    expect(v.scale).toBeLessThan(0.5);
    expect(inside(ink, v.window)).toBe(true);
    // the window has the tile's aspect ratio
    expect(v.window.w / v.window.h).toBeCloseTo(tile.w / tile.h);
  });

  it("maps the window onto the tile with the transform", () => {
    const v = miniatureView({ x: 400, y: 380, w: 100, h: 40 }, tile, viewport);
    expect(v.window.x * v.scale + v.x).toBeCloseTo(0);
    expect((v.window.x + v.window.w) * v.scale + v.x).toBeCloseTo(tile.w);
    expect((v.window.y + v.window.h) * v.scale + v.y).toBeCloseTo(tile.h);
  });

  it("keeps the window inside the viewport near its edges", () => {
    const v = miniatureView({ x: 2, y: 2, w: 30, h: 20 }, tile, viewport);
    expect(v.window.x).toBe(0);
    expect(v.window.y).toBe(0);
    const w = miniatureView({ x: 930, y: 770, w: 28, h: 28 }, tile, viewport);
    expect(w.window.x + w.window.w).toBeCloseTo(viewport.w);
    expect(w.window.y + w.window.h).toBeCloseTo(viewport.h);
  });

  it("centres a window wider than the viewport", () => {
    const v = miniatureView({ x: 10, y: 10, w: 340, h: 300 }, tile, { w: 360, h: 700 });
    expect(v.window.x).toBeCloseTo((360 - v.window.w) / 2);
  });
});

describe("miniatureView with anchors larger than the frame", () => {
  it("fills the tile with the centre part of a too-tall region", () => {
    const vp = { w: 960, h: 800 };
    const t = { w: 300, h: 104 };
    const v = miniatureView({ x: 100, y: -600, w: 700, h: 2000 }, t, vp);
    // the window stays inside what the frame shows: every tile pixel shows page
    expect(v.window.y).toBeGreaterThanOrEqual(0);
    expect(v.window.y + v.window.h).toBeLessThanOrEqual(vp.h + 1e-6);
    expect(v.window.x).toBeGreaterThanOrEqual(0);
    expect(v.window.x + v.window.w).toBeLessThanOrEqual(vp.w + 1e-6);
    expect(v.scale).toBeLessThanOrEqual(1);
  });
});

describe("inkRegion", () => {
  it("turns a drawing into a valid region over its ink, without the shapes", () => {
    const r = inkRegion({
      type: "drawing",
      page: "index.html",
      selector: "#a",
      tag: "p",
      text: "x",
      box: { w: 500, h: 100 },
      shapes: [{ kind: "rect", color: "red", size: 2, x: 1000, y: 2000, w: 3000, h: 4000 }],
    });
    expect(regionAnchorSchema.safeParse(r).success).toBe(true);
    expect(JSON.stringify(r)).not.toContain("shapes");
    expect(r.rect.x).toBeLessThan(1000); // the stroke's width included
    expect(r.rect.x + r.rect.w).toBeGreaterThan(4000);
    expect(r.selector).toBe("#a");
  });
});

describe("withFetched (other-page cache)", () => {
  const page = (html: string) => ({ html, bridgeMarker: "m", title: "", path: "p", version: 1 }) as never;
  it("ignores a superseded fetch: a v1 completion cannot evict the v2 cache", () => {
    const v2 = withFetched({ version: 2, pages: new Map() }, 2, 2, "a.html", page("v2"));
    const after = withFetched(v2, 1, 2, "b.html", page("v1"));
    expect(after).toBe(v2);
    expect(after.pages.get("a.html")).toBeDefined();
  });
  it("starts the cache over for a newly viewed version", () => {
    const v1 = withFetched({ version: 1, pages: new Map() }, 1, 1, "a.html", page("v1"));
    const v2 = withFetched(v1, 2, 2, "b.html", page("v2"));
    expect(v2.version).toBe(2);
    expect([...v2.pages.keys()]).toEqual(["b.html"]);
  });
});
