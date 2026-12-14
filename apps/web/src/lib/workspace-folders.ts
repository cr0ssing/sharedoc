/**
 * The folders of a workspace that the caller can reach, as seen from a folder page (`/f/:id`). Members
 * and folder link holders alike: GET /api/folders/:id/contents lists one level, so the tree is walked
 * from the topmost folder of the breadcrumbs that belongs to the same workspace. Used for "Move to…"
 * within the workspace (editors organise there; moving out of it is an owner right, in My docs).
 */
import type { FolderContentsResponse, FolderNode } from "@sharedoc/shared";
import { atLeast, type FlatFolder } from "./doc-list";

/** Upper bound of folders walked (contents requests) for one dialog. */
export const MAX_WALKED_FOLDERS = 200;

type Contents = Pick<FolderContentsResponse, "folder" | "role" | "folders">;

/**
 * Every folder of `here`'s workspace reachable from the topmost breadcrumb in it, top down (parents
 * before children, siblings by name), with the caller's role on each. `load` fetches a folder's
 * contents (null when it cannot be opened).
 */
export async function workspaceFolders(
  here: Pick<FolderContentsResponse, "folder" | "role" | "path" | "folders">,
  load: (id: string) => Promise<Contents | null>,
  max = MAX_WALKED_FOLDERS,
): Promise<FlatFolder[]> {
  const ws = here.folder.workspaceId;
  if (!ws) return [];
  // The topmost breadcrumb in the same workspace (the caller may also reach personal folders above it).
  let top: Contents = here;
  for (const crumb of here.path) {
    const c = await load(crumb.id);
    if (c && c.folder.workspaceId === ws) {
      top = c;
      break;
    }
  }
  const out: FlatFolder[] = [];
  const seen = new Set<string>();
  const visit = (
    f: Pick<Contents["folder"], "id" | "name" | "parentId">,
    role: FlatFolder["role"],
    depth: number,
    path: string[],
  ) => {
    seen.add(f.id);
    out.push({
      id: f.id,
      name: f.name,
      parentId: f.parentId,
      depth,
      path,
      docCount: 0,
      role,
      workspaceId: ws,
    });
  };
  visit(top.folder, top.role, 0, [top.folder.name]);
  let level: { node: Contents; depth: number; path: string[] }[] = [
    { node: top, depth: 0, path: [top.folder.name] },
  ];
  while (level.length > 0 && out.length < max) {
    const next: typeof level = [];
    const children: { child: FolderNode; depth: number; path: string[] }[] = [];
    for (const { node, depth, path } of level)
      for (const child of [...node.folders].sort((a, b) => a.name.localeCompare(b.name)))
        if (!seen.has(child.id) && (child.workspaceId ?? ws) === ws)
          children.push({ child, depth: depth + 1, path: [...path, child.name] });
    const loaded = await Promise.all(
      children.slice(0, Math.max(0, max - out.length)).map(async (c) => ({
        ...c,
        contents: c.child.id === here.folder.id ? here : await load(c.child.id),
      })),
    );
    for (const { child, depth, path, contents } of loaded) {
      visit(child, contents?.role ?? child.role ?? "viewer", depth, path);
      if (contents) next.push({ node: contents, depth, path });
    }
    level = next;
  }
  // Keep the tree order: each folder right after its parent.
  return treeOrder(out);
}

function treeOrder(list: FlatFolder[]): FlatFolder[] {
  const byParent = new Map<string | null, FlatFolder[]>();
  for (const f of list) {
    const k = list.some((p) => p.id === f.parentId) ? f.parentId : null;
    byParent.set(k, [...(byParent.get(k) ?? []), f]);
  }
  const out: FlatFolder[] = [];
  const walk = (k: string | null) => {
    for (const f of (byParent.get(k) ?? []).sort((a, b) => a.name.localeCompare(b.name))) {
      out.push(f);
      walk(f.id);
    }
  };
  walk(null);
  return out;
}

/**
 * Where a doc filed in `from` may be moved within the workspace: folders with the editor role there
 * (`from` itself stays in the list, as the current place).
 */
export function docTargetsInWorkspace(folders: FlatFolder[], from: string): FlatFolder[] {
  return folders.filter((f) => f.id === from || atLeast(f.role, "editor"));
}

/**
 * Where subfolder `id` (now in `parent`) may be moved within the workspace: folders with the editor
 * role, never itself or one of its subfolders (`parent` stays in the list, as the current place).
 */
export function folderTargetsInWorkspace(folders: FlatFolder[], id: string, parent: string): FlatFolder[] {
  const excluded = new Set([id]);
  for (const f of folders) if (f.parentId && excluded.has(f.parentId)) excluded.add(f.id);
  return folders.filter((f) => !excluded.has(f.id) && (f.id === parent || atLeast(f.role, "editor")));
}
