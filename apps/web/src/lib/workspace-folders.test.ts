import type { FolderContentsResponse, FolderNode, FolderRole } from "@sharedoc/shared";
import { describe, expect, it } from "vitest";
import { docTargetsInWorkspace, folderTargetsInWorkspace, workspaceFolders } from "./workspace-folders";

type Spec = { name: string; parent: string | null; role: FolderRole | null; ws: string | null };
/** A tiny server: folders by id; `role: null` = the caller cannot open it. */
function server(spec: Record<string, Spec>) {
  const calls: string[] = [];
  const node = (id: string): FolderNode => ({
    id,
    name: spec[id]!.name,
    parentId: spec[id]!.parent,
    docCount: 0,
    role: spec[id]!.role ?? undefined,
    workspaceId: spec[id]!.ws,
    children: [],
  });
  const contents = (id: string): FolderContentsResponse | null => {
    const f = spec[id];
    if (!f?.role) return null;
    const path: { id: string; name: string }[] = [];
    for (let p = f.parent; p; p = spec[p]!.parent)
      if (spec[p]!.role) path.unshift({ id: p, name: spec[p]!.name });
    return {
      folder: { id, name: f.name, parentId: f.parent, workspaceId: f.ws, shared: !!f.ws },
      role: f.role,
      via: "link",
      path,
      folders: Object.keys(spec)
        .filter((k) => spec[k]!.parent === id && spec[k]!.role)
        .map(node),
      docs: [],
    };
  };
  return {
    calls,
    contents,
    load: async (id: string) => {
      calls.push(id);
      return contents(id);
    },
  };
}

const tree: Record<string, Spec> = {
  mine: { name: "Mine", parent: null, role: "owner", ws: null },
  root: { name: "Clients", parent: "mine", role: "editor", ws: "root" },
  acme: { name: "Acme", parent: "root", role: "editor", ws: "root" },
  beta: { name: "Beta", parent: "root", role: "viewer", ws: "root" },
  betaDocs: { name: "Docs", parent: "beta", role: "editor", ws: "root" },
  acmeOld: { name: "Old", parent: "acme", role: "editor", ws: "root" },
  hidden: { name: "Hidden", parent: "root", role: null, ws: "root" },
};

describe("workspaceFolders", () => {
  it("walks the workspace from its topmost reachable folder, in tree order", async () => {
    const s = server(tree);
    const here = s.contents("acme")!;
    const all = await workspaceFolders(here, s.load);
    expect(all.map((f) => `${"  ".repeat(f.depth)}${f.name}:${f.role}`)).toEqual([
      "Clients:editor",
      "  Acme:editor",
      "    Old:editor",
      "  Beta:viewer",
      "    Docs:editor",
    ]);
    expect(all.find((f) => f.id === "betaDocs")!.path).toEqual(["Clients", "Beta", "Docs"]);
    // the personal folder above the workspace is skipped, the current folder is not fetched again
    expect(s.calls).not.toContain("acme");
    expect(all.some((f) => f.id === "mine" || f.id === "hidden")).toBe(false);
  });

  it("starts at the link's folder when nothing above it can be opened", async () => {
    const s = server({ ...tree, root: { ...tree.root!, role: null }, mine: { ...tree.mine!, role: null } });
    const all = await workspaceFolders(s.contents("acme")!, s.load);
    expect(all.map((f) => f.name)).toEqual(["Acme", "Old"]);
  });

  it("is empty for a personal folder, and stops at the limit", async () => {
    const s = server(tree);
    expect(await workspaceFolders(s.contents("mine")!, s.load)).toEqual([]);
    expect((await workspaceFolders(s.contents("acme")!, s.load, 2)).length).toBe(2);
  });

  it("offers editors' folders as targets, never a folder's own subtree", async () => {
    const s = server(tree);
    const all = await workspaceFolders(s.contents("root")!, s.load);
    expect(docTargetsInWorkspace(all, "root").map((f) => f.id)).toEqual([
      "root",
      "acme",
      "acmeOld",
      "betaDocs",
    ]);
    // a doc in a viewer folder still lists it, as the current place
    expect(docTargetsInWorkspace(all, "beta").map((f) => f.id)).toContain("beta");
    expect(folderTargetsInWorkspace(all, "acme", "root").map((f) => f.id)).toEqual(["root", "betaDocs"]);
  });
});
