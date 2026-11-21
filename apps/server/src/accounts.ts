/**
 * Account primitives (docs/concept-accounts.md): users and their provider identities, sharedoc-issued
 * tokens (web sessions, CLI logins, personal access tokens), and resolving the `Principal` of a request
 * from the `sd_session` cookie or an `Authorization: Bearer` token.
 *
 * Doc permissions (role resolution) live elsewhere; this module only answers "which account is this".
 */
import type { IncomingMessage } from "node:http";
import { customAlphabet } from "nanoid";
import {
  BEARER_TOKEN_RE,
  LIMITS,
  SESSION_COOKIE,
  SESSION_TOKEN_RE,
  TOKEN_PREFIX,
  avatarUrlFor,
  type AccountRef,
  type AuthTokenInfo,
  type TokenKind,
  type User,
} from "@sharedoc/shared";
import { isAllowedOrigin, parseCookies } from "./access.ts";
import type { Config } from "./config.ts";
import type { Sql } from "./db.ts";
import { newId, sha256Hex } from "./ids.ts";

// ───────────────────────────────── Users ─────────────────────────────────

export interface UserRow {
  id: string;
  email: string | null;
  emailVerified: boolean;
  name: string;
  /** S3 key of the cached avatar; null = no picture (clients show initials). */
  avatarKey: string | null;
  createdAt: Date;
  lastLoginAt: Date | null;
}

interface RawUserRow {
  id: string;
  email: string | null;
  email_verified: boolean;
  name: string;
  avatar_key: string | null;
  created_at: Date;
  last_login_at: Date | null;
}

function mapUser(r: RawUserRow): UserRow {
  return {
    id: r.id,
    email: r.email,
    emailVerified: r.email_verified,
    name: r.name,
    avatarKey: r.avatar_key,
    createdAt: r.created_at,
    lastLoginAt: r.last_login_at,
  };
}

/** Avatar URL with the avatar key's hash as cache buster. */
export function avatarUrl(user: Pick<UserRow, "id" | "avatarKey">): string | null {
  return user.avatarKey ? avatarUrlFor(user.id, sha256Hex(user.avatarKey).slice(0, 12)) : null;
}

export function toAccountRef(user: UserRow): AccountRef {
  return { id: user.id, name: user.name, avatarUrl: avatarUrl(user) };
}

export function toUser(user: UserRow): User {
  return { ...toAccountRef(user), email: user.email, emailVerified: user.emailVerified };
}

export async function getUser(sql: Sql, id: string): Promise<UserRow | null> {
  const rows = await sql<RawUserRow[]>`SELECT * FROM users WHERE id = ${id}`;
  return rows[0] ? mapUser(rows[0]) : null;
}

/** The account holding this verified email (case-insensitive), if any. */
export async function getUserByVerifiedEmail(sql: Sql, email: string): Promise<UserRow | null> {
  const rows = await sql<RawUserRow[]>`
    SELECT * FROM users WHERE email_verified AND lower(email) = lower(${email})`;
  return rows[0] ? mapUser(rows[0]) : null;
}

/** Names longer than a comment author name are cut (the account name becomes `author.name`). */
export function accountName(name: string | null | undefined, email?: string | null): string {
  const n = (name ?? "").replace(/\s+/g, " ").trim() || email?.split("@")[0]?.trim() || "User";
  return [...n].slice(0, LIMITS.maxNameLength).join("");
}

/** Claims mapped from the provider's ID token / userinfo response. */
export interface IdentityProfile {
  /** Provider name (`AuthProviderConfig.name`). */
  provider: string;
  subject: string;
  email: string | null;
  /** The provider says so, or the provider has `trustEmail`. */
  emailVerified: boolean;
  name: string | null;
}

export interface LoginResult {
  user: UserRow;
  /** A new account was created. */
  created: boolean;
  /** This identity was new and attached to an existing account with the same verified email. */
  merged: boolean;
}

/**
 * Accounts rule of the concept:
 * 1. Known `(provider, subject)`: refresh name and email from the claims (an email that another account
 *    already holds as verified is not taken over; the account keeps its previous email).
 * 2. Else, verified email of an existing account (verified email, case-insensitive): attach the identity
 *    to that account (merge).
 * 3. Else create an account. Unverified emails are stored but never merge and never receive grants.
 * `last_login_at` is set in every case. Serialised per email / identity with an advisory lock, so two
 * concurrent first logins cannot create two accounts.
 */
export async function findOrCreateUser(sql: Sql, profile: IdentityProfile): Promise<LoginResult> {
  const email = profile.email?.trim() || null;
  const verified = !!email && profile.emailVerified;
  const name = accountName(profile.name, email);
  const lockKey = verified ? `email:${email.toLowerCase()}` : `id:${profile.provider}:${profile.subject}`;
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(4747, hashtext(${lockKey}))`;

    const known = await tx<{ user_id: string }[]>`
      SELECT user_id FROM user_identities WHERE provider = ${profile.provider} AND subject = ${profile.subject}`;
    if (known[0]) {
      const userId = known[0].user_id;
      let takeEmail = email !== null;
      if (verified) {
        const holder = await tx<{ id: string }[]>`
          SELECT id FROM users WHERE email_verified AND lower(email) = lower(${email}) AND id <> ${userId}`;
        if (holder.length) takeEmail = false;
      }
      const rows = takeEmail
        ? await tx<RawUserRow[]>`
            UPDATE users SET name = ${name}, email = ${email}, email_verified = ${verified}, last_login_at = now()
            WHERE id = ${userId} RETURNING *`
        : await tx<RawUserRow[]>`
            UPDATE users SET name = ${name}, last_login_at = now() WHERE id = ${userId} RETURNING *`;
      return { user: mapUser(rows[0] as RawUserRow), created: false, merged: false };
    }

    if (verified) {
      const existing = await tx<RawUserRow[]>`
        SELECT * FROM users WHERE email_verified AND lower(email) = lower(${email}) FOR UPDATE`;
      if (existing[0]) {
        await tx`
          INSERT INTO user_identities (provider, subject, user_id)
          VALUES (${profile.provider}, ${profile.subject}, ${existing[0].id})`;
        const rows = await tx<RawUserRow[]>`
          UPDATE users SET name = ${name}, last_login_at = now() WHERE id = ${existing[0].id} RETURNING *`;
        return { user: mapUser(rows[0] as RawUserRow), created: false, merged: true };
      }
    }

    const id = newId();
    const rows = await tx<RawUserRow[]>`
      INSERT INTO users (id, email, email_verified, name, last_login_at)
      VALUES (${id}, ${email}, ${verified}, ${name}, now()) RETURNING *`;
    await tx`
      INSERT INTO user_identities (provider, subject, user_id) VALUES (${profile.provider}, ${profile.subject}, ${id})`;
    return { user: mapUser(rows[0] as RawUserRow), created: true, merged: false };
  });
}

/** Stores (or clears) the S3 key of the account's cached avatar. */
export async function setAvatarKey(sql: Sql, userId: string, key: string | null): Promise<void> {
  await sql`UPDATE users SET avatar_key = ${key} WHERE id = ${userId}`;
}

/** Providers this account has logged in with. */
export async function listIdentities(sql: Sql, userId: string): Promise<{ provider: string }[]> {
  return sql<{ provider: string }[]>`
    SELECT provider FROM user_identities WHERE user_id = ${userId} ORDER BY created_at`;
}

const ROLE_RANK_SQL = (col: string) =>
  `CASE ${col} WHEN 'owner' THEN 3 WHEN 'editor' THEN 2 WHEN 'token' THEN 2 WHEN 'viewer' THEN 1 ELSE 0 END`;

/**
 * Turns pending invites for the account's verified email into memberships (a higher existing role is
 * kept) and drops the invites and the account's access requests for those docs. No-op for accounts
 * without a verified email. Returns the number of invites consumed.
 */
export async function applyPendingInvites(sql: Sql, user: UserRow): Promise<number> {
  if (!user.emailVerified || !user.email) return 0;
  const email = user.email.toLowerCase();
  return sql.begin(async (tx) => {
    const invites = await tx<{ doc_id: string; role: string; granted_by: string | null }[]>`
      DELETE FROM doc_invites WHERE email = ${email} RETURNING doc_id, role, granted_by`;
    for (const inv of invites) {
      await tx.unsafe(
        `INSERT INTO doc_members (doc_id, user_id, role, granted_by) VALUES ($1, $2, $3, $4)
         ON CONFLICT (doc_id, user_id) DO UPDATE SET role = EXCLUDED.role, granted_by = EXCLUDED.granted_by
         WHERE ${ROLE_RANK_SQL("EXCLUDED.role")} > ${ROLE_RANK_SQL("doc_members.role")}`,
        [inv.doc_id, user.id, inv.role, inv.granted_by],
      );
      await tx`DELETE FROM access_requests WHERE doc_id = ${inv.doc_id} AND user_id = ${user.id}`;
    }
    return invites.length;
  });
}

// ───────────────────────────────── Tokens ─────────────────────────────────

const tokenBody = customAlphabet("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz", 43);

/** A fresh opaque token (`sds_` / `sdu_` / `sdp_` / `sdw_` + 43 alphanumerics, ~256 bits). */
export function generateToken(kind: TokenKind | "webhook"): string {
  return `${TOKEN_PREFIX[kind]}${tokenBody()}`;
}

/** Only this hash is stored, for every token kind (also webhook manage tokens). */
export function hashToken(raw: string): string {
  return sha256Hex(raw);
}

function kindOf(raw: string): TokenKind | null {
  if (raw.startsWith(TOKEN_PREFIX.session)) return "session";
  if (raw.startsWith(TOKEN_PREFIX.cli)) return "cli";
  if (raw.startsWith(TOKEN_PREFIX.pat)) return "pat";
  return null;
}

export interface AuthTokenRow {
  id: string;
  userId: string;
  kind: TokenKind;
  name: string;
  createdAt: Date;
  lastUsedAt: Date | null;
  expiresAt: Date | null;
}

interface RawTokenRow {
  id: string;
  user_id: string;
  kind: TokenKind;
  name: string;
  created_at: Date;
  last_used_at: Date | null;
  expires_at: Date | null;
}

function mapToken(r: RawTokenRow): AuthTokenRow {
  return {
    id: r.id,
    userId: r.user_id,
    kind: r.kind,
    name: r.name,
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
    expiresAt: r.expires_at,
  };
}

export function toTokenInfo(row: AuthTokenRow, currentTokenId?: string | null): AuthTokenInfo {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    current: row.id === currentTokenId,
  };
}

export interface CreateTokenOptions {
  userId: string;
  kind: TokenKind;
  /** PAT: user-given name; CLI: device name; session: user agent summary. Cut to the limit. */
  name?: string;
  /**
   * Absolute expiry. Sessions and CLI logins: `now + AUTH_SESSION_TTL` (pass `ttlMs` instead);
   * personal access tokens: chosen at creation, or null for none.
   */
  expiresAt?: Date | null;
  /** Shorthand for `expiresAt = now + ttlMs`. */
  ttlMs?: number;
}

/** Creates a token and returns the raw value (shown once) with its stored row. */
export async function createAuthToken(
  sql: Sql,
  opts: CreateTokenOptions,
): Promise<{ token: string; row: AuthTokenRow }> {
  const token = generateToken(opts.kind);
  const expiresAt = opts.ttlMs !== undefined ? new Date(Date.now() + opts.ttlMs) : (opts.expiresAt ?? null);
  const name = [...(opts.name ?? "").trim()].slice(0, LIMITS.maxTokenNameLength).join("");
  const rows = await sql<RawTokenRow[]>`
    INSERT INTO auth_tokens (id, token_hash, user_id, kind, name, expires_at)
    VALUES (${newId()}, ${hashToken(token)}, ${opts.userId}, ${opts.kind}, ${name}, ${expiresAt})
    RETURNING id, user_id, kind, name, created_at, last_used_at, expires_at`;
  return { token, row: mapToken(rows[0] as RawTokenRow) };
}

/** `last_used_at` (and the sliding expiry) is written at most this often per token. */
export const TOKEN_TOUCH_INTERVAL_MS = 60_000;

/**
 * Looks up a raw token: unknown, revoked or expired → null. Bumps `last_used_at` at most once a minute;
 * for sessions and CLI logins that bump also slides the expiry to `now + sessionTtlMs`.
 */
export async function lookupAuthToken(
  sql: Sql,
  raw: string,
  opts: { sessionTtlMs: number },
): Promise<{ user: UserRow; token: AuthTokenRow; renewed: boolean } | null> {
  const kind = kindOf(raw);
  if (!kind) return null;
  const rows = await sql<(RawTokenRow & { u_email: string | null } & Record<string, unknown>)[]>`
    SELECT t.id, t.user_id, t.kind, t.name, t.created_at, t.last_used_at, t.expires_at,
      u.email AS u_email, u.email_verified AS u_email_verified, u.name AS u_name,
      u.avatar_key AS u_avatar_key, u.created_at AS u_created_at, u.last_login_at AS u_last_login_at
    FROM auth_tokens t JOIN users u ON u.id = t.user_id
    WHERE t.token_hash = ${hashToken(raw)} AND (t.expires_at IS NULL OR t.expires_at > now())`;
  const r = rows[0];
  if (!r || r.kind !== kind) return null;
  const token = mapToken(r);
  const user = mapUser({
    id: r.user_id,
    email: r.u_email,
    email_verified: r.u_email_verified as boolean,
    name: r.u_name as string,
    avatar_key: r.u_avatar_key as string | null,
    created_at: r.u_created_at as Date,
    last_login_at: r.u_last_login_at as Date | null,
  });
  const now = Date.now();
  let renewed = false;
  if (!token.lastUsedAt || now - token.lastUsedAt.getTime() >= TOKEN_TOUCH_INTERVAL_MS) {
    const sliding = token.kind === "session" || token.kind === "cli";
    const updated = await sql<{ last_used_at: Date; expires_at: Date | null }[]>`
      UPDATE auth_tokens SET last_used_at = now(),
        expires_at = CASE WHEN ${sliding} THEN now() + ${opts.sessionTtlMs} * interval '1 millisecond'
                          ELSE expires_at END
      WHERE id = ${token.id} RETURNING last_used_at, expires_at`;
    if (updated[0]) {
      token.lastUsedAt = updated[0].last_used_at;
      token.expiresAt = updated[0].expires_at;
      renewed = sliding;
    }
  }
  return { user, token, renewed };
}

/** The account's tokens (all kinds, unexpired), newest first. */
export async function listAuthTokens(sql: Sql, userId: string): Promise<AuthTokenRow[]> {
  const rows = await sql<RawTokenRow[]>`
    SELECT id, user_id, kind, name, created_at, last_used_at, expires_at FROM auth_tokens
    WHERE user_id = ${userId} AND (expires_at IS NULL OR expires_at > now())
    ORDER BY created_at DESC, id`;
  return rows.map(mapToken);
}

/** Revokes one of the account's tokens; false when it does not exist (or is not theirs). */
export async function revokeAuthToken(sql: Sql, userId: string, tokenId: string): Promise<boolean> {
  const rows = await sql`DELETE FROM auth_tokens WHERE id = ${tokenId} AND user_id = ${userId} RETURNING id`;
  return rows.length > 0;
}

/** Revokes a token by its raw value (logout); false when unknown. */
export async function revokeRawToken(sql: Sql, raw: string): Promise<boolean> {
  const rows = await sql`DELETE FROM auth_tokens WHERE token_hash = ${hashToken(raw)} RETURNING id`;
  return rows.length > 0;
}

/** Revokes all of the account's tokens (optionally of one kind), except `exceptId`. Returns the count. */
export async function revokeAllAuthTokens(
  sql: Sql,
  userId: string,
  opts: { exceptId?: string | null; kind?: TokenKind } = {},
): Promise<number> {
  const rows = await sql`
    DELETE FROM auth_tokens WHERE user_id = ${userId}
      AND id <> ${opts.exceptId ?? ""}
      AND (${opts.kind ?? null}::text IS NULL OR kind = ${opts.kind ?? null})
    RETURNING id`;
  return rows.length;
}

/** Sweeper: drops expired tokens and device codes. Returns how many rows went. */
export async function deleteExpiredAuth(sql: Sql): Promise<number> {
  const tokens = await sql`DELETE FROM auth_tokens WHERE expires_at IS NOT NULL AND expires_at <= now()`;
  const codes = await sql`DELETE FROM device_codes WHERE expires_at <= now()`;
  return tokens.count + codes.count;
}

// ─────────────────────────────── Principal ───────────────────────────────

/** The account a request acts as, and the token that proved it. */
export interface Principal {
  user: UserRow;
  tokenId: string;
  tokenKind: TokenKind;
  /**
   * The sliding expiry of this session / CLI login moved during this lookup. For web sessions the
   * cookie is then re-set (app.ts), so the browser cookie never expires before the server session.
   */
  renewed?: boolean;
}

/** Minimal request view, shared by Hono requests and raw WebSocket upgrade requests. */
export interface PrincipalRequest {
  header(name: string): string | undefined;
  /**
   * Whether the ambient session cookie may be used (same rule as the access cookie): false for
   * state-changing requests and WebSocket upgrades from a foreign `Origin`. Bearer tokens are unaffected.
   */
  cookieAllowed: boolean;
}

/** `Authorization: Bearer <token>` → the token, or null. Any scheme case, surrounding spaces ignored. */
export function bearerToken(header: string | undefined): string | null {
  const m = /^\s*bearer\s+(\S+)\s*$/i.exec(header ?? "");
  return m ? (m[1] as string) : null;
}

/**
 * Resolves the account of a request: a bearer token (CLI login `sdu_` or personal access token `sdp_`)
 * if one is sent, else the `sd_session` cookie (session tokens only, and only when `cookieAllowed`).
 * A sent but invalid bearer token does not fall back to the cookie. Null when login is off
 * (`config.auth` null) or nothing valid was sent.
 */
export async function resolvePrincipal(
  deps: { sql: Sql; config: Pick<Config, "auth"> },
  req: PrincipalRequest,
): Promise<Principal | null> {
  const auth = deps.config.auth;
  if (!auth) return null;
  const bearer = bearerToken(req.header("authorization"));
  let raw: string | null = null;
  if (bearer !== null) {
    if (!BEARER_TOKEN_RE.test(bearer)) return null;
    raw = bearer;
  } else if (req.cookieAllowed) {
    const cookie = parseCookies(req.header("cookie")).get(SESSION_COOKIE);
    if (cookie && SESSION_TOKEN_RE.test(cookie)) raw = cookie;
  }
  if (!raw) return null;
  const found = await lookupAuthToken(deps.sql, raw, { sessionTtlMs: auth.sessionTtlMs });
  return found
    ? { user: found.user, tokenId: found.token.id, tokenKind: found.token.kind, renewed: found.renewed }
    : null;
}

/**
 * Principal of a WebSocket upgrade. The session cookie counts only when the browser sent an allowed
 * `Origin` (as for the access cookie: no cross-site WebSocket hijacking); bearer tokens always count.
 */
export function resolveUpgradePrincipal(
  deps: { sql: Sql; config: Pick<Config, "auth" | "publicUrl" | "allowedOrigins"> },
  req: IncomingMessage,
): Promise<Principal | null> {
  const origin = req.headers.origin;
  return resolvePrincipal(deps, {
    header: (name) => {
      const v = req.headers[name.toLowerCase()];
      return Array.isArray(v) ? v[0] : v;
    },
    cookieAllowed:
      origin !== undefined && isAllowedOrigin(origin, deps.config.publicUrl, deps.config.allowedOrigins),
  });
}

/** `Set-Cookie` value for a new web session. */
export function sessionCookie(token: string, ttlMs: number, secure: boolean): string {
  return [
    `${SESSION_COOKIE}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.floor(ttlMs / 1000)}`,
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}

/** `Set-Cookie` value that removes the session cookie (logout). */
export function clearSessionCookie(secure: boolean): string {
  return [
    `${SESSION_COOKIE}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}
