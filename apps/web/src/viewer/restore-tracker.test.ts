import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { postCompletion, RESTORE_TIMEOUT_MS, RestoreTracker } from "./restore-tracker";

describe("RestoreTracker", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("only the reply to the pending request settles it", () => {
    const t = new RestoreTracker();
    const req = t.start("index.html", "f1", () => {});
    expect(t.answer("r999", "f1")).toBeNull();
    expect(t.answer(undefined, "f1")).toBeNull();
    expect(t.answer(req.id, "f2")).toBeNull(); // from another frame instance
    expect(t.busy).toBe(true);
    expect(t.answer(req.id, "f1")).toMatchObject({ page: "index.html" });
    expect(t.busy).toBe(false);
  });

  it("a late reply to a timed-out request cannot settle the next one", () => {
    const t = new RestoreTracker();
    const timedOut = vi.fn();
    const a = t.start("index.html", "f1", timedOut);
    vi.advanceTimersByTime(RESTORE_TIMEOUT_MS);
    expect(timedOut).toHaveBeenCalledTimes(1);
    const bTimeout = vi.fn();
    const b = t.start("index.html", "f1", bTimeout);
    expect(t.answer(a.id, "f1")).toBeNull(); // A's late `restored { ok: false }`
    expect(t.busy).toBe(true);
    vi.advanceTimersByTime(RESTORE_TIMEOUT_MS - 1);
    expect(bTimeout).not.toHaveBeenCalled(); // A's reply did not cancel B's timer either
    expect(t.answer(b.id, "f1")).not.toBeNull();
  });

  it("a replaced frame takes its pending request and timer with it", () => {
    const t = new RestoreTracker();
    const onTimeout = vi.fn();
    t.start("index.html", "f1", onTimeout);
    t.frameGone("f2"); // another instance: no effect
    expect(t.busy).toBe(true);
    t.frameGone("f1");
    expect(t.busy).toBe(false);
    vi.advanceTimersByTime(RESTORE_TIMEOUT_MS * 2);
    expect(onTimeout).not.toHaveBeenCalled(); // no toast later for the page just left
  });
});

describe("postCompletion", () => {
  const start = { page: "index.html", frameKey: "index.html@2:1", json: '{"s":1}' };
  const at = (page: string, frameKey: string) => ({ page, frameKey, readOnly: false });

  it("clears the originating instance still showing the submitted sketch", () => {
    expect(postCompletion(true, start, at("index.html", start.frameKey), start.json)).toEqual({
      clear: true,
      restore: false,
      here: true,
    });
  });
  it("clears nothing in a replacement frame, even one that has not said ready yet", () => {
    // the replacement is mounted (new key) though its bridge is not up: another instance
    const r = postCompletion(true, start, at("notes.html", "notes.html@2:2"), null);
    expect(r).toEqual({ clear: false, restore: false, here: false });
  });
  it("clears nothing after out and back (a new instance of the same page)", () => {
    const r = postCompletion(true, start, at("index.html", "index.html@2:3"), start.json);
    expect(r.clear).toBe(false);
    expect(r.here).toBe(false);
  });
  it("clears nothing when the sketch changed since it was submitted", () => {
    expect(postCompletion(true, start, at("index.html", start.frameKey), '{"s":2}').clear).toBe(false);
  });
  it("after a failure, puts a held-back sketch into the user's new frame of that page", () => {
    expect(postCompletion(false, start, at("index.html", "index.html@2:3"), null).restore).toBe(true);
    expect(postCompletion(false, start, at("index.html", start.frameKey), start.json).restore).toBe(false);
    expect(postCompletion(false, start, at("notes.html", "notes.html@2:4"), null).restore).toBe(false);
  });
});
