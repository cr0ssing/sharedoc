import { DEFAULT_TOOL_STATE } from "@/bridge/protocol";
import type { DrawingAnchor } from "@sharedoc/shared";
import { describe, expect, it } from "vitest";
import {
  applyShortcut,
  bodyExcerpt,
  describeDrawing,
  describeRegion,
  hasBody,
  nextSketch,
  parseDrawSettings,
  placePreview,
  placeSketchBar,
  selectionButtonAt,
  shapesSummary,
  shortcutFor,
  shortcutLabel,
} from "./annotate";

const area = { w: 800, h: 600 };

describe("shortcuts", () => {
  it("maps digits and letters to tools and shapes", () => {
    expect(shortcutFor("1")).toEqual({ tool: "pointer" });
    expect(shortcutFor("5")).toEqual({ tool: "erase" });
    expect(shortcutFor("v")).toEqual({ tool: "pointer" });
    expect(shortcutFor("S")).toEqual({ tool: "select" });
    expect(shortcutFor("m")).toEqual({ tool: "region" });
    expect(shortcutFor("d")).toEqual({ tool: "draw" });
    expect(shortcutFor("e")).toEqual({ tool: "erase" });
    expect(shortcutFor("a")).toEqual({ shape: "arrow" });
    expect(shortcutFor("o")).toEqual({ shape: "ellipse" });
    expect(shortcutFor("z")).toBeNull();
    expect(shortcutFor("Enter")).toBeNull();
    expect(shortcutFor("")).toBeNull();
  });

  it("labels tools and shapes with their letter", () => {
    expect(shortcutLabel({ tool: "region" })).toBe("M");
    expect(shortcutLabel({ tool: "draw" })).toBe("D");
    expect(shortcutLabel({ shape: "path" })).toBe("P");
    expect(shortcutLabel({ shape: "rect" })).toBe("R");
  });

  it("a shape switches to Draw; a tool keeps the shape", () => {
    const state = { ...DEFAULT_TOOL_STATE, tool: "select" as const };
    expect(applyShortcut(state, { shape: "rect" })).toEqual({ ...state, tool: "draw", shape: "rect" });
    expect(applyShortcut({ ...state, shape: "arrow" }, { tool: "erase" })).toEqual({
      ...state,
      shape: "arrow",
      tool: "erase",
    });
  });
});

describe("remembered draw settings", () => {
  it("falls back to the defaults for missing or broken values", () => {
    const { tool: _t, ...defaults } = DEFAULT_TOOL_STATE;
    expect(parseDrawSettings(null)).toEqual(defaults);
    expect(parseDrawSettings("{nope")).toEqual(defaults);
    expect(parseDrawSettings("null")).toEqual(defaults);
    expect(
      parseDrawSettings(JSON.stringify({ shape: "star", color: "pink", size: 7, penDraws: "yes" })),
    ).toEqual(defaults);
  });
  it("keeps valid values", () => {
    expect(
      parseDrawSettings(JSON.stringify({ shape: "ellipse", color: "black", size: 3, penDraws: false })),
    ).toEqual({ shape: "ellipse", color: "black", size: 3, penDraws: false });
  });
});

describe("placeSketchBar", () => {
  const bar = { w: 240, h: 40 };
  it("goes below the sketch, right-aligned with it", () => {
    expect(placeSketchBar({ x: 300, y: 100, w: 200, h: 100 }, bar, area)).toEqual({ x: 260, y: 208 });
  });
  it("goes above when there is no room below (toolbar band included)", () => {
    const at = placeSketchBar({ x: 300, y: 400, w: 200, h: 120 }, bar, area, 80);
    expect(at).toEqual({ x: 260, y: 352 });
  });
  it("never covers the ink: below or above, never overlapping", () => {
    for (const y of [0, 50, 200, 380, 450]) {
      const sketch = { x: 100, y, w: 300, h: 100 };
      const at = placeSketchBar(sketch, bar, area, 64);
      const overlaps = at.y < sketch.y + sketch.h && at.y + bar.h > sketch.y;
      if (at.y !== 8) expect(overlaps).toBe(false);
    }
  });
  it("stays inside the area horizontally", () => {
    expect(placeSketchBar({ x: -50, y: 100, w: 60, h: 50 }, bar, area).x).toBe(8);
    expect(placeSketchBar({ x: 780, y: 100, w: 300, h: 50 }, bar, area).x).toBe(800 - 240 - 8);
    // a bar wider than a phone's area starts at the margin
    expect(placeSketchBar({ x: 10, y: 10, w: 10, h: 10 }, { w: 400, h: 44 }, { w: 360, h: 600 }).x).toBe(8);
  });
  it("docks at the top when the sketch is out of view or fills the area", () => {
    expect(placeSketchBar({ x: 100, y: -500, w: 100, h: 100 }, bar, area)).toEqual({ x: 280, y: 8 });
    expect(placeSketchBar({ x: 0, y: 0, w: 800, h: 600 }, bar, area).y).toBe(8);
  });
});

describe("placePreview", () => {
  const card = { w: 320, h: 200 };
  it("opens below the hovered rect, centred on it", () => {
    expect(placePreview({ x: 300, y: 100, w: 100, h: 20 }, card, area)).toEqual({
      x: 190,
      y: 126,
      side: "below",
    });
  });
  it("opens above near the bottom (and above the toolbar band)", () => {
    expect(placePreview({ x: 300, y: 400, w: 100, h: 20 }, card, area, 70)).toEqual({
      x: 190,
      y: 194,
      side: "above",
    });
  });
  it("is clamped into the area", () => {
    expect(placePreview({ x: 0, y: 100, w: 10, h: 10 }, card, area).x).toBe(8);
    expect(placePreview({ x: 790, y: 100, w: 10, h: 10 }, card, area).x).toBe(800 - 320 - 8);
    const tall = placePreview({ x: 300, y: 250, w: 10, h: 10 }, { w: 320, h: 400 }, area);
    expect(tall.y).toBeGreaterThanOrEqual(8);
    expect(tall.y + 400).toBeLessThanOrEqual(592);
  });
});

const drawing = (over: Partial<DrawingAnchor> = {}): DrawingAnchor => ({
  type: "drawing",
  page: "index.html",
  selector: "#goals > p:nth-of-type(1)",
  tag: "p",
  text: "We want to reduce time-to-first-value for new teams by half this quarter",
  box: { w: 600, h: 80 },
  shapes: [
    { kind: "path", color: "red", size: 2, points: [0, 0, 100, 100] },
    { kind: "path", color: "red", size: 2, points: [0, 0, 100, 100] },
    { kind: "arrow", color: "blue", size: 2, x1: 0, y1: 0, x2: 10, y2: 10 },
    { kind: "text", color: "black", size: 2, x: 0, y: 0, text: "why?" },
  ],
  ...over,
});

describe("describing drawings", () => {
  it("counts shapes in words", () => {
    expect(shapesSummary(drawing().shapes)).toBe("2 strokes, an arrow and a label");
    expect(shapesSummary([{ kind: "ellipse", color: "red", size: 1, x: 0, y: 0, w: 1, h: 1 }])).toBe(
      "an ellipse",
    );
  });
  it("says what it is and where", () => {
    expect(describeDrawing(drawing())).toBe(
      "Sketch with 2 strokes, an arrow and a label on <p> “We want to reduce time-to-first-value fo…”",
    );
    expect(describeDrawing(drawing({ pen: true, tag: "h2", text: "Goals" }))).toMatch(
      /^Handwritten note with .* on <h2> “Goals”$/,
    );
    expect(
      describeRegion({
        type: "region",
        page: "index.html",
        selector: "table",
        tag: "table",
        rect: { x: 0, y: 0, w: 10, h: 10 },
      }),
    ).toBe("Region of <table>");
  });
  it("an empty body has an excerpt that names the drawing", () => {
    expect(hasBody({ body: "  " })).toBe(false);
    expect(bodyExcerpt({ body: "", anchor: drawing({ pen: true }) })).toBe("Handwritten note");
    expect(bodyExcerpt({ body: "", anchor: drawing() })).toBe("Sketch");
    expect(bodyExcerpt({ body: "a\n\nb", anchor: null })).toBe("a b");
  });
});

describe("selectionButtonAt", () => {
  const data = {
    anchor: { type: "text" as const, page: "index.html", exact: "hello" },
    rect: { x: 100, y: 200, w: 120, h: 40 },
    end: { x: 220, y: 236 },
  };
  it("goes above the selection with a mouse", () => {
    expect(selectionButtonAt(data, "mouse")).toMatchObject({ x: 172, y: 158 });
  });
  it("goes below the selection with touch (the system menu is above)", () => {
    const at = selectionButtonAt(data, "touch")!;
    expect(at.y).toBeGreaterThan(data.rect.y + data.rect.h);
  });
  it("ignores element selections", () => {
    expect(selectionButtonAt(null)).toBeNull();
  });
});

describe("nextSketch", () => {
  const data = () => ({
    anchor: drawing(),
    region: null,
    rect: { x: 10, y: 20, w: 30, h: 40 },
    canUndo: true,
    canRedo: false,
    pen: false,
  });
  it("keeps the anchor object when only the rect moved (scrolling)", () => {
    const first = nextSketch(null, data());
    const moved = nextSketch(first, { ...data(), rect: { x: 10, y: 0, w: 30, h: 40 } })!;
    expect(moved).not.toBe(first);
    expect(moved.anchor).toBe(first!.anchor);
    expect(moved.rect?.y).toBe(0);
  });
  it("returns the same state for an identical message", () => {
    const first = nextSketch(null, data());
    expect(nextSketch(first, data())).toBe(first);
  });
  it("takes a changed sketch", () => {
    const first = nextSketch(null, data());
    const more = data();
    more.anchor.shapes.push({ kind: "line", color: "red", size: 1, x1: 0, y1: 0, x2: 1, y2: 1 });
    expect(nextSketch(first, more)!.anchor).toBe(more.anchor);
  });
  it("keeps an empty sketch while redo is possible, where it was", () => {
    const first = nextSketch(null, data());
    const undone = nextSketch(first, { ...data(), anchor: null, rect: null, canUndo: false, canRedo: true });
    expect(undone).toMatchObject({ anchor: null, canRedo: true, rect: first!.rect, region: null });
    expect(
      nextSketch(undone, { ...data(), anchor: null, rect: null, canUndo: false, canRedo: false }),
    ).toBeNull();
  });
});
