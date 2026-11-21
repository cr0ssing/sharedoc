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
  SESSION_TOKEN_RE,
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
  resolvePrincipal,
  resolveUpgradePrincipal,
  revokeAllAuthTokens,
  revokeAuthToken,
  revokeRawToken,
  toUser,
} from "../src/accounts.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { connect, migrate, type Sql } from "../src/db.ts";
import { HttpError } from "../src/errors.ts";
import { principalFor, requireAuthEnabled, requirePrincipal, type AppEnv } from "../src/http.ts";
import { newId } from "../src/ids.ts";
import type { Services } from "../src/services.ts";
import { createTestUser, withAuth } from "./helpers/auth.ts";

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
    // Within a minute, no further write.
    await sql`UPDATE auth_tokens SET expires_at = now() + interval '1 hour' WHERE id = ${cli.row.id}`;
    const again = await lookupAuthToken(sql, cli.token, { sessionTtlMs: 7 * ttl });
    expect(again!.token.expiresAt!.getTime()).toBeLessThan(Date.now() + 2 * ttl);
    // After the touch interval it slides again.
    await sql`UPDATE auth_tokens SET last_used_at = now() - ${TOKEN_TOUCH_INTERVAL_MS + 1000} * interval '1 millisecond'
              WHERE id = ${cli.row.id}`;
    const slid = await lookupAuthToken(sql, cli.token, { sessionTtlMs: 7 * ttl });
    expect(slid!.token.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 6 * ttl);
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
    expect(await deleteExpiredAuth(sql)).toBeGreaterThanOrEqual(1);

    const listed = await listAuthTokens(sql, user.id);
    expect(listed.map((t) => t.id)).toEqual(expect.arrayContaining([session.row.id, cli.row.id, pat.row.id]));
    expect(listed.map((t) => t.id)).not.toContain(expired.row.id);

    const other = await createTestUser(sql);
    expect(await revokeAuthToken(sql, other.user.id, pat.row.id)).toBe(false);
    expect(await revokeAuthToken(sql, user.id, pat.row.id)).toBe(true);
    expect(await lookupAuthToken(sql, pat.token, { sessionTtlMs: ttl })).toBeNull();
    expect(await revokeRawToken(sql, session.token)).toBe(true);
    expect(await revokeAllAuthTokens(sql, user.id, { exceptId: cli.row.id })).toBeGreaterThanOrEqual(2);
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
    expect(await resolvePrincipal({ sql, config: { auth: null } }, req(u.headers))).toBeNull();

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
});
