import {
  DEFAULT_TOOL_STATE,
  DRAW_SHAPES,
  type DrawShapeTool,
  type Tool,
  type ToolState,
} from "@/bridge/protocol";
import {
  DRAW_COLORS,
  type Comment,
  type DrawingAnchor,
  type DrawShape,
  type RegionAnchor,
  type TextAnchor,
} from "@sharedoc/shared";
import type { BridgeMessage, PointerKind } from "@/bridge/protocol";

/**
 * Pure helpers of the annotate tools: keyboard shortcuts, the remembered draw settings, where the
 * sketch action bar and the thread preview go, and how a drawing is described in words.
 */

// ───────────────────────────── shortcuts ─────────────────────────────

export type ShortcutAction = { tool: Tool } | { shape: DrawShapeTool };

/**
 * Plain keys (no modifiers, not typing). Digits pick tools in toolbar order; letters follow common
 * drawing apps: V pointer, S select, M region ("marquee"), D draw, E erase, and the shapes
 * P(encil), L(ine), A(rrow), R(ectangle), O (ellipse), T(ext), which also switch to Draw.
 */
const SHORTCUTS: Record<string, ShortcutAction> = {
  "1": { tool: "pointer" },
  "2": { tool: "select" },
  "3": { tool: "region" },
  "4": { tool: "draw" },
  "5": { tool: "erase" },
  v: { tool: "pointer" },
  s: { tool: "select" },
  m: { tool: "region" },
  d: { tool: "draw" },
  e: { tool: "erase" },
  p: { shape: "path" },
  l: { shape: "line" },
  a: { shape: "arrow" },
  r: { shape: "rect" },
  o: { shape: "ellipse" },
  t: { shape: "text" },
};

/** The action of a plain key (case-insensitive), or null. */
export function shortcutFor(key: string): ShortcutAction | null {
  if (key.length !== 1) return null;
  return SHORTCUTS[key.toLowerCase()] ?? null;
}

/** The letter shown in tooltips for a tool or a shape. */
export function shortcutLabel(target: { tool: Tool } | { shape: DrawShapeTool }): string {
  for (const [key, action] of Object.entries(SHORTCUTS)) {
    if (!/^[a-z]$/.test(key)) continue;
    if ("tool" in target && "tool" in action && action.tool === target.tool) return key.toUpperCase();
    if ("shape" in target && "shape" in action && action.shape === target.shape) return key.toUpperCase();
  }
  return "";
}

/** Where a key press comes from: a field the user types into never triggers shortcuts. */
export function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.closest !== "function") return false;
  return (
    el.isContentEditable ||
    !!el.closest(
      "input,textarea,select,[contenteditable=''],[contenteditable=true],[role=menu],[role=listbox]",
    )
  );
}

/** Apply a shortcut (or a toolbar choice) to the tool state. A shape also switches to Draw. */
export function applyShortcut(state: ToolState, action: ShortcutAction): ToolState {
  if ("shape" in action) return { ...state, tool: "draw", shape: action.shape };
  return { ...state, tool: action.tool };
}

// ───────────────────────────── remembered settings ─────────────────────────────

export type DrawSettings = Omit<ToolState, "tool">;

export const DRAW_SETTINGS_KEY = "sharedoc:draw";

/** Parse remembered draw settings; anything unknown falls back to the defaults. */
export function parseDrawSettings(raw: string | null): DrawSettings {
  const { tool: _tool, ...defaults } = DEFAULT_TOOL_STATE;
  if (!raw) return defaults;
  let v: Record<string, unknown>;
  try {
    v = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return defaults;
  }
  if (!v || typeof v !== "object") return defaults;
  return {
    shape: (DRAW_SHAPES as readonly unknown[]).includes(v.shape)
      ? (v.shape as DrawShapeTool)
      : defaults.shape,
    color: (DRAW_COLORS as readonly unknown[]).includes(v.color)
      ? (v.color as DrawSettings["color"])
      : defaults.color,
    size: v.size === 1 || v.size === 2 || v.size === 3 ? v.size : defaults.size,
    penDraws: typeof v.penDraws === "boolean" ? v.penDraws : defaults.penDraws,
  };
}

// ───────────────────────────── placement ─────────────────────────────

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface Size {
  w: number;
  h: number;
}

const MARGIN = 8;
/** `v` within lo..hi; lo when the range is empty (the thing is wider than the area). */
const clamp = (v: number, lo: number, hi: number) => (hi < lo ? lo : Math.max(lo, Math.min(hi, v)));

/**
 * Where the sketch's action bar goes (document-area coordinates): below the sketch, else above it,
 * so it never covers the ink; right-aligned with the sketch, kept inside the area. `bottomInset` is
 * the band at the bottom taken by the annotate toolbar. A sketch scrolled out of view (or one that
 * leaves no room above or below) gets the bar docked at the top of the area.
 */
export function placeSketchBar(
  sketch: Rect,
  bar: Size,
  area: Size,
  bottomInset = 0,
): { x: number; y: number } {
  const gap = 8;
  const maxY = area.h - bottomInset - bar.h - MARGIN;
  const x = clamp(sketch.x + sketch.w - bar.w, MARGIN, area.w - bar.w - MARGIN);
  const visible = sketch.y + sketch.h > 0 && sketch.y < area.h - bottomInset;
  if (visible) {
    const below = sketch.y + sketch.h + gap;
    if (below <= maxY) return { x, y: Math.max(MARGIN, below) };
    const above = sketch.y - gap - bar.h;
    if (above >= MARGIN) return { x, y: Math.min(above, maxY) };
  }
  return { x: clamp((area.w - bar.w) / 2, MARGIN, area.w - bar.w - MARGIN), y: MARGIN };
}

/**
 * Where the thread preview goes: below the hovered part of the highlight, else above it, else on
 * the side with more room (then clamped into the area); centred on the pointer's rect horizontally.
 * `side` says which, for the entry animation.
 */
export function placePreview(
  anchor: Rect,
  card: Size,
  area: Size,
  bottomInset = 0,
): { x: number; y: number; side: "below" | "above" } {
  const gap = 6;
  const bottom = area.h - bottomInset - MARGIN;
  const x = clamp(anchor.x + anchor.w / 2 - card.w / 2, MARGIN, area.w - card.w - MARGIN);
  const below = anchor.y + anchor.h + gap;
  if (below + card.h <= bottom) return { x, y: below, side: "below" };
  const above = anchor.y - gap - card.h;
  if (above >= MARGIN) return { x, y: above, side: "above" };
  const roomBelow = bottom - below;
  const roomAbove = anchor.y - gap - MARGIN;
  if (roomBelow >= roomAbove) return { x, y: clamp(below, MARGIN, bottom - card.h), side: "below" };
  return { x, y: clamp(above, MARGIN, bottom - card.h), side: "above" };
}

// ───────────────────────────── describing drawings and regions ─────────────────────────────

const SHAPE_WORDS: Record<DrawShape["kind"], [string, string]> = {
  path: ["stroke", "strokes"],
  line: ["line", "lines"],
  arrow: ["arrow", "arrows"],
  rect: ["rectangle", "rectangles"],
  ellipse: ["ellipse", "ellipses"],
  text: ["label", "labels"],
};
const ORDER: DrawShape["kind"][] = ["path", "arrow", "line", "rect", "ellipse", "text"];

function joinWords(parts: string[]) {
  if (parts.length <= 1) return parts.join("");
  return `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

/** "3 strokes, an arrow and a label" */
export function shapesSummary(shapes: readonly DrawShape[]): string {
  const counts = new Map<DrawShape["kind"], number>();
  for (const s of shapes) counts.set(s.kind, (counts.get(s.kind) ?? 0) + 1);
  const parts = ORDER.flatMap((k) => {
    const n = counts.get(k);
    if (!n) return [];
    const [one, many] = SHAPE_WORDS[k];
    if (n > 1) return [`${n} ${many}`];
    return [`${/^[aeiou]/.test(one) ? "an" : "a"} ${one}`];
  });
  return joinWords(parts);
}

/** The base element of an area anchor in words: `<p> “Some text…”`. */
export function baseElementLabel(anchor: Pick<RegionAnchor, "tag" | "text">): string {
  const tag = `<${anchor.tag ?? "element"}>`;
  if (!anchor.text) return tag;
  const text = anchor.text.length > 40 ? `${anchor.text.slice(0, 40).trimEnd()}…` : anchor.text;
  return `${tag} “${text}”`;
}

/** The kind of a drawing: a handwritten note (stylus) or a sketch. */
export function drawingKind(anchor: Pick<DrawingAnchor, "pen">): string {
  return anchor.pen ? "Handwritten note" : "Sketch";
}

/** Text alternative of a drawing: what it is, what it consists of, and where. */
export function describeDrawing(anchor: DrawingAnchor): string {
  const what = shapesSummary(anchor.shapes);
  return `${drawingKind(anchor)}${what ? ` with ${what}` : ""} on ${baseElementLabel(anchor)}`;
}

/** Text alternative of a region. */
export function describeRegion(anchor: RegionAnchor): string {
  return `Region of ${baseElementLabel(anchor)}`;
}

/** A comment body that may be empty (a drawing can stand on its own): its words, or nothing. */
export function hasBody(comment: Pick<Comment, "body">) {
  return comment.body.trim() !== "";
}

/** One-line excerpt of a comment for summaries; an empty body says what the comment is instead. */
export function bodyExcerpt(comment: Pick<Comment, "body" | "anchor"> & { images?: Comment["images"] }) {
  if (hasBody(comment)) return comment.body.replace(/\s+/g, " ");
  if (comment.anchor?.type === "drawing") return comment.anchor.pen ? "Handwritten note" : "Sketch";
  const n = comment.images?.length ?? 0;
  if (n > 0) return n === 1 ? "Image" : `${n} images`;
  return "";
}

// ───────────────────────────── the selection's Comment button ─────────────────────────────

export interface SelectionInfo {
  anchor: TextAnchor;
  /** Floating button position in iframe viewport coordinates. */
  x: number;
  y: number;
}

/**
 * Where the floating "Comment" button goes: above the selection, or below its end without room on
 * top. With touch it always goes below: the system's own selection menu sits above the selection.
 */
export function selectionButtonAt(
  data: Extract<BridgeMessage, { type: "selection" }>["data"],
  pointer: PointerKind = "mouse",
): SelectionInfo | null {
  if (!data || data.anchor.type !== "text") return null;
  if (pointer === "touch" || pointer === "pen") {
    const bottom = data.rect ? data.rect.y + data.rect.h : data.end.y;
    // past the selection handles (their knobs hang ~20 px below the last line)
    return { anchor: data.anchor, x: data.end.x - 48, y: Math.max(bottom, data.end.y) + 28 };
  }
  const top = data.rect ? data.rect.y - 42 : -1;
  return { anchor: data.anchor, x: data.end.x - 48, y: top >= 6 ? top : data.end.y + 10 };
}

// ───────────────────────────── the unsent sketch ─────────────────────────────

/**
 * The unsent sketch as the bridge last reported it (see the `draft` message). `anchor` is null when
 * the sketch has no ink but its history does (undo / redo still make sense).
 */
export interface SketchDraft {
  anchor: DrawingAnchor | null;
  region: RegionAnchor | null;
  rect: Rect | null;
  canUndo: boolean;
  canRedo: boolean;
  pen: boolean;
}

/**
 * The next sketch state from a `draft` message: null when there is neither ink nor history. While
 * the document scrolls the bridge re-sends the whole sketch about every 80 ms with only `rect`
 * changed: the anchor and region objects of `prev` are kept when their content is the same, so the
 * thumbnail does not re-render and presence is not re-sent for them. Without ink the last known rect
 * is kept, so the bar stays where it was.
 */
export function nextSketch(prev: SketchDraft | null, data: SketchDraft): SketchDraft | null {
  if (!data.anchor && !data.canUndo && !data.canRedo) return null;
  const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
  const anchor = prev && same(prev.anchor, data.anchor) ? prev.anchor : data.anchor;
  const region = data.anchor ? (prev && same(prev.region, data.region) ? prev.region : data.region) : null;
  const wanted = data.anchor ? data.rect : (data.rect ?? prev?.rect ?? null);
  const rect = prev && same(prev.rect, wanted) ? prev.rect : wanted;
  if (
    prev &&
    anchor === prev.anchor &&
    region === prev.region &&
    rect === prev.rect &&
    prev.canUndo === data.canUndo &&
    prev.canRedo === data.canRedo &&
    prev.pen === data.pen
  )
    return prev;
  return { anchor, region, rect, canUndo: data.canUndo, canRedo: data.canRedo, pen: data.pen };
}
