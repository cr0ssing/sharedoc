/**
 * The MCP login (docs/concept-accounts.md, "MCP"): sharedoc is the OAuth 2.1 authorization server of
 * its own MCP endpoints, on top of the web login. This module holds the rules and the storage; the
 * HTTP endpoints are in routes/oauth.ts.
 *
 * - Clients: dynamically registered (RFC 7591; public clients, `oauth_clients`) or identified by the
 *   https URL of a client ID metadata document, fetched when they authorize (SSRF guard of webhooks.ts,
 *   size and time limits, no redirects, short cache).
 * - Authorization: PKCE with S256 only, exact redirect URI match (loopback: any port, RFC 8252), the
 *   `resource` (RFC 8707) must name one of the MCP endpoints. The user decides on a consent page of the
 *   web app; the pending request is bound to the browser that started it.
 * - Codes: random, stored hashed, single use, short lived, bound to client, redirect URI, PKCE challenge
 *   and resource. A second redemption revokes the token the first one issued.
 * - Token: one sliding MCP login (`sdm_`, auth_tokens kind `mcp`) per authorization, no refresh token.
 *   It is bound to the MCP endpoint it was authorized for (its audience) and refused on the other one.
 *   The account's token limit is checked again when it is issued (approved codes do not reserve a slot).
 */
import { createHash, randomBytes } from "node:crypto";
import { LIMITS, MCP_OAUTH_LIMITS, MCP_PATHS, type OAuthConsentInfo } from "@sharedoc/shared";
import { createAuthToken, getUser } from "./accounts.ts";
import type { Config } from "./config.ts";
import type { Sql } from "./db.ts";
import { sha256Hex } from "./ids.ts";
import { getPinned, resolveWebhookTarget } from "./webhooks.ts";

// ─────────────────────────────── Resources ───────────────────────────────

/** The two MCP endpoints, as resource identifiers (RFC 8707 / RFC 9728). */
export function mcpResources(publicUrl: string): { open: string; account: string } {
  return { open: `${publicUrl}${MCP_PATHS.open}`, account: `${publicUrl}${MCP_PATHS.account}` };
}

/** The protected resource metadata URL of an MCP endpoint (RFC 9728 §3.1: path inserted after the well-known part). */
export function resourceMetadataUrl(publicUrl: string, path: string): string {
  const origin = new URL(publicUrl).origin;
  return `${origin}/.well-known/oauth-protected-resource${path}`;
}

/**
 * The resource a client names, in the form it is compared in: an absolute http(s) URI without fragment,
 * scheme and host lower-cased (URL does that), without a trailing slash. Null when it is not one.
 */
export function canonicalResource(raw: string): string | null {
  if (raw.length > 2_000 || raw.includes("#")) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) return null;
  return url.href.replace(/\/+$/, "");
}

/** The MCP endpoint `raw` names (canonical form), or null when it names none of them. */
export function matchResource(publicUrl: string, raw: string): string | null {
  const wanted = canonicalResource(raw);
  if (!wanted) return null;
  const { open, account } = mcpResources(publicUrl);
  for (const r of [open, account]) if (canonicalResource(r) === wanted) return r;
  return null;
}

// ─────────────────────────────── Redirect URIs ───────────────────────────────

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * A redirect URI a client may register (MCP authorization: https, or http on a loopback host): absolute,
 * no fragment, no credentials, bounded length. Returns the parsed URL or a reason.
 */
export function checkRedirectUri(raw: unknown): { ok: true; url: URL } | { ok: false; reason: string } {
  if (typeof raw !== "string" || raw === "") return { ok: false, reason: "must be a non-empty string" };
  if (raw.length > MCP_OAUTH_LIMITS.maxRedirectUriLength) return { ok: false, reason: "is too long" };
  if (raw.includes("#")) return { ok: false, reason: "must not contain a fragment" };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "is not an absolute URI" };
  }
  if (url.username || url.password) return { ok: false, reason: "must not contain credentials" };
  if (url.protocol === "https:") return { ok: true, url };
  if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)) return { ok: true, url };
  return { ok: false, reason: "must use https, or http on localhost / 127.0.0.1 / [::1]" };
}

export function isLoopbackRedirect(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

/**
 * Whether the redirect URI of an authorization request is one the client registered: the exact string,
 * or for a registered http loopback URI the same URI with any port (RFC 8252 §7.3, native apps pick a
 * free port at run time). Nothing else is normalised.
 */
export function redirectUriAllowed(registered: readonly string[], presented: string): boolean {
  if (registered.includes(presented)) return true;
  if (!isLoopbackRedirect(presented) || presented.includes("#")) return false;
  const p = new URL(presented);
  return registered.some((r) => {
    if (!isLoopbackRedirect(r)) return false;
    const u = new URL(r);
    return (
      u.hostname === p.hostname &&
      u.pathname === p.pathname &&
      u.search === p.search &&
      !p.username &&
      !p.password
    );
  });
}

/** `uri` with `params` added to its query (existing parameters are kept). */
export function withQuery(uri: string, params: Record<string, string | null | undefined>): string {
  const url = new URL(uri);
  for (const [k, v] of Object.entries(params))
    if (v !== null && v !== undefined) url.searchParams.append(k, v);
  return url.href;
}

// ─────────────────────────────── Clients ───────────────────────────────

/** A client as the authorization endpoint sees it. */
export interface OAuthClient {
  id: string;
  name: string;
  kind: "registered" | "metadata-document";
  redirectUris: string[];
}

/** A refused registration or metadata document (RFC 7591 §3.2.2 error codes). */
export class ClientMetadataError extends Error {
  readonly code: "invalid_redirect_uri" | "invalid_client_metadata";
  constructor(code: ClientMetadataError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

/** Display name: control characters dropped, whitespace collapsed, bounded. */
export function cleanClientName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const name = raw.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "");
  const collapsed = name.replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  return [...collapsed].slice(0, MCP_OAUTH_LIMITS.maxClientNameLength).join("");
}

/**
 * The parts of client metadata (RFC 7591 §2) sharedoc uses, validated: redirect URIs, name, and that the
 * client is a public authorization-code client. Throws `ClientMetadataError`.
 */
export function parseClientMetadata(
  body: unknown,
  opts: { requireName: boolean; allowedAuthMethods: readonly string[] },
): { name: string | null; redirectUris: string[] } {
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw new ClientMetadataError("invalid_client_metadata", "Client metadata must be a JSON object");
  const m = body as Record<string, unknown>;
  const uris = m.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0)
    throw new ClientMetadataError("invalid_redirect_uri", "redirect_uris must list at least one URI");
  if (uris.length > MCP_OAUTH_LIMITS.maxRedirectUris)
    throw new ClientMetadataError(
      "invalid_redirect_uri",
      `At most ${MCP_OAUTH_LIMITS.maxRedirectUris} redirect URIs`,
    );
  for (const u of uris) {
    const r = checkRedirectUri(u);
    if (!r.ok) throw new ClientMetadataError("invalid_redirect_uri", `Redirect URI ${r.reason}`);
  }
  const listOf = (key: string): string[] | null => {
    const v = m[key];
    if (v === undefined) return null;
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string"))
      throw new ClientMetadataError("invalid_client_metadata", `${key} must be an array of strings`);
    return v as string[];
  };
  const grants = listOf("grant_types");
  if (grants && !grants.includes("authorization_code"))
    throw new ClientMetadataError(
      "invalid_client_metadata",
      "Only the authorization_code grant is supported",
    );
  const responses = listOf("response_types");
  if (responses && !responses.includes("code"))
    throw new ClientMetadataError("invalid_client_metadata", "Only the code response type is supported");
  const method = m.token_endpoint_auth_method;
  if (method !== undefined && (typeof method !== "string" || !opts.allowedAuthMethods.includes(method)))
    throw new ClientMetadataError(
      "invalid_client_metadata",
      "Only public clients are supported (token_endpoint_auth_method none)",
    );
  const name = cleanClientName(m.client_name);
  if (opts.requireName && !name)
    throw new ClientMetadataError("invalid_client_metadata", "client_name is required");
  return { name, redirectUris: [...new Set(uris as string[])] };
}

/** Registration ids: `mcpc_` + 32 alphanumerics; anything else is not a registered client. */
const CLIENT_ID_RE = /^mcpc_[A-Za-z0-9]{32}$/;
const CLIENT_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

function newClientId(): string {
  const bytes = randomBytes(32);
  let s = "";
  for (const b of bytes) s += CLIENT_ALPHABET[b % 62];
  return `mcpc_${s}`;
}

export interface RegisteredClient {
  id: string;
  name: string;
  redirectUris: string[];
  createdAt: Date;
}

/**
 * Dynamic client registration: a public client with its redirect URIs. Refused when the registry is
 * full (`MCP_OAUTH_LIMITS.maxRegisteredClients`; unused registrations are swept, `sweepOAuth`).
 */
export async function registerClient(
  sql: Sql,
  body: unknown,
  clientIp: string,
): Promise<RegisteredClient | "full"> {
  // A requested secret-based method is replaced by `none` in the answer (RFC 7591 §3.2.1): no secrets.
  const meta = parseClientMetadata(body, {
    requireName: false,
    allowedAuthMethods: ["none", "client_secret_basic", "client_secret_post"],
  });
  const [{ n } = { n: 0 }] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM oauth_clients`;
  if (n >= MCP_OAUTH_LIMITS.maxRegisteredClients) return "full";
  const id = newClientId();
  const name = meta.name ?? "Unnamed MCP client";
  const rows = await sql<{ created_at: Date }[]>`
    INSERT INTO oauth_clients (id, name, redirect_uris, client_ip)
    VALUES (${id}, ${name}, ${meta.redirectUris}, ${clientIp})
    RETURNING created_at`;
  return {
    id,
    name,
    redirectUris: meta.redirectUris,
    createdAt: (rows[0] as { created_at: Date }).created_at,
  };
}

async function getRegisteredClient(sql: Sql, id: string): Promise<OAuthClient | null> {
  if (!CLIENT_ID_RE.test(id)) return null;
  const rows = await sql<{ id: string; name: string; redirect_uris: string[] }[]>`
    SELECT id, name, redirect_uris FROM oauth_clients WHERE id = ${id}`;
  const r = rows[0];
  return r ? { id: r.id, name: r.name, kind: "registered", redirectUris: r.redirect_uris } : null;
}

/** Whether a `client_id` has the shape of a client ID metadata document URL (https with a path). */
export function isMetadataDocumentUrl(clientId: string): boolean {
  if (!clientId.startsWith("https://") || clientId.length > 2_000) return false;
  try {
    const url = new URL(clientId);
    return (
      url.href === clientId &&
      url.pathname !== "/" &&
      !url.hash &&
      !url.username &&
      !url.password &&
      !clientId.includes("#")
    );
  } catch {
    return false;
  }
}

export interface MetadataFetchOptions {
  /** Private and loopback addresses allowed (ALLOW_PRIVATE_WEBHOOKS, development only). */
  allowPrivate: boolean;
  /** Trusted certificate authorities for the fetch (tests); default: the system's. */
  ca?: string;
}

const metadataCache = new Map<string, { client: OAuthClient; until: number }>();
const MAX_CACHED_DOCUMENTS = 500;

/** Cache lifetime from `Cache-Control` (no-store / no-cache / max-age), bounded by the default. */
function cacheSeconds(header: string | string[] | undefined): number {
  const v = (Array.isArray(header) ? header.join(",") : (header ?? "")).toLowerCase();
  if (/no-store|no-cache/.test(v)) return 0;
  const m = /max-age=(\d+)/.exec(v);
  return m
    ? Math.min(Number(m[1]), MCP_OAUTH_LIMITS.metadataCacheSeconds)
    : MCP_OAUTH_LIMITS.metadataCacheSeconds;
}

/**
 * The client a client ID metadata document describes. The document is fetched from the `client_id`
 * URL itself (https only; private, loopback and link-local addresses refused unless allowed; the
 * connection pinned to the checked address; no redirects; bounded size and time) and must name that
 * exact URL as its `client_id`. Throws `ClientMetadataError` (`invalid_client_metadata`) on any problem.
 */
export async function fetchMetadataClient(
  clientId: string,
  opts: MetadataFetchOptions,
): Promise<OAuthClient> {
  const cached = metadataCache.get(clientId);
  if (cached && cached.until > Date.now()) return cached.client;
  const fail = (message: string) => new ClientMetadataError("invalid_client_metadata", message);
  if (!isMetadataDocumentUrl(clientId)) throw fail("The client_id is not an https URL with a path");
  let target;
  try {
    target = await resolveWebhookTarget(clientId, opts.allowPrivate);
  } catch (err) {
    throw fail(
      `The client metadata document cannot be fetched: ${(err as Error).message.replace(/^Webhook /, "")}`,
    );
  }
  let res;
  try {
    res = await getPinned(target, {
      headers: { accept: "application/json", "user-agent": "sharedoc (client metadata)" },
      timeoutMs: MCP_OAUTH_LIMITS.metadataFetchTimeoutMs,
      maxBytes: MCP_OAUTH_LIMITS.maxMetadataDocumentBytes,
      ...(opts.ca !== undefined ? { ca: opts.ca } : {}),
    });
  } catch (err) {
    throw fail(`The client metadata document cannot be fetched: ${(err as Error).message}`);
  }
  if (res.status !== 200) throw fail(`The client metadata document answered HTTP ${res.status}`);
  const type = String(res.headers["content-type"] ?? "").toLowerCase();
  if (!/^application\/([a-z0-9.+-]+\+)?json\b/.test(type))
    throw fail("The client metadata document is not served as JSON");
  let doc: unknown;
  try {
    doc = JSON.parse(res.body.toString("utf8"));
  } catch {
    throw fail("The client metadata document is not valid JSON");
  }
  if (!doc || typeof doc !== "object" || (doc as { client_id?: unknown }).client_id !== clientId)
    throw fail("The client metadata document does not name its own URL as client_id");
  // public clients only: private_key_jwt and secrets are not supported
  const meta = parseClientMetadata(doc, { requireName: true, allowedAuthMethods: ["none"] });
  const client: OAuthClient = {
    id: clientId,
    name: meta.name as string,
    kind: "metadata-document",
    redirectUris: meta.redirectUris,
  };
  const ttl = cacheSeconds(res.headers["cache-control"]);
  if (ttl > 0) {
    if (metadataCache.size >= MAX_CACHED_DOCUMENTS) {
      const oldest = metadataCache.keys().next().value;
      if (oldest !== undefined) metadataCache.delete(oldest);
    }
    metadataCache.set(clientId, { client, until: Date.now() + ttl * 1000 });
  }
  return client;
}

/** Drops cached metadata documents (tests). */
export function clearMetadataCache(): void {
  metadataCache.clear();
}

/** The client behind a `client_id`, or null when it is unknown. Throws `ClientMetadataError` for a bad document. */
export async function findClient(
  sql: Sql,
  clientId: string,
  opts: MetadataFetchOptions,
): Promise<OAuthClient | null> {
  if (isMetadataDocumentUrl(clientId)) return fetchMetadataClient(clientId, opts);
  return getRegisteredClient(sql, clientId);
}

// ─────────────────────────────── PKCE ───────────────────────────────

/** An S256 code challenge: base64url of a SHA-256 digest. */
export const CODE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
/** RFC 7636 §4.1 code verifier. */
const CODE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;

export function s256(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

export function verifierMatches(verifier: string, challenge: string): boolean {
  return CODE_VERIFIER_RE.test(verifier) && s256(verifier) === challenge;
}

// ─────────────────────────────── Pending requests ───────────────────────────────

function secret(): string {
  return randomBytes(32).toString("base64url");
}

const SECRET_RE = /^[A-Za-z0-9_-]{43}$/;
const hashOf = (purpose: string, value: string) => sha256Hex(`${purpose}|${value}`);

export interface PendingRequestInput {
  client: OAuthClient;
  redirectUri: string;
  codeChallenge: string;
  state: string | null;
  resource: string;
  /** The browser's binding value (cookie), created by the caller when the browser has none. */
  browser: string;
}

/** Stores an authorization request for the consent page; returns its id (part of the page URL). */
export async function createPendingRequest(sql: Sql, input: PendingRequestInput): Promise<string> {
  const id = secret();
  await sql`
    INSERT INTO oauth_requests (id_hash, browser_hash, client_id, client_name, client_kind, redirect_uri,
                                code_challenge, state, resource, expires_at)
    VALUES (${hashOf("request", id)}, ${hashOf("browser", input.browser)}, ${input.client.id},
            ${input.client.name}, ${input.client.kind}, ${input.redirectUri}, ${input.codeChallenge},
            ${input.state}, ${input.resource},
            now() + ${MCP_OAUTH_LIMITS.requestTtlSeconds} * interval '1 second')`;
  return id;
}

/** A new browser binding value (the `sd_oauth` cookie). */
export function newBrowserBinding(): string {
  return secret();
}

export function isBrowserBinding(value: string | undefined): value is string {
  return !!value && SECRET_RE.test(value);
}

export interface PendingRequest {
  clientId: string;
  clientName: string;
  clientKind: "registered" | "metadata-document";
  redirectUri: string;
  codeChallenge: string;
  state: string | null;
  resource: string;
  expiresAt: Date;
}

interface RawPendingRow {
  client_id: string;
  client_name: string;
  client_kind: "registered" | "metadata-document";
  redirect_uri: string;
  code_challenge: string;
  state: string | null;
  resource: string;
  expires_at: Date;
}

function mapPending(r: RawPendingRow): PendingRequest {
  return {
    clientId: r.client_id,
    clientName: r.client_name,
    clientKind: r.client_kind,
    redirectUri: r.redirect_uri,
    codeChallenge: r.code_challenge,
    state: r.state,
    resource: r.resource,
    expiresAt: r.expires_at,
  };
}

/** The unexpired request with this id, started by this browser; null otherwise. */
export async function getPendingRequest(
  sql: Sql,
  id: string,
  browser: string,
): Promise<PendingRequest | null> {
  if (!SECRET_RE.test(id)) return null;
  const rows = await sql<RawPendingRow[]>`
    SELECT * FROM oauth_requests
    WHERE id_hash = ${hashOf("request", id)} AND browser_hash = ${hashOf("browser", browser)}
      AND expires_at > now()`;
  return rows[0] ? mapPending(rows[0]) : null;
}

/** Takes the request out (a decision is made once); null when it is unknown, expired or another browser's. */
export async function takePendingRequest(
  sql: Sql,
  id: string,
  browser: string,
): Promise<PendingRequest | null> {
  if (!SECRET_RE.test(id)) return null;
  const rows = await sql<RawPendingRow[]>`
    DELETE FROM oauth_requests
    WHERE id_hash = ${hashOf("request", id)} AND browser_hash = ${hashOf("browser", browser)}
      AND expires_at > now()
    RETURNING *`;
  return rows[0] ? mapPending(rows[0]) : null;
}

/** What the consent page shows about a pending request. */
export function consentInfo(id: string, r: PendingRequest): OAuthConsentInfo {
  const redirect = new URL(r.redirectUri);
  return {
    id,
    client: {
      id: r.clientId,
      name: r.clientName,
      kind: r.clientKind,
      metadataHost: r.clientKind === "metadata-document" ? new URL(r.clientId).host : null,
    },
    redirect: { uri: r.redirectUri, host: redirect.host, loopback: isLoopbackRedirect(r.redirectUri) },
    resource: r.resource,
    expiresAt: r.expiresAt.toISOString(),
  };
}

// ─────────────────────────────── Codes and tokens ───────────────────────────────

/** Live API tokens, CLI logins and MCP logins of an account (`LIMITS.maxTokensPerUser` counts them). */
export async function countBearerTokens(sql: Sql, userId: string): Promise<number> {
  const [{ n } = { n: 0 }] = await sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM auth_tokens
    WHERE user_id = ${userId} AND kind IN ('pat', 'cli', 'mcp')
      AND (expires_at IS NULL OR expires_at > now())`;
  return n;
}

/** Issues the authorization code for an approved request (the user's decision). */
export async function createCode(sql: Sql, r: PendingRequest, userId: string): Promise<string> {
  const code = secret();
  await sql.begin(async (tx) => {
    await tx`
      INSERT INTO oauth_codes (code_hash, user_id, client_id, client_name, redirect_uri, code_challenge,
                               resource, expires_at)
      VALUES (${hashOf("code", code)}, ${userId}, ${r.clientId}, ${r.clientName}, ${r.redirectUri},
              ${r.codeChallenge}, ${r.resource},
              now() + ${MCP_OAUTH_LIMITS.codeTtlSeconds} * interval '1 second')`;
    await tx`UPDATE oauth_clients SET last_authorized_at = now() WHERE id = ${r.clientId}`;
  });
  return code;
}

export interface TokenRequest {
  code: string;
  clientId: string;
  redirectUri: string;
  codeVerifier: string;
  /** The `resource` of the token request (RFC 8707). */
  resource: string;
}

export type RedeemResult =
  | { ok: true; token: string; tokenId: string }
  | { ok: false; error: "invalid_grant" | "invalid_target"; description: string; revokedTokenId?: string };

/**
 * Redeems an authorization code for an MCP login, once. Every binding is checked (client, redirect URI,
 * PKCE verifier, resource; a mismatch burns the code); a code that was redeemed before revokes the
 * token it issued (RFC 6749 §4.1.2: the code leaked). The token is created in the transaction that marks the code used.
 */
export async function redeemCode(
  sql: Sql,
  config: Pick<Config, "auth" | "publicUrl">,
  req: TokenRequest,
): Promise<RedeemResult> {
  const auth = config.auth;
  if (!auth || !SECRET_RE.test(req.code))
    return { ok: false, error: "invalid_grant", description: "Unknown or expired authorization code" };
  return sql.begin(async (t): Promise<RedeemResult> => {
    const tx = t as unknown as Sql;
    const rows = await tx<
      {
        user_id: string;
        client_id: string;
        client_name: string;
        redirect_uri: string;
        code_challenge: string;
        resource: string;
        token_id: string | null;
        expired: boolean;
      }[]
    >`
      SELECT user_id, client_id, client_name, redirect_uri, code_challenge, resource, token_id,
             expires_at <= now() AS expired
      FROM oauth_codes WHERE code_hash = ${hashOf("code", req.code)} FOR UPDATE`;
    const row = rows[0];
    if (!row)
      return { ok: false, error: "invalid_grant", description: "Unknown or expired authorization code" };
    if (row.token_id !== null) {
      const revoked = await tx<
        { id: string }[]
      >`DELETE FROM auth_tokens WHERE id = ${row.token_id} RETURNING id`;
      return {
        ok: false,
        error: "invalid_grant",
        description: "The authorization code was already used; the login it issued is revoked",
        ...(revoked[0] ? { revokedTokenId: revoked[0].id } : {}),
      };
    }
    if (row.expired)
      return { ok: false, error: "invalid_grant", description: "The authorization code expired" };
    // A request that does not match the code burns it: no second guess at the verifier.
    const refuse = async (
      error: "invalid_grant" | "invalid_target",
      description: string,
    ): Promise<RedeemResult> => {
      await tx`DELETE FROM oauth_codes WHERE code_hash = ${hashOf("code", req.code)}`;
      return { ok: false, error, description };
    };
    if (row.client_id !== req.clientId)
      return refuse("invalid_grant", "The code was issued to another client");
    if (row.redirect_uri !== req.redirectUri)
      return refuse("invalid_grant", "redirect_uri does not match the authorization request");
    if (!verifierMatches(req.codeVerifier, row.code_challenge))
      return refuse("invalid_grant", "code_verifier does not match the code challenge");
    if (matchResource(config.publicUrl, req.resource) !== row.resource)
      return refuse("invalid_target", "resource does not match the authorization request");
    // One redemption per account at a time, so the limit below holds for codes approved side by side.
    await tx`SELECT 1 FROM users WHERE id = ${row.user_id} FOR UPDATE`;
    const user = await getUser(tx, row.user_id);
    if (!user) return { ok: false, error: "invalid_grant", description: "The account no longer exists" };
    if ((await countBearerTokens(tx, user.id)) >= LIMITS.maxTokensPerUser)
      return refuse(
        "invalid_grant",
        `The account already has ${LIMITS.maxTokensPerUser} API tokens, CLI logins and MCP logins; revoke some on the account page and log in again`,
      );
    const { token, row: tokenRow } = await createAuthToken(tx, {
      userId: user.id,
      kind: "mcp",
      name: row.client_name,
      ttlMs: auth.sessionTtlMs,
      oauthClientId: row.client_id,
      oauthResource: row.resource,
    });
    await tx`UPDATE oauth_codes SET token_id = ${tokenRow.id} WHERE code_hash = ${hashOf("code", req.code)}`;
    return { ok: true, token, tokenId: tokenRow.id };
  });
}

// ─────────────────────────────── Sweeper ───────────────────────────────

/**
 * Drops expired pending requests and codes (a code is kept a while past its expiry, so a late replay
 * still revokes what it issued), and registrations nobody uses: never authorized within a day, or no
 * authorization for `AUTH_SESSION_TTL` and no live MCP login issued to them. Returns how many rows went.
 */
export async function sweepOAuth(sql: Sql, sessionTtlMs: number): Promise<number> {
  const requests = await sql`DELETE FROM oauth_requests WHERE expires_at <= now()`;
  const codes = await sql`DELETE FROM oauth_codes WHERE expires_at <= now() - interval '1 hour'`;
  const clients = await sql`
    DELETE FROM oauth_clients c
    WHERE (c.last_authorized_at IS NULL
           AND c.created_at <= now() - ${MCP_OAUTH_LIMITS.unusedClientTtlSeconds} * interval '1 second')
       OR (c.last_authorized_at <= now() - ${sessionTtlMs} * interval '1 millisecond'
           AND NOT EXISTS (
             SELECT 1 FROM auth_tokens t
             WHERE t.oauth_client_id = c.id AND (t.expires_at IS NULL OR t.expires_at > now())))`;
  return requests.count + codes.count + clients.count;
}
