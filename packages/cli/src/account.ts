/** `login`, `logout`, `whoami`, `tokens …`, `import`, plus helpers for account endpoints. */
import { hostname } from "node:os";
import {
  BEARER_TOKEN_RE,
  EDIT_TOKEN_RE,
  expiresInSchema,
  LIMITS,
  type AboutResponse,
  type AuthTokenInfo,
  type CreateTokenResponse,
  type DeviceStartResponse,
  type DeviceTokenResponse,
  type ImportDocsResponse,
  type Me,
  type TokenListResponse,
  type User,
} from "@sharedoc/shared";
import {
  ApiFailure,
  bearerFor,
  bearerLabel,
  CliError,
  envCredentialsApiUrl,
  loginCommandFor,
  envTokenNote,
  request,
  resolveApiUrl,
  type Bearer,
  type GlobalOptions,
  type RequestOptions,
} from "./api.ts";
import { formatExpiry, note, out, printJson, printJsonLine, relativeTime, reportError } from "./output.ts";
import {
  authPath,
  displayPath,
  findLogin,
  loadRegistry,
  removeLogin,
  saveLogin,
  updateLoginUser,
  type RegistryEntry,
} from "./state.ts";

// ─── helpers ───

/** GET /api/about; null when the server does not have it (older servers: no login either). */
export async function fetchAbout(apiUrl: string): Promise<AboutResponse | null> {
  try {
    return await request<AboutResponse>(apiUrl, "GET", "/api/about", { bearer: null });
  } catch (err) {
    if (err instanceof ApiFailure && err.body.status === 404) return null;
    throw err;
  }
}

function loginDisabled(apiUrl: string): CliError {
  return new CliError(
    `login is not enabled on ${apiUrl} (the server has no login providers configured)`,
    "login-disabled",
    "everything else works without login: uploads, share links, edit tokens, comments",
  );
}

/** The login for `apiUrl`, or a clear error: login disabled on that server, or not logged in. */
export async function requireLogin(apiUrl: string): Promise<Bearer> {
  const b = bearerFor(apiUrl);
  if (b) return b;
  const about = await fetchAbout(apiUrl);
  if (!about?.auth) throw loginDisabled(apiUrl);
  const envNote = envTokenNote(apiUrl);
  throw new CliError(
    `not logged in at ${apiUrl}`,
    "not-logged-in",
    envNote
      ? `${envNote}; to use it there, set SHAREDOC_API_URL=${apiUrl} instead of --api-url, or run \`sharedoc login --api-url ${apiUrl}\``
      : `run \`${loginCommandFor(apiUrl)}\` (or set SHAREDOC_TOKEN to an API token)`,
  );
}

/**
 * `request` for account endpoints. They answer 404 while login is off, which would read as "not
 * found": a 404 from a server whose /api/about reports no login becomes `login-disabled`.
 */
export async function accountRequest<T>(
  apiUrl: string,
  method: string,
  path: string,
  opts: RequestOptions = {},
): Promise<T> {
  try {
    return await request<T>(apiUrl, method, path, opts);
  } catch (err) {
    if (err instanceof ApiFailure && err.body.status === 404) {
      const about = await fetchAbout(apiUrl).catch(() => undefined);
      if (about === null || (about && !about.auth)) throw loginDisabled(apiUrl);
    }
    throw err;
  }
}

/** Registry docs of this machine for `apiUrl` that carry an edit token (one per doc id). */
export function importableDocs(apiUrl: string): RegistryEntry[] {
  const seen = new Set<string>();
  return loadRegistry()
    .filter((d) => d.apiUrl === apiUrl && typeof d.editToken === "string" && EDIT_TOKEN_RE.test(d.editToken))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .filter((d) => !seen.has(d.id) && !!seen.add(d.id));
}

function userLabel(u: { name: string; email: string | null }): string {
  return u.email ? `${u.name} <${u.email}>` : u.name;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** `slow-down` (RFC 8628 §3.5): 5 s more; short intervals double instead (5 s at the default interval). */
const slower = (interval: number): number => Math.min(interval * 2, interval + 5);

function positive(n: unknown): number | null {
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null;
}

/** Revokes exactly `token` on the server (finds its id via GET /api/me/tokens → `current`). */
async function revokeToken(apiUrl: string, token: string): Promise<void> {
  const list = await accountRequest<TokenListResponse>(apiUrl, "GET", "/api/me/tokens", { bearer: token });
  const current = list.tokens?.find((t) => t.current);
  if (!current) throw new CliError("the server did not identify the token to revoke", "bad-response");
  await accountRequest(apiUrl, "DELETE", `/api/me/tokens/${encodeURIComponent(current.id)}`, {
    bearer: token,
  });
}

// ─── login ───

function validDeviceStart(s: DeviceStartResponse | undefined): s is DeviceStartResponse {
  return (
    !!s &&
    typeof s.deviceCode === "string" &&
    !!s.deviceCode &&
    typeof s.userCode === "string" &&
    typeof s.verificationUrl === "string" &&
    /^https?:\/\//i.test(s.verificationUrl)
  );
}

export async function loginCommand(opts: GlobalOptions): Promise<number> {
  const json = !!opts.json;
  let waiting = false;
  const onSigint = (): void => {
    if (json)
      printJsonLine({ ok: false, status: 0, error: "cancelled", message: "login cancelled (Ctrl-C)" });
    else note(`${waiting ? "\n" : ""}Login cancelled.`);
    process.exit(130);
  };
  process.on("SIGINT", onSigint);
  try {
    const { apiUrl } = resolveApiUrl(opts);
    const about = await fetchAbout(apiUrl);
    if (!about?.auth) throw loginDisabled(apiUrl);
    const deviceName = (opts.name?.trim() || hostname() || "sharedoc CLI").slice(
      0,
      LIMITS.maxTokenNameLength,
    );
    const start = await request<DeviceStartResponse>(apiUrl, "POST", "/api/auth/device", {
      body: { deviceName },
      bearer: null,
    });
    if (!validDeviceStart(start))
      throw new CliError(`unexpected response from ${apiUrl} (POST /api/auth/device)`, "bad-response");
    const complete =
      typeof start.verificationUrlComplete === "string" && start.verificationUrlComplete
        ? start.verificationUrlComplete
        : `${start.verificationUrl}?code=${encodeURIComponent(start.userCode)}`;
    const ttl = positive(start.expiresIn) ?? LIMITS.deviceCodeTtlSeconds;
    if (json) {
      printJsonLine({
        ok: true,
        status: "pending",
        apiUrl,
        verificationUrl: start.verificationUrl,
        verificationUrlComplete: complete,
        userCode: start.userCode,
        deviceName,
        expiresIn: ttl,
      });
    } else {
      out(`Open ${start.verificationUrl} and enter the code  ${start.userCode}`);
      out(`(or open ${complete})`);
      process.stdout.write("Waiting for approval… ");
      waiting = true;
    }

    let interval = positive(start.interval) ?? LIMITS.devicePollIntervalSeconds;
    const deadline = Date.now() + ttl * 1000;
    let failures = 0;
    let approved: { token: string; user: User } | null = null;
    while (!approved) {
      await sleep(interval * 1000);
      if (Date.now() > deadline) throw expiredError();
      let res: DeviceTokenResponse;
      try {
        res = await request<DeviceTokenResponse>(apiUrl, "POST", "/api/auth/device/token", {
          body: { deviceCode: start.deviceCode },
          bearer: null,
        });
        failures = 0;
      } catch (err) {
        if (err instanceof ApiFailure && err.body.error === "rate-limited") {
          interval = slower(interval);
          continue;
        }
        // A flaky connection should not end a login the user is approving right now.
        if (
          err instanceof CliError &&
          (err.code === "network-error" || err.code === "timeout") &&
          ++failures < 3
        )
          continue;
        throw err;
      }
      switch (res?.status) {
        case "authorization-pending":
          break;
        case "slow-down":
          interval = slower(interval);
          break;
        case "denied":
          throw new CliError("the login was denied in the browser", "denied");
        case "expired":
          throw expiredError();
        case "approved":
          if (typeof res.token !== "string" || !BEARER_TOKEN_RE.test(res.token) || !res.user?.id)
            throw new CliError(`unexpected login token from ${apiUrl}`, "bad-response");
          approved = { token: res.token, user: res.user };
          break;
        default:
          throw new CliError(
            `unexpected response from ${apiUrl} (POST /api/auth/device/token)`,
            "bad-response",
          );
      }
    }

    const user = { id: approved.user.id, name: approved.user.name, email: approved.user.email ?? null };
    const previous = saveLogin({ apiUrl, token: approved.token, user });
    // The replaced login token would otherwise stay valid on the server, unused.
    if (previous && previous.token !== approved.token) {
      await revokeToken(apiUrl, previous.token).catch(() => undefined);
    }
    const importable = importableDocs(apiUrl).length;
    if (json) {
      printJsonLine({
        ok: true,
        status: "approved",
        apiUrl,
        user,
        authFile: authPath(),
        importable,
        ...(process.env.SHAREDOC_TOKEN?.trim() && envCredentialsApiUrl() === apiUrl
          ? { note: "SHAREDOC_TOKEN is set and overrides this login" }
          : {}),
      });
    } else {
      waiting = false;
      out(`logged in as ${userLabel(user)}. Token saved to ${displayPath(authPath())}`);
      if (process.env.SHAREDOC_TOKEN?.trim() && envCredentialsApiUrl() === apiUrl)
        note("note: SHAREDOC_TOKEN is set in the environment and overrides this login");
      if (importable)
        out(
          `${importable} doc${importable === 1 ? "" : "s"} uploaded from this machine can be added to your account: sharedoc import`,
        );
    }
    return 0;
  } catch (err) {
    if (waiting) process.stdout.write("\n");
    return reportError(err, json, true);
  } finally {
    process.removeListener("SIGINT", onSigint);
  }
}

function expiredError(): CliError {
  return new CliError(
    "the login code expired before it was approved",
    "expired",
    "run `sharedoc login` again and approve within 10 minutes",
  );
}

// ─── logout / whoami ───

export async function logoutCommand(opts: GlobalOptions): Promise<number> {
  const { apiUrl } = resolveApiUrl(opts);
  const entry = findLogin(apiUrl);
  const envSet = !!process.env.SHAREDOC_TOKEN?.trim();
  if (!entry) {
    if (opts.json) printJson({ ok: true, apiUrl, loggedOut: false, revoked: false });
    else out(`Not logged in at ${apiUrl}.`);
    if (envSet && !opts.json)
      note("note: SHAREDOC_TOKEN is set in the environment; unset it to stop using it");
    return 0;
  }
  let revoked = false;
  let warning: string | undefined;
  try {
    await revokeToken(apiUrl, entry.token);
    revoked = true;
  } catch (err) {
    if (err instanceof ApiFailure && err.body.error === "invalid-token") revoked = true;
    else
      warning = `could not revoke the token on the server (${(err as Error).message}); it was removed locally`;
  }
  removeLogin(apiUrl, entry.token);
  if (opts.json) {
    printJson({
      ok: true,
      apiUrl,
      loggedOut: true,
      revoked,
      user: entry.user,
      ...(warning ? { warning } : {}),
    });
    return 0;
  }
  out(`Logged out of ${apiUrl} (${userLabel(entry.user)}).`);
  if (warning) note(`warning: ${warning}`);
  if (envSet) note("note: SHAREDOC_TOKEN is still set in the environment");
  return 0;
}

export async function whoamiCommand(opts: GlobalOptions): Promise<number> {
  const { apiUrl } = resolveApiUrl(opts);
  const b = await requireLogin(apiUrl);
  const me = await accountRequest<Me>(apiUrl, "GET", "/api/me");
  if (b.source === "file")
    updateLoginUser(apiUrl, b.token, { id: me.id, name: me.name, email: me.email ?? null });
  if (opts.json) {
    printJson({ ok: true, apiUrl, source: b.source, user: me });
    return 0;
  }
  out(`${userLabel(me)} at ${apiUrl}`);
  out(`  token: ${bearerLabel(b)}`);
  if (me.email && !me.emailVerified) out("  email not verified: others cannot add you to docs by email");
  return 0;
}

// ─── tokens ───

function tokenRow(t: AuthTokenInfo): string {
  const parts = [
    t.kind === "pat"
      ? "API token"
      : t.kind === "cli"
        ? "CLI login"
        : t.kind === "mcp"
          ? "MCP login"
          : "web session",
    `created ${relativeTime(t.createdAt)}`,
    `last used ${t.lastUsedAt ? relativeTime(t.lastUsedAt) : "never"}`,
    `expires ${t.expiresAt ? formatExpiry(t.expiresAt) : "never"}`,
  ];
  return `${t.id}  ${t.name}${t.current ? "  (this one)" : ""}\n  ${parts.join(" · ")}`;
}

export async function tokensCreateCommand(
  name: string,
  opts: GlobalOptions & { expires?: string },
): Promise<number> {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > LIMITS.maxTokenNameLength)
    throw new CliError(`token name must be 1-${LIMITS.maxTokenNameLength} characters`, "invalid-request");
  if (opts.expires !== undefined && !expiresInSchema.safeParse(opts.expires).success)
    throw new CliError(
      `invalid --expires ${opts.expires}: use e.g. 30d, 90d, 2w or never`,
      "invalid-request",
    );
  const { apiUrl } = resolveApiUrl(opts);
  await requireLogin(apiUrl);
  const res = await accountRequest<CreateTokenResponse>(apiUrl, "POST", "/api/me/tokens", {
    body: { name: trimmed, ...(opts.expires !== undefined ? { expiresIn: opts.expires } : {}) },
  });
  if (opts.json) {
    printJson({ ok: true, apiUrl, ...res });
    return 0;
  }
  out(`Created API token "${res.info.name}" (${res.info.id}), expires ${formatExpiry(res.info.expiresAt)}:`);
  out(`  ${res.token}`);
  out("Shown once: store it now, e.g. as SHAREDOC_TOKEN in CI. It acts with your full account rights.");
  out(`Revoke: sharedoc tokens revoke ${res.info.id}`);
  return 0;
}

export async function tokensListCommand(opts: GlobalOptions): Promise<number> {
  const { apiUrl } = resolveApiUrl(opts);
  await requireLogin(apiUrl);
  const res = await accountRequest<TokenListResponse>(apiUrl, "GET", "/api/me/tokens");
  const tokens = res.tokens ?? [];
  if (opts.json) {
    printJson({ ok: true, apiUrl, tokens });
    return 0;
  }
  if (!tokens.length) out("No tokens.");
  for (const t of tokens) out(tokenRow(t));
  return 0;
}

export async function tokensRevokeCommand(id: string, opts: GlobalOptions): Promise<number> {
  const { apiUrl } = resolveApiUrl(opts);
  const b = await requireLogin(apiUrl);
  const list = await accountRequest<TokenListResponse>(apiUrl, "GET", "/api/me/tokens");
  const target = list.tokens?.find((t) => t.id === id);
  if (!target)
    throw new CliError(
      `no token ${id} on your account`,
      "not-found",
      "list them with `sharedoc tokens list`",
    );
  await accountRequest(apiUrl, "DELETE", `/api/me/tokens/${encodeURIComponent(id)}`);
  // Revoking the token this CLI is logged in with is a logout.
  const loggedOut = target.current && b.source === "file" && removeLogin(apiUrl, b.token);
  if (opts.json) {
    printJson({ ok: true, id, revoked: true, loggedOut });
    return 0;
  }
  out(`Revoked ${target.name} (${id}).`);
  if (loggedOut) out(`That was this CLI's login: logged out of ${apiUrl}.`);
  else if (target.current) note("note: that was the token in SHAREDOC_TOKEN; unset it");
  return 0;
}

// ─── import ───

export async function importCommand(opts: GlobalOptions): Promise<number> {
  const { apiUrl } = resolveApiUrl(opts);
  await requireLogin(apiUrl);
  const docs = importableDocs(apiUrl);
  if (!docs.length) {
    if (opts.json) printJson({ ok: true, apiUrl, total: 0, imported: 0, results: [] });
    else out(`No docs with an edit token for ${apiUrl} on this machine.`);
    return 0;
  }
  const results: ImportDocsResponse["results"] = [];
  for (let i = 0; i < docs.length; i += LIMITS.maxImportDocs) {
    const chunk = docs.slice(i, i + LIMITS.maxImportDocs);
    const res = await accountRequest<ImportDocsResponse>(apiUrl, "POST", "/api/me/docs/import", {
      body: { docs: chunk.map((d) => ({ id: d.id, editToken: d.editToken! })) },
    });
    results.push(...(res.results ?? []));
  }
  const count = (s: string): number => results.filter((r) => r.status === s).length;
  const summary = {
    imported: count("imported"),
    already: count("already"),
    invalidToken: count("invalid-token"),
    notFound: count("not-found"),
  };
  if (opts.json) {
    printJson({ ok: true, apiUrl, total: docs.length, ...summary, results });
    return 0;
  }
  const extra = [
    summary.already ? `${summary.already} already there` : "",
    summary.notFound ? `${summary.notFound} no longer exist` : "",
    summary.invalidToken ? `${summary.invalidToken} with an edit token the server rejected` : "",
  ].filter(Boolean);
  out(
    `Added ${summary.imported} doc${summary.imported === 1 ? "" : "s"} from this machine to your account${extra.length ? ` (${extra.join(", ")})` : ""}.`,
  );
  out("See them with: sharedoc list");
  return 0;
}
