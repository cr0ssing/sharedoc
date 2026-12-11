import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_PORT, DEFAULT_SOURCE_URL, type Imprint } from "@sharedoc/shared";
import { parseTrustedProxies, type TrustedProxies } from "./clientip.ts";

export interface Config {
  port: number;
  host: string;
  publicUrl: string;
  databaseUrl: string;
  s3: {
    endpoint: string | undefined;
    region: string;
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
    forcePathStyle: boolean;
  };
  sessionSecret: string;
  /** Webhook targets on private/loopback addresses; only when ALLOW_PRIVATE_WEBHOOKS=true is set explicitly. */
  allowPrivateWebhooks: boolean;
  /**
   * Avatar pictures (login providers' `picture` claim) on private/loopback addresses; only when
   * ALLOW_PRIVATE_AVATARS=true is set explicitly (a local provider such as the fake IdP). Independent of
   * ALLOW_PRIVATE_WEBHOOKS.
   */
  allowPrivateAvatars: boolean;
  /**
   * Pictures stored with comments (snapshots of the page and attached images), per document: at most
   * PICTURES_MAX_PER_DOC (default 1000) and PICTURES_MAX_MB_PER_DOC megabytes together (default 200).
   * Over a limit a snapshot is left out and attached images are refused.
   */
  pictures: { maxPerDoc: number; maxBytesPerDoc: number };
  /**
   * Origins (scheme://host[:port]) whose browser requests may use the access cookie: PUBLIC_URL's origin
   * plus ALLOWED_ORIGINS (comma separated; default: the Vite dev viewer on :5173).
   */
  allowedOrigins: string[];
  /**
   * Reverse proxies (TRUSTED_PROXIES: IPs, CIDRs, `loopback`, `private`) whose X-Forwarded-For names
   * the client address for per-address limits. Null: the header is ignored.
   */
  trustedProxies: TrustedProxies | null;
  /** Who runs this instance (IMPRESS_NAME, IMPRESS_ADDRESS, IMPRESS_EMAIL); null unless all three are set. */
  imprint: Imprint | null;
  /** Source code shown to users (SOURCE_URL; default: the upstream repository). */
  sourceUrl: string;
  /** Directory of the built web app (served when it exists). */
  webDist: string;
  production: boolean;
  /** Login providers (AUTH_* variables); null while login is off (AUTH_PROVIDERS unset or empty). */
  auth: AuthConfig | null;
  /**
   * PDF conversion: PDF_CONCURRENCY conversions at once (default 2), PDF_QUEUE waiting (default 8),
   * PDF_MEMORY_LIMIT_MB memory of one conversion process (default 768; Linux: a hard kernel limit at
   * this plus V8's 512 MB code range reservation, and its resident memory sampled against it; see
   * pdf/convert.ts), PDF_RATE_LIMIT conversions per 10 minutes and client address (default 30).
   */
  pdf: { concurrency: number; maxQueue: number; memoryLimitBytes: number; ratePerWindow: number };
  /**
   * The MCP endpoints (`/mcp`, and with login `/mcp/account` plus the OAuth endpoints of the MCP
   * login). On unless MCP_ENABLED=false.
   */
  mcp: { enabled: boolean };
}

/** Claim names in the ID token / userinfo response (AUTH_<NAME>_CLAIM_*). */
export interface ClaimMapping {
  sub: string;
  email: string;
  emailVerified: string;
  name: string;
  picture: string;
}

export interface AuthProviderConfig {
  /** `[a-z0-9-]+`, from AUTH_PROVIDERS; part of the callback path. */
  name: string;
  type: "oidc" | "oauth2";
  /** Login button text (AUTH_<NAME>_LABEL, default: the name). */
  label: string;
  clientId: string;
  clientSecret: string;
  /** `oidc`: issuer URL for discovery (`/.well-known/openid-configuration`). Null for `oauth2`. */
  issuer: string | null;
  scopes: string[];
  /** Explicit endpoints; required for `oauth2`, optional overrides of discovery for `oidc`. */
  authorizationUrl: string | null;
  tokenUrl: string | null;
  userinfoUrl: string | null;
  claims: ClaimMapping;
  /** Treat every email from this provider as verified (AUTH_<NAME>_TRUST_EMAIL). */
  trustEmail: boolean;
  /** `${PUBLIC_URL}/api/auth/callback/<name>`: register this at the provider. */
  redirectUri: string;
}

export interface AuthConfig {
  /** In AUTH_PROVIDERS order. */
  providers: AuthProviderConfig[];
  /** Lifetime of web sessions and CLI logins, sliding (AUTH_SESSION_TTL, default 30d). */
  sessionTtlMs: number;
  /** `POST /api/docs` needs a login (AUTH_REQUIRE_LOGIN_FOR_UPLOAD). */
  requireLoginForUpload: boolean;
}

const here = dirname(fileURLToPath(import.meta.url));
/** apps/server */
export const SERVER_ROOT = resolve(here, "..");

/** Loads `.env` from the repo root and apps/server (if present). Real env vars win. */
export function loadDotEnv(): void {
  for (const file of [resolve(SERVER_ROOT, ".env"), resolve(SERVER_ROOT, "../../.env")]) {
    if (existsSync(file)) {
      try {
        process.loadEnvFile(file);
      } catch {
        // ignore malformed .env
      }
    }
  }
}

function bool(v: string | undefined, fallback: boolean): boolean {
  if (v === undefined || v === "") return fallback;
  return /^(1|true|yes|on)$/i.test(v);
}

const DEV_VIEWER_ORIGINS = ["http://localhost:5173", "http://127.0.0.1:5173"];

function originOf(url: string): string | null {
  try {
    const o = new URL(url).origin;
    return o === "null" ? null : o;
  } catch {
    return null;
  }
}

function allowedOrigins(publicUrl: string, raw: string | undefined): string[] {
  const extra =
    raw === undefined
      ? DEV_VIEWER_ORIGINS
      : raw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
  const out = new Set<string>();
  for (const u of [publicUrl, ...extra]) {
    const o = originOf(u);
    if (o) out.add(o);
  }
  return [...out];
}

/** The operator for the Impressum and privacy policy. `\n` in IMPRESS_ADDRESS separates lines. */
function imprint(env: NodeJS.ProcessEnv): Imprint | null {
  const name = env.IMPRESS_NAME?.trim();
  const address = env.IMPRESS_ADDRESS?.replace(/\\n/g, "\n").trim();
  const email = env.IMPRESS_EMAIL?.trim();
  return name && address && email ? { name, address, email } : null;
}

/** SOURCE_URL when it is an http(s) URL (it becomes a link in the web app), else the upstream repository. */
function sourceUrl(raw: string | undefined): string {
  const url = raw?.trim();
  if (!url) return DEFAULT_SOURCE_URL;
  if (/^https?:\/\/[^\s]+$/i.test(url)) return url;
  console.warn(`[sharedoc] WARNING: SOURCE_URL must be an http(s) URL; using ${DEFAULT_SOURCE_URL}.`);
  return DEFAULT_SOURCE_URL;
}

const DURATION_UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 } as const;

/** `90s`, `30m`, `12h`, `30d`, `2w` → milliseconds; null when malformed or not positive. */
export function parseDuration(value: string): number | null {
  const m = /^(\d{1,6})([smhdw])$/.exec(value.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return n > 0 ? n * DURATION_UNIT_MS[m[2] as keyof typeof DURATION_UNIT_MS] : null;
}

const DEFAULT_SESSION_TTL_MS = 30 * 86_400_000;
const PROVIDER_NAME_RE = /^[a-z0-9-]+$/;
const DEFAULT_CLAIMS: ClaimMapping = {
  sub: "sub",
  email: "email",
  emailVerified: "email_verified",
  name: "name",
  picture: "picture",
};

/** Thrown at startup for invalid AUTH_* configuration (a login button that cannot work is worse). */
export class ConfigError extends Error {
  constructor(message: string) {
    super(`[sharedoc] invalid configuration: ${message}`);
    this.name = "ConfigError";
  }
}

function httpUrl(raw: string | undefined, variable: string): string | null {
  const v = raw?.trim();
  if (!v) return null;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new ConfigError(`${variable} is not a valid URL`);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:")
    throw new ConfigError(`${variable} must be an http(s) URL`);
  return v;
}

/** A whole number ≥ 0 (0 switches the feature off); `fallback` when unset. */
function wholeNumber(raw: string | undefined, fallback: number, variable: string): number {
  const v = raw?.trim();
  if (v === undefined || v === "") return fallback;
  if (!/^\d{1,9}$/.test(v)) throw new ConfigError(`${variable} must be a whole number`);
  return Number(v);
}

function strictBool(raw: string | undefined, variable: string): boolean {
  const v = raw?.trim();
  if (v === undefined || v === "") return false;
  if (/^(1|true|yes|on)$/i.test(v)) return true;
  if (/^(0|false|no|off)$/i.test(v)) return false;
  throw new ConfigError(`${variable} must be true or false`);
}

function authProvider(name: string, env: NodeJS.ProcessEnv, publicUrl: string): AuthProviderConfig {
  const prefix = `AUTH_${name.toUpperCase().replace(/-/g, "_")}_`;
  const get = (key: string) => {
    const v = env[prefix + key]?.trim();
    return v === "" ? undefined : v;
  };
  const rawType = (get("TYPE") ?? "oidc").toLowerCase();
  if (rawType !== "oidc" && rawType !== "oauth2")
    throw new ConfigError(`${prefix}TYPE must be oidc or oauth2 (got "${rawType}")`);
  const type = rawType;
  const clientId = get("CLIENT_ID");
  const clientSecret = get("CLIENT_SECRET");
  if (!clientId) throw new ConfigError(`${prefix}CLIENT_ID is required for provider "${name}"`);
  if (!clientSecret) throw new ConfigError(`${prefix}CLIENT_SECRET is required for provider "${name}"`);
  const issuer = httpUrl(get("ISSUER"), `${prefix}ISSUER`);
  const authorizationUrl = httpUrl(get("AUTHORIZATION_URL"), `${prefix}AUTHORIZATION_URL`);
  const tokenUrl = httpUrl(get("TOKEN_URL"), `${prefix}TOKEN_URL`);
  const userinfoUrl = httpUrl(get("USERINFO_URL"), `${prefix}USERINFO_URL`);
  const rawScopes = get("SCOPES");
  if (type === "oidc") {
    if (!issuer) throw new ConfigError(`${prefix}ISSUER is required for oidc provider "${name}"`);
  } else {
    const missing = [
      ["AUTHORIZATION_URL", authorizationUrl],
      ["TOKEN_URL", tokenUrl],
      ["USERINFO_URL", userinfoUrl],
      ["SCOPES", rawScopes],
    ]
      .filter(([, v]) => !v)
      .map(([k]) => prefix + k);
    if (missing.length) throw new ConfigError(`oauth2 provider "${name}" needs ${missing.join(", ")}`);
  }
  const scopes = (rawScopes ?? "openid profile email").split(/[\s,]+/).filter(Boolean);
  return {
    name,
    type,
    label: get("LABEL") ?? name,
    clientId,
    clientSecret,
    issuer: type === "oidc" ? issuer : null,
    scopes,
    authorizationUrl,
    tokenUrl,
    userinfoUrl,
    claims: {
      sub: get("CLAIM_SUB") ?? DEFAULT_CLAIMS.sub,
      email: get("CLAIM_EMAIL") ?? DEFAULT_CLAIMS.email,
      emailVerified: get("CLAIM_EMAIL_VERIFIED") ?? DEFAULT_CLAIMS.emailVerified,
      name: get("CLAIM_NAME") ?? DEFAULT_CLAIMS.name,
      picture: get("CLAIM_PICTURE") ?? DEFAULT_CLAIMS.picture,
    },
    trustEmail: strictBool(get("TRUST_EMAIL"), `${prefix}TRUST_EMAIL`),
    redirectUri: `${publicUrl}/api/auth/callback/${name}`,
  };
}

/** Parses the AUTH_* variables; null when AUTH_PROVIDERS is unset or empty. Throws `ConfigError`. */
export function authConfig(env: NodeJS.ProcessEnv, publicUrl: string): AuthConfig | null {
  const names = (env.AUTH_PROVIDERS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (names.length === 0) return null;
  const seen = new Set<string>();
  for (const name of names) {
    if (!PROVIDER_NAME_RE.test(name))
      throw new ConfigError(`AUTH_PROVIDERS: "${name}" is not a valid provider name ([a-z0-9-]+)`);
    if (seen.has(name)) throw new ConfigError(`AUTH_PROVIDERS names "${name}" twice`);
    // `a-b` and `a_b` would share AUTH_A_B_* variables.
    const key = name.replace(/-/g, "_");
    if (seen.has(key)) throw new ConfigError(`AUTH_PROVIDERS: "${name}" clashes with another provider`);
    seen.add(name);
    seen.add(key);
  }
  const rawTtl = env.AUTH_SESSION_TTL?.trim();
  let sessionTtlMs = DEFAULT_SESSION_TTL_MS;
  if (rawTtl) {
    const ms = parseDuration(rawTtl);
    if (ms === null) throw new ConfigError("AUTH_SESSION_TTL must look like 12h, 30d or 2w");
    sessionTtlMs = ms;
  }
  return {
    providers: names.map((n) => authProvider(n, env, publicUrl)),
    sessionTtlMs,
    requireLoginForUpload: strictBool(env.AUTH_REQUIRE_LOGIN_FOR_UPLOAD, "AUTH_REQUIRE_LOGIN_FOR_UPLOAD"),
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const production = env.NODE_ENV === "production";
  const port = Number(env.PORT ?? DEFAULT_PORT);
  const publicUrl = (env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/+$/, "");
  const sessionSecret = env.SESSION_SECRET ?? "dev-secret-change-me";
  if (production && sessionSecret === "dev-secret-change-me") {
    console.warn(
      "[sharedoc] WARNING: SESSION_SECRET is the development default; set a real secret in production.",
    );
  }
  return {
    port,
    host: env.HOST ?? "0.0.0.0",
    publicUrl,
    databaseUrl: env.DATABASE_URL ?? "postgres://sharedoc:sharedoc@localhost:54329/sharedoc",
    s3: {
      endpoint: env.S3_ENDPOINT === "" ? undefined : (env.S3_ENDPOINT ?? "http://localhost:9099"),
      region: env.S3_REGION ?? "us-east-1",
      bucket: env.S3_BUCKET ?? "sharedoc",
      accessKeyId: env.S3_ACCESS_KEY_ID ?? "sharedoc",
      secretAccessKey: env.S3_SECRET_ACCESS_KEY ?? "sharedoc-secret",
      forcePathStyle: bool(env.S3_FORCE_PATH_STYLE, true),
    },
    sessionSecret,
    allowPrivateWebhooks: bool(env.ALLOW_PRIVATE_WEBHOOKS, false),
    allowPrivateAvatars: bool(env.ALLOW_PRIVATE_AVATARS, false),
    pictures: {
      maxPerDoc: wholeNumber(env.PICTURES_MAX_PER_DOC, 1000, "PICTURES_MAX_PER_DOC"),
      maxBytesPerDoc: wholeNumber(env.PICTURES_MAX_MB_PER_DOC, 200, "PICTURES_MAX_MB_PER_DOC") * 1024 * 1024,
    },
    allowedOrigins: allowedOrigins(publicUrl, env.ALLOWED_ORIGINS),
    trustedProxies: parseTrustedProxies(env.TRUSTED_PROXIES),
    imprint: imprint(env),
    sourceUrl: sourceUrl(env.SOURCE_URL),
    webDist: env.WEB_DIST ? resolve(env.WEB_DIST) : resolve(SERVER_ROOT, "../web/dist"),
    production,
    auth: authConfig(env, publicUrl),
    pdf: pdfConfig(env),
    mcp: { enabled: enabledByDefault(env.MCP_ENABLED, "MCP_ENABLED") },
  };
}

/** Like `strictBool`, but on unless set to a false value. */
function enabledByDefault(raw: string | undefined, variable: string): boolean {
  return raw?.trim() ? strictBool(raw, variable) : true;
}

function pdfConfig(env: NodeJS.ProcessEnv): Config["pdf"] {
  const concurrency = wholeNumber(env.PDF_CONCURRENCY, 2, "PDF_CONCURRENCY");
  const memoryMb = wholeNumber(env.PDF_MEMORY_LIMIT_MB, 768, "PDF_MEMORY_LIMIT_MB");
  const ratePerWindow = wholeNumber(env.PDF_RATE_LIMIT, 30, "PDF_RATE_LIMIT");
  if (concurrency < 1) throw new ConfigError("PDF_CONCURRENCY must be at least 1");
  // below that a PDF at the page limit does not convert (calibration in ARCHITECTURE.md)
  if (memoryMb < 384) throw new ConfigError("PDF_MEMORY_LIMIT_MB must be at least 384");
  if (ratePerWindow < 1) throw new ConfigError("PDF_RATE_LIMIT must be at least 1");
  return {
    concurrency,
    maxQueue: wholeNumber(env.PDF_QUEUE, 8, "PDF_QUEUE"),
    memoryLimitBytes: memoryMb * 1024 * 1024,
    ratePerWindow,
  };
}
