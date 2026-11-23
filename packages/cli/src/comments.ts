/** `comments …`, `webhooks …`, `config …`. */
import {
  DRAW_UNITS,
  HEADERS,
  LIMITS,
  normalizeText,
  WEBHOOK_TOKEN_RE,
  webhookEventSchema,
  type Author,
  type Comment,
  type CommentListResponse,
  type CreateCommentRequest,
  type CreateWebhookResponse,
  type Webhook,
  type WebhookEvent,
} from "@sharedoc/shared";
import {
  withAccess,
  CliError,
  docPath,
  normalizeApiUrl,
  request,
  findApiUrl,
  MISSING_API_URL_HINT,
  resolveDoc,
  type DocTarget,
  type GlobalOptions,
} from "./api.ts";
import { readStdin } from "./files.ts";
import { anchorLabel, authorLabel, out, printJson, renderThread } from "./output.ts";
import {
  addWebhookToken,
  clientId,
  configPath,
  displayPath,
  forgetWebhook,
  loadConfig,
  registryPath,
  stateDir,
  updateConfig,
  webhookTokensFor,
} from "./state.ts";

export interface AuthorOptions extends GlobalOptions {
  asHuman?: boolean;
}

/**
 * name: --name > SHAREDOC_NAME > config > "Agent"; id: stable random id from config. When logged in,
 * the server adds `account` (the agent acts for that account); the name stays the agent's own.
 */
export function currentAuthor(opts: AuthorOptions): Author {
  const name = (opts.name || process.env.SHAREDOC_NAME || loadConfig().name || "Agent")
    .trim()
    .slice(0, LIMITS.maxNameLength);
  return { name: name || "Agent", kind: opts.asHuman ? "human" : "agent", id: clientId() };
}

async function readBody(body: string): Promise<string> {
  const text = body === "-" ? await readStdin() : body;
  if (!text.trim()) throw new CliError("comment body is empty", "invalid-request");
  if (text.length > LIMITS.maxCommentLength) {
    throw new CliError(
      `comment body is longer than ${LIMITS.maxCommentLength} characters`,
      "invalid-request",
    );
  }
  return text;
}

type Status = "open" | "resolved" | "all";

export async function commentsListCommand(
  ref: string,
  opts: GlobalOptions & { status?: string; page?: string },
): Promise<number> {
  const status = (opts.status ?? "open") as Status;
  if (!["open", "resolved", "all"].includes(status))
    throw new CliError("--status must be open, resolved or all", "invalid-request");
  const t = resolveDoc(ref, opts);
  const res = await withAccess(t, (headers) =>
    request<CommentListResponse>(t.apiUrl, "GET", docPath(t.id, "/comments"), {
      headers,
      query: { status, page: opts.page },
    }),
  );
  // Filter client-side as well, so the result is correct whatever the server does with the params.
  res.threads = res.threads.filter(
    (th) =>
      (status === "all" || (status === "open" ? !th.resolved : th.resolved)) &&
      (!opts.page || th.anchor?.page === opts.page),
  );
  if (opts.json) {
    printJson(res);
    return 0;
  }
  const label = status === "all" ? "" : `${status} `;
  if (!res.threads.length) {
    out(`No ${label}comments on ${t.id} (v${res.version})${opts.page ? ` page ${opts.page}` : ""}.`);
    if (status === "open") out("See resolved ones with --status resolved (or all).");
    return 0;
  }
  const replies = res.threads.reduce((n, th) => n + (th.replies?.length ?? 0), 0);
  out(
    `${res.threads.length} ${label}thread${res.threads.length === 1 ? "" : "s"}, ${replies} repl${replies === 1 ? "y" : "ies"} on ${t.id} (latest v${res.version})`,
  );
  out("");
  const anchored = res.threads.filter((th) => th.anchorStatus !== "outdated");
  const outdated = res.threads.filter((th) => th.anchorStatus === "outdated");
  for (const th of anchored) {
    out(renderThread(th));
    out("");
  }
  if (outdated.length) {
    out(`Outdated (anchor no longer found in v${res.version}):`);
    out("");
    for (const th of outdated) {
      out(renderThread(th));
      out("");
    }
  }
  out(`Reply:   npx sharedoc comments reply ${t.id} <commentId> "…"`);
  out(`Resolve: npx sharedoc comments resolve ${t.id} <commentId>`);
  return 0;
}

/**
 * `--region "x,y,w,h"`: a rectangle in percent of the element's box (x/y from its left/top edge,
 * `%` signs optional), converted to the anchor's units (1/DRAW_UNITS of the box). It must lie
 * within the element.
 */
export function parseRegion(value: string): { x: number; y: number; w: number; h: number } {
  const usage = `--region takes "x,y,w,h": the rectangle's left and top edge and its width and height, in percent of the --selector element's box (e.g. --region "10,20,50,30")`;
  const parts = value.split(",").map((p) => p.trim().replace(/%$/, "").trim());
  if (parts.length !== 4 || parts.some((p) => !/^-?(\d+(\.\d*)?|\.\d+)$/.test(p)))
    throw new CliError(`${usage}; got "${value}"`, "invalid-request");
  const [x, y, w, h] = parts.map((p) => Math.round((Number(p) / 100) * DRAW_UNITS)) as [
    number,
    number,
    number,
    number,
  ];
  if (x < 0 || y < 0) throw new CliError(`${usage}; x and y cannot be negative`, "invalid-request");
  if (w < 1 || h < 1)
    throw new CliError(`${usage}; width and height must be greater than 0`, "invalid-request");
  if (x + w > DRAW_UNITS || y + h > DRAW_UNITS)
    throw new CliError(
      `${usage}; the region must lie within the element (x + w and y + h at most 100)`,
      "invalid-request",
    );
  return { x, y, w, h };
}

export async function commentsAddCommand(
  ref: string,
  bodyArg: string,
  opts: AuthorOptions & { quote?: string; selector?: string; region?: string; page?: string },
): Promise<number> {
  const t = resolveDoc(ref, opts);
  if (opts.region !== undefined && (opts.quote !== undefined || opts.selector === undefined))
    throw new CliError(
      '--region needs --selector (the element the percentages refer to) and cannot be combined with --quote; use --selector "body" for the whole page',
      "invalid-request",
    );
  const rect = opts.region !== undefined ? parseRegion(opts.region) : undefined;
  const body = await readBody(bodyArg);
  const req: CreateCommentRequest = { body, author: currentAuthor(opts) };
  if (opts.quote !== undefined) {
    const exact = normalizeText(opts.quote);
    if (!exact) throw new CliError("--quote is empty", "invalid-request");
    if (exact.length > LIMITS.maxQuoteLength)
      throw new CliError(`--quote is longer than ${LIMITS.maxQuoteLength} characters`, "invalid-request");
    req.anchor = {
      type: "text",
      exact,
      ...(opts.selector ? { selector: opts.selector } : {}),
      ...(opts.page ? { page: opts.page } : {}),
    };
  } else if (opts.selector !== undefined) {
    if (!opts.selector.trim()) throw new CliError("--selector is empty", "invalid-request");
    req.anchor = rect
      ? { type: "region", selector: opts.selector.trim(), rect, ...(opts.page ? { page: opts.page } : {}) }
      : { type: "element", selector: opts.selector.trim(), ...(opts.page ? { page: opts.page } : {}) };
  } else if (opts.page) {
    throw new CliError(
      "--page needs --quote or --selector (general comments are not tied to a page)",
      "invalid-request",
    );
  }
  const comment = await withAccess(t, (headers) =>
    request<Comment>(t.apiUrl, "POST", docPath(t.id, "/comments"), { body: req, headers }),
  );
  if (opts.json) printJson(comment);
  else
    out(
      `Comment ${comment.id} added (${anchorLabel(comment)})${comment.author.account ? ` as ${authorLabel(comment.author)}` : ""}.`,
    );
  return 0;
}

export async function commentsReplyCommand(
  ref: string,
  commentId: string,
  bodyArg: string,
  opts: AuthorOptions,
): Promise<number> {
  const t = resolveDoc(ref, opts);
  const body = await readBody(bodyArg);
  const req: CreateCommentRequest = { body, author: currentAuthor(opts), parentId: commentId };
  const comment = await withAccess(t, (headers) =>
    request<Comment>(t.apiUrl, "POST", docPath(t.id, "/comments"), { body: req, headers }),
  );
  if (opts.json) printJson(comment);
  else out(`Reply ${comment.id} added to thread ${comment.parentId ?? commentId}.`);
  return 0;
}

export async function commentsResolveCommand(
  ref: string,
  commentId: string,
  resolved: boolean,
  opts: AuthorOptions,
): Promise<number> {
  const t = resolveDoc(ref, opts);
  const comment = await withAccess(t, (headers) =>
    request<Comment>(t.apiUrl, "PATCH", docPath(t.id, `/comments/${encodeURIComponent(commentId)}`), {
      body: { resolved, author: currentAuthor(opts) },
      headers,
    }),
  );
  if (opts.json) printJson(comment);
  else out(`${resolved ? "Resolved" : "Reopened"} ${comment.id}.`);
  return 0;
}

export async function commentsReactCommand(
  ref: string,
  commentId: string,
  emoji: string,
  opts: AuthorOptions,
): Promise<number> {
  const t = resolveDoc(ref, opts);
  if (!emoji || emoji.length > 16) throw new CliError("emoji must be a single emoji", "invalid-request");
  const author = currentAuthor(opts);
  const comment = await withAccess(t, (headers) =>
    request<Comment>(
      t.apiUrl,
      "POST",
      docPath(t.id, `/comments/${encodeURIComponent(commentId)}/reactions`),
      { body: { emoji, author }, headers },
    ),
  );
  if (opts.json) {
    printJson(comment);
    return 0;
  }
  const mine = comment.reactions.find((r) => r.emoji === emoji)?.authors.some((a) => a.id === author.id);
  out(
    `${mine ? "Added" : "Removed"} ${emoji} on ${comment.id}. Reactions: ${comment.reactions.map((r) => `${r.emoji} ${r.authors.length}`).join("  ") || "none"}`,
  );
  return 0;
}

// ─── webhooks ───
// Anyone who can open a doc may add webhooks. Editors, owners and the edit token list and remove all of
// them; everyone else only their own: by account (logged in) or by the webhook manage token (`sdw_…`)
// the server returns to anonymous creators, which this machine keeps in docs.json for that API URL.

function unwrapWebhook(data: unknown): CreateWebhookResponse {
  const d = data as { webhook?: CreateWebhookResponse } & CreateWebhookResponse;
  return d && typeof d === "object" && d.webhook ? d.webhook : d;
}

function unwrapWebhooks(data: unknown): Webhook[] {
  if (Array.isArray(data)) return data as Webhook[];
  const d = data as { webhooks?: Webhook[] };
  return Array.isArray(d?.webhooks) ? d.webhooks : [];
}

/** Runs a webhook request with access headers plus, when this machine holds one, a manage token. */
function withWebhookAccess<T>(
  t: DocTarget,
  manageToken: string | undefined,
  call: (headers: Record<string, string>) => Promise<T>,
): Promise<T> {
  return withAccess(t, (access) => {
    const headers = { ...access };
    if (manageToken && !t.editToken) headers[HEADERS.webhookToken] = manageToken;
    return call(headers);
  });
}

export async function webhooksAddCommand(
  ref: string,
  url: string,
  opts: GlobalOptions & { secret?: string; events?: string },
): Promise<number> {
  const t = resolveDoc(ref, opts);
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error();
  } catch {
    throw new CliError(`invalid webhook URL: ${url}`, "invalid-request");
  }
  const body: { url: string; events?: WebhookEvent[]; secret?: string } = { url };
  if (opts.events) {
    const events = opts.events
      .split(",")
      .map((e) => e.trim())
      .filter(Boolean);
    for (const e of events) {
      if (!webhookEventSchema.safeParse(e).success) {
        throw new CliError(
          `unknown event ${e}; valid: ${webhookEventSchema.options.join(", ")}`,
          "invalid-request",
        );
      }
    }
    body.events = events as WebhookEvent[];
  }
  if (opts.secret !== undefined) {
    if (opts.secret.length < 8)
      throw new CliError("--secret must be at least 8 characters", "invalid-request");
    body.secret = opts.secret;
  }
  // Reuse the manage token we already hold for this doc, so all our webhooks stay under one token.
  const known = webhookTokensFor(t.id, t.apiUrl)[0]?.token;
  const hook = unwrapWebhook(
    await withWebhookAccess(t, known, (headers) =>
      request<unknown>(t.apiUrl, "POST", docPath(t.id, "/webhooks"), { body, headers }),
    ),
  );
  const manageToken =
    typeof hook.manageToken === "string" && WEBHOOK_TOKEN_RE.test(hook.manageToken) ? hook.manageToken : null;
  if (manageToken) addWebhookToken(t.id, t.apiUrl, manageToken, hook.id);
  else if (known && hook.mine) addWebhookToken(t.id, t.apiUrl, known, hook.id);
  if (opts.json) printJson(hook);
  else {
    out(`Webhook ${hook.id} → ${hook.url}`);
    out(
      `  events: ${hook.events?.join(", ") || "all"}${hook.hasSecret ? "  (signed: x-sharedoc-signature: sha256=<hmac>)" : ""}`,
    );
    if (manageToken)
      out(`  Manage token saved to ${displayPath(registryPath())} (lets this machine list and remove it)`);
  }
  return 0;
}

function creatorLabel(h: Webhook): string {
  const by = h.createdBy;
  const who =
    by?.kind === "account"
      ? by.account.name
      : by?.kind === "edit-token"
        ? "edit token"
        : by
          ? "anonymous"
          : "";
  return [who && `by ${who}`, h.mine ? "yours" : ""].filter(Boolean).join(", ");
}

/**
 * GET …/webhooks once per manage token this machine holds for the doc (or once without), merged.
 * With the edit token or a role of editor or owner the server answers with all webhooks anyway.
 */
async function listWebhooks(t: DocTarget): Promise<{ hooks: Webhook[]; raw: unknown }> {
  const tokens = t.editToken ? [] : webhookTokensFor(t.id, t.apiUrl).map((w) => w.token);
  const byId = new Map<string, Webhook>();
  let raw: unknown;
  for (const token of tokens.length ? tokens : [undefined]) {
    raw = await withWebhookAccess(t, token, (headers) =>
      request<unknown>(t.apiUrl, "GET", docPath(t.id, "/webhooks"), { headers }),
    );
    for (const h of unwrapWebhooks(raw)) if (!byId.has(h.id)) byId.set(h.id, h);
  }
  return { hooks: [...byId.values()], raw: tokens.length > 1 ? undefined : raw };
}

export async function webhooksListCommand(ref: string, opts: GlobalOptions): Promise<number> {
  const t = resolveDoc(ref, opts);
  const { hooks, raw } = await listWebhooks(t);
  if (opts.json) {
    printJson(raw !== undefined && !Array.isArray(raw) ? raw : { webhooks: hooks });
    return 0;
  }
  if (!hooks.length) {
    out(`No webhooks on ${t.id}${t.editToken ? "" : " that you can see"}.`);
    return 0;
  }
  for (const h of hooks) {
    const creator = creatorLabel(h);
    out(`${h.id}  ${h.url}${creator ? `  (${creator})` : ""}`);
    out(
      `  events: ${h.events?.join(", ") || "all"}  secret: ${h.hasSecret ? "yes" : "no"}  last delivery: ${
        h.lastDeliveryAt ? `${h.lastStatus ?? "?"} at ${h.lastDeliveryAt}` : "never"
      }`,
    );
  }
  return 0;
}

export async function webhooksRemoveCommand(
  ref: string,
  webhookId: string,
  opts: GlobalOptions,
): Promise<number> {
  const t = resolveDoc(ref, opts);
  const tokens = webhookTokensFor(t.id, t.apiUrl);
  const token = (tokens.find((w) => w.webhookIds.includes(webhookId)) ?? tokens[0])?.token;
  await withWebhookAccess(t, token, (headers) =>
    request<unknown>(t.apiUrl, "DELETE", docPath(t.id, `/webhooks/${encodeURIComponent(webhookId)}`), {
      headers,
    }),
  );
  forgetWebhook(t.id, t.apiUrl, webhookId);
  if (opts.json) printJson({ ok: true, id: webhookId, deleted: true });
  else out(`Removed webhook ${webhookId}.`);
  return 0;
}

// ─── config ───

const CONFIG_KEYS = { name: "name", "api-url": "apiUrl" } as const;
type ConfigKey = keyof typeof CONFIG_KEYS;

function configKey(key: string): (typeof CONFIG_KEYS)[ConfigKey] {
  if (!(key in CONFIG_KEYS))
    throw new CliError(`unknown config key ${key}; use name or api-url`, "invalid-request");
  return CONFIG_KEYS[key as ConfigKey];
}

export async function configSetCommand(key: string, value: string, opts: GlobalOptions): Promise<number> {
  const k = configKey(key);
  let next: string;
  if (k === "apiUrl") next = normalizeApiUrl(value);
  else {
    next = value.trim();
    if (!next || next.length > LIMITS.maxNameLength)
      throw new CliError(`name must be 1-${LIMITS.maxNameLength} characters`, "invalid-request");
  }
  const config = updateConfig((c) => {
    c[k] = next;
  });
  if (opts.json) printJson({ ok: true, key, value: config[k] });
  else out(`Set ${key} = ${config[k]} (${displayPath(configPath())})`);
  return 0;
}

export async function configUnsetCommand(key: string, opts: GlobalOptions): Promise<number> {
  const k = configKey(key);
  let had = false;
  updateConfig((c) => {
    had = c[k] !== undefined;
    delete c[k];
  });
  if (opts.json) printJson({ ok: true, key, removed: had });
  else out(had ? `Unset ${key} (${displayPath(configPath())})` : `${key} was not set`);
  return 0;
}

export async function configGetCommand(key: string | undefined, opts: GlobalOptions): Promise<number> {
  const config = loadConfig();
  const effective: Record<ConfigKey, string | null> = {
    name: opts.name || process.env.SHAREDOC_NAME || config.name || "Agent",
    "api-url": findApiUrl(opts)?.apiUrl ?? null,
  };
  if (key) {
    configKey(key);
    const value = effective[key as ConfigKey];
    if (value === null) throw new CliError(`${key} is not set`, "missing-api-url", MISSING_API_URL_HINT);
    if (opts.json) printJson({ ok: true, key, value });
    else out(value);
    return 0;
  }
  if (opts.json) {
    printJson({ ok: true, ...effective, clientId: config.clientId ?? null, stateDir: stateDir() });
    return 0;
  }
  out(`name      ${effective.name}`);
  out(`api-url   ${effective["api-url"] ?? "(not set: sharedoc config set api-url <url>)"}`);
  out(`state     ${displayPath(stateDir())}`);
  return 0;
}
