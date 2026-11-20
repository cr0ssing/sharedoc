import { createStore, type Store } from "@/lib/store";
import { settle, type Settled } from "@/lib/utils";
import type { Comment, CommentListResponse, CommentThread } from "@sharedoc/shared";
import { mergeSnapshot, removeComment, toggleReactionLocally, upsertComment } from "./threads";

type Change = { kind: "upsert"; comment: Comment } | { kind: "remove"; id: string; parentId: string | null };

/**
 * The comment threads of one document, as an external store (read with `useStore(comments.threads)`).
 * `null` until the first load. REST responses and WebSocket events are merged in by id and may arrive
 * in any order:
 *  - a comment is never replaced by an older state (`updatedAt`, see `upsertComment`);
 *  - deleted ids are remembered for the session (tombstones), so a late response or snapshot cannot
 *    bring a deleted comment back;
 *  - changes that arrive while a snapshot (full list) is loading are applied right away AND replayed on
 *    top of the snapshot when it lands, so the snapshot cannot drop them.
 */
export class CommentsStore {
  readonly threads: Store<CommentThread[] | null> = createStore<CommentThread[] | null>(null);
  private readonly fetchList: () => Promise<CommentListResponse>;
  private requestSeq = 0;
  private inFlight = 0;
  private buffered: Change[] = [];
  private readonly tombstones = new Set<string>();

  constructor(fetchList: () => Promise<CommentListResponse>) {
    this.fetchList = fetchList;
  }

  /** Fetch all threads. Only the newest request's result is applied. */
  async load(): Promise<Settled<CommentListResponse>> {
    const seq = ++this.requestSeq;
    this.inFlight++;
    const res = await settle(this.fetchList());
    this.inFlight--;
    if (res.ok && seq === this.requestSeq) {
      let next = mergeSnapshot(this.threads.get(), res.value.threads, this.tombstones);
      for (const change of this.buffered) next = this.applyTo(next, change);
      this.threads.set(next);
    }
    if (this.inFlight === 0) this.buffered = [];
    return res;
  }

  upsert(comment: Comment) {
    this.change({ kind: "upsert", comment });
  }

  remove(commentId: string, parentId: string | null) {
    this.change({ kind: "remove", id: commentId, parentId });
  }

  /** Optimistic reaction toggle; the server response / WebSocket event is authoritative. */
  toggleReaction(commentId: string, emoji: string, authorId: string, authorName: string) {
    this.threads.set((t) => (t ? toggleReactionLocally(t, commentId, emoji, authorId, authorName) : t));
  }

  private change(change: Change) {
    if (change.kind === "remove") {
      this.tombstones.add(change.id);
      // deleting a root deletes its replies
      const root = this.threads.get()?.find((t) => t.id === change.id);
      for (const r of root?.replies ?? []) this.tombstones.add(r.id);
    }
    if (this.inFlight > 0) this.buffered.push(change);
    this.threads.set((t) => (t ? this.applyTo(t, change) : t));
  }

  private applyTo(threads: CommentThread[], change: Change): CommentThread[] {
    if (change.kind === "remove") return removeComment(threads, change.id, change.parentId);
    const c = change.comment;
    if (this.tombstones.has(c.id) || (c.parentId !== null && this.tombstones.has(c.parentId))) return threads;
    return upsertComment(threads, c);
  }
}
