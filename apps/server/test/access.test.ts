import { describe, expect, it } from "vitest";
import {
  RateLimitedError,
  RateLimiter,
  accessCookie,
  checkAccess,
  hashPassword,
  isAllowedOrigin,
  parseCookies,
  signAccessToken,
  verifyAccessToken,
  verifyPassword,
} from "../src/access.ts";
import { loadConfig } from "../src/config.ts";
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
    expect(await checkAccess(doc, req({ "x-sharedoc-edit-token": editToken }), SECRET, lim)).toEqual({
      access: true,
      owner: true,
    });
  });

  it("gates protected docs by token, password, access header, query and cookie", async () => {
    const doc = await mk("pw-1234");
    const lim = new RateLimiter(10, 60_000);
    const tok = signAccessToken(SECRET, doc.id, doc.passwordHash);
    expect((await checkAccess(doc, req({}), SECRET, lim)).access).toBe(false);
    expect((await checkAccess(doc, req({ "x-sharedoc-edit-token": editToken }), SECRET, lim)).access).toBe(
      true,
    );
    expect((await checkAccess(doc, req({ "x-sharedoc-password": "pw-1234" }), SECRET, lim)).access).toBe(
      true,
    );
    expect((await checkAccess(doc, req({ "x-sharedoc-password": "nope" }), SECRET, lim)).access).toBe(false);
    expect((await checkAccess(doc, req({ "x-sharedoc-access": tok }), SECRET, lim)).access).toBe(true);
    expect((await checkAccess(doc, req({}, tok), SECRET, lim)).access).toBe(true);
    expect((await checkAccess(doc, req({ cookie: `sd_access_doc1=${tok}` }), SECRET, lim)).access).toBe(true);
    expect((await checkAccess(doc, req({ cookie: `sd_access_doc2=${tok}` }), SECRET, lim)).access).toBe(
      false,
    );
  });

  it("ignores the cookie when the caller disallows it (foreign Origin), not the other credentials", async () => {
    const doc = await mk("pw-1234");
    const lim = new RateLimiter(10, 60_000);
    const tok = signAccessToken(SECRET, doc.id, doc.passwordHash);
    const withCookie = { ...req({ cookie: `sd_access_doc1=${tok}` }), cookieAllowed: false };
    expect((await checkAccess(doc, withCookie, SECRET, lim)).access).toBe(false);
    expect((await checkAccess(doc, { ...req({}, tok), cookieAllowed: false }, SECRET, lim)).access).toBe(
      true,
    );
    expect(
      (await checkAccess(doc, { ...req({ "x-sharedoc-access": tok }), cookieAllowed: false }, SECRET, lim))
        .access,
    ).toBe(true);
  });

  it("reserves password attempts before scrypt: concurrent guesses cannot exceed the limit", async () => {
    const doc = await mk("pw-1234");
    const lim = new RateLimiter(10, 60_000);
    const results = await Promise.allSettled(
      Array.from({ length: 30 }, (_, i) =>
        checkAccess(doc, req({ "x-sharedoc-password": `guess-${i}` }), SECRET, lim),
      ),
    );
    const limited = results.filter(
      (r) => r.status === "rejected" && r.reason instanceof RateLimitedError,
    ).length;
    expect(limited).toBe(20);
    // a correct password does not consume an attempt (refunded) once the window allows it again
    const lim2 = new RateLimiter(2, 60_000);
    for (let i = 0; i < 5; i++) {
      expect((await checkAccess(doc, req({ "x-sharedoc-password": "pw-1234" }), SECRET, lim2)).access).toBe(
        true,
      );
    }
  });
});

describe("origins", () => {
  it("allows PUBLIC_URL's origin and the configured extra origins only", () => {
    expect(isAllowedOrigin("https://docs.example", "https://docs.example/", [])).toBe(true);
    expect(isAllowedOrigin("http://localhost:5173", "https://docs.example", ["http://localhost:5173"])).toBe(
      true,
    );
    expect(isAllowedOrigin("https://evil.example", "https://docs.example", ["http://localhost:5173"])).toBe(
      false,
    );
    expect(isAllowedOrigin("null", "https://docs.example", [])).toBe(false);
  });

  it("config: private webhooks only when explicitly enabled; ALLOWED_ORIGINS default and override", () => {
    expect(loadConfig({}).allowPrivateWebhooks).toBe(false);
    expect(loadConfig({ NODE_ENV: "development" }).allowPrivateWebhooks).toBe(false);
    expect(loadConfig({ ALLOW_PRIVATE_WEBHOOKS: "true" }).allowPrivateWebhooks).toBe(true);
    expect(loadConfig({ PUBLIC_URL: "https://d.example/" }).allowedOrigins).toEqual([
      "https://d.example",
      "http://localhost:5173",
      "http://127.0.0.1:5173",
    ]);
    expect(
      loadConfig({ PUBLIC_URL: "https://d.example", ALLOWED_ORIGINS: "https://a.example/x, junk" })
        .allowedOrigins,
    ).toEqual(["https://d.example", "https://a.example"]);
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
