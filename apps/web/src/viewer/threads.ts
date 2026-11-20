import type { Comment, CommentThread } from "@sharedoc/shared";

/**
 * Pure reducers that keep the thread list consistent with REST responses and WebSocket events (dedupe
 * by id). Responses and events can arrive in any order, so a comment is never replaced by a state with
 * an older `updatedAt` (the server bumps it strictly on every change).
 */

/** `next` is an older state of the same comment than `current`. */
export function isOlder(next: Comment, current: Comment) {
  return next.updatedAt < current.updatedAt;
}

export function upsertComment(threads: CommentThread[], c: Comment): CommentThread[] {
  if (c.parentId === null) {
    const i = threads.findIndex((t) => t.id === c.id);
    if (i < 0) return [...threads, { ...c, replies: [] }];
    if (isOlder(c, threads[i]!)) return threads;
    const next = threads.slice();
    next[i] = { ...c, replies: threads[i]!.replies };
    return next;
  }
  const i = threads.findIndex((t) => t.id === c.parentId);
  if (i < 0) return threads; // parent unknown (e.g. filtered) — a refetch will pick it up
  const t = threads[i]!;
  const j = t.replies.findIndex((r) => r.id === c.id);
  if (j >= 0 && isOlder(c, t.replies[j]!)) return threads;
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

/**
 * A fresh list from the server, reconciled with what we have: deleted ids (`tombstones`) stay deleted,
 * and a comment we already hold in a newer state is kept.
 */
export function mergeSnapshot(
  current: CommentThread[] | null,
  snapshot: CommentThread[],
  tombstones: ReadonlySet<string>,
): CommentThread[] {
  const known = new Map<string, Comment>();
  for (const t of current ?? []) {
    known.set(t.id, t);
    for (const r of t.replies) known.set(r.id, r);
  }
  const pick = (c: Comment): Comment => {
    const k = known.get(c.id);
    return k && isOlder(c, k) ? k : c;
  };
  return snapshot
    .filter((t) => !tombstones.has(t.id))
    .map((t) => {
      const replies = t.replies.filter((r) => !tombstones.has(r.id)).map(pick);
      return { ...pick(t), replies };
    });
}
