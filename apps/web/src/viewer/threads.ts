import type { Comment, CommentThread } from "@sharedoc/shared";

/** Pure reducers that keep the thread list consistent with REST responses and WebSocket events (dedupe by id). */

export function upsertComment(threads: CommentThread[], c: Comment): CommentThread[] {
  if (c.parentId === null) {
    const i = threads.findIndex((t) => t.id === c.id);
    if (i < 0) return [...threads, { ...c, replies: [] }];
    const next = threads.slice();
    next[i] = { ...c, replies: threads[i]!.replies };
    return next;
  }
  const i = threads.findIndex((t) => t.id === c.parentId);
  if (i < 0) return threads; // parent unknown (e.g. filtered) — a refetch will pick it up
  const t = threads[i]!;
  const j = t.replies.findIndex((r) => r.id === c.id);
  const replies = j < 0 ? [...t.replies, c] : t.replies.map((r) => (r.id === c.id ? c : r));
  replies.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const next = threads.slice();
  next[i] = { ...t, replies };
  return next;
}

export function removeComment(
  threads: CommentThread[],
  commentId: string,
  parentId: string | null,
): CommentThread[] {
  if (!parentId) {
    if (threads.some((t) => t.id === commentId)) return threads.filter((t) => t.id !== commentId);
    // unknown parent info: try replies
  }
  let changed = false;
  const next = threads
    .filter((t) => {
      if (t.id === commentId) {
        changed = true;
        return false;
      }
      return true;
    })
    .map((t) => {
      if (!t.replies.some((r) => r.id === commentId)) return t;
      changed = true;
      return { ...t, replies: t.replies.filter((r) => r.id !== commentId) };
    });
  return changed ? next : threads;
}

export function findComment(threads: CommentThread[], id: string): Comment | null {
  for (const t of threads) {
    if (t.id === id) return t;
    const r = t.replies.find((x) => x.id === id);
    if (r) return r;
  }
  return null;
}

/** Optimistically toggle `emoji` for the given author. */
export function toggleReactionLocally(
  threads: CommentThread[],
  commentId: string,
  emoji: string,
  authorId: string,
  authorName: string,
) {
  const c = findComment(threads, commentId);
  if (!c) return threads;
  const has = c.reactions.some((r) => r.emoji === emoji && r.authors.some((a) => a.id === authorId));
  let reactions = c.reactions.map((r) =>
    r.emoji !== emoji
      ? r
      : {
          ...r,
          authors: has
            ? r.authors.filter((a) => a.id !== authorId)
            : [...r.authors, { id: authorId, name: authorName }],
        },
  );
  if (!has && !reactions.some((r) => r.emoji === emoji))
    reactions = [...reactions, { emoji, authors: [{ id: authorId, name: authorName }] }];
  return upsertComment(threads, { ...c, reactions: reactions.filter((r) => r.authors.length > 0) });
}
