import type { DocListItem, FolderNode } from "@sharedoc/shared";
import { describe, expect, it } from "vitest";
import {
  activityLabel,
  canDeleteDoc,
  carriesSharing,
  countImports,
  docRowTitle,
  fileCandidates,
  flattenFolders,
  folderMoveTargets,
  folderPageCaps,
  folderTrail,
  importCandidates,
  importSummary,
  listRoleLabel,
  moveDocPatch,
  moveTargets,
  removeAction,
  totalDocs,
  treeFolderCaps,
} from "./doc-list";

const node = (
  id: string,
  name: string,
  parentId: string | null,
  children: FolderNode[] = [],
  docCount = 0,
) => ({
  id,
  name,
  parentId,
  docCount,
  children,
});

const tree: FolderNode[] = [
  node(
    "a",
    "clients",
    null,
    [node("a1", "acme", "a", [node("a1x", "2026", "a1", [], 2)], 1), node("a2", "globex", "a")],
    3,
  ),
  node("b", "internal", null),
];

describe("folders", () => {
  it("flattens depth-first with depth and path", () => {
    expect(flattenFolders(tree).map((f) => [f.id, f.depth, f.path.join("/")])).toEqual([
      ["a", 0, "clients"],
      ["a1", 1, "clients/acme"],
      ["a1x", 2, "clients/acme/2026"],
      ["a2", 1, "clients/globex"],
      ["b", 0, "internal"],
    ]);
  });

  it("builds the trail from the top level", () => {
    expect(folderTrail(tree, "a1x").map((f) => f.name)).toEqual(["clients", "acme", "2026"]);
    expect(folderTrail(tree, null)).toEqual([]);
    expect(folderTrail(tree, "nope")).toEqual([]);
  });

  it("excludes the folder itself and its descendants as move targets", () => {
    expect(moveTargets(tree, "a1").map((f) => f.id)).toEqual(["a", "a2", "b"]);
    expect(moveTargets(tree, "a").map((f) => f.id)).toEqual(["b"]);
  });

  it("counts docs of a whole subtree", () => {
    expect(totalDocs(tree[0]!)).toBe(6);
  });
});

describe("rows", () => {
  const now = Date.parse("2026-11-21T12:00:00Z");
  it("names the actor of the last activity", () => {
    expect(activityLabel({ at: "2026-11-21T10:00:00Z", kind: "comment", by: "Ana" }, now)).toBe(
      "Ana commented 2 hr. ago",
    );
    expect(activityLabel({ at: "2026-11-21T11:59:50Z", kind: "version", by: null }, now)).toBe(
      "New version just now",
    );
    expect(
      activityLabel({ at: "2026-11-21T11:59:50Z", kind: "created", by: "Ana Example" }, now, "Ana Example"),
    ).toBe("You created it just now");
  });

  it("describes roles, including token grants", () => {
    expect(listRoleLabel("token", true)).toBe("Editor (edit link)");
    expect(listRoleLabel("token", false)).toBe("Owner (edit link)");
    expect(listRoleLabel(null, false)).toBe("Viewer");
  });

  it("knows whether removing means leaving", () => {
    expect(removeAction({ role: "viewer", list: "mine" })).toBe("leave");
    expect(removeAction({ role: null, list: "mine" })).toBe("unpin");
    expect(removeAction({ role: null, list: "recent" })).toBe("remove");
  });

  it("offers deletion only to those who may delete", () => {
    const owner = { id: "u1", name: "Ana", avatarUrl: null };
    expect(canDeleteDoc({ role: "owner", owners: [owner] })).toBe(true);
    expect(canDeleteDoc({ role: "token", owners: [] })).toBe(true);
    expect(canDeleteDoc({ role: "token", owners: [owner] })).toBe(false);
    expect(canDeleteDoc({ role: "editor", owners: [owner] })).toBe(false);
    expect(canDeleteDoc({ role: "viewer", owners: [] })).toBe(false);
    expect(canDeleteDoc({ role: null, owners: [] })).toBe(false);
    expect(canDeleteDoc({ role: null, owners: [], locked: true })).toBe(false);
  });

  it("offers only local docs not handled yet", () => {
    const local = [
      { id: "x", editToken: "sde_1" },
      { id: "y", editToken: "sde_2" },
    ];
    expect(importCandidates(local, new Set(["x"])).map((d) => d.id)).toEqual(["y"]);
  });
});

describe("moveDocPatch", () => {
  it("pins a Recent doc moved to the top level (folderId null alone does not pin it)", () => {
    expect(moveDocPatch({ list: "recent" }, null)).toEqual({ folderId: null, pinned: true });
  });
  it("only files otherwise", () => {
    expect(moveDocPatch({ list: "recent" }, "f1")).toEqual({ folderId: "f1" });
    expect(moveDocPatch({ list: "mine" }, null)).toEqual({ folderId: null });
    expect(moveDocPatch({ list: "mine" }, "f1")).toEqual({ folderId: "f1" });
  });
});

describe("importSummary", () => {
  const counts = (statuses: ("imported" | "already" | "invalid-token" | "not-found")[]) =>
    countImports(statuses.map((status, i) => ({ id: `d${i}`, status })));
  it("counts every outcome", () => {
    expect(counts(["imported", "already", "already", "not-found"])).toEqual({
      imported: 1,
      already: 2,
      "invalid-token": 0,
      "not-found": 1,
    });
  });
  it("says what was added and what was not", () => {
    const s = importSummary(counts(["imported", "imported", "not-found", "invalid-token"]));
    expect(s.ok).toBe(true);
    expect(s.title).toBe("Added 2 documents to your account");
    expect(s.description).toBe(
      "Not added: 1 document no longer exists, 1 document had an edit link that is no longer valid.",
    );
  });
  it("does not call failures 'already in your account'", () => {
    const s = importSummary(counts(["not-found", "invalid-token"]));
    expect(s.ok).toBe(false);
    expect(s.title).toBe("No documents could be added");
    expect(s.title).not.toMatch(/already/);
  });
  it("keeps the 'already' wording for docs that really were there", () => {
    expect(importSummary(counts(["already", "already"]))).toEqual({
      ok: true,
      title: "These documents were already in your account",
      description: undefined,
    });
  });
});

describe("docRowTitle", () => {
  it("shows a placeholder for locked rows, which carry no title", () => {
    expect(docRowTitle({ title: "", locked: true })).toBe("Password-protected document");
    expect(docRowTitle({ title: "" })).toBe("Untitled");
    expect(docRowTitle({ title: "Plan" })).toBe("Plan");
  });
});

const item = (extra: Partial<DocListItem> & { id: string }): DocListItem => ({
  url: `http://x/d/${extra.id}`,
  title: extra.id,
  list: "mine",
  role: null,
  owners: [],
  linkMode: "link",
  protected: false,
  version: 1,
  lastActivity: { at: "2026-01-01T00:00:00Z", kind: "created", by: null },
  unread: false,
  openThreads: 0,
  expiresAt: null,
  pendingRequests: null,
  folderId: null,
  pinned: false,
  lastOpenedAt: null,
  createdAt: "2026-01-01T00:00:00Z",
  ...extra,
});

describe("folder workspaces: moving shared folders, filing docs, the folder page", () => {
  const node = (id: string, extra: Partial<FolderNode> = {}): FolderNode => ({
    id,
    name: id,
    parentId: null,
    docCount: 0,
    children: [],
    ...extra,
  });

  it("brings a shared folder into another workspace only where the caller is an owner", () => {
    const shared = node("shared", { role: "owner", shared: true, workspaceId: "shared" });
    const plain = node("plain", { role: "owner", workspaceId: null });
    const wsEditor = node("wsEd", { role: "editor", shared: true, workspaceId: "wsEd" });
    const wsOwner = node("wsOwn", { role: "owner", shared: true, workspaceId: "wsOwn" });
    const personal = node("personal", { role: "owner", workspaceId: null });
    const tree = [shared, plain, wsEditor, wsOwner, personal];
    expect(carriesSharing(shared)).toBe(true);
    expect(carriesSharing(plain)).toBe(false);
    expect(folderMoveTargets(tree, shared).targets.map((t) => t.id)).toEqual(["plain", "wsOwn", "personal"]);
    expect(folderMoveTargets(tree, plain).targets.map((t) => t.id)).toEqual([
      "shared",
      "wsEd",
      "wsOwn",
      "personal",
    ]);
    // a personal folder with a shared folder below it counts as shared
    const holder = node("holder", {
      role: "owner",
      children: [node("inner", { parentId: "holder", role: "owner", shared: true, workspaceId: "inner" })],
    });
    expect(carriesSharing(holder)).toBe(true);
    expect(folderMoveTargets([holder, wsEditor], holder).targets.map((t) => t.id)).toEqual([]);
  });

  it("moves a subfolder out of its workspace only for owners of the workspace root", () => {
    const tree = (rootRole: "owner" | "editor", subRole: "owner" | "editor") => {
      const x = node("x", { parentId: "sub", role: subRole, workspaceId: "w" });
      const sub = node("sub", {
        parentId: "w",
        role: subRole,
        shared: true,
        workspaceId: "w",
        children: [x],
      });
      const w = node("w", { role: rootRole, shared: true, workspaceId: "w", children: [sub] });
      const other = node("other", { role: "owner", shared: true, workspaceId: "other" });
      const personal = node("personal", { role: "owner", workspaceId: null });
      return { all: [w, other, personal], w, sub, x };
    };
    // granted owner of W/Sub, only editor on W: moves within W, never out of it
    const editor = tree("editor", "owner");
    expect(treeFolderCaps(editor.all, editor.x).moveOut).toBe(false);
    expect(treeFolderCaps(editor.all, editor.x).move).toBe(true);
    const moves = folderMoveTargets(editor.all, editor.x);
    expect(moves.root).toBe(false);
    expect(moves.targets.map((t) => t.id)).toEqual(["w", "sub"]);
    expect(folderMoveTargets(editor.all, editor.sub).root).toBe(false);
    // only Sub in the tree (W itself not reachable): no move out either
    const partial = node("sub", { parentId: "w", role: "owner", shared: true, workspaceId: "w" });
    expect(treeFolderCaps([partial], partial).moveOut).toBe(false);
    // owner of the workspace root: anywhere
    const owner = tree("owner", "owner");
    expect(treeFolderCaps(owner.all, owner.x).moveOut).toBe(true);
    expect(folderMoveTargets(owner.all, owner.x).root).toBe(true);
    expect(folderMoveTargets(owner.all, owner.x).targets.map((t) => t.id)).toEqual([
      "w",
      "sub",
      "other",
      "personal",
    ]);
    // the root itself: its owners move it
    expect(treeFolderCaps(owner.all, owner.w).moveOut).toBe(true);
  });

  it("offers own docs not filed there yet, once each", () => {
    const own = item({ id: "own", role: "owner" });
    const viaFolder = item({ id: "via", role: null, linkMode: "restricted", effectiveRole: "editor" });
    const linkDoc = item({ id: "link", role: null, linkMode: "link", list: "recent" });
    const filed = item({ id: "filed", role: "editor" });
    const locked = item({ id: "locked", role: null, linkMode: "link", locked: true });
    const got = fileCandidates(
      [
        [own, viaFolder, filed],
        [linkDoc, own, locked],
      ],
      new Set(["filed"]),
    );
    expect(got.map((d) => d.id).sort()).toEqual(["link", "own"]);
  });

  it("lets logged-in editors organise, only owners remove and delete", () => {
    const anon = folderPageCaps({ role: "editor", via: "link" }, false);
    expect(anon.organise).toBe(false);
    const linkEditor = folderPageCaps({ role: "editor", via: "link" }, true);
    expect(linkEditor).toMatchObject({ organise: true, share: false, unfile: false });
    expect(linkEditor.deleteFolder({ role: "editor" })).toBe(false);
    const viewer = folderPageCaps({ role: "viewer", via: "member" }, true);
    expect(viewer).toMatchObject({ organise: false, share: false, unfile: false });
    const owner = folderPageCaps({ role: "owner", via: "member" }, true);
    expect(owner).toMatchObject({ organise: true, share: true, unfile: true });
    expect(owner.deleteFolder({ role: "owner" })).toBe(true);
    // an owner grant on the subfolder, editor on the page: may delete it (its contents move here)
    expect(linkEditor.deleteFolder({ role: "owner" })).toBe(true);
  });
});
