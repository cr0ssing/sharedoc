/**
 * Folder workspaces: what folder roles mean for the docs filed in a workspace (shared contract,
 * "Folder workspaces").
 *
 * - A placement (`folder_docs`) files a doc in a workspace folder for everyone with a role there. It
 *   names its contributor (`added_by`), whose own rights on the doc it passes on, never more.
 * - A contributor's own ("stored") rights are read live: their doc grant (owner, editor, viewer, a
 *   `token` grant = the edit link's rights) or, for a `link` doc, viewer (with a password only while
 *   their last open happened under the current password, `user_docs.password_key`). So a removed grant,
 *   a changed password or a switch to restricted lowers every placement of theirs at once.
 * - Through a placement the caller gets min(their role on the folder, the contributor's rights); their
 *   effective role on the doc is the highest of their own rights and every placement they can reach.
 *   The caller's folder role is their account role (grants inherit down the workspace) or the role of a
 *   folder link they present (`folderLinks.ts`).
 */
import {
  DOC_ROLE_RANK,
  maxRole,
  type AccountRef,
  type DocPlacement,
  type DocRole,
  type FolderNode,
  type FolderRole,
  type MemberRole,
} from "@sharedoc/shared";
import { avatarUrl } from "./accounts.ts";
import type { Sql } from "./db.ts";
import { linkRoleOn, type FolderCredential } from "./folderLinks.ts";
import {
  FolderState,
  lockFolderChain,
  workspaceOf,
  type ChainFolder,
  type FolderGrant,
} from "./folderSharing.ts";
import { sha256Hex } from "./ids.ts";

const rank = (r: DocRole | null | undefined) => (r ? DOC_ROLE_RANK[r] : 0);

/** The lower of two roles (null = none). */
export function minRole(a: DocRole | null, b: DocRole | null): DocRole | null {
  if (!a || !b) return null;
  return rank(a) <= rank(b) ? a : b;
}

// ───────────────────────────── Own (stored) rights ─────────────────────────────

export interface RightsDoc {
  link_mode: string;
  password_hash: string | null;
  owned: boolean;
}

/** Rights from the stored state: a grant, else viewer of a `link` doc opened under its current password. */
export function storedRightsOf(
  doc: RightsDoc,
  memberRole: MemberRole | null,
  passwordKey: string | null,
): DocRole | null {
  const grant: DocRole | null = memberRole
    ? memberRole === "token"
      ? doc.owned
        ? "editor"
        : "owner"
      : memberRole
    : null;
  const link =
    doc.link_mode === "link" && (doc.password_hash === null || passwordKey === sha256Hex(doc.password_hash))
      ? "viewer"
      : null;
  return maxRole(grant, link);
}

const pairKey = (docId: string, userId: string) => `${docId}|${userId}`;

/**
 * Own rights of accounts on docs (live, non-expired docs only), keyed `docId|userId`; absent = none.
 */
export async function storedRights(
  sql: Sql,
  pairs: readonly { docId: string; userId: string }[],
): Promise<Map<string, DocRole>> {
  const out = new Map<string, DocRole>();
  if (pairs.length === 0) return out;
  const rows = await sql<
    (RightsDoc & {
      doc_id: string;
      user_id: string;
      member_role: MemberRole | null;
      password_key: string | null;
    })[]
  >`
    SELECT p.doc_id, p.user_id, m.role AS member_role, ud.password_key, d.link_mode, d.password_hash,
      EXISTS (SELECT 1 FROM doc_members o WHERE o.doc_id = p.doc_id AND o.role = 'owner') AS owned
    FROM unnest(${pairs.map((p) => p.docId)}::text[], ${pairs.map((p) => p.userId)}::text[]) AS p(doc_id, user_id)
    JOIN docs d ON d.id = p.doc_id AND (d.expires_at IS NULL OR d.expires_at > now())
    LEFT JOIN doc_members m ON m.doc_id = p.doc_id AND m.user_id = p.user_id
    LEFT JOIN user_docs ud ON ud.doc_id = p.doc_id AND ud.user_id = p.user_id`;
  for (const r of rows) {
    const role = storedRightsOf(r, r.member_role, r.password_key);
    if (role) out.set(pairKey(r.doc_id, r.user_id), role);
  }
  return out;
}

// ───────────────────────────── Folder states in bulk ─────────────────────────────

interface FolderRowFull {
  id: string;
  name: string;
  parent_id: string | null;
  user_id: string;
  shared_at: Date | null;
}

const toChainFolder = (r: FolderRowFull): ChainFolder => ({
  id: r.id,
  name: r.name,
  parentId: r.parent_id,
  creatorId: r.user_id,
  sharedAt: r.shared_at,
});

/** Folder states of several folders at once (their ancestors and grants loaded in two queries). */
export async function loadFolderStates(
  sql: Sql,
  folderIds: readonly string[],
): Promise<Map<string, FolderState>> {
  const out = new Map<string, FolderState>();
  if (folderIds.length === 0) return out;
  const rows = await sql<FolderRowFull[]>`
    WITH RECURSIVE up AS (
      SELECT id FROM folders WHERE id = ANY(${[...folderIds]}::text[])
      UNION
      SELECT f.parent_id FROM folders f JOIN up ON f.id = up.id WHERE f.parent_id IS NOT NULL
    ) SELECT f.id, f.name, f.parent_id, f.user_id, f.shared_at FROM folders f JOIN up ON up.id = f.id`;
  const byId = new Map(rows.map((r) => [r.id, r]));
  const grantRows = await sql<
    { folder_id: string; user_id: string; role: FolderRole; granted_by: string | null; created_at: Date }[]
  >`
    SELECT folder_id, user_id, role, granted_by, created_at FROM folder_members
    WHERE folder_id = ANY(${[...byId.keys()]}::text[])`;
  const grants = new Map<string, FolderGrant[]>();
  for (const g of grantRows) {
    let list = grants.get(g.folder_id);
    if (!list) grants.set(g.folder_id, (list = []));
    list.push({
      folderId: g.folder_id,
      userId: g.user_id,
      role: g.role,
      grantedBy: g.granted_by,
      createdAt: g.created_at,
    });
  }
  for (const id of folderIds) {
    const chain: ChainFolder[] = [];
    for (
      let cur = byId.get(id), n = 0;
      cur && n < 100;
      cur = cur.parent_id ? byId.get(cur.parent_id) : undefined, n++
    )
      chain.unshift(toChainFolder(cur));
    if (chain.length === 0) continue;
    out.set(
      id,
      new FolderState(
        chain,
        chain.flatMap((f) => grants.get(f.id) ?? []),
      ),
    );
  }
  return out;
}

/** Who is asking about folders: an account and/or folder link credentials. */
export interface FolderCaller {
  userId: string | null;
  creds: readonly FolderCredential[];
}

export interface FolderRoleAt {
  /** The effective role: the higher of the account's and the links'. */
  role: FolderRole | null;
  memberRole: FolderRole | null;
  linkRole: FolderRole | null;
}

export function folderRoleAt(state: FolderState, caller: FolderCaller): FolderRoleAt {
  const memberRole = caller.userId ? state.roleOf(caller.userId) : null;
  const linkRole = caller.creds.length
    ? linkRoleOn(
        caller.creds,
        state.chain.map((f) => f.id),
      )
    : null;
  return { role: maxRole(memberRole, linkRole), memberRole, linkRole };
}

// ───────────────────────────── Roles on docs through placements ─────────────────────────────

export interface PlacementRow {
  folder_id: string;
  doc_id: string;
  /** Null: the contributor's account is gone (no successor took the placement over). */
  added_by: string | null;
  created_at: Date;
}

export interface PlacementView {
  folderId: string;
  addedBy: string | null;
  addedAt: Date;
  /** The caller's role on the folder (null: the caller cannot see the folder). */
  folderRole: FolderRole | null;
  /** min(folderRole, the contributor's own rights). */
  role: DocRole | null;
}

export interface DocFolderRoles {
  /** The highest role any reachable placement gives (null = none). */
  role: DocRole | null;
  /** Placements in folders the caller has a role on. */
  placements: PlacementView[];
}

/**
 * What the caller gets on each doc through its placements. `lock`: share-lock the placement folders'
 * chains (inside a doc mutation's transaction, after the doc row lock), so a grant, link or move being
 * changed concurrently is waited for and seen.
 */
export async function placementRoles(
  sql: Sql,
  docIds: readonly string[],
  caller: FolderCaller,
  opts: {
    lock?: boolean;
    /**
     * Folder credentials to use instead of `caller.creds`, verified after the folders are locked; gets
     * the ids of the placement folders' chains (the folders whose links count).
     */
    verifyCreds?: ((relevant: ReadonlySet<string>) => Promise<FolderCredential[]>) | undefined;
  } = {},
): Promise<Map<string, DocFolderRoles>> {
  const out = new Map<string, DocFolderRoles>();
  if (docIds.length === 0 || (!caller.userId && caller.creds.length === 0 && !opts.verifyCreds)) return out;
  const rows = await sql<PlacementRow[]>`
    SELECT folder_id, doc_id, added_by, created_at FROM folder_docs
    WHERE doc_id = ANY(${[...docIds]}::text[]) ORDER BY created_at, folder_id`;
  if (rows.length === 0) return out;
  const folderIds = [...new Set(rows.map((r) => r.folder_id))];
  let states: Map<string, FolderState>;
  if (opts.lock) {
    states = new Map();
    for (const id of folderIds.sort()) {
      const s = await lockFolderChain(sql, id, "share");
      if (s) states.set(id, s);
    }
  } else states = await loadFolderStates(sql, folderIds);
  if (opts.verifyCreds) {
    const relevant = new Set<string>();
    for (const st of states.values()) for (const f of st.chain) relevant.add(f.id);
    caller = { ...caller, creds: await opts.verifyCreds(relevant) };
  }
  const reach = new Map<string, FolderRole | null>();
  for (const id of folderIds) {
    const s = states.get(id);
    reach.set(id, s ? folderRoleAt(s, caller).role : null);
  }
  const reachable = rows.filter((r) => reach.get(r.folder_id));
  const rights = await storedRights(
    sql,
    reachable.flatMap((r) => (r.added_by ? [{ docId: r.doc_id, userId: r.added_by }] : [])),
  );
  for (const r of reachable) {
    const folderRole = reach.get(r.folder_id) ?? null;
    // Without a contributor the placement passes on nothing (it stays as an unavailable entry).
    const own = r.added_by ? (rights.get(pairKey(r.doc_id, r.added_by)) ?? null) : null;
    const role = minRole(folderRole, own);
    let entry = out.get(r.doc_id);
    if (!entry) out.set(r.doc_id, (entry = { role: null, placements: [] }));
    entry.role = maxRole(entry.role, role);
    entry.placements.push({
      folderId: r.folder_id,
      addedBy: r.added_by,
      addedAt: r.created_at,
      folderRole,
      role,
    });
  }
  return out;
}

/** Whether a doc is filed in any workspace folder (cheap pre-check before resolving folder roles). */
export async function hasPlacements(sql: Sql, docId: string): Promise<boolean> {
  return (await sql`SELECT 1 FROM folder_docs WHERE doc_id = ${docId} LIMIT 1`).length > 0;
}

/** Account refs by id (for `addedBy`). */
export async function accountRefs(
  sql: Sql,
  ids: readonly (string | null)[],
): Promise<Map<string, AccountRef>> {
  const unique = [...new Set(ids.filter((id): id is string => id !== null))];
  if (unique.length === 0) return new Map();
  const rows = await sql<{ id: string; name: string; avatar_key: string | null }[]>`
    SELECT id, name, avatar_key FROM users WHERE id = ANY(${unique}::text[])`;
  return new Map(
    rows.map((r) => [
      r.id,
      { id: r.id, name: r.name, avatarUrl: avatarUrl({ id: r.id, avatarKey: r.avatar_key }) },
    ]),
  );
}

export function toDocPlacement(p: PlacementView, refs: Map<string, AccountRef>): DocPlacement {
  return {
    folderId: p.folderId,
    addedBy: (p.addedBy && refs.get(p.addedBy)) || null,
    addedAt: p.addedAt.toISOString(),
    role: p.role,
  };
}

// ───────────────────────────── The caller's folder tree ─────────────────────────────

/** One folder as an account sees it. */
export interface UserFolder {
  id: string;
  name: string;
  /** The real parent (may be invisible to the user). */
  parentId: string | null;
  creatorId: string;
  /** The folder itself was shared. */
  shared: boolean;
  workspaceId: string | null;
  role: FolderRole | null;
}

/**
 * Every folder the account has a role on: its personal folders and the workspaces shared with it (their
 * whole subtrees, whoever created the folders in them). Keyed by id; folders without a role left out.
 */
export async function userFolders(sql: Sql, userId: string): Promise<Map<string, UserFolder>> {
  const rows = await sql<FolderRowFull[]>`
    WITH RECURSIVE seeds AS (
      SELECT id FROM folders WHERE user_id = ${userId}
      UNION
      SELECT folder_id FROM folder_members WHERE user_id = ${userId}
    ), down AS (
      SELECT id FROM seeds
      UNION
      SELECT f.id FROM folders f JOIN down ON f.parent_id = down.id
    ), up AS (
      SELECT id FROM down
      UNION
      SELECT f.parent_id FROM folders f JOIN up ON f.id = up.id WHERE f.parent_id IS NOT NULL
    ) SELECT f.id, f.name, f.parent_id, f.user_id, f.shared_at FROM folders f JOIN up ON up.id = f.id`;
  const byId = new Map(rows.map((r) => [r.id, r]));
  const grants = await sql<{ folder_id: string; user_id: string; role: FolderRole }[]>`
    SELECT folder_id, user_id, role FROM folder_members
    WHERE folder_id = ANY(${[...byId.keys()]}::text[]) AND (user_id = ${userId} OR role = 'owner')`;
  const mine = new Map<string, FolderRole>();
  const owned = new Set<string>();
  for (const g of grants) {
    if (g.user_id === userId) mine.set(g.folder_id, g.role);
    if (g.role === "owner") owned.add(g.folder_id);
  }
  interface Info {
    inWorkspace: boolean;
    workspaceId: string | null;
    role: FolderRole | null;
  }
  const memo = new Map<string, Info>();
  const info = (id: string, depth = 0): Info => {
    const hit = memo.get(id);
    if (hit) return hit;
    const f = byId.get(id) as FolderRowFull;
    const parent: Info =
      f.parent_id && byId.has(f.parent_id) && depth < 100
        ? info(f.parent_id, depth + 1)
        : { inWorkspace: false, workspaceId: null, role: null };
    let out: Info;
    if (!parent.inWorkspace && !f.shared_at)
      out = {
        inWorkspace: false,
        workspaceId: null,
        role: maxRole(parent.role, f.user_id === userId ? "owner" : null),
      };
    else if (!parent.inWorkspace) {
      // Workspace root: only its grants, the creator as owner of last resort when it has no owner.
      const fallback = !owned.has(f.id) && f.user_id === userId ? "owner" : null;
      out = { inWorkspace: true, workspaceId: f.id, role: maxRole(mine.get(f.id) ?? null, fallback) };
    } else
      out = {
        inWorkspace: true,
        workspaceId: parent.workspaceId,
        role: maxRole(parent.role, mine.get(f.id) ?? null),
      };
    memo.set(id, out);
    return out;
  };
  const out = new Map<string, UserFolder>();
  for (const f of rows) {
    const i = info(f.id);
    if (!i.role) continue;
    out.set(f.id, {
      id: f.id,
      name: f.name,
      parentId: f.parent_id,
      creatorId: f.user_id,
      shared: f.shared_at !== null,
      workspaceId: i.workspaceId,
      role: i.role,
    });
  }
  return out;
}

/** Number of docs filed in each folder as the account sees it (personal filings, workspace placements). */
async function docCounts(
  sql: Sql,
  userId: string,
  folders: Map<string, UserFolder>,
): Promise<Map<string, number>> {
  const personal = [...folders.values()].filter((f) => !f.workspaceId).map((f) => f.id);
  const shared = [...folders.values()].filter((f) => f.workspaceId).map((f) => f.id);
  const rows = await sql<{ folder_id: string; n: number }[]>`
    SELECT ud.folder_id, count(*)::int AS n FROM user_docs ud JOIN docs d ON d.id = ud.doc_id
    WHERE ud.user_id = ${userId} AND ud.folder_id = ANY(${personal}::text[])
      AND (d.expires_at IS NULL OR d.expires_at > now())
      AND (ud.pinned OR EXISTS (
        SELECT 1 FROM doc_members m WHERE m.doc_id = ud.doc_id AND m.user_id = ${userId}))
    GROUP BY ud.folder_id
    UNION ALL
    SELECT fd.folder_id, count(*)::int AS n FROM folder_docs fd JOIN docs d ON d.id = fd.doc_id
    WHERE fd.folder_id = ANY(${shared}::text[]) AND (d.expires_at IS NULL OR d.expires_at > now())
    GROUP BY fd.folder_id`;
  return new Map(rows.map((r) => [r.folder_id, r.n]));
}

/** `FolderNode`s of folders, each placed under its parent when the parent is among them. */
export function buildNodes(folders: Map<string, UserFolder>, counts: Map<string, number>): FolderNode[] {
  const nodes = new Map<string, FolderNode>();
  for (const f of folders.values()) {
    const visibleParent = f.parentId !== null && folders.has(f.parentId);
    nodes.set(f.id, {
      id: f.id,
      name: f.name,
      parentId: visibleParent ? f.parentId : null,
      docCount: counts.get(f.id) ?? 0,
      shared: f.shared,
      ...(f.role ? { role: f.role } : {}),
      workspaceId: f.workspaceId,
      children: [],
    });
  }
  const roots: FolderNode[] = [];
  for (const n of nodes.values()) {
    const parent = n.parentId ? nodes.get(n.parentId) : undefined;
    (parent ? parent.children : roots).push(n);
  }
  const sort = (list: FolderNode[]) => {
    list.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    for (const n of list) sort(n.children);
  };
  sort(roots);
  return roots;
}

/** The account's folder tree: personal folders and the workspaces shared with it. */
export async function folderTreeFor(sql: Sql, userId: string): Promise<FolderNode[]> {
  const folders = await userFolders(sql, userId);
  return buildNodes(folders, await docCounts(sql, userId, folders));
}

/** One folder node of the account's tree with its subtree (null when the account has no role on it). */
export async function folderNodeFor(sql: Sql, userId: string, id: string): Promise<FolderNode | null> {
  const find = (list: FolderNode[]): FolderNode | null => {
    for (const n of list) {
      if (n.id === id) return n;
      const hit = find(n.children);
      if (hit) return hit;
    }
    return null;
  };
  return find(await folderTreeFor(sql, userId));
}

/** Direct children of a folder with the caller's role on each (inherited, raised by a grant there). */
export async function childNodes(
  sql: Sql,
  parent: FolderState,
  caller: FolderCaller,
  userIdForCounts: string | null,
): Promise<FolderNode[]> {
  const rows = await sql<FolderRowFull[]>`
    SELECT id, name, parent_id, user_id, shared_at FROM folders WHERE parent_id = ${parent.folder.id}`;
  if (rows.length === 0) return [];
  const grants = await sql<
    { folder_id: string; user_id: string; role: FolderRole; granted_by: string | null; created_at: Date }[]
  >`
    SELECT folder_id, user_id, role, granted_by, created_at FROM folder_members
    WHERE folder_id = ANY(${rows.map((r) => r.id)}::text[])`;
  const folders = new Map<string, UserFolder>();
  for (const r of rows) {
    const state = new FolderState(
      [...parent.chain, toChainFolder(r)],
      [
        ...parent.grants,
        ...grants
          .filter((g) => g.folder_id === r.id)
          .map((g) => ({
            folderId: g.folder_id,
            userId: g.user_id,
            role: g.role,
            grantedBy: g.granted_by,
            createdAt: g.created_at,
          })),
      ],
    );
    const role = folderRoleAt(state, caller).role;
    if (!role) continue;
    folders.set(r.id, {
      id: r.id,
      name: r.name,
      parentId: r.parent_id,
      creatorId: r.user_id,
      shared: r.shared_at !== null,
      workspaceId: workspaceOf(state.chain),
      role,
    });
  }
  const counts = userIdForCounts
    ? await docCounts(sql, userIdForCounts, folders)
    : await docCounts(sql, "", new Map([...folders].filter(([, f]) => f.workspaceId)));
  return buildNodes(folders, counts).map((n) => ({ ...n, parentId: parent.folder.id }));
}
