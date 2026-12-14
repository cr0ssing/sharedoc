/** The account doc list (`list` when logged in), `folders …` and `move`. */
import {
  DOC_ROLE_RANK,
  folderNameSchema,
  resolveFolderRef,
  splitFolderPath,
  type DocListItem,
  type DocListResponse,
  type FolderContentsResponse,
  type FolderNode,
  type FolderTreeResponse,
  type MemberRole,
} from "@sharedoc/shared";
import {
  adoptFolderLink,
  ApiFailure,
  bearerFor,
  CliError,
  folderAccessFor,
  parseFolderLink,
  redactFolderLink,
  request,
  resolveApiUrl,
  resolveDoc,
  type GlobalOptions,
} from "./api.ts";
import { accountRequest, requireLogin } from "./account.ts";
import { formatExpiry, out, printJson, relativeTime } from "./output.ts";

// ─── folders: lookup ───

export async function folderTree(apiUrl: string): Promise<FolderNode[]> {
  const res = await accountRequest<FolderTreeResponse>(apiUrl, "GET", "/api/me/folders");
  return Array.isArray(res?.folders) ? res.folders : [];
}

/** id → `a/b/c` for every folder of the tree. */
export function folderPaths(
  tree: FolderNode[],
  prefix = "",
  map = new Map<string, string>(),
): Map<string, string> {
  for (const f of tree) {
    const path = prefix ? `${prefix}/${f.name}` : f.name;
    map.set(f.id, path);
    folderPaths(f.children ?? [], path, map);
  }
  return map;
}

/** Canonical display form of a folder path (`/` for the top level). */
export function cleanFolderPath(path: string): string {
  return splitFolderPath(path).join("/") || "/";
}

function ambiguousFolders(path: string, hits: FolderNode[], paths: Map<string, string>): CliError {
  return new CliError(
    `${cleanFolderPath(path)} names several folders: ${hits
      .map(
        (f) =>
          `${paths.get(f.id) ?? f.name} [${f.id}]${f.role && f.role !== "owner" ? ` (shared, ${f.role})` : f.shared ? " (shared)" : ""}`,
      )
      .join(", ")}`,
    "ambiguous",
    "name the folder by its id instead (shown in brackets, and by `sharedoc folders list`)",
  );
}

/**
 * A folder of the caller's tree by path or id, or null when there is none; a path naming several
 * folders (e.g. a folder shared with you next to one of yours) fails as ambiguous, never picks one.
 */
export function lookupFolder(tree: FolderNode[], path: string): FolderNode | null {
  const r = resolveFolderRef(tree, path);
  if (r && "ambiguous" in r) throw ambiguousFolders(path, r.ambiguous, folderPaths(tree));
  return r?.folder ?? null;
}

/**
 * Resolves a folder of the caller's tree by path or id (folders shared with you are at the top level
 * of the tree); `/` (or empty) is the top level → null.
 */
export function findFolder(tree: FolderNode[], path: string): FolderNode | null {
  if (!splitFolderPath(path).length) return null;
  const r = lookupFolder(tree, path);
  if (!r) {
    throw new CliError(
      `no folder ${cleanFolderPath(path)} in your doc list`,
      "not-found",
      "see your folders with `sharedoc folders list` (paths or ids); create one with `sharedoc folders create <path>`",
    );
  }
  return r;
}

// ─── folders: beyond the tree (folder links, folders shared by id) ───

const FOLDER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** A folder's contents as this caller (login, folder link) sees them; null when it is out of reach. */
export async function folderContents(apiUrl: string, id: string): Promise<FolderContentsResponse | null> {
  if (!FOLDER_ID_RE.test(id)) return null;
  try {
    return await request<FolderContentsResponse>(
      apiUrl,
      "GET",
      `/api/folders/${encodeURIComponent(id)}/contents`,
    );
  } catch (err) {
    if (err instanceof ApiFailure && err.body.status === 404) return null;
    throw err;
  }
}

/** The folder of a contents response as a tree node (with role and workspace). */
export function contentsNode(c: FolderContentsResponse): FolderNode {
  return {
    id: c.folder.id,
    name: c.folder.name,
    parentId: c.folder.parentId,
    docCount: c.docs.length,
    shared: c.folder.shared,
    role: c.role,
    workspaceId: c.folder.workspaceId,
    children: c.folders,
  };
}

/** A located folder: the node, and how to name it in output (never a link token). */
export interface LocatedFolder {
  node: FolderNode;
  label: string;
}

interface Cursor {
  node: FolderNode;
  /** The node comes from the caller's tree (with all its children), else from a contents response. */
  fromTree: boolean;
  names: string[];
}

function treeById(list: FolderNode[], id: string): FolderNode | null {
  for (const f of list) {
    if (f.id === id) return f;
    const hit = treeById(f.children ?? [], id);
    if (hit) return hit;
  }
  return null;
}

/** The tree when logged in at `apiUrl`, else none (a folder link alone reaches its own folders). */
async function treeIfLoggedIn(apiUrl: string): Promise<FolderNode[]> {
  return bearerFor(apiUrl) ? folderTree(apiUrl) : [];
}

/** The first segment: a top-level folder of the tree, a folder id, or the linked folder (name or id). */
async function startAt(
  apiUrl: string,
  tree: FolderNode[],
  first: string,
  ref: string,
): Promise<Cursor | null> {
  const top = tree.filter((f) => f.name === first);
  if (top.length > 1) throw ambiguousFolders(ref, top, folderPaths(tree));
  if (top[0]) return { node: top[0], fromTree: true, names: [top[0].name] };
  const inTree = treeById(tree, first);
  if (inTree) return { node: inTree, fromTree: true, names: [inTree.name] };
  const link = folderAccessFor(apiUrl);
  if (link?.folderId) {
    const root = await folderContents(apiUrl, link.folderId);
    if (root && (first === root.folder.id || first === root.folder.name))
      return { node: contentsNode(root), fromTree: false, names: [root.folder.name] };
  }
  const c = await folderContents(apiUrl, first);
  return c ? { node: contentsNode(c), fromTree: false, names: [c.folder.name] } : null;
}

/** Follows the path's names as far as they exist (tree, else contents); ambiguous names fail. */
async function walkFolders(
  apiUrl: string,
  tree: FolderNode[],
  ref: string,
): Promise<{ at: Cursor | null; matched: number }> {
  const names = splitFolderPath(ref);
  let at = await startAt(apiUrl, tree, names[0]!, ref);
  if (!at) return { at: null, matched: 0 };
  let i = 1;
  for (; i < names.length; i++) {
    const kids: FolderNode[] = at.fromTree
      ? (at.node.children ?? [])
      : ((await folderContents(apiUrl, at.node.id))?.folders ?? []);
    const hits = kids.filter((f) => f.name === names[i]);
    if (hits.length > 1) throw ambiguousFolders(ref, hits, new Map());
    if (!hits[0]) break;
    at = { node: hits[0], fromTree: at.fromTree, names: [...at.names, hits[0].name] };
  }
  if (!at.fromTree) {
    // A subfolder listed by its parent's contents: its own contents give role, workspace and access.
    const own = await folderContents(apiUrl, at.node.id);
    if (!own) throw new CliError(`no access to folder ${at.names.join("/")}`, "not-found");
    at = { ...at, node: contentsNode(own) };
  }
  return { at, matched: i };
}

/**
 * The one folder resolver of commands that name a folder: a path or id of the caller's tree (logged
 * in), a folder link (…/f/<id>#sdf_…, used for this run, only on its server), or beyond the tree a
 * folder id the caller reaches (a folder shared with them, or through `--folder-link`) or a path
 * starting with the linked folder's name or id. Several matches fail as ambiguous. `/` → null.
 */
export async function locateFolder(
  apiUrl: string,
  ref: string,
  tree?: FolderNode[],
): Promise<LocatedFolder | null> {
  const link = parseFolderLink(ref);
  if (link) {
    if (!link.folderId)
      throw new CliError(
        "a bare folder link token does not say which folder: pass the whole link (…/f/<id>#sdf_…), or pass it with --folder-link and name the folder by id or path",
        "invalid-usage",
      );
    adoptFolderLink(link, apiUrl, ref);
    const c = await folderContents(apiUrl, link.folderId);
    if (!c)
      throw new CliError(
        `the folder link ${redactFolderLink(ref)} does not work (revoked, replaced or unknown)`,
        "not-found",
        "ask an owner of the folder for the current link",
      );
    return { node: contentsNode(c), label: c.folder.name };
  }
  if (/^https?:\/\//i.test(ref.trim()))
    throw new CliError(
      `not a folder path, id or folder link: ${redactFolderLink(ref)}`,
      "invalid-usage",
      "a folder link looks like https://…/f/<id>#sdf_… (quote it in the shell)",
    );
  if (!splitFolderPath(ref).length) return null;
  const t = tree ?? (await treeIfLoggedIn(apiUrl));
  const hit = lookupFolder(t, ref);
  if (hit) {
    const byId = splitFolderPath(ref).length === 1 && hit.id === ref.trim() && hit.name !== ref.trim();
    return { node: hit, label: byId ? (folderPaths(t).get(hit.id) ?? hit.name) : cleanFolderPath(ref) };
  }
  const { at, matched } = await walkFolders(apiUrl, t, ref);
  if (at && matched === splitFolderPath(ref).length) return { node: at.node, label: at.names.join("/") };
  const linked = !!folderAccessFor(apiUrl);
  throw new CliError(
    `no folder ${cleanFolderPath(ref)} in your doc list${linked ? " or the linked folder" : ""}`,
    "not-found",
    linked
      ? "a folder of the linked folder: its id, or a path starting with the linked folder's name (see `sharedoc folders open <link>`)"
      : "see your folders with `sharedoc folders list` (paths or ids); a folder reached through a folder link: pass --folder-link; create one with `sharedoc folders create <path>`",
  );
}

// ─── list ───

function roleLabel(role: MemberRole | null, owned: boolean): string {
  if (role === "token") return owned ? "editor (edit token)" : "owner (edit token)";
  return role ?? "viewer (link)";
}

/** The row's role, raised by shared folders it is filed in (`effectiveRole`). */
function effectiveLabel(d: DocListItem): string {
  const own = roleLabel(d.role, d.owners.length > 0);
  const eff = d.effectiveRole;
  if (!eff) return own;
  const ownRank =
    d.role === "token"
      ? DOC_ROLE_RANK[d.owners.length > 0 ? "editor" : "owner"]
      : d.role
        ? DOC_ROLE_RANK[d.role]
        : d.linkMode === "link"
          ? DOC_ROLE_RANK.viewer
          : 0;
  return DOC_ROLE_RANK[eff] > ownRank ? `${eff} (via shared folder)` : own;
}

const ACTIVITY_VERB: Record<string, string> = {
  created: "created",
  version: "uploaded a new version",
  comment: "commented",
  reply: "replied",
  resolve: "resolved a thread",
  reopen: "reopened a thread",
};

function activityLabel(d: DocListItem): string {
  const a = d.lastActivity;
  if (!a) return "";
  const verb = ACTIVITY_VERB[a.kind] ?? a.kind;
  return `${a.by ? `${a.by} ${verb}` : verb.charAt(0).toUpperCase() + verb.slice(1)} ${relativeTime(a.at)}`;
}

export async function accountListCommand(
  opts: GlobalOptions & { folder?: string; recent?: boolean },
): Promise<number> {
  const { apiUrl } = resolveApiUrl(opts);
  await requireLogin(apiUrl);
  if (opts.recent && opts.folder !== undefined)
    throw new CliError(
      "--recent and --folder cannot be combined (recent docs are not in folders)",
      "invalid-request",
    );
  const tree = opts.recent ? [] : await folderTree(apiUrl);
  const paths = folderPaths(tree);
  let folderQuery: string | undefined;
  if (opts.folder !== undefined) folderQuery = findFolder(tree, opts.folder)?.id ?? "root";
  const list = opts.recent ? "recent" : "mine";
  const res = await accountRequest<DocListResponse>(apiUrl, "GET", "/api/me/docs", {
    query: { list, folder: folderQuery },
  });
  const docs = (res.docs ?? []).map((d) => ({
    ...d,
    folderPath: d.folderId ? (paths.get(d.folderId) ?? null) : null,
  }));
  const folder = opts.folder !== undefined ? cleanFolderPath(opts.folder) : null;
  if (opts.json) {
    printJson({ ok: true, source: "account", apiUrl, list, folder, docs });
    return 0;
  }
  const heading = list === "recent" ? "Recent docs" : "My docs";
  const where = folder === null ? "" : folder === "/" ? " (top level)" : ` in ${folder}`;
  if (!docs.length) {
    out(`${heading}${where}: none.`);
    if (list === "mine" && folder === null)
      out("Upload while logged in, or add this machine's docs with: sharedoc import");
    return 0;
  }
  out(`${heading}${where} at ${apiUrl} (${docs.length})`);
  out("");
  for (const d of docs) {
    if (d.unavailable) {
      out(`${d.id}  (unavailable)`);
      out(
        "  filed in a shared folder by someone who no longer shares it; owners of the folder can remove it",
      );
      if (d.folderPath && folder === null) out(`  in ${d.folderPath}`);
      continue;
    }
    if (d.locked) {
      // Password changed since this account opened it: the server sends no title or activity.
      out(`${d.id}  (locked: password-protected)`);
      out(`  ${d.url}`);
      const more = ["open it with the password to see it again"];
      if (d.lastOpenedAt) more.push(`opened ${relativeTime(d.lastOpenedAt)}`);
      if (d.folderPath && folder === null) more.push(`in ${d.folderPath}`);
      if (d.pinned) more.push("pinned");
      out(`  ${more.join(" · ")}`);
      continue;
    }
    out(`${d.id}  ${d.title || "(untitled)"}${d.unread ? "  •unread" : ""}`);
    out(`  ${d.url}`);
    const owned = d.owners.length > 0;
    const facts = [
      effectiveLabel(d),
      owned ? `owners: ${d.owners.map((o) => o.name).join(", ")}` : "no owner",
      d.linkMode === "restricted" ? "restricted" : "anyone with the link",
      `v${d.version}`,
      `${d.openThreads} open thread${d.openThreads === 1 ? "" : "s"}`,
    ];
    if (d.protected) facts.push("password");
    if (d.pendingRequests)
      facts.push(`${d.pendingRequests} access request${d.pendingRequests === 1 ? "" : "s"}`);
    if (d.expiresAt) facts.push(`expires ${formatExpiry(d.expiresAt)}`);
    out(`  ${facts.join(" · ")}`);
    const more = [activityLabel(d)];
    if (list === "recent" && d.lastOpenedAt) more.push(`opened ${relativeTime(d.lastOpenedAt)}`);
    if (d.folderPath && folder === null) more.push(`in ${d.folderPath}`);
    const placed = d.placements?.find((p) => p.folderId === d.folderId) ?? d.placements?.[0];
    if (placed?.addedBy) more.push(`filed by ${placed.addedBy.name}`);
    if (d.pinned) more.push("pinned");
    out(`  ${more.filter(Boolean).join(" · ")}`);
  }
  return 0;
}

// ─── folders ───

function printTree(nodes: FolderNode[], depth = 0): void {
  for (const f of nodes) {
    const facts = [`${f.docCount} doc${f.docCount === 1 ? "" : "s"}`];
    // A shared folder: everyone with a role there sees the same docs; its id names it unambiguously.
    const sharedTop = f.workspaceId ? f.workspaceId === f.id || depth === 0 : !!f.shared;
    if (sharedTop) facts.push(f.role ? `shared, you: ${f.role}` : "shared");
    else if (f.workspaceId && f.role && f.role !== "owner") facts.push(f.role);
    out(`${"  ".repeat(depth)}${f.name}/  (${facts.join(", ")})${f.workspaceId ? `  [${f.id}]` : ""}`);
    printTree(f.children ?? [], depth + 1);
  }
}

function parseFolderName(name: string): string {
  const r = folderNameSchema.safeParse(name);
  if (!r.success)
    throw new CliError(`invalid folder name "${name}": ${r.error.issues[0]?.message}`, "invalid-request");
  return r.data;
}

export async function foldersListCommand(opts: GlobalOptions): Promise<number> {
  const { apiUrl } = resolveApiUrl(opts);
  await requireLogin(apiUrl);
  const tree = await folderTree(apiUrl);
  if (opts.json) {
    printJson({ ok: true, apiUrl, folders: tree });
    return 0;
  }
  if (!tree.length) {
    out("No folders yet. Create one with: sharedoc folders create <path>");
    return 0;
  }
  printTree(tree);
  return 0;
}

/** Creates the folder and any missing parents (like `mkdir -p`, but the last segment must be new). */
export async function foldersCreateCommand(path: string, opts: GlobalOptions): Promise<number> {
  const names = splitFolderPath(path).map(parseFolderName);
  if (!names.length) throw new CliError("give a folder path, e.g. clients/acme", "invalid-request");
  const { apiUrl } = resolveApiUrl(opts);
  await requireLogin(apiUrl);
  // The longest existing prefix (your tree, else the folder --folder-link opens), then the rest.
  const { at, matched } = await walkFolders(apiUrl, await folderTree(apiUrl), names.join("/"));
  if (at && matched === names.length)
    throw new CliError(`folder ${at.names.join("/")} already exists`, "folder-exists");
  let parent: FolderNode | null = at?.node ?? null;
  const shown = at ? [...at.names] : [];
  const created: string[] = [];
  for (const name of names.slice(matched)) {
    parent = await accountRequest<FolderNode>(apiUrl, "POST", "/api/me/folders", {
      body: { name, parentId: parent?.id ?? null },
    });
    shown.push(name);
    created.push(shown.join("/"));
  }
  const full = shown.join("/");
  if (opts.json) printJson({ ok: true, path: full, folder: parent, created });
  else out(`Created folder ${full}.`);
  return 0;
}

export async function foldersRenameCommand(path: string, name: string, opts: GlobalOptions): Promise<number> {
  const newName = parseFolderName(name);
  const { apiUrl } = resolveApiUrl(opts);
  await requireLogin(apiUrl);
  const located = await locateFolder(apiUrl, path);
  if (!located) throw new CliError("the top level cannot be renamed", "invalid-request");
  const node = await accountRequest<FolderNode>(
    apiUrl,
    "PATCH",
    `/api/me/folders/${encodeURIComponent(located.node.id)}`,
    {
      body: { name: newName },
    },
  );
  const parentPath = splitFolderPath(located.label).slice(0, -1);
  const full = [...parentPath, newName].join("/");
  if (opts.json) printJson({ ok: true, from: located.label, path: full, folder: node });
  else out(`Renamed ${located.label} to ${full}.`);
  return 0;
}

export async function foldersMoveCommand(
  path: string,
  parentPath: string,
  opts: GlobalOptions,
): Promise<number> {
  const { apiUrl } = resolveApiUrl(opts);
  await requireLogin(apiUrl);
  const tree = await folderTree(apiUrl);
  const located = await locateFolder(apiUrl, path, tree);
  if (!located) throw new CliError("the top level cannot be moved", "invalid-request");
  const folder = located.node;
  const parent = await locateFolder(apiUrl, parentPath, tree);
  const node = await accountRequest<FolderNode>(
    apiUrl,
    "PATCH",
    `/api/me/folders/${encodeURIComponent(folder.id)}`,
    {
      body: { parentId: parent?.node.id ?? null },
    },
  );
  const target = parent?.label ?? "/";
  const full = target === "/" ? folder.name : `${target}/${folder.name}`;
  if (opts.json) printJson({ ok: true, from: located.label, path: full, folder: node });
  else out(`Moved ${located.label} to ${target === "/" ? "the top level" : target} (now ${full}).`);
  return 0;
}

export async function foldersDeleteCommand(path: string, opts: GlobalOptions): Promise<number> {
  const { apiUrl } = resolveApiUrl(opts);
  await requireLogin(apiUrl);
  const located = await locateFolder(apiUrl, path);
  if (!located) throw new CliError("the top level cannot be deleted", "invalid-request");
  const folder = located.node;
  await accountRequest(apiUrl, "DELETE", `/api/me/folders/${encodeURIComponent(folder.id)}`);
  const parent = splitFolderPath(located.label).slice(0, -1).join("/");
  if (opts.json) printJson({ ok: true, path: located.label, id: folder.id, deleted: true });
  else out(`Deleted folder ${located.label}; its docs and subfolders moved to ${parent || "the top level"}.`);
  return 0;
}

// ─── move ───

/**
 * Files a doc in a folder. Into a shared folder: within it with the editor role (a logged-in editor
 * folder link counts), from another one only as an owner of the folder it leaves. Into a personal place
 * (a personal folder, the top level): an owner of the one shared folder it is filed in moves it out of
 * there; anyone else only files it in their own doc list and it stays in the shared folder. `--from`
 * names the shared folder it moves out of, and always means moving out (owners).
 */
export async function moveCommand(
  ref: string,
  folderPath: string,
  opts: GlobalOptions & { from?: string },
): Promise<number> {
  const t = resolveDoc(ref, opts);
  await requireLogin(t.apiUrl);
  const tree = await folderTree(t.apiUrl);
  const located = await locateFolder(t.apiUrl, folderPath, tree);
  const folder = located?.node ?? null;
  const path = `/api/me/docs/${encodeURIComponent(t.id)}`;
  let fromFolderId: string | undefined;
  if (opts.from !== undefined) {
    const from = await locateFolder(t.apiUrl, opts.from, tree);
    if (!from) throw new CliError("--from must name a shared folder, not the top level", "invalid-usage");
    fromFolderId = from.node.id;
  } else if (!folder?.workspaceId) {
    const [current] = await accountRequest<DocListResponse>(t.apiUrl, "GET", "/api/me/docs", {
      query: { list: "mine" },
    }).then((r) => (r.docs ?? []).filter((d) => d.id === t.id));
    const placements = current?.placements ?? [];
    const owned: string[] = [];
    for (const p of placements) {
      const role =
        treeById(tree, p.folderId)?.role ?? (await folderContents(t.apiUrl, p.folderId))?.role ?? null;
      if (role === "owner") owned.push(p.folderId);
    }
    if (owned.length && placements.length > 1)
      throw new CliError(
        `doc ${t.id} is filed in ${placements.length} shared folders`,
        "ambiguous",
        "name the one it leaves with --from <folder> (owners of that folder)",
      );
    if (owned.length === 1) fromFolderId = owned[0];
  }
  let item = await accountRequest<DocListItem>(t.apiUrl, "PATCH", path, {
    body: { folderId: folder?.id ?? null, ...(fromFolderId ? { fromFolderId } : {}) },
  });
  // Filing pins a Recent doc only into a folder; the top level of My docs needs the pin itself.
  if (!folder && item?.list === "recent") {
    item = await accountRequest<DocListItem>(t.apiUrl, "PATCH", path, {
      body: { folderId: null, pinned: true },
    });
  }
  // Shared folders it stays filed in (a personal filing by a non-owner of the folder).
  const stays = folder?.workspaceId || fromFolderId ? [] : (item?.placements ?? []).map((p) => p.folderId);
  const shown = located?.label ?? "/";
  if (opts.json) {
    printJson({
      ok: true,
      id: t.id,
      folder: shown,
      folderId: folder?.id ?? null,
      ...(fromFolderId
        ? { movedOut: true, fromFolderId }
        : stays.length
          ? { movedOut: false, stillIn: stays }
          : {}),
      doc: item,
    });
    return 0;
  }
  out(
    `Moved ${item?.title ? `"${item.title}" (${t.id})` : t.id} to ${shown === "/" ? "the top level" : shown}${stays.length ? " of your doc list" : ""}.`,
  );
  if (stays.length) {
    const paths = folderPaths(tree);
    out(
      `It stays in the shared folder${stays.length === 1 ? "" : "s"} ${stays.map((id) => paths.get(id) ?? id).join(", ")}: only an owner of a shared folder can take a doc out of it.`,
    );
  }
  return 0;
}
