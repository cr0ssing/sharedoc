/**
 * Shared folders: account grants on a folder (`folder_members`), pending invites by verified email
 * (`folder_invites`), and role resolution down the folder tree.
 *
 * Model:
 * - A folder is personal until it is first shared (`folders.shared_at` null): its creator
 *   (`folders.user_id`) is its implicit owner and nothing else is stored. Existing folders stay exactly
 *   as they were.
 * - Sharing (the first grant or invite) sets `shared_at` and records the creator as an owner grant; from
 *   then on only stored grants count on that folder (the creator can step down or leave like anyone).
 * - A shared folder and everything below it form a workspace; its topmost shared folder is the workspace
 *   root (`workspaceOf`). Inside a workspace only stored grants count: roles inherit downwards (a user's
 *   role on a folder is the highest of their grant there and their role on the parent), but nothing
 *   flows in from personal folders above the root, and creating a folder inside a workspace gives its
 *   creator nothing (an editor who creates a subfolder stays an editor there). Outside workspaces a
 *   personal folder's creator is its implicit owner, as before.
 * - A workspace always has an owner: changes that would leave a shared folder without one fail with 409
 *   `last-owner`. Should a workspace root still end up ownerless (an owner's account went without a
 *   successor, see `handOverFolders`), its creator is its owner of last resort.
 *
 * Mutations run in a transaction that first locks the folder and its ancestors (`lockFolderChain`) and
 * then runs the caller's authorisation again against the locked state (`FolderLockedCheck`): every
 * change on a folder locks the chain above it, so a concurrent change on an ancestor is serialised.
 *
 * What the role allows on the folder's contents (docs, subfolders) is decided in folderContents.ts;
 * folder links in folderLinks.ts.
 */
import {
  DOC_ROLE_RANK,
  LIMITS,
  type AccountRef,
  type FolderInvite,
  type FolderMember,
  type FolderMembersResponse,
  type FolderRole,
} from "@sharedoc/shared";
import { avatarUrl, type UserRow } from "./accounts.ts";
import type { Sql } from "./db.ts";
import { HttpError, notFound } from "./errors.ts";
import type { Services } from "./services.ts";

// ───────────────────────────── Pure resolution ─────────────────────────────

export interface ChainFolder {
  id: string;
  name: string;
  parentId: string | null;
  /** `folders.user_id`. */
  creatorId: string;
  /** Null: personal (never shared). */
  sharedAt: Date | null;
}

export interface FolderGrant {
  folderId: string;
  userId: string;
  role: FolderRole;
  grantedBy: string | null;
  createdAt: Date;
}

export interface RoleAt {
  role: FolderRole;
  /** The folder whose grant (or implicit ownership) gives this role: the nearest one with that rank. */
  source: string;
}

export type RoleMap = Map<string, RoleAt>;

const rank = (r: FolderRole | null | undefined) => (r ? DOC_ROLE_RANK[r] : 0);

function raise(map: RoleMap, userId: string, role: FolderRole, source: string): void {
  const cur = map.get(userId);
  // `>=`: an equal grant nearer to the folder becomes the source (it is the one that would remain).
  if (!cur || rank(role) >= rank(cur.role)) map.set(userId, { role, source });
}

const hasOwner = (map: RoleMap) => [...map.values()].some((r) => r.role === "owner");

/**
 * Effective roles on every folder of `chain` (root first, the folder of interest last), from the grants
 * stored on those folders. `fallback: false` leaves out the creator's last-resort ownership of an
 * ownerless workspace root (to detect that a change would leave it ownerless).
 * Returns one map per chain folder, same order: user id → role and the folder it comes from.
 *
 * Personal folders (nothing shared at or above them) make their creator owner and inherit from their
 * personal parent. The workspace root starts afresh: roles of personal folders above it do not flow in
 * (a creator who stepped down there is not owner again through a personal ancestor). Below the root
 * only grants count: neither a folder's creator nor the fallback raise anyone there.
 */
export function resolveFolderRoles(
  chain: readonly ChainFolder[],
  grants: readonly FolderGrant[],
  opts: { fallback?: boolean } = {},
): RoleMap[] {
  const out: RoleMap[] = [];
  let parent: RoleMap = new Map();
  let inWorkspace = false;
  for (const f of chain) {
    let map: RoleMap;
    if (!inWorkspace && !f.sharedAt) {
      map = new Map(parent);
      raise(map, f.creatorId, "owner", f.id);
    } else {
      const root = !inWorkspace;
      inWorkspace = true;
      map = root ? new Map() : new Map(parent);
      for (const g of grants) if (g.folderId === f.id) raise(map, g.userId, g.role, f.id);
      if (root && opts.fallback !== false && !hasOwner(map)) raise(map, f.creatorId, "owner", f.id);
    }
    out.push(map);
    parent = map;
  }
  return out;
}

/** The workspace root of a chain (its topmost shared folder), or null when the folder is personal. */
export function workspaceOf(chain: readonly ChainFolder[]): string | null {
  return chain.find((f) => f.sharedAt !== null)?.id ?? null;
}

// ───────────────────────────── Loading ─────────────────────────────

/** The folder and its ancestors, root first (the folder itself last); null when it does not exist. */
export async function loadFolderChain(sql: Sql, folderId: string): Promise<ChainFolder[] | null> {
  const rows = await sql<
    {
      id: string;
      name: string;
      parent_id: string | null;
      user_id: string;
      shared_at: Date | null;
      level: number;
    }[]
  >`
    WITH RECURSIVE up AS (
      SELECT id, name, parent_id, user_id, shared_at, 0 AS level FROM folders WHERE id = ${folderId}
      UNION ALL
      SELECT f.id, f.name, f.parent_id, f.user_id, f.shared_at, up.level + 1
      FROM folders f JOIN up ON f.id = up.parent_id WHERE up.level < 100
    ) SELECT * FROM up ORDER BY level DESC`;
  if (rows.length === 0) return null;
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    parentId: r.parent_id,
    creatorId: r.user_id,
    sharedAt: r.shared_at,
  }));
}

async function loadGrants(sql: Sql, folderIds: string[]): Promise<FolderGrant[]> {
  const rows = await sql<
    { folder_id: string; user_id: string; role: FolderRole; granted_by: string | null; created_at: Date }[]
  >`
    SELECT folder_id, user_id, role, granted_by, created_at FROM folder_members
    WHERE folder_id = ANY(${folderIds}::text[])`;
  return rows.map((r) => ({
    folderId: r.folder_id,
    userId: r.user_id,
    role: r.role,
    grantedBy: r.granted_by,
    createdAt: r.created_at,
  }));
}

/** A folder with its ancestors, their grants and the resolved roles: everything sharing decisions need. */
export class FolderState {
  readonly chain: ChainFolder[];
  readonly grants: FolderGrant[];
  /** Per chain folder (same order), with the last-resort fallback. */
  readonly roles: RoleMap[];

  constructor(chain: ChainFolder[], grants: FolderGrant[]) {
    this.chain = chain;
    this.grants = grants;
    this.roles = resolveFolderRoles(chain, grants);
  }

  get folder(): ChainFolder {
    return this.chain[this.chain.length - 1] as ChainFolder;
  }

  /** Effective role of `userId` on the folder (or on the chain folder `folderId`); null = none. */
  roleOf(userId: string, folderId = this.folder.id): FolderRole | null {
    const i = this.chain.findIndex((f) => f.id === folderId);
    return i < 0 ? null : (this.roles[i]?.get(userId)?.role ?? null);
  }

  isOwner(userId: string, folderId?: string): boolean {
    return this.roleOf(userId, folderId) === "owner";
  }

  /** The grant stored on the folder itself. */
  directGrant(userId: string): FolderGrant | null {
    return this.grants.find((g) => g.folderId === this.folder.id && g.userId === userId) ?? null;
  }

  /** The folder or one of its ancestors was shared. */
  get shared(): boolean {
    return this.chain.some((f) => f.sharedAt !== null);
  }

  /** The workspace root (topmost shared folder of the chain), or null for a personal folder. */
  get workspaceId(): string | null {
    return workspaceOf(this.chain);
  }

  /** Whether the folder has an owner without the creator's last-resort ownership. */
  hasRealOwner(): boolean {
    const maps = resolveFolderRoles(this.chain, this.grants, { fallback: false });
    return hasOwner(maps[maps.length - 1] as RoleMap);
  }
}

export async function loadFolderState(sql: Sql, folderId: string): Promise<FolderState | null> {
  const chain = await loadFolderChain(sql, folderId);
  if (!chain) return null;
  return new FolderState(
    chain,
    await loadGrants(
      sql,
      chain.map((f) => f.id),
    ),
  );
}

/** The caller's effective role on a folder; null when the folder does not exist or they have none. */
export async function folderRoleFor(sql: Sql, folderId: string, userId: string): Promise<FolderRole | null> {
  return (await loadFolderState(sql, folderId))?.roleOf(userId) ?? null;
}

/**
 * The folder's state for a caller who must have a role on it. 404 `not-found` otherwise, so the
 * existence of other accounts' folders is not revealed.
 */
export async function requireFolderRole(
  sql: Sql,
  folderId: string,
  userId: string,
  min: FolderRole = "viewer",
): Promise<FolderState> {
  const state = await loadFolderState(sql, folderId);
  const role = state?.roleOf(userId) ?? null;
  if (!state || !role) throw notFound("Folder");
  if (rank(role) < DOC_ROLE_RANK[min])
    throw new HttpError(403, "forbidden", `This needs the ${min} role on the folder`);
  return state;
}

// ───────────────────────────── Locking ─────────────────────────────

/** Authorisation re-checked against the locked folder state; throws to refuse. */
export type FolderLockedCheck = (sql: Sql, state: FolderState) => void | Promise<void>;

/** A check that `userId` (still) owns the folder, directly or inherited. */
export const ownerCheck =
  (userId: string, what = "Sharing the folder"): FolderLockedCheck =>
  (_sql, state) => {
    if (!state.roleOf(userId)) throw notFound("Folder");
    if (!state.isOwner(userId)) throw new HttpError(403, "forbidden", `${what} needs the owner role`);
  };

/**
 * Locks the folder and its ancestors (`FOR NO KEY UPDATE`, in id order) and returns their state.
 * A move committed between reading and locking the chain is seen: the chain is read again under the
 * lock and the lock widened until it is stable. Null when the folder is gone.
 */
export async function lockFolderChain(
  sql: Sql,
  folderId: string,
  /** `share`: `FOR SHARE`, for readers that must see changes in flight (doc access under the doc lock). */
  mode: "update" | "share" = "update",
): Promise<FolderState | null> {
  const locked = new Set<string>();
  for (let attempt = 0; attempt < 5; attempt++) {
    const chain = await loadFolderChain(sql, folderId);
    if (!chain) return null;
    const missing = chain.map((f) => f.id).filter((id) => !locked.has(id));
    if (missing.length === 0)
      return new FolderState(
        chain,
        await loadGrants(
          sql,
          chain.map((f) => f.id),
        ),
      );
    if (mode === "share")
      await sql`SELECT id FROM folders WHERE id = ANY(${missing}::text[]) ORDER BY id FOR SHARE`;
    else await sql`SELECT id FROM folders WHERE id = ANY(${missing}::text[]) ORDER BY id FOR NO KEY UPDATE`;
    for (const id of missing) locked.add(id);
  }
  throw new HttpError(409, "conflict", "The folder tree changed while sharing; try again");
}

/** Runs `fn` in a transaction holding the folder chain lock, after `check` passed. 404 when gone. */
export async function withLockedFolder<T>(
  services: Pick<Services, "sql">,
  folderId: string,
  check: FolderLockedCheck | undefined,
  fn: (sql: Sql, state: FolderState) => Promise<T>,
): Promise<T> {
  return services.sql.begin(async (tx) => {
    const sql = tx as unknown as Sql;
    const state = await lockFolderChain(sql, folderId);
    if (!state) throw notFound("Folder");
    if (check) await check(sql, state);
    return fn(sql, state);
  }) as Promise<T>;
}

const lastOwner = () =>
  new HttpError(
    409,
    "last-owner",
    "A shared folder must keep at least one owner. Make someone else owner first.",
  );

/**
 * After a change inside the locked transaction: refuses (rolls back) when the folder lost its last owner.
 * `before`: the locked state before the change. A workspace that had no stored owner (only its creator as
 * owner of last resort) cannot lose one, so its fallback owner can still share and manage it.
 */
async function assertOwnerRemains(sql: Sql, folderId: string, before: FolderState): Promise<void> {
  if (!before.hasRealOwner()) return;
  const after = await loadFolderState(sql, folderId);
  if (after && !after.hasRealOwner()) throw lastOwner();
}

/**
 * Docs filed personally (`user_docs.folder_id`) anywhere in the folder's subtree become placements of
 * the account that filed them (their contributor), common to the workspace the subtree now belongs to.
 * Call when a personal subtree enters a workspace (first share, moved into a workspace). Returns the
 * ids of the docs placed.
 */
export async function absorbFilings(sql: Sql, folderId: string): Promise<string[]> {
  const ids = (await subtreeIds(sql, folderId)).map((r) => r.id);
  const filed = await sql<{ doc_id: string }[]>`
    INSERT INTO folder_docs (folder_id, doc_id, added_by)
    SELECT ud.folder_id, ud.doc_id, ud.user_id FROM user_docs ud WHERE ud.folder_id = ANY(${ids}::text[])
    ON CONFLICT DO NOTHING RETURNING doc_id`;
  await sql`UPDATE user_docs SET folder_id = NULL WHERE folder_id = ANY(${ids}::text[])`;
  return [...new Set(filed.map((r) => r.doc_id))];
}

/** Ids of the folder and all its descendants, with their depth below it (the folder itself = 1). */
export async function subtreeIds(sql: Sql, folderId: string): Promise<{ id: string; level: number }[]> {
  return sql<{ id: string; level: number }[]>`
    WITH RECURSIVE down AS (
      SELECT id, 1 AS level FROM folders WHERE id = ${folderId}
      UNION ALL
      SELECT f.id, down.level + 1 FROM folders f JOIN down ON f.parent_id = down.id WHERE down.level < 100
    ) SELECT id, level FROM down`;
}

/**
 * Moves a folder to the top level of its creator's folders (a ` (2)`, ` (3)` … suffix when the name is
 * taken there). Inside a transaction that holds the folder's chain lock.
 */
export async function detachFolder(
  sql: Sql,
  f: Pick<ChainFolder, "id" | "name" | "creatorId">,
): Promise<void> {
  let name = f.name;
  for (
    let i = 2;
    (
      await sql`
        SELECT 1 FROM folders WHERE user_id = ${f.creatorId} AND parent_id IS NULL AND name = ${name}
          AND id <> ${f.id}`
    ).length > 0;
    i++
  ) {
    const suffix = ` (${i})`;
    name = [...f.name].slice(0, LIMITS.maxFolderNameLength - suffix.length).join("") + suffix;
  }
  await sql`UPDATE folders SET parent_id = NULL, name = ${name} WHERE id = ${f.id}`;
}

/** Workspace roots nested in a personal subtree below `folderId` (the topmost shared folders there). */
async function nestedRoots(sql: Sql, folderId: string): Promise<string[]> {
  const rows = await sql<{ id: string }[]>`
    WITH RECURSIVE down AS (
      SELECT id, shared_at, 1 AS level FROM folders WHERE parent_id = ${folderId}
      UNION ALL
      SELECT f.id, f.shared_at, down.level + 1 FROM folders f JOIN down ON f.parent_id = down.id
      WHERE down.shared_at IS NULL AND down.level < 100
    ) SELECT id FROM down WHERE shared_at IS NOT NULL ORDER BY id`;
  return rows.map((r) => r.id);
}

/**
 * Before the personal subtree of `folderId` joins a workspace (it is shared itself, or moved into one;
 * inside the transaction holding its chain lock): workspace roots nested in it would come under the
 * roles of the workspace above. A root `actorId` owns joins (they could share it that way anyway); any
 * other one moves to the top level, so that nobody gains a role on it through a personal ancestor (such
 * as a former owner who was demoted there and then shares or moves the personal folder above it).
 */
export async function detachForeignRoots(sql: Sql, folderId: string, actorId: string): Promise<void> {
  for (const id of await nestedRoots(sql, folderId)) {
    const state = await lockFolderChain(sql, id);
    if (!state || state.workspaceId !== id || state.isOwner(actorId)) continue;
    await detachFolder(sql, state.folder);
  }
}

/**
 * Marks a folder shared (inside the locked transaction), on behalf of `actorId` (an owner of it). A
 * personal folder (nothing shared above it) becomes a workspace root: workspace roots nested in it that
 * the actor does not own move out (`detachForeignRoots`), its creator is recorded as owner and the docs
 * filed in its subtree become the workspace's (`absorbFilings`). Inside a workspace only `shared_at` is
 * set: the creator gets nothing (an editor who created the subfolder must not become its owner). No-op
 * when already shared.
 */
export async function ensureShared(sql: Sql, state: FolderState, actorId: string): Promise<void> {
  const folder = state.folder;
  if (folder.sharedAt) return;
  const personal = !state.shared;
  if (personal) await detachForeignRoots(sql, folder.id, actorId);
  await sql`UPDATE folders SET shared_at = now() WHERE id = ${folder.id} AND shared_at IS NULL`;
  if (!personal) return;
  await sql`
    INSERT INTO folder_members (folder_id, user_id, role, granted_by)
    VALUES (${folder.id}, ${folder.creatorId}, 'owner', ${folder.creatorId})
    ON CONFLICT (folder_id, user_id) DO NOTHING`;
  await absorbFilings(sql, folder.id);
}

// ───────────────────────────── Listing ─────────────────────────────

function ref(id: string, name: string, avatarKey: string | null): AccountRef {
  return { id, name, avatarUrl: avatarUrl({ id, avatarKey }) };
}

interface UserInfo {
  id: string;
  name: string;
  email: string | null;
  email_verified: boolean;
  avatar_key: string | null;
}

async function usersById(sql: Sql, ids: string[]): Promise<Map<string, UserInfo>> {
  if (ids.length === 0) return new Map();
  const rows = await sql<UserInfo[]>`
    SELECT id, name, email, email_verified, avatar_key FROM users WHERE id = ANY(${ids}::text[])`;
  return new Map(rows.map((r) => [r.id, r]));
}

/**
 * Everyone with a role on the folder, as `viewerId` may see them: emails only of grants on folders
 * `viewerId` owns, ancestor names only of folders `viewerId` has a role on.
 */
export async function listFolderMembers(
  sql: Sql,
  state: FolderState,
  viewerId: string,
): Promise<FolderMember[]> {
  const n = state.chain.length;
  const here = state.roles[n - 1] as RoleMap;
  const above: RoleMap = n > 1 ? (state.roles[n - 2] as RoleMap) : new Map();
  const users = await usersById(sql, [
    ...new Set([...here.keys(), ...state.grants.flatMap((g) => (g.grantedBy ? [g.grantedBy] : []))]),
  ]);
  const members: (FolderMember & { order: number })[] = [];
  for (const [userId, eff] of here) {
    const u = users.get(userId);
    if (!u) continue;
    const grant = state.directGrant(userId);
    const inherited = above.get(userId) ?? null;
    const shownOn = grant ? state.folder.id : eff.source;
    const withEmail = state.isOwner(viewerId, shownOn);
    const inheritedFolder = inherited ? state.chain.find((f) => f.id === inherited.source) : undefined;
    const g = grant?.grantedBy ? users.get(grant.grantedBy) : undefined;
    members.push({
      user: {
        ...ref(u.id, u.name, u.avatar_key),
        ...(withEmail ? { email: u.email, emailVerified: u.email_verified } : {}),
      },
      role: eff.role,
      direct: grant?.role ?? null,
      inherited: inherited?.role ?? null,
      inheritedFrom:
        inheritedFolder && state.roleOf(viewerId, inheritedFolder.id)
          ? { id: inheritedFolder.id, name: inheritedFolder.name }
          : null,
      grantedBy: g ? ref(g.id, g.name, g.avatar_key) : null,
      createdAt: grant ? grant.createdAt.toISOString() : null,
      order: grant ? grant.createdAt.getTime() : 0,
    });
  }
  members.sort(
    (a, b) => rank(b.role) - rank(a.role) || a.order - b.order || a.user.id.localeCompare(b.user.id),
  );
  return members.map(({ order: _order, ...m }) => m);
}

export async function listFolderInvites(sql: Sql, folderId: string): Promise<FolderInvite[]> {
  const rows = await sql<
    {
      email: string;
      role: FolderRole;
      created_at: Date;
      g_id: string | null;
      g_name: string | null;
      g_avatar_key: string | null;
    }[]
  >`
    SELECT i.email, i.role, i.created_at, g.id AS g_id, g.name AS g_name, g.avatar_key AS g_avatar_key
    FROM folder_invites i LEFT JOIN users g ON g.id = i.granted_by
    WHERE i.folder_id = ${folderId} ORDER BY i.created_at, i.email`;
  return rows.map((r) => ({
    email: r.email,
    role: r.role,
    grantedBy: r.g_id ? ref(r.g_id, r.g_name ?? "", r.g_avatar_key) : null,
    createdAt: r.created_at.toISOString(),
  }));
}

/** The members response for `viewerId` (who must have a role on the folder). */
export async function folderMembersView(
  sql: Sql,
  state: FolderState,
  viewerId: string,
): Promise<FolderMembersResponse> {
  const role = state.roleOf(viewerId);
  if (!role) throw notFound("Folder");
  const f = state.folder;
  return {
    folder: { id: f.id, name: f.name, parentId: f.parentId },
    role,
    shared: state.shared,
    members: await listFolderMembers(sql, state, viewerId),
    invites: role === "owner" ? await listFolderInvites(sql, f.id) : [],
  };
}

// ───────────────────────────── Mutations ─────────────────────────────

/**
 * Grants by account id only reach accounts that already have a role on the folder (directly or
 * inherited). Anyone else is added by email, so an owner cannot learn an arbitrary account's email
 * from an id seen elsewhere.
 */
export function assertKnownToFolder(state: FolderState, userId: string): void {
  if (!state.roleOf(userId))
    throw new HttpError(
      404,
      "not-found",
      "No member of the folder with this account id; add people by email",
    );
}

async function memberView(sql: Sql, folderId: string, userId: string, viewerId: string) {
  const state = await loadFolderState(sql, folderId);
  const members = state ? await listFolderMembers(sql, state, viewerId) : [];
  const member = members.find((m) => m.user.id === userId);
  if (!member) throw notFound("Member");
  return member;
}

/**
 * Stores (or changes) `userId`'s grant on the folder, sharing the folder first if it was personal.
 * Consumes a pending invite for the account's verified email. 409 `last-owner` when it would demote
 * the last owner. Returns the member as `grantedBy` sees it.
 */
export async function grantFolderRole(
  services: Pick<Services, "sql">,
  folderId: string,
  userId: string,
  role: FolderRole,
  grantedBy: string,
  check?: FolderLockedCheck,
): Promise<FolderMember> {
  await withLockedFolder(services, folderId, check, async (sql, state) => {
    await ensureShared(sql, state, grantedBy);
    // A personal folder just shared has its creator as stored owner: decide on that state.
    const before = state.shared ? state : await loadFolderState(sql, folderId);
    await sql`
      INSERT INTO folder_members (folder_id, user_id, role, granted_by)
      VALUES (${folderId}, ${userId}, ${role}, ${grantedBy})
      ON CONFLICT (folder_id, user_id) DO UPDATE SET role = EXCLUDED.role, granted_by = EXCLUDED.granted_by`;
    await sql`
      DELETE FROM folder_invites WHERE folder_id = ${folderId}
        AND email = (SELECT lower(email) FROM users WHERE id = ${userId} AND email_verified)`;
    if (before) await assertOwnerRemains(sql, folderId, before);
  });
  return memberView(services.sql, folderId, userId, grantedBy);
}

/** Creates or updates a pending invite (`email` lower-cased), sharing the folder first if personal. */
export async function inviteToFolder(
  services: Pick<Services, "sql">,
  folderId: string,
  email: string,
  role: FolderRole,
  grantedBy: string,
  check?: FolderLockedCheck,
): Promise<FolderInvite> {
  const lower = email.trim().toLowerCase();
  await withLockedFolder(services, folderId, check, async (sql, state) => {
    await ensureShared(sql, state, grantedBy);
    await sql`
      INSERT INTO folder_invites (folder_id, email, role, granted_by)
      VALUES (${folderId}, ${lower}, ${role}, ${grantedBy})
      ON CONFLICT (folder_id, email) DO UPDATE SET role = EXCLUDED.role, granted_by = EXCLUDED.granted_by`;
  });
  const invites = await listFolderInvites(services.sql, folderId);
  return invites.find((i) => i.email === lower) as FolderInvite;
}

/**
 * Removes `userId`'s grant stored on the folder (roles inherited from ancestors stay). False when there
 * is none; 409 `last-owner` when it would leave the folder without an owner.
 */
export async function removeFolderMember(
  services: Pick<Services, "sql">,
  folderId: string,
  userId: string,
  check?: FolderLockedCheck,
): Promise<boolean> {
  return withLockedFolder(services, folderId, check, async (sql, state) => {
    const rows = await sql`
      DELETE FROM folder_members WHERE folder_id = ${folderId} AND user_id = ${userId} RETURNING user_id`;
    if (rows.length === 0) return false;
    await assertOwnerRemains(sql, folderId, state);
    return true;
  });
}

/** Withdraws a pending invite. False when there is none. */
export async function removeFolderInvite(
  services: Pick<Services, "sql">,
  folderId: string,
  email: string,
  check?: FolderLockedCheck,
): Promise<boolean> {
  const lower = email.trim().toLowerCase();
  return withLockedFolder(services, folderId, check, async (sql) => {
    const rows = await sql`
      DELETE FROM folder_invites WHERE folder_id = ${folderId} AND email = ${lower} RETURNING email`;
    return rows.length > 0;
  });
}

/**
 * Turns pending folder invites for the account's verified email into grants (a higher existing grant
 * is kept) and drops the invites. No-op for accounts without a verified email. Call at login, like
 * `applyPendingInvites` for docs. Returns the number of invites consumed.
 */
export async function applyPendingFolderInvites(sql: Sql, user: UserRow): Promise<number> {
  if (!user.emailVerified || !user.email) return 0;
  const email = user.email.toLowerCase();
  return sql.begin(async (tx) => {
    // Folder rows first, in id order, as every other grant change takes them.
    await tx`
      SELECT id FROM folders WHERE id IN (SELECT folder_id FROM folder_invites WHERE email = ${email})
      ORDER BY id FOR NO KEY UPDATE`;
    const invites = await tx<{ folder_id: string; role: FolderRole; granted_by: string | null }[]>`
      DELETE FROM folder_invites WHERE email = ${email} RETURNING folder_id, role, granted_by`;
    for (const inv of invites) {
      await tx`
        INSERT INTO folder_members (folder_id, user_id, role, granted_by)
        VALUES (${inv.folder_id}, ${user.id}, ${inv.role}, ${inv.granted_by})
        ON CONFLICT (folder_id, user_id) DO UPDATE SET role = EXCLUDED.role, granted_by = EXCLUDED.granted_by
        WHERE (CASE EXCLUDED.role WHEN 'owner' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
            > (CASE folder_members.role WHEN 'owner' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)`;
    }
    return invites.length;
  });
}
