import type { FolderNode } from "@sharedoc/shared";
import { describe, expect, it } from "vitest";
import {
  activityLabel,
  canDeleteDoc,
  countImports,
  docRowTitle,
  flattenFolders,
  folderTrail,
  importCandidates,
  importSummary,
  listRoleLabel,
  moveDocPatch,
  moveTargets,
  removeAction,
  totalDocs,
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
