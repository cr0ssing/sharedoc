/** Document endpoints: check, create, new version, settings, delete, meta, unlock, pages, source. */
import { Hono } from "hono";
import {
  HEADERS,
  LIMITS,
  WS_CLOSE,
  docSettingsSchema,
  editUrlFor,
  pagePathSchema,
  unlockRequestSchema,
  uploadRequestSchema,
  type CheckResponse,
  type DocMeta,
  type DocSource,
  type PageContent,
  type PolicyIssue,
  type UnlockResponse,
  type UploadFile,
  type UploadReceipt,
} from "@sharedoc/shared";
import { accessCookie, hashPassword, isOwner, signAccessToken, verifyPassword } from "../access.ts";
import { anchoredRoots, setAnchor } from "../comments.ts";
import type { Sql } from "../db.ts";
import {
  buildMeta,
  cachePage,
  deleteDoc,
  docTitle,
  docUrls,
  getDocForUpdate,
  getPages,
  getVersion,
  loadPageHtml,
  parseExpiresIn,
  updateDocColumns,
  type DocColumns,
  type DocRow,
} from "../docs.ts";
import { HttpError, notFound } from "../errors.ts";
import {
  accessFor,
  clientIp,
  docAsOwner,
  docWithAccess,
  loadDoc,
  parseVersion,
  readJson,
  type AppEnv,
} from "../http.ts";
import { newEditToken, newId, sha256Hex } from "../ids.ts";
import { reanchor } from "../anchors.ts";
import { prepareViewerHtml } from "../policy.ts";
import type { Services } from "../services.ts";
import { keys } from "../storage.ts";
import { processUpload, toPageInfo, type ProcessedUpload } from "../upload.ts";

export function rejectIssues(issues: PolicyIssue[]): never {
  if (issues.some((i) => i.code === "too-large" || i.code === "too-many-pages")) {
    throw new HttpError(
      413,
      "too-large",
      issues.find((i) => i.code === "too-large" || i.code === "too-many-pages")?.message ?? "Too large",
      issues,
    );
  }
  const summary = issues
    .slice(0, 3)
    .map((i) => `${i.path ? `${i.path}${i.line ? `:${i.line}` : ""}: ` : ""}${i.message}`)
    .join("; ");
  throw new HttpError(
    422,
    "policy-violation",
    `Upload rejected by the HTML policy: ${summary}${issues.length > 3 ? " …" : ""}`,
    issues,
  );
}

/** Writes the version's objects. Pages are cached only after the DB commit (`cachePages`). */
async function storeObjects(services: Services, docId: string, version: number, processed: ProcessedUpload) {
  await Promise.all(
    processed.pages.flatMap((p) => [
      services.storage.put(keys.page(docId, version, p.path), p.html, "text/html; charset=utf-8"),
      services.storage.put(
        keys.source(docId, version, p.path),
        p.source,
        p.kind === "markdown" ? "text/markdown; charset=utf-8" : "text/html; charset=utf-8",
      ),
    ]),
  );
}

function cachePages(docId: string, version: number, processed: ProcessedUpload) {
  for (const p of processed.pages) cachePage(docId, version, p.path, p.html);
}

/** Best effort: objects of a version whose DB transaction failed. */
async function discardObjects(services: Services, prefix: string) {
  try {
    await services.storage.deletePrefix(prefix);
  } catch (err) {
    console.error(`[sharedoc] failed to clean up objects under ${prefix}:`, (err as Error).message);
  }
}

/** Settings from an upload or PATCH body → the columns to write (password hashed here, outside any lock). */
async function settingsColumns(req: {
  title?: string | undefined;
  description?: string | undefined;
  password?: string | null | undefined;
  expiresIn?: string | undefined;
}): Promise<DocColumns> {
  const cols: DocColumns = {};
  if (req.title !== undefined) cols.title_override = req.title.trim() || null;
  if (req.description !== undefined) cols.description = req.description;
  if (req.password !== undefined)
    cols.password_hash = req.password === null ? null : await hashPassword(req.password);
  if (req.expiresIn !== undefined) cols.expires_at = parseExpiresIn(req.expiresIn);
  return cols;
}

async function insertVersion(sql: Sql, docId: string, version: number, processed: ProcessedUpload) {
  await sql`
    INSERT INTO doc_versions (doc_id, version, content_hash, total_bytes, entry)
    VALUES (${docId}, ${version}, ${processed.contentHash}, ${processed.totalBytes}, ${processed.entry ?? ""})`;
  for (const [i, p] of processed.pages.entries()) {
    await sql`
      INSERT INTO doc_pages (doc_id, version, path, position, kind, title, bytes)
      VALUES (${docId}, ${version}, ${p.path}, ${i}, ${p.kind}, ${p.title.slice(0, LIMITS.maxTitleLength)}, ${p.bytes})`;
  }
}

function receipt(
  services: Services,
  doc: Pick<DocRow, "id" | "passwordHash" | "expiresAt">,
  action: UploadReceipt["action"],
  version: number,
  processed: Pick<ProcessedUpload, "contentHash" | "totalBytes" | "pages">,
  /** The edit token the caller holds (created, or sent with the update): yields `editUrl`. */
  editToken: string,
): UploadReceipt {
  const urls = docUrls(services, doc.id);
  return {
    ok: true,
    action,
    id: doc.id,
    ...urls,
    editUrl: editUrlFor(urls.url, editToken),
    version,
    contentHash: processed.contentHash,
    totalBytes: processed.totalBytes,
    pages: processed.pages.map(toPageInfo),
    protected: doc.passwordHash !== null,
    expiresAt: doc.expiresAt?.toISOString() ?? null,
  };
}

export function docRoutes() {
  const app = new Hono<AppEnv>();

  app.post("/check", async (c) => {
    const req = await readJson(c, uploadRequestSchema);
    const processed = processUpload(req.files);
    const body: CheckResponse = {
      ok: processed.issues.length === 0,
      issues: processed.issues,
      pages: processed.pages.map(toPageInfo),
      totalBytes: processed.totalBytes,
      limits: { maxTotalBytes: LIMITS.maxTotalBytes, maxPages: LIMITS.maxPages },
    };
    return c.json(body);
  });

  app.post("/docs", async (c) => {
    const services = c.get("services");
    const req = await readJson(c, uploadRequestSchema);
    const expiresAt = parseExpiresIn(req.expiresIn);
    const processed = processUpload(req.files);
    if (processed.issues.length) rejectIssues(processed.issues);

    const id = newId();
    const editToken = newEditToken();
    const passwordHash = req.password ? await hashPassword(req.password) : null;
    const title = req.title?.trim() ? req.title.trim() : null;
    try {
      await storeObjects(services, id, 1, processed);
      await services.sql.begin(async (tx) => {
        await tx`
          INSERT INTO docs (id, edit_token_hash, password_hash, title_override, description, current_version, expires_at)
          VALUES (${id}, ${sha256Hex(editToken)}, ${passwordHash}, ${title}, ${req.description ?? ""}, 1, ${expiresAt})`;
        await insertVersion(tx as unknown as Sql, id, 1, processed);
      });
    } catch (err) {
      await discardObjects(services, keys.doc(id));
      throw err;
    }
    cachePages(id, 1, processed);
    const body: UploadReceipt = {
      ...receipt(services, { id, passwordHash, expiresAt }, "created", 1, processed, editToken),
      editToken,
    };
    return c.json(body, 201);
  });

  /**
   * New version (+ optional title/description/password/expiresIn) in ONE transaction that holds the
   * doc row lock: concurrent PUTs serialise, comment creation (FOR SHARE) cannot slip between the
   * version insert and the re-anchoring, and a doc protected in the same request is never
   * readable or announced unprotected. Realtime/webhook side effects run only after commit.
   */
  app.put("/docs/:id", async (c) => {
    const services = c.get("services");
    const existing = await docAsOwner(c, c.req.param("id"));
    const req = await readJson(c, uploadRequestSchema);
    const processed = processUpload(req.files);
    if (processed.issues.length) rejectIssues(processed.issues);
    const settings = await settingsColumns(req);

    const result = await services.sql.begin(async (tx) => {
      const sql = tx as unknown as Sql;
      const doc = await getDocForUpdate(sql, existing.id);
      if (!doc) throw notFound();
      const current = await getVersion(sql, doc.id, doc.currentVersion);
      if (current && current.contentHash === processed.contentHash) {
        const updated = (await updateDocColumns(sql, doc.id, settings)) ?? doc;
        return {
          doc: updated,
          version: doc.currentVersion,
          action: "unchanged" as const,
          comments: undefined,
        };
      }
      const version = doc.currentVersion + 1;
      try {
        await storeObjects(services, doc.id, version, processed);
        await insertVersion(sql, doc.id, version, processed);
        const updated = await updateDocColumns(sql, doc.id, { ...settings, current_version: version });
        if (!updated) throw notFound();
        const comments = await reanchorComments(sql, doc.id, processed);
        return { doc: updated, version, action: "updated" as const, comments };
      } catch (err) {
        // still holding the row lock, so no concurrent upload can own this version's objects
        await discardObjects(services, keys.version(doc.id, version));
        throw err;
      }
    });

    // docAsOwner verified the header, so it holds this doc's edit token.
    const editToken = c.req.header(HEADERS.editToken) as string;
    const body = receipt(services, result.doc, result.action, result.version, processed, editToken);
    if (result.comments) body.comments = result.comments;
    if (typeof req.password === "string") {
      // Connections were authorised without (or under another) password: everyone re-authenticates.
      services.hub.closeRoom(result.doc.id, WS_CLOSE.locked, "password changed");
    }
    if (result.action === "updated") {
      cachePages(result.doc.id, result.version, processed);
      services.hub.broadcast(result.doc.id, { type: "doc.updated", version: result.version });
      services.webhooks.dispatch({
        event: "doc.updated",
        docId: result.doc.id,
        docUrl: body.url,
        version: result.version,
      });
    }
    return c.json(body);
  });

  app.patch("/docs/:id", async (c) => {
    const services = c.get("services");
    const doc = await docAsOwner(c, c.req.param("id"));
    const req = await readJson(c, docSettingsSchema);
    // Only the columns present in the request are written (no stale read-modify-write).
    const updated = await updateDocColumns(services.sql, doc.id, await settingsColumns(req));
    if (!updated) throw notFound();
    if (typeof req.password === "string") {
      // Existing sessions were authorised under the old password: make everyone re-authenticate.
      services.hub.closeRoom(doc.id, WS_CLOSE.locked, "password changed");
    }
    return c.json(await buildMeta(services, await loadDoc(c, doc.id), true));
  });

  app.delete("/docs/:id", async (c) => {
    const doc = await docAsOwner(c, c.req.param("id"));
    await deleteDoc(c.get("services"), doc.id);
    return c.json({ ok: true as const, id: doc.id, deleted: true });
  });

  app.get("/docs/:id", async (c) => {
    const doc = await loadDoc(c, c.req.param("id"));
    const { access, owner } = await accessFor(c, doc);
    if (!access) {
      const body: DocMeta = { id: doc.id, locked: true, protected: true };
      return c.json(body);
    }
    const requested = parseVersion(c.req.query("version"));
    return c.json(await buildMeta(c.get("services"), doc, owner, requested));
  });

  app.post("/docs/:id/unlock", async (c) => {
    const services = c.get("services");
    const doc = await loadDoc(c, c.req.param("id"));
    if (!services.unlockLimiter.hit(`${clientIp(c)}|${doc.id}`)) {
      throw new HttpError(429, "rate-limited", "Too many unlock attempts; try again in a minute");
    }
    // The owner may unlock with the edit token alone (no body) — the WebSocket cannot carry that header,
    // so the viewer exchanges it for an access cookie/token here.
    if (!isOwner(doc, c.req.header(HEADERS.editToken))) {
      const { password } = await readJson(c, unlockRequestSchema);
      if (doc.passwordHash && !(await verifyPassword(password, doc.passwordHash))) {
        throw new HttpError(401, "wrong-password", "Wrong password");
      }
    }
    services.unlockLimiter.refund(`${clientIp(c)}|${doc.id}`); // only failed attempts count
    const token = signAccessToken(services.config.sessionSecret, doc.id, doc.passwordHash);
    c.header("Set-Cookie", accessCookie(doc.id, token, services.config.publicUrl.startsWith("https:")));
    const body: UnlockResponse = { ok: true, accessToken: token };
    return c.json(body);
  });

  app.get("/docs/:id/pages", async (c) => {
    const services = c.get("services");
    const { doc } = await docWithAccess(c, c.req.param("id"));
    const { version, entry } = await resolveVersion(services.sql, doc, parseVersion(c.req.query("version")));
    const path = c.req.query("path") || entry;
    if (!pagePathSchema.safeParse(path).success) throw notFound("Page");
    const pages = await getPages(services.sql, doc.id, version);
    const info = pages.find((p) => p.path === path);
    if (!info) throw notFound("Page");
    const html = await loadPageHtml(services, doc.id, version, info.path);
    if (html === null) throw notFound("Page");
    // The viewer renders this in a sandboxed iframe: the CSP <meta> enforces the same rules as /raw,
    // and the per-response marker right after it is where the viewer puts its bridge script.
    const body: PageContent = {
      path: info.path,
      kind: info.kind,
      title: info.title,
      version,
      ...prepareViewerHtml(html),
    };
    return c.json(body);
  });

  app.get("/docs/:id/source", async (c) => {
    const services = c.get("services");
    const { doc } = await docWithAccess(c, c.req.param("id"));
    const { version, entry } = await resolveVersion(services.sql, doc, parseVersion(c.req.query("version")));
    const pages = await getPages(services.sql, doc.id, version);
    const files: UploadFile[] = await Promise.all(
      pages.map(async (p) => ({
        path: p.path,
        content: (await services.storage.get(keys.source(doc.id, version, p.path))) ?? "",
      })),
    );
    const body: DocSource = { id: doc.id, version, title: docTitle(doc, pages, entry), files };
    return c.json(body);
  });

  return app;
}

export async function resolveVersion(
  sql: Sql,
  doc: DocRow,
  requested: number | undefined,
): Promise<{ version: number; entry: string }> {
  const version = requested ?? doc.currentVersion;
  const row = await getVersion(sql, doc.id, version);
  if (!row) throw new HttpError(404, "not-found", `Version ${version} not found`);
  return { version, entry: row.entry };
}

/** Re-anchors every anchored root comment against the freshly uploaded version (inside the publish transaction). */
async function reanchorComments(
  sql: Sql,
  docId: string,
  processed: ProcessedUpload,
): Promise<{ anchored: number; outdated: number }> {
  const roots = await anchoredRoots(sql, docId);
  const pages = new Map(processed.pages.map((p) => [p.path, p.html]));
  const results = reanchor(roots, pages);
  let anchored = 0;
  let outdated = 0;
  for (const r of results) {
    if (r.status === "anchored") anchored++;
    else outdated++;
    await setAnchor(sql, r.id, r.anchor, r.status);
  }
  return { anchored, outdated };
}
