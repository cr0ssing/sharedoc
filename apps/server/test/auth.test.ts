/**
 * Login, device flow, tokens and account deletion end to end: the real server (in-process, random
 * port) against Postgres + S3 from docker-compose.dev.yaml (skipped when unreachable) and the fake
 * login providers from helpers/fakeIdp.ts.
 */
import { connect as tcpConnect } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  CLI_TOKEN_RE,
  PAT_TOKEN_RE,
  SECURE_SESSION_COOKIE,
  SESSION_COOKIE,
  WS_CLOSE,
  type AuthTokenInfo,
  type CreateTokenResponse,
  type DeleteMeResponse,
  type DeviceApprovalInfo,
  type DeviceStartResponse,
  type DeviceTokenResponse,
  type Me,
  type TokenListResponse,
  type UploadReceipt,
} from "@sharedoc/shared";
import { createAuthToken, deleteExpiredAuth } from "../src/accounts.ts";
import { startServer, type RunningServer } from "../src/app.ts";
import { authConfig, loadConfig, type AuthConfig } from "../src/config.ts";
import { hashDeviceCode } from "../src/device.ts";
import { newId, sha256Hex } from "../src/ids.ts";
import { decodeLoginState, encodeLoginState, LOGIN_COOKIE, SECURE_LOGIN_COOKIE } from "../src/login.ts";
import { withLoginError } from "../src/routes/auth.ts";
import { createTestUser } from "./helpers/auth.ts";
import { startFakeIdp, type FakeIdp } from "./helpers/fakeIdp.ts";

async function reachable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = tcpConnect({ host: "127.0.0.1", port }, () => {
      s.destroy();
      resolve(true);
    });
    s.on("error", () => resolve(false));
    s.setTimeout(1000, () => {
      s.destroy();
      resolve(false);
    });
  });
}

const infra = (await reachable(54329)) && (await reachable(9099));
if (!infra) console.warn("[auth] Postgres/S3 not reachable — run `pnpm infra`. Skipping.");

describe("login helpers", () => {
  it("adds loginError before the fragment", () => {
    expect(withLoginError("/", "state-mismatch")).toBe("/?loginError=state-mismatch");
    expect(withLoginError("/d/abc?v=2#c-1", "provider-error")).toBe(
      "/d/abc?v=2&loginError=provider-error#c-1",
    );
  });

  it("signs the login state cookie and rejects tampering and expiry", () => {
    const login = { provider: "kc", state: "s", codeVerifier: "v", nonce: "n", returnTo: "/x" };
    const value = encodeLoginState("secret", login);
    expect(decodeLoginState("secret", value)).toEqual(login);
    expect(decodeLoginState("other", value)).toBeNull();
    const [payload, sig] = value.split(".");
    const forged = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(payload as string, "base64url").toString()), r: "//evil" }),
    ).toString("base64url");
    expect(decodeLoginState("secret", `${forged}.${sig}`)).toBeNull();
    expect(decodeLoginState("secret", value, Date.now() + 11 * 60_000)).toBeNull();
    expect(decodeLoginState("secret", undefined)).toBeNull();
  });
});

describe.skipIf(!infra)("accounts end to end", () => {
  let srv: RunningServer;
  let base: string;
  /** Keycloak style: issuer without trailing slash, client_secret_basic, full ID token. */
  let kc: FakeIdp;
  /** authentik style: issuer with trailing slash (configured without), client_secret_post only, profile only in userinfo. */
  let ak: FakeIdp;
  /** Plain OAuth2 (GitHub style). */
  let gh: FakeIdp;
  let auth: AuthConfig;

  beforeAll(async () => {
    [kc, ak, gh] = await Promise.all([
      startFakeIdp({ issuerPath: "/realms/main" }),
      startFakeIdp({
        issuerPath: "/application/o/sharedoc/",
        tokenAuth: "client_secret_post",
        minimalIdToken: true,
      }),
      startFakeIdp({ mode: "oauth2" }),
    ]);
    // The fake providers serve avatars from 127.0.0.1.
    const config = { ...loadConfig(), allowPrivateAvatars: true, auth: null };
    srv = await startServer(config, { port: 0, sweeperIntervalMs: 3_600_000 });
    base = srv.url;
    // The redirect URIs depend on the random port, so login is configured once the server listens.
    const env = {
      ...kc.env("kc"),
      ...ak.env("ak"),
      ...gh.env("gh"),
      AUTH_AK_ISSUER: ak.issuer.replace(/\/$/, ""),
      AUTH_PROVIDERS: "kc,ak,gh",
    };
    srv.services.config.publicUrl = base;
    auth = authConfig(env, base) as AuthConfig;
    srv.services.config.auth = auth;
  });

  afterAll(async () => {
    await srv?.close();
    await Promise.all([kc?.close(), ak?.close(), gh?.close()]);
  });

  const unique = () => `${newId()}@example.test`;

  function setCookies(res: Response): Map<string, string> {
    const out = new Map<string, string>();
    for (const line of res.headers.getSetCookie()) {
      const [pair = ""] = line.split(";");
      const i = pair.indexOf("=");
      out.set(pair.slice(0, i), line);
    }
    return out;
  }
  const cookieValue = (line: string | undefined) => line?.split(";")[0]?.split("=").slice(1).join("=") ?? "";

  interface LoginOutcome {
    status: number;
    location: string;
    session: string | null;
    cookies: Map<string, string>;
  }

  /** Runs the browser side of a login: start → provider → callback. */
  async function login(
    provider: string,
    opts: {
      returnTo?: string;
      mutateCallback?: (u: URL) => void;
      loginCookie?: (v: string) => string;
      cookie?: string;
    } = {},
  ): Promise<LoginOutcome> {
    const q = opts.returnTo !== undefined ? `?returnTo=${encodeURIComponent(opts.returnTo)}` : "";
    const start = await fetch(`${base}/api/auth/login/${provider}${q}`, { redirect: "manual" });
    expect(start.status).toBe(302);
    const startCookie = setCookies(start).get(LOGIN_COOKIE);
    const authorize = start.headers.get("location") as string;
    if (!startCookie) return { status: 302, location: authorize, session: null, cookies: new Map() };
    const atIdp = await fetch(authorize, { redirect: "manual" });
    expect(atIdp.status).toBe(302);
    const callback = new URL(atIdp.headers.get("location") as string);
    opts.mutateCallback?.(callback);
    const value = cookieValue(startCookie);
    const res = await fetch(callback, {
      redirect: "manual",
      headers: {
        cookie: [`${LOGIN_COOKIE}=${opts.loginCookie ? opts.loginCookie(value) : value}`, opts.cookie]
          .filter(Boolean)
          .join("; "),
        "user-agent": "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0",
      },
    });
    const cookies = setCookies(res);
    const session = cookies.get(SESSION_COOKIE);
    return {
      status: res.status,
      location: res.headers.get("location") ?? "",
      session: session && !session.includes("Max-Age=0") ? cookieValue(session) : null,
      cookies,
    };
  }

  async function api<T>(
    method: string,
    path: string,
    opts: { cookie?: string; bearer?: string; body?: unknown; origin?: string } = {},
  ): Promise<{ status: number; body: T; headers: Headers }> {
    const headers: Record<string, string> = {};
    if (opts.cookie) headers.cookie = `${SESSION_COOKIE}=${opts.cookie}`;
    if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
    if (opts.origin) headers.origin = opts.origin;
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    const res = await fetch(base + path, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    const text = await res.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: res.status, body: body as T, headers: res.headers };
  }

  // ── Web login ──

  it("logs in with OIDC (Keycloak style), sets the session cookie and fetches the avatar", async () => {
    const email = unique();
    kc.setClaims({ sub: newId(), email, email_verified: true, name: "Ana Keycloak", picture: kc.pngUrl });
    const out = await login("kc", { returnTo: "/d/abc?v=2#c-1" });
    expect(out.status).toBe(302);
    expect(out.location).toBe("/d/abc?v=2#c-1");
    expect(out.session).toMatch(/^sds_/);
    const line = out.cookies.get(SESSION_COOKIE) as string;
    expect(line).toContain("HttpOnly");
    expect(line).toContain("SameSite=Lax");
    expect(line).toContain("Path=/");
    expect(line).toContain(`Max-Age=${Math.floor(auth.sessionTtlMs / 1000)}`);
    // The login state is single use.
    expect(out.cookies.get(LOGIN_COOKIE)).toContain("Max-Age=0");

    const me = await api<Me>("GET", "/api/me", { cookie: out.session as string });
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ name: "Ana Keycloak", email, emailVerified: true });
    expect(me.body.identities).toEqual([{ provider: "kc" }]);
    expect(me.body.avatarUrl).toMatch(new RegExp(`^/api/users/${me.body.id}/avatar\\?v=`));

    const img = await fetch(base + (me.body.avatarUrl as string));
    expect(img.status).toBe(200);
    expect(img.headers.get("content-type")).toBe("image/png");
    expect(img.headers.get("cache-control")).toContain("immutable");
    expect(img.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await img.arrayBuffer()).slice(0, 4)).toEqual(
      new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    );
    const stale = await fetch(`${base}/api/users/${me.body.id}/avatar?v=old`);
    expect(stale.headers.get("cache-control")).toBe("public, max-age=300");
    expect((await fetch(`${base}/api/users/${newId()}/avatar`)).status).toBe(404);

    // The session is listed as the current one, named after the browser.
    const tokens = await api<TokenListResponse>("GET", "/api/me/tokens", { cookie: out.session as string });
    const current = tokens.body.tokens.find((t) => t.current) as AuthTokenInfo;
    expect(current).toMatchObject({ kind: "session", name: "Firefox on Linux" });
  });

  it("keeps the login working when the picture is not an acceptable image", async () => {
    kc.setClaims({ sub: newId(), email: unique(), email_verified: true, name: "Svg", picture: kc.svgUrl });
    const out = await login("kc");
    expect(out.location).toBe("/");
    const me = await api<Me>("GET", "/api/me", { cookie: out.session as string });
    expect(me.body.avatarUrl).toBeNull();
  });

  it("logs in with authentik-style settings (trailing-slash issuer, client_secret_post, userinfo claims)", async () => {
    const email = unique();
    ak.setClaims({ sub: newId(), email, email_verified: true, name: "Ben Authentik" });
    const out = await login("ak", { returnTo: "/account" });
    expect(out.location).toBe("/account");
    const me = await api<Me>("GET", "/api/me", { cookie: out.session as string });
    expect(me.body).toMatchObject({ name: "Ben Authentik", email, emailVerified: true });
  });

  it("logs in with plain OAuth2 and the claim mapping", async () => {
    const email = unique();
    const id = Math.floor(Math.random() * 1e9);
    gh.setClaims({ id, login: "carla", email, full_name: "Carla Forge", avatar_url: gh.pngUrl });
    const out = await login("gh");
    expect(out.status).toBe(302);
    expect(out.session).toMatch(/^sds_/);
    const me = await api<Me>("GET", "/api/me", { cookie: out.session as string });
    // TRUST_EMAIL: the provider sends no email_verified.
    expect(me.body).toMatchObject({ name: "Carla Forge", email, emailVerified: true });
    expect(me.body.avatarUrl).not.toBeNull();
    const row = await srv.services
      .sql`SELECT subject FROM user_identities WHERE provider = 'gh' AND user_id = ${me.body.id}`;
    expect(row[0]?.subject).toBe(String(id));
  });

  it("merges identities with the same verified email across providers", async () => {
    const email = unique();
    kc.setClaims({ sub: newId(), email, email_verified: true, name: "Dora" });
    const first = await login("kc");
    gh.setClaims({ id: Math.floor(Math.random() * 1e9), email: email.toUpperCase(), full_name: "Dora G" });
    const second = await login("gh");
    const a = await api<Me>("GET", "/api/me", { cookie: first.session as string });
    const b = await api<Me>("GET", "/api/me", { cookie: second.session as string });
    expect(b.body.id).toBe(a.body.id);
    expect(b.body.identities.map((i) => i.provider).sort()).toEqual(["gh", "kc"]);
    // Name refreshed from the latest login.
    expect(b.body.name).toBe("Dora G");
  });

  it("never merges unverified emails", async () => {
    const email = unique();
    kc.setClaims({ sub: newId(), email, email_verified: false, name: "Eve" });
    const first = await login("kc");
    kc.setClaims({ sub: newId(), email, email_verified: true, name: "Eve Verified" });
    const second = await login("kc");
    const a = await api<Me>("GET", "/api/me", { cookie: first.session as string });
    const b = await api<Me>("GET", "/api/me", { cookie: second.session as string });
    expect(a.body.emailVerified).toBe(false);
    expect(b.body.emailVerified).toBe(true);
    expect(a.body.id).not.toBe(b.body.id);
  });

  it("applies pending invites for the verified email at login", async () => {
    const email = unique();
    const docId = newId();
    await srv.services.sql`
      INSERT INTO docs (id, edit_token_hash, current_version) VALUES (${docId}, ${sha256Hex(newId())}, 1)`;
    await srv.services
      .sql`INSERT INTO doc_invites (doc_id, email, role) VALUES (${docId}, ${email}, 'editor')`;
    kc.setClaims({ sub: newId(), email: email.toUpperCase(), email_verified: true, name: "Finn" });
    const out = await login("kc");
    const me = await api<Me>("GET", "/api/me", { cookie: out.session as string });
    const rows = await srv.services
      .sql`SELECT role FROM doc_members WHERE doc_id = ${docId} AND user_id = ${me.body.id}`;
    expect(rows[0]?.role).toBe("editor");
    expect((await srv.services.sql`SELECT 1 FROM doc_invites WHERE doc_id = ${docId}`).length).toBe(0);
    await srv.services.sql`DELETE FROM docs WHERE id = ${docId}`;
  });

  it("applies pending folder invites for the verified email at login", async () => {
    const email = unique();
    const sql = srv.services.sql;
    const creatorId = newId();
    const folderId = newId();
    await sql`INSERT INTO users (id, name) VALUES (${creatorId}, 'Folder Creator')`;
    await sql`
      INSERT INTO folders (id, user_id, name, shared_at) VALUES (${folderId}, ${creatorId}, 'Team', now())`;
    await sql`INSERT INTO folder_members (folder_id, user_id, role) VALUES (${folderId}, ${creatorId}, 'owner')`;
    await sql`INSERT INTO folder_invites (folder_id, email, role) VALUES (${folderId}, ${email}, 'viewer')`;
    kc.setClaims({ sub: newId(), email: email.toUpperCase(), email_verified: true, name: "Fay" });
    const out = await login("kc");
    const me = await api<Me>("GET", "/api/me", { cookie: out.session as string });
    const rows = await sql`
      SELECT role FROM folder_members WHERE folder_id = ${folderId} AND user_id = ${me.body.id}`;
    expect(rows[0]?.role).toBe("viewer");
    expect((await sql`SELECT 1 FROM folder_invites WHERE folder_id = ${folderId}`).length).toBe(0);
    await sql`DELETE FROM users WHERE id = ${creatorId}`;
  });

  it("rejects a bad state, a missing or foreign login cookie and an unknown provider", async () => {
    kc.setClaims({ sub: newId(), email: unique(), email_verified: true, name: "Gil" });
    const badState = await login("kc", {
      returnTo: "/d/x",
      mutateCallback: (u) => u.searchParams.set("state", "forged"),
    });
    expect(badState.location).toBe("/d/x?loginError=state-mismatch");
    expect(badState.session).toBeNull();

    const noCookie = await login("kc", { returnTo: "/d/x", loginCookie: () => "" });
    expect(noCookie.location).toBe("/?loginError=state-mismatch");

    const tampered = await login("kc", { loginCookie: (v) => `${v.slice(0, -2)}xx` });
    expect(tampered.location).toBe("/?loginError=state-mismatch");

    // A login started for one provider cannot finish at another provider's callback.
    const crossed = await login("kc", {
      returnTo: "/d/y",
      mutateCallback: (u) => (u.pathname = "/api/auth/callback/gh"),
    });
    expect(crossed.location).toBe("/d/y?loginError=state-mismatch");

    const unknown = await fetch(`${base}/api/auth/login/nope?returnTo=/d/z`, { redirect: "manual" });
    expect(unknown.headers.get("location")).toBe("/d/z?loginError=unknown-provider");
  });

  it("rejects ID tokens with a wrong nonce, signature, audience, issuer or expiry", async () => {
    kc.setClaims({ sub: newId(), email: unique(), email_verified: true, name: "Hal" });
    for (const t of [
      { nonce: "replayed" },
      { foreignKey: true },
      { audience: "someone-else" },
      { issuer: "https://evil.example/realms/main" },
      { expiresIn: -3600 },
    ]) {
      kc.tamperNext(t);
      const out = await login("kc");
      expect(out.location, JSON.stringify(t)).toBe("/?loginError=invalid-response");
      expect(out.session).toBeNull();
    }
  });

  it("reports provider errors at the authorize and token steps", async () => {
    kc.failNextAuthorize("access_denied");
    expect((await login("kc", { returnTo: "/d/q" })).location).toBe("/d/q?loginError=provider-error");
    kc.tamperNext({ tokenError: "invalid_grant" });
    expect((await login("kc")).location).toBe("/?loginError=provider-error");
  });

  it("only returns to same-origin paths", async () => {
    for (const bad of [
      "//evil.example/x",
      "https://evil.example",
      "/\\evil.example",
      "javascript:alert(1)",
    ]) {
      kc.setClaims({ sub: newId(), email: unique(), email_verified: true, name: "Ivy" });
      const out = await login("kc", { returnTo: bad });
      expect(out.location, bad).toBe("/");
    }
  });

  it("replaces a previous session of the browser and logs out", async () => {
    kc.setClaims({ sub: newId(), email: unique(), email_verified: true, name: "Jo" });
    const first = await login("kc");
    const second = await login("kc", { cookie: `${SESSION_COOKIE}=${first.session}` });
    expect((await api("GET", "/api/me", { cookie: first.session as string })).status).toBe(401);

    // Cross-site logout is refused; same-origin logout revokes and clears.
    const foreign = await api("POST", "/api/auth/logout", {
      cookie: second.session as string,
      origin: "https://evil.example",
    });
    expect(foreign.status).toBe(403);
    const res = await fetch(`${base}/api/auth/logout`, {
      method: "POST",
      headers: { cookie: `${SESSION_COOKIE}=${second.session}`, origin: base },
    });
    expect(res.status).toBe(200);
    expect(setCookies(res).get(SESSION_COOKIE)).toContain("Max-Age=0");
    expect((await api("GET", "/api/me", { cookie: second.session as string })).status).toBe(401);
  });

  it("re-sets the session cookie when the sliding expiry moves", async () => {
    const u = await createTestUser(srv.services.sql);
    // Two minutes into the session.
    await srv.services.sql`UPDATE auth_tokens SET last_used_at = now() - interval '2 minutes',
      expires_at = expires_at - interval '2 minutes' WHERE id = ${u.sessionId}`;
    const res = await fetch(`${base}/api/me`, { headers: { cookie: u.cookie } });
    expect(res.status).toBe(200);
    expect(setCookies(res).get(SESSION_COOKIE)).toContain(`${SESSION_COOKIE}=${u.session}`);
    // Within the touch interval nothing moves and no cookie is sent.
    const again = await fetch(`${base}/api/me`, { headers: { cookie: u.cookie } });
    expect(setCookies(again).has(SESSION_COOKIE)).toBe(false);
  });

  it("uses __Host- cookie names on https and ignores the plain session cookie there", async () => {
    const config = srv.services.config;
    const previous = config.publicUrl;
    const publicUrl = "https://docs.example.test";
    config.publicUrl = publicUrl;
    try {
      kc.setClaims({ sub: newId(), email: unique(), email_verified: true, name: "Hana" });
      const start = await fetch(`${base}/api/auth/login/kc`, { redirect: "manual" });
      const startCookie = setCookies(start).get(SECURE_LOGIN_COOKIE) as string;
      expect(startCookie).toBeDefined();
      expect(setCookies(start).has(LOGIN_COOKIE)).toBe(false);
      expect(startCookie).toContain("; Path=/;");
      expect(startCookie).toContain("Secure");
      expect(startCookie).not.toMatch(/domain=/i);
      const atIdp = await fetch(start.headers.get("location") as string, { redirect: "manual" });
      const callback = atIdp.headers.get("location") as string;
      // The plain-http name does not count on https.
      const plain = await fetch(callback, {
        redirect: "manual",
        headers: { cookie: `${LOGIN_COOKIE}=${cookieValue(startCookie)}` },
      });
      expect(plain.headers.get("location")).toContain("loginError=state-mismatch");

      const start2 = await fetch(`${base}/api/auth/login/kc`, { redirect: "manual" });
      const startCookie2 = setCookies(start2).get(SECURE_LOGIN_COOKIE) as string;
      const atIdp2 = await fetch(start2.headers.get("location") as string, { redirect: "manual" });
      const res = await fetch(atIdp2.headers.get("location") as string, {
        redirect: "manual",
        headers: { cookie: `${SECURE_LOGIN_COOKIE}=${cookieValue(startCookie2)}` },
      });
      expect(res.headers.get("location")).toBe("/");
      const cookies = setCookies(res);
      expect(cookies.get(SECURE_LOGIN_COOKIE)).toContain("Max-Age=0");
      const line = cookies.get(SECURE_SESSION_COOKIE) as string;
      expect(line).toMatch(/; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/);
      expect(line).not.toMatch(/domain=/i);
      expect(cookies.has(SESSION_COOKIE)).toBe(false);
      const session = cookieValue(line);

      const me = (cookie: string) => fetch(`${base}/api/me`, { headers: { cookie } });
      expect((await me(`${SECURE_SESSION_COOKIE}=${session}`)).status).toBe(200);
      expect((await me(`${SESSION_COOKIE}=${session}`)).status).toBe(401);
      // A session planted by a sibling subdomain under the plain name (sent first) does not win.
      const attacker = await createTestUser(srv.services.sql);
      const mixed = await me(`${SESSION_COOKIE}=${attacker.session}; ${SECURE_SESSION_COOKIE}=${session}`);
      expect(((await mixed.json()) as Me).name).toBe("Hana");

      const out = await fetch(`${base}/api/auth/logout`, {
        method: "POST",
        headers: { cookie: `${SECURE_SESSION_COOKIE}=${session}`, origin: publicUrl },
      });
      expect(setCookies(out).get(SECURE_SESSION_COOKIE)).toMatch(/Max-Age=0; Secure$/);
      expect((await me(`${SECURE_SESSION_COOKIE}=${session}`)).status).toBe(401);
    } finally {
      config.publicUrl = previous;
    }
  });

  it("takes the email and its verification from the same OIDC response", async () => {
    // Victim account with a verified email.
    const victimEmail = unique();
    kc.setClaims({ sub: newId(), email: victimEmail, email_verified: true, name: "Victim" });
    const victim = await login("kc");
    const victimId = (await api<Me>("GET", "/api/me", { cookie: victim.session as string })).body.id;

    // The ID token names the victim's address without a verification flag (and no name, so userinfo
    // fills in); userinfo verifies a different address.
    const sub = newId();
    kc.setClaims(
      { sub, email: victimEmail },
      { sub, email: unique(), email_verified: true, name: "Mallory" },
    );
    const out = await login("kc");
    expect(out.session).toBeTruthy();
    const me = (await api<Me>("GET", "/api/me", { cookie: out.session as string })).body;
    expect(me.id).not.toBe(victimId);
    expect(me).toMatchObject({ email: victimEmail, emailVerified: false, name: "Mallory" });

    // When userinfo verifies the same address, the flag counts.
    const sub2 = newId();
    const email2 = unique();
    kc.setClaims(
      { sub: sub2, email: email2 },
      { sub: sub2, email: email2, email_verified: true, name: "Nia" },
    );
    const ok = await login("kc");
    const me2 = (await api<Me>("GET", "/api/me", { cookie: ok.session as string })).body;
    expect(me2).toMatchObject({ email: email2, emailVerified: true });
  });

  // ── Realtime connections of ended tokens ──

  /** Joins a doc's realtime room with these headers; resolves once welcomed. */
  async function joinRoom(docId: string, headers: Record<string, string>) {
    const ws = new WebSocket(`${base.replace("http", "ws")}/api/docs/${docId}/ws`, { headers });
    ws.on("error", () => {});
    const closed = new Promise<number>((resolve) => ws.on("close", (code) => resolve(code)));
    const welcomed = new Promise<void>((resolve, reject) => {
      ws.on("message", (d) => {
        if ((JSON.parse(d.toString()) as { type: string }).type === "welcome") resolve();
      });
      void closed.then((code) => reject(new Error(`closed with ${code} before welcome`)));
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    ws.send(JSON.stringify({ type: "hello", clientId: `c-${newId()}`, name: "Tester" }));
    await welcomed;
    return { ws, closed };
  }

  it("closes the realtime connections of logged-out, revoked, replaced and expired tokens", async () => {
    const { sql } = srv.services;
    const u = await createTestUser(sql);
    const doc = await api<UploadReceipt>("POST", "/api/docs", {
      bearer: u.bearer,
      body: { files: [{ path: "index.md", content: "# Live" }] },
    });
    expect(doc.status).toBe(201);
    const id = doc.body.id;
    const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
    const pat = async () =>
      createAuthToken(sql, { userId: u.user.id, kind: "pat", name: "p", expiresAt: null });

    // `sharedoc logout` (bearer).
    const cli = await createAuthToken(sql, { userId: u.user.id, kind: "cli", name: "c", ttlMs: 3_600_000 });
    const cliConn = await joinRoom(id, bearer(cli.token));
    // The account's other connections stay.
    const keeper = await joinRoom(id, u.headers);
    expect((await api("POST", "/api/auth/logout", { bearer: cli.token })).status).toBe(200);
    expect(await cliConn.closed).toBe(WS_CLOSE.locked);

    // Browser logout (cookie).
    const sess = await createAuthToken(sql, { userId: u.user.id, kind: "session", ttlMs: 3_600_000 });
    const sessConn = await joinRoom(id, { cookie: `${SESSION_COOKIE}=${sess.token}`, origin: base });
    const out = await fetch(`${base}/api/auth/logout`, {
      method: "POST",
      headers: { cookie: `${SESSION_COOKIE}=${sess.token}`, origin: base },
    });
    expect(out.status).toBe(200);
    expect(await sessConn.closed).toBe(WS_CLOSE.locked);

    // Revoking one token.
    const one = await pat();
    const oneConn = await joinRoom(id, bearer(one.token));
    expect(
      (await api("DELETE", `/api/me/tokens/${one.row.id}`, { cookie: u.session, origin: base })).status,
    ).toBe(200);
    expect(await oneConn.closed).toBe(WS_CLOSE.locked);

    // Revoking all tokens of a kind.
    const [p2, p3] = [await pat(), await pat()];
    const conns = [await joinRoom(id, bearer(p2!.token)), await joinRoom(id, bearer(p3!.token))];
    expect(
      (
        await api<{ revoked: number }>("DELETE", "/api/me/tokens?kind=pat", {
          cookie: u.session,
          origin: base,
        })
      ).body.revoked,
    ).toBe(2);
    expect(await Promise.all(conns.map((c) => c.closed))).toEqual([WS_CLOSE.locked, WS_CLOSE.locked]);

    // A new login of the browser replaces (and disconnects) its previous session.
    kc.setClaims({ sub: newId(), email: unique(), email_verified: true, name: "Olu" });
    const first = await login("kc");
    const firstConn = await joinRoom(id, { cookie: `${SESSION_COOKIE}=${first.session}`, origin: base });
    await login("kc", { cookie: `${SESSION_COOKIE}=${first.session}` });
    expect(await firstConn.closed).toBe(WS_CLOSE.locked);

    // The sweeper drops an expired session and its connections.
    const short = await createAuthToken(sql, { userId: u.user.id, kind: "session", ttlMs: 3_600_000 });
    const shortConn = await joinRoom(id, { cookie: `${SESSION_COOKIE}=${short.token}`, origin: base });
    await sql`UPDATE auth_tokens SET expires_at = now() - interval '1 second' WHERE id = ${short.row.id}`;
    await deleteExpiredAuth(srv.services);
    expect(await shortConn.closed).toBe(WS_CLOSE.locked);

    expect(keeper.ws.readyState).toBe(WebSocket.OPEN);
    keeper.ws.close();
  });

  // ── Device flow ──

  async function startDevice(name = "laptop") {
    const res = await api<DeviceStartResponse>("POST", "/api/auth/device", { body: { deviceName: name } });
    expect(res.status).toBe(200);
    return res.body;
  }
  const poll = (deviceCode: string) =>
    api<DeviceTokenResponse>("POST", "/api/auth/device/token", { body: { deviceCode } });
  /** Lets the next poll through the interval check. */
  const rewindPoll = (deviceCode: string) =>
    srv.services.sql`UPDATE device_codes SET last_polled_at = now() - interval '1 minute'
                     WHERE device_code_hash = ${hashDeviceCode(deviceCode)}`;

  it("runs the device flow: pending, slow-down, approve, single use", async () => {
    const u = await createTestUser(srv.services.sql, { name: "Kim" });
    const start = await startDevice("kim-laptop");
    expect(start.userCode).toMatch(/^[A-Z]{4}-[A-Z]{4}$/);
    expect(start.verificationUrl).toBe(`${base}/activate`);
    expect(start.verificationUrlComplete).toBe(`${base}/activate?code=${start.userCode}`);
    expect(start).toMatchObject({ interval: 5, expiresIn: 600 });
    // Only the hash is stored.
    const stored = await srv.services
      .sql`SELECT 1 FROM device_codes WHERE device_code_hash = ${start.deviceCode}`;
    expect(stored.length).toBe(0);

    expect((await poll(start.deviceCode)).body).toEqual({ status: "authorization-pending" });
    expect((await poll(start.deviceCode)).body).toEqual({ status: "slow-down" });

    // The approval page needs a browser session (not a bearer token) and shows device and address.
    expect((await api("GET", `/api/auth/device/${start.userCode}`, { bearer: u.bearer })).status).toBe(401);
    const info = await api<DeviceApprovalInfo>(
      "GET",
      `/api/auth/device/${start.userCode.toLowerCase().replace("-", "")}`,
      {
        cookie: u.session,
      },
    );
    expect(info.status).toBe(200);
    expect(info.body).toMatchObject({ userCode: start.userCode, deviceName: "kim-laptop" });
    expect(info.body.clientIp).toBeTruthy();

    // Approving needs an allowed Origin with the cookie.
    const foreign = await api("POST", `/api/auth/device/${start.userCode}/approve`, {
      cookie: u.session,
      origin: "https://evil.example",
    });
    expect(foreign.status).toBe(401);
    const ok = await api("POST", `/api/auth/device/${start.userCode}/approve`, {
      cookie: u.session,
      origin: base,
    });
    expect(ok.body).toEqual({ ok: true, status: "approved" });
    expect(
      (await api("POST", `/api/auth/device/${start.userCode}/deny`, { cookie: u.session, origin: base }))
        .status,
    ).toBe(404);

    await rewindPoll(start.deviceCode);
    const done = await poll(start.deviceCode);
    expect(done.body.status).toBe("approved");
    const token = (done.body as { token: string }).token;
    expect(token).toMatch(CLI_TOKEN_RE);
    expect((done.body as { user: { id: string } }).user.id).toBe(u.user.id);
    const me = await api<Me>("GET", "/api/me", { bearer: token });
    expect(me.body.id).toBe(u.user.id);
    const list = await api<TokenListResponse>("GET", "/api/me/tokens", { bearer: token });
    expect(list.body.tokens.find((t) => t.current)).toMatchObject({ kind: "cli", name: "kim-laptop" });

    // Single use.
    await rewindPoll(start.deviceCode);
    expect((await poll(start.deviceCode)).body).toEqual({ status: "expired" });
    expect((await api("GET", `/api/auth/device/${start.userCode}`, { cookie: u.session })).status).toBe(404);

    // `sharedoc logout` revokes the bearer token.
    expect((await api("POST", "/api/auth/logout", { bearer: token })).status).toBe(200);
    expect((await api("GET", "/api/me", { bearer: token })).status).toBe(401);
  });

  it("keeps an approved device code when the token cannot be created, so the next poll gets it", async () => {
    const { sql } = srv.services;
    const u = await createTestUser(sql);
    const deviceName = `flaky-${newId()}`;
    const start = await startDevice(deviceName);
    const ok = await api("POST", `/api/auth/device/${start.userCode}/approve`, {
      cookie: u.session,
      origin: base,
    });
    expect(ok.status).toBe(200);
    // Make the CLI token insert for this device fail once (a database hiccup).
    const fn = `fail_token_${newId()}`;
    await sql.unsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.name = '${deviceName}' THEN RAISE EXCEPTION 'insert failed'; END IF; RETURN NEW; END $$`);
    await sql.unsafe(
      `CREATE TRIGGER ${fn} BEFORE INSERT ON auth_tokens FOR EACH ROW EXECUTE FUNCTION ${fn}()`,
    );
    try {
      await rewindPoll(start.deviceCode);
      expect((await poll(start.deviceCode)).status).toBe(500);
    } finally {
      await sql.unsafe(`DROP TRIGGER ${fn} ON auth_tokens`);
      await sql.unsafe(`DROP FUNCTION ${fn}()`);
    }
    await rewindPoll(start.deviceCode);
    const done = await poll(start.deviceCode);
    expect(done.body.status).toBe("approved");
    expect((done.body as { token: string }).token).toMatch(CLI_TOKEN_RE);
    await rewindPoll(start.deviceCode);
    expect((await poll(start.deviceCode)).body).toEqual({ status: "expired" });
  });

  it("denies and expires device codes", async () => {
    const u = await createTestUser(srv.services.sql);
    const denied = await startDevice();
    const res = await api("POST", `/api/auth/device/${denied.userCode}/deny`, {
      cookie: u.session,
      origin: base,
    });
    expect(res.body).toEqual({ ok: true, status: "denied" });
    expect((await poll(denied.deviceCode)).body).toEqual({ status: "denied" });

    const old = await startDevice();
    await srv.services.sql`UPDATE device_codes SET expires_at = now() - interval '1 second'
                           WHERE device_code_hash = ${hashDeviceCode(old.deviceCode)}`;
    expect((await poll(old.deviceCode)).body).toEqual({ status: "expired" });
    expect(
      (await api("POST", `/api/auth/device/${old.userCode}/approve`, { cookie: u.session, origin: base }))
        .status,
    ).toBe(404);
    expect((await poll("not-a-real-code")).body).toEqual({ status: "expired" });
    expect((await api("GET", "/api/auth/device/XXXX", { cookie: u.session })).status).toBe(404);
  });

  // ── Tokens ──

  it("creates, lists and revokes personal access tokens", async () => {
    const u = await createTestUser(srv.services.sql);
    const created = await api<CreateTokenResponse>("POST", "/api/me/tokens", {
      cookie: u.session,
      origin: base,
      body: { name: "CI", expiresIn: "90d" },
    });
    expect(created.status).toBe(201);
    expect(created.body.token).toMatch(PAT_TOKEN_RE);
    expect(created.body.info).toMatchObject({ kind: "pat", name: "CI", current: false });
    expect(Date.parse(created.body.info.expiresAt as string)).toBeGreaterThan(Date.now() + 89 * 86_400_000);
    const never = await api<CreateTokenResponse>("POST", "/api/me/tokens", {
      bearer: created.body.token,
      body: { name: "agent" },
    });
    expect(never.body.info.expiresAt).toBeNull();
    expect((await api("POST", "/api/me/tokens", { cookie: u.session, body: { name: "" } })).status).toBe(400);
    expect(
      (await api("POST", "/api/me/tokens", { cookie: u.session, body: { name: "x", expiresIn: "soon" } }))
        .status,
    ).toBe(400);

    const list = await api<TokenListResponse>("GET", "/api/me/tokens", { bearer: created.body.token });
    expect(list.body.tokens.map((t) => t.kind).sort()).toEqual(["cli", "pat", "pat", "session"]);
    expect(list.body.tokens.find((t) => t.current)?.id).toBe(created.body.info.id);
    // Token values are never listed.
    expect(JSON.stringify(list.body)).not.toContain(created.body.token);

    const del = await api("DELETE", `/api/me/tokens/${never.body.info.id}`, {
      cookie: u.session,
      origin: base,
    });
    expect(del.body).toEqual({ ok: true, id: never.body.info.id, revoked: true });
    expect(
      (await api("DELETE", `/api/me/tokens/${never.body.info.id}`, { cookie: u.session, origin: base }))
        .status,
    ).toBe(404);
    expect((await api("GET", "/api/me", { bearer: never.body.token })).status).toBe(401);
    // Someone else's token is not found.
    const other = await createTestUser(srv.services.sql);
    expect(
      (await api("DELETE", `/api/me/tokens/${other.bearerId}`, { cookie: u.session, origin: base })).status,
    ).toBe(404);

    // Revoke all PATs except the current one, then everything else.
    const pats = await api<{ revoked: number }>("DELETE", "/api/me/tokens?kind=pat", {
      cookie: u.session,
      origin: base,
    });
    expect(pats.body.revoked).toBe(1);
    expect(
      (await api("DELETE", "/api/me/tokens?kind=bogus", { cookie: u.session, origin: base })).status,
    ).toBe(400);
    const rest = await api<{ revoked: number }>("DELETE", "/api/me/tokens", {
      cookie: u.session,
      origin: base,
    });
    expect(rest.body.revoked).toBe(1); // the cli token
    expect((await api("GET", "/api/me", { cookie: u.session })).status).toBe(200);

    // Revoking the current session logs out and clears the cookie.
    const res = await fetch(`${base}/api/me/tokens/${u.sessionId}`, {
      method: "DELETE",
      headers: { cookie: u.cookie, origin: base },
    });
    expect(res.status).toBe(200);
    expect(setCookies(res).get(SESSION_COOKIE)).toContain("Max-Age=0");
  });

  it("needs a login for account endpoints", async () => {
    expect((await api("GET", "/api/me")).status).toBe(401);
    const bad = await api<{ error: string }>("GET", "/api/me", { bearer: `sdp_${"x".repeat(43)}` });
    expect(bad.status).toBe(401);
    expect(bad.body.error).toBe("invalid-token");
  });

  // ── Account deletion ──

  it("deletes the account, its solely owned docs and their objects, and keeps co-owned docs and comments", async () => {
    const { sql, storage } = srv.services;
    kc.setClaims({ sub: newId(), email: unique(), email_verified: true, name: "Leo", picture: kc.pngUrl });
    const out = await login("kc");
    const me = (await api<Me>("GET", "/api/me", { cookie: out.session as string })).body;
    const co = await createTestUser(sql);
    const solo = newId();
    const shared = newId();
    for (const id of [solo, shared]) {
      await sql`INSERT INTO docs (id, edit_token_hash, current_version) VALUES (${id}, ${sha256Hex(newId())}, 1)`;
      await storage.put(`docs/${id}/v1/pages/index.html`, "<p>x</p>", "text/html");
    }
    await sql`INSERT INTO doc_members (doc_id, user_id, role) VALUES
      (${solo}, ${me.id}, 'owner'), (${shared}, ${me.id}, 'owner'), (${shared}, ${co.user.id}, 'owner')`;
    const commentId = newId();
    await sql`INSERT INTO comments (id, doc_id, body, author_id, author_name, author_kind, anchor_status, version, author_user_id)
              VALUES (${commentId}, ${shared}, 'hi', 'client-1', 'Leo', 'human', 'ok', 1, ${me.id})`;
    const avatarKey = (await sql`SELECT avatar_key FROM users WHERE id = ${me.id}`)[0]?.avatar_key as string;
    expect(avatarKey).toBeTruthy();

    const res = await fetch(`${base}/api/me`, {
      method: "DELETE",
      headers: { cookie: `${SESSION_COOKIE}=${out.session}`, origin: base },
    });
    expect(res.status).toBe(200);
    expect((await res.json()) as DeleteMeResponse).toEqual({ ok: true, deletedDocs: 1 });
    expect(setCookies(res).get(SESSION_COOKIE)).toContain("Max-Age=0");

    expect((await sql`SELECT 1 FROM users WHERE id = ${me.id}`).length).toBe(0);
    expect((await sql`SELECT 1 FROM auth_tokens WHERE user_id = ${me.id}`).length).toBe(0);
    expect((await sql`SELECT 1 FROM docs WHERE id = ${solo}`).length).toBe(0);
    expect(await storage.get(`docs/${solo}/v1/pages/index.html`)).toBeNull();
    expect((await sql`SELECT 1 FROM docs WHERE id = ${shared}`).length).toBe(1);
    expect(await storage.get(`docs/${shared}/v1/pages/index.html`)).toBe("<p>x</p>");
    const members = await sql`SELECT user_id FROM doc_members WHERE doc_id = ${shared}`;
    expect(members.map((m) => m.user_id)).toEqual([co.user.id]);
    const comment = await sql`SELECT author_name, author_user_id FROM comments WHERE id = ${commentId}`;
    expect(comment[0]).toMatchObject({ author_name: "Leo", author_user_id: null });
    expect(await storage.getBytes(avatarKey)).toBeNull();
    expect((await api("GET", "/api/me", { cookie: out.session as string })).status).toBe(401);

    await sql`DELETE FROM docs WHERE id = ${shared}`;
  });

  // ── Login off ──

  it("answers 404 on every account endpoint while login is off", async () => {
    const u = await createTestUser(srv.services.sql);
    srv.services.config.auth = null;
    try {
      const routes: [string, string][] = [
        ["GET", "/api/auth/login/kc"],
        ["GET", "/api/auth/callback/kc?code=x&state=y"],
        ["POST", "/api/auth/logout"],
        ["POST", "/api/auth/device"],
        ["POST", "/api/auth/device/token"],
        ["GET", "/api/auth/device/BCDF-GHJK"],
        ["POST", "/api/auth/device/BCDF-GHJK/approve"],
        ["POST", "/api/auth/device/BCDF-GHJK/deny"],
        ["GET", "/api/me"],
        ["DELETE", "/api/me"],
        ["GET", "/api/me/tokens"],
        ["POST", "/api/me/tokens"],
        ["DELETE", "/api/me/tokens"],
        ["DELETE", "/api/me/tokens/abc"],
        ["GET", `/api/users/${u.user.id}/avatar`],
      ];
      for (const [method, path] of routes) {
        const res = await fetch(base + path, {
          method,
          redirect: "manual",
          headers: {
            cookie: u.cookie,
            authorization: `Bearer ${u.bearer}`,
            "content-type": "application/json",
          },
          body: method === "GET" ? undefined : "{}",
        });
        expect(res.status, `${method} ${path}`).toBe(404);
      }
      const about = await api<{ auth: unknown }>("GET", "/api/about");
      expect(about.body.auth).toBeNull();
    } finally {
      srv.services.config.auth = auth;
    }
  });
});
