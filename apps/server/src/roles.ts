/**
 * Role resolution: who may do what on a doc (docs/concept-accounts.md, "Doc access" and the permission
 * matrix). Replaces the old yes/no access decision; shared by the HTTP routes and the WebSocket upgrade.
 *
 * ```
 * 1. member of the doc   → that role (`token` grant: the edit token's rights)
 * 2. valid edit token    → owner on an ownerless doc, editor on an owned one (the higher of 1 and 2 wins)
 * 3. link mode `link`    → viewer, after the password gate
 * 4. otherwise           → none
 * 5. filed in workspace folders (folderContents.ts): the highest of 1–4 and, per placement the caller
 *    reaches (folder grant or folder link), min(folder role, the contributor's own rights)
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
  RateLimitedError,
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
import { hasPlacements, placementRoles } from "./folderContents.ts";
import {
  presentedFolderTokens,
  reverifyFolderCredentials,
  verifyFolderTokens,
  type FolderCredential,
} from "./folderLinks.ts";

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
  /** The caller's own role on the doc (1–4 of the resolution), without workspace folders. */
  independentRole: DocRole | null;
  /** What workspace folders the doc is filed in give the caller (5 of the resolution). */
  folderRole: DocRole | null;
  /** `role` comes from a workspace folder and is higher than `independentRole`. */
  viaFolder: boolean;
  /** Folder links the request proved (verified again, under the folder locks, by `recheckAccess`). */
  folderCreds: FolderCredential[];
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

/**
 * The caller is an owner of the doc on their own, without workspace folders: an owner account, or the
 * edit token (or a `token` grant) on a doc without owner accounts. Owner rights that come only from a
 * folder never delete the doc nor set, change or remove its password or expiry.
 */
export function isIndependentOwner(access: Pick<DocAccess, "independentRole">): boolean {
  return access.independentRole === "owner";
}

/** What `requireLockedRole` / `docWithRole` may require: a role, an owner account or an own owner role. */
export type RoleRequirement = DocRole | "ownerAccount" | "independentOwner";

/** 403 for a caller whose owner role comes only from a workspace folder. */
export function folderOwnerForbidden(what: string) {
  return forbidden(
    `${what} needs your own owner role on the doc; owner rights through a shared folder do not include it`,
  );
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
  const presented = presentedFolderTokens(req).length > 0;
  const { role: folder, creds: folderCreds } = await folderAccess(
    deps.sql,
    doc.id,
    principal,
    presented,
    // Only the folder cookies of the placements' chains count (any number of other folders' cookies).
    (relevant) =>
      verifyFolderTokens(deps.sql, deps.config.sessionSecret, presentedFolderTokens(req, relevant)),
  );
  const own = maxRole(
    memberRole ? memberRights(memberRole, owned) : null,
    editToken ? tokenRole(owned) : null,
  );
  if (own) return withFolder({ ...base, role: own, denied: null }, folder, folderCreds);

  // Without a grant: an edit access token opens the doc (both modes, no password) with viewer rights.
  if (hasEditAccessToken(doc, req, deps.config.sessionSecret))
    return withFolder({ ...base, editAccess: true, role: "viewer", denied: null }, folder, folderCreds);
  if (doc.linkMode === "restricted")
    return withFolder({ ...base, role: null, denied: "restricted" }, folder, folderCreds);
  // The caller's own access through the link stands on its own (so it is not mistaken for folder access,
  // which is closed, refused for webhooks and not recorded as an open under the password, when it
  // changes). Its proof is checked even when a folder already opens the doc; a folder caller is not
  // locked out by the password rate limit, they just do not count as having passed it.
  let passed: boolean;
  try {
    passed = await passesPassword(doc, req, deps.config.sessionSecret, deps.unlockLimiter);
  } catch (err) {
    if (!(folder && err instanceof RateLimitedError)) throw err;
    passed = false;
  }
  return withFolder(
    { ...base, role: passed ? "viewer" : null, denied: passed ? null : "password" },
    folder,
    folderCreds,
  );
}

type OwnAccess = Omit<DocAccess, "independentRole" | "folderRole" | "viaFolder" | "folderCreds">;

/** Adds what workspace folders give to the caller's own access. */
function withFolder(own: OwnAccess, folderRole: DocRole | null, folderCreds: FolderCredential[]): DocAccess {
  const role = maxRole(own.role, folderRole);
  const viaFolder =
    folderRole !== null && DOC_ROLE_RANK[folderRole] > (own.role ? DOC_ROLE_RANK[own.role] : 0);
  return {
    ...own,
    role,
    denied: role ? null : own.denied,
    independentRole: own.role,
    folderRole,
    viaFolder,
    folderCreds,
  };
}

/**
 * The role workspace folders give the caller on the doc (null without placements or reach). `lock`:
 * inside a mutation's transaction holding the doc row lock, share-locks the folder chains first and
 * verifies the folder credentials after that, so a grant or link revoked meanwhile is seen.
 */
async function folderAccess(
  sql: Sql,
  docId: string,
  principal: Principal | null,
  presented: boolean,
  verify: (relevant: ReadonlySet<string>) => Promise<FolderCredential[]>,
  lock = false,
): Promise<{ role: DocRole | null; creds: FolderCredential[] }> {
  if (!principal && !presented) return { role: null, creds: [] };
  if (!(await hasPlacements(sql, docId))) return { role: null, creds: [] };
  let creds: FolderCredential[] = [];
  const roles = await placementRoles(
    sql,
    [docId],
    { userId: principal?.user.id ?? null, creds },
    {
      lock,
      verifyCreds: presented
        ? async (relevant) => {
            creds = await verify(relevant);
            return creds;
          }
        : undefined,
    },
  );
  return { role: roles.get(docId)?.role ?? null, creds };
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
  const tokens = access.folderCreds;
  const { role: folder } = await folderAccess(
    sql,
    current.id,
    access.principal,
    tokens.length > 0,
    () => reverifyFolderCredentials(sql, tokens),
    true,
  );
  const own = maxRole(
    memberRole ? memberRights(memberRole, owned) : null,
    editToken ? tokenRole(owned) : null,
  );
  if (own) return withFolder({ ...base, role: own, denied: null }, folder, tokens);
  if (access.editAccess && current.editTokenHash === authorized.editTokenHash)
    return withFolder({ ...base, editAccess: true, role: "viewer", denied: null }, folder, tokens);
  if (current.linkMode === "restricted")
    return withFolder({ ...base, role: null, denied: "restricted" }, folder, tokens);
  const linkVisitor =
    access.independentRole !== null && !access.memberRole && !access.editToken && !access.editAccess;
  const passed = !current.passwordHash || (linkVisitor && current.passwordHash === authorized.passwordHash);
  return withFolder(
    { ...base, role: passed ? "viewer" : null, denied: passed ? null : "password" },
    folder,
    tokens,
  );
}

/**
 * `recheckAccess` + the role check of `docWithRole`, for use inside the mutation's transaction after
 * the doc row is locked. `ownerAccount`: the action needs an owner account (sharing, link mode);
 * `independentOwner`: the owner role on the caller's own, not through a folder (delete, password, expiry).
 * Throws 401 `locked` / 403 `restricted` without access, 403 `forbidden` with too little.
 */
export async function requireLockedRole(
  sql: Sql,
  current: DocRow,
  authorized: Pick<DocRow, "passwordHash" | "editTokenHash">,
  access: DocAccess,
  min: RoleRequirement,
  what = "This action",
): Promise<DocAccess> {
  const now = await recheckAccess(sql, current, authorized, access);
  if (!now.role) throw now.denied === "restricted" ? restricted() : lockedError();
  if (min === "ownerAccount") {
    if (!isOwnerAccount(now)) throw forbidden(`${what} needs an owner account`);
  } else if (min === "independentOwner") {
    if (!isIndependentOwner(now))
      throw hasRole(now, "owner") ? folderOwnerForbidden(what) : forbidden(`${what} needs the owner role`);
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
