/**
 * Passwords (scrypt), signed access tokens / cookies, and the "who may see this doc" decision.
 * Pure apart from crypto, so it is shared by the HTTP routes and the WebSocket upgrade.
 */
import {
  createHmac,
  randomBytes,
  scrypt as scryptCb,
  timingSafeEqual,
  type ScryptOptions,
} from "node:crypto";
import { HEADERS } from "@sharedoc/shared";
import { safeEqual, sha256Hex } from "./ids.ts";

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 } as const;

export class RateLimitedError extends Error {}

/** Caps concurrent scrypt runs (each costs ~16 MiB and a libuv thread); a bounded queue waits. */
const SCRYPT_CONCURRENCY = 4;
const SCRYPT_MAX_QUEUE = 64;
let scryptRunning = 0;
const scryptQueue: (() => void)[] = [];

async function withScryptSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (scryptRunning >= SCRYPT_CONCURRENCY) {
    if (scryptQueue.length >= SCRYPT_MAX_QUEUE) throw new RateLimitedError("Server busy verifying passwords");
    await new Promise<void>((resolve) => scryptQueue.push(resolve));
  } else scryptRunning++;
  try {
    return await fn();
  } finally {
    const next = scryptQueue.shift();
    if (next)
      next(); // hand the slot over
    else scryptRunning--;
  }
}

function scrypt(password: string, salt: Buffer, keylen: number, opts: ScryptOptions): Promise<Buffer> {
  return withScryptSlot(
    () =>
      new Promise<Buffer>((resolve, reject) =>
        scryptCb(password.normalize("NFC"), salt, keylen, opts, (err, key) =>
          err ? reject(err) : resolve(key),
        ),
      ),
  );
}

/** `scrypt$N$r$p$<salt b64url>$<hash b64url>` */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return ["scrypt", SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString("base64url"), key.toString("base64url")].join(
    "$",
  );
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [algo, n, r, p, saltB64, hashB64] = stored.split("$");
  if (algo !== "scrypt" || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, "base64url");
  const key = await scrypt(password, Buffer.from(saltB64, "base64url"), expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
    maxmem: 64 * 1024 * 1024,
  });
  return key.length === expected.length && timingSafeEqual(key, expected);
}

export const ACCESS_TOKEN_TTL_SECONDS = 30 * 24 * 3600;

export const accessCookieName = (docId: string) => `sd_access_${docId}`;

function tokenSignature(secret: string, docId: string, exp: number, passwordHash: string | null): string {
  return createHmac("sha256", secret)
    .update(`sharedoc-access|v1|${docId}|${exp}|${passwordHash ?? ""}`)
    .digest("base64url");
}

/**
 * Access token `v1.<exp>.<sig>`: HMAC over doc id, expiry and the current password hash,
 * so changing (or removing and re-setting) the password invalidates all tokens.
 */
export function signAccessToken(
  secret: string,
  docId: string,
  passwordHash: string | null,
  now = Date.now(),
): string {
  const exp = Math.floor(now / 1000) + ACCESS_TOKEN_TTL_SECONDS;
  return `v1.${exp}.${tokenSignature(secret, docId, exp, passwordHash)}`;
}

export function verifyAccessToken(
  secret: string,
  token: string,
  docId: string,
  passwordHash: string | null,
  now = Date.now(),
): boolean {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return false;
  const exp = Number(parts[1]);
  if (!Number.isInteger(exp) || exp * 1000 < now) return false;
  return safeEqual(parts[2] ?? "", tokenSignature(secret, docId, exp, passwordHash));
}

function editTokenSignature(secret: string, docId: string, exp: number, editTokenHash: string): string {
  return createHmac("sha256", secret)
    .update(`sharedoc-access|v1e|${docId}|${exp}|${editTokenHash}`)
    .digest("base64url");
}

/**
 * Access token `v1e.<exp>.<sig>` handed out by POST /unlock to a holder of the edit token. It stands
 * for "proved the edit token" where the token itself cannot travel (the browser's WebSocket and
 * `/raw` links): it opens the doc in both link modes and skips the password, but never grants the
 * edit token's write rights. Bound to the edit token hash (never rotated), not to the password.
 */
export function signEditAccessToken(
  secret: string,
  docId: string,
  editTokenHash: string,
  now = Date.now(),
): string {
  const exp = Math.floor(now / 1000) + ACCESS_TOKEN_TTL_SECONDS;
  return `v1e.${exp}.${editTokenSignature(secret, docId, exp, editTokenHash)}`;
}

export function verifyEditAccessToken(
  secret: string,
  token: string,
  docId: string,
  editTokenHash: string,
  now = Date.now(),
): boolean {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1e") return false;
  const exp = Number(parts[1]);
  if (!Number.isInteger(exp) || exp * 1000 < now) return false;
  return safeEqual(parts[2] ?? "", editTokenSignature(secret, docId, exp, editTokenHash));
}

export function accessCookie(docId: string, token: string, secure: boolean): string {
  return [
    `${accessCookieName(docId)}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${ACCESS_TOKEN_TTL_SECONDS}`,
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}

/** Whether a browser `Origin` may use the access cookie: PUBLIC_URL's origin or one of ALLOWED_ORIGINS. */
export function isAllowedOrigin(origin: string, publicUrl: string, allowed: readonly string[]): boolean {
  if (allowed.includes(origin)) return true;
  try {
    return new URL(publicUrl).origin === origin;
  } catch {
    return false;
  }
}

export function parseCookies(header: string | undefined | null): Map<string, string> {
  const out = new Map<string, string>();
  if (!header) return out;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k && !out.has(k)) out.set(k, v);
  }
  return out;
}

/** Minimal request view shared by Hono requests and raw upgrade requests. */
export interface AccessRequest {
  header(name: string): string | undefined;
  /** `?access=` (WebSocket / raw links). */
  queryAccess?: string | undefined;
  /** Key for brute-force throttling of password attempts (ip). */
  clientKey: string;
  /**
   * Whether the access cookie may be used for this request (default true). False when a browser
   * request comes from a foreign `Origin` (cross-site WebSocket / state-changing request).
   * Header / `?access=` tokens, the edit token and the password header are unaffected.
   */
  cookieAllowed?: boolean;
}

export interface AccessDoc {
  id: string;
  editTokenHash: string;
  passwordHash: string | null;
}

export interface AccessResult {
  access: boolean;
  owner: boolean;
}

export function isOwner(doc: AccessDoc, editToken: string | undefined): boolean {
  if (!editToken) return false;
  return safeEqual(sha256Hex(editToken), doc.editTokenHash);
}

/** Fixed-window in-memory rate limiter. */
export class RateLimiter {
  private hits = new Map<string, { count: number; reset: number }>();
  private readonly limit: number;
  private readonly windowMs: number;
  constructor(limit: number, windowMs: number) {
    this.limit = limit;
    this.windowMs = windowMs;
  }
  /**
   * Gives back one attempt (e.g. after a successful password check). With `window` (from `windowOf`
   * when the attempt was recorded), only while that window is still the current one: a hit charged
   * to an earlier window is not taken off a later one.
   */
  refund(key: string, window?: number): void {
    const cur = this.hits.get(key);
    if (cur && cur.count > 0 && (window === undefined || cur.reset === window)) cur.count--;
  }
  /** The current window of `key` (an opaque id: when it ends), if it has one. */
  windowOf(key: string): number | undefined {
    return this.hits.get(key)?.reset;
  }
  /** Records one attempt; false when over the limit. */
  hit(key: string, now = Date.now()): boolean {
    const cur = this.hits.get(key);
    if (!cur || cur.reset <= now) {
      this.hits.set(key, { count: 1, reset: now + this.windowMs });
      if (this.hits.size > 10_000) this.prune(now);
      return true;
    }
    cur.count++;
    return cur.count <= this.limit;
  }
  blocked(key: string, now = Date.now()): boolean {
    const cur = this.hits.get(key);
    return !!cur && cur.reset > now && cur.count >= this.limit;
  }
  private prune(now: number) {
    for (const [k, v] of this.hits) if (v.reset <= now) this.hits.delete(k);
  }
}

/** Avoids re-running scrypt for agents that send the password header on every request. */
const verifiedPasswords = new Set<string>();

/** Access tokens a request carries: header, `?access=`, and the cookie (when the Origin allows it). */
function presentedAccessTokens(doc: AccessDoc, req: AccessRequest): string[] {
  const tokens = [
    req.header(HEADERS.accessToken),
    req.queryAccess,
    req.cookieAllowed === false
      ? undefined
      : parseCookies(req.header("cookie")).get(accessCookieName(doc.id)),
  ];
  return tokens.filter((t): t is string => !!t);
}

/** The request carries an edit access token (`v1e`, see `signEditAccessToken`) for this doc. */
export function hasEditAccessToken(doc: AccessDoc, req: AccessRequest, secret: string): boolean {
  return presentedAccessTokens(doc, req).some((t) =>
    verifyEditAccessToken(secret, t, doc.id, doc.editTokenHash),
  );
}

/**
 * The password gate of a link visitor: passes if the doc has no password, or a valid password header,
 * access-token header, `?access=` token or access cookie is present (an edit access token counts too:
 * the edit token skips the password). Password-header attempts are reserved against the unlock rate
 * limit BEFORE scrypt runs (so concurrent guesses cannot overshoot it) and refunded on success.
 */
export async function passesPassword(
  doc: AccessDoc,
  req: AccessRequest,
  secret: string,
  limiter: RateLimiter,
): Promise<boolean> {
  if (!doc.passwordHash) return true;
  for (const t of presentedAccessTokens(doc, req)) {
    if (verifyAccessToken(secret, t, doc.id, doc.passwordHash)) return true;
    if (verifyEditAccessToken(secret, t, doc.id, doc.editTokenHash)) return true;
  }

  const password = req.header(HEADERS.password);
  if (password) {
    const cacheKey = sha256Hex(`${doc.passwordHash}\0${password}`);
    if (verifiedPasswords.has(cacheKey)) return true;
    const key = `${req.clientKey}|${doc.id}`;
    if (!limiter.hit(key)) throw new RateLimitedError("Too many password attempts");
    if (await verifyPassword(password, doc.passwordHash)) {
      limiter.refund(key);
      if (verifiedPasswords.size > 1000) verifiedPasswords.clear();
      verifiedPasswords.add(cacheKey);
      return true;
    }
  }
  return false;
}

/**
 * The pre-accounts decision, kept for docs in `link` mode without members: access with the edit
 * token, or through the password gate. Role resolution (roles.ts) builds on the same pieces.
 */
export async function checkAccess(
  doc: AccessDoc,
  req: AccessRequest,
  secret: string,
  limiter: RateLimiter,
): Promise<AccessResult> {
  const owner = isOwner(doc, req.header(HEADERS.editToken));
  if (owner) return { access: true, owner };
  return { access: await passesPassword(doc, req, secret, limiter), owner };
}
