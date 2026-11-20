/** Comment endpoints: list, create (with anchor validation), edit/resolve, delete, reactions. */
import { Hono } from "hono";
import {
  createCommentSchema,
  reactionSchema,
  updateCommentSchema,
  type Anchor,
  type Comment,
  type CommentListResponse,
  type WebhookEvent,
} from "@sharedoc/shared";
import { parsePage, resolveAnchor } from "../anchors.ts";
import {
  deleteComment,
  getComment,
  getStored,
  getThread,
  insertComment,
  isSingleEmoji,
  listThreads,
  toggleReaction,
  updateComment,
} from "../comments.ts";
import type { Sql } from "../db.ts";
import { docUrls, getPages, getVersion, loadPageHtml, type DocRow } from "../docs.ts";
import { HttpError, forbidden, invalid, notFound } from "../errors.ts";
import { docWithAccess, readJson, type AppEnv } from "../http.ts";
import { newId } from "../ids.ts";
import type { Services } from "../services.ts";

type ApiAnchorInput = NonNullable<ReturnType<typeof createCommentSchema.parse>["anchor"]>;

/** Validates an API-supplied anchor against `version` and fills prefix/suffix/tag/text. */
async function validateAnchor(
  services: Services,
  sql: Sql,
  docId: string,
  versionNo: number,
  input: ApiAnchorInput,
): Promise<Anchor> {
  const version = await getVersion(sql, docId, versionNo);
  if (!version) throw notFound("Version");
  const page = input.page ?? version.entry;
  const pages = await getPages(sql, docId, versionNo);
  if (!pages.some((p) => p.path === page)) {
    throw new HttpError(422, "anchor-not-found", `Page ${page} does not exist in version ${versionNo}`);
  }
  const html = await loadPageHtml(services, docId, versionNo, page);
  if (html === null) throw new HttpError(422, "anchor-not-found", `Page ${page} could not be loaded`);
  const anchor: Anchor = { ...input, page } as Anchor;
  const res = resolveAnchor(parsePage(html), anchor, true);
  if (!res.ok)
    throw new HttpError(
      422,
      res.reason === "ambiguous" ? "anchor-ambiguous" : "anchor-not-found",
      res.message,
    );
  return res.anchor;
}

/** The client chose its anchor on `viewing`; a newer version has been published since → 409. */
function assertLatest(viewing: number, latest: number) {
  if (viewing !== latest)
    throw new HttpError(
      409,
      "stale-version",
      `You are viewing version ${viewing}, but version ${latest} is the latest. Reload and select the text or element again.`,
    );
}

/** Room broadcast + webhooks for a comment mutation. */
async function notify(
  services: Services,
  doc: DocRow,
  event: WebhookEvent,
  comment: Comment,
  ws: "comment.created" | "comment.updated",
) {
  services.hub.broadcast(doc.id, { type: ws, comment });
  const rootId = comment.parentId ?? comment.id;
  const thread = (await getThread(services.sql, doc.id, rootId)) ?? undefined;
  services.webhooks.dispatch({
    event,
    docId: doc.id,
    docUrl: docUrls(services, doc.id).url,
    version: doc.currentVersion,
    comment,
    ...(thread ? { thread } : {}),
  });
}

export function commentRoutes() {
  const app = new Hono<AppEnv>();

  app.get("/docs/:id/comments", async (c) => {
    const services = c.get("services");
    const { doc } = await docWithAccess(c, c.req.param("id"));
    const status = c.req.query("status") ?? "all";
    if (status !== "open" && status !== "resolved" && status !== "all") {
      throw invalid("status must be open, resolved or all");
    }
    const page = c.req.query("page") || undefined;
    const threads = await listThreads(services.sql, doc.id, { status, page });
    const body: CommentListResponse = { docId: doc.id, version: doc.currentVersion, threads };
    return c.json(body);
  });

  app.post("/docs/:id/comments", async (c) => {
    const services = c.get("services");
    const { doc } = await docWithAccess(c, c.req.param("id"));
    const req = await readJson(c, createCommentSchema);

    let parentId: string | null = null;
    let anchor: Anchor | null = null;
    let validatedAt = doc.currentVersion;
    if (req.version !== undefined) assertLatest(req.version, doc.currentVersion);
    if (req.parentId !== undefined) {
      if (req.anchor) throw invalid("A reply cannot have an anchor");
      const parent = await getStored(services.sql, doc.id, req.parentId);
      if (!parent) throw notFound("Parent comment");
      parentId = parent.parentId ?? parent.id; // threads are one level deep
    } else if (req.anchor) {
      // Validate outside the lock first (page fetch + parse); re-validated below if a new version won the race.
      anchor = await validateAnchor(services, services.sql, doc.id, doc.currentVersion, req.anchor);
    }

    const id = newId();
    await services.sql.begin(async (tx) => {
      const sql = tx as unknown as Sql;
      // FOR SHARE conflicts with the FOR UPDATE a new version takes: the comment is inserted either
      // before a publish (and then re-anchored by it) or after it (validated against the new version).
      const rows = await sql<{ current_version: number }[]>`
        SELECT current_version FROM docs WHERE id = ${doc.id} FOR SHARE`;
      const row = rows[0];
      if (!row) throw notFound();
      if (req.version !== undefined) assertLatest(req.version, row.current_version);
      if (req.anchor && row.current_version !== validatedAt) {
        validatedAt = row.current_version;
        anchor = await validateAnchor(services, sql, doc.id, validatedAt, req.anchor);
      }
      await insertComment(sql, {
        id,
        docId: doc.id,
        parentId,
        body: req.body,
        author: req.author,
        anchor,
        version: row.current_version,
      });
    });
    const comment = await getComment(services.sql, doc.id, id);
    if (!comment) throw notFound("Comment");
    await notify(services, doc, "comment.created", comment, "comment.created");
    return c.json(comment, 201);
  });

  app.patch("/docs/:id/comments/:cid", async (c) => {
    const services = c.get("services");
    const { doc, owner } = await docWithAccess(c, c.req.param("id"));
    const req = await readJson(c, updateCommentSchema);
    const stored = await getStored(services.sql, doc.id, c.req.param("cid"));
    if (!stored) throw notFound("Comment");
    if (req.body === undefined && req.resolved === undefined)
      throw invalid("Nothing to change: send body and/or resolved");

    // Validate the whole mutation before writing anything, then apply it atomically.
    if (req.body !== undefined && !owner && req.author.id !== stored.authorId) {
      throw forbidden("Only the author (or the edit token) can edit a comment");
    }
    if (req.resolved !== undefined && stored.parentId !== null) {
      throw invalid("Only thread roots can be resolved or reopened");
    }
    const events: WebhookEvent[] | null = await updateComment(services.sql, doc.id, stored.id, {
      body: req.body,
      resolved: req.resolved,
      by: req.author.name,
    });
    if (!events) throw notFound("Comment");
    const comment = await getComment(services.sql, doc.id, stored.id);
    if (!comment) throw notFound("Comment");
    if (events.length) {
      services.hub.broadcast(doc.id, { type: "comment.updated", comment });
      const thread = (await getThread(services.sql, doc.id, comment.parentId ?? comment.id)) ?? undefined;
      for (const event of events) {
        services.webhooks.dispatch({
          event,
          docId: doc.id,
          docUrl: docUrls(services, doc.id).url,
          version: doc.currentVersion,
          comment,
          ...(thread ? { thread } : {}),
        });
      }
    }
    return c.json(comment);
  });

  app.delete("/docs/:id/comments/:cid", async (c) => {
    const services = c.get("services");
    const { doc, owner } = await docWithAccess(c, c.req.param("id"));
    const comment = await getComment(services.sql, doc.id, c.req.param("cid"));
    if (!comment) throw notFound("Comment");
    const authorId = c.req.query("authorId");
    if (!owner && (!authorId || authorId !== comment.author.id)) {
      throw forbidden("Only the author (?authorId=) or the edit token can delete a comment");
    }
    await deleteComment(services.sql, comment.id);
    services.hub.broadcast(doc.id, {
      type: "comment.deleted",
      commentId: comment.id,
      parentId: comment.parentId,
    });
    const thread = comment.parentId
      ? ((await getThread(services.sql, doc.id, comment.parentId)) ?? undefined)
      : undefined;
    services.webhooks.dispatch({
      event: "comment.deleted",
      docId: doc.id,
      docUrl: docUrls(services, doc.id).url,
      version: doc.currentVersion,
      comment,
      ...(thread ? { thread } : {}),
    });
    return c.json({ ok: true as const, id: comment.id, deleted: true });
  });

  app.post("/docs/:id/comments/:cid/reactions", async (c) => {
    const services = c.get("services");
    const { doc } = await docWithAccess(c, c.req.param("id"));
    const req = await readJson(c, reactionSchema);
    if (!isSingleEmoji(req.emoji)) throw invalid("emoji must be a single emoji");
    const stored = await getStored(services.sql, doc.id, c.req.param("cid"));
    if (!stored) throw notFound("Comment");
    await toggleReaction(services.sql, stored.id, req.emoji, req.author);
    const comment = await getComment(services.sql, doc.id, stored.id);
    if (!comment) throw notFound("Comment");
    await notify(services, doc, "reaction.changed", comment, "comment.updated");
    return c.json(comment);
  });

  return app;
}
