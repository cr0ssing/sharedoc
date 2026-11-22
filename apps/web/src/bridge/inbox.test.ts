import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgeInbox, COALESCE_MS, messageSize } from "./inbox";
import { parseBridgeMessage, type BridgeMessage } from "./protocol";

/** The inboxes here parse like the app's frame does (token "t"); `raw` wraps a message for it. */
const parse = (raw: unknown) => parseBridgeMessage(raw, "t");
const raw = (m: BridgeMessage) => ({ __sd: "t", ...m });

const cursor = (fx: number): BridgeMessage => ({ type: "cursor", data: { selector: "body", fx, fy: 0 } });

describe("BridgeInbox", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("coalesces a flood of cursor messages to the latest, at most every COALESCE_MS", () => {
    const got: BridgeMessage[] = [];
    const inbox = new BridgeInbox((m) => got.push(m), parse);
    for (let i = 0; i < 1000; i++) inbox.push(raw(cursor(i / 1000)));
    expect(got).toHaveLength(1); // the first goes out at once
    vi.advanceTimersByTime(COALESCE_MS);
    expect(got).toHaveLength(2);
    expect(got[1]).toEqual(cursor(999 / 1000)); // only the latest of the burst
    // ~1 s of continuous input → about 15 deliveries
    for (let t = 0; t < 1000; t += 5) {
      inbox.push(raw(cursor(t / 1000)));
      vi.advanceTimersByTime(5);
    }
    expect(got.length - 2).toBeLessThanOrEqual(16);
  });

  it("rate-limits discrete kinds; navigation and external links at most one per second", () => {
    const got: BridgeMessage[] = [];
    const inbox = new BridgeInbox((m) => got.push(m), parse);
    for (let i = 0; i < 10; i++) inbox.push(raw({ type: "navigate", data: { href: `p${i}.html` } }));
    for (let i = 0; i < 10; i++)
      inbox.push(raw({ type: "openExternal", data: { url: "https://example.com" } }));
    expect(got.map((m) => m.type)).toEqual(["navigate", "openExternal"]);
    vi.advanceTimersByTime(1000);
    inbox.push(raw({ type: "navigate", data: { href: "x.html" } }));
    expect(got).toHaveLength(3);
  });

  it("accepts ready once and nothing after close", () => {
    const got: BridgeMessage[] = [];
    const inbox = new BridgeInbox((m) => got.push(m), parse);
    const ready: BridgeMessage = { type: "ready", data: { title: "t", height: 1, highlights: true } };
    inbox.push(raw(ready));
    inbox.push(raw(ready));
    inbox.close();
    inbox.push(raw({ type: "escape", data: null }));
    expect(got).toEqual([ready]);
  });

  it("parses a burst of a coalesced kind once per window, and unknown types never", () => {
    const spy = vi.fn(parse);
    const got: BridgeMessage[] = [];
    const inbox = new BridgeInbox((m) => got.push(m), spy);
    const draft = (n: number) =>
      raw({
        type: "draft",
        data: {
          anchor: null,
          region: null,
          rect: { x: n, y: 0, w: 1, h: 1 },
          canUndo: false,
          canRedo: false,
          pen: false,
        },
      });
    for (let i = 0; i < 500; i++) inbox.push(draft(i));
    expect(spy).toHaveBeenCalledTimes(1); // the first goes out at once
    vi.advanceTimersByTime(COALESCE_MS);
    expect(spy).toHaveBeenCalledTimes(2); // then only the latest of the burst
    expect(got.at(-1)).toMatchObject({ type: "draft", data: { rect: { x: 499 } } });
    for (let i = 0; i < 100; i++) inbox.push({ __sd: "t", type: "nope", data: "x".repeat(1000) });
    vi.advanceTimersByTime(COALESCE_MS);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("takes the rate token before parsing a discrete kind", () => {
    const spy = vi.fn(parse);
    const inbox = new BridgeInbox(() => {}, spy);
    for (let i = 0; i < 50; i++) inbox.push(raw({ type: "escape", data: null }));
    expect(spy).toHaveBeenCalledTimes(4); // the bucket of a default discrete kind
  });

  it("rate-gates ready before parsing it; a miniature's inbox accepts it again", () => {
    const spy = vi.fn(parse);
    const main = new BridgeInbox(() => {}, spy);
    for (let i = 0; i < 100; i++) main.push({ __sd: "t", type: "ready", data: { bad: "x".repeat(100) } });
    expect(spy.mock.calls.length).toBeLessThanOrEqual(4);
    const got: BridgeMessage[] = [];
    const mini = new BridgeInbox((m) => got.push(m), parse, undefined, true);
    const ready = raw({ type: "ready", data: { title: "t", height: 1, highlights: true } });
    mini.push(ready);
    mini.push(ready);
    expect(got).toHaveLength(2);
  });

  it("drops invalid messages after the gate", () => {
    const got: BridgeMessage[] = [];
    const inbox = new BridgeInbox((m) => got.push(m), parse);
    inbox.push({ __sd: "t", type: "region", data: { anchor: { type: "nope" } } });
    inbox.push({ __sd: "wrong", type: "escape", data: null });
    expect(got).toEqual([]);
  });

  it("measures message size (cycles count as too large)", () => {
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    expect(messageSize(cyclic)).toBe(Number.POSITIVE_INFINITY);
    expect(messageSize({ a: "x".repeat(10) })).toBeGreaterThan(10);
  });
});
