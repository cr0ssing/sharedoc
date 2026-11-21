import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SECURE_SESSION_COOKIE, SESSION_COOKIE } from "@sharedoc/shared";
import { sessionCookie, type UserRow } from "../src/accounts.ts";
import { refreshAvatar } from "../src/avatar.ts";
import { ConfigError, SERVER_ROOT, authConfig, loadConfig, parseDuration } from "../src/config.ts";
import type { Sql } from "../src/db.ts";
import { clearLoginCookie, emailSource, loginCookie, mapClaims, providerAuthority } from "../src/login.ts";
import type { Services } from "../src/services.ts";

const KEYCLOAK = {
  PUBLIC_URL: "https://docs.example.org/",
  AUTH_PROVIDERS: "keycloak",
  AUTH_KEYCLOAK_LABEL: "Company SSO",
  AUTH_KEYCLOAK_ISSUER: "https://sso.example.org/realms/main",
  AUTH_KEYCLOAK_CLIENT_ID: "sharedoc",
  AUTH_KEYCLOAK_CLIENT_SECRET: "s3cret",
};

const FORGE = {
  AUTH_PROVIDERS: "forge",
  AUTH_FORGE_TYPE: "oauth2",
  AUTH_FORGE_CLIENT_ID: "id",
  AUTH_FORGE_CLIENT_SECRET: "secret",
  AUTH_FORGE_AUTHORIZATION_URL: "https://forge.example.org/login/oauth/authorize",
  AUTH_FORGE_TOKEN_URL: "https://forge.example.org/login/oauth/access_token",
  AUTH_FORGE_USERINFO_URL: "https://forge.example.org/api/v1/user",
  AUTH_FORGE_SCOPES: "read:user",
  AUTH_FORGE_CLAIM_SUB: "id",
  AUTH_FORGE_CLAIM_NAME: "full_name",
  AUTH_FORGE_CLAIM_PICTURE: "avatar_url",
  AUTH_FORGE_TRUST_EMAIL: "true",
};

describe("AUTH_* configuration", () => {
  it("is off without providers", () => {
    expect(loadConfig({}).auth).toBeNull();
    expect(loadConfig({ AUTH_PROVIDERS: "" }).auth).toBeNull();
    expect(loadConfig({ AUTH_PROVIDERS: " , " }).auth).toBeNull();
  });

  it("parses an OIDC provider with defaults", () => {
    const auth = loadConfig(KEYCLOAK).auth;
    expect(auth).toEqual({
      providers: [
        {
          name: "keycloak",
          type: "oidc",
          label: "Company SSO",
          clientId: "sharedoc",
          clientSecret: "s3cret",
          issuer: "https://sso.example.org/realms/main",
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
          redirectUri: "https://docs.example.org/api/auth/callback/keycloak",
        },
      ],
      sessionTtlMs: 30 * 86_400_000,
      requireLoginForUpload: false,
    });
  });

  it("parses a plain OAuth2 provider with claim mapping", () => {
    const [p] = loadConfig(FORGE).auth!.providers;
    expect(p).toMatchObject({
      name: "forge",
      type: "oauth2",
      label: "forge",
      issuer: null,
      scopes: ["read:user"],
      tokenUrl: "https://forge.example.org/login/oauth/access_token",
      claims: {
        sub: "id",
        email: "email",
        emailVerified: "email_verified",
        name: "full_name",
        picture: "avatar_url",
      },
      trustEmail: true,
    });
  });

  it("supports several providers, hyphenated names, TTL and upload restriction", () => {
    const auth = loadConfig({
      ...KEYCLOAK,
      ...FORGE,
      AUTH_PROVIDERS: "keycloak, forge,my-idp",
      AUTH_MY_IDP_ISSUER: "https://idp.example.org",
      AUTH_MY_IDP_CLIENT_ID: "a",
      AUTH_MY_IDP_CLIENT_SECRET: "b",
      AUTH_MY_IDP_SCOPES: "openid email",
      AUTH_MY_IDP_TOKEN_URL: "https://idp.example.org/override/token",
      AUTH_SESSION_TTL: "12h",
      AUTH_REQUIRE_LOGIN_FOR_UPLOAD: "true",
    }).auth!;
    expect(auth.providers.map((p) => p.name)).toEqual(["keycloak", "forge", "my-idp"]);
    expect(auth.providers[2]).toMatchObject({
      type: "oidc",
      scopes: ["openid", "email"],
      tokenUrl: "https://idp.example.org/override/token",
    });
    expect(auth.sessionTtlMs).toBe(12 * 3_600_000);
    expect(auth.requireLoginForUpload).toBe(true);
  });

  it("refuses incomplete or invalid providers", () => {
    const bad: Record<string, string | undefined>[] = [
      { ...KEYCLOAK, AUTH_KEYCLOAK_CLIENT_SECRET: undefined },
      { ...KEYCLOAK, AUTH_KEYCLOAK_CLIENT_ID: "" },
      { ...KEYCLOAK, AUTH_KEYCLOAK_ISSUER: undefined },
      { ...KEYCLOAK, AUTH_KEYCLOAK_ISSUER: "not a url" },
      { ...KEYCLOAK, AUTH_KEYCLOAK_ISSUER: "ftp://sso.example.org" },
      { ...KEYCLOAK, AUTH_KEYCLOAK_TYPE: "saml" },
      { ...KEYCLOAK, AUTH_KEYCLOAK_TRUST_EMAIL: "maybe" },
      { ...KEYCLOAK, AUTH_PROVIDERS: "Keycloak" },
      { ...KEYCLOAK, AUTH_PROVIDERS: "keycloak,keycloak" },
      { ...KEYCLOAK, AUTH_SESSION_TTL: "forever" },
      { ...KEYCLOAK, AUTH_REQUIRE_LOGIN_FOR_UPLOAD: "sometimes" },
      { ...FORGE, AUTH_FORGE_USERINFO_URL: undefined },
      { ...FORGE, AUTH_FORGE_SCOPES: undefined },
    ];
    for (const env of bad) expect(() => loadConfig(env), JSON.stringify(env)).toThrow(ConfigError);
    expect(() => loadConfig({ ...FORGE, AUTH_FORGE_TOKEN_URL: undefined })).toThrow(/AUTH_FORGE_TOKEN_URL/);
  });

  it("parses durations", () => {
    expect(parseDuration("30d")).toBe(30 * 86_400_000);
    expect(parseDuration("2w")).toBe(14 * 86_400_000);
    expect(parseDuration("90s")).toBe(90_000);
    expect(parseDuration("0d")).toBeNull();
    expect(parseDuration("1y")).toBeNull();
  });
});

describe("login security details", () => {
  it("names the provider authority after the issuer or the userinfo origin", () => {
    const kc = (authConfig(KEYCLOAK, "https://docs.example.org")?.providers ?? [])[0]!;
    expect(providerAuthority(kc)).toBe("https://sso.example.org/realms/main");
    expect(providerAuthority({ ...kc, issuer: "https://sso.example.org/realms/main/" })).toBe(
      "https://sso.example.org/realms/main",
    );
    const forge = (authConfig(FORGE, "https://docs.example.org")?.providers ?? [])[0]!;
    expect(providerAuthority(forge)).toBe("https://forge.example.org");
    expect(mapClaims(kc, { sub: "s" }).authority).toBe("https://sso.example.org/realms/main");
  });

  it("takes an email and its verification flag from the same claims", () => {
    const kc = (authConfig(KEYCLOAK, "https://docs.example.org")?.providers ?? [])[0]!;
    const c = kc.claims;
    const id = { sub: "s", email: "victim@example.org" };
    const other = { sub: "s", email: "mallory@example.org", email_verified: true, name: "M" };
    // Different addresses: the ID token's address, unverified.
    expect(emailSource(c, id, other)).toBe(id);
    const merged = mapClaims(kc, { ...other, ...id }, emailSource(c, id, other));
    expect(merged).toMatchObject({ email: "victim@example.org", emailVerified: false, name: "M" });
    // Same address (case aside): userinfo's flag counts.
    const same = { sub: "s", email: "Victim@Example.org", email_verified: true };
    expect(mapClaims(kc, { ...same, ...id }, emailSource(c, id, same)).emailVerified).toBe(true);
    // The ID token's own flag wins; without an email in the ID token, userinfo provides both.
    const idFlag = { ...id, email_verified: false };
    expect(emailSource(c, idFlag, same)).toBe(idFlag);
    expect(emailSource(c, { sub: "s" }, other)).toBe(other);
  });

  it("uses __Host- cookies on https only", () => {
    expect(sessionCookie("sds_x", 60_000, true)).toBe(
      `${SECURE_SESSION_COOKIE}=sds_x; Path=/; HttpOnly; SameSite=Lax; Max-Age=60; Secure`,
    );
    expect(sessionCookie("sds_x", 60_000, false)).toBe(
      `${SESSION_COOKIE}=sds_x; Path=/; HttpOnly; SameSite=Lax; Max-Age=60`,
    );
    expect(loginCookie("v", true)).toBe(
      "__Host-sd_login=v; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=600",
    );
    expect(clearLoginCookie(true)).toBe(
      "__Host-sd_login=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0",
    );
    expect(loginCookie("v", false)).toBe(
      "sd_login=v; Path=/api/auth/callback; HttpOnly; SameSite=Lax; Max-Age=600",
    );
  });
});

describe("deployment of the auth settings", () => {
  it("has its own switch for private avatar addresses", () => {
    expect(loadConfig({}).allowPrivateAvatars).toBe(false);
    expect(loadConfig({ ALLOW_PRIVATE_WEBHOOKS: "true" }).allowPrivateAvatars).toBe(false);
    expect(loadConfig({ ALLOW_PRIVATE_AVATARS: "true" }).allowPrivateAvatars).toBe(true);
    expect(loadConfig({ ALLOW_PRIVATE_AVATARS: "true" }).allowPrivateWebhooks).toBe(false);
  });

  it("does not hand the whole .env to the container", () => {
    const compose = readFileSync(resolve(SERVER_ROOT, "../../docker-compose.yaml"), "utf8");
    const envFiles = [...compose.matchAll(/^\s*-\s*path:\s*(\S+)\s*$/gm)].map((m) => m[1]);
    expect(envFiles).toEqual(["auth.env"]);
    expect(compose).not.toMatch(/env_file:\s*\.env\b/);
    expect(compose).not.toMatch(/env_file:\s*\n\s*-\s*\.env\b/);
  });

  describe("avatar fetch", () => {
    let server: Server;
    let url = "";
    beforeAll(async () => {
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      );
      server = createServer((_req, res) => {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(png);
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/a.png`;
    });
    afterAll(async () => {
      await new Promise<void>((r) => server.close(() => r()));
    });

    const user: UserRow = {
      id: "u1",
      email: null,
      emailVerified: false,
      name: "U",
      avatarKey: null,
      createdAt: new Date(),
      lastLoginAt: null,
    };
    function deps(flags: { allowPrivateWebhooks: boolean; allowPrivateAvatars: boolean }) {
      const stored: string[] = [];
      const sql = (async () => []) as unknown as Sql;
      const services = {
        sql,
        storage: {
          putBytes: async (key: string) => {
            stored.push(key);
          },
          deletePrefix: async () => {},
        },
        config: { ...loadConfig({}), ...flags },
      } as unknown as Pick<Services, "sql" | "storage" | "config">;
      return { services, stored };
    }

    it("blocks private addresses unless ALLOW_PRIVATE_AVATARS, whatever ALLOW_PRIVATE_WEBHOOKS says", async () => {
      const blocked = deps({ allowPrivateWebhooks: true, allowPrivateAvatars: false });
      expect((await refreshAvatar(blocked.services, user, url)).avatarKey).toBeNull();
      expect(blocked.stored).toEqual([]);
      const allowed = deps({ allowPrivateWebhooks: false, allowPrivateAvatars: true });
      expect((await refreshAvatar(allowed.services, user, url)).avatarKey).toMatch(/^avatars\/u1\//);
      expect(allowed.stored).toHaveLength(1);
    });
  });
});
