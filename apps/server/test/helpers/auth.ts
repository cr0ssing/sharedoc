/**
 * Test helpers for accounts: an auth-enabled config, and users with tokens created directly in the
 * database, so integration tests can act as a logged-in user without running a provider login.
 */
import { randomUUID } from "node:crypto";
import { SESSION_COOKIE, type TokenKind } from "@sharedoc/shared";
import { createAuthToken, findOrCreateUser, type UserRow } from "../../src/accounts.ts";
import type { AuthConfig, Config } from "../../src/config.ts";
import type { Sql } from "../../src/db.ts";

export const TEST_SESSION_TTL_MS = 30 * 86_400_000;
/** Issuer of the `test` provider, and so the authority of its identities (`providerAuthority`). */
export const TEST_AUTHORITY = "https://sso.invalid/realms/test";

/** An `AuthConfig` with one OIDC provider named `test` (never contacted). */
export function testAuthConfig(
  publicUrl = "http://localhost:4747",
  overrides: Partial<AuthConfig> = {},
): AuthConfig {
  return {
    providers: [
      {
        name: "test",
        type: "oidc",
        label: "Test SSO",
        clientId: "sharedoc",
        clientSecret: "secret",
        issuer: TEST_AUTHORITY,
        scopes: ["openid", "profile", "email"],
        authorizationUrl: null,
        tokenUrl: null,
        userinfoUrl: null,
        claims: {
          sub: "sub",
          email: "email",
          emailVerified: "email_verified",
          name: "name",
          picture: "picture",
        },
        trustEmail: false,
        redirectUri: `${publicUrl}/api/auth/callback/test`,
      },
    ],
    sessionTtlMs: TEST_SESSION_TTL_MS,
    requireLoginForUpload: false,
    ...overrides,
  };
}

/** `config` with login switched on (the `test` provider). */
export function withAuth<C extends Config>(config: C, overrides: Partial<AuthConfig> = {}): C {
  return { ...config, auth: testAuthConfig(config.publicUrl, overrides) };
}

export interface TestUser {
  user: UserRow;
  /** Web session token (`sds_…`) and its id. */
  session: string;
  sessionId: string;
  /** Bearer token (`sdu_…` by default, see `bearerKind`) and its id. */
  bearer: string;
  bearerId: string;
  /** `{ authorization: "Bearer …" }`, to spread into request headers. */
  headers: Record<string, string>;
  /** `sd_session=…` (the plain-http cookie name), for a `cookie` header (send an allowed `origin` on state-changing requests). */
  cookie: string;
}

export interface TestUserOptions {
  name?: string;
  /** Default: a unique `<uuid>@example.test`. Pass null for an account without email. */
  email?: string | null;
  /** Default true. */
  emailVerified?: boolean;
  provider?: string;
  /** Default: `TEST_AUTHORITY`. */
  authority?: string;
  subject?: string;
  /** Kind of the bearer token: `cli` (default) or `pat`. */
  bearerKind?: Exclude<TokenKind, "session">;
  sessionTtlMs?: number;
}

/** Creates (or logs in again) a user through `findOrCreateUser` and gives it a session and a bearer token. */
export async function createTestUser(sql: Sql, opts: TestUserOptions = {}): Promise<TestUser> {
  const unique = randomUUID();
  const { user } = await findOrCreateUser(sql, {
    provider: opts.provider ?? "test",
    authority: opts.authority ?? TEST_AUTHORITY,
    subject: opts.subject ?? unique,
    email: opts.email === undefined ? `${unique}@example.test` : opts.email,
    emailVerified: opts.emailVerified ?? true,
    name: opts.name ?? "Test User",
  });
  const ttlMs = opts.sessionTtlMs ?? TEST_SESSION_TTL_MS;
  const session = await createAuthToken(sql, {
    userId: user.id,
    kind: "session",
    name: "test browser",
    ttlMs,
  });
  const bearerKind = opts.bearerKind ?? "cli";
  const bearer = await createAuthToken(sql, {
    userId: user.id,
    kind: bearerKind,
    name: "test device",
    ...(bearerKind === "cli" ? { ttlMs } : { expiresAt: null }),
  });
  return {
    user,
    session: session.token,
    sessionId: session.row.id,
    bearer: bearer.token,
    bearerId: bearer.row.id,
    headers: { authorization: `Bearer ${bearer.token}` },
    cookie: `${SESSION_COOKIE}=${session.token}`,
  };
}
