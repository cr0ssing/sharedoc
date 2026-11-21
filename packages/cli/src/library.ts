/** The account doc list (`list` when logged in), `folders …` and `move`. */
import {
  findFolderByPath,
  folderNameSchema,
  splitFolderPath,
  type DocListItem,
  type DocListResponse,
  type FolderNode,
  type FolderTreeResponse,
  type MemberRole,
} from "@sharedoc/shared";
import { CliError, resolveApiUrl, resolveDoc, type GlobalOptions } from "./api.ts";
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

/** Resolves a folder path of the caller's tree; `/` (or empty) is the top level → null. */
export function findFolder(tree: FolderNode[], path: string): FolderNode | null {
  if (!splitFolderPath(path).length) return null;
  const folder = findFolderByPath(tree, path);
  if (!folder) {
    throw new CliError(
      `no folder ${cleanFolderPath(path)} in your doc list`,
      "not-found",
      "see your folders with `sharedoc folders list`; create one with `sharedoc folders create <path>`",
    );
  }
  return folder;
}

/** Same as `findFolder`, but fetches the tree first. */
export async function resolveFolder(apiUrl: string, path: string): Promise<FolderNode | null> {
  if (!splitFolderPath(path).length) return null;
  return findFolder(await folderTree(apiUrl), path);
}

// ─── list ───

function roleLabel(role: MemberRole | null, owned: boolean): string {
  if (role === "token") return owned ? "editor (edit token)" : "owner (edit token)";
  return role ?? "viewer (link)";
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
      roleLabel(d.role, owned),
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
    if (d.pinned) more.push("pinned");
    out(`  ${more.filter(Boolean).join(" · ")}`);
  }
  return 0;
}

// ─── folders ───

function printTree(nodes: FolderNode[], depth = 0): void {
  for (const f of nodes) {
    out(`${"  ".repeat(depth)}${f.name}/  (${f.docCount} doc${f.docCount === 1 ? "" : "s"})`);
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
  let level = await folderTree(apiUrl);
  let parent: FolderNode | null = null;
  const created: string[] = [];
  for (const [i, name] of names.entries()) {
    const existing = level.find((f) => f.name === name);
    const last = i === names.length - 1;
    if (existing && !last) {
      parent = existing;
      level = existing.children ?? [];
      continue;
    }
    if (existing) {
      throw new CliError(`folder ${names.join("/")} already exists`, "folder-exists");
    }
    const node: FolderNode = await accountRequest<FolderNode>(apiUrl, "POST", "/api/me/folders", {
      body: { name, parentId: parent?.id ?? null },
    });
    created.push(names.slice(0, i + 1).join("/"));
    parent = node;
    level = [];
  }
  const full = names.join("/");
  if (opts.json) printJson({ ok: true, path: full, folder: parent, created });
  else out(`Created folder ${full}.`);
  return 0;
}

export async function foldersRenameCommand(path: string, name: string, opts: GlobalOptions): Promise<number> {
  const newName = parseFolderName(name);
  const { apiUrl } = resolveApiUrl(opts);
  await requireLogin(apiUrl);
  const folder = await resolveFolder(apiUrl, path);
  if (!folder) throw new CliError("the top level cannot be renamed", "invalid-request");
  const node = await accountRequest<FolderNode>(
    apiUrl,
    "PATCH",
    `/api/me/folders/${encodeURIComponent(folder.id)}`,
    {
      body: { name: newName },
    },
  );
  const parentPath = splitFolderPath(path).slice(0, -1);
  const full = [...parentPath, newName].join("/");
  if (opts.json) printJson({ ok: true, from: cleanFolderPath(path), path: full, folder: node });
  else out(`Renamed ${cleanFolderPath(path)} to ${full}.`);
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
  const folder = findFolder(tree, path);
  if (!folder) throw new CliError("the top level cannot be moved", "invalid-request");
  const parent = findFolder(tree, parentPath);
  const node = await accountRequest<FolderNode>(
    apiUrl,
    "PATCH",
    `/api/me/folders/${encodeURIComponent(folder.id)}`,
    {
      body: { parentId: parent?.id ?? null },
    },
  );
  const target = cleanFolderPath(parentPath);
  const full = target === "/" ? folder.name : `${target}/${folder.name}`;
  if (opts.json) printJson({ ok: true, from: cleanFolderPath(path), path: full, folder: node });
  else out(`Moved ${cleanFolderPath(path)} to ${target === "/" ? "the top level" : target} (now ${full}).`);
  return 0;
}

export async function foldersDeleteCommand(path: string, opts: GlobalOptions): Promise<number> {
  const { apiUrl } = resolveApiUrl(opts);
  await requireLogin(apiUrl);
  const folder = await resolveFolder(apiUrl, path);
  if (!folder) throw new CliError("the top level cannot be deleted", "invalid-request");
  await accountRequest(apiUrl, "DELETE", `/api/me/folders/${encodeURIComponent(folder.id)}`);
  const parent = splitFolderPath(path).slice(0, -1).join("/");
  if (opts.json) printJson({ ok: true, path: cleanFolderPath(path), id: folder.id, deleted: true });
  else
    out(
      `Deleted folder ${cleanFolderPath(path)}; its docs and subfolders moved to ${parent || "the top level"}.`,
    );
  return 0;
}

// ─── move ───

export async function moveCommand(ref: string, folderPath: string, opts: GlobalOptions): Promise<number> {
  const t = resolveDoc(ref, opts);
  await requireLogin(t.apiUrl);
  const folder = await resolveFolder(t.apiUrl, folderPath);
  const path = `/api/me/docs/${encodeURIComponent(t.id)}`;
  let item = await accountRequest<DocListItem>(t.apiUrl, "PATCH", path, {
    body: { folderId: folder?.id ?? null },
  });
  // Filing pins a Recent doc only into a folder; the top level of My docs needs the pin itself.
  if (!folder && item?.list === "recent") {
    item = await accountRequest<DocListItem>(t.apiUrl, "PATCH", path, {
      body: { folderId: null, pinned: true },
    });
  }
  const shown = cleanFolderPath(folderPath);
  if (opts.json) {
    printJson({ ok: true, id: t.id, folder: shown, folderId: folder?.id ?? null, doc: item });
    return 0;
  }
  out(
    `Moved ${item?.title ? `"${item.title}" (${t.id})` : t.id} to ${shown === "/" ? "the top level" : shown}.`,
  );
  return 0;
}
