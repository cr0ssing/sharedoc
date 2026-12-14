/**
 * How the MCP tools reach the documents: through the REST routes, in process (`app.fetch` with
 * `internalEnv`, see http.ts), so every permission, limit and validation is the one the REST API and
 * the CLI get. A request carries only what the tool call passed (edit token, access token from an
 * unlock, webhook manage token) and the caller's account from the MCP request's bearer token, never a
 * cookie. Errors come back as the REST error envelope (`ToolFailure`).
 *
 * Per-document secrets (edit tokens, passwords, access and webhook tokens) are never logged.
 */
import type { Hono } from "hono";
import { EDIT_TOKEN_RE, HEADERS, LIMITS, type ApiError, type UnlockResponse } from "@sharedoc/shared";
import type { Principal } from "../accounts.ts";
import { internalEnv, type AppEnv } from "../http.ts";
import type { Ticket } from "../pdf/convert.ts";

/** Who is calling and how, for the duration of one MCP request. */
export interface Caller {
  app: Hono<AppEnv>;
  publicUrl: string;
  /** The account (bearer token on the MCP request), or null: anonymous. */
  principal: Principal | null;
  clientIp: string;
  /** Login is enabled on this server. */
  loginEnabled: boolean;
  /** The MCP endpoint that requires a login (`/mcp/account`), or null when login is off. */
  accountUrl: string | null;
  /** The conversion ticket the MCP endpoint reserved for a large (PDF) body. */
  pdfTicket?: Ticket;
  signal: AbortSignal;
}

export type ToolErrorBody = ApiError & { hint?: string; [key: string]: unknown };

/** A failed tool call: the REST error envelope, plus a hint where one helps. */
export class ToolFailure extends Error {
  readonly body: ToolErrorBody;
  constructor(body: ToolErrorBody) {
    super(body.message);
    this.body = body;
  }
}

export function fail(status: number, error: string, message: string, hint?: string): ToolFailure {
  return new ToolFailure({ ok: false, status, error, message, ...(hint ? { hint } : {}) });
}

export const invalidRequest = (message: string, hint?: string): ToolFailure =>
  fail(400, "invalid-request", message, hint);

export interface CallOptions {
  body?: unknown;
  headers?: Record<string, string>;
  query?: Record<string, string | number | undefined>;
}

/** Calls a REST route as `caller`; resolves with the JSON body on 2xx, throws `ToolFailure` otherwise. */
export async function api<T>(
  caller: Caller,
  method: string,
  path: string,
  opts: CallOptions = {},
): Promise<T> {
  const url = new URL(caller.publicUrl.replace(/\/+$/, "") + path);
  for (const [k, v] of Object.entries(opts.query ?? {}))
    if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
  const headers: Record<string, string> = { accept: "application/json", ...opts.headers };
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  for (const [k, v] of Object.entries(headers))
    if (!/^[\x20-\x7e]*$/.test(v))
      throw invalidRequest(`invalid characters in the ${k} value (must be printable ASCII)`);
  const res = await caller.app.fetch(
    new Request(url, {
      method,
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      signal: caller.signal,
    }),
    internalEnv({
      principal: caller.principal,
      clientIp: caller.clientIp,
      ...(caller.pdfTicket ? { pdfTicket: caller.pdfTicket } : {}),
    }),
  );
  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = undefined;
  }
  if (!res.ok) {
    const b = data as Partial<ApiError> | undefined;
    if (b && typeof b === "object" && typeof b.error === "string")
      throw new ToolFailure({
        ok: false,
        status: b.status ?? res.status,
        error: b.error,
        message: b.message ?? `HTTP ${res.status}`,
        ...(b.issues ? { issues: b.issues } : {}),
      });
    throw fail(res.status, `http-${res.status}`, `${method} ${url.pathname} failed with HTTP ${res.status}`);
  }
  return data as T;
}

export const docPath = (id: string, rest = ""): string => `/api/docs/${encodeURIComponent(id)}${rest}`;

// ─── account ───

/** Account-only tools: the caller must have sent a login token. */
export function requireAccount(caller: Caller): Principal {
  if (caller.principal) return caller.principal;
  if (!caller.loginEnabled)
    throw fail(
      404,
      "login-disabled",
      "login is not enabled on this sharedoc server",
      "everything else works without login: uploads, share links, edit tokens, comments",
    );
  throw fail(
    401,
    "login-required",
    "this tool needs a sharedoc login; this MCP connection is anonymous",
    `connect your MCP client to ${caller.accountUrl} instead (it asks you to log in in the browser), or send an API token (sdp_…) as Authorization: Bearer`,
  );
}

// ─── documents ───

const ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
/** Ids of comments, webhooks, users, folders in a path: never dots or slashes. */
export const PATH_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function pathId(value: string, what: string): string {
  if (!PATH_ID_RE.test(value)) throw invalidRequest(`not a valid ${what} id: ${value.slice(0, 80)}`);
  return value;
}

/** A doc URL for messages: an edit link's token never ends up in a message. */
export function redact(ref: string): string {
  const i = ref.indexOf("#");
  return i < 0 ? ref : `${ref.slice(0, i)}#…`;
}

export interface DocTarget {
  id: string;
  editToken: string | null;
  password: string | null;
  accessToken?: string;
  /** A folder link token (`sdf_…`) of this server that opens the doc's shared folder; never echoed. */
  folderToken?: string | null;
}

export interface DocArgs {
  doc: string;
  editToken?: string | undefined;
  password?: string | undefined;
  folderLink?: string | undefined;
}

// ─── folder links ───

const FOLDER_TOKEN_RE = /^sdf_[0-9a-z]{12}\.[A-Za-z0-9_-]{43}$/;

/** A folder link: its token, and the folder it opens (null for a bare `sdf_…` token). */
export interface FolderLinkRef {
  token: string;
  folderId: string | null;
}

/** A folder link for messages: never its token. */
export function redactFolderLink(ref: string): string {
  const t = ref.trim();
  if (FOLDER_TOKEN_RE.test(t)) return "sdf_…";
  const i = t.indexOf("#");
  return (i < 0 ? t : `${t.slice(0, i)}#…`).slice(0, 300);
}

/** True when `ref` is meant as a folder link (a URL with `/f/` or an `sdf_` token), valid or not. */
export function looksLikeFolderLink(ref: string): boolean {
  const t = ref.trim();
  return /^sdf_/.test(t) || (/^https?:\/\//i.test(t) && /\/f\//.test(t));
}

/**
 * A folder link of this server (`${PUBLIC_URL}/f/<id>#sdf_…`) or a bare token. A link of another server
 * is refused (its token would be presented here), and messages never carry the token.
 */
export function parseFolderLink(publicUrl: string, ref: string): FolderLinkRef {
  const t = ref.trim();
  if (FOLDER_TOKEN_RE.test(t)) return { token: t, folderId: null };
  const bad = () =>
    invalidRequest(
      `not a folder link: ${redactFolderLink(t)}`,
      "a folder link looks like …/f/<id>#sdf_… — pass it again in full, or just its sdf_… token",
    );
  if (!/^https?:\/\//i.test(t)) throw bad();
  let url: URL;
  try {
    url = new URL(t);
  } catch {
    throw bad();
  }
  const m = /^(.*?)\/f\/([A-Za-z0-9_-]{1,64})\/?$/.exec(url.pathname);
  const token = url.hash.slice(1);
  if (!m || !FOLDER_TOKEN_RE.test(token) || url.search) throw bad();
  const base = (url.origin + (m[1] ?? "")).replace(/\/+$/, "");
  if (base !== publicUrl.replace(/\/+$/, ""))
    throw fail(
      400,
      "foreign-server",
      `the folder link is for ${base}, but this MCP server is ${publicUrl}`,
      `connect an MCP client to ${base}/mcp to work with that folder`,
    );
  return { token, folderId: m[2]! };
}

/** The header presenting a folder link (none without one). */
export function folderHeaders(token: string | null | undefined): Record<string, string> {
  return token ? { [HEADERS.folderAccess]: token } : {};
}

/**
 * A `doc` argument: an id, a doc URL of this server (`…/d/<id>`, `…/api/docs/<id>`) or an edit link
 * (`…/d/<id>/edit#sde_…`, which carries the edit token). A URL of another server is refused: its
 * credentials would be sent to this one.
 */
export function parseDocRef(publicUrl: string, ref: string): { id: string; editToken: string | null } {
  const trimmed = ref.trim();
  if (!/^https?:\/\//i.test(trimmed)) {
    if (!ID_RE.test(trimmed)) throw fail(400, "invalid-doc", `not a doc id or URL: ${redact(trimmed)}`);
    return { id: trimmed, editToken: null };
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw fail(400, "invalid-doc", `not a valid doc URL: ${redact(trimmed)}`);
  }
  const m = /^(.*?)\/(?:d|api\/docs)\/([A-Za-z0-9_-]+)(\/edit\/?$)?(?:\/|$)/.exec(url.pathname);
  if (!m || !m[2] || !ID_RE.test(m[2]))
    throw fail(400, "invalid-doc", `not a sharedoc doc URL (expected …/d/<id>): ${redact(trimmed)}`);
  const base = (url.origin + (m[1] ?? "")).replace(/\/+$/, "");
  if (base !== publicUrl.replace(/\/+$/, ""))
    throw fail(
      400,
      "foreign-server",
      `the doc URL is for ${base}, but this MCP server is ${publicUrl}`,
      `connect an MCP client to ${base}/mcp to work with docs there`,
    );
  let editToken: string | null = null;
  if (m[3]) {
    editToken = url.hash.slice(1);
    if (!EDIT_TOKEN_RE.test(editToken))
      throw fail(
        400,
        "invalid-doc",
        `edit link without a valid edit token: ${redact(trimmed)}`,
        "an edit link looks like …/d/<id>/edit#sde_… — pass it again in full",
      );
  }
  return { id: m[2], editToken };
}

export function resolveDoc(caller: Caller, args: DocArgs): DocTarget {
  const { id, editToken: linkToken } = parseDocRef(caller.publicUrl, args.doc);
  if (args.editToken !== undefined && !EDIT_TOKEN_RE.test(args.editToken))
    throw invalidRequest("editToken is not an edit token (sde_…)");
  if (args.editToken && linkToken && args.editToken !== linkToken)
    throw invalidRequest("the edit link and editToken name different edit tokens; pass one of them");
  if (args.password !== undefined && args.password.length > LIMITS.maxPasswordLength)
    throw invalidRequest(`password is longer than ${LIMITS.maxPasswordLength} characters`);
  const folderToken =
    args.folderLink !== undefined ? parseFolderLink(caller.publicUrl, args.folderLink).token : null;
  return {
    id,
    editToken: args.editToken || linkToken || null,
    password: args.password || null,
    folderToken,
  };
}

const NO_EDIT_TOKEN_HINT =
  "pass the edit link (…/d/<id>/edit#sde_…) as doc or the edit token as editToken; or connect with a login of an owner or editor of the doc";

/**
 * Headers for editor/owner actions: the edit token, else the caller's login carries the role. With
 * `folderLinkOk` (editing, never owner settings), an editor folder link may carry it instead.
 */
export function editHeaders(caller: Caller, t: DocTarget, folderLinkOk = false): Record<string, string> {
  if (t.editToken) return { [HEADERS.editToken]: t.editToken };
  const folder = folderLinkOk ? folderHeaders(t.folderToken) : {};
  if (caller.principal || Object.keys(folder).length) return folder;
  throw fail(
    400,
    "no-edit-token",
    `no edit token for doc ${t.id}, and this MCP connection is anonymous`,
    `${NO_EDIT_TOKEN_HINT}; or pass folderLink: an editor link of a shared folder the doc is in`,
  );
}

/**
 * Headers granting read/comment access: the edit token, else an access token for the password; a folder
 * link (`folderToken`) travels along either way (the server takes the highest role).
 */
async function accessHeaders(caller: Caller, t: DocTarget): Promise<Record<string, string>> {
  const folder = folderHeaders(t.folderToken);
  if (t.editToken) return { [HEADERS.editToken]: t.editToken, ...folder };
  if (!t.password) return folder;
  if (!t.accessToken) {
    let res: UnlockResponse;
    try {
      res = await api<UnlockResponse>(caller, "POST", docPath(t.id, "/unlock"), {
        body: { password: t.password },
      });
    } catch (err) {
      if (err instanceof ToolFailure && err.body.error === "wrong-password")
        throw new ToolFailure({ ...err.body, message: `wrong password for doc ${t.id}` });
      if (err instanceof ToolFailure && err.body.error === "rate-limited")
        throw new ToolFailure({
          ...err.body,
          message: `too many password attempts for doc ${t.id}; wait a minute before retrying`,
        });
      throw err;
    }
    t.accessToken = res.accessToken;
  }
  return { [HEADERS.accessToken]: t.accessToken, ...folder };
}

/**
 * Runs a doc request with read/comment access, as the CLI does: with a password and a login, the
 * login's role is tried first and the password is exchanged only when the server reports a password
 * lock (401 `locked`, or a locked result per `isLocked`).
 */
export async function withAccess<T>(
  caller: Caller,
  t: DocTarget,
  call: (headers: Record<string, string>) => Promise<T>,
  isLocked: (result: T) => boolean = () => false,
): Promise<T> {
  if (t.editToken || !t.password || t.accessToken || !caller.principal)
    return call(await accessHeaders(caller, t));
  try {
    const result = await call(folderHeaders(t.folderToken));
    if (!isLocked(result)) return result;
  } catch (err) {
    if (!(err instanceof ToolFailure && err.body.error === "locked")) throw err;
  }
  return call(await accessHeaders(caller, t));
}
