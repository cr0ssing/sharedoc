/** Request helpers shared by the route modules. */
import type { Context } from "hono";
import type { IncomingMessage } from "node:http";
import type { z } from "zod";
import { DOC_ROLE_RANK, HEADERS, type DocRole } from "@sharedoc/shared";
import { clientAddress } from "./clientip.ts";
import { RateLimitedError, isAllowedOrigin, type AccessRequest } from "./access.ts";
import { bearerToken, resolvePrincipal, type Principal } from "./accounts.ts";
import { getDoc, type DocRow } from "./docs.ts";
import {
  HttpError,
  forbidden,
  fromZod,
  invalid,
  locked,
  loginRequired,
  notFound,
  restricted,
} from "./errors.ts";
import { DOC_ID_RE } from "./ids.ts";
import type { Ticket } from "./pdf/convert.ts";
import { folderOwnerForbidden, isIndependentOwner, resolveDocAccess, type DocAccess } from "./roles.ts";
import type { Services } from "./services.ts";

export type AppEnv = {
  Variables: {
    services: Services;
    /** Memo of `principalFor` (one token lookup per request). */
    principal?: Promise<Principal | null>;
    /** PDF conversion ticket reserved before a large upload body was read (app.ts). */
    pdfTicket?: Ticket;
  };
};
export type AppContext = Context<AppEnv>;

/**
 * A request the server makes to its own REST routes in process (`app.fetch(request, internalEnv(…))`),
 * for the MCP tools (mcp/api.ts): they go through the same routes, and so the same checks, as every
 * other client. The caller's account and client address travel in the env under a symbol key, which a
 * request from the network cannot carry (its env is the node server's `{ incoming, outgoing }`), and
 * replace what the routes would otherwise read from the connection and its headers. The request itself
 * carries no cookie and no `Authorization` header.
 */
export interface InternalCall {
  /** The account the call acts for (already authenticated by the MCP endpoint), or null: anonymous. */
  principal: Principal | null;
  /** The address of the MCP request (its per-address limits apply to the internal calls it makes). */
  clientIp: string;
  /** A conversion ticket the MCP request reserved before its large body was read (app.ts). */
  pdfTicket?: Ticket;
}

const INTERNAL = Symbol("sharedoc.internal-call");

/** The env for an in-process call of the REST routes on behalf of `call`. */
export function internalEnv(call: InternalCall): Record<symbol, InternalCall> {
  return { [INTERNAL]: call };
}

/** The in-process call this request is, if it is one (see `InternalCall`). */
export function internalCall(c: Context): InternalCall | undefined {
  const env = c.env as Record<symbol, InternalCall | undefined> | undefined;
  return env && typeof env === "object" ? env[INTERNAL] : undefined;
}

/** Client address for per-address limits (forwarding headers only from TRUSTED_PROXIES). */
export function clientIp(c: AppContext): string {
  const internal = internalCall(c);
  if (internal) return internal.clientIp;
  const env = c.env as { incoming?: IncomingMessage } | undefined;
  return clientAddress(
    env?.incoming?.socket?.remoteAddress,
    (name) => c.req.header(name),
    c.get("services").config.trustedProxies,
  );
}

/**
 * The JSON body, validated. With `deadlineMs`, counted from when the body starts being awaited, a
 * body that has not fully arrived by then stops being read: the connection is closed (the client sees
 * it end without an answer) and `408 body-timeout` is thrown, so the request's resources (e.g. a
 * conversion ticket) are released at once.
 */
export async function readJson<S extends z.ZodType>(
  c: Context,
  schema: S,
  deadlineMs?: number,
): Promise<z.output<S>> {
  let body: unknown;
  let text: string;
  let timer: NodeJS.Timeout | undefined;
  try {
    const reading = c.req.text();
    if (deadlineMs === undefined) text = await reading;
    else {
      reading.catch(() => {}); // after a timeout the read fails with the closed connection
      text = await Promise.race([
        reading,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const env = c.env as { incoming?: IncomingMessage } | undefined;
            env?.incoming?.socket?.destroy();
            reject(
              new HttpError(
                408,
                "body-timeout",
                `The request body did not arrive within ${deadlineMs / 1000} s`,
              ),
            );
          }, deadlineMs);
        }),
      ]);
    }
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw invalid("Request body must be valid JSON");
  } finally {
    clearTimeout(timer);
  }
  try {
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
    const internal = internalCall(c);
    p = internal
      ? Promise.resolve(internal.principal)
      : resolvePrincipal(c.get("services"), {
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

/** The request as the access checks see it. */
export function accessRequestOf(c: AppContext): AccessRequest {
  return {
    header: (n) => c.req.header(n),
    queryAccess: c.req.query("access"),
    clientKey: clientIp(c),
    cookieAllowed: cookieAllowed(c),
  };
}

/**
 * The caller's role on `doc` (roles.ts). With login on, a bearer token that is sent but not valid is
 * a 401 `invalid-token` instead of silently acting anonymously (the CLI then asks to log in again).
 */
export async function accessFor(c: AppContext, doc: DocRow): Promise<DocAccess> {
  const services = c.get("services");
  const principal = await principalFor(c);
  if (!principal && services.config.auth && bearerToken(c.req.header("authorization")) !== null)
    await requirePrincipal(c);
  try {
    return await resolveDocAccess(services, doc, accessRequestOf(c), principal);
  } catch (err) {
    if (err instanceof RateLimitedError)
      throw new HttpError(429, "rate-limited", "Too many password attempts; try again in a minute");
    throw err;
  }
}

/** The error for a caller without access: 401 `locked` (password) or 403 `restricted`. */
export function noAccess(access: DocAccess): HttpError {
  return access.denied === "restricted" ? restricted() : locked();
}

/** Loads the doc and requires read access (401 `locked` / 403 `restricted` otherwise). */
export async function docWithAccess(
  c: AppContext,
  id: string,
): Promise<{ doc: DocRow; access: DocAccess; owner: boolean }> {
  const doc = await loadDoc(c, id);
  const access = await accessFor(c, doc);
  if (!access.role) throw noAccess(access);
  return { doc, access, owner: access.role === "owner" };
}

/**
 * Loads the doc and requires at least `min` (permission matrix): editor for new versions, title and
 * description; `independentOwner` (the owner role on the caller's own, not through a workspace folder)
 * for password, expiry, delete. A caller without any access gets the read error.
 */
export async function docWithRole(
  c: AppContext,
  id: string,
  required: DocRole | "independentOwner",
  what = "This action",
): Promise<{ doc: DocRow; access: DocAccess }> {
  const doc = await loadDoc(c, id);
  const access = await accessFor(c, doc);
  const own = required === "independentOwner";
  const min: DocRole = own ? "owner" : required;
  if (access.role && DOC_ROLE_RANK[access.role] >= DOC_ROLE_RANK[min]) {
    // Owner rights only through a workspace folder never delete nor set password or expiry.
    if (own && !isIndependentOwner(access)) throw folderOwnerForbidden(what);
    return { doc, access };
  }
  if (c.req.header(HEADERS.editToken) && !access.editToken) throw forbidden("Invalid edit token");
  if (!access.role && access.denied === "restricted") throw noAccess(access);
  if (access.editToken)
    throw forbidden(
      `${what} needs the ${min} role; the edit token has editor rights on a doc with an owner. Use an owner's login or API token.`,
    );
  throw forbidden(`${what} needs the ${min} role or the edit token in the ${HEADERS.editToken} header`);
}

export function parseVersion(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "" || raw === "latest") return undefined;
  if (!/^\d{1,9}$/.test(raw)) throw invalid("version must be a positive integer");
  const n = Number(raw);
  if (n < 1) throw invalid("version must be a positive integer");
  return n;
}
