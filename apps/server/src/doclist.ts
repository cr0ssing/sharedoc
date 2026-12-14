/**
 * The account doc list ("My docs" and "Recent"), personal folders, and the per-doc activity the list
 * shows (docs/concept-accounts.md, "Doc list, recent, folders").
 *
 * - My docs: the caller is a member (owner, editor, viewer, `token` grant) or pinned the doc.
 * - Recent: `user_docs` rows of opened docs that are not in My docs, capped at `LIMITS.maxRecentDocs`.
 * - `user_docs.listed` mirrors `pinned` ('mine' / 'recent'); membership is read from `doc_members`, so a
 *   grant made by someone else shows up without touching the grantee's rows.
 * - Restricted docs without a grant are never listed (their title is not the caller's to see anymore).
 * - A password-protected doc without a grant shows its live metadata only while the caller's last open
 *   happened under the current password (`user_docs.password_key`); otherwise the row is a locked
 *   placeholder (`locked: true`) until the caller opens it again with the password.
 */
import {
  LIMITS,
  maxRole,
  type ActivityKind,
  type DocPlacement,
  type DocRole,
  type DocListItem,
  type DocListKind,
  type LinkMode,
  type MemberRole,
} from "@sharedoc/shared";
import type { Sql } from "./db.ts";
import { HttpError, notFound } from "./errors.ts";
import {
  accountRefs,
  placementRoles,
  storedRightsOf,
  toDocPlacement,
  userFolders,
  type UserFolder,
} from "./folderContents.ts";
import type { FolderCredential } from "./folderLinks.ts";
import { newId, sha256Hex } from "./ids.ts";
import { getOwnersOf } from "./roles.ts";

// ───────────────────────────── Activity ─────────────────────────────

/**
 * Updates the doc's last activity (and, for comments and replies, `last_comment_seq`). Call it in the
 * same transaction as the change, after locking the doc row.
 */
export async function recordActivity(
  sql: Sql,
  docId: string,
  kind: ActivityKind,
  by: string | null,
  commentSeq?: number | string,
): Promise<void> {
  await sql`
    UPDATE docs SET last_activity_at = now(), last_activity_kind = ${kind}, last_activity_by = ${by},
      last_comment_seq = GREATEST(COALESCE(last_comment_seq, 0), ${commentSeq ?? 0}::bigint)
    WHERE id = ${docId}`;
}

// ───────────────────────────── Opened / seen ─────────────────────────────

/**
 * Fingerprint of the password a doc had when the user opened it (null = no password). The list shows
 * live metadata of a protected doc without a grant only while it matches the doc's current password
 * (in SQL: `encode(sha256(convert_to(password_hash, 'UTF8')), 'hex')`, the same digest).
 */
export function passwordKey(passwordHash: string | null): string | null {
  return passwordHash === null ? null : sha256Hex(passwordHash);
}

/**
 * A logged-in user opened the doc: (re)lists it with `last_opened_at = now()` and marks what the
 * request observed (`doc`, the row the response was built from) as seen: a version or comment that
 * landed after that read stays unread. Records the password the doc was opened under, unless
 * `ownAccess` is false: access only through a workspace folder proves nothing about the password, and
 * must not turn into own rights (which would outlive the folder access and could be contributed
 * elsewhere). Then trims Recent to its cap.
 */
export async function recordOpen(
  sql: Sql,
  userId: string,
  doc: { id: string; currentVersion: number; lastCommentSeq: number; passwordHash: string | null },
  ownAccess = true,
): Promise<void> {
  await sql`
    INSERT INTO user_docs (user_id, doc_id, listed, last_opened_at, seen_version, seen_comment_seq, password_key)
    SELECT ${userId}, d.id, 'recent', now(), ${doc.currentVersion}::int, ${doc.lastCommentSeq}::bigint,
      ${ownAccess ? passwordKey(doc.passwordHash) : null}::text
    FROM docs d WHERE d.id = ${doc.id}
    ON CONFLICT (user_id, doc_id) DO UPDATE SET
      last_opened_at = now(),
      seen_version = GREATEST(COALESCE(user_docs.seen_version, 0), EXCLUDED.seen_version),
      seen_comment_seq = GREATEST(COALESCE(user_docs.seen_comment_seq, 0), EXCLUDED.seen_comment_seq),
      password_key = CASE WHEN ${ownAccess} THEN EXCLUDED.password_key ELSE user_docs.password_key END`;
  await trimRecent(sql, userId);
}

/** Drops the oldest Recent rows beyond the cap (rows of My docs never count). */
export async function trimRecent(sql: Sql, userId: string): Promise<void> {
  const over = await sql`
    SELECT 1 FROM user_docs ud
    WHERE ud.user_id = ${userId} AND NOT ud.pinned
      AND NOT EXISTS (SELECT 1 FROM doc_members m WHERE m.doc_id = ud.doc_id AND m.user_id = ${userId})
    OFFSET ${LIMITS.maxRecentDocs} LIMIT 1`;
  if (over.length === 0) return;
  // Docs filed in workspace folders the user has a role on are in their My docs (not Recent): their
  // entries (last open, what was seen) stay. Placements elsewhere do not exempt anything.
  const workspace = [...(await userFolders(sql, userId)).values()]
    .filter((f) => f.workspaceId)
    .map((f) => f.id);
  await sql`
    DELETE FROM user_docs WHERE user_id = ${userId} AND doc_id IN (
      SELECT ud.doc_id FROM user_docs ud
      WHERE ud.user_id = ${userId} AND NOT ud.pinned
        AND NOT EXISTS (SELECT 1 FROM doc_members m WHERE m.doc_id = ud.doc_id AND m.user_id = ${userId})
        AND NOT EXISTS (
          SELECT 1 FROM folder_docs fd WHERE fd.doc_id = ud.doc_id AND fd.folder_id = ANY(${workspace}::text[]))
      ORDER BY ud.last_opened_at DESC NULLS LAST, ud.created_at DESC
      OFFSET ${LIMITS.maxRecentDocs})`;
}

/** A counter before and after the user's own change (read under the doc row lock of that change). */
export interface OwnStep {
  before: number;
  after: number;
}

/**
 * The user's own change (a version, a comment) should not mark the doc unread for them, but must not
 * hide anyone else's change either: a counter only moves to `after` when the user had already seen
 * everything up to `before`. Counters not passed stay as they are.
 */
export async function markOwnChange(
  sql: Sql,
  userId: string,
  docId: string,
  change: { version?: OwnStep; commentSeq?: OwnStep },
): Promise<void> {
  const v = change.version ?? null;
  const s = change.commentSeq ?? null;
  await sql`
    UPDATE user_docs SET
      seen_version = CASE WHEN ${v?.before ?? null}::int IS NOT NULL
          AND COALESCE(seen_version, 0) >= ${v?.before ?? null}::int
        THEN GREATEST(seen_version, ${v?.after ?? null}::int) ELSE seen_version END,
      seen_comment_seq = CASE WHEN ${s?.before ?? null}::bigint IS NOT NULL
          AND COALESCE(seen_comment_seq, 0) >= ${s?.before ?? null}::bigint
        THEN GREATEST(COALESCE(seen_comment_seq, 0), ${s?.after ?? null}::bigint) ELSE seen_comment_seq END
    WHERE user_id = ${userId} AND doc_id = ${docId}`;
}

/** A new doc of a logged-in uploader: in My docs (as owner), optionally filed, already seen. */
export async function listCreatedDoc(
  sql: Sql,
  userId: string,
  docId: string,
  folderId: string | null,
): Promise<void> {
  await sql`
    INSERT INTO user_docs (user_id, doc_id, folder_id, listed, last_opened_at, seen_version, seen_comment_seq)
    VALUES (${userId}, ${docId}, ${folderId}, 'recent', now(), 1, 0)
    ON CONFLICT (user_id, doc_id) DO NOTHING`;
}

// ───────────────────────────── List rows ─────────────────────────────

interface ListRow {
  id: string;
  title: string;
  link_mode: string;
  protected: boolean;
  current_version: number;
  expires_at: Date | null;
  created_at: Date;
  last_activity_at: Date | null;
  last_activity_kind: string | null;
  last_activity_by: string | null;
  last_comment_seq: string | number | null;
  member_role: MemberRole | null;
  folder_id: string | null;
  pinned: boolean;
  last_opened_at: Date | null;
  seen_version: number | null;
  seen_comment_seq: string | number | null;
  open_threads: number;
  pending_requests: number | null;
  /** Protected doc without a grant, last opened under another password (or none). */
  locked: boolean;
  ud_created_at: Date | null;
  owned: boolean;
}

export interface ListOptions {
  list: DocListKind;
  /** `mine` only: undefined = all, null = top level, id = that folder (personal or workspace). */
  folderId?: string | null | undefined;
  /** A single doc (whichever list it is in). */
  docId?: string;
  /** The caller's folders (`userFolders`), when already loaded. */
  folders?: Map<string, UserFolder>;
  /**
   * Folder link credentials of the request (single-doc lookups, `docId`): placements in folders they
   * reach count like those in the caller's own folders.
   */
  creds?: readonly FolderCredential[];
}

export async function listDocs(
  sql: Sql,
  publicUrl: string,
  userId: string,
  opts: ListOptions,
): Promise<DocListItem[]> {
  const one = opts.docId ?? null;
  const folders = opts.folders ?? (await userFolders(sql, userId));
  // Workspace folders the caller has a role on: the docs filed there are in their My docs.
  const workspace = [...folders.values()].filter((f) => f.workspaceId).map((f) => f.id);
  const creds = one !== null ? (opts.creds ?? []) : [];
  const viaLinks = creds.length > 0;
  const rows = await sql<ListRow[]>`
    WITH ids AS (
      SELECT doc_id FROM doc_members WHERE user_id = ${userId} AND (${one}::text IS NULL OR doc_id = ${one})
      UNION
      SELECT doc_id FROM user_docs WHERE user_id = ${userId} AND (${one}::text IS NULL OR doc_id = ${one})
      UNION
      SELECT doc_id FROM folder_docs WHERE folder_id = ANY(${workspace}::text[])
        AND (${one}::text IS NULL OR doc_id = ${one})
      UNION
      SELECT doc_id FROM folder_docs WHERE ${viaLinks} AND doc_id = ${one}
    )
    SELECT d.id, COALESCE(d.title_override, p.title, v.entry, d.id) AS title, d.link_mode,
      d.password_hash IS NOT NULL AS protected, d.current_version, d.expires_at, d.created_at,
      d.last_activity_at, d.last_activity_kind, d.last_activity_by, d.last_comment_seq,
      m.role AS member_role, ud.folder_id, COALESCE(ud.pinned, false) AS pinned, ud.last_opened_at,
      ud.seen_version, ud.seen_comment_seq,
      (SELECT count(*)::int FROM comments c
        WHERE c.doc_id = d.id AND c.parent_id IS NULL AND NOT c.resolved) AS open_threads,
      CASE WHEN m.role = 'owner' AND d.link_mode = 'restricted'
        THEN (SELECT count(*)::int FROM access_requests r WHERE r.doc_id = d.id) END AS pending_requests,
      (m.role IS NULL AND d.password_hash IS NOT NULL
        AND ud.password_key IS DISTINCT FROM encode(sha256(convert_to(d.password_hash, 'UTF8')), 'hex')) AS locked,
      ud.created_at AS ud_created_at,
      EXISTS (SELECT 1 FROM doc_members o WHERE o.doc_id = d.id AND o.role = 'owner') AS owned
    FROM ids
    JOIN docs d ON d.id = ids.doc_id
    LEFT JOIN doc_members m ON m.doc_id = d.id AND m.user_id = ${userId}
    LEFT JOIN user_docs ud ON ud.doc_id = d.id AND ud.user_id = ${userId}
    LEFT JOIN doc_versions v ON v.doc_id = d.id AND v.version = d.current_version
    LEFT JOIN doc_pages p ON p.doc_id = d.id AND p.version = d.current_version AND p.path = v.entry
    WHERE (d.expires_at IS NULL OR d.expires_at > now())`;

  const viaFolders = await placementRoles(
    sql,
    rows.map((r) => r.id),
    { userId, creds },
  );
  // Placements come back only where the caller reaches the folder (their folders, or a link's).
  const visiblePlacements = (id: string) =>
    (viaFolders.get(id)?.placements ?? []).filter((p) => viaLinks || folders.has(p.folderId));
  const workspaceFolder = (id: string | null | undefined) =>
    id ? (folders.get(id)?.workspaceId ?? null) !== null : false;

  const items = rows.filter((r) => {
    const placed = visiblePlacements(r.id);
    // A restricted doc without a grant is listed only when a workspace folder files it for the caller.
    if (r.member_role === null && r.link_mode !== "link" && placed.length === 0) return false;
    // Nothing ties the caller to it (a placement only in folders out of their reach).
    if (r.member_role === null && r.ud_created_at === null && placed.length === 0) return false;
    const inMine = r.member_role !== null || r.pinned || placed.length > 0;
    if (opts.docId !== undefined) return true;
    if (opts.list === "recent") return !inMine;
    if (!inMine) return false;
    if (opts.folderId === undefined) return true;
    if (opts.folderId === null) return (r.folder_id ?? null) === null && placed.length === 0;
    if (workspaceFolder(opts.folderId)) return placed.some((p) => p.folderId === opts.folderId);
    return r.folder_id === opts.folderId;
  });
  if (opts.list === "recent" && opts.docId === undefined) {
    items.sort((a, b) => (b.last_opened_at?.getTime() ?? 0) - (a.last_opened_at?.getTime() ?? 0));
    items.splice(LIMITS.maxRecentDocs);
  }
  const placedItems = items.flatMap((r) => visiblePlacements(r.id));
  const [owners, refs] = await Promise.all([
    getOwnersOf(
      sql,
      items.filter((r) => !r.locked || viaFolders.get(r.id)?.role).map((r) => r.id),
    ),
    accountRefs(
      sql,
      placedItems.map((p) => p.addedBy),
    ),
  ]);
  const out = items.map((r) => {
    const placed = visiblePlacements(r.id);
    // Own rights: the grant, else viewer of a `link` doc (a locked one: not under its current password).
    const own = storedRightsOf(
      { link_mode: r.locked ? "locked" : r.link_mode, password_hash: null, owned: r.owned },
      r.member_role,
      null,
    );
    const folderRole = viaFolders.get(r.id)?.role ?? null;
    const effective = maxRole(own, folderRole);
    const listedFolder =
      opts.folderId && workspaceFolder(opts.folderId)
        ? opts.folderId
        : (r.folder_id ?? placed[0]?.folderId ?? null);
    return toItem(
      // Access through a folder opens a protected doc without the password.
      { ...r, locked: r.locked && !folderRole },
      publicUrl,
      owners.get(r.id) ?? [],
      {
        effective,
        placements: placed.map((p) => toDocPlacement(p, refs)),
        folderId: listedFolder,
        inMine: r.member_role !== null || r.pinned || placed.length > 0,
      },
    );
  });
  if (opts.list !== "recent" || opts.docId !== undefined) {
    // By what the caller may see (a locked row has no activity of its own).
    out.sort((a, b) => b.lastActivity.at.localeCompare(a.lastActivity.at) || a.id.localeCompare(b.id));
  }
  return out;
}

interface Extra {
  effective: DocRole | null;
  placements: DocPlacement[];
  folderId: string | null;
  inMine: boolean;
}

function toItem(r: ListRow, publicUrl: string, owners: DocListItem["owners"], x: Extra): DocListItem {
  const inMine = x.inMine;
  const seenComment = Number(r.seen_comment_seq ?? 0);
  const folderFields = {
    ...(x.placements.length ? { placements: x.placements } : {}),
  };
  if (r.locked || !x.effective) {
    // Only what the caller knows themself: the doc's title, version and activity are behind the password
    // (or, for a doc filed in a workspace folder that gives nothing any more, out of reach).
    const iso =
      r.last_opened_at?.toISOString() ??
      r.ud_created_at?.toISOString() ??
      x.placements[0]?.addedAt ??
      new Date(0).toISOString();
    return {
      id: r.id,
      url: `${publicUrl}/d/${r.id}`,
      title: "",
      ...(r.locked ? { locked: true as const } : { unavailable: true as const }),
      list: inMine ? "mine" : "recent",
      role: r.locked ? null : r.member_role,
      owners: [],
      linkMode: "link",
      protected: r.locked,
      version: 0,
      lastActivity: { at: iso, kind: "created", by: null },
      unread: false,
      openThreads: 0,
      expiresAt: null,
      pendingRequests: null,
      folderId: inMine ? x.folderId : null,
      pinned: r.pinned,
      lastOpenedAt: r.last_opened_at?.toISOString() ?? null,
      createdAt: iso,
      effectiveRole: null,
      ...folderFields,
    };
  }
  return {
    id: r.id,
    url: `${publicUrl}/d/${r.id}`,
    title: r.title,
    list: inMine ? "mine" : "recent",
    role: r.member_role,
    owners,
    linkMode: (r.link_mode === "restricted" ? "restricted" : "link") as LinkMode,
    protected: r.protected,
    version: r.current_version,
    lastActivity: {
      at: (r.last_activity_at ?? r.created_at).toISOString(),
      kind: (r.last_activity_kind ?? "created") as ActivityKind,
      by: r.last_activity_by,
    },
    unread:
      r.seen_version === null ||
      r.current_version > r.seen_version ||
      Number(r.last_comment_seq ?? 0) > seenComment,
    openThreads: r.open_threads,
    expiresAt: r.expires_at?.toISOString() ?? null,
    pendingRequests: r.pending_requests,
    folderId: inMine ? x.folderId : null,
    pinned: r.pinned && r.member_role === null,
    lastOpenedAt: r.last_opened_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
    effectiveRole: x.effective,
    ...folderFields,
  };
}

// ───────────────────────────── Folders ─────────────────────────────

interface FolderRow {
  id: string;
  name: string;
  parent_id: string | null;
}

/** Serialises folder changes of one user (cycle, depth and name checks read-then-write). */
export async function lockFolders(sql: Sql, userId: string): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(4749, hashtext(${userId}))`;
}

export async function getFolder(sql: Sql, userId: string, id: string): Promise<FolderRow | null> {
  const rows = await sql<FolderRow[]>`
    SELECT id, name, parent_id FROM folders WHERE id = ${id} AND user_id = ${userId}`;
  return rows[0] ?? null;
}

/** Depth of a folder (top level = 1); 0 for the top level itself (null). */
async function depthOf(sql: Sql, folderId: string | null): Promise<number> {
  if (folderId === null) return 0;
  const rows = await sql<{ depth: number }[]>`
    WITH RECURSIVE up AS (
      SELECT id, parent_id, 1 AS depth FROM folders WHERE id = ${folderId}
      UNION ALL
      SELECT f.id, f.parent_id, up.depth + 1 FROM folders f JOIN up ON f.id = up.parent_id
      WHERE up.depth < 100
    ) SELECT max(depth)::int AS depth FROM up`;
  return rows[0]?.depth ?? 0;
}

async function nameTaken(
  sql: Sql,
  userId: string,
  parentId: string | null,
  name: string,
  exceptId: string | null,
): Promise<boolean> {
  const rows = await sql`
    SELECT 1 FROM folders WHERE user_id = ${userId} AND COALESCE(parent_id, '') = ${parentId ?? ""}
      AND name = ${name} AND id <> ${exceptId ?? ""}`;
  return rows.length > 0;
}

const folderExists = (name: string) =>
  new HttpError(409, "folder-exists", `A folder named "${name}" already exists there`);
const folderTooDeep = () =>
  new HttpError(400, "folder-too-deep", `Folders nest at most ${LIMITS.maxFolderDepth} levels deep`);

/** Creates a folder (call inside a transaction after `lockFolders`). */
export async function createFolder(
  sql: Sql,
  userId: string,
  name: string,
  parentId: string | null,
): Promise<FolderRow> {
  if (parentId !== null && !(await getFolder(sql, userId, parentId))) throw notFound("Parent folder");
  const [{ n }] = (await sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM folders WHERE user_id = ${userId}`) as unknown as [{ n: number }];
  if (n >= LIMITS.maxFoldersPerUser)
    throw new HttpError(400, "invalid-request", `At most ${LIMITS.maxFoldersPerUser} folders per account`);
  if ((await depthOf(sql, parentId)) + 1 > LIMITS.maxFolderDepth) throw folderTooDeep();
  if (await nameTaken(sql, userId, parentId, name, null)) throw folderExists(name);
  const rows = await sql<FolderRow[]>`
    INSERT INTO folders (id, user_id, parent_id, name) VALUES (${newId()}, ${userId}, ${parentId}, ${name})
    RETURNING id, name, parent_id`;
  return rows[0] as FolderRow;
}

/**
 * Deletes a folder; its subfolders and docs move to its parent. A subfolder whose name clashes with a
 * sibling there gets a ` (2)`, ` (3)` … suffix (inside a transaction after `lockFolders`).
 */
export async function deleteFolder(sql: Sql, userId: string, id: string): Promise<void> {
  const cur = await getFolder(sql, userId, id);
  if (!cur) throw notFound("Folder");
  // Every child, also shared folders of other creators filed here (they would go with the cascade).
  const children = await sql<(FolderRow & { user_id: string })[]>`
    SELECT id, name, parent_id, user_id FROM folders WHERE parent_id = ${id} ORDER BY name, id`;
  for (const child of children) {
    let name = child.name;
    // Top-level names are unique per creator; below, among the parent's children.
    const taken = (n: string) =>
      cur.parent_id === null
        ? nameTaken(sql, child.user_id, null, n, child.id)
        : sql`SELECT 1 FROM folders WHERE parent_id = ${cur.parent_id} AND name = ${n} AND id <> ${child.id}`.then(
            (r) => r.length > 0,
          );
    for (let i = 2; await taken(name); i++) {
      const suffix = ` (${i})`;
      name = [...child.name].slice(0, LIMITS.maxFolderNameLength - suffix.length).join("") + suffix;
    }
    await sql`UPDATE folders SET parent_id = ${cur.parent_id}, name = ${name} WHERE id = ${child.id}`;
  }
  await sql`UPDATE user_docs SET folder_id = ${cur.parent_id} WHERE user_id = ${userId} AND folder_id = ${id}`;
  await sql`DELETE FROM folders WHERE id = ${id} AND user_id = ${userId}`;
}
