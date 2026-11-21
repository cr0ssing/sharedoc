import type { DocActivity, DocListItem, FolderNode, MemberRole } from "@sharedoc/shared";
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
}

export function flattenFolders(tree: FolderNode[], depth = 0, parent: string[] = []): FlatFolder[] {
  return tree.flatMap((f) => {
    const path = [...parent, f.name];
    return [
      { id: f.id, name: f.name, parentId: f.parentId, depth, path, docCount: f.docCount },
      ...flattenFolders(f.children, depth + 1, path),
    ];
  });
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

/** Removing a row with a membership means leaving the doc; otherwise it only drops it from the list. */
export function removeAction(doc: Pick<DocListItem, "role" | "list">): "leave" | "unpin" | "remove" {
  if (doc.role) return "leave";
  return doc.list === "mine" ? "unpin" : "remove";
}

/** Local docs (edit tokens in this browser) not yet offered for import to this account. */
export function importCandidates<T extends { id: string; editToken: string }>(
  local: T[],
  known: Set<string>,
): T[] {
  return local.filter((d) => !known.has(d.id));
}
