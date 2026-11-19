/** Document endpoints: check, create, new version, settings, delete, meta, unlock, pages, source. */
import { Hono } from "hono";
import {
  LIMITS,
  WS_CLOSE,
  docSettingsSchema,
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
import { accessCookie, hashPassword, signAccessToken, verifyPassword } from "../access.ts";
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
import type { Services } from "../services.ts";
import { keys } from "../storage.ts";
import { processUpload, toPageInfo, type ProcessedUpload } from "../upload.ts";

export function rejectIssues(issues: PolicyIssue[]): never {
  if (issues.some((i) => i.code === "too-large" || i.code === "too-many-pages")) {
    throw new HttpError(413, "too-large", issues.find((i) => i.code === "too-large" || i.code === "too-many-pages")?.message ?? "Too large", issues);
  }
  const summary = issues
    .slice(0, 3)
    .map((i) => `${i.path ? `${i.path}${i.line ? `:${i.line}` : ""}: ` : ""}${i.message}`)
    .join("; ");
  throw new HttpError(422, "policy-violation", `Upload rejected by the HTML policy: ${summary}${issues.length > 3 ? " …" : ""}`, issues);
}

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
  for (const p of processed.pages) cachePage(docId, version, p.path, p.html);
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
): UploadReceipt {
  return {
    ok: true,
    action,
    id: doc.id,
    ...docUrls(services, doc.id),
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
    await storeObjects(services, id, 1, processed);
    const title = req.title?.trim() ? req.title.trim() : null;
    await services.sql.begin(async (tx) => {
      await tx`
        INSERT INTO docs (id, edit_token_hash, password_hash, title_override, description, current_version, expires_at)
        VALUES (${id}, ${sha256Hex(editToken)}, ${passwordHash}, ${title}, ${req.description ?? ""}, 1, ${expiresAt})`;
      await insertVersion(tx as unknown as Sql, id, 1, processed);
    });
    const body: UploadReceipt = { ...receipt(services, { id, passwordHash, expiresAt }, "created", 1, processed), editToken };
    return c.json(body, 201);
  });

  app.put("/docs/:id", async (c) => {
    const services = c.get("services");
    const existing = await docAsOwner(c, c.req.param("id"));
    const req = await readJson(c, uploadRequestSchema);
    const processed = processUpload(req.files);
    if (processed.issues.length) rejectIssues(processed.issues);

    const title = req.title === undefined ? undefined : req.title.trim() || null;
    const description = req.description;
    const result = await services.sql.begin(async (tx) => {
      const sql = tx as unknown as Sql;
      const doc = await getDocForUpdate(sql, existing.id);
      if (!doc) throw notFound();
      const current = await getVersion(sql, doc.id, doc.currentVersion);
      if (title !== undefined || description !== undefined) {
        await sql`
          UPDATE docs SET title_override = ${title === undefined ? doc.titleOverride : title},
                          description = ${description ?? doc.description}, updated_at = now()
          WHERE id = ${doc.id}`;
      }
      if (current && current.contentHash === processed.contentHash) {
        return { doc, version: doc.currentVersion, action: "unchanged" as const };
      }
      const version = doc.currentVersion + 1;
      await storeObjects(services, doc.id, version, processed);
      await insertVersion(sql, doc.id, version, processed);
      await sql`UPDATE docs SET current_version = ${version}, updated_at = now() WHERE id = ${doc.id}`;
      return { doc, version, action: "updated" as const };
    });

    const body = receipt(services, result.doc, result.action, result.version, processed);
    if (result.action === "updated") {
      body.comments = await reanchorComments(services, result.doc.id, processed);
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
    const title = req.title === undefined ? doc.titleOverride : req.title.trim() || null;
    const description = req.description ?? doc.description;
    const passwordHash =
      req.password === undefined ? doc.passwordHash : req.password === null ? null : await hashPassword(req.password);
    const expiresAt = req.expiresIn === undefined ? doc.expiresAt : parseExpiresIn(req.expiresIn);
    await services.sql`
      UPDATE docs SET title_override = ${title}, description = ${description}, password_hash = ${passwordHash},
                      expires_at = ${expiresAt}, updated_at = now()
      WHERE id = ${doc.id}`;
    if (typeof req.password === "string") {
      // Existing sessions were authorised under the old password: make everyone re-authenticate.
      services.hub.closeRoom(doc.id, WS_CLOSE.locked, "password changed");
    }
    const updated = await loadDoc(c, doc.id);
    return c.json(await buildMeta(services, updated, true));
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
    return c.json(await buildMeta(c.get("services"), doc, owner));
  });

  app.post("/docs/:id/unlock", async (c) => {
    const services = c.get("services");
    const doc = await loadDoc(c, c.req.param("id"));
    if (!services.unlockLimiter.hit(`${clientIp(c)}|${doc.id}`)) {
      throw new HttpError(429, "rate-limited", "Too many unlock attempts; try again in a minute");
    }
    const { password } = await readJson(c, unlockRequestSchema);
    if (doc.passwordHash && !(await verifyPassword(password, doc.passwordHash))) {
      throw new HttpError(401, "wrong-password", "Wrong password");
    }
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
    const body: PageContent = { path: info.path, kind: info.kind, title: info.title, version, html };
    return c.json(body);
  });

  app.get("/docs/:id/source", async (c) => {
    const services = c.get("services");
    const { doc } = await docWithAccess(c, c.req.param("id"));
    const { version, entry } = await resolveVersion(services.sql, doc, parseVersion(c.req.query("version")));
    const pages = await getPages(services.sql, doc.id, version);
    const files: UploadFile[] = await Promise.all(
      pages.map(async (p) => ({ path: p.path, content: (await services.storage.get(keys.source(doc.id, version, p.path))) ?? "" })),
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

/** Re-anchors every anchored root comment against the freshly uploaded version. */
async function reanchorComments(
  services: Services,
  docId: string,
  processed: ProcessedUpload,
): Promise<{ anchored: number; outdated: number }> {
  const roots = await anchoredRoots(services.sql, docId);
  const pages = new Map(processed.pages.map((p) => [p.path, p.html]));
  const results = reanchor(roots, pages);
  let anchored = 0;
  let outdated = 0;
  for (const r of results) {
    if (r.status === "anchored") anchored++;
    else outdated++;
    await setAnchor(services.sql, r.id, r.anchor, r.status);
  }
  return { anchored, outdated };
}

