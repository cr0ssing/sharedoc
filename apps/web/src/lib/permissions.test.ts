import { describe, expect, it } from "vitest";
import { actingFor, capabilitiesOf, editLinkCopy, isOwnComment, isOwnReactionAuthor } from "./permissions";

const ana = { id: "u_ana", name: "Ana", avatarUrl: null };

describe("capabilitiesOf", () => {
  it("keeps today's behaviour on servers without accounts", () => {
    expect(capabilitiesOf({ owner: true }, null)).toMatchObject({
      role: "owner",
      canDelete: true,
      canSetPassword: true,
      canManagePeople: false,
    });
    expect(capabilitiesOf({ owner: false }, null)).toMatchObject({
      role: "viewer",
      canEdit: false,
      canDelete: false,
    });
  });

  it("gives the edit token on an owned doc editor rights only", () => {
    const caps = capabilitiesOf({ owner: false, role: "editor", owners: [ana], linkMode: "link" }, null);
    expect(caps).toMatchObject({
      owned: true,
      canEdit: true,
      canSetExpiry: false,
      canDelete: false,
      canModerate: false,
    });
  });

  it("lets owner accounts manage people, never the edit token", () => {
    const meta = { owner: true, role: "owner" as const, owners: [ana], linkMode: "link" as const };
    expect(capabilitiesOf(meta, "u_ana").canManagePeople).toBe(true);
    // ownerless doc opened with the edit token: owner role, but no people to manage
    expect(
      capabilitiesOf({ owner: true, role: "owner", owners: [], linkMode: "link" }, "u_ben").canManagePeople,
    ).toBe(false);
  });

  it("offers no password on restricted docs", () => {
    const meta = { owner: true, role: "owner" as const, owners: [ana], linkMode: "restricted" as const };
    expect(capabilitiesOf(meta, "u_ana")).toMatchObject({ canSetPassword: false, canSetExpiry: true });
  });
});

describe("edit link wording", () => {
  it("follows the concept", () => {
    expect(editLinkCopy(true, true).label).toBe("Edit link (editor rights, also opens this restricted doc)");
    expect(editLinkCopy(true, false).label).toBe("Edit link (editor rights)");
    expect(editLinkCopy(false, false).description).toMatch(/Owner rights/);
  });
});

describe("own comments", () => {
  it("uses the account when the comment has one", () => {
    const c = { author: { id: "client-1", name: "Ana", kind: "human" as const, account: ana } };
    expect(isOwnComment(c, "client-2", "u_ana")).toBe(true);
    expect(isOwnComment(c, "client-1", null)).toBe(false);
    expect(isOwnComment(c, "client-1", "u_ben")).toBe(false);
  });
  it("uses the client id for guest comments", () => {
    const c = { author: { id: "client-1", name: "Guest", kind: "human" as const } };
    expect(isOwnComment(c, "client-1", "u_ana")).toBe(true);
    expect(isOwnComment(c, "client-2", null)).toBe(false);
  });
  it("matches reaction authors the same way", () => {
    expect(isOwnReactionAuthor({ id: "c1", name: "Ana", account: ana }, "c2", "u_ana")).toBe(true);
    expect(isOwnReactionAuthor({ id: "c1", name: "Ana" }, "c1", null)).toBe(true);
  });
  it("names whom an agent acts for", () => {
    expect(actingFor({ kind: "agent", account: ana })).toBe(ana);
    expect(actingFor({ kind: "human", account: ana })).toBeNull();
  });
});
