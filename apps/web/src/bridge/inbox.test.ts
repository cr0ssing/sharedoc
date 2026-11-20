import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgeInbox, COALESCE_MS, messageSize } from "./inbox";
import type { BridgeMessage } from "./protocol";

const cursor = (fx: number): BridgeMessage => ({ type: "cursor", data: { selector: "body", fx, fy: 0 } });

describe("BridgeInbox", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("coalesces a flood of cursor messages to the latest, at most every COALESCE_MS", () => {
    const got: BridgeMessage[] = [];
    const inbox = new BridgeInbox((m) => got.push(m));
    for (let i = 0; i < 1000; i++) inbox.push(cursor(i / 1000));
    expect(got).toHaveLength(1); // the first goes out at once
    vi.advanceTimersByTime(COALESCE_MS);
    expect(got).toHaveLength(2);
    expect(got[1]).toEqual(cursor(999 / 1000)); // only the latest of the burst
    // ~1 s of continuous input → about 15 deliveries
    for (let t = 0; t < 1000; t += 5) {
      inbox.push(cursor(t / 1000));
      vi.advanceTimersByTime(5);
    }
    expect(got.length - 2).toBeLessThanOrEqual(16);
  });

  it("rate-limits discrete kinds; navigation and external links at most one per second", () => {
    const got: BridgeMessage[] = [];
    const inbox = new BridgeInbox((m) => got.push(m));
    for (let i = 0; i < 10; i++) inbox.push({ type: "navigate", data: { href: `p${i}.html` } });
    for (let i = 0; i < 10; i++) inbox.push({ type: "openExternal", data: { url: "https://example.com" } });
    expect(got.map((m) => m.type)).toEqual(["navigate", "openExternal"]);
    vi.advanceTimersByTime(1000);
    inbox.push({ type: "navigate", data: { href: "x.html" } });
    expect(got).toHaveLength(3);
  });

  it("accepts ready once and nothing after close", () => {
    const got: BridgeMessage[] = [];
    const inbox = new BridgeInbox((m) => got.push(m));
    const ready: BridgeMessage = { type: "ready", data: { title: "t", height: 1, highlights: true } };
    inbox.push(ready);
    inbox.push(ready);
    inbox.close();
    inbox.push({ type: "escape", data: null });
    expect(got).toEqual([ready]);
  });

  it("measures message size (cycles count as too large)", () => {
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    expect(messageSize(cyclic)).toBe(Number.POSITIVE_INFINITY);
    expect(messageSize({ a: "x".repeat(10) })).toBeGreaterThan(10);
  });
});
