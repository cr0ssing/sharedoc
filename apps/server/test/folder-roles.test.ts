/** Role resolution down the folder tree (folderSharing.ts, `resolveFolderRoles`): pure, no database. */
import { describe, expect, it } from "vitest";
import { resolveFolderRoles, workspaceOf, type ChainFolder, type FolderGrant } from "../src/folderSharing.ts";

const at = new Date("2026-01-01T00:00:00Z");
const folder = (
  id: string,
  creatorId: string,
  shared: boolean,
  parentId: string | null = null,
): ChainFolder => ({
  id,
  name: id.toUpperCase(),
  parentId,
  creatorId,
  sharedAt: shared ? at : null,
});
const grant = (folderId: string, userId: string, role: FolderGrant["role"]): FolderGrant => ({
  folderId,
  userId,
  role,
  grantedBy: null,
  createdAt: at,
});
const roles = (map: Map<string, { role: string; source: string }>) => Object.fromEntries(map);

describe("resolveFolderRoles", () => {
  it("makes the creator the implicit owner of a personal folder", () => {
    const [p] = resolveFolderRoles([folder("p", "alice", false)], []);
    expect(roles(p!)).toEqual({ alice: { role: "owner", source: "p" } });
  });

  it("counts only stored grants once shared, with the creator as owner of last resort", () => {
    const chain = [folder("p", "alice", true)];
    const grants = [grant("p", "bob", "owner"), grant("p", "carol", "viewer")];
    expect(roles(resolveFolderRoles(chain, grants)[0]!)).toEqual({
      bob: { role: "owner", source: "p" },
      carol: { role: "viewer", source: "p" },
    });
    // Ownerless (the last owner's account was deleted): the creator owns it again …
    const ownerless = [grant("p", "carol", "viewer")];
    expect(resolveFolderRoles(chain, ownerless)[0]!.get("alice")).toEqual({ role: "owner", source: "p" });
    // … but not when checking whether a change leaves an owner.
    expect(resolveFolderRoles(chain, ownerless, { fallback: false })[0]!.has("alice")).toBe(false);
  });

  it("inherits the highest role down the tree and names the nearest source", () => {
    const chain = [
      folder("p", "alice", true),
      folder("s", "alice", true, "p"),
      folder("t", "bob", false, "s"),
    ];
    const grants = [
      grant("p", "alice", "owner"),
      grant("p", "bob", "editor"),
      grant("s", "alice", "owner"),
      grant("s", "bob", "viewer"),
      grant("s", "carol", "viewer"),
    ];
    const [p, s, t] = resolveFolderRoles(chain, grants);
    expect(roles(p!)).toEqual({
      alice: { role: "owner", source: "p" },
      bob: { role: "editor", source: "p" },
    });
    // A lower grant below never lowers an inherited role; an equal one nearer becomes the source.
    expect(roles(s!)).toEqual({
      alice: { role: "owner", source: "s" },
      bob: { role: "editor", source: "p" },
      carol: { role: "viewer", source: "s" },
    });
    // A subfolder created inside the workspace (by bob, an editor) gives its creator nothing.
    expect(roles(t!)).toEqual({
      alice: { role: "owner", source: "s" },
      bob: { role: "editor", source: "p" },
      carol: { role: "viewer", source: "s" },
    });
  });

  it("does not let a personal ancestor's owner override the workspace below it", () => {
    const chain = [folder("p", "alice", false), folder("s", "alice", true, "p")];
    const [p, s] = resolveFolderRoles(chain, [grant("s", "bob", "owner"), grant("s", "alice", "viewer")]);
    expect(roles(p!)).toEqual({ alice: { role: "owner", source: "p" } });
    // alice stepped down to viewer in the workspace: owning the personal parent does not undo that.
    expect(roles(s!)).toEqual({
      alice: { role: "viewer", source: "s" },
      bob: { role: "owner", source: "s" },
    });
  });

  it("uses the creator fallback only at the workspace root, never below it", () => {
    const chain = [folder("r", "alice", true), folder("x", "bob", true, "r")];
    // Nobody owns anything (owners' accounts gone): alice (root creator) is owner of last resort;
    // bob, who created the shared subfolder, gets nothing from that.
    const [r, x] = resolveFolderRoles(chain, [grant("r", "carol", "editor"), grant("x", "dave", "viewer")]);
    expect(roles(r!)).toEqual({
      alice: { role: "owner", source: "r" },
      carol: { role: "editor", source: "r" },
    });
    expect(roles(x!)).toEqual({
      alice: { role: "owner", source: "r" },
      carol: { role: "editor", source: "r" },
      dave: { role: "viewer", source: "x" },
    });
  });
});

describe("workspaceOf", () => {
  it("names the topmost shared folder, null for personal chains", () => {
    expect(workspaceOf([folder("p", "a", false), folder("q", "a", false, "p")])).toBeNull();
    expect(
      workspaceOf([folder("p", "a", false), folder("s", "a", true, "p"), folder("t", "b", true, "s")]),
    ).toBe("s");
  });
});
