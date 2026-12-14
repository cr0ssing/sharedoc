/** HTTP client for the sharedoc REST API + resolution of API URL, doc refs and credentials. */
import {
  BEARER_TOKEN_RE,
  EDIT_TOKEN_RE,
  HEADERS,
  LIMITS,
  type ApiError,
  type CliAuthEntry,
  type UnlockResponse,
} from "@sharedoc/shared";
import { authPath, displayPath, findDoc, findLogin, loadConfig, webhookApiUrlsFor } from "./state.ts";

declare const __SHAREDOC_VERSION__: string;
export const VERSION: string = typeof __SHAREDOC_VERSION__ === "string" ? __SHAREDOC_VERSION__ : "0.0.0-dev";

export const UPLOAD_TIMEOUT_MS = 120_000;
/**
 * A PDF upload (or check) may wait for the body (≤ 60 s on the server), a conversion slot (≤ 30 s)
 * and the conversion itself (≤ 60 s) before it is stored: 300 s leaves room for a slow link.
 */
export const PDF_UPLOAD_TIMEOUT_MS = 300_000;

/** The request timeout for uploading or checking `files`. */
export function uploadTimeout(files: { encoding?: string | undefined }[]): number {
  return files.some((f) => f.encoding === "base64") ? PDF_UPLOAD_TIMEOUT_MS : UPLOAD_TIMEOUT_MS;
}
export const DEFAULT_TIMEOUT_MS = 30_000;

/** Options shared by every command (merged program + command options). */
export interface GlobalOptions {
  apiUrl?: string;
  json?: boolean;
  name?: string;
  password?: string;
  editToken?: string;
  /** A folder link (`…/f/<id>#sdf_…`) or its token: opens that folder and its docs (env SHAREDOC_FOLDER_LINK). */
  folderLink?: string;
}

/** A folder link: `${base}/f/<folderId>#<token>`, or a bare token (`sdf_…`, no base). */
export interface FolderLinkRef {
  token: string;
  folderId: string | null;
  base: string | null;
}

const FOLDER_TOKEN_RE = /^sdf_[0-9a-z]{12}\.[A-Za-z0-9_-]{43}$/;

/** Parses a folder link URL or token; null when `ref` is neither. */
export function parseFolderLink(ref: string): FolderLinkRef | null {
  const t = ref.trim();
  if (FOLDER_TOKEN_RE.test(t)) return { token: t, folderId: null, base: null };
  if (!/^https?:\/\//i.test(t)) return null;
  let url: URL;
  try {
    url = new URL(t);
  } catch {
    return null;
  }
  const m = /^(.*?)\/f\/([A-Za-z0-9_-]{1,64})\/?$/.exec(url.pathname);
  const token = url.hash.slice(1);
  if (!m || !FOLDER_TOKEN_RE.test(token)) return null;
  return { token, folderId: m[2]!, base: (url.origin + (m[1] ?? "")).replace(/\/+$/, "") };
}

/** A folder link URL for messages: without its token. */
export function redactFolderLink(ref: string): string {
  const i = ref.indexOf("#");
  return i < 0 ? (FOLDER_TOKEN_RE.test(ref.trim()) ? "sdf_…" : ref) : `${ref.slice(0, i)}#…`;
}

/**
 * The folder link this run presents (`--folder-link`, env SHAREDOC_FOLDER_LINK, or a folder link given
 * as a command's folder); sent only to its server (a bare token: to the configured API URL).
 */
let folderAccess: FolderLinkRef | null = null;

export function setFolderAccess(ref: FolderLinkRef | null): void {
  folderAccess = ref;
}

export function currentFolderAccess(): FolderLinkRef | null {
  return folderAccess;
}

/** The folder link this run presents to `apiUrl`, if it belongs there. */
export function folderAccessFor(apiUrl: string): FolderLinkRef | null {
  return folderAccess && folderAccess.base === apiUrl ? folderAccess : null;
}

/**
 * Uses a folder link given as a command's folder for this run: only for its own server, and not next to
 * a different `--folder-link`.
 */
export function adoptFolderLink(ref: FolderLinkRef, apiUrl: string, raw: string): void {
  if (ref.base && ref.base !== apiUrl)
    throw new CliError(
      `the folder link ${redactFolderLink(raw)} is for ${ref.base}, but the API URL is ${apiUrl}`,
      "invalid-usage",
      "drop --api-url to use the link's server (its token is never sent to another server)",
    );
  if (folderAccess && folderAccess.token !== ref.token)
    throw new CliError(
      "two different folder links were given (--folder-link / SHAREDOC_FOLDER_LINK and the folder)",
      "invalid-usage",
      "pass one of them",
    );
  folderAccess = { ...ref, base: ref.base ?? apiUrl };
}

/** Thrown for any non-2xx API response, or synthesised for client-side failures. */
export class ApiFailure extends Error {
  readonly body: ApiError;
  constructor(body: ApiError) {
    super(body.message);
    this.body = body;
  }
}

/** Thrown for usage / local errors (bad flags, missing files…). Printed as `error: <message>`. */
export class CliError extends Error {
  readonly code: string;
  readonly hint: string | undefined;
  constructor(message: string, code = "cli-error", hint?: string) {
    super(message);
    this.code = code;
    this.hint = hint;
  }
}

export function normalizeApiUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new CliError(`invalid API URL: ${raw}`, "invalid-api-url");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new CliError(`API URL must be http(s): ${raw}`, "invalid-api-url");
  }
  return (url.origin + url.pathname).replace(/\/+$/, "");
}

export type ApiUrlSource = "flag" | "doc-url" | "registry" | "env" | "config";

export const MISSING_API_URL_HINT =
  "set it once for every command: `sharedoc config set api-url <url>` (or env SHAREDOC_API_URL); after that --api-url is optional";

/** API base precedence: --api-url > env SHAREDOC_API_URL > config.json; null when none is set. */
export function findApiUrl(opts: GlobalOptions): { apiUrl: string; source: ApiUrlSource } | null {
  if (opts.apiUrl) return { apiUrl: normalizeApiUrl(opts.apiUrl), source: "flag" };
  if (process.env.SHAREDOC_API_URL)
    return { apiUrl: normalizeApiUrl(process.env.SHAREDOC_API_URL), source: "env" };
  const config = loadConfig();
  if (config.apiUrl) return { apiUrl: normalizeApiUrl(config.apiUrl), source: "config" };
  return null;
}

/** As `findApiUrl`, but there is no default server: without one, fails suggesting a global setting. */
export function resolveApiUrl(opts: GlobalOptions): { apiUrl: string; source: ApiUrlSource } {
  const found = findApiUrl(opts);
  if (found) return found;
  throw new CliError("no sharedoc API URL: pass --api-url <url>", "missing-api-url", MISSING_API_URL_HINT);
}

export interface DocTarget {
  id: string;
  apiUrl: string;
  apiUrlSource: ApiUrlSource;
  /** From --edit-token, an edit link (`…/d/<id>/edit#sde_…`), SHAREDOC_EDIT_TOKEN, else the local registry. */
  editToken: string | null;
  /** From --password / SHAREDOC_PASSWORD (access only). Exchanged for an access token via /unlock. */
  password: string | null;
  /** Access token from POST /unlock, cached for this invocation only (never persisted). */
  accessToken?: string;
}

const ID_RE = /^[A-Za-z0-9_-]{4,64}$/;

/**
 * Parses an id or any doc URL (`…/d/<id>`, `…/d/<id>/raw…`, `…/api/docs/<id>…`). An edit link
 * (`…/d/<id>/edit#<editToken>`) also yields its edit token.
 */
export function parseDocRef(ref: string): { id: string; base: string | null; editToken: string | null } {
  const trimmed = ref.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      throw new CliError(`not a valid doc URL: ${redactEditLink(ref)}`, "invalid-doc");
    }
    const m = /^(.*?)\/(?:d|api\/docs)\/([A-Za-z0-9_-]+)(\/edit\/?$)?(?:\/|$)/.exec(url.pathname);
    if (!m || !m[2])
      throw new CliError(`not a sharedoc doc URL (expected …/d/<id>): ${redactEditLink(ref)}`, "invalid-doc");
    let editToken: string | null = null;
    if (m[3]) {
      editToken = url.hash.slice(1);
      if (!EDIT_TOKEN_RE.test(editToken)) {
        throw new CliError(
          `edit link without a valid edit token: ${redactEditLink(ref)}`,
          "invalid-doc",
          "an edit link looks like …/d/<id>/edit#sde_… — copy it again in full (quote it in the shell)",
        );
      }
    }
    return { id: m[2], base: (url.origin + (m[1] ?? "")).replace(/\/+$/, ""), editToken };
  }
  if (!ID_RE.test(trimmed)) throw new CliError(`not a doc id or URL: ${redactEditLink(ref)}`, "invalid-doc");
  return { id: trimmed, base: null, editToken: null };
}

/** A doc URL for messages: the fragment (an edit link's token) never ends up in output or logs. */
export function redactEditLink(ref: string): string {
  const i = ref.indexOf("#");
  return i < 0 ? ref : `${ref.slice(0, i)}#…`;
}

/**
 * Resolves a `<doc>` argument. API base: --api-url > the doc URL's origin > env > the registry entry's
 * API URL (an upload, else a single server this machine holds webhook manage tokens for) > config
 * (none of them: error, see `resolveApiUrl`).
 */
export function resolveDoc(ref: string, opts: GlobalOptions): DocTarget {
  const { id, base, editToken: linkToken } = parseDocRef(ref);
  let apiUrl: string;
  let apiUrlSource: ApiUrlSource;
  if (opts.apiUrl) {
    apiUrl = normalizeApiUrl(opts.apiUrl);
    apiUrlSource = "flag";
  } else if (base) {
    apiUrl = base;
    apiUrlSource = "doc-url";
  } else if (process.env.SHAREDOC_API_URL) {
    apiUrl = normalizeApiUrl(process.env.SHAREDOC_API_URL);
    apiUrlSource = "env";
  } else {
    const known = findDoc(id)?.apiUrl;
    const hookUrls = known ? [] : webhookApiUrlsFor(id);
    const fromRegistry = known ?? (hookUrls.length === 1 ? hookUrls[0] : undefined);
    if (fromRegistry) {
      apiUrl = fromRegistry;
      apiUrlSource = "registry";
    } else {
      ({ apiUrl, source: apiUrlSource } = resolveApiUrl(opts));
    }
  }
  // An edit link's token belongs to the link's server: never send it to a different --api-url.
  if (linkToken && base && apiUrl !== base) {
    throw new CliError(
      `the edit link is for ${base}, but the API URL is ${apiUrl} (from ${apiUrlSource})`,
      "invalid-doc",
      "drop --api-url to use the link's server, or pass the token with --edit-token",
    );
  }
  const entry = findDoc(id, apiUrl);
  const editToken =
    opts.editToken ||
    linkToken ||
    envEditTokenFor(apiUrl) ||
    (entry && entry.apiUrl === apiUrl ? entry.editToken : null) ||
    null;
  return { id, apiUrl, apiUrlSource, editToken, password: accessPassword(opts) };
}

/**
 * The API URL environment credentials (`SHAREDOC_TOKEN`, `SHAREDOC_EDIT_TOKEN`) belong to:
 * SHAREDOC_API_URL, else config (null when neither is set). Deliberately independent of --api-url and
 * of a doc URL's origin, so a one-off target never receives credentials configured for another server.
 */
export function envCredentialsApiUrl(): string | null {
  try {
    return findApiUrl({})?.apiUrl ?? null;
  } catch {
    return null;
  }
}

/** The login command for `apiUrl`: bare when it is the configured API URL, else with --api-url. */
export function loginCommandFor(apiUrl: string): string {
  return envCredentialsApiUrl() === apiUrl ? "sharedoc login" : `sharedoc login --api-url ${apiUrl}`;
}

/** `SHAREDOC_EDIT_TOKEN`, only when `apiUrl` is the API URL it is configured for. */
function envEditTokenFor(apiUrl: string): string | null {
  const env = process.env.SHAREDOC_EDIT_TOKEN?.trim();
  return env && envCredentialsApiUrl() === apiUrl ? env : null;
}

/** Explains why an environment credential was not used for `apiUrl` (for hints), or "". */
function envCredentialNote(name: "SHAREDOC_TOKEN" | "SHAREDOC_EDIT_TOKEN", apiUrl: string): string {
  if (!process.env[name]?.trim()) return "";
  const configured = envCredentialsApiUrl();
  if (configured === apiUrl) return "";
  return `${name} is only sent to ${configured ?? "the configured API URL"} (SHAREDOC_API_URL, else config), not to ${apiUrl}`;
}

/** Hint about SHAREDOC_TOKEN not applying to `apiUrl`, or "". */
export function envTokenNote(apiUrl: string): string {
  return envCredentialNote("SHAREDOC_TOKEN", apiUrl);
}

export function accessPassword(opts: GlobalOptions): string | null {
  return opts.password || process.env.SHAREDOC_PASSWORD || null;
}

const NO_EDIT_TOKEN_HINT =
  "owner actions need the edit token from the create receipt: pass the edit link (…/d/<id>/edit#sde_…) as <doc>, --edit-token <sde_…> or set SHAREDOC_EDIT_TOKEN";

/** Throws a helpful error when an owner action has no edit token available. */
export function requireEditToken(target: DocTarget): string {
  if (target.editToken) return target.editToken;
  const envNote = envCredentialNote("SHAREDOC_EDIT_TOKEN", target.apiUrl);
  throw new CliError(
    `no edit token for doc ${target.id} (${target.apiUrl}) on this machine`,
    "no-edit-token",
    envNote ? `${envNote}; pass --edit-token for it. ${NO_EDIT_TOKEN_HINT}` : NO_EDIT_TOKEN_HINT,
  );
}

/**
 * Headers for editor/owner actions: the edit token when known. Without one, a login for the doc's API
 * URL may carry the role instead (the bearer token is added by `request`); the server decides.
 */
export function editHeaders(target: DocTarget, folderLinkOk = false): Record<string, string> {
  if (target.editToken) return ownerHeaders(target.editToken);
  if (bearerFor(target.apiUrl)) return {};
  // Editing (never owner settings): an editor folder link of the doc's server may carry the role.
  if (folderLinkOk && folderAccessFor(target.apiUrl)) return {};
  const envNotes = [
    envCredentialNote("SHAREDOC_EDIT_TOKEN", target.apiUrl),
    envCredentialNote("SHAREDOC_TOKEN", target.apiUrl),
  ].filter(Boolean);
  throw new CliError(
    `no edit token for doc ${target.id} (${target.apiUrl}) on this machine, and not logged in there`,
    "no-edit-token",
    `${envNotes.length ? `${envNotes.join("; ")}. ` : ""}${NO_EDIT_TOKEN_HINT}; or log in with \`${loginCommandFor(target.apiUrl)}\` as an owner or editor of the doc`,
  );
}

// ─── login tokens (Authorization: Bearer) ───

export type BearerSource = "env" | "file";

export interface Bearer {
  token: string;
  source: BearerSource;
  apiUrl: string;
  /** Cached user of a saved login (file only). */
  user?: CliAuthEntry["user"];
}

/**
 * Kept for the command wrapper: `SHAREDOC_TOKEN` belongs to the API URL configured independently of
 * --api-url (see `envCredentialsApiUrl`), so the invocation's options do not change where it goes.
 */
export function setAuthScope(opts: GlobalOptions): void {
  const raw = opts.folderLink ?? process.env.SHAREDOC_FOLDER_LINK;
  if (!raw) return setFolderAccess(null);
  const ref = parseFolderLink(raw);
  if (!ref)
    throw new CliError(
      `not a folder link: ${redactFolderLink(raw)}`,
      "invalid-usage",
      "a folder link looks like https://…/f/<id>#sdf_… (quote it in the shell), or pass just its sdf_… token",
    );
  if (!ref.base) {
    // A bare token names no server: it belongs to the API URL in use (--api-url, env, config), never
    // to a doc URL's origin. Without one it is sent nowhere.
    let base: string | null = null;
    try {
      base = findApiUrl(opts)?.apiUrl ?? null;
    } catch {
      /* an invalid API URL fails in the command itself */
    }
    return setFolderAccess({ ...ref, base });
  }
  setFolderAccess(ref);
}

/** Describes where a bearer token came from, for messages (never the token itself). */
export function bearerLabel(b: Pick<Bearer, "source">): string {
  return b.source === "env" ? "SHAREDOC_TOKEN" : `the login saved in ${displayPath(authPath())}`;
}

/**
 * The login token for exactly this API URL: `SHAREDOC_TOKEN` (when `apiUrl` is the API URL configured
 * by SHAREDOC_API_URL / config; never an --api-url override), else the entry of `~/.sharedoc/auth.json` issued by this API URL, else null.
 */
export function bearerFor(apiUrl: string): Bearer | null {
  const env = process.env.SHAREDOC_TOKEN?.trim();
  if (env && envCredentialsApiUrl() === apiUrl) {
    if (!BEARER_TOKEN_RE.test(env)) {
      throw new CliError(
        "SHAREDOC_TOKEN is not a sharedoc token (expected sdu_… or sdp_…)",
        "invalid-token",
        "create one with `sharedoc tokens create <name>`, or unset SHAREDOC_TOKEN",
      );
    }
    return { token: env, source: "env", apiUrl };
  }
  const entry = findLogin(apiUrl);
  if (!entry) return null;
  if (typeof entry.token !== "string" || !BEARER_TOKEN_RE.test(entry.token)) {
    throw new CliError(
      `the saved login for ${apiUrl} in ${displayPath(authPath())} is damaged`,
      "invalid-token",
      "run `sharedoc logout` and `sharedoc login` again",
    );
  }
  return { token: entry.token, source: "file", apiUrl, user: entry.user };
}

/** Headers for owner actions: the edit token only (never a password). */
export function ownerHeaders(editToken: string): Record<string, string> {
  return { [HEADERS.editToken]: editToken };
}

/**
 * Headers granting read/comment access to a doc for this invocation.
 * - edit token known → send it (it alone grants access; no unlock round trip);
 * - password given → `POST /api/docs/:id/unlock` with the password in the JSON body (so non-ASCII
 *   passwords work), then send the returned access token in `x-sharedoc-access`. The token is cached
 *   on the target in memory only — it is never written to disk;
 * - neither → no auth headers (works for unprotected docs; protected ones answer 401 locked).
 */
export async function accessHeaders(target: DocTarget): Promise<Record<string, string>> {
  if (target.editToken) return ownerHeaders(target.editToken);
  if (!target.password) return {};
  if (!target.accessToken) {
    if (target.password.length > LIMITS.maxPasswordLength) {
      throw new CliError(
        `--password is longer than ${LIMITS.maxPasswordLength} characters`,
        "invalid-request",
      );
    }
    let res: UnlockResponse;
    try {
      res = await request<UnlockResponse>(target.apiUrl, "POST", docPath(target.id, "/unlock"), {
        body: { password: target.password },
      });
    } catch (err) {
      if (err instanceof ApiFailure && err.body.error === "wrong-password") {
        throw new ApiFailure({
          ...err.body,
          message: `wrong password for doc ${target.id} (from --password / SHAREDOC_PASSWORD)`,
        });
      }
      if (err instanceof ApiFailure && err.body.error === "rate-limited") {
        throw new ApiFailure({
          ...err.body,
          message: `too many password attempts for doc ${target.id}; wait a minute before retrying`,
        });
      }
      throw err;
    }
    if (!res || typeof res.accessToken !== "string" || !res.accessToken) {
      throw new CliError(
        `unexpected unlock response from ${target.apiUrl} for doc ${target.id}`,
        "bad-response",
      );
    }
    target.accessToken = res.accessToken;
  }
  return { [HEADERS.accessToken]: target.accessToken };
}

/**
 * Runs a doc request with read/comment access. With a password but no edit token, a login for the
 * doc's API URL is tried first (`call({})`, the bearer added by `request`): its role may open the doc
 * where the password cannot (a restricted doc answers /unlock with 403 `restricted`, and a stale
 * password with `wrong-password`). Only when the server reports a password lock (401 `locked`, or a
 * locked result per `isLocked`) is the password exchanged via /unlock and the request repeated.
 * Without a login it unlocks first, as before.
 */
export async function withAccess<T>(
  target: DocTarget,
  call: (headers: Record<string, string>) => Promise<T>,
  isLocked: (result: T) => boolean = () => false,
): Promise<T> {
  if (target.editToken || !target.password || target.accessToken || !bearerFor(target.apiUrl))
    return call(await accessHeaders(target));
  try {
    const result = await call({});
    if (!isLocked(result)) return result;
  } catch (err) {
    if (!(err instanceof ApiFailure && err.body.error === "locked")) throw err;
  }
  return call(await accessHeaders(target));
}

export interface RequestOptions {
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
  query?: Record<string, string | number | undefined>;
  /**
   * Bearer token to send. Omitted: the login for this exact API URL, if any (`bearerFor`). `null`:
   * none. A string: exactly this token (logout / re-login revoke a specific token).
   */
  bearer?: string | null;
}

/** Performs a JSON request. Resolves with the parsed body on 2xx; throws ApiFailure / CliError otherwise. */
export async function request<T>(
  apiUrl: string,
  method: string,
  path: string,
  opts: RequestOptions = {},
): Promise<T> {
  const url = new URL(apiUrl + path);
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
  }
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const headers: Record<string, string> = {
    accept: "application/json",
    "user-agent": `sharedoc/${VERSION}`,
    ...opts.headers,
  };
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  // A login token goes only to the API URL it was issued for: it is looked up by this request's base.
  const bearer: Pick<Bearer, "token" | "source"> | null =
    opts.bearer === undefined
      ? bearerFor(apiUrl)
      : opts.bearer === null
        ? null
        : { token: opts.bearer, source: "file" };
  if (bearer) headers[HEADERS.authorization] = `Bearer ${bearer.token}`;
  // A folder link goes only to the server it belongs to (a bare token: the configured API URL).
  if (folderAccess && !headers[HEADERS.folderAccess] && folderAccess.base === apiUrl)
    headers[HEADERS.folderAccess] = folderAccess.token;
  for (const [k, v] of Object.entries(headers)) {
    // fetch() rejects non-Latin-1 header values with an opaque TypeError; fail clearly instead.
    if (!/^[\x20-\x7e]*$/.test(v))
      throw new CliError(`invalid characters in the ${k} value (must be printable ASCII)`, "invalid-request");
  }
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: AbortSignal.timeout(timeoutMs),
      // Never follow redirects: they would forward the edit token / access token / upload body to
      // whatever origin the Location names.
      redirect: "manual",
    });
  } catch (err) {
    const e = err as Error & { cause?: { code?: string; message?: string } };
    if (e.name === "TimeoutError" || e.name === "AbortError") {
      throw new CliError(
        `request to the sharedoc API at ${apiUrl} timed out after ${Math.round(timeoutMs / 1000)}s (${method} ${path})`,
        "timeout",
      );
    }
    const detail = e.cause?.code || e.cause?.message || e.message;
    throw new CliError(
      `could not reach the sharedoc API at ${apiUrl} (${detail})`,
      "network-error",
      "is the server running? Point the CLI at it with --api-url <url>, SHAREDOC_API_URL or `sharedoc config set api-url <url>`",
    );
  }
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel();
    const location = res.headers.get("location");
    let target = location ?? "(no Location header)";
    if (location) {
      try {
        target = new URL(location, url).href;
      } catch {
        /* keep the raw value */
      }
    }
    throw new CliError(
      `API redirected to ${target}; set --api-url to the final URL (redirects are not followed so credentials are never forwarded)`,
      "redirect",
      "point the CLI at the server's final URL with --api-url, SHAREDOC_API_URL or `sharedoc config set api-url <url>`",
    );
  }
  const text = await res.text();
  let data: unknown = undefined;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
  }
  if (!res.ok) {
    const body = data as Partial<ApiError> | undefined;
    if (bearer && body && typeof body === "object" && body.error === "invalid-token") {
      throw new ApiFailure({
        ok: false,
        status: res.status,
        error: "invalid-token",
        message: `${bearerLabel(bearer)} for ${apiUrl} is no longer valid (revoked or expired)`,
      });
    }
    if (body && typeof body === "object" && typeof body.error === "string") {
      throw new ApiFailure({
        ok: false,
        status: body.status ?? res.status,
        error: body.error,
        message: body.message ?? res.statusText,
        ...(body.issues ? { issues: body.issues } : {}),
      });
    }
    throw new ApiFailure({
      ok: false,
      status: res.status,
      error: res.status === 404 ? "not-found" : `http-${res.status}`,
      message: `${method} ${url.pathname} failed with HTTP ${res.status}${text ? `: ${text.slice(0, 200).trim()}` : ""}`,
    });
  }
  if (data === undefined && text) {
    throw new CliError(
      `unexpected non-JSON response from ${apiUrl} (${method} ${path}); is --api-url pointing at a sharedoc server?`,
      "bad-response",
    );
  }
  return data as T;
}

export const docPath = (id: string, rest = ""): string => `/api/docs/${encodeURIComponent(id)}${rest}`;
