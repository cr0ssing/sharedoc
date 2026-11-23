import type { Comment, CommentListResponse, CommentThread } from "@sharedoc/shared";
import { describe, expect, it } from "vitest";
import { CommentsStore } from "./comments-store";

const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();

function comment(id: string, opts: Partial<Comment> = {}): Comment {
  return {
    id,
    docId: "doc",
    parentId: null,
    body: id,
    author: { id: "author-0001", name: "A", kind: "human" },
    anchor: null,
    anchorStatus: "none",
    resolved: false,
    resolvedBy: null,
    resolvedAt: null,
    version: 1,
    reactions: [],
    createdAt: at(0),
    updatedAt: at(0),
    edited: false,
    snapshot: null,
    images: [],
    ...opts,
  };
}
const thread = (c: Comment, replies: Comment[] = []): CommentThread => ({ ...c, replies });
const list = (threads: CommentThread[]): CommentListResponse => ({ docId: "doc", version: 1, threads });

/** A store whose snapshot requests are resolved by the test. */
function setup() {
  const pending: ((r: CommentListResponse) => void)[] = [];
  const store = new CommentsStore(() => new Promise((resolve) => pending.push(resolve)));
  return { store, respond: (threads: CommentThread[]) => pending.shift()!(list(threads)) };
}

describe("CommentsStore", () => {
  it("replays events that arrive while the snapshot is loading on top of it", async () => {
    const { store, respond } = setup();
    const loading = store.load();
    // the snapshot was taken before these happened
    store.upsert(comment("new", { createdAt: at(5), updatedAt: at(5) }));
    store.upsert(comment("r1", { parentId: "old", updatedAt: at(6) }));
    store.upsert(comment("old", { body: "edited", updatedAt: at(7) }));
    respond([thread(comment("old"))]);
    await loading;
    const threads = store.threads.get()!;
    expect(threads.map((t) => t.id)).toEqual(["old", "new"]);
    expect(threads[0]!.body).toBe("edited");
    expect(threads[0]!.replies.map((r) => r.id)).toEqual(["r1"]);
  });

  it("a delete during a snapshot load is not undone by the snapshot", async () => {
    const { store, respond } = setup();
    const first = store.load();
    respond([thread(comment("a")), thread(comment("b"))]);
    await first;
    const reload = store.load();
    store.remove("a", null);
    respond([thread(comment("a")), thread(comment("b"))]); // taken before the delete
    await reload;
    expect(store.threads.get()!.map((t) => t.id)).toEqual(["b"]);
  });

  it("never replaces a comment with an older state (late mutation response)", async () => {
    const { store, respond } = setup();
    const first = store.load();
    respond([thread(comment("a"))]);
    await first;
    store.upsert(comment("a", { resolved: true, updatedAt: at(9) })); // WebSocket event, newer
    store.upsert(comment("a", { body: "late response", updatedAt: at(3) })); // delayed REST response
    expect(store.threads.get()![0]).toMatchObject({ resolved: true, body: "a" });
    store.upsert(comment("a", { body: "same instant", updatedAt: at(9) }));
    expect(store.threads.get()![0]!.body).toBe("same instant");
  });

  it("a late response or event cannot resurrect a deleted thread or reply", async () => {
    const { store, respond } = setup();
    const first = store.load();
    respond([thread(comment("a"), [comment("r", { parentId: "a" })]), thread(comment("b"))]);
    await first;
    store.remove("a", null);
    store.upsert(comment("a", { updatedAt: at(30) }));
    store.upsert(comment("r", { parentId: "a", updatedAt: at(30) }));
    expect(store.threads.get()!.map((t) => t.id)).toEqual(["b"]);
    // a stale snapshot that still lists them
    const reload = store.load();
    respond([thread(comment("a"), [comment("r", { parentId: "a" })]), thread(comment("b"))]);
    await reload;
    expect(store.threads.get()!.map((t) => t.id)).toEqual(["b"]);
  });

  it("keeps a newer local state over an older snapshot copy", async () => {
    const { store, respond } = setup();
    const first = store.load();
    respond([thread(comment("a"))]);
    await first;
    store.upsert(comment("a", { body: "newer", updatedAt: at(20) }));
    const reload = store.load();
    respond([thread(comment("a", { updatedAt: at(10) }))]);
    await reload;
    expect(store.threads.get()![0]!.body).toBe("newer");
  });

  it("only the newest of overlapping snapshots is applied, with everything buffered since", async () => {
    const { store, respond } = setup();
    const one = store.load();
    store.upsert(comment("x", { updatedAt: at(1) }));
    const two = store.load();
    respond([thread(comment("stale"))]); // first request: superseded
    await one;
    expect(store.threads.get()).toBeNull();
    respond([thread(comment("fresh"))]);
    await two;
    expect(store.threads.get()!.map((t) => t.id)).toEqual(["fresh", "x"]);
  });
});
