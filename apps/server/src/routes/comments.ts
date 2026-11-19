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
  setResolved,
  toggleReaction,
  updateBody,
} from "../comments.ts";
import { docUrls, getPages, getVersion, loadPageHtml, type DocRow } from "../docs.ts";
import { HttpError, forbidden, invalid, notFound } from "../errors.ts";
import { docWithAccess, readJson, type AppEnv } from "../http.ts";
import { newId } from "../ids.ts";
import type { Services } from "../services.ts";

type ApiAnchorInput = NonNullable<ReturnType<typeof createCommentSchema.parse>["anchor"]>;

/** Validates an API-supplied anchor against the latest version and fills prefix/suffix/tag/text. */
async function validateAnchor(services: Services, doc: DocRow, input: ApiAnchorInput): Promise<Anchor> {
  const version = await getVersion(services.sql, doc.id, doc.currentVersion);
  if (!version) throw notFound("Version");
  const page = input.page ?? version.entry;
  const pages = await getPages(services.sql, doc.id, doc.currentVersion);
  if (!pages.some((p) => p.path === page)) {
    throw new HttpError(422, "anchor-not-found", `Page ${page} does not exist in version ${doc.currentVersion}`);
  }
  const html = await loadPageHtml(services, doc.id, doc.currentVersion, page);
  if (html === null) throw new HttpError(422, "anchor-not-found", `Page ${page} could not be loaded`);
  const anchor: Anchor = { ...input, page } as Anchor;
  const res = resolveAnchor(parsePage(html), anchor, true);
  if (!res.ok) throw new HttpError(422, res.reason === "ambiguous" ? "anchor-ambiguous" : "anchor-not-found", res.message);
  return res.anchor;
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
    if (req.parentId !== undefined) {
      if (req.anchor) throw invalid("A reply cannot have an anchor");
      const parent = await getStored(services.sql, doc.id, req.parentId);
      if (!parent) throw notFound("Parent comment");
      parentId = parent.parentId ?? parent.id; // threads are one level deep
    } else if (req.anchor) {
      anchor = await validateAnchor(services, doc, req.anchor);
    }

    const id = newId();
    await insertComment(services.sql, {
      id,
      docId: doc.id,
      parentId,
      body: req.body,
      author: req.author,
      anchor,
      version: doc.currentVersion,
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
    if (req.body === undefined && req.resolved === undefined) throw invalid("Nothing to change: send body and/or resolved");

    const events: WebhookEvent[] = [];
    if (req.body !== undefined) {
      if (!owner && req.author.id !== stored.authorId) throw forbidden("Only the author (or the edit token) can edit a comment");
      const current = await getComment(services.sql, doc.id, stored.id);
      if (current && current.body !== req.body) {
        await updateBody(services.sql, stored.id, req.body);
        events.push("comment.updated");
      }
    }
    if (req.resolved !== undefined) {
      if (stored.parentId !== null) throw invalid("Only thread roots can be resolved or reopened");
      if (req.resolved !== stored.resolved) {
        await setResolved(services.sql, stored.id, req.resolved, req.author.name);
        events.push(req.resolved ? "comment.resolved" : "comment.reopened");
      }
    }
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
    services.hub.broadcast(doc.id, { type: "comment.deleted", commentId: comment.id, parentId: comment.parentId });
    const thread = comment.parentId ? ((await getThread(services.sql, doc.id, comment.parentId)) ?? undefined) : undefined;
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
