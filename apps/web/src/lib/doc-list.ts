import {
  DOC_ROLE_RANK,
  type DocActivity,
  type DocListItem,
  type DocListPatch,
  type DocRole,
  type FolderNode,
  type FolderRole,
  type ImportDocsResponse,
  type MemberRole,
} from "@sharedoc/shared";
import { relativeTime } from "./time";

/** Folders flattened depth-first (as the tree shows them), with their depth (0 = top level) and path. */
export interface FlatFolder {
  id: string;
  name: string;
  parentId: string | null;
  depth: number;
  /** Names from the top level down to this folder. */
  path: string[];
  docCount: number;
  /** The caller's role on it (older servers: none sent, read as owner of a personal folder). */
  role: FolderRole;
  /** The shared folder (workspace) it belongs to; null for personal folders. */
  workspaceId: string | null;
}

export function flattenFolders(tree: FolderNode[], depth = 0, parent: string[] = []): FlatFolder[] {
  return tree.flatMap((f) => {
    const path = [...parent, f.name];
    return [
      {
        id: f.id,
        name: f.name,
        parentId: f.parentId,
        depth,
        path,
        docCount: f.docCount,
        role: folderRole(f),
        workspaceId: f.workspaceId ?? null,
      },
      ...flattenFolders(f.children, depth + 1, path),
    ];
  });
}

// ── Shared folders (workspaces): who may do what ──

const rank = (r: DocRole | null | undefined) => (r ? DOC_ROLE_RANK[r] : 0);
/** `role` is at least `min`. */
export const atLeast = (role: DocRole | null | undefined, min: DocRole) => rank(role) >= DOC_ROLE_RANK[min];

/** The caller's role on a folder of their tree (older servers send none: personal, i.e. owner). */
export function folderRole(f: Pick<FolderNode, "role">): FolderRole {
  return f.role ?? "owner";
}

/** The folder belongs to a shared folder (workspace): its contents are common to every member. */
export function inWorkspace(f: Pick<FolderNode, "workspaceId"> | null | undefined): boolean {
  return !!f?.workspaceId;
}

/** What the caller may do with a folder of their tree (`parent`: its parent there, if any). */
export interface FolderCaps {
  /** See the people (members); everyone with a role. */
  share: boolean;
  /** Add people, links (owners). */
  manage: boolean;
  rename: boolean;
  /** Move within its workspace (or anywhere, for a personal folder or an owner). */
  move: boolean;
  /** Move out of its workspace, to the top level, personal folders or another workspace (owners; for
   * a subfolder, owners of the workspace root). */
  moveOut: boolean;
  delete: boolean;
  /** Create subfolders and upload into it. */
  contribute: boolean;
}

/**
 * `parent`: the folder's parent in the tree; `root`: its workspace root in the tree (absent when the
 * caller only reaches a part of the workspace, which rules out moving a subfolder out of it).
 */
export function folderCaps(
  f: FolderNode,
  parent: FolderNode | null,
  root: FolderNode | null = null,
): FolderCaps {
  const role = folderRole(f);
  const owner = role === "owner";
  if (!inWorkspace(f))
    return {
      share: true,
      manage: owner,
      rename: owner,
      move: owner,
      moveOut: owner,
      delete: owner,
      contribute: owner,
    };
  const isRoot = f.workspaceId === f.id;
  const organiser =
    !isRoot && !!parent && parent.workspaceId === f.workspaceId && atLeast(folderRole(parent), "editor");
  return {
    share: true,
    manage: owner,
    rename: owner || organiser,
    move: organiser || owner,
    // A subfolder leaves the workspace only with its root's owners: owning just a part of it (the
    // subfolder or its parent) is not enough.
    moveOut: owner && (isRoot || (!!root && root.id === f.workspaceId && folderRole(root) === "owner")),
    delete: owner,
    contribute: atLeast(role, "editor"),
  };
}

/** `folderCaps` with the folder's parent and workspace root looked up in the caller's tree. */
export function treeFolderCaps(tree: FolderNode[], f: FolderNode): FolderCaps {
  return folderCaps(
    f,
    f.parentId ? findFolder(tree, f.parentId) : null,
    f.workspaceId ? findFolder(tree, f.workspaceId) : null,
  );
}

/** The folder is shared or has shared folders below it (members, invites or links stored there). */
export function carriesSharing(folder: FolderNode): boolean {
  const walk = (f: FolderNode): boolean => !!f.shared || !!f.workspaceId || f.children.some(walk);
  return walk(folder);
}

/** Where a folder may be moved, given the caller's roles: targets inside the same workspace need
 * the editor role there; anything else (top level, personal folders, other workspaces) needs the
 * owner role on the folder. Bringing a shared folder (or one with shared folders below it) into
 * another workspace hands out roles there: that needs the owner role on the target. Never into itself
 * or its subfolders. */
export function folderMoveTargets(
  tree: FolderNode[],
  folder: FolderNode,
): { targets: FlatFolder[]; root: boolean } {
  const caps = treeFolderCaps(tree, folder);
  const sharing = carriesSharing(folder);
  const targets = moveTargets(tree, folder.id).filter((t) => {
    const same = !!folder.workspaceId && t.workspaceId === folder.workspaceId;
    const joining = !!t.workspaceId && !same;
    const allowedThere = t.workspaceId
      ? joining && sharing
        ? t.role === "owner"
        : atLeast(t.role, "editor")
      : t.role === "owner";
    if (!allowedThere) return false;
    return same && folder.workspaceId !== folder.id ? caps.move : caps.moveOut;
  });
  return { targets, root: caps.moveOut };
}

/** Folders a logged-in upload can go into: personal ones, and shared ones with the editor role. */
export function uploadTargets(folders: FlatFolder[]): FlatFolder[] {
  return folders.filter((f) => (f.workspaceId ? atLeast(f.role, "editor") : f.role === "owner"));
}

/** The workspace folder a doc row is shown in (null: a personal filing or none). */
export function shownIn(doc: Pick<DocListItem, "folderId">, tree: FolderNode[]): FolderNode | null {
  if (!doc.folderId) return null;
  const f = findFolder(tree, doc.folderId);
  return f && inWorkspace(f) ? f : null;
}

/** What the caller may do with a doc row (`tree`: the caller's folders). */
export interface DocCaps {
  /** The workspace folder the row is shown in, if any. */
  from: FolderNode | null;
  /** Move it (within the workspace for editors; anywhere for owners of `from` / personal filings). */
  move: boolean;
  /** Move out of `from`'s workspace / remove it from `from` (owners of `from`). */
  moveOut: boolean;
  /** The caller's own role (independent of folders): leaving gives it up. */
  leave: boolean;
}

export function docCaps(doc: DocListItem, tree: FolderNode[]): DocCaps {
  const from = doc.list === "mine" ? shownIn(doc, tree) : null;
  if (doc.unavailable)
    return { from, move: false, moveOut: !!from && folderRole(from) === "owner", leave: false };
  if (!from) return { from, move: true, moveOut: true, leave: !!doc.role };
  const role = folderRole(from);
  return {
    from,
    move: atLeast(role, "editor"),
    moveOut: role === "owner" && hasOwnAccess(doc),
    leave: !!doc.role,
  };
}

/** The caller can open the doc without folders (a grant, the link, a pin of a link doc). */
export function hasOwnAccess(doc: Pick<DocListItem, "role" | "linkMode" | "locked">): boolean {
  return !!doc.role || (doc.linkMode === "link" && !doc.locked);
}

/** Where a doc row may be moved (see `docCaps`); `root`: the top level of My docs is allowed. */
export function docMoveTargets(
  doc: DocListItem,
  tree: FolderNode[],
): { targets: FlatFolder[]; root: boolean } {
  const caps = docCaps(doc, tree);
  const all = flattenFolders(tree);
  if (!caps.from) {
    // A personal filing: any personal folder; a workspace folder with the editor role (own access needed).
    const own = hasOwnAccess(doc);
    return {
      targets: all.filter((t) => (t.workspaceId ? own && atLeast(t.role, "editor") : true)),
      root: true,
    };
  }
  const ws = caps.from.workspaceId;
  return {
    targets: all.filter((t) => {
      if (t.id === caps.from!.id) return true; // shown as current
      if (t.workspaceId === ws) return caps.move && atLeast(t.role, "editor");
      if (!caps.moveOut) return false;
      return t.workspaceId ? atLeast(t.role, "editor") : true;
    }),
    root: caps.moveOut,
  };
}

export function findFolder(tree: FolderNode[], id: string): FolderNode | null {
  for (const f of tree) {
    if (f.id === id) return f;
    const hit = findFolder(f.children, id);
    if (hit) return hit;
  }
  return null;
}

/** The folders from the top level down to `id` (inclusive); empty for the top level or an unknown id. */
export function folderTrail(tree: FolderNode[], id: string | null): FolderNode[] {
  if (!id) return [];
  for (const f of tree) {
    if (f.id === id) return [f];
    const rest = folderTrail(f.children, id);
    if (rest.length) return [f, ...rest];
  }
  return [];
}

/** Where folder `id` may be moved: every folder except itself and its descendants. */
export function moveTargets(tree: FolderNode[], id: string): FlatFolder[] {
  const self = findFolder(tree, id);
  const excluded = new Set(self ? flattenFolders([self]).map((f) => f.id) : [id]);
  return flattenFolders(tree).filter((f) => !excluded.has(f.id));
}

/** Total docs in a folder and all its subfolders. */
export function totalDocs(f: FolderNode): number {
  return f.docCount + f.children.reduce((n, c) => n + totalDocs(c), 0);
}

const ACTIVITY_VERB: Record<DocActivity["kind"], string> = {
  created: "created it",
  version: "published a new version",
  comment: "commented",
  reply: "replied",
  resolve: "resolved a thread",
  reopen: "reopened a thread",
};
const ACTIVITY_NOUN: Record<DocActivity["kind"], string> = {
  created: "Created",
  version: "New version",
  comment: "New comment",
  reply: "New reply",
  resolve: "Thread resolved",
  reopen: "Thread reopened",
};

/**
 * "Ana commented 2 h ago", "You replied just now" (the actor is `selfName`), or "New version 3 days
 * ago" when the actor is unknown.
 */
export function activityLabel(activity: DocActivity, now = Date.now(), selfName?: string | null): string {
  const when = relativeTime(activity.at, now);
  if (!activity.by) return `${ACTIVITY_NOUN[activity.kind]} ${when}`;
  const who = selfName && activity.by === selfName ? "You" : activity.by;
  return `${who} ${ACTIVITY_VERB[activity.kind]} ${when}`;
}

/**
 * The caller's role on a list row, in words. A `token` grant has the edit token's rights; no grant
 * (opened through the link) means viewer rights.
 */
export function listRoleLabel(role: MemberRole | null, owned: boolean): string {
  switch (role) {
    case "owner":
      return "Owner";
    case "editor":
      return "Editor";
    case "viewer":
      return "Viewer";
    case "token":
      return owned ? "Editor (edit link)" : "Owner (edit link)";
    default:
      return "Viewer";
  }
}

/**
 * The PATCH that files a list row into `folderId` (null = top level of My docs). Filing a Recent doc
 * into a folder pins it on the server, but `folderId: null` alone does not, so a Recent doc moved to
 * the top level is pinned explicitly.
 */
export function moveDocPatch(
  doc: Pick<DocListItem, "list">,
  folderId: string | null,
  fromFolderId?: string | null,
): DocListPatch {
  if (doc.list === "recent" && folderId === null) return { folderId: null, pinned: true };
  return fromFolderId && fromFolderId !== folderId ? { folderId, fromFolderId } : { folderId };
}

/** The role a row shows: the effective one (own rights and shared folders), with where it comes from. */
export function rowRole(doc: Pick<DocListItem, "role" | "owners" | "effectiveRole">): {
  label: string;
  viaFolder: boolean;
} {
  const own = listRoleLabel(doc.role, doc.owners.length > 0);
  const eff = doc.effectiveRole;
  if (!eff) return { label: own, viaFolder: false };
  const ownRank =
    doc.role === "token"
      ? DOC_ROLE_RANK[doc.owners.length > 0 ? "editor" : "owner"]
      : rank(doc.role ?? "viewer");
  if (DOC_ROLE_RANK[eff] > ownRank)
    return { label: eff === "owner" ? "Owner" : eff === "editor" ? "Editor" : "Viewer", viaFolder: true };
  return { label: own, viaFolder: false };
}

/** A row's title: a locked row (password changed since the caller opened it) has none of its own. */
export function docRowTitle(doc: Pick<DocListItem, "title" | "locked" | "unavailable">): string {
  if (doc.unavailable) return "Unavailable document";
  if (doc.locked) return "Password-protected document";
  return doc.title || "Untitled";
}

/** Removing a row with a membership means leaving the doc; otherwise it only drops it from the list. */
export function removeAction(
  doc: Pick<DocListItem, "role" | "list"> & Partial<Pick<DocListItem, "pinned">>,
): "leave" | "unpin" | "remove" | null {
  if (doc.role) return "leave";
  if (doc.list === "recent") return "remove";
  // In My docs only through a shared folder: nothing of the caller's own to remove.
  return doc.pinned === false ? null : "unpin";
}

/**
 * The caller may delete the doc: an owner, or a `token` grant on a doc without owner accounts (the
 * edit token then carries owner rights). A locked row lists no owners, but it never has a grant.
 */
export function canDeleteDoc(doc: Pick<DocListItem, "role" | "owners" | "locked">): boolean {
  if (doc.locked) return false;
  return doc.role === "owner" || (doc.role === "token" && doc.owners.length === 0);
}

/** Local docs (edit tokens in this browser) not yet offered for import to this account. */
export function importCandidates<T extends { id: string; editToken: string }>(
  local: T[],
  known: Set<string>,
): T[] {
  return local.filter((d) => !known.has(d.id));
}

export type ImportCounts = Record<ImportDocsResponse["results"][number]["status"], number>;

/** Adds up the per-doc outcomes of one or more import calls. */
export function countImports(results: ImportDocsResponse["results"]): ImportCounts {
  const counts: ImportCounts = { imported: 0, already: 0, "invalid-token": 0, "not-found": 0 };
  for (const r of results) counts[r.status]++;
  return counts;
}

const docs = (n: number) => `${n} document${n === 1 ? "" : "s"}`;

/**
 * The toast after importing local docs: what was added, what was already there, and what could not
 * be added (deleted or expired docs, edit tokens that no longer match). `ok` is false when nothing
 * could be added or found in the account.
 */
export function importSummary(c: ImportCounts): { ok: boolean; title: string; description?: string } {
  const failed = c["not-found"] + c["invalid-token"];
  const problems = [
    c["not-found"] && `${docs(c["not-found"])} no longer exist${c["not-found"] === 1 ? "s" : ""}`,
    c["invalid-token"] && `${docs(c["invalid-token"])} had an edit link that is no longer valid`,
  ].filter(Boolean);
  const parts = [
    c.already > 0 && c.imported > 0 && `${docs(c.already)} already in your account.`,
    problems.length > 0 && `Not added: ${problems.join(", ")}.`,
  ].filter(Boolean);
  const description = parts.length ? parts.join(" ") : undefined;
  if (c.imported > 0) return { ok: true, title: `Added ${docs(c.imported)} to your account`, description };
  if (c.already > 0)
    return {
      ok: true,
      title:
        failed > 0
          ? `${docs(c.already)} already in your account`
          : c.already === 1
            ? "This document was already in your account"
            : "These documents were already in your account",
      description,
    };
  return { ok: false, title: "No documents could be added", description };
}

/**
 * Docs of the caller's lists (My docs and Recent) that can be filed in a shared folder from its page:
 * with access of their own (filing passes it on; access only through folders cannot be filed) and not
 * filed in that folder already. Each doc once, newest activity first.
 */
export function fileCandidates(lists: DocListItem[][], inFolder: ReadonlySet<string>): DocListItem[] {
  const byId = new Map<string, DocListItem>();
  for (const list of lists)
    for (const d of list)
      if (!byId.has(d.id) && !inFolder.has(d.id) && !d.unavailable && !d.locked && hasOwnAccess(d))
        byId.set(d.id, d);
  return [...byId.values()].sort((a, b) => b.lastActivity.at.localeCompare(a.lastActivity.at));
}

/** What the caller may do on a folder page, `/f/:id` (see "Folder workspaces" in the shared contract). */
export function folderPageCaps(data: { role: FolderRole; via: "member" | "link" }, loggedIn: boolean) {
  const editor = atLeast(data.role, "editor");
  const owner = data.role === "owner";
  // Organising needs a login (a logged-in caller's editor link counts like a grant); links are never owner.
  const organise = loggedIn && editor;
  return {
    /** Upload, create subfolders, file own docs, rename and move docs and subfolders within the workspace. */
    organise,
    /** Members, links, invites. */
    share: owner && data.via === "member",
    /** Remove docs from this folder. */
    unfile: loggedIn && owner,
    /** Delete a subfolder (owner of it; its contents move here, which needs editor here). */
    deleteFolder: (f: Pick<FolderNode, "role">) => organise && f.role === "owner",
  };
}
