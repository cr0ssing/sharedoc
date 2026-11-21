import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig, parseDuration } from "../src/config.ts";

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
