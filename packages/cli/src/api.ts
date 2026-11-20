/** HTTP client for the sharedoc REST API + resolution of API URL, doc refs and credentials. */
import {
  DEFAULT_API_URL,
  EDIT_TOKEN_RE,
  HEADERS,
  LIMITS,
  type ApiError,
  type UnlockResponse,
} from "@sharedoc/shared";
import { findDoc, loadConfig } from "./state.ts";

declare const __SHAREDOC_VERSION__: string;
export const VERSION: string = typeof __SHAREDOC_VERSION__ === "string" ? __SHAREDOC_VERSION__ : "0.0.0-dev";

export const UPLOAD_TIMEOUT_MS = 120_000;
export const DEFAULT_TIMEOUT_MS = 30_000;

/** Options shared by every command (merged program + command options). */
export interface GlobalOptions {
  apiUrl?: string;
  json?: boolean;
  name?: string;
  password?: string;
  editToken?: string;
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

export type ApiUrlSource = "flag" | "doc-url" | "registry" | "env" | "config" | "default";

/** API base precedence: --api-url > env SHAREDOC_API_URL > config.json > DEFAULT_API_URL. */
export function resolveApiUrl(opts: GlobalOptions): { apiUrl: string; source: ApiUrlSource } {
  if (opts.apiUrl) return { apiUrl: normalizeApiUrl(opts.apiUrl), source: "flag" };
  if (process.env.SHAREDOC_API_URL)
    return { apiUrl: normalizeApiUrl(process.env.SHAREDOC_API_URL), source: "env" };
  const config = loadConfig();
  if (config.apiUrl) return { apiUrl: normalizeApiUrl(config.apiUrl), source: "config" };
  return { apiUrl: DEFAULT_API_URL, source: "default" };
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
 * API URL > config > default.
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
    const known = findDoc(id);
    if (known) {
      apiUrl = known.apiUrl;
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
    process.env.SHAREDOC_EDIT_TOKEN ||
    (entry && entry.apiUrl === apiUrl ? entry.editToken : null) ||
    null;
  return { id, apiUrl, apiUrlSource, editToken, password: accessPassword(opts) };
}

export function accessPassword(opts: GlobalOptions): string | null {
  return opts.password || process.env.SHAREDOC_PASSWORD || null;
}

/** Throws a helpful error when an owner action has no edit token available. */
export function requireEditToken(target: DocTarget): string {
  if (target.editToken) return target.editToken;
  throw new CliError(
    `no edit token for doc ${target.id} (${target.apiUrl}) on this machine`,
    "no-edit-token",
    "owner actions need the edit token from the create receipt: pass the edit link (…/d/<id>/edit#sde_…) as <doc>, --edit-token <sde_…> or set SHAREDOC_EDIT_TOKEN",
  );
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

export interface RequestOptions {
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
  query?: Record<string, string | number | undefined>;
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
