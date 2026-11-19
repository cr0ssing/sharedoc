import { api } from "@/lib/api";
import { createStore, type Store } from "@/lib/store";
import { settle, type Settled } from "@/lib/utils";
import type { Comment, CommentListResponse, CommentThread } from "@sharedoc/shared";
import { removeComment, toggleReactionLocally, upsertComment } from "./threads";

/**
 * The comment threads of one document, as an external store (read with `useStore(comments.threads)`).
 * `null` until the first load. REST responses and WebSocket events are merged in by id.
 */
export class CommentsStore {
  readonly threads: Store<CommentThread[] | null> = createStore<CommentThread[] | null>(null);
  private readonly docId: string;
  private requestSeq = 0;

  constructor(docId: string) {
    this.docId = docId;
  }

  /** Fetch all threads. Only the newest request's result is applied. */
  async load(): Promise<Settled<CommentListResponse>> {
    const seq = ++this.requestSeq;
    const res = await settle(api.listComments(this.docId));
    if (res.ok && seq === this.requestSeq) this.threads.set(res.value.threads);
    return res;
  }

  upsert(comment: Comment) {
    this.threads.set((t) => (t ? upsertComment(t, comment) : t));
  }

  remove(commentId: string, parentId: string | null) {
    this.threads.set((t) => (t ? removeComment(t, commentId, parentId) : t));
  }

  /** Optimistic reaction toggle; the server response / WebSocket event is authoritative. */
  toggleReaction(commentId: string, emoji: string, authorId: string, authorName: string) {
    this.threads.set((t) => (t ? toggleReactionLocally(t, commentId, emoji, authorId, authorName) : t));
  }
}
