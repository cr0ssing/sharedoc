import { describe, expect, it } from "vitest";
import {
  RateLimiter,
  accessCookie,
  checkAccess,
  hashPassword,
  parseCookies,
  signAccessToken,
  verifyAccessToken,
  verifyPassword,
} from "../src/access.ts";
import { sha256Hex } from "../src/ids.ts";

const SECRET = "test-secret";

describe("passwords", () => {
  it("hashes with scrypt and verifies", async () => {
    const h = await hashPassword("hunter22");
    expect(h).toMatch(/^scrypt\$16384\$8\$1\$/);
    expect(await verifyPassword("hunter22", h)).toBe(true);
    expect(await verifyPassword("hunter23", h)).toBe(false);
    expect(await hashPassword("hunter22")).not.toBe(h); // salted
  });
});

describe("access tokens", () => {
  it("are bound to doc id, password hash, secret and expiry", () => {
    const t = signAccessToken(SECRET, "doc1", "hashA");
    expect(verifyAccessToken(SECRET, t, "doc1", "hashA")).toBe(true);
    expect(verifyAccessToken(SECRET, t, "doc2", "hashA")).toBe(false);
    expect(verifyAccessToken(SECRET, t, "doc1", "hashB")).toBe(false);
    expect(verifyAccessToken("other", t, "doc1", "hashA")).toBe(false);
    expect(verifyAccessToken(SECRET, t.slice(0, -2) + "xx", "doc1", "hashA")).toBe(false);
    expect(verifyAccessToken(SECRET, "garbage", "doc1", "hashA")).toBe(false);
    const old = signAccessToken(SECRET, "doc1", "hashA", Date.now() - 31 * 86400_000);
    expect(verifyAccessToken(SECRET, old, "doc1", "hashA")).toBe(false);
  });

  it("builds an HttpOnly SameSite=Lax cookie and parses cookies", () => {
    const c = accessCookie("abc", "v1.1.sig", false);
    expect(c).toContain("sd_access_abc=v1.1.sig");
    expect(c).toContain("HttpOnly");
    expect(c).toContain("SameSite=Lax");
    expect(c).toContain("Path=/");
    expect(c).not.toContain("Secure");
    expect(parseCookies("a=1; sd_access_abc=v1.2.x").get("sd_access_abc")).toBe("v1.2.x");
  });
});

describe("checkAccess", () => {
  const editToken = "sde_secret";
  const mk = async (password: string | null) => ({
    id: "doc1",
    editTokenHash: sha256Hex(editToken),
    passwordHash: password ? await hashPassword(password) : null,
  });
  const req = (headers: Record<string, string>, queryAccess?: string) => ({
    header: (n: string) => headers[n],
    queryAccess,
    clientKey: "ip",
  });

  it("grants everything on unprotected docs, owner only with the token", async () => {
    const doc = await mk(null);
    const lim = new RateLimiter(10, 60_000);
    expect(await checkAccess(doc, req({}), SECRET, lim)).toEqual({ access: true, owner: false });
    expect(await checkAccess(doc, req({ "x-sharedoc-edit-token": editToken }), SECRET, lim)).toEqual({ access: true, owner: true });
  });

  it("gates protected docs by token, password, access header, query and cookie", async () => {
    const doc = await mk("pw-1234");
    const lim = new RateLimiter(10, 60_000);
    const tok = signAccessToken(SECRET, doc.id, doc.passwordHash);
    expect((await checkAccess(doc, req({}), SECRET, lim)).access).toBe(false);
    expect((await checkAccess(doc, req({ "x-sharedoc-edit-token": editToken }), SECRET, lim)).access).toBe(true);
    expect((await checkAccess(doc, req({ "x-sharedoc-password": "pw-1234" }), SECRET, lim)).access).toBe(true);
    expect((await checkAccess(doc, req({ "x-sharedoc-password": "nope" }), SECRET, lim)).access).toBe(false);
    expect((await checkAccess(doc, req({ "x-sharedoc-access": tok }), SECRET, lim)).access).toBe(true);
    expect((await checkAccess(doc, req({}, tok), SECRET, lim)).access).toBe(true);
    expect((await checkAccess(doc, req({ cookie: `sd_access_doc1=${tok}` }), SECRET, lim)).access).toBe(true);
    expect((await checkAccess(doc, req({ cookie: `sd_access_doc2=${tok}` }), SECRET, lim)).access).toBe(false);
  });
});

describe("RateLimiter", () => {
  it("allows N hits per window", () => {
    const lim = new RateLimiter(3, 1000);
    expect([1, 2, 3, 4].map(() => lim.hit("k", 0))).toEqual([true, true, true, false]);
    expect(lim.blocked("k", 500)).toBe(true);
    expect(lim.hit("k", 1001)).toBe(true);
  });
});
