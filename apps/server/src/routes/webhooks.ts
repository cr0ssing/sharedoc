/** Webhook management (edit token). */
import { Hono } from "hono";
import { LIMITS, createWebhookSchema, webhookEventSchema, type Webhook } from "@sharedoc/shared";
import { invalid, notFound } from "../errors.ts";
import { docAsOwner, readJson, type AppEnv } from "../http.ts";
import { newId } from "../ids.ts";
import { assertWebhookTarget, listWebhooks, toWebhook } from "../webhooks.ts";

export function webhookRoutes() {
  const app = new Hono<AppEnv>();

  /** → `Webhook[]` */
  app.get("/docs/:id/webhooks", async (c) => {
    const doc = await docAsOwner(c, c.req.param("id"));
    const hooks: Webhook[] = await listWebhooks(c.get("services").sql, doc.id);
    return c.json(hooks);
  });

  /** → `Webhook` (201) */
  app.post("/docs/:id/webhooks", async (c) => {
    const services = c.get("services");
    const doc = await docAsOwner(c, c.req.param("id"));
    const req = await readJson(c, createWebhookSchema);
    const [{ count }] = (await services.sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM webhooks WHERE doc_id = ${doc.id}`) as unknown as [
      { count: number },
    ];
    if (count >= LIMITS.maxWebhooksPerDoc)
      throw invalid(`At most ${LIMITS.maxWebhooksPerDoc} webhooks per document`);
    try {
      await assertWebhookTarget(req.url, services.config.allowPrivateWebhooks);
    } catch (err) {
      throw invalid(`Webhook URL rejected: ${(err as Error).message}`);
    }
    const events = [...new Set(req.events ?? webhookEventSchema.options)];
    const rows = await services.sql<Parameters<typeof toWebhook>[0][]>`
      INSERT INTO webhooks (id, doc_id, url, events, secret)
      VALUES (${newId()}, ${doc.id}, ${req.url}, ${events}, ${req.secret ?? null})
      RETURNING *`;
    const row = rows[0];
    if (!row) throw notFound("Webhook");
    return c.json(toWebhook(row), 201);
  });

  app.delete("/docs/:id/webhooks/:wid", async (c) => {
    const services = c.get("services");
    const doc = await docAsOwner(c, c.req.param("id"));
    const wid = c.req.param("wid");
    const res =
      await services.sql`DELETE FROM webhooks WHERE doc_id = ${doc.id} AND id = ${wid} RETURNING id`;
    if (res.length === 0) throw notFound("Webhook");
    return c.json({ ok: true as const, id: wid, deleted: true });
  });

  return app;
}
