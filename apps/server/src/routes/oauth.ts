/**
 * The OAuth endpoints of the MCP login (oauth.ts has the rules): protected resource metadata (RFC 9728)
 * for both MCP endpoints, authorization server metadata (RFC 8414), dynamic client registration
 * (RFC 7591), the authorization endpoint (which hands the decision to the consent page of the web app,
 * `/authorize`), the consent page's API (web session only) and the token endpoint.
 *
 * They exist only while login is on and the MCP endpoints are enabled; otherwise they answer 404.
 */
import { Hono } from "hono";
import {
  LIMITS,
  MCP_OAUTH_LIMITS,
  MCP_PATHS,
  type OAuthDecisionResponse,
  type OAuthPageError,
} from "@sharedoc/shared";
import { RateLimiter, parseCookies } from "../access.ts";
import { secureCookies, type Principal } from "../accounts.ts";
import { HttpError, loginRequired } from "../errors.ts";
import { clientIp, requirePrincipal, type AppContext, type AppEnv } from "../http.ts";
import {
  ClientMetadataError,
  CODE_CHALLENGE_RE,
  consentInfo,
  countBearerTokens,
  createCode,
  createPendingRequest,
  findClient,
  getPendingRequest,
  isBrowserBinding,
  matchResource,
  mcpResources,
  newBrowserBinding,
  redeemCode,
  redirectUriAllowed,
  registerClient,
  takePendingRequest,
  withQuery,
} from "../oauth.ts";

/** The browser binding of pending requests (see oauth.ts); `__Host-` on https. */
export const OAUTH_BROWSER_COOKIE = "sd_oauth";
export const SECURE_OAUTH_BROWSER_COOKIE = "__Host-sd_oauth";

function browserCookieName(secure: boolean): string {
  return secure ? SECURE_OAUTH_BROWSER_COOKIE : OAUTH_BROWSER_COOKIE;
}

/** The well-known paths, derived from PUBLIC_URL (RFC 8414 §3.1 and RFC 9728 §3.1 path insertion). */
export function oauthPaths(publicUrl: string): {
  issuer: string;
  authorizationServerMetadata: string;
  protectedResource: { open: string; account: string };
} {
  const path = new URL(publicUrl).pathname.replace(/\/+$/, "");
  return {
    issuer: publicUrl,
    authorizationServerMetadata: `/.well-known/oauth-authorization-server${path}`,
    protectedResource: {
      open: `/.well-known/oauth-protected-resource${path}${MCP_PATHS.open}`,
      account: `/.well-known/oauth-protected-resource${path}${MCP_PATHS.account}`,
    },
  };
}

/** The MCP login exists: login on and the MCP endpoints enabled. */
export function mcpLoginEnabled(c: AppContext): boolean {
  const { auth, mcp } = c.get("services").config;
  return !!auth && mcp.enabled;
}

function requireMcpLogin(c: AppContext): void {
  if (!mcpLoginEnabled(c)) throw new HttpError(404, "not-found", `No route ${c.req.method} ${c.req.path}`);
}

/** The consent page acts only for a browser session: an explicit click by a logged-in person. */
async function requireSession(c: AppContext): Promise<Principal> {
  const principal = await requirePrincipal(c);
  if (principal.tokenKind !== "session") throw loginRequired("Approve MCP logins in the browser");
  return principal;
}

const requestInvalid = () =>
  new HttpError(
    404,
    "oauth-request-invalid",
    "Unknown or expired login request, or it was started in another browser; start the login from your MCP client again",
  );

const rateLimited = () => new HttpError(429, "rate-limited", "Too many requests; try again in a minute");

/** An OAuth error response (RFC 6749 §5.2, RFC 7591 §3.2.2). */
function oauthError(c: AppContext, status: number, error: string, description: string) {
  c.header("Cache-Control", "no-store");
  c.header("Pragma", "no-cache");
  return c.json({ error, error_description: description }, status as 400);
}

/** Parameters of a request that may each appear once (RFC 6749 §3.1); null when one repeats. */
function singleParams(entries: Iterable<[string, string]>): Map<string, string> | null {
  const out = new Map<string, string>();
  for (const [k, v] of entries) {
    if (out.has(k)) return null;
    out.set(k, v);
  }
  return out;
}

export function oauthRoutes(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const registrationLimiter = new RateLimiter(MCP_OAUTH_LIMITS.registrationsPerWindow, 10 * 60_000);
  const authorizeLimiter = new RateLimiter(60, 60_000);
  const tokenLimiter = new RateLimiter(60, 60_000);
  // consent lookups and decisions; request ids are 256-bit secrets, this only bounds the work
  const consentLimiter = new RateLimiter(60, 60_000);

  const metadataHeaders = (c: AppContext) => {
    // Metadata is public; browser-based MCP clients read it cross-origin.
    c.header("Access-Control-Allow-Origin", "*");
    c.header("Cache-Control", "public, max-age=300");
  };

  // ── Discovery ──

  app.get("/.well-known/*", async (c, next) => {
    const { publicUrl } = c.get("services").config;
    const paths = oauthPaths(publicUrl);
    const resources = mcpResources(publicUrl);
    const path = c.req.path.replace(/\/+$/, "");
    const resource =
      path === paths.protectedResource.open
        ? resources.open
        : path === paths.protectedResource.account
          ? resources.account
          : null;
    if (resource !== null) {
      requireMcpLogin(c);
      metadataHeaders(c);
      return c.json({
        resource,
        authorization_servers: [paths.issuer],
        bearer_methods_supported: ["header"],
        resource_name: "sharedoc",
        resource_documentation: `${publicUrl}/llms.txt`,
      });
    }
    if (path === paths.authorizationServerMetadata) {
      requireMcpLogin(c);
      metadataHeaders(c);
      return c.json({
        issuer: paths.issuer,
        authorization_endpoint: `${publicUrl}/api/oauth/authorize`,
        token_endpoint: `${publicUrl}/api/oauth/token`,
        registration_endpoint: `${publicUrl}/api/oauth/register`,
        response_types_supported: ["code"],
        response_modes_supported: ["query"],
        grant_types_supported: ["authorization_code"],
        token_endpoint_auth_methods_supported: ["none"],
        code_challenge_methods_supported: ["S256"],
        client_id_metadata_document_supported: true,
        authorization_response_iss_parameter_supported: true,
        service_documentation: `${publicUrl}/llms.txt`,
      });
    }
    return next();
  });

  app.use("/api/oauth/*", async (c, next) => {
    requireMcpLogin(c);
    await next();
  });

  // ── Dynamic client registration (RFC 7591): open, public clients only ──

  app.post("/api/oauth/register", async (c) => {
    if (!registrationLimiter.hit(clientIp(c)))
      return oauthError(
        c,
        429,
        "invalid_request",
        "Too many registrations from this address; try again later",
      );
    let body: unknown;
    try {
      body = JSON.parse(await c.req.text());
    } catch {
      return oauthError(c, 400, "invalid_client_metadata", "The request body must be a JSON object");
    }
    let client;
    try {
      client = await registerClient(c.get("services").sql, body, clientIp(c));
    } catch (err) {
      if (err instanceof ClientMetadataError) return oauthError(c, 400, err.code, err.message);
      throw err;
    }
    if (client === "full")
      return oauthError(c, 503, "temporarily_unavailable", "No more clients can register right now");
    c.header("Cache-Control", "no-store");
    return c.json(
      {
        client_id: client.id,
        client_id_issued_at: Math.floor(client.createdAt.getTime() / 1000),
        client_name: client.name,
        redirect_uris: client.redirectUris,
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      201,
    );
  });

  // ── Authorization endpoint ──

  app.get("/api/oauth/authorize", async (c) => {
    const services = c.get("services");
    const { config, sql } = services;
    // Errors that cannot go back to the client: the consent page shows a fixed text for the code.
    const page = (error: OAuthPageError) => c.redirect(`/authorize?error=${error}`, 302);
    if (!authorizeLimiter.hit(clientIp(c))) throw rateLimited();
    const params = singleParams(new URL(c.req.url).searchParams.entries());
    const clientId = params?.get("client_id");
    if (!params || !clientId) return page("invalid-request");
    let client;
    try {
      client = await findClient(sql, clientId, {
        allowPrivate: config.allowPrivateWebhooks,
        ...(services.oauthFetchCa !== undefined ? { ca: services.oauthFetchCa } : {}),
      });
    } catch (err) {
      if (!(err instanceof ClientMetadataError)) throw err;
      console.warn(`[sharedoc] MCP login refused for client ${clientId}: ${err.message}`);
      return page("invalid-client");
    }
    if (!client) return page("invalid-client");
    const redirectUri = params.get("redirect_uri");
    if (!redirectUri || !redirectUriAllowed(client.redirectUris, redirectUri))
      return page("invalid-redirect-uri");

    // From here on, errors go back to the client's redirect URI (RFC 6749 §4.1.2.1), with `iss` (RFC 9207).
    const rawState = params.get("state") ?? null;
    const stateOk =
      rawState === null || (rawState.length > 0 && rawState.length <= MCP_OAUTH_LIMITS.maxStateLength);
    const state = stateOk ? rawState : null;
    const back = (error: string, description: string) =>
      c.redirect(
        withQuery(redirectUri, { error, error_description: description, state, iss: config.publicUrl }),
        302,
      );
    if (!stateOk)
      return back("invalid_request", `state must be 1-${MCP_OAUTH_LIMITS.maxStateLength} characters`);
    if (params.get("response_type") !== "code")
      return back("unsupported_response_type", "Only response_type=code is supported");
    if (params.get("code_challenge_method") !== "S256")
      return back("invalid_request", "PKCE is required: code_challenge with code_challenge_method=S256");
    const challenge = params.get("code_challenge") ?? "";
    if (!CODE_CHALLENGE_RE.test(challenge))
      return back("invalid_request", "code_challenge must be the base64url SHA-256 of the code verifier");
    const rawResource = params.get("resource");
    if (!rawResource)
      return back("invalid_target", `resource is required: ${mcpResources(config.publicUrl).account}`);
    const resource = matchResource(config.publicUrl, rawResource);
    if (!resource) return back("invalid_target", "resource must name an MCP endpoint of this server");

    const secure = secureCookies(config.publicUrl);
    const cookieName = browserCookieName(secure);
    const existing = parseCookies(c.req.header("cookie")).get(cookieName);
    const browser = isBrowserBinding(existing) ? existing : newBrowserBinding();
    const id = await createPendingRequest(sql, {
      client,
      redirectUri,
      codeChallenge: challenge,
      state,
      resource,
      browser,
    });
    c.header(
      "Set-Cookie",
      [
        `${cookieName}=${browser}`,
        "Path=/",
        "HttpOnly",
        "SameSite=Lax",
        `Max-Age=${MCP_OAUTH_LIMITS.requestTtlSeconds}`,
        ...(secure ? ["Secure"] : []),
      ].join("; "),
    );
    return c.redirect(`/authorize?request=${id}`, 302);
  });

  // ── Consent page API (web session only; state-changing requests under the Origin rule) ──

  const browserOf = (c: AppContext): string => {
    const v = parseCookies(c.req.header("cookie")).get(
      browserCookieName(secureCookies(c.get("services").config.publicUrl)),
    );
    if (!isBrowserBinding(v)) throw requestInvalid();
    return v;
  };

  app.get("/api/oauth/requests/:id", async (c) => {
    await requireSession(c);
    if (!consentLimiter.hit(clientIp(c))) throw rateLimited();
    const id = c.req.param("id");
    const r = await getPendingRequest(c.get("services").sql, id, browserOf(c));
    if (!r) throw requestInvalid();
    return c.json(consentInfo(id, r));
  });

  app.post("/api/oauth/requests/:id/approve", async (c) => {
    // Session cookie under the Origin rule (principalFor): a cross-site form cannot approve.
    const principal = await requireSession(c);
    if (!consentLimiter.hit(clientIp(c))) throw rateLimited();
    const { sql, config } = c.get("services");
    const id = c.req.param("id");
    const browser = browserOf(c);
    if (!(await getPendingRequest(sql, id, browser))) throw requestInvalid();
    if ((await countBearerTokens(sql, principal.user.id)) >= LIMITS.maxTokensPerUser)
      throw new HttpError(
        409,
        "too-many-tokens",
        `At most ${LIMITS.maxTokensPerUser} API tokens, CLI logins and MCP logins; revoke some on your account page first`,
      );
    const r = await takePendingRequest(sql, id, browser);
    if (!r) throw requestInvalid();
    const code = await createCode(sql, r, principal.user.id);
    return c.json({
      ok: true,
      status: "approved",
      redirectTo: withQuery(r.redirectUri, { code, state: r.state, iss: config.publicUrl }),
    } satisfies OAuthDecisionResponse);
  });

  app.post("/api/oauth/requests/:id/deny", async (c) => {
    await requireSession(c);
    if (!consentLimiter.hit(clientIp(c))) throw rateLimited();
    const { sql, config } = c.get("services");
    const r = await takePendingRequest(sql, c.req.param("id"), browserOf(c));
    if (!r) throw requestInvalid();
    return c.json({
      ok: true,
      status: "denied",
      redirectTo: withQuery(r.redirectUri, {
        error: "access_denied",
        error_description: "The user denied the login",
        state: r.state,
        iss: config.publicUrl,
      }),
    } satisfies OAuthDecisionResponse);
  });

  // ── Token endpoint: authorization code grant only, public clients ──

  app.post("/api/oauth/token", async (c) => {
    if (!tokenLimiter.hit(clientIp(c)))
      return oauthError(c, 429, "invalid_request", "Too many token requests; try again in a minute");
    const type = (c.req.header("content-type") ?? "").toLowerCase();
    if (!type.startsWith("application/x-www-form-urlencoded"))
      return oauthError(c, 400, "invalid_request", "The body must be application/x-www-form-urlencoded");
    const params = singleParams(new URLSearchParams(await c.req.text()).entries());
    if (!params) return oauthError(c, 400, "invalid_request", "A parameter was sent more than once");
    if (c.req.header("authorization") !== undefined || params.has("client_secret"))
      return oauthError(
        c,
        401,
        "invalid_client",
        "Only public clients are supported (no client authentication)",
      );
    if (params.get("grant_type") !== "authorization_code")
      return oauthError(c, 400, "unsupported_grant_type", "Only the authorization_code grant is supported");
    const code = params.get("code");
    const clientId = params.get("client_id");
    const redirectUri = params.get("redirect_uri");
    const codeVerifier = params.get("code_verifier");
    const resource = params.get("resource");
    if (!code || !clientId || !redirectUri || !codeVerifier || !resource)
      return oauthError(
        c,
        400,
        "invalid_request",
        "code, client_id, redirect_uri, code_verifier and resource are required",
      );
    const { sql, config } = c.get("services");
    const result = await redeemCode(sql, config, { code, clientId, redirectUri, codeVerifier, resource });
    if (!result.ok) return oauthError(c, 400, result.error, result.description);
    c.header("Cache-Control", "no-store");
    c.header("Pragma", "no-cache");
    // No expires_in: the login slides (AUTH_SESSION_TTL from its last use) and there is no refresh token.
    return c.json({ access_token: result.token, token_type: "Bearer" });
  });

  return app;
}
