import { describe, expect, it } from "vitest";
import {
  actingFor,
  capabilitiesOf,
  editLinkCopy,
  editTokenAccepted,
  isOwnComment,
  isOwnReactionAuthor,
  needsEditAccessToken,
} from "./permissions";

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

  it("keeps password, expiry and delete from owners only through a folder", () => {
    const meta = { owner: true, role: "owner" as const, owners: [ana], linkMode: "link" as const };
    expect(capabilitiesOf({ ...meta, viaFolder: true }, "u_ben")).toMatchObject({
      role: "owner",
      ownOwner: false,
      canEdit: true,
      canModerate: true,
      canSetPassword: false,
      canSetExpiry: false,
      canDelete: false,
      ownerMenu: false,
      canManagePeople: false,
    });
    expect(capabilitiesOf(meta, "u_ana")).toMatchObject({
      ownOwner: true,
      canSetPassword: true,
      canSetExpiry: true,
      canDelete: true,
    });
    // the edit token on an ownerless doc stays an owner of its own
    expect(capabilitiesOf({ owner: true, role: "owner", owners: [], linkMode: "link" }, null).canDelete).toBe(
      true,
    );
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

describe("editTokenAccepted", () => {
  it("trusts `editToken` when the server sends it, also against `owner`", () => {
    // an owner account presenting a wrong edit token: owner, but the token was not accepted
    expect(editTokenAccepted({ owner: true, editToken: false })).toBe(false);
    expect(editTokenAccepted({ owner: false, editToken: true })).toBe(true);
  });
  it("falls back to `owner` on servers without accounts", () => {
    expect(editTokenAccepted({ owner: true })).toBe(true);
    expect(editTokenAccepted({ owner: false })).toBe(false);
  });
});

describe("needsEditAccessToken", () => {
  const restricted = { owner: false, editToken: true, protected: false, linkMode: "restricted" as const };
  it("replaces a password access token once the doc is restricted", () => {
    expect(needsEditAccessToken(restricted, { storedEditToken: true, accessTokenKind: "password" })).toBe(
      true,
    );
    expect(needsEditAccessToken(restricted, { storedEditToken: true, accessTokenKind: null })).toBe(true);
    expect(needsEditAccessToken(restricted, { storedEditToken: true, accessTokenKind: "edit" })).toBe(false);
  });
  it("exchanges on protected docs, not on open ones", () => {
    const open = { owner: true, protected: false };
    const locked = { owner: true, protected: true };
    expect(needsEditAccessToken(open, { storedEditToken: true, accessTokenKind: null })).toBe(false);
    expect(needsEditAccessToken(locked, { storedEditToken: true, accessTokenKind: "password" })).toBe(true);
  });
  it("needs a stored token the server accepted", () => {
    expect(needsEditAccessToken(restricted, { storedEditToken: false, accessTokenKind: null })).toBe(false);
    expect(
      needsEditAccessToken(
        { ...restricted, owner: true, editToken: false },
        {
          storedEditToken: true,
          accessTokenKind: null,
        },
      ),
    ).toBe(false);
  });
});
