/**
 * The account itself (docs/concept-accounts.md): profile, self-service deletion, sessions / CLI logins /
 * personal access tokens, and the cached avatar. Doc list and folders (`/api/me/docs*`,
 * `/api/me/folders*`) live with the doc routes. Every route answers 404 while login is off.
 */
import { Hono } from "hono";
import {
  LIMITS,
  WS_CLOSE,
  createTokenSchema,
  tokenKindSchema,
  type CreateTokenResponse,
  type DeleteMeResponse,
  type Me,
  type RevokeTokenResponse,
  type RevokeTokensResponse,
  type TokenListResponse,
} from "@sharedoc/shared";
import {
  clearSessionCookie,
  createAuthToken,
  getUser,
  listAuthTokens,
  listIdentities,
  revokeAllAuthTokens,
  revokeAuthToken,
  toTokenInfo,
  toUser,
  type Principal,
} from "../accounts.ts";
import { deleteDoc, parseExpiresIn } from "../docs.ts";
import { invalid, notFound } from "../errors.ts";
import { readJson, requireAuthEnabled, requirePrincipal, type AppContext, type AppEnv } from "../http.ts";
import { sha256Hex } from "../ids.ts";
import type { Services } from "../services.ts";
import { keys } from "../storage.ts";

/** User ids are `newId()` values. */
const USER_ID_RE = /^[0-9a-z]{12}$/;

/** Account endpoints: 404 while login is off, else the logged-in caller (401 otherwise). */
async function account(c: AppContext): Promise<Principal> {
  requireAuthEnabled(c);
  return requirePrincipal(c);
}

/** Clears `sd_session` when the request was authenticated by the session being ended. */
function clearCookieIfCurrent(c: AppContext, principal: Principal, endedTokenId: string | null): void {
  if (principal.tokenKind !== "session") return;
  if (endedTokenId !== null && endedTokenId !== principal.tokenId) return;
  c.header("Set-Cookie", clearSessionCookie(c.get("services").config.publicUrl.startsWith("https:")));
}

/**
 * Deletes an account: docs it solely owns go through the normal doc deletion (rows, S3 objects,
 * rooms); co-owned docs stay with the other owners. The user row's foreign keys do the rest: identities,
 * tokens, memberships, invites it granted (granter set null), folders, list entries and its webhooks go,
 * comments and reactions keep their author name and lose the account link (`author_user_id` SET NULL).
 */
export async function deleteAccount(services: Services, userId: string): Promise<number> {
  const sole = await services.sql<{ doc_id: string }[]>`
    SELECT m.doc_id FROM doc_members m
    WHERE m.user_id = ${userId} AND m.role = 'owner'
      AND NOT EXISTS (
        SELECT 1 FROM doc_members o
        WHERE o.doc_id = m.doc_id AND o.role = 'owner' AND o.user_id <> ${userId})`;
  for (const { doc_id } of sole) await deleteDoc(services, doc_id);
  await services.sql`DELETE FROM users WHERE id = ${userId}`;
  services.hub.closeUser(userId, WS_CLOSE.locked, "account deleted");
  await services.storage.deletePrefix(keys.avatars(userId)).catch((err: Error) => {
    console.error(`[sharedoc] avatar objects of deleted user ${userId} not removed:`, err.message);
  });
  return sole.length;
}

export function meRoutes(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get("/me", async (c) => {
    const { user } = await account(c);
    const identities = await listIdentities(c.get("services").sql, user.id);
    return c.json({
      ...toUser(user),
      createdAt: user.createdAt.toISOString(),
      lastLoginAt: user.lastLoginAt?.toISOString() ?? null,
      identities: identities.map(({ provider }) => ({ provider })),
    } satisfies Me);
  });

  app.delete("/me", async (c) => {
    const principal = await account(c);
    const deletedDocs = await deleteAccount(c.get("services"), principal.user.id);
    clearCookieIfCurrent(c, principal, null);
    return c.json({ ok: true, deletedDocs } satisfies DeleteMeResponse);
  });

  // ── Tokens ──

  app.get("/me/tokens", async (c) => {
    const principal = await account(c);
    const rows = await listAuthTokens(c.get("services").sql, principal.user.id);
    return c.json({ tokens: rows.map((r) => toTokenInfo(r, principal.tokenId)) } satisfies TokenListResponse);
  });

  app.post("/me/tokens", async (c) => {
    const principal = await account(c);
    const req = await readJson(c, createTokenSchema);
    const { sql } = c.get("services");
    const expiresAt = parseExpiresIn(req.expiresIn);
    const [{ n } = { n: 0 }] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM auth_tokens
      WHERE user_id = ${principal.user.id} AND kind IN ('pat', 'cli')
        AND (expires_at IS NULL OR expires_at > now())`;
    if (n >= LIMITS.maxTokensPerUser)
      throw invalid(`At most ${LIMITS.maxTokensPerUser} API tokens and CLI logins; revoke some first`);
    const { token, row } = await createAuthToken(sql, {
      userId: principal.user.id,
      kind: "pat",
      name: req.name,
      expiresAt,
    });
    // The only time the token value leaves the server.
    return c.json({ token, info: toTokenInfo(row, principal.tokenId) } satisfies CreateTokenResponse, 201);
  });

  app.delete("/me/tokens/:id", async (c) => {
    const principal = await account(c);
    const id = c.req.param("id");
    if (!(await revokeAuthToken(c.get("services").sql, principal.user.id, id))) throw notFound("Token");
    clearCookieIfCurrent(c, principal, id);
    return c.json({ ok: true, id, revoked: true } satisfies RevokeTokenResponse);
  });

  app.delete("/me/tokens", async (c) => {
    const principal = await account(c);
    const rawKind = c.req.query("kind");
    let kind;
    if (rawKind !== undefined && rawKind !== "") {
      const parsed = tokenKindSchema.safeParse(rawKind);
      if (!parsed.success) throw invalid("kind must be session, cli or pat");
      kind = parsed.data;
    }
    const revoked = await revokeAllAuthTokens(c.get("services").sql, principal.user.id, {
      exceptId: principal.tokenId,
      ...(kind ? { kind } : {}),
    });
    return c.json({ ok: true, revoked } satisfies RevokeTokensResponse);
  });

  // ── Avatar ──

  app.get("/users/:id/avatar", async (c) => {
    requireAuthEnabled(c);
    const id = c.req.param("id");
    if (!USER_ID_RE.test(id)) throw notFound("Avatar");
    const { sql, storage } = c.get("services");
    const user = await getUser(sql, id);
    if (!user?.avatarKey) throw notFound("Avatar");
    const obj = await storage.getBytes(user.avatarKey);
    if (!obj) throw notFound("Avatar");
    // The URL carries the avatar's version (`avatarUrl`): a matching `v` never changes, so it can be
    // cached for good; anything else gets a short lifetime.
    const current = sha256Hex(user.avatarKey).slice(0, 12) === c.req.query("v");
    return c.body(obj.body as Uint8Array<ArrayBuffer>, 200, {
      "Content-Type": obj.contentType,
      "Cache-Control": current ? "public, max-age=31536000, immutable" : "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    });
  });

  return app;
}
