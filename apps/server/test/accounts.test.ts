/**
 * Account primitives against the dev Postgres (skipped when unreachable; `pnpm infra`).
 */
import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { connect as tcpConnect } from "node:net";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CLI_TOKEN_RE,
  PAT_TOKEN_RE,
  SECURE_SESSION_COOKIE,
  SESSION_TOKEN_RE,
  WS_CLOSE,
  isSafeReturnTo,
  normalizeUserCode,
} from "@sharedoc/shared";
import {
  TOKEN_TOUCH_INTERVAL_MS,
  applyPendingInvites,
  createAuthToken,
  deleteExpiredAuth,
  findOrCreateUser,
  listAuthTokens,
  lookupAuthToken,
  renewalIntervalMs,
  resolvePrincipal,
  resolveUpgradePrincipal,
  revokeAllAuthTokens,
  revokeAuthToken,
  revokeRawToken,
  toUser,
  type TokenConnections,
} from "../src/accounts.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { connect, migrate, type Sql } from "../src/db.ts";
import { HttpError } from "../src/errors.ts";
import { principalFor, requireAuthEnabled, requirePrincipal, type AppEnv } from "../src/http.ts";
import { newId, sha256Hex } from "../src/ids.ts";
import { deleteAccount } from "../src/routes/me.ts";
import type { Services } from "../src/services.ts";
import { TEST_AUTHORITY, createTestUser, withAuth } from "./helpers/auth.ts";

const ISSUER = TEST_AUTHORITY;

/** Stands in for the realtime hub: records `closeTokens` calls. */
function recordingHub(): TokenConnections & { calls: { ids: string[]; code: number }[] } {
  const calls: { ids: string[]; code: number }[] = [];
  return {
    calls,
    closeTokens: (ids, code) => {
      calls.push({ ids, code });
    },
  };
}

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

const infra = await reachable(54329);
if (!infra) console.warn("[accounts] Postgres not reachable — run `pnpm infra`. Skipping.");

describe("shared account helpers", () => {
  it("normalises user codes and checks returnTo", () => {
    expect(normalizeUserCode("wdjb mjht")).toBe("WDJB-MJHT");
    expect(normalizeUserCode("WDJB-MJHT")).toBe("WDJB-MJHT");
    expect(normalizeUserCode("ABCD-EFGH")).toBeNull(); // vowels are not in the alphabet
    expect(normalizeUserCode("WDJB")).toBeNull();
    expect(isSafeReturnTo("/d/abc?x=1#y")).toBe(true);
    for (const bad of ["", "d/abc", "//evil.example", "/\\evil.example", "https://evil.example", "/a\nb"])
      expect(isSafeReturnTo(bad), bad).toBe(false);
  });
});

describe.skipIf(!infra)("accounts (Postgres)", () => {
  let sql: Sql;
  let config: Config;
  const email = () => `${randomUUID()}@Example.test`;

  beforeAll(async () => {
    config = withAuth({ ...loadConfig(), publicUrl: "http://localhost:4747" });
    sql = connect(config.databaseUrl);
    await migrate(sql);
  });
  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });

  it("migrations are idempotent and backfill last activity", async () => {
    await migrate(sql);
    const id = newId();
    // A doc as the pre-accounts code inserts it gets the defaults.
    await sql`INSERT INTO docs (id, edit_token_hash, current_version) VALUES (${id}, 'x', 1)`;
    const [row] = await sql<
      {
        link_mode: string;
        last_activity_at: Date | null;
        last_activity_kind: string;
        last_comment_seq: string;
      }[]
    >`SELECT link_mode, last_activity_at, last_activity_kind, last_comment_seq FROM docs WHERE id = ${id}`;
    expect(row).toMatchObject({ link_mode: "link", last_activity_kind: "created", last_comment_seq: "0" });
    expect(row?.last_activity_at).toBeInstanceOf(Date);
    const [hook] = await sql<{ via_edit_token: boolean }[]>`
      INSERT INTO webhooks (id, doc_id, url, events) VALUES (${newId()}, ${id}, 'https://x.example', '{}')
      RETURNING via_edit_token`;
    expect(hook?.via_edit_token).toBe(true);
    // A doc from before the migration (no activity yet) is backfilled from its newest comment.
    await sql`INSERT INTO comments (id, doc_id, body, author_id, author_name, author_kind, anchor_status, version,
                created_at) VALUES (${newId()}, ${id}, 'hi', 'client-01', 'Ana', 'human', 'none', 1,
                now() + interval '1 minute')`;
    await sql`UPDATE docs SET last_activity_at = NULL, last_activity_kind = NULL, last_comment_seq = NULL
              WHERE id = ${id}`;
    await migrate(sql);
    const [filled] = await sql<
      { last_activity_kind: string; last_activity_by: string; last_comment_seq: string }[]
    >`
      SELECT last_activity_kind, last_activity_by, last_comment_seq FROM docs WHERE id = ${id}`;
    expect(filled).toMatchObject({ last_activity_kind: "comment", last_activity_by: "Ana" });
    expect(Number(filled?.last_comment_seq)).toBeGreaterThan(0);
    await sql`DELETE FROM docs WHERE id = ${id}`;
  });

  it("finds or creates users by identity and merges by verified email", async () => {
    const mail = email();
    const a = await findOrCreateUser(sql, {
      provider: "kc",
      authority: ISSUER,
      subject: randomUUID(),
      email: mail,
      emailVerified: true,
      name: "  Ana   Example ",
    });
    expect(a).toMatchObject({ created: true, merged: false });
    expect(a.user).toMatchObject({ name: "Ana Example", email: mail, emailVerified: true });
    expect(a.user.lastLoginAt).toBeInstanceOf(Date);

    // Same verified email (other case) from another provider: same account.
    const githubSub = randomUUID();
    const b = await findOrCreateUser(sql, {
      provider: "gh",
      authority: ISSUER,
      subject: githubSub,
      email: mail.toUpperCase(),
      emailVerified: true,
      name: "Ana E.",
    });
    expect(b).toMatchObject({ created: false, merged: true });
    expect(b.user.id).toBe(a.user.id);
    expect(b.user.name).toBe("Ana E.");

    // Known identity: refresh, no merge.
    const again = await findOrCreateUser(sql, {
      provider: "gh",
      authority: ISSUER,
      subject: githubSub,
      email: mail,
      emailVerified: true,
      name: "Ana",
    });
    expect(again).toMatchObject({ created: false, merged: false });
    expect(again.user).toMatchObject({ id: a.user.id, name: "Ana" });

    // Unverified email never merges.
    const c = await findOrCreateUser(sql, {
      provider: "other",
      authority: ISSUER,
      subject: randomUUID(),
      email: mail,
      emailVerified: false,
      name: null,
    });
    expect(c.created).toBe(true);
    expect(c.user.id).not.toBe(a.user.id);
    expect(c.user).toMatchObject({ emailVerified: false, name: mail.split("@")[0] });

    // A known identity whose new verified email belongs to another account keeps its old email.
    const d = await findOrCreateUser(sql, {
      provider: "other",
      authority: ISSUER,
      subject: randomUUID(),
      email: null,
      emailVerified: false,
      name: "No Mail",
    });
    expect(d.user.email).toBeNull();
    const [ident] = await sql<{ provider: string; subject: string }[]>`
      SELECT provider, subject FROM user_identities WHERE user_id = ${d.user.id}`;
    const e = await findOrCreateUser(sql, {
      provider: ident!.provider,
      authority: ISSUER,
      subject: ident!.subject,
      email: mail,
      emailVerified: true,
      name: "No Mail",
    });
    expect(e.user).toMatchObject({ id: d.user.id, email: null, emailVerified: false });

    // Concurrent first logins with the same verified email end in one account.
    const shared = email();
    const results = await Promise.all(
      [1, 2, 3].map((i) =>
        findOrCreateUser(sql, {
          provider: `p${i}`,
          authority: ISSUER,
          subject: randomUUID(),
          email: shared,
          emailVerified: true,
          name: "Racer",
        }),
      ),
    );
    expect(new Set(results.map((r) => r.user.id)).size).toBe(1);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(toUser(results[0]!.user)).toEqual({
      id: results[0]!.user.id,
      name: "Racer",
      avatarUrl: null,
      email: shared,
      emailVerified: true,
    });
  });

  it("creates, looks up, slides, lists and revokes tokens", async () => {
    const { user } = await createTestUser(sql);
    const ttl = 3_600_000;
    const session = await createAuthToken(sql, {
      userId: user.id,
      kind: "session",
      name: "Firefox",
      ttlMs: ttl,
    });
    const cli = await createAuthToken(sql, { userId: user.id, kind: "cli", name: "laptop", ttlMs: ttl });
    const pat = await createAuthToken(sql, { userId: user.id, kind: "pat", name: "CI", expiresAt: null });
    expect(session.token).toMatch(SESSION_TOKEN_RE);
    expect(cli.token).toMatch(CLI_TOKEN_RE);
    expect(pat.token).toMatch(PAT_TOKEN_RE);
    const [stored] = await sql<
      { token_hash: string }[]
    >`SELECT token_hash FROM auth_tokens WHERE id = ${pat.row.id}`;
    expect(stored?.token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored?.token_hash).not.toContain(pat.token);

    const found = await lookupAuthToken(sql, cli.token, { sessionTtlMs: 7 * ttl });
    expect(found?.user.id).toBe(user.id);
    expect(found?.token.kind).toBe("cli");
    // Sliding: the first use moves the expiry to now + sessionTtl.
    expect(found!.token.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 6 * ttl);
    // Less than the renewal interval (a minute) of its lifetime used: no further write.
    await sql`UPDATE auth_tokens SET expires_at = now() + ${7 * ttl - 30_000} * interval '1 millisecond'
              WHERE id = ${cli.row.id}`;
    const again = await lookupAuthToken(sql, cli.token, { sessionTtlMs: 7 * ttl });
    expect(again!.renewed).toBe(false);
    expect(again!.token.expiresAt!.getTime()).toBeLessThan(Date.now() + 7 * ttl - 20_000);
    // Once more of its lifetime is used, it slides again; last_used_at keeps its own once-a-minute throttle.
    await sql`UPDATE auth_tokens SET expires_at = now() + interval '1 hour' WHERE id = ${cli.row.id}`;
    const slid = await lookupAuthToken(sql, cli.token, { sessionTtlMs: 7 * ttl });
    expect(slid!.renewed).toBe(true);
    expect(slid!.token.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 6 * ttl);
    expect(slid!.token.lastUsedAt).toEqual(found!.token.lastUsedAt);
    // After the touch interval last_used_at moves.
    await sql`UPDATE auth_tokens SET last_used_at = now() - ${TOKEN_TOUCH_INTERVAL_MS + 1000} * interval '1 millisecond'
              WHERE id = ${cli.row.id}`;
    const touched = await lookupAuthToken(sql, cli.token, { sessionTtlMs: 7 * ttl });
    expect(touched!.token.lastUsedAt!.getTime()).toBeGreaterThan(Date.now() - 10_000);
    // PATs never slide.
    expect((await lookupAuthToken(sql, pat.token, { sessionTtlMs: ttl }))!.token.expiresAt).toBeNull();

    // Wrong prefix for the stored kind, unknown and expired tokens.
    expect(await lookupAuthToken(sql, `sdp_${cli.token.slice(4)}`, { sessionTtlMs: ttl })).toBeNull();
    expect(
      await lookupAuthToken(sql, "sdu_unknownunknownunknownunknownunknown", { sessionTtlMs: ttl }),
    ).toBeNull();
    const expired = await createAuthToken(sql, {
      userId: user.id,
      kind: "pat",
      name: "old",
      expiresAt: new Date(Date.now() - 1000),
    });
    expect(await lookupAuthToken(sql, expired.token, { sessionTtlMs: ttl })).toBeNull();
    const hub = recordingHub();
    expect(await deleteExpiredAuth({ sql, hub })).toBeGreaterThanOrEqual(1);
    // The sweeper also ends the live connections of the expired tokens (clients re-authenticate).
    expect(hub.calls).toHaveLength(1);
    expect(hub.calls[0]).toMatchObject({ code: WS_CLOSE.locked });
    expect(hub.calls[0]!.ids).toContain(expired.row.id);

    const listed = await listAuthTokens(sql, user.id);
    expect(listed.map((t) => t.id)).toEqual(expect.arrayContaining([session.row.id, cli.row.id, pat.row.id]));
    expect(listed.map((t) => t.id)).not.toContain(expired.row.id);

    const other = await createTestUser(sql);
    expect(await revokeAuthToken(sql, other.user.id, pat.row.id)).toBe(false);
    expect(await revokeAuthToken(sql, user.id, pat.row.id)).toBe(true);
    expect(await lookupAuthToken(sql, pat.token, { sessionTtlMs: ttl })).toBeNull();
    expect(await revokeRawToken(sql, session.token)).toBe(session.row.id);
    expect(await revokeRawToken(sql, session.token)).toBeNull();
    const all = await revokeAllAuthTokens(sql, user.id, { exceptId: cli.row.id });
    expect(all.length).toBeGreaterThanOrEqual(1);
    expect(all).not.toContain(cli.row.id);
    expect((await listAuthTokens(sql, user.id)).map((t) => t.id)).toEqual([cli.row.id]);
    // The other user's tokens are untouched.
    expect(await lookupAuthToken(sql, other.bearer, { sessionTtlMs: ttl })).not.toBeNull();
  });

  it("resolves the principal from a bearer token or the session cookie", async () => {
    const u = await createTestUser(sql, { name: "Principal" });
    const deps = { sql, config };
    const req = (headers: Record<string, string>, cookieAllowed = true) => ({
      header: (n: string) => headers[n.toLowerCase()],
      cookieAllowed,
    });
    expect((await resolvePrincipal(deps, req(u.headers)))?.tokenKind).toBe("cli");
    const viaCookie = await resolvePrincipal(deps, req({ cookie: `a=b; ${u.cookie}` }));
    expect(viaCookie).toMatchObject({ tokenId: u.sessionId, tokenKind: "session", user: { id: u.user.id } });
    // Cookie under a foreign Origin, session token as bearer, CLI token as cookie, garbage: nothing.
    expect(await resolvePrincipal(deps, req({ cookie: u.cookie }, false))).toBeNull();
    expect(await resolvePrincipal(deps, req({ authorization: `Bearer ${u.session}` }))).toBeNull();
    expect(await resolvePrincipal(deps, req({ cookie: `sd_session=${u.bearer}` }))).toBeNull();
    expect(await resolvePrincipal(deps, req({ authorization: "Basic abc" }))).toBeNull();
    // An invalid bearer does not fall back to the cookie.
    expect(
      await resolvePrincipal(
        deps,
        req({ authorization: "Bearer sdu_nopenopenopenopenopenopenopenope1", cookie: u.cookie }),
      ),
    ).toBeNull();
    // Login off: never a principal.
    expect(
      await resolvePrincipal({ sql, config: { auth: null, publicUrl: config.publicUrl } }, req(u.headers)),
    ).toBeNull();

    // WebSocket upgrades: the cookie needs an allowed Origin, bearer tokens always count.
    const upgrade = (headers: Record<string, string>) => ({ headers }) as unknown as IncomingMessage;
    expect(await resolveUpgradePrincipal(deps, upgrade({ cookie: u.cookie }))).toBeNull();
    expect(
      await resolveUpgradePrincipal(deps, upgrade({ cookie: u.cookie, origin: "https://evil.example" })),
    ).toBeNull();
    expect(
      (await resolveUpgradePrincipal(deps, upgrade({ cookie: u.cookie, origin: "http://localhost:4747" })))
        ?.user.id,
    ).toBe(u.user.id);
    expect((await resolveUpgradePrincipal(deps, upgrade(u.headers)))?.user.id).toBe(u.user.id);
  });

  it("exposes the principal to route handlers", async () => {
    const u = await createTestUser(sql, { bearerKind: "pat" });
    const build = (cfg: Config) => {
      const app = new Hono<AppEnv>();
      const services = { config: cfg, sql } as unknown as Services;
      app.use("*", async (c, next) => {
        c.set("services", services);
        await next();
      });
      app.all("/who", async (c) => {
        const first = principalFor(c);
        expect(principalFor(c)).toBe(first); // memoised per request
        return c.json({ id: (await first)?.user.id ?? null });
      });
      app.all("/me", async (c) => {
        requireAuthEnabled(c);
        const p = await requirePrincipal(c);
        return c.json({ id: p.user.id, kind: p.tokenKind });
      });
      app.onError((err, c) =>
        err instanceof HttpError
          ? c.json(err.toJSON(), err.status as 401)
          : c.json({ error: String(err) }, 500),
      );
      return app;
    };
    const app = build(config);
    const json = async (res: Response | Promise<Response>) => {
      const r = await res;
      return { status: r.status, body: (await r.json()) as Record<string, unknown> };
    };
    expect(await json(app.request("/who"))).toEqual({ status: 200, body: { id: null } });
    expect(await json(app.request("/who", { headers: u.headers }))).toMatchObject({
      body: { id: u.user.id },
    });
    expect(await json(app.request("/me", { headers: u.headers }))).toEqual({
      status: 200,
      body: { id: u.user.id, kind: "pat" },
    });
    // State-changing request with the session cookie: allowed Origin yes, foreign Origin no.
    const post = (origin: string) =>
      app.request("/me", { method: "POST", headers: { cookie: u.cookie, origin } });
    expect((await json(post("http://localhost:4747"))).status).toBe(200);
    expect(await json(post("https://evil.example"))).toMatchObject({
      status: 401,
      body: { error: "login-required" },
    });
    expect(
      await json(
        app.request("/me", { headers: { authorization: "Bearer sdp_revokedrevokedrevokedrevoked12" } }),
      ),
    ).toMatchObject({ status: 401, body: { error: "invalid-token" } });
    // Login off: account routes are 404, principals are null.
    const off = build({ ...config, auth: null });
    expect((await json(off.request("/me", { headers: u.headers }))).status).toBe(404);
    expect((await json(off.request("/who", { headers: u.headers }))).body).toEqual({ id: null });
  });

  it("applies pending invites for the verified email at login", async () => {
    const docId = newId();
    const owner = await createTestUser(sql);
    await sql`INSERT INTO docs (id, edit_token_hash, current_version) VALUES (${docId}, 'x', 1)`;
    const mail = email();
    await sql`INSERT INTO doc_invites (doc_id, email, role, granted_by)
              VALUES (${docId}, ${mail.toLowerCase()}, 'editor', ${owner.user.id})`;
    // Unverified: nothing applies.
    const unverified = await createTestUser(sql, { email: mail, emailVerified: false });
    expect(await applyPendingInvites(sql, unverified.user)).toBe(0);
    const invitee = await createTestUser(sql, { email: mail.toUpperCase() });
    await sql`INSERT INTO access_requests (doc_id, user_id) VALUES (${docId}, ${invitee.user.id})`;
    expect(await applyPendingInvites(sql, invitee.user)).toBe(1);
    const members = await sql<{ user_id: string; role: string; granted_by: string }[]>`
      SELECT user_id, role, granted_by FROM doc_members WHERE doc_id = ${docId}`;
    expect(members).toEqual([{ user_id: invitee.user.id, role: "editor", granted_by: owner.user.id }]);
    expect(await sql`SELECT 1 FROM doc_invites WHERE doc_id = ${docId}`).toHaveLength(0);
    expect(await sql`SELECT 1 FROM access_requests WHERE doc_id = ${docId}`).toHaveLength(0);
    // A lower invite never downgrades.
    await sql`INSERT INTO doc_invites (doc_id, email, role) VALUES (${docId}, ${mail.toLowerCase()}, 'viewer')`;
    expect(await applyPendingInvites(sql, invitee.user)).toBe(1);
    const [m] = await sql<{ role: string }[]>`SELECT role FROM doc_members WHERE doc_id = ${docId}`;
    expect(m?.role).toBe("editor");
    // Deleting the doc cascades to memberships.
    await sql`DELETE FROM docs WHERE id = ${docId}`;
    expect(await sql`SELECT 1 FROM doc_members WHERE doc_id = ${docId}`).toHaveLength(0);
  });
  it("slides short session lifetimes (AUTH_SESSION_TTL=30s) within the touch interval", async () => {
    const { user } = await createTestUser(sql);
    const ttl = 30_000;
    expect(renewalIntervalMs(ttl)).toBe(15_000);
    expect(renewalIntervalMs(30 * 86_400_000)).toBe(TOKEN_TOUCH_INTERVAL_MS);
    const s = await createAuthToken(sql, { userId: user.id, kind: "session", name: "short", ttlMs: ttl });
    const first = await lookupAuthToken(sql, s.token, { sessionTtlMs: ttl });
    expect(first?.renewed).toBe(false);
    // 20 seconds later: 10 s left, last used 20 s ago (inside the 60 s last_used_at throttle).
    await sql`UPDATE auth_tokens SET expires_at = now() + interval '10 seconds',
              last_used_at = now() - interval '20 seconds' WHERE id = ${s.row.id}`;
    const later = await lookupAuthToken(sql, s.token, { sessionTtlMs: ttl });
    expect(later?.renewed).toBe(true);
    expect(later!.token.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 25_000);
    // last_used_at keeps its own throttle.
    expect(later!.token.lastUsedAt!.getTime()).toBeLessThan(Date.now() - 15_000);
  });

  it("reads only the __Host- session cookie on https", async () => {
    const victim = await createTestUser(sql);
    const attacker = await createTestUser(sql);
    const https = { ...config, publicUrl: "https://docs.example.test", allowedOrigins: [] };
    const deps = { sql, config: https };
    const req = (cookie: string) => ({
      header: (n: string) => (n === "cookie" ? cookie : undefined),
      cookieAllowed: true,
    });
    const host = `${SECURE_SESSION_COOKIE}=${victim.session}`;
    expect((await resolvePrincipal(deps, req(host)))?.user.id).toBe(victim.user.id);
    // A sibling subdomain can set `sd_session` for the parent domain (on a more specific path, so it
    // comes first); on https that name is not read at all.
    expect((await resolvePrincipal(deps, req(`sd_session=${attacker.session}; ${host}`)))?.user.id).toBe(
      victim.user.id,
    );
    expect(await resolvePrincipal(deps, req(`sd_session=${attacker.session}`))).toBeNull();
    // WebSocket upgrades use the same name.
    const upgrade = (headers: Record<string, string>) => ({ headers }) as unknown as IncomingMessage;
    expect(
      (
        await resolveUpgradePrincipal(
          deps,
          upgrade({ cookie: `sd_session=${attacker.session}; ${host}`, origin: "https://docs.example.test" }),
        )
      )?.user.id,
    ).toBe(victim.user.id);
    expect(
      await resolveUpgradePrincipal(
        deps,
        upgrade({ cookie: `sd_session=${attacker.session}`, origin: "https://docs.example.test" }),
      ),
    ).toBeNull();
    // Plain http keeps `sd_session`.
    expect((await resolvePrincipal({ sql, config }, req(victim.cookie)))?.user.id).toBe(victim.user.id);
    expect(await resolvePrincipal({ sql, config }, req(host))).toBeNull();
  });

  it("matches identities by provider name, authority and subject", async () => {
    const subject = randomUUID();
    const profile = (authority: string) => ({
      provider: "forge",
      authority,
      subject,
      email: null,
      emailVerified: false,
      name: "Forge User",
    });
    const a = await findOrCreateUser(sql, profile("https://forge-a.example"));
    expect(a.created).toBe(true);
    expect((await findOrCreateUser(sql, profile("https://forge-a.example"))).user.id).toBe(a.user.id);
    // `forge` repointed to another host: the same subject there is someone else.
    const b = await findOrCreateUser(sql, profile("https://forge-b.example"));
    expect(b.created).toBe(true);
    expect(b.user.id).not.toBe(a.user.id);
    expect((await findOrCreateUser(sql, profile("https://forge-a.example"))).user.id).toBe(a.user.id);

    // A row without authority never matches: an identity belongs to exactly one provider instance.
    const legacySubject = randomUUID();
    const legacyUser = newId();
    await sql`INSERT INTO users (id, name) VALUES (${legacyUser}, 'Legacy')`;
    await sql`INSERT INTO user_identities (provider, subject, user_id) VALUES ('forge', ${legacySubject}, ${legacyUser})`;
    const other = await findOrCreateUser(sql, {
      ...profile("https://forge-b.example"),
      subject: legacySubject,
    });
    expect(other.created).toBe(true);
    expect(other.user.id).not.toBe(legacyUser);
  });

  it("accepts invites under the doc lock, before touching the invite rows", async () => {
    // A doc deletion holds the doc row and then cascades into doc_invites; taking the invite rows
    // first here would be the reverse order (a deadlock).
    const docId = newId();
    await sql`INSERT INTO docs (id, edit_token_hash, current_version) VALUES (${docId}, 'x', 1)`;
    const mail = email();
    await sql`INSERT INTO doc_invites (doc_id, email, role) VALUES (${docId}, ${mail.toLowerCase()}, 'viewer')`;
    const invitee = await createTestUser(sql, { email: mail });
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let accepting!: Promise<number>;
    const holder = sql.begin(async (tx) => {
      await tx`SELECT id FROM docs WHERE id = ${docId} FOR UPDATE`;
      accepting = applyPendingInvites(sql, invitee.user);
      await expect
        .poll(
          async () =>
            (
              await sql`
                SELECT 1 FROM pg_stat_activity
                WHERE wait_event_type = 'Lock' AND query LIKE ${"%doc_invites WHERE email%"} AND query LIKE '%FOR UPDATE%'`
            ).length,
          { timeout: 5000 },
        )
        .toBeGreaterThan(0);
      // Blocked on the doc row with the invite row still free.
      expect(await sql`SELECT 1 FROM doc_invites WHERE doc_id = ${docId} FOR UPDATE NOWAIT`).toHaveLength(1);
      await held;
    });
    release();
    await holder;
    expect(await accepting).toBe(1);
    expect(await sql`SELECT role FROM doc_members WHERE doc_id = ${docId}`).toEqual([{ role: "viewer" }]);
  });

  it("migrates reactions an account held twice under the old key", async () => {
    const schema = `mig_${newId()}`;
    await sql.unsafe(`CREATE SCHEMA ${schema}`);
    const url = new URL(config.databaseUrl);
    url.searchParams.set("options", `-csearch_path=${schema}`);
    const scoped = connect(url.toString());
    try {
      await migrate(scoped);
      await scoped`DROP INDEX reactions_account_idx`;
      await scoped`INSERT INTO users (id, name) VALUES ('u', 'U')`;
      await scoped`INSERT INTO docs (id, edit_token_hash, current_version) VALUES ('doc', 'h', 1)`;
      await scoped`
        INSERT INTO comments (id, doc_id, body, author_id, author_name, author_kind, anchor_status, version)
        VALUES ('c', 'doc', 'b', 'client-1', 'U', 'human', 'none', 1)`;
      await scoped`
        INSERT INTO reactions (comment_id, emoji, author_id, author_name, author_user_id, account_authored)
        VALUES ('c', '👍', 'client-1', 'U', 'u', true), ('c', '👍', 'client-2', 'U', 'u', true),
               ('c', '🎉', 'client-2', 'U', 'u', true)`;
      await migrate(scoped);
      await migrate(scoped);
      expect(await scoped`SELECT emoji, author_id FROM reactions ORDER BY seq`).toEqual([
        { emoji: "👍", author_id: "client-1" },
        { emoji: "🎉", author_id: "client-2" },
      ]);
    } finally {
      await scoped.end({ timeout: 1 });
      await sql.unsafe(`DROP SCHEMA ${schema} CASCADE`);
    }
  });

  it("deletes the doc when its two owners delete their accounts at the same time", async () => {
    const a = await createTestUser(sql);
    const b = await createTestUser(sql);
    const editor = await createTestUser(sql);
    const docId = newId();
    await sql`INSERT INTO docs (id, edit_token_hash, current_version) VALUES (${docId}, ${sha256Hex(newId())}, 1)`;
    await sql`INSERT INTO doc_members (doc_id, user_id, role) VALUES
      (${docId}, ${a.user.id}, 'owner'), (${docId}, ${b.user.id}, 'owner'), (${docId}, ${editor.user.id}, 'editor')`;
    const removed: string[] = [];
    const services = {
      sql,
      storage: {
        deletePrefix: async (prefix: string) => {
          removed.push(prefix);
        },
      },
      hub: { docDeleted: () => {}, closeUser: () => {} },
    } as unknown as Services;

    // Hold the doc row so both deletions start before either can finish, then let them race.
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const holder = sql.begin(async (tx) => {
      await tx`SELECT 1 FROM docs WHERE id = ${docId} FOR UPDATE`;
      locked();
      await released;
    });
    await isLocked;
    const both = Promise.all([deleteAccount(services, a.user.id), deleteAccount(services, b.user.id)]);
    let settled = false;
    void both.then(
      () => (settled = true),
      () => (settled = true),
    );
    // Wait until both deletions block on the doc lock (or finished without taking it).
    for (let i = 0; i < 5000 && !settled; i++) {
      const [w] = await sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE wait_event_type = 'Lock' AND query LIKE '%FROM docs WHERE id = ANY%FOR UPDATE%'`;
      if ((w?.n ?? 0) >= 2) break;
    }
    release();
    await holder;
    const counts = await both;

    // Whichever ran second was the last owner: the doc is gone instead of left without an owner.
    expect(counts.sort()).toEqual([0, 1]);
    expect(await sql`SELECT 1 FROM docs WHERE id = ${docId}`).toHaveLength(0);
    expect(await sql`SELECT 1 FROM doc_members WHERE doc_id = ${docId}`).toHaveLength(0);
    expect(await sql`SELECT 1 FROM users WHERE id IN (${a.user.id}, ${b.user.id})`).toHaveLength(0);
    expect(removed).toContain(`docs/${docId}/`);
    expect(await sql`SELECT 1 FROM pending_deletions WHERE prefix = ${`docs/${docId}/`}`).toHaveLength(0);
  });
});
