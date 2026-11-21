/**
 * Role resolution: who may do what on a doc (docs/concept-accounts.md, "Doc access" and the permission
 * matrix). Replaces the old yes/no access decision; shared by the HTTP routes and the WebSocket upgrade.
 *
 * ```
 * 1. member of the doc   → that role (`token` grant: the edit token's rights)
 * 2. valid edit token    → owner on an ownerless doc, editor on an owned one (the higher of 1 and 2 wins)
 * 3. link mode `link`    → viewer, after the password gate
 * 4. otherwise           → none
 * ```
 *
 * Without login (`config.auth` null) there is never a principal, so only 2 and 3 apply, which is exactly
 * the behaviour before accounts for docs nobody owns.
 */
import {
  DOC_ROLE_RANK,
  HEADERS,
  maxRole,
  type AccountRef,
  type DocRole,
  type MemberRole,
} from "@sharedoc/shared";
import {
  hasEditAccessToken,
  isOwner,
  passesPassword,
  type AccessRequest,
  type RateLimiter,
} from "./access.ts";
import { avatarUrl, type Principal } from "./accounts.ts";
import type { Config } from "./config.ts";
import type { Sql } from "./db.ts";
import type { DocRow } from "./docs.ts";
import { forbidden, locked as lockedError, restricted } from "./errors.ts";

export interface DocAccess {
  /** The caller's resolved role; null = no access (see `denied`). */
  role: DocRole | null;
  /** The caller's stored grant in `doc_members` (after a token grant was recorded), or null. */
  memberRole: MemberRole | null;
  /** The request carried this doc's edit token in the header. */
  editToken: boolean;
  /**
   * The request carried an edit access token (`v1e`, from POST /unlock with the edit token): opens the
   * doc in both link modes and skips the password, but has only viewer rights (it is how a browser's
   * WebSocket and `/raw` links prove the edit token they cannot send as a header).
   */
  editAccess: boolean;
  /** The doc has at least one owner account (the edit token is then reduced to editor rights). */
  owned: boolean;
  principal: Principal | null;
  /** Why `role` is null: the password gate of a link visitor, or a restricted doc. */
  denied: "password" | "restricted" | null;
}

/** Rights the edit token (and a `token` grant) carries on a doc. */
export function tokenRole(owned: boolean): DocRole {
  return owned ? "editor" : "owner";
}

/** Rights of a stored grant. */
export function memberRights(role: MemberRole, owned: boolean): DocRole {
  return role === "token" ? tokenRole(owned) : role;
}

/** Rank of a stored grant: `token` counts as editor (it is never less than that). */
export function memberRank(role: MemberRole | null): number {
  if (!role) return 0;
  return role === "token" ? DOC_ROLE_RANK.editor : DOC_ROLE_RANK[role];
}

export function hasRole(access: Pick<DocAccess, "role">, min: DocRole): boolean {
  return access.role !== null && DOC_ROLE_RANK[access.role] >= DOC_ROLE_RANK[min];
}

/** The caller is an owner account (permissions, link mode, transfer: never the edit token). */
export function isOwnerAccount(access: Pick<DocAccess, "memberRole">): boolean {
  return access.memberRole === "owner";
}

/** SQL fragment ranking a `doc_members.role` column like `memberRank`. */
export const MEMBER_RANK_SQL = (col: string) =>
  `CASE ${col} WHEN 'owner' THEN 3 WHEN 'editor' THEN 2 WHEN 'token' THEN 2 WHEN 'viewer' THEN 1 ELSE 0 END`;

/**
 * Records that the account proved the edit token (a `token` grant): from then on it has the token's
 * rights without the token. Never lowers a grant that ranks at least as high (owner, editor, token).
 * Returns the stored role afterwards.
 */
export async function recordTokenGrant(sql: Sql, docId: string, userId: string): Promise<MemberRole> {
  const rows = await sql.unsafe<{ role: MemberRole }[]>(
    `INSERT INTO doc_members (doc_id, user_id, role) VALUES ($1, $2, 'token')
     ON CONFLICT (doc_id, user_id) DO UPDATE SET role = 'token'
       WHERE ${MEMBER_RANK_SQL("doc_members.role")} < 2
     RETURNING role`,
    [docId, userId],
  );
  if (rows[0]) return rows[0].role;
  const cur = await sql<{ role: MemberRole }[]>`
    SELECT role FROM doc_members WHERE doc_id = ${docId} AND user_id = ${userId}`;
  return cur[0]?.role ?? "token";
}

export interface ResolveDeps {
  sql: Sql;
  config: Pick<Config, "sessionSecret" | "auth">;
  unlockLimiter: RateLimiter;
}

/**
 * Resolves the caller's role on `doc`. Side effect: a logged-in caller presenting a valid edit token
 * gets a `token` grant recorded. Throws `RateLimitedError` on too many password attempts.
 */
export async function resolveDocAccess(
  deps: ResolveDeps,
  doc: DocRow,
  req: AccessRequest,
  principal: Principal | null,
): Promise<DocAccess> {
  const editToken = isOwner(doc, req.header(HEADERS.editToken));
  const userId = principal?.user.id ?? "";
  // One query: whether the doc has owners, and the caller's own grant.
  const rows = await deps.sql<{ user_id: string; role: MemberRole }[]>`
    SELECT user_id, role FROM doc_members
    WHERE doc_id = ${doc.id} AND (role = 'owner' OR user_id = ${userId})`;
  const owned = rows.some((r) => r.role === "owner");
  let memberRole = principal ? (rows.find((r) => r.user_id === userId)?.role ?? null) : null;
  if (principal && editToken && memberRank(memberRole) < DOC_ROLE_RANK.editor) {
    memberRole = await recordTokenGrant(deps.sql, doc.id, principal.user.id);
  }

  const base = { memberRole, editToken, editAccess: false, owned, principal };
  const role = maxRole(
    memberRole ? memberRights(memberRole, owned) : null,
    editToken ? tokenRole(owned) : null,
  );
  if (role) return { ...base, role, denied: null };

  // Without a grant: an edit access token opens the doc (both modes, no password) with viewer rights.
  if (hasEditAccessToken(doc, req, deps.config.sessionSecret))
    return { ...base, editAccess: true, role: "viewer", denied: null };
  if (doc.linkMode === "restricted") return { ...base, role: null, denied: "restricted" };
  const passed = await passesPassword(doc, req, deps.config.sessionSecret, deps.unlockLimiter);
  return { ...base, role: passed ? "viewer" : null, denied: passed ? null : "password" };
}

/**
 * The caller's access again, decided against `current` (the doc row as locked by the mutation's
 * transaction, `FOR UPDATE` / `FOR NO KEY UPDATE`) instead of the row read before the request body:
 * grants and ownership are read again under that lock, so a membership removed, a password changed or
 * a switch to restricted committed meanwhile is seen. Grants, removals and settings changes take the
 * same row lock, so nothing can change them until the mutation commits. `authorized` is the row the
 * first resolution used: a link visitor keeps access only under the same password.
 */
export async function recheckAccess(
  sql: Sql,
  current: DocRow,
  authorized: Pick<DocRow, "passwordHash" | "editTokenHash">,
  access: DocAccess,
): Promise<DocAccess> {
  const userId = access.principal?.user.id ?? "";
  const rows = await sql<{ user_id: string; role: MemberRole }[]>`
    SELECT user_id, role FROM doc_members
    WHERE doc_id = ${current.id} AND (role = 'owner' OR user_id = ${userId})`;
  const owned = rows.some((r) => r.role === "owner");
  const memberRole = access.principal ? (rows.find((r) => r.user_id === userId)?.role ?? null) : null;
  const editToken = access.editToken && current.editTokenHash === authorized.editTokenHash;
  const base = { memberRole, editToken, editAccess: false, owned, principal: access.principal };
  const role = maxRole(
    memberRole ? memberRights(memberRole, owned) : null,
    editToken ? tokenRole(owned) : null,
  );
  if (role) return { ...base, role, denied: null };
  if (access.editAccess && current.editTokenHash === authorized.editTokenHash)
    return { ...base, editAccess: true, role: "viewer", denied: null };
  if (current.linkMode === "restricted") return { ...base, role: null, denied: "restricted" };
  const linkVisitor = access.role !== null && !access.memberRole && !access.editToken && !access.editAccess;
  const passed = !current.passwordHash || (linkVisitor && current.passwordHash === authorized.passwordHash);
  return { ...base, role: passed ? "viewer" : null, denied: passed ? null : "password" };
}

/**
 * `recheckAccess` + the role check of `docWithRole`, for use inside the mutation's transaction after
 * the doc row is locked. `ownerAccount`: the action needs an owner account (sharing, link mode).
 * Throws 401 `locked` / 403 `restricted` without access, 403 `forbidden` with too little.
 */
export async function requireLockedRole(
  sql: Sql,
  current: DocRow,
  authorized: Pick<DocRow, "passwordHash" | "editTokenHash">,
  access: DocAccess,
  min: DocRole | "ownerAccount",
  what = "This action",
): Promise<DocAccess> {
  const now = await recheckAccess(sql, current, authorized, access);
  if (!now.role) throw now.denied === "restricted" ? restricted() : lockedError();
  if (min === "ownerAccount") {
    if (!isOwnerAccount(now)) throw forbidden(`${what} needs an owner account`);
  } else if (!hasRole(now, min)) throw forbidden(`${what} needs the ${min} role`);
  return now;
}

/** Owner accounts of a doc, oldest grant first. */
export async function getDocOwners(sql: Sql, docId: string): Promise<AccountRef[]> {
  const rows = await sql<{ id: string; name: string; avatar_key: string | null }[]>`
    SELECT u.id, u.name, u.avatar_key FROM doc_members m JOIN users u ON u.id = m.user_id
    WHERE m.doc_id = ${docId} AND m.role = 'owner' ORDER BY m.created_at, u.id`;
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    avatarUrl: avatarUrl({ id: r.id, avatarKey: r.avatar_key }),
  }));
}

/** Owner accounts of several docs at once (doc list). */
export async function getOwnersOf(sql: Sql, docIds: string[]): Promise<Map<string, AccountRef[]>> {
  const out = new Map<string, AccountRef[]>();
  if (docIds.length === 0) return out;
  const rows = await sql<{ doc_id: string; id: string; name: string; avatar_key: string | null }[]>`
    SELECT m.doc_id, u.id, u.name, u.avatar_key FROM doc_members m JOIN users u ON u.id = m.user_id
    WHERE m.doc_id = ANY(${docIds}) AND m.role = 'owner' ORDER BY m.created_at, u.id`;
  for (const r of rows) {
    let list = out.get(r.doc_id);
    if (!list) out.set(r.doc_id, (list = []));
    list.push({ id: r.id, name: r.name, avatarUrl: avatarUrl({ id: r.id, avatarKey: r.avatar_key }) });
  }
  return out;
}
