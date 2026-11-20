/** Comment persistence and serialisation to the shared `Comment` / `CommentThread` shapes. */
import type { Anchor, AnchorStatus, AuthorKind, Comment, CommentThread, Reaction } from "@sharedoc/shared";
import type { Sql } from "./db.ts";

interface CommentRow {
  id: string;
  doc_id: string;
  parent_id: string | null;
  body: string;
  author_id: string;
  author_name: string;
  author_kind: string;
  anchor: Anchor | null;
  anchor_status: string;
  resolved: boolean;
  resolved_by: string | null;
  resolved_at: Date | null;
  version: number;
  created_at: Date;
  updated_at: Date;
  edited: boolean;
}

interface ReactionRow {
  comment_id: string;
  emoji: string;
  author_id: string;
  author_name: string;
}

export interface StoredComment {
  id: string;
  docId: string;
  parentId: string | null;
  authorId: string;
  anchor: Anchor | null;
  resolved: boolean;
}

function toComment(r: CommentRow, reactions: Reaction[]): Comment {
  return {
    id: r.id,
    docId: r.doc_id,
    parentId: r.parent_id,
    body: r.body,
    author: { id: r.author_id, name: r.author_name, kind: r.author_kind as AuthorKind },
    anchor: r.anchor,
    anchorStatus: r.anchor_status as AnchorStatus,
    resolved: r.resolved,
    resolvedBy: r.resolved_by,
    resolvedAt: r.resolved_at?.toISOString() ?? null,
    version: r.version,
    reactions,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    edited: r.edited,
  };
}

/** Aggregates reaction rows (ordered by seq) into emoji groups in first-seen order. */
export function aggregateReactions(rows: ReactionRow[]): Map<string, Reaction[]> {
  const out = new Map<string, Reaction[]>();
  for (const r of rows) {
    let list = out.get(r.comment_id);
    if (!list) out.set(r.comment_id, (list = []));
    let group = list.find((g) => g.emoji === r.emoji);
    if (!group) list.push((group = { emoji: r.emoji, authors: [] }));
    group.authors.push({ id: r.author_id, name: r.author_name });
  }
  return out;
}

async function hydrate(sql: Sql, rows: CommentRow[]): Promise<Comment[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const reactionRows = await sql<ReactionRow[]>`
    SELECT comment_id, emoji, author_id, author_name FROM reactions WHERE comment_id = ANY(${ids}) ORDER BY seq`;
  const byComment = aggregateReactions(reactionRows);
  return rows.map((r) => toComment(r, byComment.get(r.id) ?? []));
}

export async function getComment(sql: Sql, docId: string, id: string): Promise<Comment | null> {
  const rows = await sql<CommentRow[]>`SELECT * FROM comments WHERE doc_id = ${docId} AND id = ${id}`;
  const [c] = await hydrate(sql, rows);
  return c ?? null;
}

export async function getStored(sql: Sql, docId: string, id: string): Promise<StoredComment | null> {
  const rows = await sql<
    {
      id: string;
      doc_id: string;
      parent_id: string | null;
      author_id: string;
      anchor: Anchor | null;
      resolved: boolean;
    }[]
  >`
    SELECT id, doc_id, parent_id, author_id, anchor, resolved FROM comments WHERE doc_id = ${docId} AND id = ${id}`;
  const r = rows[0];
  return r
    ? {
        id: r.id,
        docId: r.doc_id,
        parentId: r.parent_id,
        authorId: r.author_id,
        anchor: r.anchor,
        resolved: r.resolved,
      }
    : null;
}

export interface ListFilter {
  status: "open" | "resolved" | "all";
  page?: string | undefined;
}

export async function listThreads(sql: Sql, docId: string, filter: ListFilter): Promise<CommentThread[]> {
  const rows = await sql<
    CommentRow[]
  >`SELECT * FROM comments WHERE doc_id = ${docId} ORDER BY created_at, seq`;
  const all = await hydrate(sql, rows);
  const threads: CommentThread[] = [];
  const byId = new Map<string, CommentThread>();
  for (const c of all) {
    if (c.parentId === null) {
      const t: CommentThread = { ...c, replies: [] };
      byId.set(c.id, t);
      threads.push(t);
    }
  }
  for (const c of all) if (c.parentId !== null) byId.get(c.parentId)?.replies.push(c);
  return threads.filter((t) => {
    if (filter.status === "open" && t.resolved) return false;
    if (filter.status === "resolved" && !t.resolved) return false;
    if (filter.page !== undefined && t.anchor?.page !== filter.page) return false;
    return true;
  });
}

export async function getThread(sql: Sql, docId: string, rootId: string): Promise<CommentThread | null> {
  const rows = await sql<CommentRow[]>`
    SELECT * FROM comments WHERE doc_id = ${docId} AND (id = ${rootId} OR parent_id = ${rootId}) ORDER BY created_at, seq`;
  const all = await hydrate(sql, rows);
  const root = all.find((c) => c.id === rootId);
  if (!root || root.parentId !== null) return null;
  return { ...root, replies: all.filter((c) => c.parentId === rootId) };
}

export interface NewComment {
  id: string;
  docId: string;
  parentId: string | null;
  body: string;
  author: { id: string; name: string; kind: AuthorKind };
  anchor: Anchor | null;
  version: number;
}

export async function insertComment(sql: Sql, c: NewComment): Promise<void> {
  const status: AnchorStatus = c.anchor ? "anchored" : "none";
  await sql`
    INSERT INTO comments (id, doc_id, parent_id, body, author_id, author_name, author_kind, anchor, anchor_status, version)
    VALUES (${c.id}, ${c.docId}, ${c.parentId}, ${c.body}, ${c.author.id}, ${c.author.name}, ${c.author.kind},
            ${c.anchor ? sql.json(c.anchor as never) : null}, ${status}, ${c.version})`;
}

/*
 * Every change of a comment row sets `updated_at = GREATEST(clock_timestamp(), updated_at + 1 ms)` while
 * holding the row lock: strictly later than the previous value even at millisecond resolution (the API
 * serialises with toISOString), so clients can order comment states by `updatedAt`.
 */

export type CommentChangeEvent = "comment.updated" | "comment.resolved" | "comment.reopened";

/**
 * Applies a (pre-validated) body and/or resolved change in one transaction: the row is locked,
 * only real changes are written in a single UPDATE, and the resulting events are returned.
 * Returns null when the comment no longer exists.
 */
export async function updateComment(
  sql: Sql,
  docId: string,
  id: string,
  change: { body?: string | undefined; resolved?: boolean | undefined; by: string },
): Promise<CommentChangeEvent[] | null> {
  return sql.begin(async (tx) => {
    const rows = await tx<{ body: string; resolved: boolean }[]>`
      SELECT body, resolved FROM comments WHERE doc_id = ${docId} AND id = ${id} FOR UPDATE`;
    const cur = rows[0];
    if (!cur) return null;
    const events: CommentChangeEvent[] = [];
    const bodyChanged = change.body !== undefined && change.body !== cur.body;
    const resolvedChanged = change.resolved !== undefined && change.resolved !== cur.resolved;
    if (bodyChanged) events.push("comment.updated");
    if (resolvedChanged) events.push(change.resolved ? "comment.resolved" : "comment.reopened");
    if (events.length === 0) return events;
    const resolved = resolvedChanged ? change.resolved : cur.resolved;
    await tx`
      UPDATE comments SET
        body = ${bodyChanged ? (change.body as string) : cur.body},
        edited = edited OR ${bodyChanged},
        resolved = ${resolved as boolean},
        resolved_by = CASE WHEN ${resolvedChanged} THEN ${resolved ? change.by : null} ELSE resolved_by END,
        resolved_at = CASE WHEN ${resolvedChanged} THEN ${resolved ? new Date() : null}::timestamptz ELSE resolved_at END,
        updated_at = GREATEST(clock_timestamp(), updated_at + interval '1 millisecond')
      WHERE id = ${id}`;
    return events;
  }) as Promise<CommentChangeEvent[] | null>;
}

export async function deleteComment(sql: Sql, id: string): Promise<void> {
  await sql`DELETE FROM comments WHERE id = ${id}`;
}

/**
 * Toggles; returns true when the reaction now exists. Serialised per (comment, emoji, author) with
 * a transaction-scoped advisory lock, so two concurrent toggles always cancel out.
 */
export async function toggleReaction(
  sql: Sql,
  commentId: string,
  emoji: string,
  author: { id: string; name: string },
): Promise<boolean> {
  return sql.begin(async (tx) => {
    // The comment row lock serialises all reaction changes of this comment (and bumps updated_at).
    const locked = await tx`SELECT 1 FROM comments WHERE id = ${commentId} FOR UPDATE`;
    if (locked.length === 0) return false;
    await tx`UPDATE comments SET updated_at = GREATEST(clock_timestamp(), updated_at + interval '1 millisecond') WHERE id = ${commentId}`;
    const removed = await tx`
      DELETE FROM reactions WHERE comment_id = ${commentId} AND emoji = ${emoji} AND author_id = ${author.id} RETURNING 1`;
    if (removed.length > 0) return false;
    await tx`
      INSERT INTO reactions (comment_id, emoji, author_id, author_name)
      VALUES (${commentId}, ${emoji}, ${author.id}, ${author.name})
      ON CONFLICT DO NOTHING`;
    return true;
  }) as Promise<boolean>;
}

export async function anchoredRoots(
  sql: Sql,
  docId: string,
): Promise<{ id: string; anchor: Anchor; status: string }[]> {
  const rows = await sql<{ id: string; anchor: Anchor; anchor_status: string }[]>`
    SELECT id, anchor, anchor_status FROM comments WHERE doc_id = ${docId} AND parent_id IS NULL AND anchor IS NOT NULL`;
  return rows.map((r) => ({ id: r.id, anchor: r.anchor, status: r.anchor_status }));
}

export async function setAnchor(sql: Sql, id: string, anchor: Anchor, status: AnchorStatus): Promise<void> {
  await sql`UPDATE comments SET anchor = ${sql.json(anchor as never)}, anchor_status = ${status},
    updated_at = GREATEST(clock_timestamp(), updated_at + interval '1 millisecond') WHERE id = ${id}`;
}

/** Single-grapheme emoji check (keycaps, flags, ZWJ sequences, skin tones). */
const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
export function isSingleEmoji(s: string): boolean {
  if (s.length === 0 || s.length > 16) return false;
  const segs = Array.from(segmenter.segment(s));
  if (segs.length !== 1) return false;
  return /\p{Extended_Pictographic}|\p{Regional_Indicator}|⃣/u.test(s);
}
