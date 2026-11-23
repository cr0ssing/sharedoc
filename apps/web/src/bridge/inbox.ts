import { BRIDGE_MESSAGE_TYPES, type BridgeMessage } from "./protocol";

/**
 * Bridge → parent traffic is untrusted: the document's own scripts share the bridge's realm and can
 * read the channel token, so they can post anything, as often as they like. The inbox sits between
 * the raw messages and React state / the WebSocket, and gates them BEFORE the costly work (measuring
 * and schema-parsing a message, which can be large):
 *  - a message's `type` is read first; unknown types are dropped unparsed;
 *  - continuous kinds (pointer, scroll, selection, hover, draft, …) are coalesced: only the latest raw
 *    message of a kind is kept and parsed + delivered at most every `COALESCE_MS` (≈15/s);
 *  - discrete kinds (pick, focus, link clicks, …) take a token from a small bucket per kind first and
 *    are parsed only then; bursts are dropped;
 *  - `ready` is accepted once per frame (the first valid one).
 * `parse` does the size cap (see `MAX_MESSAGE_BYTES`) and validation.
 */
export const COALESCE_MS = 66;
export const MAX_MESSAGE_BYTES = 512 * 1024;

const COALESCED = new Set<BridgeMessage["type"]>([
  "selection",
  "pickHover",
  "altPick",
  "anchors",
  "outline",
  "activeHeading",
  "draft",
  "input",
  "hoverThread",
  "cursor",
  "viewport",
  "userScroll",
  "height",
  "thumb",
  "inputLog",
]);
/** Discrete kinds: tokens per second (also the burst size). */
const RATES: Partial<Record<BridgeMessage["type"], number>> = {
  pick: 2,
  region: 2,
  shortcut: 10,
  focusThread: 4,
  restored: 4,
  penTool: 2,
  // before parsing a `ready` (malformed ones in a loop are not sized and parsed one by one)
  ready: 4,
  escape: 4,
  navigate: 1,
  openExternal: 1,
};

/** Rough size of a structured-cloned message; Infinity when it cannot be measured (e.g. cycles). */
export function messageSize(data: unknown): number {
  try {
    return JSON.stringify(data)?.length ?? 0;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

type Kind = BridgeMessage["type"];

/** The `type` of a raw message when it is one the bridge sends, else null (cheap: no parsing). */
function kindOf(raw: unknown): Kind | null {
  if (!raw || typeof raw !== "object") return null;
  const type = (raw as { type?: unknown }).type;
  return typeof type === "string" && BRIDGE_MESSAGE_TYPES.has(type as Kind) ? (type as Kind) : null;
}

export class BridgeInbox {
  private readonly deliver: (msg: BridgeMessage) => void;
  private readonly parse: (raw: unknown) => BridgeMessage | null;
  private readonly now: () => number;
  private readonly latest = new Map<Kind, unknown>();
  private readonly lastSent = new Map<BridgeMessage["type"], number>();
  private readonly timers = new Map<BridgeMessage["type"], ReturnType<typeof setTimeout>>();
  private readonly buckets = new Map<BridgeMessage["type"], { tokens: number; at: number }>();
  private readySeen = false;
  private closed = false;

  constructor(
    deliver: (msg: BridgeMessage) => void,
    parse: (raw: unknown) => BridgeMessage | null,
    now: () => number = () => Date.now(),
    /** Accept `ready` again (a miniature: every load of its frame is a new document instance). */
    private readonly repeatReady = false,
  ) {
    this.deliver = deliver;
    this.parse = parse;
    this.now = now;
  }

  /** A raw message from the frame (its source and channel token already checked). */
  push(raw: unknown) {
    if (this.closed) return;
    const kind = kindOf(raw);
    if (!kind) return;
    if (kind === "ready") {
      if (this.readySeen && !this.repeatReady) return;
      if (!this.take(kind)) return;
      const msg = this.parse(raw);
      if (msg?.type !== "ready") return;
      this.readySeen = true;
      this.deliver(msg);
      return;
    }
    if (COALESCED.has(kind)) {
      this.coalesce(kind, raw);
      return;
    }
    if (!this.take(kind)) return;
    const msg = this.parse(raw);
    if (msg && msg.type === kind) this.deliver(msg);
  }

  /** Stop delivering (frame unmounted). */
  close() {
    this.closed = true;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }

  private coalesce(type: Kind, raw: unknown) {
    this.latest.set(type, raw);
    if (this.timers.has(type)) return;
    const wait = (this.lastSent.get(type) ?? Number.NEGATIVE_INFINITY) + COALESCE_MS - this.now();
    if (wait <= 0) {
      this.flush(type);
      return;
    }
    this.timers.set(
      type,
      setTimeout(() => {
        this.timers.delete(type);
        this.flush(type);
      }, wait),
    );
  }

  private flush(type: Kind) {
    if (!this.latest.has(type) || this.closed) return;
    const raw = this.latest.get(type);
    this.latest.delete(type);
    this.lastSent.set(type, this.now());
    const msg = this.parse(raw);
    if (msg && msg.type === type) this.deliver(msg);
  }

  private take(type: BridgeMessage["type"]) {
    const rate = RATES[type] ?? 4;
    const t = this.now();
    const b = this.buckets.get(type) ?? { tokens: rate, at: t };
    b.tokens = Math.min(rate, b.tokens + ((t - b.at) / 1000) * rate);
    b.at = t;
    this.buckets.set(type, b);
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }
}
