/**
 * Folder workspaces: changes to a workspace's contents and structure, the contents view, and what
 * happens to an account's folders when it is deleted (shared contract, "Folder workspaces").
 *
 * Who may do what (roles inherit down the workspace; a logged-in caller's folder link role counts like a
 * grant for organising, never as owner):
 * - file a doc (`placeDoc`): editor on the folder, and own rights on the doc (contributed as they are);
 * - move a doc within a workspace: editor on both folders (the contributor stays);
 * - move a doc out of a workspace, remove it: owner of the folder it leaves (also when the caller filed it:
 *   a contributor keeps their own rights on the doc itself, not on its place in the workspace);
 * - create a subfolder: editor on the parent; rename one: owner of it, or editor on its parent;
 * - move a folder within its workspace: editor on its parent and on the target;
 * - move a folder out of its workspace (incl. moving a workspace root): owner of it, and for a subfolder
 *   owner of the workspace root too (the subtree leaves the workspace; owning only a part of it, even
 *   the parent, is not enough);
 * - move folders into a workspace from outside it: editor on the target for plain personal folders;
 *   owner of the target (as a member) when they bring grants, invites or links along (a shared folder,
 *   or a personal one with a shared folder of the mover nested in it), since those would give roles in
 *   the workspace;
 * - delete a folder: owner of it (a non-root also needs editor on the parent, where its contents go).
 *
 * A personal subtree that joins a workspace leaves out the workspace roots nested in it that the
 * caller does not own (`detachForeignRoots`). Folder link credentials are verified again under the locks.
 *
 * Every change locks what it decides on: the doc row first (placements), then the folder chains
 * (`lockFolderChain`), the same order doc mutations use when they re-check folder access. Connections
 * that came through folders are closed after commit wherever access may have shrunk (they reconnect and
 * are authorised again).
 */
import {
  DOC_ROLE_RANK,
  FOLDER_ERROR_CODES,
  LIMITS,
  WS_CLOSE,
  maxRole,
  type ActivityKind,
  type DocRole,
  type FolderContentsResponse,
  type FolderDocItem,
  type FolderRef,
  type FolderRole,
  type LinkMode,
} from "@sharedoc/shared";
import type { Sql } from "./db.ts";
import { lockFolders } from "./doclist.ts";
import { getDocForUpdate } from "./docs.ts";
import { HttpError, forbidden, notFound } from "./errors.ts";
import {
  accountRefs,
  childNodes,
  folderRoleAt,
  placementRoles,
  storedRights,
  type FolderCaller,
  type FolderRoleAt,
} from "./folderContents.ts";
import { reverifyFolderCredentials } from "./folderLinks.ts";
import {
  FolderState,
  absorbFilings,
  detachFolder,
  detachForeignRoots,
  loadFolderState,
  lockFolderChain,
  resolveFolderRoles,
  subtreeIds,
} from "./folderSharing.ts";
import { newId } from "./ids.ts";
import type { Services } from "./services.ts";

const rank = (r: DocRole | null | undefined) => (r ? DOC_ROLE_RANK[r] : 0);
const atLeast = (r: DocRole | null | undefined, min: DocRole) => rank(r) >= DOC_ROLE_RANK[min];

export const noOwnAccess = (what = "Filing a doc in a shared folder") =>
  new HttpError(
    409,
    FOLDER_ERROR_CODES.noOwnAccess,
    `${what} needs your own access to the doc (a grant, its link or its edit link), not only access through a shared folder`,
  );
const folderExists = (name: string) =>
  new HttpError(409, "folder-exists", `A folder named "${name}" already exists there`);
const folderTooDeep = () =>
  new HttpError(400, "folder-too-deep", `Folders nest at most ${LIMITS.maxFolderDepth} levels deep`);

/** 404 without a role (the folder is not revealed), 403 with too little. */
export function needRole(at: FolderRoleAt, min: FolderRole, what: string): void {
  if (!at.role) throw notFound("Folder");
  if (!atLeast(at.role, min)) throw forbidden(`${what} needs the ${min} role on the folder`);
}

/** The state of a chain's parent folder (the chain without its last folder); null at the top. */
function parentState(state: FolderState): FolderState | null {
  if (state.chain.length < 2) return null;
  const chain = state.chain.slice(0, -1);
  const ids = new Set(chain.map((f) => f.id));
  return new FolderState(
    chain,
    state.grants.filter((g) => ids.has(g.folderId)),
  );
}

/** Closes the connections that came through folders on these docs (access may have shrunk). */
export function closeFolderConnections(services: Pick<Services, "hub">, docIds: Iterable<string>): void {
  for (const id of new Set(docIds))
    services.hub.closeWhere(id, (c) => c.viaFolder, WS_CLOSE.restricted, "folder access changed");
}

/** Docs filed in any of these folders. */
export async function docsIn(sql: Sql, folderIds: readonly string[]): Promise<string[]> {
  if (folderIds.length === 0) return [];
  const rows = await sql<{ doc_id: string }[]>`
    SELECT DISTINCT doc_id FROM folder_docs WHERE folder_id = ANY(${[...folderIds]}::text[])`;
  return rows.map((r) => r.doc_id);
}

/** Docs filed anywhere in the folder's subtree. */
export async function docsInSubtree(sql: Sql, folderId: string): Promise<string[]> {
  return docsIn(
    sql,
    (await subtreeIds(sql, folderId)).map((r) => r.id),
  );
}

async function ownRights(sql: Sql, docId: string, userId: string | null): Promise<DocRole | null> {
  if (!userId) return null;
  return (await storedRights(sql, [{ docId, userId }])).get(`${docId}|${userId}`) ?? null;
}

/**
 * The caller with their folder link credentials verified again: inside a transaction, after the folder
 * chains the decision is about are locked (link changes take the same locks), so a link revoked or
 * rotated meanwhile no longer counts.
 */
async function lockedCaller<C extends FolderCaller>(sql: Sql, caller: C): Promise<C> {
  if (caller.creds.length === 0) return caller;
  return { ...caller, creds: await reverifyFolderCredentials(sql, caller.creds) };
}

/**
 * Files the doc in the folder with `addedBy` as contributor. A placement already there keeps its
 * contributor unless `addedBy`'s own rights are higher (then they pass on theirs instead): when two
 * placements meet (a doc filed again, moved onto its other placement, or a folder's contents moving to
 * its parent) the stronger contributor stays.
 */
async function mergePlacement(
  sql: Sql,
  folderId: string,
  docId: string,
  addedBy: string | null,
  createdAt?: Date,
): Promise<void> {
  const cur = await sql<{ added_by: string | null }[]>`
    SELECT added_by FROM folder_docs WHERE folder_id = ${folderId} AND doc_id = ${docId} FOR UPDATE`;
  if (!cur[0]) {
    await sql`
      INSERT INTO folder_docs (folder_id, doc_id, added_by, created_at)
      VALUES (${folderId}, ${docId}, ${addedBy}, ${createdAt ?? new Date()})`;
    return;
  }
  if (cur[0].added_by === addedBy || !addedBy) return;
  const [theirs, mine] = [await ownRights(sql, docId, cur[0].added_by), await ownRights(sql, docId, addedBy)];
  if (rank(mine) > rank(theirs))
    await sql`UPDATE folder_docs SET added_by = ${addedBy} WHERE folder_id = ${folderId} AND doc_id = ${docId}`;
}

export interface PlaceArgs {
  caller: FolderCaller & { userId: string };
  docId: string;
  targetId: string;
  /** The workspace folder the doc moves out of (omitted: filed in addition). */
  fromId?: string | undefined;
}

/**
 * Files a doc in a workspace folder, or moves it there from another one (see the module comment for
 * the rules). The caller's personal filing of the doc is cleared (the doc moved into the workspace).
 */
export async function placeDoc(services: Pick<Services, "sql" | "hub">, a: PlaceArgs): Promise<void> {
  const moved = await services.sql.begin(async (tx) => {
    const sql = tx as unknown as Sql;
    const doc = await getDocForUpdate(sql, a.docId, true);
    if (!doc) throw notFound();
    const target = await lockFolderChain(sql, a.targetId);
    if (!target) throw notFound("Folder");
    const moving = a.fromId !== undefined && a.fromId !== a.targetId;
    const from = moving ? await lockFolderChain(sql, a.fromId as string) : null;
    const caller = await lockedCaller(sql, a.caller);
    const t = folderRoleAt(target, caller);
    needRole(t, "editor", "Filing docs in the folder");
    if (!target.shared)
      throw new HttpError(
        400,
        "invalid-request",
        "Not a shared folder: file a doc in your own folders with PATCH /api/me/docs/:id",
      );
    const own = await ownRights(sql, a.docId, a.caller.userId);
    if (moving) {
      if (!from) throw notFound("Folder");
      const f = folderRoleAt(from, caller);
      if (!f.role) throw notFound("Folder");
      const placed = await sql<{ added_by: string | null; created_at: Date }[]>`
        SELECT added_by, created_at FROM folder_docs WHERE folder_id = ${a.fromId as string} AND doc_id = ${a.docId}
        FOR UPDATE`;
      if (!placed[0]) throw notFound("Document in that folder");
      if (from.workspaceId === target.workspaceId) {
        needRole(f, "editor", "Moving docs");
        // Onto the doc's placement there: the stronger of the two contributors stays.
        await mergePlacement(sql, a.targetId, a.docId, placed[0].added_by, placed[0].created_at);
        await sql`DELETE FROM folder_docs WHERE folder_id = ${a.fromId as string} AND doc_id = ${a.docId}`;
        return true;
      }
      needRole(f, "owner", "Moving docs out of the shared folder");
      if (!own) throw noOwnAccess("Moving a doc to another workspace");
      await sql`DELETE FROM folder_docs WHERE folder_id = ${a.fromId as string} AND doc_id = ${a.docId}`;
      await mergePlacement(sql, a.targetId, a.docId, a.caller.userId);
      return true;
    }
    if (!own) throw noOwnAccess();
    await mergePlacement(sql, a.targetId, a.docId, a.caller.userId);
    await sql`UPDATE user_docs SET folder_id = NULL WHERE user_id = ${a.caller.userId} AND doc_id = ${a.docId}`;
    return false;
  });
  if (moved) closeFolderConnections(services, [a.docId]);
}

/**
 * Removes a doc from a workspace folder (the owner role there, even for the account that filed it). The doc
 * itself is untouched. `requireOwn`: the caller must keep their own access (moving it to a personal
 * folder). Returns false when the doc was not filed there.
 */
export async function unplaceDoc(
  services: Pick<Services, "sql" | "hub">,
  a: { caller: FolderCaller & { userId: string }; docId: string; folderId: string; requireOwn?: boolean },
): Promise<boolean> {
  const removed = await services.sql.begin(async (tx) => {
    const sql = tx as unknown as Sql;
    await getDocForUpdate(sql, a.docId, true);
    const state = await lockFolderChain(sql, a.folderId);
    if (!state) throw notFound("Folder");
    const at = folderRoleAt(state, await lockedCaller(sql, a.caller));
    if (!at.role) throw notFound("Folder");
    const rows = await sql`
      SELECT 1 FROM folder_docs WHERE folder_id = ${a.folderId} AND doc_id = ${a.docId} FOR UPDATE`;
    if (!rows[0]) return false;
    if (at.role !== "owner")
      throw forbidden("Removing a doc from the shared folder or moving it out needs the owner role there");
    if (a.requireOwn && !(await ownRights(sql, a.docId, a.caller.userId)))
      throw noOwnAccess("Moving a doc out of the shared folder");
    await sql`DELETE FROM folder_docs WHERE folder_id = ${a.folderId} AND doc_id = ${a.docId}`;
    return true;
  });
  if (removed) closeFolderConnections(services, [a.docId]);
  return removed;
}

// ───────────────────────────── Folder structure ─────────────────────────────

/** Whether `name` is taken among the siblings under `parentId` (top level: among `topCreator`'s). */
async function nameTaken(
  sql: Sql,
  parentId: string | null,
  name: string,
  exceptId: string | null,
  topCreator: string,
): Promise<boolean> {
  const rows =
    parentId === null
      ? await sql`
          SELECT 1 FROM folders WHERE user_id = ${topCreator} AND parent_id IS NULL AND name = ${name}
            AND id <> ${exceptId ?? ""}`
      : await sql`
          SELECT 1 FROM folders WHERE parent_id = ${parentId} AND name = ${name} AND id <> ${exceptId ?? ""}`;
  return rows.length > 0;
}

async function freeName(
  sql: Sql,
  parentId: string | null,
  base: string,
  exceptId: string,
  topCreator: string,
): Promise<string> {
  let name = base;
  for (let i = 2; await nameTaken(sql, parentId, name, exceptId, topCreator); i++) {
    const suffix = ` (${i})`;
    name = [...base].slice(0, LIMITS.maxFolderNameLength - suffix.length).join("") + suffix;
  }
  return name;
}

/**
 * Creates a subfolder of `parentId` (editor in a workspace; the owner, i.e. its creator, of a personal
 * folder). The new folder's creator is recorded, but inside a workspace that gives them no role.
 */
export async function createSubfolder(
  services: Pick<Services, "sql">,
  caller: FolderCaller & { userId: string },
  name: string,
  parentId: string,
): Promise<string> {
  return services.sql.begin(async (tx) => {
    const sql = tx as unknown as Sql;
    await lockFolders(sql, caller.userId);
    const parent = await lockFolderChain(sql, parentId);
    if (!parent) throw notFound("Parent folder");
    const at = folderRoleAt(parent, await lockedCaller(sql, caller));
    if (!at.role) throw notFound("Parent folder");
    needRole(at, parent.shared ? "editor" : "owner", "Creating folders here");
    const [{ n }] = (await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM folders WHERE user_id = ${caller.userId}`) as unknown as [{ n: number }];
    if (n >= LIMITS.maxFoldersPerUser)
      throw new HttpError(400, "invalid-request", `At most ${LIMITS.maxFoldersPerUser} folders per account`);
    if (parent.chain.length + 1 > LIMITS.maxFolderDepth) throw folderTooDeep();
    if (await nameTaken(sql, parentId, name, null, caller.userId)) throw folderExists(name);
    const id = newId();
    await sql`INSERT INTO folders (id, user_id, parent_id, name) VALUES (${id}, ${caller.userId}, ${parentId}, ${name})`;
    return id;
  }) as Promise<string>;
}

/** Whether a grant, invite or link is stored on the folder or anywhere below it. */
async function carriesSharing(sql: Sql, folderId: string): Promise<boolean> {
  const ids = (await subtreeIds(sql, folderId)).map((r) => r.id);
  const rows = await sql`
    SELECT 1 FROM folder_members WHERE folder_id = ANY(${ids}::text[])
    UNION ALL SELECT 1 FROM folder_invites WHERE folder_id = ANY(${ids}::text[])
    UNION ALL SELECT 1 FROM folder_links WHERE folder_id = ANY(${ids}::text[])
    LIMIT 1`;
  return rows.length > 0;
}

/**
 * Renames and/or moves a folder (see the module comment). A personal subtree moved into a workspace
 * becomes the workspace's (its filed docs become placements of whoever filed them). A folder moved out
 * of its workspace keeps the grants and links stored on it, becomes a shared folder of its own, and
 * the mover is recorded as its owner; roles it inherited from the old workspace end.
 */
export async function updateFolderAt(
  services: Pick<Services, "sql" | "hub">,
  caller: FolderCaller & { userId: string },
  id: string,
  change: { name?: string | undefined; parentId?: string | null | undefined },
): Promise<void> {
  const affected = await services.sql.begin(async (tx) => {
    const sql = tx as unknown as Sql;
    await lockFolders(sql, caller.userId);
    const cur = await lockFolderChain(sql, id);
    if (!cur) throw notFound("Folder");
    const f = cur.folder;
    const name = change.name ?? f.name;
    const parentId = change.parentId === undefined ? f.parentId : change.parentId;
    const moving = parentId !== f.parentId;
    let target: FolderState | null = null;
    if (moving && parentId !== null) {
      target = await lockFolderChain(sql, parentId);
      if (!target) throw notFound("Parent folder");
    }
    const who = await lockedCaller(sql, caller);
    const at = folderRoleAt(cur, who);
    if (!at.role) throw notFound("Folder");
    const t = target ? folderRoleAt(target, who) : null;
    const needTarget = () => {
      if (!target || !t) return;
      if (!t.role) throw notFound("Parent folder");
      // Into a workspace: editor there. Into a personal folder: only into one's own.
      needRole(t, target.shared ? "editor" : "owner", "Moving folders there");
    };

    if (!cur.shared) {
      needRole(at, "owner", "Changing the folder");
      needTarget();
    } else {
      const isRoot = cur.workspaceId === f.id;
      const up = isRoot ? null : parentState(cur);
      const upRole = up ? folderRoleAt(up, who).role : null;
      const organiser = atLeast(upRole, "editor");
      if (!moving) {
        if (at.role !== "owner" && !organiser)
          throw forbidden(
            "Renaming the folder needs the owner role, or the editor role on its parent folder",
          );
      } else if (target !== null && !isRoot && target.workspaceId === cur.workspaceId) {
        if (!organiser) throw forbidden("Moving the folder needs the editor role on its parent folder");
        needTarget();
      } else {
        needRole(at, "owner", "Moving the folder out of its shared folder");
        // A subfolder takes its subtree away from the workspace: that is the call of the workspace's
        // owners, not of someone who owns only a part of it. An owner of a subfolder (or of the parent)
        // could otherwise move the workspace's docs into a subfolder of theirs (an editor move) and take
        // it, with access to those docs, out of the workspace. A member role, never a folder link.
        if (!isRoot && !cur.isOwner(caller.userId, cur.workspaceId as string))
          throw forbidden(
            "Moving a subfolder out of its shared folder needs the owner role on the top shared folder",
          );
        needTarget();
      }
    }

    if (moving && target) {
      const tree = await subtreeIds(sql, id);
      if (tree.some((x) => x.id === parentId))
        throw new HttpError(
          400,
          "folder-cycle",
          "A folder cannot be moved into itself or one of its subfolders",
        );
      const height = Math.max(...tree.map((x) => x.level));
      if (target.chain.length + height > LIMITS.maxFolderDepth) throw folderTooDeep();
    }
    if (await nameTaken(sql, parentId, name, id, f.creatorId)) throw folderExists(name);
    // A personal subtree joining a workspace: workspace roots nested in it that the mover does not own
    // stay out of it (nobody gains a role on them through the move).
    if (moving && !cur.shared && target?.shared) await detachForeignRoots(sql, id, caller.userId);
    // Folders that join a workspace from outside it bring along what is stored on them (grants, invites,
    // links; a shared folder also its mover as owner): that would hand out roles in the workspace, which
    // is its owners' call. So such a move needs the owner role on the target; an editor (or a folder link
    // holder) may only bring in plain personal folders. Grant, invite and link changes below `id` lock
    // its chain, so what is checked here stays as it is until commit.
    const joining = moving && target?.shared && (!cur.shared || cur.workspaceId !== target.workspaceId);
    if (joining && t?.memberRole !== "owner" && (cur.shared || (await carriesSharing(sql, id))))
      throw forbidden(
        "Moving a folder that is or was shared, or that has people, invites or links on a folder inside it, into a shared folder needs the owner role there",
      );
    await sql`UPDATE folders SET name = ${name}, parent_id = ${parentId} WHERE id = ${id}`;
    if (!moving) return [];

    const after = await loadFolderState(sql, id);
    if (after && cur.shared && after.workspaceId !== cur.workspaceId) {
      // Out of its workspace (or a root into another): it stays shared with what is stored on it.
      await sql`UPDATE folders SET shared_at = COALESCE(shared_at, now()) WHERE id = ${id}`;
      await sql`
        INSERT INTO folder_members (folder_id, user_id, role, granted_by)
        VALUES (${id}, ${caller.userId}, 'owner', ${caller.userId})
        ON CONFLICT (folder_id, user_id) DO UPDATE SET role = 'owner', granted_by = EXCLUDED.granted_by`;
    }
    if (after && !cur.shared && after.shared) await absorbFilings(sql, id);
    return docsInSubtree(sql, id);
  });
  closeFolderConnections(services, affected);
}

/**
 * Deletes a folder. Personal: as before (contents move to the parent). In a workspace: the owner role;
 * a workspace root goes with its whole subtree (the docs themselves stay with their owners); another
 * folder's subfolders and docs move to its parent, which needs the editor role there.
 */
export async function deleteFolderAt(
  services: Pick<Services, "sql" | "hub">,
  caller: FolderCaller & { userId: string },
  id: string,
  personalDelete: (sql: Sql, creatorId: string, id: string) => Promise<void>,
): Promise<void> {
  const affected = await services.sql.begin(async (tx) => {
    const sql = tx as unknown as Sql;
    await lockFolders(sql, caller.userId);
    const cur = await lockFolderChain(sql, id);
    if (!cur) throw notFound("Folder");
    const who = await lockedCaller(sql, caller);
    const at = folderRoleAt(cur, who);
    needRole(at, "owner", "Deleting the folder");
    const f = cur.folder;
    if (!cur.shared) {
      await personalDelete(sql, f.creatorId, id);
      return [];
    }
    const docs = await docsInSubtree(sql, id);
    if (cur.workspaceId === f.id || f.parentId === null) {
      await sql`DELETE FROM folders WHERE id = ${id}`;
      return docs;
    }
    const up = parentState(cur) as FolderState;
    if (!atLeast(folderRoleAt(up, who).role, "editor"))
      throw forbidden(
        "Deleting the folder moves its contents to the parent folder: that needs the editor role there",
      );
    await sql`SELECT id FROM folders WHERE parent_id = ${id} ORDER BY id FOR NO KEY UPDATE`;
    const children = await sql<{ id: string; name: string }[]>`
      SELECT id, name FROM folders WHERE parent_id = ${id} ORDER BY name, id`;
    for (const child of children) {
      const name = await freeName(sql, f.parentId, child.name, child.id, f.creatorId);
      await sql`UPDATE folders SET parent_id = ${f.parentId}, name = ${name} WHERE id = ${child.id}`;
    }
    // Docs move to the parent; where it already files one, the stronger contributor stays.
    const placements = await sql<{ doc_id: string; added_by: string | null; created_at: Date }[]>`
      SELECT doc_id, added_by, created_at FROM folder_docs WHERE folder_id = ${id} ORDER BY doc_id FOR UPDATE`;
    for (const p of placements) await mergePlacement(sql, f.parentId, p.doc_id, p.added_by, p.created_at);
    await sql`DELETE FROM folders WHERE id = ${id}`;
    return docs;
  });
  closeFolderConnections(services, affected);
}

// ───────────────────────────── Contents view ─────────────────────────────

interface DocInfoRow {
  id: string;
  title: string;
  link_mode: string;
  current_version: number;
  created_at: Date;
  last_activity_at: Date | null;
  last_activity_kind: string | null;
  last_activity_by: string | null;
  open_threads: number;
}

async function docInfos(sql: Sql, ids: readonly string[]): Promise<Map<string, DocInfoRow>> {
  if (ids.length === 0) return new Map();
  const rows = await sql<DocInfoRow[]>`
    SELECT d.id, COALESCE(d.title_override, p.title, v.entry, d.id) AS title, d.link_mode, d.current_version,
      d.created_at, d.last_activity_at, d.last_activity_kind, d.last_activity_by,
      (SELECT count(*)::int FROM comments c
        WHERE c.doc_id = d.id AND c.parent_id IS NULL AND NOT c.resolved) AS open_threads
    FROM docs d
    LEFT JOIN doc_versions v ON v.doc_id = d.id AND v.version = d.current_version
    LEFT JOIN doc_pages p ON p.doc_id = d.id AND p.version = d.current_version AND p.path = v.entry
    WHERE d.id = ANY(${[...ids]}::text[]) AND (d.expires_at IS NULL OR d.expires_at > now())`;
  return new Map(rows.map((r) => [r.id, r]));
}

/** GET /api/folders/:id/contents for a caller with role `at` on the folder `state`. */
export async function folderContentsView(
  sql: Sql,
  publicUrl: string,
  state: FolderState,
  caller: FolderCaller,
  at: FolderRoleAt,
): Promise<FolderContentsResponse> {
  const f = state.folder;
  const path: FolderRef[] = [];
  for (let i = 0; i < state.chain.length - 1; i++) {
    const chain = state.chain.slice(0, i + 1);
    const ids = new Set(chain.map((x) => x.id));
    const prefix = new FolderState(
      chain,
      state.grants.filter((g) => ids.has(g.folderId)),
    );
    if (folderRoleAt(prefix, caller).role) path.push({ id: chain[i]!.id, name: chain[i]!.name });
  }
  // Breadcrumbs start at the topmost folder the caller reaches without gaps.
  const folders = await childNodes(sql, state, caller, caller.userId);

  let entries: { docId: string; addedBy: string | null; addedAt: Date }[];
  if (state.shared) {
    const rows = await sql<{ doc_id: string; added_by: string | null; created_at: Date }[]>`
      SELECT doc_id, added_by, created_at FROM folder_docs WHERE folder_id = ${f.id}`;
    entries = rows.map((r) => ({ docId: r.doc_id, addedBy: r.added_by, addedAt: r.created_at }));
  } else {
    // A personal folder: its owner's filings (members and pins), as in My docs.
    const rows = await sql<{ doc_id: string; created_at: Date }[]>`
      SELECT ud.doc_id, ud.created_at FROM user_docs ud
      WHERE ud.user_id = ${caller.userId ?? ""} AND ud.folder_id = ${f.id}
        AND (ud.pinned OR EXISTS (
          SELECT 1 FROM doc_members m WHERE m.doc_id = ud.doc_id AND m.user_id = ud.user_id))`;
    entries = rows.map((r) => ({ docId: r.doc_id, addedBy: caller.userId ?? "", addedAt: r.created_at }));
  }
  const ids = entries.map((e) => e.docId);
  const [infos, viaFolders, own, refs] = await Promise.all([
    docInfos(sql, ids),
    placementRoles(sql, ids, caller),
    caller.userId
      ? storedRights(
          sql,
          ids.map((docId) => ({ docId, userId: caller.userId as string })),
        )
      : Promise.resolve(new Map<string, DocRole>()),
    accountRefs(
      sql,
      entries.map((e) => e.addedBy),
    ),
  ]);
  const docs: (FolderDocItem & { sortAt: string })[] = [];
  for (const e of entries) {
    const info = infos.get(e.docId);
    if (!info) continue; // expired
    const role = maxRole(
      viaFolders.get(e.docId)?.role ?? null,
      caller.userId ? (own.get(`${e.docId}|${caller.userId}`) ?? null) : null,
    );
    const lastAt = (info.last_activity_at ?? info.created_at).toISOString();
    const base = {
      id: e.docId,
      url: `${publicUrl}/d/${e.docId}`,
      addedBy: (e.addedBy && refs.get(e.addedBy)) || null,
      addedAt: e.addedAt.toISOString(),
    };
    if (!role) {
      const at2 = e.addedAt.toISOString();
      docs.push({
        ...base,
        title: "",
        role: null,
        linkMode: "link",
        version: 0,
        lastActivity: { at: at2, kind: "created", by: null },
        openThreads: 0,
        unavailable: true,
        sortAt: at2,
      });
      continue;
    }
    docs.push({
      ...base,
      title: info.title,
      role,
      linkMode: (info.link_mode === "restricted" ? "restricted" : "link") as LinkMode,
      version: info.current_version,
      lastActivity: {
        at: lastAt,
        kind: (info.last_activity_kind ?? "created") as ActivityKind,
        by: info.last_activity_by,
      },
      openThreads: info.open_threads,
      sortAt: lastAt,
    });
  }
  docs.sort((a, b) => b.sortAt.localeCompare(a.sortAt) || a.id.localeCompare(b.id));
  return {
    folder: {
      id: f.id,
      name: f.name,
      parentId: f.parentId,
      workspaceId: state.workspaceId,
      shared: f.sharedAt !== null,
    },
    role: at.role as FolderRole,
    via: at.memberRole ? "member" : "link",
    path,
    folders,
    docs: docs.map(({ sortAt: _sortAt, ...d }) => d),
  };
}

// ───────────────────────────── Account deletion ─────────────────────────────

/**
 * Before an account is deleted (inside its transaction, before its doc grants go; see `deleteAccount`):
 *
 * - every shared folder that would be left without an owner gets one: the longest-standing remaining
 *   member with a grant on that folder, highest role first (folders are handled top down, so a
 *   subfolder's members are not promoted where the workspace above keeps an owner). A workspace root
 *   with nobody left goes; its subfolders that are shared with other people stay, as workspaces of
 *   their own (handled the same way);
 * - folders it created inside workspaces are handed to an owner of them (`folders.user_id` cascades with
 *   the account and would take other people's subfolders and placements along); workspace roots filed
 *   in its personal folders (which go with it) move to the top level;
 * - its placements pass to a successor who could have filed the doc there (editor on the folder) and
 *   whose own rights on the doc are no higher than the account's, else they stay without a contributor
 *   (unavailable until an owner removes them or someone files the doc again).
 *
 * Returns the docs whose folder access changed (their folder connections are closed after commit).
 */
export async function handOverFolders(sql: Sql, userId: string): Promise<string[]> {
  const affected = new Set<string>();
  /** Whether someone else owns the folder once the account is gone (its grants and fallback left out). */
  const ownerRemains = (state: FolderState) => {
    const chain = state.chain.map((f) => (f.creatorId === userId ? { ...f, creatorId: "" } : f));
    const maps = resolveFolderRoles(
      chain,
      state.grants.filter((g) => g.userId !== userId),
    );
    const here = maps[maps.length - 1] as Map<string, { role: FolderRole }>;
    return [...here.entries()].some(([u, r]) => u !== "" && r.role === "owner");
  };
  const handled = new Set<string>();
  const ensureOwner = async (id: string): Promise<void> => {
    if (handled.has(id)) return;
    handled.add(id);
    const state = await lockFolderChain(sql, id);
    if (!state || !state.shared || ownerRemains(state)) return;
    const next = state.grants
      .filter((g) => g.folderId === id && g.userId !== userId)
      .sort((a, b) => rank(b.role) - rank(a.role) || a.createdAt.getTime() - b.createdAt.getTime())[0];
    if (next) {
      await sql`UPDATE folder_members SET role = 'owner' WHERE folder_id = ${id} AND user_id = ${next.userId}`;
      return;
    }
    if (state.workspaceId !== id) return; // below a root that is handed over or removed itself
    for (const d of await docsInSubtree(sql, id)) affected.add(d);
    // Subfolders shared with other people (the topmost ones) stay, as workspaces of their own.
    const kept = await sql<{ id: string }[]>`
      WITH RECURSIVE down AS (
        SELECT f.id, 1 AS level, EXISTS (
          SELECT 1 FROM folder_members m WHERE m.folder_id = f.id AND m.user_id <> ${userId}) AS kept
        FROM folders f WHERE f.parent_id = ${id}
        UNION ALL
        SELECT f.id, down.level + 1, EXISTS (
          SELECT 1 FROM folder_members m WHERE m.folder_id = f.id AND m.user_id <> ${userId})
        FROM folders f JOIN down ON f.parent_id = down.id WHERE NOT down.kept AND down.level < 100
      ) SELECT id FROM down WHERE kept ORDER BY id`;
    for (const k of kept) {
      const ks = await lockFolderChain(sql, k.id);
      if (!ks) continue;
      await detachFolder(sql, ks.folder);
      await sql`UPDATE folders SET shared_at = COALESCE(shared_at, now()) WHERE id = ${k.id}`;
    }
    await sql`DELETE FROM folders WHERE id = ${id}`;
    for (const k of kept) await ensureOwner(k.id);
  };
  // Folders it owns by grant, and the workspace roots it created (their owner of last resort), top down.
  const candidates = await sql<{ id: string }[]>`
    SELECT folder_id AS id FROM folder_members WHERE user_id = ${userId} AND role = 'owner'
    UNION
    SELECT id FROM folders WHERE user_id = ${userId} AND shared_at IS NOT NULL`;
  const depth = new Map<string, number>();
  for (const { id } of candidates) {
    const state = await lockFolderChain(sql, id);
    if (state) depth.set(id, state.chain.length);
  }
  for (const id of [...depth.keys()].sort(
    (a, b) => (depth.get(a) as number) - (depth.get(b) as number) || a.localeCompare(b),
  ))
    await ensureOwner(id);

  const created = await sql<{ id: string }[]>`SELECT id FROM folders WHERE user_id = ${userId} ORDER BY id`;
  for (const { id } of created) {
    const state = await lockFolderChain(sql, id);
    if (!state || !state.shared) continue;
    // Only an owner becomes the creator (the creator is a workspace root's owner of last resort).
    const roles = state.roles[state.roles.length - 1] as Map<string, { role: FolderRole }>;
    const heir = [...roles.entries()]
      .filter(([u, r]) => u !== userId && r.role === "owner")
      .map(([u]) => u)
      .sort()[0];
    if (!heir) continue;
    const f = state.folder;
    const name = f.parentId === null ? await freeName(sql, null, f.name, f.id, heir) : f.name;
    await sql`UPDATE folders SET user_id = ${heir}, name = ${name} WHERE id = ${id}`;
  }
  // Workspace roots filed in the account's personal folders (which go with it) move to the top level.
  const nested = await sql<{ id: string; user_id: string; name: string }[]>`
    SELECT f.id, f.user_id, f.name FROM folders f JOIN folders p ON p.id = f.parent_id
    WHERE p.user_id = ${userId} AND f.user_id <> ${userId} AND f.shared_at IS NOT NULL ORDER BY f.id`;
  for (const f of nested) {
    const state = await lockFolderChain(sql, f.id);
    if (!state || state.workspaceId !== f.id) continue;
    const name = await freeName(sql, null, f.name, f.id, f.user_id);
    await sql`UPDATE folders SET parent_id = NULL, name = ${name} WHERE id = ${f.id}`;
  }

  // Its placements: to a successor that gains nothing by it, else kept without a contributor.
  const placed = await sql<{ folder_id: string; doc_id: string }[]>`
    SELECT folder_id, doc_id FROM folder_docs WHERE added_by = ${userId} ORDER BY doc_id, folder_id`;
  for (const docId of new Set(placed.map((p) => p.doc_id))) {
    affected.add(docId);
    const mine = await ownRights(sql, docId, userId);
    const people = await sql<{ user_id: string }[]>`
      SELECT user_id FROM doc_members WHERE doc_id = ${docId} AND user_id <> ${userId}
      UNION
      SELECT user_id FROM user_docs WHERE doc_id = ${docId} AND user_id <> ${userId}`;
    const rights = mine
      ? await storedRights(
          sql,
          people.map((p) => ({ docId, userId: p.user_id })),
        )
      : new Map<string, DocRole>();
    const eligible = people
      .map((p) => ({ userId: p.user_id, role: rights.get(`${docId}|${p.user_id}`) ?? null }))
      .filter((c) => c.role !== null && rank(c.role) <= rank(mine))
      .sort((a, b) => rank(b.role) - rank(a.role) || a.userId.localeCompare(b.userId));
    for (const p of placed.filter((x) => x.doc_id === docId)) {
      const state = eligible.length ? await lockFolderChain(sql, p.folder_id) : null;
      const heir = state ? eligible.find((c) => atLeast(state.roleOf(c.userId), "editor")) : undefined;
      await sql`
        UPDATE folder_docs SET added_by = ${heir?.userId ?? null}
        WHERE folder_id = ${p.folder_id} AND doc_id = ${docId}`;
    }
  }
  return [...affected];
}

export { atLeast };
