/**
 * Webhook management (docs/concept-accounts.md, "Webhooks"). Anyone who can open the doc may register
 * webhooks; creators list and remove their own (by account, or by the `sdw_` webhook token handed to
 * anonymous creators once); editors, owners and the edit token list and remove all of them. The same
 * rules apply with login off (then there are only anonymous creators and the edit token).
 */
import type { Context } from "hono";
import { Hono } from "hono";
import {
  HEADERS,
  LIMITS,
  WEBHOOK_TOKEN_RE,
  createWebhookSchema,
  webhookEventSchema,
  type CreateWebhookResponse,
  type Webhook,
} from "@sharedoc/shared";
import { RateLimiter } from "../access.ts";
import { generateToken, hashToken } from "../accounts.ts";
import { HttpError, invalid, notFound } from "../errors.ts";
import { clientIp, docWithAccess, readJson, type AppEnv } from "../http.ts";
import { newId } from "../ids.ts";
import { hasRole, type DocAccess } from "../roles.ts";
import type { Services } from "../services.ts";
import {
  assertWebhookTarget,
  isMine,
  toWebhook,
  webhookRows,
  type WebhookCaller,
  type WebhookRow,
} from "../webhooks.ts";

/** Webhook creations per address; one limiter per running server (tests start several). */
const createLimiters = new WeakMap<Services, RateLimiter>();
function createLimiter(services: Services): RateLimiter {
  let l = createLimiters.get(services);
  if (!l) createLimiters.set(services, (l = new RateLimiter(30, 10 * 60_000)));
  return l;
}

/** The webhook token header, if sent; a malformed one is a 400 rather than silently "not yours". */
function manageTokenOf(c: Context<AppEnv>): string | null {
  const raw = c.req.header(HEADERS.webhookToken);
  if (raw === undefined || raw === "") return null;
  if (!WEBHOOK_TOKEN_RE.test(raw)) throw invalid(`${HEADERS.webhookToken} is not a webhook token (sdw_…)`);
  return raw;
}

function callerOf(c: Context<AppEnv>, access: DocAccess): WebhookCaller {
  const token = manageTokenOf(c);
  return { userId: access.principal?.user.id ?? null, manageTokenHash: token ? hashToken(token) : null };
}

/** Editors, owners and the edit token see and remove every webhook of the doc. */
const managesAll = (access: DocAccess) => access.editToken || hasRole(access, "editor");

export function webhookRoutes() {
  const app = new Hono<AppEnv>();

  /** → `Webhook[]`: the caller's own, or all for editors, owners and the edit token. */
  app.get("/docs/:id/webhooks", async (c) => {
    const { doc, access } = await docWithAccess(c, c.req.param("id"));
    const caller = callerOf(c, access);
    const all = managesAll(access);
    const rows = await webhookRows(c.get("services").sql, doc.id);
    const hooks: Webhook[] = rows.filter((r) => all || isMine(r, caller)).map((r) => toWebhook(r, caller));
    return c.json(hooks);
  });

  /** → `CreateWebhookResponse` (201) */
  app.post("/docs/:id/webhooks", async (c) => {
    const services = c.get("services");
    const { doc, access } = await docWithAccess(c, c.req.param("id"));
    const req = await readJson(c, createWebhookSchema);
    const presented = manageTokenOf(c);

    // The creator: an account, else the edit token, else an anonymous visitor identified by a webhook
    // token (the one they sent, so one token manages all their webhooks, or a new one returned once).
    const userId = access.principal?.user.id ?? null;
    const viaEditToken = !userId && access.editToken;
    const newToken = !userId && !viaEditToken && !presented ? generateToken("webhook") : null;
    const manageTokenHash = !userId && !viaEditToken ? hashToken((presented ?? newToken) as string) : null;

    if (!createLimiter(services).hit(clientIp(c)))
      throw new HttpError(
        429,
        "rate-limited",
        "Too many webhooks created from this address; try again later",
      );

    try {
      await assertWebhookTarget(req.url, services.config.allowPrivateWebhooks);
    } catch (err) {
      throw invalid(`Webhook URL rejected: ${(err as Error).message}`);
    }
    const events = [...new Set(req.events ?? webhookEventSchema.options)];
    const row = await services.sql.begin(async (tx) => {
      // The doc row lock serialises creations, so the two caps cannot be overshot by concurrent requests.
      const locked = await tx`SELECT 1 FROM docs WHERE id = ${doc.id} FOR NO KEY UPDATE`;
      if (locked.length === 0) throw notFound();
      const [counts] = await tx<{ total: number; mine: number }[]>`
        SELECT count(*)::int AS total,
          count(*) FILTER (WHERE
            CASE WHEN ${userId}::text IS NOT NULL THEN created_by_user_id = ${userId}
                 WHEN ${viaEditToken} THEN via_edit_token AND created_by_user_id IS NULL
                 ELSE manage_token_hash = ${manageTokenHash} END)::int AS mine
        FROM webhooks WHERE doc_id = ${doc.id}`;
      if ((counts?.mine ?? 0) >= LIMITS.maxWebhooksPerCreator)
        throw invalid(`At most ${LIMITS.maxWebhooksPerCreator} webhooks per creator and document`);
      if ((counts?.total ?? 0) >= LIMITS.maxWebhooksPerDocTotal)
        throw invalid(`At most ${LIMITS.maxWebhooksPerDocTotal} webhooks per document`);
      const rows = await tx<WebhookRow[]>`
        INSERT INTO webhooks (id, doc_id, url, events, secret, created_by_user_id, manage_token_hash, via_edit_token)
        VALUES (${newId()}, ${doc.id}, ${req.url}, ${events}, ${req.secret ?? null}, ${userId}, ${manageTokenHash},
                ${viaEditToken})
        RETURNING *`;
      return rows[0];
    });
    if (!row) throw notFound("Webhook");
    const caller: WebhookCaller = { userId, manageTokenHash };
    const created = (await webhookRows(services.sql, doc.id)).find((r) => r.id === row.id) ?? row;
    const body: CreateWebhookResponse = toWebhook(created, caller);
    if (newToken) body.manageToken = newToken;
    return c.json(body, 201);
  });

  app.delete("/docs/:id/webhooks/:wid", async (c) => {
    const services = c.get("services");
    const { doc, access } = await docWithAccess(c, c.req.param("id"));
    const caller = callerOf(c, access);
    const wid = c.req.param("wid");
    const row = (await webhookRows(services.sql, doc.id)).find((r) => r.id === wid);
    // Other people's webhooks look like missing ones to plain readers.
    if (!row || !(managesAll(access) || isMine(row, caller))) throw notFound("Webhook");
    const res =
      await services.sql`DELETE FROM webhooks WHERE doc_id = ${doc.id} AND id = ${wid} RETURNING id`;
    if (res.length === 0) throw notFound("Webhook");
    return c.json({ ok: true as const, id: wid, deleted: true });
  });

  return app;
}
