import {
  anchorSchema,
  cursorSchema,
  drawingAnchorSchema,
  elementAnchorSchema,
  regionAnchorSchema,
  viewportSchema,
  type Anchor,
  type Cursor,
  type DrawColor,
  type DrawingAnchor,
  type DrawSize,
  type PresenceSelection,
} from "@sharedoc/shared";
import { z } from "zod";

/**
 * Parent ↔ bridge protocol. Messages from the bridge are untrusted (the document's own scripts
 * share its realm), so every one is validated here and only used as data.
 *
 * All rects and points are in the iframe's viewport coordinates (CSS px), which are also the
 * coordinates of the document area in the app (the frame fills it).
 */

const rect = z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() });
const point = z.object({ x: z.number(), y: z.number() });
const id = z.string().max(100);

/** The outline's limits (the bridge cuts to them; see `outline`). */
export const MAX_OUTLINE_ITEMS = 500;
export const MAX_OUTLINE_TEXT = 200;
const MAX_HEADING_ID = 2_147_483_647;
/** A heading's id (stable while its element lives; see the bridge's `headingId`), or 0 for none. */
const headingId = z.number().int().min(0).max(MAX_HEADING_ID);

/** What kind of pointer the user last used inside the document. */
export const pointerKindSchema = z.enum(["mouse", "touch", "pen"]);
export type PointerKind = z.infer<typeof pointerKindSchema>;

/**
 * The annotate tools (one is active at a time):
 *  - `pointer`: read the document; selecting text offers "Comment";
 *  - `select`: click an element to comment on it (element picking);
 *  - `region`: drag a rectangle to comment on that area;
 *  - `draw`: sketch on the page (`DrawTool.shape` says what a drag makes; freehand by default);
 *  - `erase`: remove shapes of the unsent sketch by dragging over them.
 */
export const TOOLS = ["pointer", "select", "region", "draw", "erase"] as const;
export type Tool = (typeof TOOLS)[number];

/** What the draw tool makes. `path` = freehand. */
export const DRAW_SHAPES = ["path", "line", "arrow", "rect", "ellipse", "text"] as const;
export type DrawShapeTool = (typeof DRAW_SHAPES)[number];

/** The bridge's whole input mode, set by the app (`setTool`). */
export interface ToolState {
  tool: Tool;
  shape: DrawShapeTool;
  color: DrawColor;
  size: DrawSize;
  /**
   * Stylus handling ("pen draws, finger scrolls"). On: in the `pointer` tool a stylus touching (or
   * hovering over) the page asks the app for the Draw tool (`penTool`), while fingers scroll and
   * select as usual; and once a stylus has been used, fingers scroll in `region`, `draw` and `erase`
   * (by the bridge, by hand: those tools lock native panning) while the stylus and the mouse act as
   * the tool. Off: a stylus behaves like a finger.
   * Without a stylus, in `region`, `draw` and `erase` one finger acts as the tool and two fingers
   * scroll (by hand). In those tools nothing in the frame pans or zooms natively.
   */
  penDraws: boolean;
  /**
   * The app has seen a stylus in this workspace (an `input` of `pen`, also from an earlier frame or
   * page): with `penDraws` on, the bridge acts as if a stylus had been used in this frame, so after a
   * page change fingers keep scrolling instead of drawing. Absent = false.
   */
  penSeen?: boolean;
  /**
   * The sketch is being posted: the bridge refuses every change to it — ink, erasing (the stylus'
   * eraser end included), undo, redo, text labels and `setDraft` — until this is off again. Only
   * `drawCommand` `clear` (the app clearing what it posted) still applies. Absent = false.
   */
  locked?: boolean;
}

export const DEFAULT_TOOL_STATE: ToolState = {
  tool: "pointer",
  shape: "path",
  color: "red",
  size: 2,
  penDraws: true,
};

const bridgeMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("ready"),
    data: z.object({ title: z.string().max(500), height: z.number(), highlights: z.boolean() }),
  }),
  z.object({
    type: z.literal("selection"),
    data: z.object({ anchor: anchorSchema, rect: rect.nullable(), end: point }).nullable(),
  }),
  z.object({
    type: z.literal("pick"),
    data: z.object({ anchor: elementAnchorSchema, rect: rect.nullable() }),
  }),
  z.object({
    type: z.literal("pickHover"),
    data: z.object({ anchor: elementAnchorSchema.nullable() }).nullable(),
  }),
  z.object({ type: z.literal("altPick"), data: z.object({ on: z.boolean() }) }),
  /** The `region` tool: the user finished dragging a rectangle. Discrete, like `pick`. */
  z.object({
    type: z.literal("region"),
    data: z.object({ anchor: regionAnchorSchema, rect: rect.nullable() }),
  }),
  /**
   * The unsent sketch (the `draw` tool, or a pen): sent after every change (shape added or erased,
   * undo, redo, cleared) and when its `rect` moved (scroll, resize). The bridge owns the sketch
   * and keeps drawing it; the app mirrors it here.
   *  - `anchor`: the whole sketch as a drawing anchor, null when it is empty;
   *  - `region`: its bounding box as a region anchor on the same base element (what presence relays);
   *  - `rect`: its bounding box in viewport coordinates (where the app puts its action bar);
   *  - `pen`: the last stroke came from a stylus.
   */
  z.object({
    type: z.literal("draft"),
    data: z.object({
      anchor: drawingAnchorSchema.nullable(),
      region: regionAnchorSchema.nullable(),
      rect: rect.nullable(),
      canUndo: z.boolean(),
      canRedo: z.boolean(),
      pen: z.boolean(),
    }),
  }),
  /**
   * The anchors of `setAnchors`, resolved: found?, top offset, and `heading`: the id of the outline
   * section the anchor is in; 0 before the first heading or when not found (also when an older bridge
   * leaves it out).
   */
  z.object({
    type: z.literal("anchors"),
    data: z.object({
      results: z
        .array(z.object({ id, ok: z.boolean(), top: z.number(), heading: headingId.catch(0) }))
        .max(5000),
    }),
  }),
  /**
   * The page's headings in document order (rendered ones with text): the app's outline. Sent at
   * start and whenever the list changed. Untrusted: text shown as plain text only; ids can repeat in
   * a forged list (the app keeps the first).
   */
  z.object({
    type: z.literal("outline"),
    data: z.object({
      items: z
        .array(
          z.object({
            id: headingId.min(1),
            level: z.number().int().min(1).max(6),
            text: z.string().max(MAX_OUTLINE_TEXT),
          }),
        )
        .max(MAX_OUTLINE_ITEMS),
    }),
  }),
  /** The section being read (a heading id; 0 above the first heading). Sent when it changes. */
  z.object({ type: z.literal("activeHeading"), data: z.object({ id: headingId }) }),
  /**
   * A click / tap on a comment highlight (text, element, region or drawing). `rect` is the part of
   * the highlight that was hit; `pointer` lets the app treat a tap differently from a click (a tap
   * shows the thread preview first: there is no hover on touch screens).
   */
  z.object({
    type: z.literal("focusThread"),
    data: z.object({ id, rect: rect.nullable().optional(), pointer: pointerKindSchema.optional() }),
  }),
  /**
   * The highlight under the pointer (mouse, or a hovering stylus), null when there is none.
   * `ids`: every highlighted thread under the pointer, the one `id` names first (at most 8);
   * `rect`: the part of the highlight under the pointer, for placing the thread preview.
   */
  z.object({
    type: z.literal("hoverThread"),
    data: z.object({
      id: id.nullable(),
      ids: z.array(id).max(8).optional(),
      rect: rect.nullable().optional(),
    }),
  }),
  /**
   * A stylus touched (or hovers over) the document in the Pointer tool with `penDraws` on: the app
   * switches to the Draw tool (freehand), whose scroll lock makes drawing reliable. That contact
   * itself draws nothing (a tap on a link, a control or a highlight stays a click).
   */
  z.object({ type: z.literal("penTool"), data: z.null() }),
  /**
   * Input diagnostics, only when the app enabled them (`BridgeConfig.debugInput`): the last input
   * events the bridge saw.
   */
  z.object({
    type: z.literal("inputLog"),
    data: z.object({
      events: z
        .array(
          z.object({
            t: z.number(),
            type: z.string().max(16),
            pointer: z.string().max(8),
            touchType: z.string().max(8),
            touches: z.number().int().min(0).max(20),
            cancelable: z.boolean(),
            cancelled: z.boolean(),
            tool: z.string().max(8),
            sy0: z.number(),
            sy1: z.number(),
            /** The scrolling pane under the contact, if any: its scrollTop before / a frame after. */
            py0: z.number().optional(),
            py1: z.number().optional(),
            n: z.number().int().min(1),
          }),
        )
        .max(60),
    }),
  }),
  /** The kind of pointer the user works with inside the document changed. */
  z.object({ type: z.literal("input"), data: z.object({ pointer: pointerKindSchema }) }),
  /**
   * A plain letter or digit key (no modifiers, not typed into a field) pressed while the document
   * has the focus: the app maps it to its tool shortcuts.
   */
  z.object({ type: z.literal("shortcut"), data: z.object({ key: z.string().regex(/^[a-z0-9]$/) }) }),
  z.object({ type: z.literal("cursor"), data: cursorSchema.nullable() }),
  z.object({ type: z.literal("viewport"), data: viewportSchema }),
  z.object({ type: z.literal("userScroll"), data: z.null() }),
  z.object({ type: z.literal("escape"), data: z.null() }),
  z.object({ type: z.literal("navigate"), data: z.object({ href: z.string().max(2000) }) }),
  z.object({ type: z.literal("openExternal"), data: z.object({ url: z.string().max(4000) }) }),
  z.object({ type: z.literal("height"), data: z.object({ height: z.number() }) }),
  /**
   * Thumbnail mode only (`BridgeConfig.thumb`, a miniature of the page in the app): where the first
   * anchor of `setAnchors` is, in viewport coordinates, after the bridge brought it into view (through
   * scroll containers) and to the middle of the viewport: `rect` its bounds, `base` its base element;
   * null when it does not resolve or cannot be brought into view. The frame draws nothing of ours;
   * the app draws the ink over the miniature. The app sends it only region anchors (never shapes).
   * Sent after every `setAnchors` and whenever it changes (load, fonts, images, DOM changes,
   * scrolling). The only message besides `ready` in that mode (`ready` also comes again at `load`).
   */
  z.object({
    type: z.literal("thumb"),
    data: z.object({
      rect: rect.nullable(),
      /** The anchor's base element (where the app draws its own ink / region box, over the page). */
      base: rect.nullable().optional(),
    }),
  }),
  /**
   * The answer to `setDraft` (once per `setDraft`): whether the sketch was put back, with the
   * request's `id` echoed (only the reply to the pending request counts). The usual `draft` follows.
   */
  z.object({ type: z.literal("restored"), data: z.object({ ok: z.boolean(), id: id.optional() }) }),
]);

export type BridgeMessage = z.infer<typeof bridgeMessageSchema>;

/** Every `type` the bridge may send (anything else is dropped unparsed). */
export const BRIDGE_MESSAGE_TYPES: ReadonlySet<BridgeMessage["type"]> = new Set(
  bridgeMessageSchema.options.map((o) => o.shape.type.value),
);

export function parseBridgeMessage(raw: unknown, token: string): BridgeMessage | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as { __sd?: unknown; type?: unknown; data?: unknown };
  if (r.__sd !== token) return null;
  const parsed = bridgeMessageSchema.safeParse({ type: r.type, data: r.data });
  return parsed.success ? parsed.data : null;
}

export interface BridgeAnchor {
  id: string;
  anchor: Anchor;
  resolved: boolean;
}

/** Which comment highlights the document draws: open threads, resolved ones, or both. */
export type HighlightFilter = "open" | "resolved" | "all";

export interface BridgePeer {
  connId: string;
  name: string;
  color: string;
  cursor: Cursor | null;
  selection: PresenceSelection | null;
}

export type ParentMessage =
  /** Threads to highlight. Region anchors are drawn as boxes, drawing anchors as their shapes. */
  | { type: "setAnchors"; data: { anchors: BridgeAnchor[]; show: HighlightFilter } }
  | { type: "setActive"; data: { id: string | null } }
  /** The anchor of the open composer (text, element or region; the unsent sketch is drawn anyway). */
  | { type: "setPending"; data: { anchor: Anchor | null } }
  | { type: "scrollTo"; data: { id?: string; anchor?: Anchor; flash?: boolean } }
  /** The active tool and the draw settings. Replaces the former `setPickMode` (= tool `select`). */
  | { type: "setTool"; data: ToolState }
  /** Act on the unsent sketch. `clear` empties it (also after it was posted) and its undo history. */
  | { type: "drawCommand"; data: { cmd: "undo" | "redo" | "clear" } }
  /**
   * Load `anchor` as the unsent sketch (with an empty undo history), e.g. after the frame was
   * reloaded under a sketch. Ignored when its base element is not found; answered with a `draft`.
   */
  | { type: "setDraft"; data: { anchor: DrawingAnchor; /** Echoed in `restored`. */ id?: string } }
  | { type: "setPeers"; data: { peers: BridgePeer[] } }
  | { type: "applyViewport"; data: { viewport: z.infer<typeof viewportSchema>; smooth?: boolean } }
  | { type: "clearSelection"; data: null }
  | { type: "scrollToHash"; data: { hash: string } }
  | { type: "requestViewport"; data: null }
  /**
   * `BridgeConfig.capture` (docs/concept-snapshot-previews.md): ask for a picture of the area around a
   * region or drawing anchor. Answered with `captured` (not part of `BridgeMessage`: it carries an
   * ArrayBuffer and is handled by `useComposerPicture`, outside the inbox).
   */
  | { type: "capture"; data: { id: string; anchor: Anchor } }
  /** Scroll heading `id` of the reported outline to the top (and flash it); unknown ids are ignored. */
  | { type: "scrollToHeading"; data: { id: number } };
