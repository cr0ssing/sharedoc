/**
 * Logging in (docs/concept-accounts.md, "Login"): web login against the configured providers, logout,
 * and the CLI device flow. Every route answers 404 while login is off.
 */
import { Hono, type MiddlewareHandler } from "hono";
import {
  ACCOUNT_ERROR_CODES,
  LIMITS,
  LOGIN_ERROR_PARAM,
  deviceStartSchema,
  deviceTokenSchema,
  isSafeReturnTo,
  normalizeUserCode,
  type DeviceApprovalInfo,
  type DeviceDecisionResponse,
  type DeviceStartResponse,
  type DeviceTokenResponse,
  type LoginError,
  type LogoutResponse,
} from "@sharedoc/shared";
import { RateLimiter, parseCookies } from "../access.ts";
import {
  applyPendingInvites,
  bearerToken,
  clearSessionCookie,
  closeTokenConnections,
  createAuthToken,
  findOrCreateUser,
  getUser,
  readSessionCookie,
  revokeAuthToken,
  revokeRawToken,
  secureCookies as secureCookiesFor,
  sessionCookie,
  sessionCookieName,
  toUser,
  type Principal,
} from "../accounts.ts";
import { refreshAvatar } from "../avatar.ts";
import { createDeviceCode, decideDeviceCode, getPendingDeviceCode, pollDeviceCode } from "../device.ts";
import { HttpError, forbidden, loginRequired } from "../errors.ts";
import { applyPendingFolderInvites } from "../folderSharing.ts";
import {
  clientIp,
  cookieAllowed,
  readJson,
  requireAuthEnabled,
  requirePrincipal,
  type AppContext,
  type AppEnv,
} from "../http.ts";
import {
  LoginFailure,
  LoginProviders,
  clearLoginCookie,
  decodeLoginState,
  encodeLoginState,
  loginCookie,
  loginCookieName,
} from "../login.ts";

/**
 * Cookies get `Secure` and `__Host-` names when sharedoc is served over https (same rule as the access
 * cookie's `Secure`); see `sessionCookieName`.
 */
function secureCookies(c: AppContext): boolean {
  return secureCookiesFor(c.get("services").config.publicUrl);
}

/** `returnTo` with `loginError=<code>` added to its query (before any fragment). */
export function withLoginError(returnTo: string, code: LoginError): string {
  const hash = returnTo.indexOf("#");
  const base = hash < 0 ? returnTo : returnTo.slice(0, hash);
  const fragment = hash < 0 ? "" : returnTo.slice(hash);
  return `${base}${base.includes("?") ? "&" : "?"}${LOGIN_ERROR_PARAM}=${code}${fragment}`;
}

/** Short label for a session in the account page ("Firefox on Linux"). */
export function userAgentSummary(ua: string | undefined): string {
  if (!ua) return "Browser";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /OPR\/|Opera/.test(ua)
      ? "Opera"
      : /Firefox\//.test(ua)
        ? "Firefox"
        : /Chrome\/|CriOS\//.test(ua)
          ? "Chrome"
          : /Safari\//.test(ua)
            ? "Safari"
            : "Browser";
  const os = /iPhone|iPad|iPod/.test(ua)
    ? "iOS"
    : /Android/.test(ua)
      ? "Android"
      : /Windows/.test(ua)
        ? "Windows"
        : /Mac OS X|Macintosh/.test(ua)
          ? "macOS"
          : /CrOS/.test(ua)
            ? "ChromeOS"
            : /Linux/.test(ua)
              ? "Linux"
              : null;
  return os ? `${browser} on ${os}` : browser;
}

/** The approval page acts only for a browser session: an explicit click by a logged-in person. */
async function requireSession(c: AppContext): Promise<Principal> {
  const principal = await requirePrincipal(c);
  if (principal.tokenKind !== "session") throw loginRequired("Approve device logins in the browser");
  return principal;
}

const deviceCodeInvalid = () =>
  new HttpError(
    404,
    ACCOUNT_ERROR_CODES.deviceCodeInvalid,
    "Unknown or expired code, or it was already used; start `sharedoc login` again",
  );

const rateLimited = () => new HttpError(429, "rate-limited", "Too many requests; try again in a minute");

/**
 * Re-sets the session cookie when this request moved the session's sliding expiry (see `lookupAuthToken`),
 * so the browser cookie never expires before the server-side session. Responses that already set or
 * clear the cookie (login, logout, revoking the current session) are left alone.
 */
export function renewSessionCookie(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    await next();
    const pending = c.get("principal");
    const auth = c.get("services").config.auth;
    if (!pending || !auth) return;
    const principal = await pending.catch(() => null);
    if (!principal?.renewed || principal.tokenKind !== "session") return;
    const secure = secureCookies(c);
    const name = sessionCookieName(secure);
    if (c.res.headers.getSetCookie().some((v) => v.startsWith(`${name}=`))) return;
    const raw = readSessionCookie(c.req.header("cookie"), secure);
    if (!raw) return;
    c.header("Set-Cookie", sessionCookie(raw, auth.sessionTtlMs, secure), { append: true });
  };
}

export function authRoutes(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  let providers: LoginProviders | null = null;
  const providersFor = (c: AppContext): LoginProviders => {
    const { auth, production } = c.get("services").config;
    providers ??= new LoginProviders(auth as NonNullable<typeof auth>, { production });
    return providers;
  };
  // Per client address. Starts are cheap to abuse for user-code squatting; polls follow the interval
  // (12/min per CLI), with headroom for several CLIs behind one NAT.
  const deviceStartLimiter = new RateLimiter(10, 60_000);
  const devicePollLimiter = new RateLimiter(60, 60_000);
  // Approval page lookups: user codes are short, so guessing them is throttled per address.
  const deviceLookupLimiter = new RateLimiter(30, 60_000);

  app.use("/auth/*", async (c, next) => {
    requireAuthEnabled(c);
    await next();
  });

  // ── Web login ──

  app.get("/auth/login/:provider", async (c) => {
    const rawReturnTo = c.req.query("returnTo");
    const returnTo = isSafeReturnTo(rawReturnTo) ? rawReturnTo : "/";
    const auth = c.get("services").config.auth;
    const provider = auth?.providers.find((p) => p.name === c.req.param("provider"));
    if (!provider) return c.redirect(withLoginError(returnTo, "unknown-provider"), 302);
    const login = LoginProviders.newState(provider, returnTo);
    let url: URL;
    try {
      url = await providersFor(c).authorizationUrl(login);
    } catch (err) {
      const failure = err instanceof LoginFailure ? err : null;
      console.warn(
        `[sharedoc] login with ${provider.name} cannot start:`,
        (err as Error).message,
        (failure?.cause as Error | undefined)?.message ?? "",
      );
      return c.redirect(withLoginError(returnTo, failure?.code ?? "provider-error"), 302);
    }
    const { sessionSecret } = c.get("services").config;
    c.header("Set-Cookie", loginCookie(encodeLoginState(sessionSecret, login), secureCookies(c)));
    return c.redirect(url.href, 302);
  });

  app.get("/auth/callback/:provider", async (c) => {
    const services = c.get("services");
    const { sql, config } = services;
    const auth = config.auth as NonNullable<typeof config.auth>;
    const secure = secureCookies(c);
    // The login state is single use, whatever happens next.
    c.header("Set-Cookie", clearLoginCookie(secure), { append: true });
    const cookies = parseCookies(c.req.header("cookie"));
    const login = decodeLoginState(config.sessionSecret, cookies.get(loginCookieName(secure)));
    const name = c.req.param("provider");
    if (!login) return c.redirect(withLoginError("/", "state-mismatch"), 302);
    if (login.provider !== name) return c.redirect(withLoginError(login.returnTo, "state-mismatch"), 302);
    const returnTo = isSafeReturnTo(login.returnTo) ? login.returnTo : "/";

    let profile;
    try {
      profile = await providersFor(c).complete(login, new URL(c.req.url).searchParams);
    } catch (err) {
      const failure = err instanceof LoginFailure ? err : null;
      console.warn(
        `[sharedoc] login with ${name} failed:`,
        (err as Error).message,
        (failure?.cause as Error | undefined)?.message ?? "",
      );
      return c.redirect(withLoginError(returnTo, failure?.code ?? "provider-error"), 302);
    }

    const { user } = await findOrCreateUser(sql, profile);
    await applyPendingInvites(sql, user);
    await applyPendingFolderInvites(sql, user);
    await refreshAvatar(services, user, profile.picture);
    // A session this browser still had is replaced, not left behind (nor its live connections).
    const previous = readSessionCookie(c.req.header("cookie"), secure);
    const previousId = previous ? await revokeRawToken(sql, previous) : null;
    if (previousId) closeTokenConnections(services.hub, [previousId], "logged out");
    const { token } = await createAuthToken(sql, {
      userId: user.id,
      kind: "session",
      name: userAgentSummary(c.req.header("user-agent")),
      ttlMs: auth.sessionTtlMs,
    });
    c.header("Set-Cookie", sessionCookie(token, auth.sessionTtlMs, secure), { append: true });
    return c.redirect(returnTo, 302);
  });

  /**
   * Ends the token of this request: the browser session (cookie, allowed Origin only, also when it is
   * already invalid, so a stale cookie can always be cleared) or the bearer token (`sharedoc logout`).
   */
  app.post("/auth/logout", async (c) => {
    const { sql, hub } = c.get("services");
    if (bearerToken(c.req.header("authorization")) !== null) {
      const principal = await requirePrincipal(c);
      if (await revokeAuthToken(sql, principal.user.id, principal.tokenId))
        closeTokenConnections(hub, [principal.tokenId], "logged out");
      return c.json({ ok: true } satisfies LogoutResponse);
    }
    if (!cookieAllowed(c)) throw forbidden("Log out from sharedoc itself");
    const secure = secureCookies(c);
    const raw = readSessionCookie(c.req.header("cookie"), secure);
    const revokedId = raw ? await revokeRawToken(sql, raw) : null;
    if (revokedId) closeTokenConnections(hub, [revokedId], "logged out");
    c.header("Set-Cookie", clearSessionCookie(secure));
    return c.json({ ok: true } satisfies LogoutResponse);
  });

  // ── CLI device flow ──

  app.post("/auth/device", async (c) => {
    const ip = clientIp(c);
    if (!deviceStartLimiter.hit(ip)) throw rateLimited();
    const req = await readJson(c, deviceStartSchema);
    const { sql, config } = c.get("services");
    const { deviceCode, userCode } = await createDeviceCode(sql, req.deviceName, ip);
    const verificationUrl = `${config.publicUrl}/activate`;
    return c.json({
      deviceCode,
      userCode,
      verificationUrl,
      verificationUrlComplete: `${verificationUrl}?code=${userCode}`,
      interval: LIMITS.devicePollIntervalSeconds,
      expiresIn: LIMITS.deviceCodeTtlSeconds,
    } satisfies DeviceStartResponse);
  });

  app.post("/auth/device/token", async (c) => {
    if (!devicePollLimiter.hit(clientIp(c))) throw rateLimited();
    const req = await readJson(c, deviceTokenSchema);
    const { sql, config } = c.get("services");
    const auth = config.auth as NonNullable<typeof config.auth>;
    // The token is created in the transaction that redeems the code: a failed insert leaves the
    // approval in place for the next poll.
    const result = await pollDeviceCode(sql, req.deviceCode, async (tx, approved) => {
      const user = await getUser(tx, approved.userId);
      if (!user) return null;
      const { token } = await createAuthToken(tx, {
        userId: user.id,
        kind: "cli",
        name: approved.deviceName,
        ttlMs: auth.sessionTtlMs,
      });
      return { token, user };
    });
    if (result.status !== "approved") return c.json({ status: result.status } satisfies DeviceTokenResponse);
    const { token, user } = result.issued;
    return c.json({ status: "approved", token, user: toUser(user) } satisfies DeviceTokenResponse);
  });

  app.get("/auth/device/:userCode", async (c) => {
    await requireSession(c);
    if (!deviceLookupLimiter.hit(clientIp(c))) throw rateLimited();
    const userCode = normalizeUserCode(c.req.param("userCode"));
    const row = userCode ? await getPendingDeviceCode(c.get("services").sql, userCode) : null;
    if (!row) throw deviceCodeInvalid();
    return c.json({
      userCode: row.userCode,
      deviceName: row.deviceName,
      clientIp: row.clientIp,
      createdAt: row.createdAt.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
    } satisfies DeviceApprovalInfo);
  });

  for (const [action, status] of [
    ["approve", "approved"],
    ["deny", "denied"],
  ] as const) {
    app.post(`/auth/device/:userCode/${action}`, async (c) => {
      // Session cookie under the Origin rule (principalFor): a cross-site form cannot approve.
      const principal = await requireSession(c);
      if (!deviceLookupLimiter.hit(clientIp(c))) throw rateLimited();
      const userCode = normalizeUserCode(c.req.param("userCode"));
      const ok =
        !!userCode && (await decideDeviceCode(c.get("services").sql, userCode, principal.user.id, status));
      if (!ok) throw deviceCodeInvalid();
      return c.json({ ok: true, status } satisfies DeviceDecisionResponse);
    });
  }

  return app;
}
