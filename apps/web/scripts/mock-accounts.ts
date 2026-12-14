/**
 * Accounts half of the in-memory mock API (docs/concept-accounts.md, contract in packages/shared):
 * users, a fake login provider, sessions, CLI logins, personal access tokens, the device flow and
 * personal folders. Doc-related account logic (roles, members, doc list) lives in mock-server.ts.
 *
 * Login is off unless `MOCK_AUTH=1` (or `POST /__mock/config {"auth":true}` at runtime, used by the
 * e2e script). The fake provider's login page lets you pick one of the seeded test users.
 */
import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  LIMITS,
  LOGIN_ERROR_PARAM,
  SESSION_COOKIE,
  TOKEN_PREFIX,
  USER_CODE_ALPHABET,
  avatarUrlFor,
  createFolderLinkSchema,
  createFolderSchema,
  createTokenSchema,
  deviceStartSchema,
  folderGrantSchema,
  deviceTokenSchema,
  isSafeReturnTo,
  normalizeUserCode,
  updateFolderSchema,
  type AboutAuth,
  type AccountRef,
  type AuthTokenInfo,
  type DeviceApprovalInfo,
  type DeviceStartResponse,
  type DeviceTokenResponse,
  type FolderLink,
  type FolderLinkRole,
  type FolderMember,
  type FolderMembersResponse,
  type FolderNode,
  type FolderRole,
  type Me,
  type OAuthConsentInfo,
  type OAuthDecisionResponse,
  type TokenKind,
  type User,
} from "@sharedoc/shared";

// ───────────────────────────── config ─────────────────────────────

export const authConfig = {
  enabled: process.env.MOCK_AUTH === "1",
  /** 1: one provider ("Mock SSO"); 2: adds a second one, to see the provider menu. */
  providers: Number(process.env.MOCK_PROVIDERS ?? 1),
  requireLoginForUpload: process.env.MOCK_REQUIRE_LOGIN === "1",
};

export function aboutAuth(): AboutAuth | null {
  if (!authConfig.enabled) return null;
  const providers = [{ name: "mock", label: "Mock SSO" }];
  if (authConfig.providers > 1) providers.push({ name: "forge", label: "Forge" });
  return { providers, requireLoginForUpload: authConfig.requireLoginForUpload };
}

// ───────────────────────────── helpers ─────────────────────────────

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const now = () => new Date().toISOString();
const ALPHA = "abcdefghijklmnopqrstuvwxyz0123456789";
export const newId = (n = 12) => Array.from(randomBytes(n), (b) => ALPHA[b % ALPHA.length]).join("");
const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const secret = (prefix: string) =>
  prefix + Array.from(randomBytes(40), (b) => ALNUM[b % ALNUM.length]).join("");

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
  res.end(JSON.stringify(body));
}
function fail(res: ServerResponse, status: number, error: string, message: string) {
  send(res, status, { ok: false, status, error, message });
}
async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}
function cookie(req: IncomingMessage, name: string) {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return undefined;
}
function redirect(res: ServerResponse, to: string, headers: Record<string, string | string[]> = {}) {
  res.writeHead(302, { location: to, ...headers });
  res.end();
}
const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// ───────────────────────────── users ─────────────────────────────

export interface MockUser {
  id: string;
  name: string;
  email: string | null;
  emailVerified: boolean;
  /** Avatar background colour (the mock draws an SVG); null = no avatar (clients show initials). */
  avatar: string | null;
  avatarVersion: string;
  createdAt: string;
  lastLoginAt: string | null;
  identities: string[];
}

export const users = new Map<string, MockUser>();

/** Test users offered by the fake provider. */
export const SEED_USERS: Omit<MockUser, "createdAt" | "lastLoginAt" | "identities" | "avatarVersion">[] = [
  { id: "u_ana", name: "Ana Example", email: "ana@example.org", emailVerified: true, avatar: "#7c3aed" },
  { id: "u_ben", name: "Ben Builder", email: "ben@example.org", emailVerified: true, avatar: null },
  { id: "u_cleo", name: "Cleo Reviewer", email: "cleo@example.org", emailVerified: true, avatar: "#0891b2" },
  { id: "u_dan", name: "Dan Unverified", email: "dan@example.net", emailVerified: false, avatar: null },
];

export function accountRef(u: MockUser): AccountRef {
  return { id: u.id, name: u.name, avatarUrl: u.avatar ? avatarUrlFor(u.id, u.avatarVersion) : null };
}
function userDto(u: MockUser): User {
  return { ...accountRef(u), email: u.email, emailVerified: u.emailVerified };
}
function meDto(u: MockUser): Me {
  return {
    ...userDto(u),
    createdAt: u.createdAt,
    lastLoginAt: u.lastLoginAt,
    identities: u.identities.map((provider) => ({ provider })),
  };
}
export function userByVerifiedEmail(email: string) {
  const e = email.toLowerCase();
  return [...users.values()].find((u) => u.emailVerified && u.email?.toLowerCase() === e) ?? null;
}

/** Creates (or refreshes) a seeded user as a login would. */
function loginUser(seedId: string, provider: string): MockUser | null {
  const seed = SEED_USERS.find((u) => u.id === seedId);
  if (!seed) return null;
  let u = users.get(seed.id);
  if (!u) {
    u = { ...seed, avatarVersion: "1", createdAt: now(), lastLoginAt: null, identities: [] };
    users.set(u.id, u);
    hooks.onUserCreated?.(u);
  }
  u.lastLoginAt = now();
  if (!u.identities.includes(provider)) u.identities.push(provider);
  applyFolderInvites(u);
  return u;
}

/** Hooks into the doc half (pending invites, account deletion). */
export const hooks: {
  onUserCreated?: (u: MockUser) => void;
  onUserDeleted?: (u: MockUser) => number;
  /** Tokens (by hash) were revoked: like the server, their realtime connections close with 4401. */
  onTokensRevoked?: (hashes: string[]) => void;
} = {};

/** Deletes tokens and tells the doc half, which closes their realtime connections. */
function revokeTokens(hashes: string[]) {
  for (const h of hashes) tokens.delete(h);
  if (hashes.length) hooks.onTokensRevoked?.(hashes);
}

// ───────────────────────────── tokens ─────────────────────────────

interface TokenRec {
  id: string;
  hash: string;
  userId: string;
  kind: TokenKind;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
}
const tokens = new Map<string, TokenRec>();

/** MCP login requests waiting on the consent page (`/authorize?request=<id>`), made by `/__mock/oauth-request`. */
interface OAuthRequestRec {
  id: string;
  clientName: string;
  clientId: string;
  kind: "registered" | "metadata-document";
  redirectUri: string;
  state: string;
  expiresAt: string;
}
const oauthRequests = new Map<string, OAuthRequestRec>();

function issueToken(userId: string, kind: TokenKind, name: string, expiresAt: string | null = null) {
  const value = secret(TOKEN_PREFIX[kind]);
  const rec: TokenRec = {
    id: `t_${newId(10)}`,
    hash: sha(value),
    userId,
    kind,
    name: name.slice(0, LIMITS.maxTokenNameLength),
    createdAt: now(),
    lastUsedAt: null,
    expiresAt,
  };
  tokens.set(rec.hash, rec);
  return { value, rec };
}
function tokenInfo(rec: TokenRec, current: TokenRec | null): AuthTokenInfo {
  return {
    id: rec.id,
    kind: rec.kind,
    name: rec.name,
    createdAt: rec.createdAt,
    lastUsedAt: rec.lastUsedAt,
    expiresAt: rec.expiresAt,
    current: rec === current,
  };
}

export interface AuthContext {
  user: MockUser;
  token: TokenRec;
  /** `session` (browser cookie) or a bearer token (`cli` / `pat`): agents keep their own name. */
  via: "session" | "bearer";
}

/**
 * The account of a request: the session cookie (only from allowed origins when `cookieAllowed` is
 * false) or `Authorization: Bearer sdu_…|sdp_…`. Always null while login is off.
 */
export function authOf(req: IncomingMessage, opts: { cookieAllowed?: boolean } = {}): AuthContext | null {
  if (!authConfig.enabled) return null;
  const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
  const value = bearer ?? (opts.cookieAllowed === false ? undefined : cookie(req, SESSION_COOKIE));
  if (!value) return null;
  const rec = tokens.get(sha(value));
  if (!rec) return null;
  if (bearer && rec.kind === "session") return null;
  if (!bearer && rec.kind !== "session") return null;
  if (rec.expiresAt && Date.parse(rec.expiresAt) < Date.now()) return null;
  const user = users.get(rec.userId);
  if (!user) return null;
  rec.lastUsedAt = now();
  return { user, token: rec, via: bearer ? "bearer" : "session" };
}

/** True when the request sent a bearer token that is unknown / revoked (→ 401 `invalid-token`). */
export function hasInvalidBearer(req: IncomingMessage) {
  if (!authConfig.enabled) return false;
  const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
  return !!bearer && !authOf(req);
}

function expiresAtFor(expiresIn: string | undefined): string | null {
  if (!expiresIn || expiresIn === "never") return null;
  const m = /^(\d+)([mhdw])$/.exec(expiresIn)!;
  const unit = { m: 60e3, h: 3600e3, d: 86400e3, w: 7 * 86400e3 }[m[2] as "m" | "h" | "d" | "w"];
  return new Date(Date.now() + Number(m[1]) * unit).toISOString();
}

// ───────────────────────────── device flow ─────────────────────────────

interface DeviceCode {
  deviceCodeHash: string;
  userCode: string;
  deviceName: string;
  clientIp: string;
  createdAt: string;
  expiresAt: string;
  status: "pending" | "approved" | "denied" | "used";
  userId: string | null;
}
const deviceCodes: DeviceCode[] = [];

function userCode() {
  const pick = () => USER_CODE_ALPHABET[randomBytes(1)[0]! % USER_CODE_ALPHABET.length];
  return `${Array.from({ length: 4 }, pick).join("")}-${Array.from({ length: 4 }, pick).join("")}`;
}
function liveCode(code: string) {
  const d = deviceCodes.find((x) => x.userCode === code);
  if (!d || d.status !== "pending" || Date.parse(d.expiresAt) < Date.now()) return null;
  return d;
}

/** Test-only: starts a device flow as the CLI would (used by the e2e script and screenshots). */
export function startDevice(deviceName: string, clientIp: string, publicUrl: string): DeviceStartResponse {
  const deviceCode = secret("sdd_");
  const d: DeviceCode = {
    deviceCodeHash: sha(deviceCode),
    userCode: userCode(),
    deviceName,
    clientIp,
    createdAt: now(),
    expiresAt: new Date(Date.now() + LIMITS.deviceCodeTtlSeconds * 1000).toISOString(),
    status: "pending",
    userId: null,
  };
  deviceCodes.push(d);
  return {
    deviceCode,
    userCode: d.userCode,
    verificationUrl: `${publicUrl}/activate`,
    verificationUrlComplete: `${publicUrl}/activate?code=${d.userCode}`,
    interval: LIMITS.devicePollIntervalSeconds,
    expiresIn: LIMITS.deviceCodeTtlSeconds,
  };
}

// ───────────────────────────── folders & per-user doc entries ─────────────────────────────

export interface FolderRec {
  id: string;
  userId: string;
  parentId: string | null;
  name: string;
  /** Set at the first grant or invite (folder sharing); null: personal, its creator is its owner. */
  sharedAt?: string | null;
}
export const folders = new Map<string, FolderRec>();

/** `user_docs`: one row per (user, doc) the user opened, pinned or filed. */
export interface UserDoc {
  userId: string;
  docId: string;
  folderId: string | null;
  pinned: boolean;
  lastOpenedAt: string | null;
  seenVersion: number;
  seenCommentSeq: number;
  /**
   * Fingerprint of the password the doc had at the last open (null = none), like the server's
   * `user_docs.password_key`: a protected doc without a grant is listed as a locked placeholder
   * unless this matches its current password.
   */
  passwordKey: string | null;
}
export const userDocs = new Map<string, UserDoc>();
export const userDocKey = (userId: string, docId: string) => `${userId}:${docId}`;
export function userDocOf(userId: string, docId: string, create = false): UserDoc | null {
  const key = userDocKey(userId, docId);
  let e = userDocs.get(key) ?? null;
  if (!e && create) {
    e = {
      userId,
      docId,
      folderId: null,
      pinned: false,
      lastOpenedAt: null,
      seenVersion: 0,
      seenCommentSeq: 0,
      passwordKey: null,
    };
    userDocs.set(key, e);
  }
  return e;
}

function depthOf(f: FolderRec): number {
  let d = 1;
  for (let p = f.parentId; p; p = folders.get(p)?.parentId ?? null) d++;
  return d;
}
function subtreeHeight(id: string): number {
  const kids = [...folders.values()].filter((f) => f.parentId === id);
  return 1 + Math.max(0, ...kids.map((k) => subtreeHeight(k.id)));
}
function isDescendant(id: string, ancestor: string) {
  for (let p: string | null = id; p; p = folders.get(p)?.parentId ?? null) if (p === ancestor) return true;
  return false;
}
function siblingNameTaken(userId: string, parentId: string | null, name: string, except?: string) {
  return [...folders.values()].some(
    (f) => f.userId === userId && f.parentId === parentId && f.name === name && f.id !== except,
  );
}
export function folderTree(userId: string, docExists: (id: string) => boolean): FolderNode[] {
  const mine = [...folders.values()].filter((f) => f.userId === userId);
  const build = (parentId: string | null): FolderNode[] =>
    mine
      .filter((f) => f.parentId === parentId)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((f) => ({
        id: f.id,
        name: f.name,
        parentId: f.parentId,
        docCount: [...userDocs.values()].filter(
          (e) => e.userId === userId && e.folderId === f.id && docExists(e.docId),
        ).length,
        shared: !!f.sharedAt,
        role: roleOn(f.id, userId) ?? "owner",
        workspaceId: chainOf(f.id).find((x) => x.sharedAt)?.id ?? null,
        children: build(f.id),
      }));
  return build(null);
}
function folderNode(f: FolderRec, docExists: (id: string) => boolean): FolderNode {
  const find = (nodes: FolderNode[]): FolderNode | null => {
    for (const n of nodes) {
      if (n.id === f.id) return n;
      const hit = find(n.children);
      if (hit) return hit;
    }
    return null;
  };
  return find(folderTree(f.userId, docExists))!;
}

// ───────────────────────────── avatar ─────────────────────────────

function avatarSvg(u: MockUser) {
  const initials = u.name
    .split(/\s+/)
    .map((p) => p[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${u.avatar}"/><stop offset="1" stop-color="#f59e0b"/></linearGradient></defs><rect width="64" height="64" fill="url(#g)"/><circle cx="32" cy="25" r="11" fill="#fff" fill-opacity=".85"/><path d="M12 58c3-12 11-18 20-18s17 6 20 18z" fill="#fff" fill-opacity=".85"/><title>${esc(initials)}</title></svg>`;
}

// ───────────────────────────── the fake provider ─────────────────────────────

function providerPage(provider: string, label: string, returnTo: string) {
  const options = SEED_USERS.map(
    (u) =>
      `<li><a data-user="${u.id}" href="/api/auth/callback/${provider}?user=${u.id}&returnTo=${encodeURIComponent(returnTo)}"><b>${esc(u.name)}</b><span>${esc(u.email ?? "")}${u.emailVerified ? "" : " (unverified)"}</span></a></li>`,
  ).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(label)} — mock login</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:26rem;margin:3rem auto;padding:0 1rem;color:#1f2328}h1{font-size:1.2rem}ul{list-style:none;padding:0;display:grid;gap:.5rem}a{display:flex;flex-direction:column;padding:.7rem .9rem;border:1px solid #d0d7de;border-radius:10px;color:inherit;text-decoration:none}a:hover{background:#f6f8fa}span{color:#656d76;font-size:.85rem}.cancel{border:0;color:#cf222e;padding:.3rem 0}</style></head>
<body><h1>${esc(label)} (mock provider)</h1><p>Sign in to sharedoc as:</p><ul>${options}</ul>
<a class="cancel" href="/api/auth/callback/${provider}?error=access_denied&returnTo=${encodeURIComponent(returnTo)}">Cancel login</a></body></html>`;
}

function withLoginError(returnTo: string, error: string) {
  const url = new URL(returnTo, "http://x");
  url.searchParams.set(LOGIN_ERROR_PARAM, error);
  return url.pathname + url.search + url.hash;
}

// ───────────────────────────── routes ─────────────────────────────

/**
 * Handles `/api/auth/*`, `/api/me` (profile, tokens, folders), `/api/users/:id/avatar` and the
 * test-only `/__mock/*` endpoints. Returns false for anything else (incl. `/api/me/docs*`).
 */
export async function handleAccountRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: { publicUrl: string; docExists: (id: string) => boolean; originAllowed: boolean },
): Promise<boolean> {
  const p = url.pathname;
  const m = req.method ?? "GET";

  if (p === "/__mock/config" && m === "POST") {
    const body = (await readBody(req)) as Partial<typeof authConfig> & { auth?: boolean };
    if (typeof body.auth === "boolean") authConfig.enabled = body.auth;
    if (typeof body.providers === "number") authConfig.providers = body.providers;
    if (typeof body.requireLoginForUpload === "boolean")
      authConfig.requireLoginForUpload = body.requireLoginForUpload;
    send(res, 200, { ok: true, ...authConfig });
    return true;
  }
  if (p === "/__mock/session" && m === "POST") {
    // Test-only: log a seeded user in without the browser; returns a session cookie value and a PAT.
    const body = (await readBody(req)) as { user?: string };
    const u = loginUser(body.user ?? "u_ana", "mock");
    if (!u) return (fail(res, 404, "not-found", "unknown test user"), true);
    send(res, 200, {
      session: issueToken(u.id, "session", "Test session").value,
      token: issueToken(u.id, "pat", "Test token").value,
      user: userDto(u),
    });
    return true;
  }
  if (p === "/__mock/oauth-request" && m === "POST") {
    // Test-only: an MCP client's authorization request, as the server's /api/oauth/authorize stores it.
    const body = (await readBody(req)) as { clientName?: string; redirectUri?: string; clientId?: string };
    const metadata = body.clientId?.startsWith("https://");
    const rec: OAuthRequestRec = {
      id: newId(24),
      clientName: body.clientName ?? "Claude Desktop",
      clientId: body.clientId ?? `mcpc_${newId(24)}`,
      kind: metadata ? "metadata-document" : "registered",
      redirectUri: body.redirectUri ?? "http://127.0.0.1:33418/callback",
      state: newId(12),
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    };
    oauthRequests.set(rec.id, rec);
    send(res, 200, { id: rec.id });
    return true;
  }
  if (p === "/__mock/mcp-login" && m === "POST") {
    // Test-only: an MCP login (as after an approved consent and the token exchange).
    const body = (await readBody(req)) as { user?: string; clientName?: string };
    const u = users.get(body.user ?? "u_ana");
    if (!u) return (fail(res, 404, "not-found", "unknown test user"), true);
    const expires = new Date(Date.now() + 30 * 86_400_000).toISOString();
    send(res, 200, { token: issueToken(u.id, "mcp", body.clientName ?? "Claude Desktop", expires).value });
    return true;
  }
  if (p === "/__mock/device" && m === "POST") {
    const body = (await readBody(req)) as { deviceName?: string; clientIp?: string };
    send(res, 200, startDevice(body.deviceName ?? "laptop", body.clientIp ?? "203.0.113.7", ctx.publicUrl));
    return true;
  }

  const avatar = /^\/api\/users\/([^/]+)\/avatar$/.exec(p);
  const accountPath =
    p.startsWith("/api/auth/") ||
    p.startsWith("/api/oauth/") ||
    p === "/api/me" ||
    p.startsWith("/api/me/") ||
    p.startsWith("/api/folders/") ||
    avatar;
  if (!accountPath) return false;
  if (p.startsWith("/api/me/docs")) return false;
  if (!authConfig.enabled) return (fail(res, 404, "not-found", "Not found"), true);

  if (avatar) {
    const u = users.get(decodeURIComponent(avatar[1]!));
    if (!u?.avatar) return (fail(res, 404, "not-found", "No avatar"), true);
    res.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "public, max-age=3600" });
    res.end(avatarSvg(u));
    return true;
  }

  // ── web login ──
  const login = /^\/api\/auth\/login\/([^/]+)$/.exec(p);
  if (login && m === "GET") {
    const provider = decodeURIComponent(login[1]!);
    const returnTo = isSafeReturnTo(url.searchParams.get("returnTo"))
      ? url.searchParams.get("returnTo")!
      : "/";
    const known = aboutAuth()!.providers.find((x) => x.name === provider);
    if (!known) return (redirect(res, withLoginError(returnTo, "unknown-provider")), true);
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(providerPage(provider, known.label, returnTo));
    return true;
  }
  const callback = /^\/api\/auth\/callback\/([^/]+)$/.exec(p);
  if (callback && m === "GET") {
    const provider = decodeURIComponent(callback[1]!);
    const returnTo = isSafeReturnTo(url.searchParams.get("returnTo"))
      ? url.searchParams.get("returnTo")!
      : "/";
    if (!aboutAuth()!.providers.some((x) => x.name === provider))
      return (redirect(res, withLoginError(returnTo, "unknown-provider")), true);
    if (url.searchParams.get("error"))
      return (redirect(res, withLoginError(returnTo, "provider-error")), true);
    const u = loginUser(url.searchParams.get("user") ?? "", provider);
    if (!u) return (redirect(res, withLoginError(returnTo, "invalid-response")), true);
    const ua = req.headers["user-agent"] ?? "";
    const browser = /Chrome/.test(ua) ? "Chrome" : /Firefox/.test(ua) ? "Firefox" : "Browser";
    const os = /Linux/.test(ua) ? "Linux" : /Mac/.test(ua) ? "macOS" : /Windows/.test(ua) ? "Windows" : "";
    const { value } = issueToken(u.id, "session", os ? `${browser} on ${os}` : browser);
    redirect(res, returnTo, {
      "set-cookie": `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`,
    });
    return true;
  }
  if (p === "/api/auth/logout" && m === "POST") {
    const auth = authOf(req, { cookieAllowed: ctx.originAllowed });
    if (auth) revokeTokens([auth.token.hash]);
    send(
      res,
      200,
      { ok: true },
      { "set-cookie": `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` },
    );
    return true;
  }

  // ── device flow (CLI side, no auth) ──
  if (p === "/api/auth/device" && m === "POST") {
    const parsed = deviceStartSchema.safeParse(await readBody(req));
    if (!parsed.success) return (fail(res, 400, "invalid-request", "deviceName is required"), true);
    send(res, 200, startDevice(parsed.data.deviceName, req.socket.remoteAddress ?? "unknown", ctx.publicUrl));
    return true;
  }
  if (p === "/api/auth/device/token" && m === "POST") {
    const parsed = deviceTokenSchema.safeParse(await readBody(req));
    if (!parsed.success) return (fail(res, 400, "invalid-request", "deviceCode is required"), true);
    const d = deviceCodes.find((x) => x.deviceCodeHash === sha(parsed.data.deviceCode));
    let out: DeviceTokenResponse;
    if (!d || d.status === "used" || Date.parse(d.expiresAt) < Date.now()) out = { status: "expired" };
    else if (d.status === "denied") out = { status: "denied" };
    else if (d.status === "pending") out = { status: "authorization-pending" };
    else {
      const u = users.get(d.userId!)!;
      d.status = "used";
      out = { status: "approved", token: issueToken(u.id, "cli", d.deviceName).value, user: userDto(u) };
    }
    send(res, 200, out);
    return true;
  }

  // Everything below needs an account.
  const auth = authOf(req, { cookieAllowed: ctx.originAllowed });
  if (!auth) {
    if (hasInvalidBearer(req)) fail(res, 401, "invalid-token", "The token is unknown, revoked or expired");
    else fail(res, 401, "login-required", "Log in first");
    return true;
  }
  const me = auth.user;

  if (p.startsWith("/api/folders/")) return handleFolderMembers(req, res, p, m, me);

  const oauth = /^\/api\/oauth\/requests\/([^/]+?)(?:\/(approve|deny))?$/.exec(p);
  if (oauth) {
    // like the server: only a browser session sees or decides a login request
    if (auth.via !== "session")
      return (fail(res, 401, "login-required", "Approve MCP logins in the browser"), true);
    const r = oauthRequests.get(decodeURIComponent(oauth[1]!));
    if (!r || Date.parse(r.expiresAt) < Date.now())
      return (fail(res, 404, "oauth-request-invalid", "Unknown or expired login request"), true);
    const redirect = new URL(r.redirectUri);
    if (!oauth[2] && m === "GET") {
      const info: OAuthConsentInfo = {
        id: r.id,
        client: {
          id: r.clientId,
          name: r.clientName,
          kind: r.kind,
          metadataHost: r.kind === "metadata-document" ? new URL(r.clientId).host : null,
        },
        redirect: {
          uri: r.redirectUri,
          host: redirect.host,
          loopback: ["localhost", "127.0.0.1", "[::1]"].includes(redirect.hostname),
        },
        resource: `${ctx.publicUrl}/mcp/account`,
        expiresAt: r.expiresAt,
      };
      send(res, 200, info);
      return true;
    }
    if (oauth[2] && m === "POST") {
      oauthRequests.delete(r.id);
      if (oauth[2] === "approve") {
        const expires = new Date(Date.now() + 30 * 86_400_000).toISOString();
        issueToken(me.id, "mcp", r.clientName, expires);
        redirect.searchParams.set("code", newId(32));
      } else redirect.searchParams.set("error", "access_denied");
      redirect.searchParams.set("state", r.state);
      redirect.searchParams.set("iss", ctx.publicUrl);
      const out: OAuthDecisionResponse = {
        ok: true,
        status: oauth[2] === "approve" ? "approved" : "denied",
        redirectTo: redirect.href,
      };
      send(res, 200, out);
      return true;
    }
  }

  const device = /^\/api\/auth\/device\/([^/]+?)(?:\/(approve|deny))?$/.exec(p);
  if (device) {
    // like the server: only a browser session looks up or decides a code (a bearer token gets 401)
    if (auth.via !== "session")
      return (fail(res, 401, "login-required", "Approve device logins in the browser"), true);
    const code = normalizeUserCode(decodeURIComponent(device[1]!));
    const d = code ? liveCode(code) : null;
    if (!d) return (fail(res, 404, "device-code-invalid", "This code is unknown, used or expired."), true);
    if (!device[2] && m === "GET") {
      const info: DeviceApprovalInfo = {
        userCode: d.userCode,
        deviceName: d.deviceName,
        clientIp: d.clientIp,
        createdAt: d.createdAt,
        expiresAt: d.expiresAt,
      };
      send(res, 200, info);
      return true;
    }
    if (device[2] && m === "POST") {
      d.status = device[2] === "approve" ? "approved" : "denied";
      d.userId = me.id;
      send(res, 200, { ok: true, status: d.status });
      return true;
    }
  }

  // ── profile ──
  if (p === "/api/me" && m === "GET") return (send(res, 200, meDto(me)), true);
  if (p === "/api/me" && m === "DELETE") {
    const deletedDocs = hooks.onUserDeleted?.(me) ?? 0;
    revokeTokens([...tokens].filter(([, t]) => t.userId === me.id).map(([h]) => h));
    for (const [id, f] of folders) if (f.userId === me.id) folders.delete(id);
    for (const [k, e] of userDocs) if (e.userId === me.id) userDocs.delete(k);
    users.delete(me.id);
    send(res, 200, { ok: true, deletedDocs }, { "set-cookie": `${SESSION_COOKIE}=; Path=/; Max-Age=0` });
    return true;
  }

  // ── tokens ──
  if (p === "/api/me/tokens" && m === "GET") {
    const list = [...tokens.values()]
      .filter((t) => t.userId === me.id)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((t) => tokenInfo(t, auth.token));
    send(res, 200, { tokens: list });
    return true;
  }
  if (p === "/api/me/tokens" && m === "POST") {
    const parsed = createTokenSchema.safeParse(await readBody(req));
    if (!parsed.success)
      return (fail(res, 400, "invalid-request", parsed.error.issues[0]?.message ?? "Invalid request"), true);
    const count = [...tokens.values()].filter((t) => t.userId === me.id && t.kind !== "session").length;
    if (count >= LIMITS.maxTokensPerUser) return (fail(res, 400, "invalid-request", "Too many tokens"), true);
    const { value, rec } = issueToken(me.id, "pat", parsed.data.name, expiresAtFor(parsed.data.expiresIn));
    send(res, 201, { token: value, info: tokenInfo(rec, auth.token) });
    return true;
  }
  if (p === "/api/me/tokens" && m === "DELETE") {
    const kind = url.searchParams.get("kind");
    const hashes = [...tokens]
      .filter(([, t]) => t.userId === me.id && t !== auth.token && (!kind || t.kind === kind))
      .map(([h]) => h);
    revokeTokens(hashes);
    const revoked = hashes.length;
    send(res, 200, { ok: true, revoked });
    return true;
  }
  const tok = /^\/api\/me\/tokens\/([^/]+)$/.exec(p);
  if (tok && m === "DELETE") {
    const t = [...tokens.values()].find((x) => x.id === tok[1] && x.userId === me.id);
    if (!t) return (fail(res, 404, "not-found", "Token not found"), true);
    revokeTokens([t.hash]);
    const headers: Record<string, string> =
      t === auth.token ? { "set-cookie": `${SESSION_COOKIE}=; Path=/; Max-Age=0` } : {};
    send(res, 200, { ok: true, id: t.id, revoked: true }, headers);
    return true;
  }

  // ── folders ──
  if (p === "/api/me/folders" && m === "GET") {
    send(res, 200, { folders: folderTree(me.id, ctx.docExists) });
    return true;
  }
  if (p === "/api/me/folders" && m === "POST") {
    const parsed = createFolderSchema.safeParse(await readBody(req));
    if (!parsed.success)
      return (fail(res, 400, "invalid-request", parsed.error.issues[0]?.message ?? "Invalid request"), true);
    const parentId = parsed.data.parentId ?? null;
    const parent = parentId ? folders.get(parentId) : null;
    if (parentId && (!parent || parent.userId !== me.id))
      return (fail(res, 404, "not-found", "Parent folder not found"), true);
    if ([...folders.values()].filter((f) => f.userId === me.id).length >= LIMITS.maxFoldersPerUser)
      return (fail(res, 400, "invalid-request", "Too many folders"), true);
    if (parent && depthOf(parent) + 1 > LIMITS.maxFolderDepth)
      return (
        fail(res, 400, "folder-too-deep", `Folders nest at most ${LIMITS.maxFolderDepth} levels`),
        true
      );
    if (siblingNameTaken(me.id, parentId, parsed.data.name))
      return (
        fail(res, 409, "folder-exists", `A folder named “${parsed.data.name}” already exists here`),
        true
      );
    const f: FolderRec = { id: `f_${newId(10)}`, userId: me.id, parentId, name: parsed.data.name };
    folders.set(f.id, f);
    send(res, 201, folderNode(f, ctx.docExists));
    return true;
  }
  const fm = /^\/api\/me\/folders\/([^/]+)$/.exec(p);
  if (fm) {
    const f = folders.get(fm[1]!);
    if (!f || f.userId !== me.id) return (fail(res, 404, "not-found", "Folder not found"), true);
    if (
      (m === "PATCH" || m === "DELETE") &&
      chainOf(f.id).some((x) => x.sharedAt) &&
      roleOn(f.id, me.id) !== "owner"
    )
      return (fail(res, 403, "forbidden", "Only an owner can rename, move or delete a shared folder"), true);
    if (m === "PATCH") {
      const parsed = updateFolderSchema.safeParse(await readBody(req));
      if (!parsed.success)
        return (
          fail(res, 400, "invalid-request", parsed.error.issues[0]?.message ?? "Invalid request"),
          true
        );
      const name = parsed.data.name ?? f.name;
      const parentId = parsed.data.parentId === undefined ? f.parentId : parsed.data.parentId;
      if (parentId) {
        const parent = folders.get(parentId);
        if (!parent || parent.userId !== me.id)
          return (fail(res, 404, "not-found", "Parent folder not found"), true);
        if (isDescendant(parentId, f.id))
          return (fail(res, 400, "folder-cycle", "A folder cannot be moved into itself"), true);
        if (depthOf(parent) + subtreeHeight(f.id) > LIMITS.maxFolderDepth)
          return (
            fail(res, 400, "folder-too-deep", `Folders nest at most ${LIMITS.maxFolderDepth} levels`),
            true
          );
      }
      if (siblingNameTaken(me.id, parentId, name, f.id))
        return (fail(res, 409, "folder-exists", `A folder named “${name}” already exists there`), true);
      f.name = name;
      f.parentId = parentId;
      send(res, 200, folderNode(f, ctx.docExists));
      return true;
    }
    if (m === "DELETE") {
      for (const child of [...folders.values()].filter((x) => x.parentId === f.id)) {
        let name = child.name;
        for (let n = 2; siblingNameTaken(me.id, f.parentId, name, child.id); n++)
          name = `${child.name} (${n})`;
        child.name = name;
        child.parentId = f.parentId;
      }
      for (const e of userDocs.values())
        if (e.userId === me.id && e.folderId === f.id) e.folderId = f.parentId;
      folders.delete(f.id);
      folderGrants.delete(f.id);
      folderInvites.delete(f.id);
      send(res, 200, { ok: true, id: f.id, deleted: true });
      return true;
    }
  }

  fail(res, 404, "not-found", "Not found");
  return true;
}

// ───────────────────────────── shared folders ─────────────────────────────
// As apps/server/src/folderSharing.ts: grants and invites per folder, roles inherited down the tree,
// a shared folder keeps an owner (409 last-owner), every route 404s for callers without a role.

interface FolderGrantRec {
  role: FolderRole;
  grantedBy: string | null;
  createdAt: string;
}
/** folder id → user id → grant. */
export const folderGrants = new Map<string, Map<string, FolderGrantRec>>();
/** folder id → lower-cased email → pending grant. */
export const folderInvites = new Map<string, Map<string, FolderGrantRec>>();

const RANK: Record<FolderRole, number> = { viewer: 1, editor: 2, owner: 3 };

/** The folder and its ancestors, root first. */
function chainOf(id: string): FolderRec[] {
  const out: FolderRec[] = [];
  for (let f = folders.get(id); f; f = f.parentId ? folders.get(f.parentId) : undefined) out.unshift(f);
  return out;
}

type RoleAt = { role: FolderRole; source: string };
/** Effective roles per chain folder (same order as `chainOf`). */
function resolveRoles(chain: FolderRec[], fallback = true): Map<string, RoleAt>[] {
  const out: Map<string, RoleAt>[] = [];
  let parent = new Map<string, RoleAt>();
  const raise = (map: Map<string, RoleAt>, user: string, role: FolderRole, source: string) => {
    const cur = map.get(user);
    if (!cur || RANK[role] >= RANK[cur.role]) map.set(user, { role, source });
  };
  for (const f of chain) {
    const map = new Map(parent);
    if (!f.sharedAt) raise(map, f.userId, "owner", f.id);
    else {
      for (const [user, g] of folderGrants.get(f.id) ?? []) raise(map, user, g.role, f.id);
      if (fallback && ![...map.values()].some((r) => r.role === "owner")) raise(map, f.userId, "owner", f.id);
    }
    out.push(map);
    parent = map;
  }
  return out;
}

function roleOn(folderId: string, userId: string): FolderRole | null {
  const roles = resolveRoles(chainOf(folderId));
  return roles[roles.length - 1]?.get(userId)?.role ?? null;
}

function hasRealOwner(folderId: string): boolean {
  const roles = resolveRoles(chainOf(folderId), false);
  return [...(roles[roles.length - 1]?.values() ?? [])].some((r) => r.role === "owner");
}

function ensureShared(f: FolderRec) {
  if (f.sharedAt) return;
  f.sharedAt = now();
  const grants = folderGrants.get(f.id) ?? new Map<string, FolderGrantRec>();
  if (!grants.has(f.userId)) grants.set(f.userId, { role: "owner", grantedBy: f.userId, createdAt: now() });
  folderGrants.set(f.id, grants);
}

function applyFolderInvites(u: MockUser) {
  if (!u.emailVerified || !u.email) return;
  const email = u.email.toLowerCase();
  for (const [folderId, invites] of folderInvites) {
    const inv = invites.get(email);
    if (!inv) continue;
    invites.delete(email);
    const grants = folderGrants.get(folderId) ?? new Map<string, FolderGrantRec>();
    const cur = grants.get(u.id);
    if (!cur || RANK[inv.role] > RANK[cur.role]) grants.set(u.id, { ...inv, createdAt: now() });
    folderGrants.set(folderId, grants);
  }
}

function folderMembersDto(folderId: string, viewerId: string): FolderMembersResponse {
  const chain = chainOf(folderId);
  const roles = resolveRoles(chain);
  const here = roles[roles.length - 1]!;
  const above = roles.length > 1 ? roles[roles.length - 2]! : new Map<string, RoleAt>();
  const f = chain[chain.length - 1]!;
  const isOwnerOn = (id: string) => resolveRoles(chainOf(id)).at(-1)?.get(viewerId)?.role === "owner";
  const members: (FolderMember & { order: number })[] = [];
  for (const [userId, eff] of here) {
    const u = users.get(userId);
    if (!u) continue;
    const grant = folderGrants.get(f.id)?.get(userId);
    const inherited = above.get(userId) ?? null;
    const shownOn = grant ? f.id : eff.source;
    const inheritedFolder = inherited ? folders.get(inherited.source) : undefined;
    const g = grant?.grantedBy ? users.get(grant.grantedBy) : undefined;
    members.push({
      user: {
        ...accountRef(u),
        ...(isOwnerOn(shownOn) ? { email: u.email, emailVerified: u.emailVerified } : {}),
      },
      role: eff.role,
      direct: grant?.role ?? null,
      inherited: inherited?.role ?? null,
      inheritedFrom:
        inheritedFolder && roleOn(inheritedFolder.id, viewerId)
          ? { id: inheritedFolder.id, name: inheritedFolder.name }
          : null,
      grantedBy: g ? accountRef(g) : null,
      createdAt: grant?.createdAt ?? null,
      order: grant ? Date.parse(grant.createdAt) : 0,
    });
  }
  members.sort((a, b) => RANK[b.role] - RANK[a.role] || a.order - b.order);
  const role = here.get(viewerId)!.role;
  return {
    folder: { id: f.id, name: f.name, parentId: f.parentId },
    role,
    shared: chain.some((x) => x.sharedAt),
    members: members.map(({ order: _order, ...m }) => m),
    invites:
      role === "owner"
        ? [...(folderInvites.get(f.id) ?? [])].map(([email, i]) => ({
            email,
            role: i.role,
            grantedBy: i.grantedBy && users.get(i.grantedBy) ? accountRef(users.get(i.grantedBy)!) : null,
            createdAt: i.createdAt,
          }))
        : [],
  };
}

/** folder id → role → link (the mock keeps tokens in memory, like the members). */
export const folderLinks = new Map<string, Map<FolderLinkRole, FolderLink>>();

/** `/api/folders/:id/links[/:role]`: owners list, create or rotate, and revoke folder links. */
async function handleFolderLinks(
  req: IncomingMessage,
  res: ServerResponse,
  match: RegExpExecArray,
  m: string,
  me: MockUser,
): Promise<true> {
  const f = folders.get(decodeURIComponent(match[1]!));
  const role = f ? roleOn(f.id, me.id) : null;
  if (!f || !role) return (fail(res, 404, "not-found", "Folder not found"), true);
  if (role !== "owner") return (fail(res, 403, "forbidden", "Only an owner can manage folder links"), true);
  const mine = folderLinks.get(f.id) ?? new Map<FolderLinkRole, FolderLink>();
  folderLinks.set(f.id, mine);
  const target = match[2] as FolderLinkRole | undefined;
  if (!target && m === "GET") return (send(res, 200, { links: [...mine.values()] }), true);
  if (!target && m === "PUT") {
    const parsed = createFolderLinkSchema.safeParse(await readBody(req));
    if (!parsed.success)
      return (fail(res, 400, "invalid-request", parsed.error.issues[0]?.message ?? "Invalid request"), true);
    ensureShared(f);
    const token = `sdf_${newId(12)}.${newId(43)}`;
    const origin = `http://${req.headers.host ?? "localhost"}`;
    const link: FolderLink = {
      id: newId(),
      role: parsed.data.role,
      token,
      url: `${origin}/f/${f.id}#${token}`,
      createdBy: accountRef(me),
      createdAt: now(),
    };
    mine.set(link.role, link);
    return (send(res, 200, link), true);
  }
  if (target && m === "DELETE") {
    if (!mine.delete(target)) return (fail(res, 404, "not-found", "No link of that role"), true);
    return (send(res, 200, { ok: true }), true);
  }
  fail(res, 404, "not-found", "Not found");
  return true;
}

async function handleFolderMembers(
  req: IncomingMessage,
  res: ServerResponse,
  p: string,
  m: string,
  me: MockUser,
): Promise<true> {
  const links = /^\/api\/folders\/([^/]+)\/links(?:\/(viewer|editor))?$/.exec(p);
  if (links) return handleFolderLinks(req, res, links, m, me);
  const match = /^\/api\/folders\/([^/]+)\/(members|invites)(?:\/([^/]+))?$/.exec(p);
  const f = match ? folders.get(decodeURIComponent(match[1]!)) : undefined;
  if (!match || !f || !roleOn(f.id, me.id)) return (fail(res, 404, "not-found", "Folder not found"), true);
  const owner = roleOn(f.id, me.id) === "owner";
  const [, , kind, rawTarget] = match;
  const target = rawTarget ? decodeURIComponent(rawTarget) : undefined;
  const lastOwner = () =>
    fail(
      res,
      409,
      "last-owner",
      "A shared folder must keep at least one owner. Make someone else owner first.",
    );

  if (kind === "members" && !target && m === "GET")
    return (send(res, 200, folderMembersDto(f.id, me.id)), true);
  if (kind === "members" && !target && m === "PUT") {
    if (!owner) return (fail(res, 403, "forbidden", "Only an owner can share the folder"), true);
    const parsed = folderGrantSchema.safeParse(await readBody(req));
    if (!parsed.success)
      return (fail(res, 400, "invalid-request", parsed.error.issues[0]?.message ?? "Invalid request"), true);
    const { role } = parsed.data;
    let user: MockUser | null = null;
    if (parsed.data.userId !== undefined) {
      user = users.get(parsed.data.userId) ?? null;
      if (!user || !roleOn(f.id, user.id))
        return (
          fail(res, 404, "not-found", "No member of the folder with this account id; add people by email"),
          true
        );
    } else {
      const email = parsed.data.email!.trim().toLowerCase();
      user = userByVerifiedEmail(email);
      if (!user) {
        ensureShared(f);
        const invites = folderInvites.get(f.id) ?? new Map<string, FolderGrantRec>();
        const createdAt = invites.get(email)?.createdAt ?? now();
        invites.set(email, { role, grantedBy: me.id, createdAt });
        folderInvites.set(f.id, invites);
        send(res, 200, {
          ok: true,
          status: "invited",
          invite: { email, role, grantedBy: accountRef(me), createdAt },
        });
        return true;
      }
    }
    const wasShared = !!f.sharedAt;
    const before = folderGrants.get(f.id)?.get(user.id);
    ensureShared(f);
    const grants = folderGrants.get(f.id)!;
    grants.set(user.id, { role, grantedBy: me.id, createdAt: before?.createdAt ?? now() });
    if (!hasRealOwner(f.id)) {
      if (before) grants.set(user.id, before);
      else grants.delete(user.id);
      if (!wasShared) f.sharedAt = null;
      return (lastOwner(), true);
    }
    if (user.emailVerified && user.email) folderInvites.get(f.id)?.delete(user.email.toLowerCase());
    const member = folderMembersDto(f.id, me.id).members.find((x) => x.user.id === user.id);
    send(res, 200, { ok: true, status: "granted", member });
    return true;
  }
  if (kind === "members" && target && m === "DELETE") {
    if (target !== me.id && !owner)
      return (fail(res, 403, "forbidden", "Only an owner can remove other members"), true);
    const grants = folderGrants.get(f.id);
    const before = grants?.get(target);
    if (!grants || !before) return (fail(res, 404, "not-found", "Member not found"), true);
    grants.delete(target);
    if (!hasRealOwner(f.id)) {
      grants.set(target, before);
      return (lastOwner(), true);
    }
    send(res, 200, { ok: true });
    return true;
  }
  if (kind === "invites" && target && m === "DELETE") {
    if (!owner) return (fail(res, 403, "forbidden", "Only an owner can manage invites"), true);
    if (!folderInvites.get(f.id)?.delete(target.trim().toLowerCase()))
      return (fail(res, 404, "not-found", "Invite not found"), true);
    send(res, 200, { ok: true });
    return true;
  }
  fail(res, 404, "not-found", "Not found");
  return true;
}
