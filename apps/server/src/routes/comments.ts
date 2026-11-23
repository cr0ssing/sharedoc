/** Comment endpoints: list, create (with anchor validation and snapshot pictures), edit/resolve, delete, reactions. */
import { Hono } from "hono";
import {
  LIMITS,
  createCommentSchema,
  reactionSchema,
  snapshotMetaSchema,
  updateCommentSchema,
  type Anchor,
  type AuthorKind,
  type Comment,
  type CommentListResponse,
  type SnapshotMeta,
  type WebhookEvent,
} from "@sharedoc/shared";
import type { z } from "zod";
import { RateLimiter } from "../access.ts";
import { accountName, type Principal } from "../accounts.ts";
import { parsePage, resolveAnchor } from "../anchors.ts";
import {
  commentByRequestId,
  declineSnapshot,
  deleteComment,
  getComment,
  getStored,
  getStoredSnapshot,
  getThread,
  insertComment,
  isOwnComment,
  isSingleEmoji,
  listThreads,
  toggleReaction,
  updateComment,
} from "../comments.ts";
import type { Sql } from "../db.ts";
import { markOwnChange } from "../doclist.ts";
import { docUrls, getPages, getVersion, loadPageHtml, queueDeletion, type DocRow } from "../docs.ts";
import { HttpError, forbidden, fromZod, invalid, notFound } from "../errors.ts";
import { clientIp, docWithAccess, readJson, type AppContext, type AppEnv } from "../http.ts";
import { newId } from "../ids.ts";
import { raceHook } from "../racehooks.ts";
import { requireLockedRole, type DocAccess } from "../roles.ts";
import type { Services } from "../services.ts";
import {
  SnapshotRefused,
  consumeUpload,
  discardUpload,
  encodeSnapshot,
  recordUpload,
  snapshotEtag,
  storedSnapshot,
  withinDocLimits,
  type SnapshotDrop,
  type StoredSnapshot,
} from "../snapshots.ts";
import { keys } from "../storage.ts";

type CreateRequest = z.output<typeof createCommentSchema>;

/** Snapshot uploads per uploader (account, else client address): pictures, not comments, are limited. */
const snapshotLimiters = new WeakMap<Services, RateLimiter>();
function snapshotLimiter(services: Services): RateLimiter {
  let l = snapshotLimiters.get(services);
  if (!l) snapshotLimiters.set(services, (l = new RateLimiter(60, 10 * 60_000)));
  return l;
}

/**
 * The create request: JSON, or multipart/form-data with the JSON in `comment`, the picture in
 * `snapshot` and its metadata in `snapshotMeta` (see `createCommentSchema`).
 */
async function readCreateRequest(
  c: AppContext,
): Promise<{ req: CreateRequest; upload: { bytes: Uint8Array; meta: SnapshotMeta } | null }> {
  const type = c.req.header("content-type") ?? "";
  if (!/^multipart\/form-data/i.test(type))
    return { req: await readJson(c, createCommentSchema), upload: null };
  let form: FormData;
  try {
    form = await c.req.formData();
  } catch {
    throw invalid("Request body must be valid multipart/form-data");
  }
  const json = form.get("comment");
  if (typeof json !== "string")
    throw invalid("The multipart field `comment` (the comment as JSON) is missing");
  let body: unknown;
  try {
    body = JSON.parse(json);
  } catch {
    throw invalid("The multipart field `comment` must be valid JSON");
  }
  const parsed = createCommentSchema.safeParse(body);
  if (!parsed.success) throw fromZod(parsed.error);
  const file = form.get("snapshot");
  if (file === null) return { req: parsed.data, upload: null };
  if (typeof file === "string") throw invalid("The multipart field `snapshot` must be a file");
  if (parsed.data.snapshot === "declined") throw invalid("A declined snapshot cannot come with a picture");
  let meta: SnapshotMeta = { source: "attached" };
  const rawMeta = form.get("snapshotMeta");
  if (typeof rawMeta === "string" && rawMeta.trim() !== "") {
    let m: unknown;
    try {
      m = JSON.parse(rawMeta);
    } catch {
      throw invalid("The multipart field `snapshotMeta` must be valid JSON");
    }
    const pm = snapshotMetaSchema.safeParse(m);
    if (!pm.success) throw fromZod(pm.error);
    meta = pm.data;
  }
  // over the upload limit: the comment still goes through, without its picture
  const bytes =
    file.size > LIMITS.maxSnapshotUploadBytes ? new Uint8Array(0) : new Uint8Array(await file.arrayBuffer());
  return { req: parsed.data, upload: { bytes, meta } };
}

/** The unique index on (doc_id, request_id) refused a second comment with the same retry key. */
function isDuplicateRequest(err: unknown): boolean {
  const e = err as { code?: string; constraint_name?: string; constraint?: string };
  return e?.code === "23505" && (e.constraint_name ?? e.constraint) === "comments_request_idx";
}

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

/**
 * The author as stored: identity comes from the request's account, never from the body. A browser
 * session writes under the account name as a human; a bearer token (CLI, API token) keeps the agent's
 * own name and kind and is linked to the account it acts for. Guests stay as they are.
 */
function effectiveAuthor(
  author: { id: string; name: string; kind: AuthorKind },
  principal: Principal | null,
): { author: { id: string; name: string; kind: AuthorKind }; userId: string | null } {
  if (!principal) return { author, userId: null };
  if (principal.tokenKind === "session")
    return {
      author: { id: author.id, name: accountName(principal.user.name), kind: "human" },
      userId: principal.user.id,
    };
  return { author, userId: principal.user.id };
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

/** Moderating someone else's comment needs the owner role, checked again with the doc row locked. */
const stillOwner = (authorized: DocRow, access: DocAccess) => async (sql: Sql, current: DocRow) => {
  await requireLockedRole(sql, current, authorized, access, "owner", "Moderating other people's comments");
};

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
    const { doc, access } = await docWithAccess(c, c.req.param("id"));
    const { req, upload } = await readCreateRequest(c);
    const { author, userId } = effectiveAuthor(req.author, access.principal);

    // a retry of a request that already went through: answer with what it created
    if (req.requestId) {
      const done = await commentByRequestId(services.sql, doc.id, req.requestId);
      const existing = done && (await getComment(services.sql, doc.id, done));
      if (existing) return c.json(existing, 200);
    }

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
    const areaRoot = parentId === null && (anchor?.type === "region" || anchor?.type === "drawing");
    if (req.snapshot === "declined" && !areaRoot)
      throw invalid("Only a region or drawing comment can decline a snapshot");

    const id = newId();
    // The picture: checked, re-encoded and written before the comment row; named by the row only if the
    // commit below consumes its upload record. Whatever goes wrong costs the picture, never the comment.
    let picture: { key: string; jpeg: Buffer; pixelWidth: number; pixelHeight: number } | null = null;
    let drop: SnapshotDrop | null = null;
    if (upload && !areaRoot) drop = "not-applicable";
    else if (upload) {
      try {
        if (!snapshotLimiter(services).hit(userId ?? `ip:${clientIp(c)}`))
          throw new SnapshotRefused("rate-limited");
        const encoded = await encodeSnapshot(upload.bytes);
        const key = keys.snapshot(doc.id, id, newId());
        await recordUpload(services.sql, key, doc.id);
        picture = { key, ...encoded };
        await services.storage.putBytes(key, encoded.jpeg, "image/jpeg");
      } catch (err) {
        drop = err instanceof SnapshotRefused ? err.reason : "storage";
        if (!(err instanceof SnapshotRefused))
          console.warn(`[sharedoc] snapshot of comment ${id} not stored:`, (err as Error).message);
        if (picture) await discardUpload(services, picture.key).catch(() => {});
        picture = null;
      }
    }

    let committed = false;
    try {
      await services.sql.begin(async (tx) => {
        const sql = tx as unknown as Sql;
        committed = false;
        // The row lock conflicts with the FOR UPDATE a new version takes: the comment is inserted either
        // before a publish (and then re-anchored by it) or after it (validated against the new version).
        // NO KEY UPDATE rather than SHARE because the insert also updates the doc's last activity.
        const rows = await sql<{ current_version: number; last_comment_seq: string | number | null }[]>`
          SELECT current_version, last_comment_seq FROM docs WHERE id = ${doc.id} FOR NO KEY UPDATE`;
        const row = rows[0];
        if (!row) throw notFound();
        if (req.version !== undefined) assertLatest(req.version, row.current_version);
        if (req.anchor && row.current_version !== validatedAt) {
          validatedAt = row.current_version;
          anchor = await validateAnchor(services, sql, doc.id, validatedAt, req.anchor);
        }
        let stored: StoredSnapshot | null = null;
        if (picture && upload && anchor) {
          if (!(await withinDocLimits(services, sql, doc.id, picture.jpeg.byteLength))) drop = "doc-limit";
          else if (!(await consumeUpload(sql, picture.key))) drop = "expired";
          else
            stored = storedSnapshot(
              upload.meta,
              { ...picture, bytes: picture.jpeg.byteLength },
              { by: author.name, version: row.current_version, page: anchor.page },
            );
        }
        const seq = await insertComment(sql, {
          id,
          docId: doc.id,
          parentId,
          body: req.body,
          author,
          authorUserId: userId,
          anchor,
          version: row.current_version,
          requestId: req.requestId ?? null,
          snapshotState: stored ? "present" : req.snapshot === "declined" ? "declined" : "none",
          snapshot: stored,
        });
        committed = stored !== null;
        // The author's own comment is not news to them; comments they had not seen yet stay unread.
        if (userId)
          await markOwnChange(sql, userId, doc.id, {
            commentSeq: { before: Number(row.last_comment_seq ?? 0), after: seq },
          });
      });
    } catch (err) {
      if (picture) await discardUpload(services, picture.key).catch(() => {});
      // the same retry key won a race against this request: answer with its comment
      if (req.requestId && isDuplicateRequest(err)) {
        const done = await commentByRequestId(services.sql, doc.id, req.requestId);
        const existing = done && (await getComment(services.sql, doc.id, done));
        if (existing) return c.json(existing, 200);
      }
      throw err;
    }
    if (picture && !committed) await discardUpload(services, picture.key).catch(() => {});
    const comment = await getComment(services.sql, doc.id, id);
    if (!comment) throw notFound("Comment");
    await notify(services, doc, "comment.created", comment, "comment.created");
    if (upload)
      c.header("x-sharedoc-snapshot", committed ? "stored" : `dropped; reason=${drop ?? "storage"}`);
    return c.json(comment, 201);
  });

  /** The picture of a root comment, with the document's read access checked on every request. */
  app.get("/docs/:id/comments/:cid/snapshot", async (c) => {
    const services = c.get("services");
    const { doc } = await docWithAccess(c, c.req.param("id"));
    const found = await getStoredSnapshot(services.sql, doc.id, c.req.param("cid"));
    const stored = found?.state === "present" ? found.snapshot : null;
    if (!stored) throw notFound("Snapshot");
    const etag = snapshotEtag(stored);
    // revalidated on every use, so a revoked access or a deleted picture takes effect at once
    const headers: Record<string, string> = {
      "Cache-Control": "private, no-cache",
      ETag: etag,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Content-Disposition": "inline",
    };
    if (c.req.header("if-none-match") === etag) return c.body(null, 304, headers);
    const obj = await services.storage.getBytes(stored.key);
    if (!obj) throw notFound("Snapshot");
    return c.body(obj.body as Uint8Array<ArrayBuffer>, 200, { ...headers, "Content-Type": "image/jpeg" });
  });

  /**
   * Removes a root comment's picture for good (`declined`: no picture is attached afterwards). The
   * author, or an owner (moderation, checked again with the doc row locked).
   */
  app.delete("/docs/:id/comments/:cid/snapshot", async (c) => {
    const services = c.get("services");
    const { doc, owner, access } = await docWithAccess(c, c.req.param("id"));
    const stored = await getStored(services.sql, doc.id, c.req.param("cid"));
    if (!stored || stored.parentId !== null) throw notFound("Comment");
    const caller = { userId: access.principal?.user.id ?? null, clientId: c.req.query("authorId") };
    const moderating = !isOwnComment(stored, caller);
    if (moderating && !owner)
      throw forbidden("Only the author (?authorId=, or their account) or an owner can remove a snapshot");
    const done = await declineSnapshot(
      services.sql,
      doc.id,
      stored.id,
      moderating ? stillOwner(doc, access) : undefined,
    );
    if (!done) throw notFound("Comment");
    if (done.snapshotKey) await queueDeletion(services, done.snapshotKey).catch(() => {});
    const comment = await getComment(services.sql, doc.id, stored.id);
    if (!comment) throw notFound("Comment");
    await notify(services, doc, "comment.updated", comment, "comment.updated");
    return c.json(comment);
  });

  app.patch("/docs/:id/comments/:cid", async (c) => {
    const services = c.get("services");
    const { doc, owner, access } = await docWithAccess(c, c.req.param("id"));
    const req = await readJson(c, updateCommentSchema);
    const { author, userId } = effectiveAuthor(req.author, access.principal);
    const stored = await getStored(services.sql, doc.id, c.req.param("cid"));
    if (!stored) throw notFound("Comment");
    if (req.body === undefined && req.resolved === undefined)
      throw invalid("Nothing to change: send body and/or resolved");

    // Validate the whole mutation before writing anything, then apply it atomically.
    // Moderation is the owner role (owner accounts; the edit token on an ownerless doc), never editors.
    const moderating = req.body !== undefined && !isOwnComment(stored, { userId, clientId: req.author.id });
    if (moderating && !owner) {
      throw forbidden("Only the author (or an owner) can edit a comment");
    }
    if (req.resolved !== undefined && stored.parentId !== null) {
      throw invalid("Only thread roots can be resolved or reopened");
    }
    await raceHook("comments.update.beforeLock");
    const events: WebhookEvent[] | null = await updateComment(
      services.sql,
      doc.id,
      stored.id,
      { body: req.body, resolved: req.resolved, by: author.name },
      moderating ? stillOwner(doc, access) : undefined,
    );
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
    const { doc, owner, access } = await docWithAccess(c, c.req.param("id"));
    const stored = await getStored(services.sql, doc.id, c.req.param("cid"));
    const comment = stored && (await getComment(services.sql, doc.id, stored.id));
    if (!stored || !comment) throw notFound("Comment");
    const caller = { userId: access.principal?.user.id ?? null, clientId: c.req.query("authorId") };
    const moderating = !isOwnComment(stored, caller);
    if (moderating && !owner) {
      throw forbidden("Only the author (?authorId=, or their account) or an owner can delete a comment");
    }
    await raceHook("comments.delete.beforeLock");
    const deleted = await deleteComment(
      services.sql,
      doc.id,
      comment.id,
      moderating ? stillOwner(doc, access) : undefined,
    );
    if (!deleted) throw notFound("Comment");
    if (deleted.snapshotKey) await queueDeletion(services, deleted.snapshotKey).catch(() => {});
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
    const { doc, access } = await docWithAccess(c, c.req.param("id"));
    const req = await readJson(c, reactionSchema);
    const { author, userId } = effectiveAuthor(req.author, access.principal);
    if (!isSingleEmoji(req.emoji)) throw invalid("emoji must be a single emoji");
    const stored = await getStored(services.sql, doc.id, c.req.param("cid"));
    if (!stored) throw notFound("Comment");
    await toggleReaction(services.sql, stored.id, req.emoji, author, userId);
    const comment = await getComment(services.sql, doc.id, stored.id);
    if (!comment) throw notFound("Comment");
    await notify(services, doc, "reaction.changed", comment, "comment.updated");
    return c.json(comment);
  });

  return app;
}
