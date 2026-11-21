/**
 * Web login against the configured providers (docs/concept-accounts.md, "Login > Web"): authorization
 * code flow with `state`, PKCE (S256) and, for OIDC, a `nonce`. Protocol work (discovery, token
 * exchange, ID token validation incl. the JWKS signature check) is done by `oauth4webapi`; this module
 * only wires it to `AuthProviderConfig` and maps the claims.
 *
 * Provider tokens are used once to read the identity and then dropped: nothing here is stored.
 */
import { createHmac } from "node:crypto";
import * as oauth from "oauth4webapi";
import { type LoginError } from "@sharedoc/shared";
import type { IdentityProfile } from "./accounts.ts";
import type { AuthConfig, AuthProviderConfig } from "./config.ts";
import { safeEqual } from "./ids.ts";

/** A login that cannot complete; `code` ends up as `?loginError=<code>` on the return path. */
export class LoginFailure extends Error {
  readonly code: LoginError;
  constructor(code: LoginError, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "LoginFailure";
    this.code = code;
  }
}

/** Claims mapped to an identity, plus the picture URL (fetched separately, see avatar.ts). */
export interface ProviderProfile extends IdentityProfile {
  picture: string | null;
}

/** What the login start hands to the callback (kept in the signed `sd_login` cookie). */
export interface LoginState {
  provider: string;
  state: string;
  codeVerifier: string;
  /** OIDC only. */
  nonce: string | null;
  returnTo: string;
}

/** Provider requests give up after this long (discovery, token exchange, JWKS, userinfo). */
const PROVIDER_TIMEOUT_MS = 10_000;
/** Discovery documents are re-fetched after this long, so endpoint changes at the provider are picked up. */
const DISCOVERY_TTL_MS = 60 * 60_000;

interface ResolvedProvider {
  config: AuthProviderConfig;
  as: oauth.AuthorizationServer;
  client: oauth.Client;
  clientAuth: oauth.ClientAuth;
  /** Some endpoint is plain http (local Keycloak in docker-compose, the fake IdP in tests). */
  insecure: boolean;
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

function isHttp(url: string | undefined | null): boolean {
  return !!url && url.startsWith("http:");
}

/** `a.b.c` looks up nested claims when no claim has that literal name. */
export function readClaim(claims: Record<string, unknown>, name: string): unknown {
  if (name in claims) return claims[name];
  let cur: unknown = claims;
  for (const part of name.split(".")) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function claimString(claims: Record<string, unknown>, name: string): string | null {
  const v = readClaim(claims, name);
  if (typeof v === "string") return v.trim() || null;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return null;
}

/**
 * The provider instance behind a provider name, stored with every identity (`IdentityProfile.authority`):
 * the OIDC issuer (without trailing slash), or for plain OAuth2 the origin of the userinfo endpoint (the
 * service that names the subject).
 */
export function providerAuthority(config: AuthProviderConfig): string {
  if (config.type === "oidc") return stripTrailingSlash(config.issuer as string);
  return new URL(config.userinfoUrl as string).origin;
}

/**
 * Maps provider claims with the configured claim names. Throws `invalid-response` without a subject.
 * The email and its verification flag are both read from `emailClaims` (default: `claims`), so an
 * address is never paired with a flag that was issued for another address.
 */
export function mapClaims(
  config: AuthProviderConfig,
  claims: Record<string, unknown>,
  emailClaims: Record<string, unknown> = claims,
): ProviderProfile {
  const subject = claimString(claims, config.claims.sub);
  if (!subject) throw new LoginFailure("invalid-response", `claim "${config.claims.sub}" is missing`);
  const email = claimString(emailClaims, config.claims.email);
  const verifiedClaim = readClaim(emailClaims, config.claims.emailVerified);
  // Some providers send the flag as a string.
  const verified = verifiedClaim === true || verifiedClaim === "true";
  const picture = claimString(claims, config.claims.picture);
  return {
    provider: config.name,
    authority: providerAuthority(config),
    subject,
    email: email && email.includes("@") ? email : null,
    emailVerified: !!email && (config.trustEmail || verified),
    name: claimString(claims, config.claims.name),
    picture: picture && /^https?:\/\//i.test(picture) ? picture : null,
  };
}

/** The configured providers with lazily discovered, cached OIDC metadata. One instance per app. */
export class LoginProviders {
  private readonly byName: Map<string, AuthProviderConfig>;
  private readonly cache = new Map<string, { at: number; value: Promise<ResolvedProvider> }>();
  /** JWKS per provider; oauth4webapi refreshes it on unknown key ids. */
  private readonly jwks = new Map<string, oauth.ExportedJWKSCache>();
  private readonly production: boolean;
  private warnedInsecure = new Set<string>();

  constructor(auth: AuthConfig, opts: { production: boolean }) {
    this.byName = new Map(auth.providers.map((p) => [p.name, p]));
    this.production = opts.production;
  }

  has(name: string): boolean {
    return this.byName.has(name);
  }

  /**
   * Metadata of a provider: OIDC discovery (cached for an hour, a failure is not cached, so a provider
   * that was down at boot or at the last attempt is retried) with the explicit endpoint overrides on
   * top, or the explicit endpoints of an `oauth2` provider.
   */
  private resolve(name: string): Promise<ResolvedProvider> {
    const config = this.byName.get(name);
    if (!config) return Promise.reject(new LoginFailure("unknown-provider", `unknown provider ${name}`));
    const hit = this.cache.get(name);
    if (hit && Date.now() - hit.at < DISCOVERY_TTL_MS) return hit.value;
    const value = this.load(config);
    this.cache.set(name, { at: Date.now(), value });
    value.catch(() => {
      if (this.cache.get(name)?.value === value) this.cache.delete(name);
    });
    return value;
  }

  private async load(config: AuthProviderConfig): Promise<ResolvedProvider> {
    let as: oauth.AuthorizationServer;
    let clientAuth: oauth.ClientAuth;
    if (config.type === "oidc") {
      const issuer = new URL(config.issuer as string);
      let res: Response;
      try {
        res = await oauth.discoveryRequest(issuer, {
          [oauth.allowInsecureRequests]: issuer.protocol === "http:",
          signal: () => AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
        });
      } catch (err) {
        throw new LoginFailure("provider-error", `discovery of ${config.name} failed`, { cause: err });
      }
      // The issuer in the document must match the configured one; a missing or extra trailing slash
      // in AUTH_<NAME>_ISSUER (authentik's issuer ends with `/`, Keycloak's does not) is tolerated, and
      // the document's exact value is what ID tokens are checked against.
      let expected = issuer;
      const peek = (await res
        .clone()
        .json()
        .catch(() => null)) as { issuer?: unknown } | null;
      if (
        typeof peek?.issuer === "string" &&
        stripTrailingSlash(peek.issuer) === stripTrailingSlash(issuer.href)
      ) {
        expected = new URL(peek.issuer);
      }
      try {
        as = await oauth.processDiscoveryResponse(expected, res);
      } catch (err) {
        throw new LoginFailure("provider-error", `discovery document of ${config.name} is invalid`, {
          cause: err,
        });
      }
      as = {
        ...as,
        authorization_endpoint: config.authorizationUrl ?? as.authorization_endpoint,
        token_endpoint: config.tokenUrl ?? as.token_endpoint,
        userinfo_endpoint: config.userinfoUrl ?? as.userinfo_endpoint,
      };
      // client_secret_basic is the OAuth default (and what Keycloak and authentik accept by default);
      // client_secret_post only when the provider says it is the one it supports.
      const methods = as.token_endpoint_auth_methods_supported;
      clientAuth =
        !methods || methods.includes("client_secret_basic") || !methods.includes("client_secret_post")
          ? oauth.ClientSecretBasic(config.clientSecret)
          : oauth.ClientSecretPost(config.clientSecret);
    } else {
      // Plain OAuth2 has no issuer; the authorization endpoint's origin stands in (oauth4webapi needs one).
      as = {
        issuer: new URL(config.authorizationUrl as string).origin,
        authorization_endpoint: config.authorizationUrl as string,
        token_endpoint: config.tokenUrl as string,
        userinfo_endpoint: config.userinfoUrl as string,
      };
      // Most plain OAuth2 providers (GitHub, Gitea/Forgejo, GitLab) accept credentials in the body.
      clientAuth = oauth.ClientSecretPost(config.clientSecret);
    }
    if (!as.authorization_endpoint || !as.token_endpoint)
      throw new LoginFailure("provider-error", `provider ${config.name} has no authorization/token endpoint`);
    const insecure = [
      as.issuer,
      as.authorization_endpoint,
      as.token_endpoint,
      as.userinfo_endpoint,
      as.jwks_uri,
    ].some(isHttp);
    if (insecure && this.production && !this.warnedInsecure.has(config.name)) {
      this.warnedInsecure.add(config.name);
      console.warn(`[sharedoc] WARNING: login provider "${config.name}" uses plain http endpoints.`);
    }
    return {
      config,
      as,
      client: { client_id: config.clientId },
      clientAuth,
      insecure,
    };
  }

  /** Fresh `state`, PKCE verifier and (OIDC) nonce for a login start. */
  static newState(provider: AuthProviderConfig, returnTo: string): LoginState {
    return {
      provider: provider.name,
      state: oauth.generateRandomState(),
      codeVerifier: oauth.generateRandomCodeVerifier(),
      nonce: provider.type === "oidc" ? oauth.generateRandomNonce() : null,
      returnTo,
    };
  }

  /** The provider's authorization URL for this login. */
  async authorizationUrl(login: LoginState): Promise<URL> {
    const p = await this.resolve(login.provider);
    const url = new URL(p.as.authorization_endpoint as string);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", p.config.clientId);
    url.searchParams.set("redirect_uri", p.config.redirectUri);
    url.searchParams.set("scope", p.config.scopes.join(" "));
    url.searchParams.set("state", login.state);
    url.searchParams.set("code_challenge", await oauth.calculatePKCECodeChallenge(login.codeVerifier));
    url.searchParams.set("code_challenge_method", "S256");
    if (login.nonce) url.searchParams.set("nonce", login.nonce);
    return url;
  }

  /**
   * Finishes a login from the callback's query parameters: checks `state`, exchanges the code (with the
   * PKCE verifier), validates the ID token (signature via JWKS, issuer, audience, nonce, expiry) or reads
   * the userinfo endpoint (`oauth2`), and maps the claims.
   */
  async complete(login: LoginState, params: URLSearchParams): Promise<ProviderProfile> {
    const p = await this.resolve(login.provider);
    const http = {
      [oauth.allowInsecureRequests]: p.insecure,
      signal: () => AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    };

    if (params.get("error")) {
      throw new LoginFailure("provider-error", `provider answered ${params.get("error")}`);
    }
    if (!safeEqual(params.get("state") ?? "", login.state)) {
      throw new LoginFailure("state-mismatch", "state does not match the login start");
    }
    const callbackParams = new URLSearchParams(params);
    // One callback URL per provider rules out mix-up; a plain OAuth2 provider's `iss` (if any) cannot be
    // compared with the synthetic issuer above.
    if (p.config.type === "oauth2") callbackParams.delete("iss");
    let validated: URLSearchParams;
    try {
      validated = oauth.validateAuthResponse(p.as, p.client, callbackParams, login.state);
    } catch (err) {
      throw new LoginFailure("invalid-response", "authorization response is invalid", { cause: err });
    }

    let tokenResponse: Response;
    try {
      tokenResponse = await oauth.authorizationCodeGrantRequest(
        p.as,
        p.client,
        p.clientAuth,
        validated,
        p.config.redirectUri,
        login.codeVerifier,
        http,
      );
    } catch (err) {
      throw new LoginFailure("provider-error", "token endpoint unreachable", { cause: err });
    }

    if (p.config.type === "oidc") {
      let result: oauth.TokenEndpointResponse;
      try {
        result = await oauth.processAuthorizationCodeResponse(p.as, p.client, tokenResponse, {
          expectedNonce: login.nonce as string,
          requireIdToken: true,
        });
      } catch (err) {
        throw tokenFailure(err);
      }
      // oauth4webapi checks iss, aud, azp, exp, iat and nonce above; the signature check against the
      // provider's JWKS is a separate, explicit step.
      try {
        let cache = this.jwks.get(p.config.name);
        if (!cache) {
          cache = {} as oauth.ExportedJWKSCache;
          this.jwks.set(p.config.name, cache);
        }
        await oauth.validateApplicationLevelSignature(p.as, tokenResponse, {
          ...http,
          [oauth.jwksCache]: cache,
        });
      } catch (err) {
        throw new LoginFailure("invalid-response", "ID token signature is invalid", { cause: err });
      }
      const idClaims = oauth.getValidatedIdTokenClaims(result) as Record<string, unknown> | undefined;
      if (!idClaims) throw new LoginFailure("invalid-response", "no ID token");
      let claims: Record<string, unknown> = idClaims;
      let emailClaims: Record<string, unknown> = idClaims;
      // Some providers keep the ID token minimal; fill missing profile claims from userinfo (the
      // subject must match, and ID token claims win).
      const c = p.config.claims;
      const missing = [c.email, c.name, c.picture].some((n) => readClaim(idClaims, n) === undefined);
      if (missing && p.as.userinfo_endpoint && typeof idClaims.sub === "string") {
        try {
          const res = await oauth.userInfoRequest(p.as, p.client, result.access_token, http);
          const info = (await oauth.processUserInfoResponse(p.as, p.client, idClaims.sub, res)) as Record<
            string,
            unknown
          >;
          claims = { ...info, ...idClaims };
          emailClaims = emailSource(c, idClaims, info);
        } catch (err) {
          // The ID token alone is a valid identity; a broken userinfo endpoint only costs profile data.
          console.warn(`[sharedoc] userinfo of ${p.config.name} failed:`, (err as Error).message);
        }
      }
      return mapClaims(p.config, claims, emailClaims);
    }

    let result: oauth.TokenEndpointResponse;
    try {
      result = await oauth.processAuthorizationCodeResponse(p.as, p.client, tokenResponse);
    } catch (err) {
      throw tokenFailure(err);
    }
    let info: unknown;
    try {
      const res = await oauth.protectedResourceRequest(
        result.access_token,
        "GET",
        new URL(p.as.userinfo_endpoint as string),
        new Headers({ accept: "application/json" }),
        null,
        http,
      );
      if (res.status !== 200) throw new Error(`userinfo answered ${res.status}`);
      info = await res.json();
    } catch (err) {
      throw new LoginFailure("provider-error", "userinfo request failed", { cause: err });
    }
    if (!info || typeof info !== "object" || Array.isArray(info))
      throw new LoginFailure("invalid-response", "userinfo response is not an object");
    return mapClaims(p.config, info as Record<string, unknown>);
  }
}

/**
 * Where the email and its verification flag come from when the ID token and userinfo are combined: the
 * address and the flag always from the same response. The ID token's address wins; userinfo's flag only
 * counts when userinfo names the same address (and the ID token carries no flag of its own).
 */
export function emailSource(
  claims: AuthProviderConfig["claims"],
  idClaims: Record<string, unknown>,
  info: Record<string, unknown>,
): Record<string, unknown> {
  const idEmail = readClaim(idClaims, claims.email);
  if (idEmail === undefined) return info;
  if (readClaim(idClaims, claims.emailVerified) !== undefined) return idClaims;
  const infoEmail = readClaim(info, claims.email);
  const same =
    typeof idEmail === "string" &&
    typeof infoEmail === "string" &&
    idEmail.trim().toLowerCase() === infoEmail.trim().toLowerCase();
  return same ? info : idClaims;
}

/** OAuth error bodies from the token endpoint are the provider's; everything else failed validation. */
function tokenFailure(err: unknown): LoginFailure {
  if (err instanceof oauth.ResponseBodyError || err instanceof oauth.WWWAuthenticateChallengeError)
    return new LoginFailure("provider-error", "token endpoint answered an error", { cause: err });
  return new LoginFailure("invalid-response", "token response is invalid", { cause: err });
}

// ─────────────────────────── Login state cookie ───────────────────────────

/**
 * Short-lived, HMAC-signed cookie carrying `LoginState` from the login start to the callback: `sd_login`
 * (scoped to the callback path) on plain http, `__Host-sd_login` on https (the prefix needs `Path=/`,
 * `Secure` and no `Domain`, so a sibling subdomain cannot plant a login state; see `sessionCookieName`).
 */
export const LOGIN_COOKIE = "sd_login";
export const SECURE_LOGIN_COOKIE = "__Host-sd_login";
export const LOGIN_STATE_TTL_SECONDS = 600;
const LOGIN_COOKIE_PATH = "/api/auth/callback";

export function loginCookieName(secure: boolean): string {
  return secure ? SECURE_LOGIN_COOKIE : LOGIN_COOKIE;
}

function loginCookieAttributes(secure: boolean): string[] {
  return secure
    ? ["Path=/", "HttpOnly", "SameSite=Lax", "Secure"]
    : // Lax: the callback is a top-level GET navigation coming back from the provider.
      [`Path=${LOGIN_COOKIE_PATH}`, "HttpOnly", "SameSite=Lax"];
}

function loginSignature(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(`sharedoc-login|v1|${payload}`).digest("base64url");
}

export function encodeLoginState(secret: string, login: LoginState, now = Date.now()): string {
  const payload = Buffer.from(
    JSON.stringify({
      p: login.provider,
      s: login.state,
      v: login.codeVerifier,
      n: login.nonce,
      r: login.returnTo,
      e: Math.floor(now / 1000) + LOGIN_STATE_TTL_SECONDS,
    }),
  ).toString("base64url");
  return `${payload}.${loginSignature(secret, payload)}`;
}

/** The login state, or null when the cookie is missing, tampered with or expired. */
export function decodeLoginState(
  secret: string,
  value: string | undefined,
  now = Date.now(),
): LoginState | null {
  if (!value) return null;
  const [payload, sig, extra] = value.split(".");
  if (!payload || !sig || extra !== undefined) return null;
  if (!safeEqual(sig, loginSignature(secret, payload))) return null;
  let data: { p?: unknown; s?: unknown; v?: unknown; n?: unknown; r?: unknown; e?: unknown };
  try {
    data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof data.e !== "number" || data.e * 1000 < now) return null;
  if (typeof data.p !== "string" || typeof data.s !== "string" || typeof data.v !== "string") return null;
  if (typeof data.r !== "string" || (data.n !== null && typeof data.n !== "string")) return null;
  return { provider: data.p, state: data.s, codeVerifier: data.v, nonce: data.n, returnTo: data.r };
}

export function loginCookie(value: string, secure: boolean): string {
  return [
    `${loginCookieName(secure)}=${value}`,
    ...loginCookieAttributes(secure),
    `Max-Age=${LOGIN_STATE_TTL_SECONDS}`,
  ].join("; ");
}

export function clearLoginCookie(secure: boolean): string {
  return [`${loginCookieName(secure)}=`, ...loginCookieAttributes(secure), "Max-Age=0"].join("; ");
}
