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
import type { Sql } from "../db.ts";
import { passwordKey } from "../doclist.ts";
import { getDocForUpdate, type DocRow } from "../docs.ts";
import { HttpError, invalid, notFound } from "../errors.ts";
import { clientIp, docWithAccess, readJson, type AppEnv } from "../http.ts";
import { newId, sha256Hex } from "../ids.ts";
import { raceHook } from "../racehooks.ts";
import { hasRole, requireLockedRole, type DocAccess } from "../roles.ts";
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

/**
 * Editors, owners and the edit token see and remove every webhook of the doc: by their own rights. An
 * editor only through a workspace folder manages just their own (the others' webhooks stand on their
 * creators' own access to the doc, which the folder does not oversee).
 */
const managesAll = (access: DocAccess) =>
  access.editToken || hasRole({ role: access.independentRole }, "editor");

/**
 * A webhook is only delivered while its creator could open the doc (webhooks.ts, DELIVERABLE_SQL): on a
 * restricted doc that takes a grant or the edit token itself. An edit access token (`v1e`, what the
 * browser holds after unlocking with the edit token) opens a restricted doc but is not the edit token,
 * so such a webhook would never be delivered: refuse it with a pointer to the edit token.
 */
function assertDeliverable(doc: DocRow, access: DocAccess, userId: string | null, viaEditToken: boolean) {
  // Delivery is re-checked against the creator's own rights only: access through a workspace folder
  // (which can be revoked without touching the doc) must not keep a webhook alive.
  if (!viaEditToken && access.independentRole === null)
    throw invalid(
      "Webhooks need your own access to the doc (a grant, the link or the edit token), not access through a shared folder",
    );
  if (doc.linkMode !== "restricted" || viaEditToken || (userId && access.memberRole)) return;
  throw invalid(
    `This doc is restricted: register webhooks with the edit token itself in the ${HEADERS.editToken} header ` +
      "(or as a member of the doc), not with an edit access token",
  );
}

/** Per-address key of an anonymous creator (a keyed hash: the address itself is not stored). */
const creatorKeyOf = (services: Services, ip: string) =>
  sha256Hex(`sharedoc-webhook-creator|${services.config.sessionSecret}|${ip}`);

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
    const anonymous = !userId && !viaEditToken;
    const newToken = anonymous && !presented ? generateToken("webhook") : null;
    const manageTokenHash = anonymous ? hashToken((presented ?? newToken) as string) : null;
    const creatorKey = anonymous ? creatorKeyOf(services, clientIp(c)) : null;
    assertDeliverable(doc, access, userId, viaEditToken);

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
    await raceHook("webhooks.create.beforeLock");
    const row = await services.sql.begin(async (tx) => {
      const sql = tx as unknown as Sql;
      // The doc row lock serialises creations (the caps cannot be overshot by concurrent requests) and
      // orders them with password changes, grant removals and the switch to restricted, which take it too.
      const current = await getDocForUpdate(sql, doc.id, true);
      if (!current) throw notFound();
      // Access was decided before the (slow) target check: decide again against the locked row.
      const now = await requireLockedRole(sql, current, doc, access, "viewer", "Registering a webhook");
      assertDeliverable(current, now, userId, viaEditToken);
      const [counts] = await tx<{ total: number; mine: number; anon: number; address: number }[]>`
        SELECT count(*)::int AS total,
          count(*) FILTER (WHERE
            CASE WHEN ${userId}::text IS NOT NULL THEN created_by_user_id = ${userId}
                 WHEN ${viaEditToken} THEN via_edit_token AND created_by_user_id IS NULL
                 ELSE manage_token_hash = ${manageTokenHash} END)::int AS mine,
          count(*) FILTER (WHERE manage_token_hash IS NOT NULL)::int AS anon,
          count(*) FILTER (WHERE creator_key = ${creatorKey})::int AS address
        FROM webhooks WHERE doc_id = ${doc.id}`;
      // A fresh webhook token per request makes a fresh creator, so anonymous creators are also
      // counted per address, and all of them together leave room for members and the edit token.
      if (
        (counts?.mine ?? 0) >= LIMITS.maxWebhooksPerCreator ||
        (anonymous && (counts?.address ?? 0) >= LIMITS.maxWebhooksPerCreator)
      )
        throw invalid(`At most ${LIMITS.maxWebhooksPerCreator} webhooks per creator and document`);
      if (anonymous && (counts?.anon ?? 0) >= LIMITS.maxAnonymousWebhooksPerDoc)
        throw invalid(
          `At most ${LIMITS.maxAnonymousWebhooksPerDoc} anonymous webhooks per document; log in or use the edit token`,
        );
      if ((counts?.total ?? 0) >= LIMITS.maxWebhooksPerDocTotal)
        throw invalid(`At most ${LIMITS.maxWebhooksPerDocTotal} webhooks per document`);
      const rows = await tx<WebhookRow[]>`
        INSERT INTO webhooks (id, doc_id, url, events, secret, created_by_user_id, manage_token_hash, via_edit_token,
                              password_key, creator_key)
        VALUES (${newId()}, ${doc.id}, ${req.url}, ${events}, ${req.secret ?? null}, ${userId}, ${manageTokenHash},
                ${viaEditToken}, ${passwordKey(current.passwordHash)}, ${creatorKey})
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
