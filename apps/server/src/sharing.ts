/**
 * Sharing a doc with accounts: members (`doc_members`), pending invites by email (`doc_invites`) and
 * access requests (docs/concept-accounts.md, "Sharing"). Callers check the caller's rights, and pass the
 * same check as `check`, which runs again inside the transaction with the doc row locked (a co-owner
 * removed while the request was in flight cannot finish a grant). This module keeps the invariants: a doc with owners always keeps at least one, and losing a grant ends what the
 * grant allowed (webhooks, realtime connections, the doc in the list of a restricted doc).
 */
import {
  WS_CLOSE,
  type AccountRef,
  type DocAccessRequest,
  type DocInvite,
  type DocMember,
  type DocRole,
  type MemberRole,
} from "@sharedoc/shared";
import { avatarUrl } from "./accounts.ts";
import type { Sql } from "./db.ts";
import { getDocForUpdate, type DocRow } from "./docs.ts";
import { HttpError } from "./errors.ts";
import type { Services } from "./services.ts";

const lastOwner = () =>
  new HttpError(
    409,
    "last-owner",
    "A doc with owners must keep at least one owner. Make someone else owner first.",
  );

function ref(id: string, name: string, avatarKey: string | null): AccountRef {
  return { id, name, avatarUrl: avatarUrl({ id, avatarKey }) };
}

const ROLE_ORDER: Record<MemberRole, number> = { owner: 0, editor: 1, viewer: 2, token: 3 };

interface MemberRow {
  user_id: string;
  role: MemberRole;
  created_at: Date;
  name: string;
  email: string | null;
  email_verified: boolean;
  avatar_key: string | null;
  g_id: string | null;
  g_name: string | null;
  g_avatar_key: string | null;
}

function toMember(r: MemberRow, withEmail: boolean): DocMember {
  return {
    user: {
      ...ref(r.user_id, r.name, r.avatar_key),
      ...(withEmail ? { email: r.email, emailVerified: r.email_verified } : {}),
    },
    role: r.role,
    grantedBy: r.g_id ? ref(r.g_id, r.g_name ?? "", r.g_avatar_key) : null,
    createdAt: r.created_at.toISOString(),
  };
}

const MEMBER_SELECT = `
  SELECT m.user_id, m.role, m.created_at, u.name, u.email, u.email_verified, u.avatar_key,
    g.id AS g_id, g.name AS g_name, g.avatar_key AS g_avatar_key
  FROM doc_members m JOIN users u ON u.id = m.user_id LEFT JOIN users g ON g.id = m.granted_by`;

/** Members, owners first, then editors, viewers, token holders; emails only when `withEmails`. */
export async function listMembers(sql: Sql, docId: string, withEmails: boolean): Promise<DocMember[]> {
  const rows = await sql.unsafe<MemberRow[]>(`${MEMBER_SELECT} WHERE m.doc_id = $1`, [docId]);
  rows.sort(
    (a, b) =>
      ROLE_ORDER[a.role] - ROLE_ORDER[b.role] ||
      a.created_at.getTime() - b.created_at.getTime() ||
      a.user_id.localeCompare(b.user_id),
  );
  return rows.map((r) => toMember(r, withEmails));
}

async function getMember(
  sql: Sql,
  docId: string,
  userId: string,
  withEmail: boolean,
): Promise<DocMember | null> {
  const rows = await sql.unsafe<MemberRow[]>(`${MEMBER_SELECT} WHERE m.doc_id = $1 AND m.user_id = $2`, [
    docId,
    userId,
  ]);
  return rows[0] ? toMember(rows[0], withEmail) : null;
}

export async function listInvites(sql: Sql, docId: string): Promise<DocInvite[]> {
  const rows = await sql<
    {
      email: string;
      role: DocRole;
      created_at: Date;
      g_id: string | null;
      g_name: string | null;
      g_avatar_key: string | null;
    }[]
  >`
    SELECT i.email, i.role, i.created_at, g.id AS g_id, g.name AS g_name, g.avatar_key AS g_avatar_key
    FROM doc_invites i LEFT JOIN users g ON g.id = i.granted_by
    WHERE i.doc_id = ${docId} ORDER BY i.created_at, i.email`;
  return rows.map((r) => ({
    email: r.email,
    role: r.role,
    grantedBy: r.g_id ? ref(r.g_id, r.g_name ?? "", r.g_avatar_key) : null,
    createdAt: r.created_at.toISOString(),
  }));
}

export async function listRequests(sql: Sql, docId: string): Promise<DocAccessRequest[]> {
  const rows = await sql<
    {
      id: string;
      name: string;
      avatar_key: string | null;
      email: string | null;
      email_verified: boolean;
      created_at: Date;
    }[]
  >`
    SELECT u.id, u.name, u.avatar_key, u.email, u.email_verified, r.created_at
    FROM access_requests r JOIN users u ON u.id = r.user_id
    WHERE r.doc_id = ${docId} ORDER BY r.created_at, u.id`;
  return rows.map((r) => ({
    user: { ...ref(r.id, r.name, r.avatar_key), email: r.email, emailVerified: r.email_verified },
    createdAt: r.created_at.toISOString(),
  }));
}

/** Authorisation re-checked with the doc row locked (see `requireLockedRole`); throws to refuse. */
export type LockedCheck = (sql: Sql, doc: DocRow) => Promise<void>;

/**
 * Locks the doc row: grants, removals and the last-owner check of one doc run one at a time, and in
 * order with settings changes and mutations that re-check their rights under the same lock.
 */
async function lockDoc(sql: Sql, docId: string, check?: LockedCheck): Promise<boolean> {
  const doc = await getDocForUpdate(sql, docId, true);
  if (!doc) return false;
  if (check) await check(sql, doc);
  return true;
}

/** Runs `fn` in a transaction holding the doc row lock, after `check` passed. 404 when the doc is gone. */
export async function withLockedDoc<T>(
  services: Services,
  docId: string,
  check: LockedCheck | undefined,
  fn: (sql: Sql) => Promise<T>,
): Promise<T> {
  return services.sql.begin(async (tx) => {
    const sql = tx as unknown as Sql;
    if (!(await lockDoc(sql, docId, check))) throw new HttpError(404, "not-found", "Document not found");
    return fn(sql);
  }) as Promise<T>;
}

async function otherOwners(sql: Sql, docId: string, userId: string): Promise<number> {
  const [{ n }] = (await sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM doc_members WHERE doc_id = ${docId} AND role = 'owner' AND user_id <> ${userId}`) as unknown as [
    { n: number },
  ];
  return n;
}

/**
 * Grants (or changes) a role of an existing account. Changing the role of an owner (stepping down, or
 * an owner demoting a co-owner) needs another owner. Consumes the account's access request and any
 * invite for its verified email.
 */
export async function grantRole(
  services: Services,
  docId: string,
  userId: string,
  role: DocRole,
  grantedBy: string,
  check?: LockedCheck,
): Promise<DocMember> {
  await withLockedDoc(services, docId, check, async (sql) => {
    const cur = await sql<{ role: MemberRole }[]>`
      SELECT role FROM doc_members WHERE doc_id = ${docId} AND user_id = ${userId}`;
    if (cur[0]?.role === "owner" && role !== "owner" && (await otherOwners(sql, docId, userId)) === 0)
      throw lastOwner();
    await sql`
      INSERT INTO doc_members (doc_id, user_id, role, granted_by) VALUES (${docId}, ${userId}, ${role}, ${grantedBy})
      ON CONFLICT (doc_id, user_id) DO UPDATE SET role = EXCLUDED.role, granted_by = EXCLUDED.granted_by`;
    await sql`DELETE FROM access_requests WHERE doc_id = ${docId} AND user_id = ${userId}`;
    await sql`
      DELETE FROM doc_invites WHERE doc_id = ${docId}
        AND email = (SELECT lower(email) FROM users WHERE id = ${userId} AND email_verified)`;
  });
  return (await getMember(services.sql, docId, userId, true)) as DocMember;
}

/** Creates or updates a pending invite (`email` lower-cased). */
export async function invite(
  services: Services,
  docId: string,
  email: string,
  role: DocRole,
  grantedBy: string,
  check?: LockedCheck,
): Promise<DocInvite> {
  const lower = email.trim().toLowerCase();
  await withLockedDoc(services, docId, check, async (sql) => {
    await sql`
      INSERT INTO doc_invites (doc_id, email, role, granted_by) VALUES (${docId}, ${lower}, ${role}, ${grantedBy})
      ON CONFLICT (doc_id, email) DO UPDATE SET role = EXCLUDED.role, granted_by = EXCLUDED.granted_by`;
  });
  const invites = await listInvites(services.sql, docId);
  return invites.find((i) => i.email === lower) as DocInvite;
}

/**
 * Removes a membership (or token grant). 409 `last-owner` for the last owner. Also removes the user's
 * webhooks on the doc, the doc from their list when it is restricted, and (after commit) closes their
 * realtime connections; they reconnect and get whatever access is left (e.g. as a link visitor).
 * Returns false when there was no membership.
 */
export async function removeMember(
  services: Services,
  docId: string,
  userId: string,
  check?: LockedCheck,
): Promise<boolean> {
  const removed = await services.sql.begin(async (tx) => {
    const sql = tx as unknown as Sql;
    if (!(await lockDoc(sql, docId, check))) return false;
    const cur = await sql<{ role: MemberRole }[]>`
      SELECT role FROM doc_members WHERE doc_id = ${docId} AND user_id = ${userId}`;
    if (!cur[0]) return false;
    if (cur[0].role === "owner" && (await otherOwners(sql, docId, userId)) === 0) throw lastOwner();
    await sql`DELETE FROM doc_members WHERE doc_id = ${docId} AND user_id = ${userId}`;
    await sql`DELETE FROM webhooks WHERE doc_id = ${docId} AND created_by_user_id = ${userId}`;
    await sql`
      DELETE FROM user_docs ud USING docs d
      WHERE ud.doc_id = d.id AND d.id = ${docId} AND ud.user_id = ${userId} AND d.link_mode = 'restricted'`;
    await sql`UPDATE user_docs SET folder_id = NULL, pinned = false, listed = 'recent'
      WHERE doc_id = ${docId} AND user_id = ${userId}`;
    return true;
  });
  if (removed) {
    // Connections through workspace folders may have relied on the removed account's rights (as the
    // contributor of a placement): they reconnect and are authorised again.
    services.hub.closeWhere(
      docId,
      (c) => (c.userId === userId && !c.viaEditToken) || c.viaFolder,
      WS_CLOSE.restricted,
      "access removed",
    );
  }
  return removed;
}

/**
 * Grants by account id only reach accounts the doc already knows: members (role changes) and pending
 * requesters. Anyone else is added by email, so an owner cannot learn an arbitrary account's email from
 * an id seen in a comment.
 */
export async function assertKnownToDoc(sql: Sql, docId: string, userId: string): Promise<void> {
  const rows = await sql`
    SELECT 1 FROM doc_members WHERE doc_id = ${docId} AND user_id = ${userId}
    UNION ALL
    SELECT 1 FROM access_requests WHERE doc_id = ${docId} AND user_id = ${userId}`;
  if (rows.length === 0)
    throw new HttpError(
      404,
      "not-found",
      "No member or access request of this account on the doc; add people by email",
    );
}

/** User ids holding any grant on the doc. */
export async function memberIds(sql: Sql, docId: string): Promise<Set<string>> {
  const rows = await sql<{ user_id: string }[]>`SELECT user_id FROM doc_members WHERE doc_id = ${docId}`;
  return new Set(rows.map((r) => r.user_id));
}
