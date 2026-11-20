import {
  anchorSchema,
  cursorSchema,
  elementAnchorSchema,
  viewportSchema,
  type Anchor,
  type Cursor,
} from "@sharedoc/shared";
import { z } from "zod";

/**
 * Parent ↔ bridge protocol. Messages from the bridge are untrusted (the document's own scripts
 * share its realm), so every one is validated here and only used as data.
 */

const rect = z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() });
const point = z.object({ x: z.number(), y: z.number() });
const id = z.string().max(100);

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
  z.object({
    type: z.literal("anchors"),
    data: z.object({ results: z.array(z.object({ id, ok: z.boolean(), top: z.number() })).max(5000) }),
  }),
  z.object({ type: z.literal("focusThread"), data: z.object({ id }) }),
  z.object({ type: z.literal("hoverThread"), data: z.object({ id: id.nullable() }) }),
  z.object({ type: z.literal("cursor"), data: cursorSchema.nullable() }),
  z.object({ type: z.literal("viewport"), data: viewportSchema }),
  z.object({ type: z.literal("userScroll"), data: z.null() }),
  z.object({ type: z.literal("escape"), data: z.null() }),
  z.object({ type: z.literal("navigate"), data: z.object({ href: z.string().max(2000) }) }),
  z.object({ type: z.literal("openExternal"), data: z.object({ url: z.string().max(4000) }) }),
  z.object({ type: z.literal("height"), data: z.object({ height: z.number() }) }),
]);

export type BridgeMessage = z.infer<typeof bridgeMessageSchema>;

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
  selection: Anchor | null;
}

export type ParentMessage =
  | { type: "setAnchors"; data: { anchors: BridgeAnchor[]; show: HighlightFilter } }
  | { type: "setActive"; data: { id: string | null } }
  | { type: "setPending"; data: { anchor: Anchor | null } }
  | { type: "scrollTo"; data: { id?: string; anchor?: Anchor; flash?: boolean } }
  | { type: "setPickMode"; data: { on: boolean } }
  | { type: "setPeers"; data: { peers: BridgePeer[] } }
  | { type: "applyViewport"; data: { viewport: z.infer<typeof viewportSchema>; smooth?: boolean } }
  | { type: "clearSelection"; data: null }
  | { type: "scrollToHash"; data: { hash: string } }
  | { type: "requestViewport"; data: null };
