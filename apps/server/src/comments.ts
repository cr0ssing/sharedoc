/** Comment persistence and serialisation to the shared `Comment` / `CommentThread` shapes. */
import type {
  AccountRef,
  Anchor,
  AnchorStatus,
  AuthorKind,
  Comment,
  CommentThread,
  Reaction,
} from "@sharedoc/shared";
import { avatarUrl } from "./accounts.ts";
import type { AnchorHead } from "./anchors.ts";
import type { Sql } from "./db.ts";
import { recordActivity } from "./doclist.ts";
import { getDocForUpdate, type DocRow } from "./docs.ts";
import { imagesOf, snapshotOf, type StoredImage, type StoredSnapshot } from "./pictures.ts";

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
  seq: string | number;
  snapshot_state: string;
  snapshot: StoredSnapshot | null;
  images: StoredImage[] | null;
  author_user_id: string | null;
  /** Joined from `users` (null for guests and deleted accounts). */
  account_name: string | null;
  account_avatar_key: string | null;
}

interface ReactionRow {
  comment_id: string;
  emoji: string;
  author_id: string;
  author_name: string;
  author_user_id: string | null;
  account_name: string | null;
  account_avatar_key: string | null;
}

/** Comments with the author's account joined (the server-set `author.account`). */
const COMMENT_SELECT = `SELECT c.*, u.name AS account_name, u.avatar_key AS account_avatar_key
  FROM comments c LEFT JOIN users u ON u.id = c.author_user_id`;

function accountOf(userId: string | null, name: string | null, avatarKey: string | null): AccountRef | null {
  if (!userId || name === null) return null;
  return { id: userId, name, avatarUrl: avatarUrl({ id: userId, avatarKey }) };
}

export interface StoredComment {
  id: string;
  docId: string;
  parentId: string | null;
  authorId: string;
  /** The account that wrote it; "own comment" is decided by this when set, else by `authorId`. */
  authorUserId: string | null;
  /**
   * Written by an account (stays true after the account is deleted and `authorUserId` became null):
   * such a comment is nobody's own anymore, only owners moderate it.
   */
  accountAuthored: boolean;
  anchor: Anchor | null;
  resolved: boolean;
}

/** Whether the caller (account and/or client id) wrote the comment. */
export function isOwnComment(
  stored: Pick<StoredComment, "authorId" | "authorUserId" | "accountAuthored">,
  caller: { userId: string | null; clientId: string | null | undefined },
): boolean {
  if (stored.authorUserId) return stored.authorUserId === caller.userId;
  // The client id is not a secret: it never stands in for a (deleted) account.
  if (stored.accountAuthored) return false;
  return !!caller.clientId && caller.clientId === stored.authorId;
}

/** Re-checks the caller's rights with the doc row locked (roles.ts, `requireLockedRole`); throws to refuse. */
export type LockedDocCheck = (sql: Sql, doc: DocRow) => Promise<void>;

function toComment(r: CommentRow, reactions: Reaction[]): Comment {
  const account = accountOf(r.author_user_id, r.account_name, r.account_avatar_key);
  return {
    id: r.id,
    docId: r.doc_id,
    parentId: r.parent_id,
    body: r.body,
    author: {
      id: r.author_id,
      name: r.author_name,
      kind: r.author_kind as AuthorKind,
      ...(account ? { account } : {}),
    },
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
    snapshot: r.parent_id === null ? snapshotOf(r.doc_id, r.id, r.snapshot_state, r.snapshot) : null,
    images: imagesOf(r.doc_id, r.id, r.images),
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
    const account = accountOf(r.author_user_id ?? null, r.account_name ?? null, r.account_avatar_key ?? null);
    group.authors.push({ id: r.author_id, name: r.author_name, ...(account ? { account } : {}) });
  }
  return out;
}

async function hydrate(sql: Sql, rows: CommentRow[]): Promise<Comment[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const reactionRows = await sql<ReactionRow[]>`
    SELECT r.comment_id, r.emoji, r.author_id, r.author_name, r.author_user_id,
      u.name AS account_name, u.avatar_key AS account_avatar_key
    FROM reactions r LEFT JOIN users u ON u.id = r.author_user_id
    WHERE r.comment_id = ANY(${ids}) ORDER BY r.seq`;
  const byComment = aggregateReactions(reactionRows);
  return rows.map((r) => toComment(r, byComment.get(r.id) ?? []));
}

export async function getComment(sql: Sql, docId: string, id: string): Promise<Comment | null> {
  const rows = await sql.unsafe<CommentRow[]>(`${COMMENT_SELECT} WHERE c.doc_id = $1 AND c.id = $2`, [
    docId,
    id,
  ]);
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
      author_user_id: string | null;
      account_authored: boolean;
      anchor: Anchor | null;
      resolved: boolean;
    }[]
  >`
    SELECT id, doc_id, parent_id, author_id, author_user_id, account_authored, anchor, resolved
    FROM comments WHERE doc_id = ${docId} AND id = ${id}`;
  const r = rows[0];
  return r
    ? {
        id: r.id,
        docId: r.doc_id,
        parentId: r.parent_id,
        authorId: r.author_id,
        authorUserId: r.author_user_id,
        accountAuthored: r.account_authored,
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
  const rows = await sql.unsafe<CommentRow[]>(
    `${COMMENT_SELECT} WHERE c.doc_id = $1 ORDER BY c.created_at, c.seq`,
    [docId],
  );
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
  const rows = await sql.unsafe<CommentRow[]>(
    `${COMMENT_SELECT} WHERE c.doc_id = $1 AND (c.id = $2 OR c.parent_id = $2) ORDER BY c.created_at, c.seq`,
    [docId, rootId],
  );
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
  /** The account the author acts as (server-decided), or null for guests. */
  authorUserId: string | null;
  anchor: Anchor | null;
  version: number;
  /** The retry key the client sent (`requestId`). */
  requestId?: string | null;
  snapshotState?: "none" | "present" | "declined";
  snapshot?: StoredSnapshot | null;
  images?: StoredImage[];
}

/**
 * Inserts the comment and records it as the doc's last activity. Call inside a transaction that holds
 * the doc row lock (FOR NO KEY UPDATE), so `last_comment_seq` only ever grows. Returns the new `seq`.
 */
export async function insertComment(sql: Sql, c: NewComment): Promise<number> {
  const status: AnchorStatus = c.anchor ? "anchored" : "none";
  const rows = await sql<{ seq: string }[]>`
    INSERT INTO comments (id, doc_id, parent_id, body, author_id, author_name, author_kind, anchor, anchor_status,
                          version, author_user_id, account_authored, request_id, snapshot_state, snapshot,
                          images)
    VALUES (${c.id}, ${c.docId}, ${c.parentId}, ${c.body}, ${c.author.id}, ${c.author.name}, ${c.author.kind},
            ${c.anchor ? sql.json(c.anchor as never) : null}, ${status}, ${c.version}, ${c.authorUserId},
            ${c.authorUserId !== null}, ${c.requestId ?? null}, ${c.snapshotState ?? "none"},
            ${c.snapshot ? sql.json(c.snapshot as never) : null}, ${sql.json((c.images ?? []) as never)})
    RETURNING seq`;
  await recordActivity(sql, c.docId, c.parentId ? "reply" : "comment", c.author.name, rows[0]?.seq);
  return Number(rows[0]?.seq ?? 0);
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
 * Returns null when the comment no longer exists. `check` (moderation of someone else's comment) runs
 * with the doc row locked, before anything is written.
 */
export async function updateComment(
  sql: Sql,
  docId: string,
  id: string,
  change: { body?: string | undefined; resolved?: boolean | undefined; by: string },
  check?: LockedDocCheck,
): Promise<CommentChangeEvent[] | null> {
  return sql.begin(async (tx) => {
    // Doc row first, then the comment: the same order as a new version (which re-anchors comments
    // while holding the doc row), so the two can never deadlock. Needed for the activity update.
    const doc = await getDocForUpdate(tx as unknown as Sql, docId, true);
    if (!doc) return null;
    if (check) await check(tx as unknown as Sql, doc);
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
    if (resolvedChanged)
      await recordActivity(tx as unknown as Sql, docId, change.resolved ? "resolve" : "reopen", change.by);
    return events;
  }) as Promise<CommentChangeEvent[] | null>;
}

/**
 * Deletes the comment (and its replies); `check` as for `updateComment`. Null when it was gone; else the
 * object keys of the pictures that went with it (its snapshot, its own and its replies' images), which
 * the caller deletes.
 */
export async function deleteComment(
  sql: Sql,
  docId: string,
  id: string,
  check?: LockedDocCheck,
): Promise<{ pictureKeys: string[] } | null> {
  return sql.begin(async (tx) => {
    const doc = await getDocForUpdate(tx as unknown as Sql, docId, true);
    if (!doc) return null;
    if (check) await check(tx as unknown as Sql, doc);
    const keys = await tx<{ key: string }[]>`
      SELECT snapshot->>'key' AS key FROM comments
        WHERE doc_id = ${docId} AND id = ${id} AND snapshot->>'key' IS NOT NULL
      UNION ALL
      SELECT i->>'key' FROM comments c, jsonb_array_elements(c.images) i
        WHERE c.doc_id = ${docId} AND (c.id = ${id} OR c.parent_id = ${id})`;
    const rows = await tx`DELETE FROM comments WHERE doc_id = ${docId} AND id = ${id} RETURNING id`;
    return rows[0] ? { pictureKeys: keys.map((k) => k.key) } : null;
  }) as Promise<{ pictureKeys: string[] } | null>;
}

/** One image of a comment (for serving it). */
export async function getStoredImage(
  sql: Sql,
  docId: string,
  commentId: string,
  imageId: string,
): Promise<StoredImage | null> {
  const rows = await sql<{ image: StoredImage }[]>`
    SELECT i AS image FROM comments c, jsonb_array_elements(c.images) i
    WHERE c.doc_id = ${docId} AND c.id = ${commentId} AND i->>'id' = ${imageId}`;
  return rows[0]?.image ?? null;
}

/**
 * Removes one attached image; `check` as for `updateComment`. Null when the comment or the image is
 * gone; else the object key to delete.
 */
export async function removeImage(
  sql: Sql,
  docId: string,
  commentId: string,
  imageId: string,
  check?: LockedDocCheck,
): Promise<{ key: string } | null> {
  return sql.begin(async (tx) => {
    const doc = await getDocForUpdate(tx as unknown as Sql, docId, true);
    if (!doc) return null;
    if (check) await check(tx as unknown as Sql, doc);
    const cur = await tx<{ images: StoredImage[] }[]>`
      SELECT images FROM comments WHERE doc_id = ${docId} AND id = ${commentId} FOR UPDATE`;
    const images = cur[0]?.images ?? [];
    const gone = images.find((i) => i.id === imageId);
    if (!gone) return null;
    await tx`
      UPDATE comments SET images = ${tx.json(images.filter((i) => i.id !== imageId) as never)},
        updated_at = GREATEST(clock_timestamp(), updated_at + interval '1 millisecond')
      WHERE id = ${commentId}`;
    return { key: gone.key };
  }) as Promise<{ key: string } | null>;
}

/** The id of the comment a retry key created on the doc, if any. */
export async function commentByRequestId(sql: Sql, docId: string, requestId: string): Promise<string | null> {
  const rows = await sql<{ id: string }[]>`
    SELECT id FROM comments WHERE doc_id = ${docId} AND request_id = ${requestId}`;
  return rows[0]?.id ?? null;
}

/** A root comment's stored picture (null: none) and its state. */
export async function getStoredSnapshot(
  sql: Sql,
  docId: string,
  id: string,
): Promise<{ state: string; snapshot: StoredSnapshot | null } | null> {
  const rows = await sql<
    { snapshot_state: string; snapshot: StoredSnapshot | null; parent_id: string | null }[]
  >`
    SELECT snapshot_state, snapshot, parent_id FROM comments WHERE doc_id = ${docId} AND id = ${id}`;
  const r = rows[0];
  if (!r || r.parent_id !== null) return null;
  return { state: r.snapshot_state, snapshot: r.snapshot };
}

/**
 * Removes a root comment's picture for good (state `declined`: nothing is attached afterwards).
 * `check` as for `updateComment`. Null when the comment is gone; else the object key to delete (null:
 * there was no picture).
 */
export async function declineSnapshot(
  sql: Sql,
  docId: string,
  id: string,
  check?: LockedDocCheck,
): Promise<{ snapshotKey: string | null } | null> {
  return sql.begin(async (tx) => {
    const doc = await getDocForUpdate(tx as unknown as Sql, docId, true);
    if (!doc) return null;
    if (check) await check(tx as unknown as Sql, doc);
    const cur = await tx<{ key: string | null }[]>`
      SELECT snapshot->>'key' AS key FROM comments
      WHERE doc_id = ${docId} AND id = ${id} AND parent_id IS NULL FOR UPDATE`;
    if (!cur[0]) return null;
    await tx`
      UPDATE comments SET snapshot_state = 'declined', snapshot = NULL,
        updated_at = GREATEST(clock_timestamp(), updated_at + interval '1 millisecond')
      WHERE id = ${id}`;
    return { snapshotKey: cur[0].key };
  }) as Promise<{ snapshotKey: string | null } | null>;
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
  /** The caller's account: its reaction is found by account (any device), else by client id. */
  userId: string | null = null,
): Promise<boolean> {
  return sql.begin(async (tx) => {
    // The comment row lock serialises all reaction changes of this comment (and bumps updated_at).
    const locked = await tx`SELECT 1 FROM comments WHERE id = ${commentId} FOR UPDATE`;
    if (locked.length === 0) return false;
    await tx`UPDATE comments SET updated_at = GREATEST(clock_timestamp(), updated_at + interval '1 millisecond') WHERE id = ${commentId}`;
    // An account's reaction is its own wherever it was made; guests only ever toggle guest reactions
    // (a client id is not a secret, so it must not reach an account's reaction, also not one of a
    // deleted account). Uniqueness is per account for accounts and per client id for guests.
    const removed = userId
      ? await tx`
          DELETE FROM reactions WHERE comment_id = ${commentId} AND emoji = ${emoji}
            AND (author_user_id = ${userId}
              OR (author_id = ${author.id} AND author_user_id IS NULL AND NOT account_authored)) RETURNING 1`
      : await tx`
          DELETE FROM reactions WHERE comment_id = ${commentId} AND emoji = ${emoji} AND author_id = ${author.id}
            AND author_user_id IS NULL AND NOT account_authored RETURNING 1`;
    if (removed.length > 0) return false;
    const added = await tx`
      INSERT INTO reactions (comment_id, emoji, author_id, author_name, author_user_id, account_authored)
      VALUES (${commentId}, ${emoji}, ${author.id}, ${author.name}, ${userId}, ${userId !== null})
      ON CONFLICT DO NOTHING RETURNING 1`;
    if (added.length === 0) return false;
    return true;
  }) as Promise<boolean>;
}

/**
 * The anchored root comments of a doc, for re-anchoring. Drawings come without their `shapes`
 * (`AnchorHead`): a doc can hold many drawings of up to ~200 KB each, and a publish holds the doc
 * lock while it re-anchors.
 */
export async function anchoredRoots(
  sql: Sql,
  docId: string,
): Promise<{ id: string; anchor: AnchorHead; status: string }[]> {
  const rows = await sql<{ id: string; anchor: AnchorHead; anchor_status: string }[]>`
    SELECT id, CASE WHEN anchor->>'type' = 'drawing' THEN anchor - 'shapes' ELSE anchor END AS anchor,
           anchor_status
    FROM comments WHERE doc_id = ${docId} AND parent_id IS NULL AND anchor IS NOT NULL`;
  return rows.map((r) => ({ id: r.id, anchor: r.anchor, status: r.anchor_status }));
}

/**
 * Stores the outcome of re-anchoring a root comment. `anchor` is null when it did not change (only
 * the status and `updated_at` are written). A drawing's head is merged into the stored anchor, which
 * keeps its `shapes`.
 */
export async function setReanchored(
  sql: Sql,
  id: string,
  anchor: AnchorHead | null,
  status: AnchorStatus,
): Promise<void> {
  if (!anchor) {
    await sql`UPDATE comments SET anchor_status = ${status},
      updated_at = GREATEST(clock_timestamp(), updated_at + interval '1 millisecond') WHERE id = ${id}`;
    return;
  }
  const json = sql.json(anchor as never);
  await sql`UPDATE comments
    SET anchor = CASE WHEN anchor->>'type' = 'drawing' THEN anchor || ${json} ELSE ${json} END,
        anchor_status = ${status},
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
