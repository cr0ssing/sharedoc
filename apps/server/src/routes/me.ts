/**
 * The account itself (docs/concept-accounts.md): profile, self-service deletion, sessions / CLI logins /
 * personal access tokens / MCP logins, and the cached avatar. Doc list and folders (`/api/me/docs*`,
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
  closeTokenConnections,
  createAuthToken,
  getUser,
  listAuthTokens,
  listIdentities,
  revokeAllAuthTokens,
  revokeAuthToken,
  secureCookies,
  toTokenInfo,
  toUser,
  type Principal,
} from "../accounts.ts";
import type { Sql } from "../db.ts";
import { evictDocFromCache, parseExpiresIn } from "../docs.ts";
import { forbidden, invalid, notFound } from "../errors.ts";
import { closeFolderConnections, handOverFolders } from "../folderOps.ts";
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

/**
 * Token management and deleting the account: any login but an MCP login. MCP logins reach the REST
 * routes only through the MCP tools (which offer none of this); refusing them here as well keeps it so
 * should a tool ever call one of these routes.
 */
async function accountManager(c: AppContext): Promise<Principal> {
  const principal = await account(c);
  if (principal.tokenKind === "mcp")
    throw forbidden("An MCP login cannot manage tokens or delete the account; use the account page");
  return principal;
}

/** Clears the session cookie when the request was authenticated by the session being ended. */
function clearCookieIfCurrent(c: AppContext, principal: Principal, endedTokenId: string | null): void {
  if (principal.tokenKind !== "session") return;
  if (endedTokenId !== null && endedTokenId !== principal.tokenId) return;
  c.header("Set-Cookie", clearSessionCookie(secureCookies(c.get("services").config.publicUrl)));
}

/**
 * Locks the doc rows the account owns (the doc-row lock that grants and removals take in sharing.ts,
 * here `FOR UPDATE` since some of them get deleted), in id order so concurrent deletions cannot deadlock.
 * Re-reads until no owned doc is left unlocked (an ownership granted meanwhile).
 */
async function lockOwnedDocs(tx: Sql, userId: string): Promise<void> {
  const locked = new Set<string>();
  for (;;) {
    const owned = await tx<{ doc_id: string }[]>`
      SELECT doc_id FROM doc_members WHERE user_id = ${userId} AND role = 'owner'`;
    const missing = owned.map((r) => r.doc_id).filter((id) => !locked.has(id));
    if (missing.length === 0) return;
    missing.sort();
    await tx`SELECT id FROM docs WHERE id = ANY(${missing}::text[]) ORDER BY id FOR UPDATE`;
    for (const id of missing) locked.add(id);
  }
}

/** Removes the objects under a prefix recorded in `pending_deletions`; the sweeper retries failures. */
async function removePending(services: Services, prefix: string): Promise<void> {
  try {
    await services.storage.deletePrefix(prefix);
    await services.sql`DELETE FROM pending_deletions WHERE prefix = ${prefix}`;
  } catch (err) {
    console.error(
      `[sharedoc] failed to delete objects under ${prefix} (will retry):`,
      (err as Error).message,
    );
    await services.sql`UPDATE pending_deletions SET attempts = attempts + 1 WHERE prefix = ${prefix}`.catch(
      () => {},
    );
  }
}

/**
 * Deletes an account in one transaction: under the locks of the docs it owns (so a co-owner deleting
 * their account at the same time sees this one's outcome), docs it solely owns are deleted, its
 * memberships removed and the user row deleted; co-owned docs stay with the other owners. The user row's
 * foreign keys do the rest: identities, tokens, invites it granted (granter set null), folders, list
 * entries and its webhooks go, comments and reactions keep their author name and lose the account link
 * (`author_user_id` SET NULL). S3 objects of the deleted docs and the avatar go through
 * `pending_deletions` (removed right after commit, retried by the sweeper). Returns the number of
 * deleted docs.
 */
export async function deleteAccount(services: Services, userId: string): Promise<number> {
  const deleted = await services.sql.begin(async (t) => {
    const tx = t as unknown as Sql;
    // Doc rows before the user row, the order grants use (doc lock, then the key-share lock on the user
    // that the doc_members foreign key takes). Once the user row is locked, no upload or grant can make
    // this account an owner any more (it waits for this transaction, then fails), so the second pass
    // catches every ownership committed in between and no doc is left without owner.
    await lockOwnedDocs(tx, userId);
    await tx`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
    await lockOwnedDocs(tx, userId);
    const sole = await tx<{ doc_id: string }[]>`
      SELECT m.doc_id FROM doc_members m
      WHERE m.user_id = ${userId} AND m.role = 'owner'
        AND NOT EXISTS (
          SELECT 1 FROM doc_members o
          WHERE o.doc_id = m.doc_id AND o.role = 'owner' AND o.user_id <> ${userId})`;
    const ids = sole.map((r) => r.doc_id);
    // Shared folders keep an owner and the folders it created inside them (folders.user_id cascades).
    const folderDocs = await handOverFolders(tx, userId);
    await tx`DELETE FROM doc_members WHERE user_id = ${userId}`;
    if (ids.length > 0) await tx`DELETE FROM docs WHERE id = ANY(${ids}::text[])`;
    const prefixes = [...ids.map((id) => keys.doc(id)), keys.avatars(userId)];
    await tx`
      INSERT INTO pending_deletions (prefix) SELECT unnest(${prefixes}::text[]) ON CONFLICT DO NOTHING`;
    await tx`DELETE FROM users WHERE id = ${userId}`;
    return { ids, prefixes, folderDocs };
  });
  closeFolderConnections(services, deleted.folderDocs);
  for (const id of deleted.ids) {
    evictDocFromCache(id);
    services.hub.docDeleted(id);
  }
  services.hub.closeUser(userId, WS_CLOSE.locked, "account deleted");
  for (const prefix of deleted.prefixes) await removePending(services, prefix);
  return deleted.ids.length;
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
    const principal = await accountManager(c);
    const deletedDocs = await deleteAccount(c.get("services"), principal.user.id);
    clearCookieIfCurrent(c, principal, null);
    return c.json({ ok: true, deletedDocs } satisfies DeleteMeResponse);
  });

  // ── Tokens ──

  app.get("/me/tokens", async (c) => {
    const principal = await accountManager(c);
    const rows = await listAuthTokens(c.get("services").sql, principal.user.id);
    return c.json({ tokens: rows.map((r) => toTokenInfo(r, principal.tokenId)) } satisfies TokenListResponse);
  });

  app.post("/me/tokens", async (c) => {
    const principal = await accountManager(c);
    const req = await readJson(c, createTokenSchema);
    const { sql } = c.get("services");
    const expiresAt = parseExpiresIn(req.expiresIn);
    const [{ n } = { n: 0 }] = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM auth_tokens
      WHERE user_id = ${principal.user.id} AND kind IN ('pat', 'cli', 'mcp')
        AND (expires_at IS NULL OR expires_at > now())`;
    if (n >= LIMITS.maxTokensPerUser)
      throw invalid(
        `At most ${LIMITS.maxTokensPerUser} API tokens, CLI logins and MCP logins; revoke some first`,
      );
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
    const principal = await accountManager(c);
    const id = c.req.param("id");
    const { sql, hub } = c.get("services");
    if (!(await revokeAuthToken(sql, principal.user.id, id))) throw notFound("Token");
    closeTokenConnections(hub, [id], "token revoked");
    clearCookieIfCurrent(c, principal, id);
    return c.json({ ok: true, id, revoked: true } satisfies RevokeTokenResponse);
  });

  app.delete("/me/tokens", async (c) => {
    const principal = await accountManager(c);
    const rawKind = c.req.query("kind");
    let kind;
    if (rawKind !== undefined && rawKind !== "") {
      const parsed = tokenKindSchema.safeParse(rawKind);
      if (!parsed.success) throw invalid("kind must be session, cli, pat or mcp");
      kind = parsed.data;
    }
    const { sql, hub } = c.get("services");
    const revoked = await revokeAllAuthTokens(sql, principal.user.id, {
      exceptId: principal.tokenId,
      ...(kind ? { kind } : {}),
    });
    closeTokenConnections(hub, revoked, "token revoked");
    return c.json({ ok: true, revoked: revoked.length } satisfies RevokeTokensResponse);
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
