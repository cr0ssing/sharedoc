import { beforeEach, describe, expect, it, vi } from "vitest";

const access = vi.fn();
vi.mock("./api", () => ({ folderApi: { access: (token: string) => access(token) } }));

const {
  forgetFolderLink,
  openFolderLink,
  rememberFolderLink,
  renewFolderLinks,
  resetFolderLinkRenewal,
  storedFolderLinks,
} = await import("./folder-access");

const KEY = "sharedoc.folderLinks";
const store = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
});
const session = new Map<string, string>();
vi.stubGlobal("sessionStorage", {
  getItem: (k: string) => session.get(k) ?? null,
  setItem: (k: string, v: string) => void session.set(k, v),
  removeItem: (k: string) => void session.delete(k),
});

/** Server stand-in: valid tokens → their folder and role; everything else 404. */
const valid = new Map<string, { folder: string; role: "viewer" | "editor" }>();
const HOUR = 3_600_000;
access.mockImplementation(async (token: string) => {
  const link = valid.get(token);
  if (!link) throw Object.assign(new Error("not found"), { status: 404 });
  return {
    ok: true,
    accessToken: `fa1.${token}`,
    expiresAt: new Date(Date.now() + HOUR).toISOString(),
    folder: { id: link.folder, name: link.folder, parentId: null },
    role: link.role,
  };
});

beforeEach(() => {
  store.clear();
  valid.clear();
  access.mockClear();
  resetFolderLinkRenewal();
});

const tokensOf = (folder: string) => (storedFolderLinks()[folder] ?? []).map((e) => `${e.role}:${e.token}`);

describe("folder links kept in this browser", () => {
  it("keeps a viewer link opened after the editor link (the stronger rights stay)", async () => {
    valid.set("sdf_ed", { folder: "f1", role: "editor" });
    valid.set("sdf_vw", { folder: "f1", role: "viewer" });
    expect(await openFolderLink("f1", "sdf_ed")).toBe(true);
    expect(await openFolderLink("f1", "sdf_vw")).toBe(true);
    expect(tokensOf("f1")).toEqual(["editor:sdf_ed", "viewer:sdf_vw"]);
  });

  it("keeps the viewer link when the editor link is revoked", async () => {
    valid.set("sdf_ed", { folder: "f1", role: "editor" });
    valid.set("sdf_vw", { folder: "f1", role: "viewer" });
    await openFolderLink("f1", "sdf_ed");
    await openFolderLink("f1", "sdf_vw");
    valid.delete("sdf_ed");
    expect(await renewFolderLinks({ force: true })).toBe(true);
    expect(tokensOf("f1")).toEqual(["viewer:sdf_vw"]);
  });

  it("replaces a rotated link of the same role only", async () => {
    valid.set("sdf_old", { folder: "f1", role: "editor" });
    valid.set("sdf_new", { folder: "f1", role: "editor" });
    valid.set("sdf_vw", { folder: "f1", role: "viewer" });
    await openFolderLink("f1", "sdf_vw");
    await openFolderLink("f1", "sdf_old");
    await openFolderLink("f1", "sdf_new");
    expect(tokensOf("f1")).toEqual(["viewer:sdf_vw", "editor:sdf_new"]);
  });

  it("forgets a refused link, but not on network errors", async () => {
    rememberFolderLink("f1", "sdf_gone", "viewer");
    expect(await openFolderLink("f1", "sdf_gone")).toBe(false);
    expect(tokensOf("f1")).toEqual([]);
    rememberFolderLink("f2", "sdf_x", "viewer");
    access.mockRejectedValueOnce(Object.assign(new Error("offline"), { status: 0 }));
    expect(await openFolderLink("f2", "sdf_x")).toBe("error");
    expect(tokensOf("f2")).toEqual(["viewer:sdf_x"]);
  });

  it("reads links kept by older versions (one bare token per folder)", async () => {
    store.set(KEY, JSON.stringify({ f1: "sdf_legacy", f2: 42 }));
    expect(storedFolderLinks()).toEqual({ f1: [{ token: "sdf_legacy", role: null, expiresAt: null }] });
    valid.set("sdf_legacy", { folder: "f1", role: "editor" });
    // unknown expiry: renewed without force, and its role is learnt
    expect(await renewFolderLinks()).toBe(true);
    expect(tokensOf("f1")).toEqual(["editor:sdf_legacy"]);
  });

  it("ignores garbage in storage", () => {
    store.set(KEY, "not json");
    expect(storedFolderLinks()).toEqual({});
    store.set(KEY, JSON.stringify([1, 2]));
    expect(storedFolderLinks()).toEqual({});
    store.set(KEY, JSON.stringify({ f1: [{ token: "" }, { token: "sdf_ok", role: "owner" }] }));
    expect(storedFolderLinks()).toEqual({ f1: [{ token: "sdf_ok", role: null, expiresAt: null }] });
  });

  it("forgets one link of a folder and drops the key when none is left", () => {
    rememberFolderLink("f1", "sdf_a", "viewer");
    rememberFolderLink("f1", "sdf_b", "editor");
    forgetFolderLink("f1", "sdf_a");
    expect(tokensOf("f1")).toEqual(["editor:sdf_b"]);
    forgetFolderLink("f1", "sdf_b");
    expect(store.has(KEY)).toBe(false);
  });
});

describe("renewing folder cookies", () => {
  it("sends only links whose cookie expired, unless forced", async () => {
    const now = Date.now();
    rememberFolderLink("f1", "sdf_fresh", "viewer", now + HOUR);
    rememberFolderLink("f2", "sdf_stale", "editor", now - 1000);
    valid.set("sdf_fresh", { folder: "f1", role: "viewer" });
    valid.set("sdf_stale", { folder: "f2", role: "editor" });
    expect(await renewFolderLinks()).toBe(true);
    expect(access.mock.calls.map((c) => c[0])).toEqual(["sdf_stale"]);
    // renewed: nothing is due any more, so a failing load cannot loop
    access.mockClear();
    expect(await renewFolderLinks()).toBe(false);
    expect(access).not.toHaveBeenCalled();
  });

  it("runs a forced renewal at most once per interval", async () => {
    rememberFolderLink("f1", "sdf_a", "viewer", Date.now() + HOUR);
    valid.set("sdf_a", { folder: "f1", role: "viewer" });
    expect(await renewFolderLinks({ force: true })).toBe(true);
    expect(await renewFolderLinks({ force: true })).toBe(false);
    expect(access).toHaveBeenCalledTimes(1);
  });

  it("keeps the throttle across reloads of the tab (sessionStorage)", async () => {
    rememberFolderLink("f1", "sdf_a", "viewer", Date.now() + HOUR);
    valid.set("sdf_a", { folder: "f1", role: "viewer" });
    await renewFolderLinks({ force: true });
    const at = session.get("sharedoc.folderLinks.forcedAt");
    expect(Number(at)).toBeGreaterThan(0);
    // a reload loses the module state, not the tab's sessionStorage
    resetFolderLinkRenewal();
    session.set("sharedoc.folderLinks.forcedAt", at!);
    expect(await renewFolderLinks({ force: true })).toBe(false);
    expect(access).toHaveBeenCalledTimes(1);
  });

  it("shares one run between concurrent callers", async () => {
    rememberFolderLink("f1", "sdf_a", "viewer");
    valid.set("sdf_a", { folder: "f1", role: "viewer" });
    const [a, b] = await Promise.all([renewFolderLinks(), renewFolderLinks({ force: true })]);
    expect([a, b]).toEqual([true, true]);
    expect(access).toHaveBeenCalledTimes(1);
  });

  it("does nothing without kept links", async () => {
    expect(await renewFolderLinks({ force: true })).toBe(false);
    expect(access).not.toHaveBeenCalled();
  });
});
