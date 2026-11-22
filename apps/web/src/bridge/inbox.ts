import type { BridgeMessage } from "./protocol";

/**
 * Bridge → parent traffic is untrusted: the document's own scripts share the bridge's realm and can
 * read the channel token, so they can post anything, as often as they like. The inbox sits between
 * the validated messages and React state / the WebSocket:
 *  - continuous kinds (pointer, scroll, selection, hover, …) are coalesced: only the latest message of
 *    a kind is kept and delivered at most every `COALESCE_MS` (≈15/s);
 *  - discrete kinds (pick, focus, link clicks, …) go through a small token bucket per kind; bursts are
 *    dropped;
 *  - `ready` is accepted once per frame.
 * Message size is capped before parsing (see `MAX_MESSAGE_BYTES`).
 */
export const COALESCE_MS = 66;
export const MAX_MESSAGE_BYTES = 512 * 1024;

const COALESCED = new Set<BridgeMessage["type"]>([
  "selection",
  "pickHover",
  "altPick",
  "anchors",
  "draft",
  "input",
  "hoverThread",
  "cursor",
  "viewport",
  "userScroll",
  "height",
]);
/** Discrete kinds: tokens per second (also the burst size). */
const RATES: Partial<Record<BridgeMessage["type"], number>> = {
  pick: 2,
  region: 2,
  shortcut: 10,
  focusThread: 4,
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

export class BridgeInbox {
  private readonly deliver: (msg: BridgeMessage) => void;
  private readonly now: () => number;
  private readonly latest = new Map<BridgeMessage["type"], BridgeMessage>();
  private readonly lastSent = new Map<BridgeMessage["type"], number>();
  private readonly timers = new Map<BridgeMessage["type"], ReturnType<typeof setTimeout>>();
  private readonly buckets = new Map<BridgeMessage["type"], { tokens: number; at: number }>();
  private readySeen = false;
  private closed = false;

  constructor(deliver: (msg: BridgeMessage) => void, now: () => number = () => Date.now()) {
    this.deliver = deliver;
    this.now = now;
  }

  push(msg: BridgeMessage) {
    if (this.closed) return;
    if (msg.type === "ready") {
      if (this.readySeen) return;
      this.readySeen = true;
      this.deliver(msg);
      return;
    }
    if (COALESCED.has(msg.type)) {
      this.coalesce(msg);
      return;
    }
    if (this.take(msg.type)) this.deliver(msg);
  }

  /** Stop delivering (frame unmounted). */
  close() {
    this.closed = true;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }

  private coalesce(msg: BridgeMessage) {
    const type = msg.type;
    this.latest.set(type, msg);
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

  private flush(type: BridgeMessage["type"]) {
    const msg = this.latest.get(type);
    if (!msg || this.closed) return;
    this.latest.delete(type);
    this.lastSent.set(type, this.now());
    this.deliver(msg);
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
