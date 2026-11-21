/** Request helpers shared by the route modules. */
import type { Context } from "hono";
import type { IncomingMessage } from "node:http";
import type { z } from "zod";
import { HEADERS } from "@sharedoc/shared";
import { clientAddress } from "./clientip.ts";
import { RateLimitedError, checkAccess, isAllowedOrigin, isOwner, type AccessResult } from "./access.ts";
import { bearerToken, resolvePrincipal, type Principal } from "./accounts.ts";
import { getDoc, type DocRow } from "./docs.ts";
import { HttpError, forbidden, fromZod, invalid, locked, loginRequired, notFound } from "./errors.ts";
import { DOC_ID_RE } from "./ids.ts";
import type { Services } from "./services.ts";

export type AppEnv = {
  Variables: {
    services: Services;
    /** Memo of `principalFor` (one token lookup per request). */
    principal?: Promise<Principal | null>;
  };
};
export type AppContext = Context<AppEnv>;

/** Client address for per-address limits (forwarding headers only from TRUSTED_PROXIES). */
export function clientIp(c: AppContext): string {
  const env = c.env as { incoming?: IncomingMessage } | undefined;
  return clientAddress(
    env?.incoming?.socket?.remoteAddress,
    (name) => c.req.header(name),
    c.get("services").config.trustedProxies,
  );
}

export async function readJson<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  let body: unknown;
  try {
    const text = await c.req.text();
    body = text.trim() === "" ? {} : JSON.parse(text);
  } catch {
    throw invalid("Request body must be valid JSON");
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw fromZod(parsed.error);
  return parsed.data;
}

export async function loadDoc(c: AppContext, id: string): Promise<DocRow> {
  if (!DOC_ID_RE.test(id)) throw notFound();
  const doc = await getDoc(c.get("services").sql, id);
  if (!doc) throw notFound();
  return doc;
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * The access cookie is ambient (sent by the browser automatically), so a state-changing request
 * carrying a foreign `Origin` must not be authorised by it. Requests without `Origin` (non-browser
 * clients, same-origin GETs) are unaffected.
 */
export function cookieAllowed(c: AppContext): boolean {
  if (SAFE_METHODS.has(c.req.method)) return true;
  const origin = c.req.header("origin");
  if (origin === undefined) return true;
  const { config } = c.get("services");
  return isAllowedOrigin(origin, config.publicUrl, config.allowedOrigins);
}

/**
 * The account of this request (session cookie under the Origin rule above, or `Authorization: Bearer`),
 * looked up once per request. Null when login is off or nothing valid was sent.
 */
export function principalFor(c: AppContext): Promise<Principal | null> {
  let p = c.get("principal");
  if (!p) {
    p = resolvePrincipal(c.get("services"), {
      header: (n) => c.req.header(n),
      cookieAllowed: cookieAllowed(c),
    });
    c.set("principal", p);
  }
  return p;
}

/**
 * Requires a logged-in caller: 401 `invalid-token` when a bearer token was sent but is not valid,
 * else 401 `login-required`. Use `requireAuthEnabled` first on account-only endpoints.
 */
export async function requirePrincipal(c: AppContext): Promise<Principal> {
  const principal = await principalFor(c);
  if (principal) return principal;
  if (bearerToken(c.req.header("authorization")) !== null)
    throw new HttpError(
      401,
      "invalid-token",
      "The bearer token is unknown, revoked or expired; log in again",
    );
  throw loginRequired();
}

/** Account endpoints do not exist while login is off: 404 like an unknown route. */
export function requireAuthEnabled(c: AppContext): void {
  if (!c.get("services").config.auth)
    throw new HttpError(404, "not-found", `No route ${c.req.method} ${c.req.path}`);
}

export async function accessFor(c: AppContext, doc: DocRow): Promise<AccessResult> {
  const services = c.get("services");
  try {
    return await checkAccess(
      doc,
      {
        header: (n) => c.req.header(n),
        queryAccess: c.req.query("access"),
        clientKey: clientIp(c),
        cookieAllowed: cookieAllowed(c),
      },
      services.config.sessionSecret,
      services.unlockLimiter,
    );
  } catch (err) {
    if (err instanceof RateLimitedError)
      throw new HttpError(429, "rate-limited", "Too many password attempts; try again in a minute");
    throw err;
  }
}

/** Loads the doc and requires read access (401 `locked` otherwise). */
export async function docWithAccess(c: AppContext, id: string): Promise<{ doc: DocRow; owner: boolean }> {
  const doc = await loadDoc(c, id);
  const { access, owner } = await accessFor(c, doc);
  if (!access) throw locked();
  return { doc, owner };
}

/** Loads the doc and requires the edit token. */
export async function docAsOwner(c: AppContext, id: string): Promise<DocRow> {
  const doc = await loadDoc(c, id);
  const token = c.req.header(HEADERS.editToken);
  if (!token) throw forbidden(`This action needs the edit token in the ${HEADERS.editToken} header`);
  if (!isOwner(doc, token)) throw forbidden("Invalid edit token");
  return doc;
}

export function parseVersion(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "" || raw === "latest") return undefined;
  if (!/^\d{1,9}$/.test(raw)) throw invalid("version must be a positive integer");
  const n = Number(raw);
  if (n < 1) throw invalid("version must be a positive integer");
  return n;
}
