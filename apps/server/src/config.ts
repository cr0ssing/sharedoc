import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_PORT } from "@sharedoc/shared";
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
   * Origins (scheme://host[:port]) whose browser requests may use the access cookie: PUBLIC_URL's origin
   * plus ALLOWED_ORIGINS (comma separated; default: the Vite dev viewer on :5173).
   */
  allowedOrigins: string[];
  /**
   * Reverse proxies (TRUSTED_PROXIES: IPs, CIDRs, `loopback`, `private`) whose X-Forwarded-For names
   * the client address for per-address limits. Null: the header is ignored.
   */
  trustedProxies: TrustedProxies | null;
  /** Directory of the built web app (served when it exists). */
  webDist: string;
  production: boolean;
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
    allowedOrigins: allowedOrigins(publicUrl, env.ALLOWED_ORIGINS),
    trustedProxies: parseTrustedProxies(env.TRUSTED_PROXIES),
    webDist: env.WEB_DIST ? resolve(env.WEB_DIST) : resolve(SERVER_ROOT, "../web/dist"),
    production,
  };
}
