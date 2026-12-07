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
import {
  accessCookie,
  hashPassword,
  isOwner,
  signAccessToken,
  signEditAccessToken,
  verifyPassword,
} from "../access.ts";
import { accountName, bearerToken } from "../accounts.ts";
import { anchoredRoots, setReanchored } from "../comments.ts";
import type { Sql } from "../db.ts";
import { getFolder, listCreatedDoc, markOwnChange, recordActivity, recordOpen } from "../doclist.ts";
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
import { HttpError, forbidden, invalid, loginRequired, notFound, restricted } from "../errors.ts";
import {
  accessFor,
  clientIp,
  docWithAccess,
  docWithRole,
  loadDoc,
  parseVersion,
  principalFor,
  readJson,
  requirePrincipal,
  type AppEnv,
} from "../http.ts";
import { newEditToken, newId, sha256Hex } from "../ids.ts";
import { reanchor } from "../anchors.ts";
import { prepareViewerHtml } from "../policy.ts";
import { raceHook } from "../racehooks.ts";
import { hasRole, isOwnerAccount, requireLockedRole, type DocAccess } from "../roles.ts";
import { memberIds } from "../sharing.ts";
import type { Services } from "../services.ts";
import { keys } from "../storage.ts";
import { processFiles, toPageInfo, type ProcessedUpload } from "../upload.ts";
import { removeUnverifiableWebhooks } from "../webhooks.ts";

const TOO_LARGE = new Set(["too-large", "too-many-pages", "pdf-too-large", "pdf-too-many-pages"]);

/** A PDF conversion that could not start: about the server, not the document. */
function rejectBusy(issues: PolicyIssue[]): void {
  const busy = issues.find((i) => i.code === "pdf-busy");
  if (busy) throw new HttpError(503, "busy", busy.message, issues);
}

export function rejectIssues(issues: PolicyIssue[]): never {
  rejectBusy(issues);
  const large = issues.find((i) => TOO_LARGE.has(i.code));
  if (large) throw new HttpError(413, "too-large", large.message, issues);
  const pdf = issues.find((i) => i.code.startsWith("pdf-"));
  if (pdf) throw new HttpError(422, "pdf-rejected", `The PDF was not accepted: ${pdf.message}`, issues);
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
      typeof p.source === "string"
        ? services.storage.put(
            keys.source(docId, version, p.path),
            p.source,
            p.kind === "markdown" ? "text/markdown; charset=utf-8" : "text/html; charset=utf-8",
          )
        : services.storage.putBytes(keys.source(docId, version, p.path), p.source, "application/pdf"),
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
  editToken: string | undefined,
  /** With login on: the caller's role and the doc's ownership and link mode. */
  roles?: { role: UploadReceipt["role"]; owned: boolean; linkMode: DocRow["linkMode"] },
): UploadReceipt {
  const urls = docUrls(services, doc.id);
  return {
    ok: true,
    action,
    id: doc.id,
    ...urls,
    ...(editToken ? { editUrl: editUrlFor(urls.url, editToken) } : {}),
    ...(roles && services.config.auth ? roles : {}),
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
    const processed = await processFiles(req.files);
    rejectBusy(processed.issues);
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
    const auth = services.config.auth;
    // A sent but invalid bearer token must not silently create an ownerless doc.
    const principal =
      auth && bearerToken(c.req.header("authorization")) !== null
        ? await requirePrincipal(c)
        : await principalFor(c);
    if (!principal && auth?.requireLoginForUpload)
      throw loginRequired("This instance requires a login to create documents");
    const req = await readJson(c, uploadRequestSchema);
    if (!principal && (req.folderId !== undefined || req.linkMode !== undefined))
      throw loginRequired("folderId and linkMode need a logged-in caller");
    if (req.linkMode === "restricted" && req.password !== undefined)
      throw invalid("A restricted doc cannot have a password: only the people it is shared with can open it");
    const folderId = req.folderId ?? null;
    if (principal && folderId && !(await getFolder(services.sql, principal.user.id, folderId)))
      throw notFound("Folder");
    const linkMode = req.linkMode ?? "link";
    const expiresAt = parseExpiresIn(req.expiresIn);
    const processed = await processFiles(req.files);
    if (processed.issues.length) rejectIssues(processed.issues);

    const id = newId();
    const editToken = newEditToken();
    const passwordHash = req.password ? await hashPassword(req.password) : null;
    const title = req.title?.trim() ? req.title.trim() : null;
    try {
      await storeObjects(services, id, 1, processed);
      await services.sql.begin(async (tx) => {
        await tx`
          INSERT INTO docs (id, edit_token_hash, password_hash, title_override, description, current_version, expires_at,
                            link_mode, last_activity_kind, last_activity_by)
          VALUES (${id}, ${sha256Hex(editToken)}, ${passwordHash}, ${title}, ${req.description ?? ""}, 1, ${expiresAt},
                  ${linkMode}, 'created', ${principal ? accountName(principal.user.name) : null})`;
        await insertVersion(tx as unknown as Sql, id, 1, processed);
        // Only an upload made while logged in creates an owner; anonymous docs stay ownerless forever.
        if (principal) {
          await tx`
            INSERT INTO doc_members (doc_id, user_id, role, granted_by)
            VALUES (${id}, ${principal.user.id}, 'owner', ${principal.user.id})`;
          await listCreatedDoc(tx as unknown as Sql, principal.user.id, id, folderId);
        }
      });
    } catch (err) {
      await discardObjects(services, keys.doc(id));
      throw err;
    }
    cachePages(id, 1, processed);
    const body: UploadReceipt = {
      ...receipt(services, { id, passwordHash, expiresAt }, "created", 1, processed, editToken, {
        role: "owner",
        owned: principal !== null,
        linkMode,
      }),
      editToken,
    };
    return c.json(body, 201);
  });

  /**
   * New version (+ optional title/description/password/expiresIn) in ONE transaction that holds the
   * doc row lock: concurrent PUTs serialise, comment creation (FOR SHARE) cannot slip between the
   * version insert and the re-anchoring, and a doc protected in the same request is never
   * readable or announced unprotected. The caller's role and the password rule are checked again
   * against the locked row (a grant removed or a switch to restricted while the body was uploading
   * wins). Realtime/webhook side effects run only after commit.
   */
  app.put("/docs/:id", async (c) => {
    const services = c.get("services");
    const { doc: existing, access } = await docWithRole(
      c,
      c.req.param("id"),
      "editor",
      "Uploading a new version",
    );
    const req = await readJson(c, uploadRequestSchema);
    // Password and expiry are owner settings, also when sent along with a new version.
    const need = req.password !== undefined || req.expiresIn !== undefined ? "owner" : "editor";
    const checkUpload = (doc: DocRow, now: DocAccess) => {
      if (need === "owner" && !hasRole(now, "owner"))
        throw forbidden("Setting the password or expiry needs the owner role");
      if (req.password !== undefined && doc.linkMode === "restricted")
        throw invalid("A restricted doc cannot have a password");
    };
    checkUpload(existing, access);
    const processed = await processFiles(req.files);
    if (processed.issues.length) rejectIssues(processed.issues);
    const settings = await settingsColumns(req);
    const actor = access.principal ? accountName(access.principal.user.name) : null;
    await raceHook("docs.put.beforeLock");

    const result = await services.sql.begin(async (tx) => {
      const sql = tx as unknown as Sql;
      const doc = await getDocForUpdate(sql, existing.id);
      if (!doc) throw notFound();
      const now = await requireLockedRole(sql, doc, existing, access, "editor", "Uploading a new version");
      checkUpload(doc, now);
      const current = await getVersion(sql, doc.id, doc.currentVersion);
      if (typeof req.password === "string") await removeUnverifiableWebhooks(sql, doc.id);
      if (current && current.contentHash === processed.contentHash) {
        const updated = (await updateDocColumns(sql, doc.id, settings)) ?? doc;
        return {
          doc: updated,
          version: doc.currentVersion,
          action: "unchanged" as const,
          comments: undefined,
          access: now,
        };
      }
      const version = doc.currentVersion + 1;
      try {
        await storeObjects(services, doc.id, version, processed);
        await insertVersion(sql, doc.id, version, processed);
        const updated = await updateDocColumns(sql, doc.id, { ...settings, current_version: version });
        if (!updated) throw notFound();
        await recordActivity(sql, doc.id, "version", actor);
        const comments = await reanchorComments(sql, doc.id, processed);
        // The uploader's own version is not news to them; anything they had not seen stays unread.
        if (access.principal)
          await markOwnChange(sql, access.principal.user.id, doc.id, {
            version: { before: doc.currentVersion, after: version },
          });
        return { doc: updated, version, action: "updated" as const, comments, access: now };
      } catch (err) {
        // still holding the row lock, so no concurrent upload can own this version's objects
        await discardObjects(services, keys.version(doc.id, version));
        throw err;
      }
    });

    // Members may upload without the edit token; the edit link is only echoed to a caller who sent it.
    const editToken = access.editToken ? c.req.header(HEADERS.editToken) : undefined;
    const body = receipt(services, result.doc, result.action, result.version, processed, editToken, {
      role: result.access.role ?? "editor",
      owned: result.access.owned,
      linkMode: result.doc.linkMode,
    });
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

  /**
   * Settings. Title and description need the editor role; password and expiry the owner role (the edit
   * token on an ownerless doc); the link mode an owner account. Everything is decided again and applied
   * in one transaction holding the doc row lock: the caller's role, the switch to restricted and the
   * password rule against the locked row (a concurrent settings change or removed grant wins), together
   * with what a change of access implies (webhooks whose creators can no longer be checked go).
   * Connections are closed after commit.
   */
  app.patch("/docs/:id", async (c) => {
    const services = c.get("services");
    const id = c.req.param("id");
    await loadDoc(c, id);
    const req = await readJson(c, docSettingsSchema);
    const need =
      req.password !== undefined || req.expiresIn !== undefined
        ? "owner"
        : req.title !== undefined || req.description !== undefined
          ? "editor"
          : "viewer";
    const { doc, access } = await docWithRole(c, id, need, "Changing these settings");
    const checkSettings = (cur: DocRow, now: DocAccess) => {
      if (req.linkMode !== undefined) {
        if (req.linkMode === "restricted" && !now.owned)
          throw new HttpError(409, "no-owner", "Only docs with an owner can be restricted");
        if (!isOwnerAccount(now)) throw forbidden("Only an owner account can change the link mode");
        if (req.linkMode === "restricted" && typeof req.password === "string")
          throw invalid(
            "A restricted doc cannot have a password: only the people it is shared with can open it",
          );
      }
      const target = req.linkMode ?? cur.linkMode;
      if (typeof req.password === "string" && target === "restricted")
        throw invalid("A restricted doc cannot have a password");
    };
    checkSettings(doc, access); // early answer; decided again under the lock
    const cols = await settingsColumns(req); // scrypt outside the lock
    if (req.linkMode !== undefined) cols.link_mode = req.linkMode;
    await raceHook("docs.patch.beforeLock");

    const result = await services.sql.begin(async (tx) => {
      const sql = tx as unknown as Sql;
      const locked = await getDocForUpdate(sql, doc.id);
      if (!locked) throw notFound();
      const now = await requireLockedRole(sql, locked, doc, access, need, "Changing these settings");
      checkSettings(locked, now);
      const toRestricted = req.linkMode === "restricted" && locked.linkMode !== "restricted";
      const row = await updateDocColumns(sql, doc.id, {
        ...cols,
        ...(toRestricted ? { password_hash: null } : {}),
      });
      if (toRestricted || typeof req.password === "string") await removeUnverifiableWebhooks(sql, doc.id);
      if (toRestricted) {
        // Non-members can no longer open it: it leaves their lists, and pending requests stay for owners.
        await sql`
          DELETE FROM user_docs ud WHERE ud.doc_id = ${doc.id} AND NOT EXISTS (
            SELECT 1 FROM doc_members m WHERE m.doc_id = ud.doc_id AND m.user_id = ud.user_id)`;
      }
      return { row, toRestricted, access: now };
    });
    const { row: updated, toRestricted } = result;
    if (!updated) throw notFound();
    if (typeof req.password === "string") {
      // Existing sessions were authorised under the old password: make everyone re-authenticate.
      services.hub.closeRoom(doc.id, WS_CLOSE.locked, "password changed");
    }
    if (toRestricted) {
      const members = await memberIds(services.sql, doc.id);
      services.hub.closeWhere(
        doc.id,
        (conn) => !conn.viaEditToken && !(conn.userId && members.has(conn.userId)),
        WS_CLOSE.restricted,
        "restricted",
      );
    }
    return c.json(await buildMeta(services, updated, result.access));
  });

  app.delete("/docs/:id", async (c) => {
    const { doc, access } = await docWithRole(c, c.req.param("id"), "owner", "Deleting the doc");
    await raceHook("docs.delete.beforeLock");
    // Checked again with the row locked: an owner removed meanwhile cannot delete.
    await deleteDoc(c.get("services"), doc.id, async (sql, current) => {
      await requireLockedRole(sql, current, doc, access, "owner", "Deleting the doc");
    });
    return c.json({ ok: true as const, id: doc.id, deleted: true });
  });

  app.get("/docs/:id", async (c) => {
    const services = c.get("services");
    const doc = await loadDoc(c, c.req.param("id"));
    const access = await accessFor(c, doc);
    if (!access.role) {
      if (access.denied === "restricted") {
        const principal = access.principal;
        const requested = principal
          ? (
              await services.sql`
                SELECT 1 FROM access_requests WHERE doc_id = ${doc.id} AND user_id = ${principal.user.id}`
            ).length > 0
          : false;
        const body: DocMeta = {
          id: doc.id,
          locked: true,
          protected: false,
          reason: "restricted",
          canRequestAccess: principal !== null,
          ...(principal ? { accessRequested: requested } : {}),
        };
        return c.json(body);
      }
      const body: DocMeta = {
        id: doc.id,
        locked: true,
        protected: true,
        ...(services.config.auth ? { reason: "password" as const } : {}),
      };
      return c.json(body);
    }
    const requested = parseVersion(c.req.query("version"));
    const meta = await buildMeta(services, doc, access, requested);
    // Opening the doc lists it for a logged-in caller and marks it as seen.
    if (access.principal) {
      await raceHook("docs.get.beforeRecordOpen");
      await recordOpen(services.sql, access.principal.user.id, doc);
    }
    return c.json(meta);
  });

  app.post("/docs/:id/unlock", async (c) => {
    const services = c.get("services");
    const doc = await loadDoc(c, c.req.param("id"));
    if (!services.unlockLimiter.hit(`${clientIp(c)}|${doc.id}`)) {
      throw new HttpError(429, "rate-limited", "Too many unlock attempts; try again in a minute");
    }
    const secure = services.config.publicUrl.startsWith("https:");
    // The edit token can be exchanged for an edit access token (no body): the browser's WebSocket and
    // raw links cannot carry the header, and the token opens the doc in both link modes, past the password.
    if (isOwner(doc, c.req.header(HEADERS.editToken))) {
      services.unlockLimiter.refund(`${clientIp(c)}|${doc.id}`);
      const token = signEditAccessToken(services.config.sessionSecret, doc.id, doc.editTokenHash);
      c.header("Set-Cookie", accessCookie(doc.id, token, secure));
      const body: UnlockResponse = { ok: true, accessToken: token };
      return c.json(body);
    }
    // Passwords gate link visitors only; a restricted doc has none and opens for members alone.
    if (doc.linkMode === "restricted") throw restricted();
    const { password } = await readJson(c, unlockRequestSchema);
    if (doc.passwordHash && !(await verifyPassword(password, doc.passwordHash))) {
      throw new HttpError(401, "wrong-password", "Wrong password");
    }
    services.unlockLimiter.refund(`${clientIp(c)}|${doc.id}`); // only failed attempts count
    const token = signAccessToken(services.config.sessionSecret, doc.id, doc.passwordHash);
    c.header("Set-Cookie", accessCookie(doc.id, token, secure));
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
      pages.map(async (p): Promise<UploadFile> => {
        const key = keys.source(doc.id, version, p.path);
        if (p.kind !== "pdf") return { path: p.path, content: (await services.storage.get(key)) ?? "" };
        const obj = await services.storage.getBytes(key);
        return { path: p.path, content: Buffer.from(obj?.body ?? []).toString("base64"), encoding: "base64" };
      }),
    );
    const body: DocSource = { id: doc.id, version, title: docTitle(doc, pages, entry), files };
    return c.json(body);
  });

  /**
   * One page's original file as uploaded (a PDF's bytes; HTML / Markdown text), for downloads. The
   * same access as the document; an attachment that is never rendered or sniffed, never cached.
   */
  app.get("/docs/:id/source/file", async (c) => {
    const services = c.get("services");
    const { doc } = await docWithAccess(c, c.req.param("id"));
    const { version, entry } = await resolveVersion(services.sql, doc, parseVersion(c.req.query("version")));
    const path = c.req.query("path") || entry;
    const info = (await getPages(services.sql, doc.id, version)).find((p) => p.path === path);
    if (!info) throw notFound("Page");
    const obj = await services.storage.getBytes(keys.source(doc.id, version, info.path));
    if (!obj) throw notFound("Page");
    const type =
      info.kind === "pdf"
        ? "application/pdf"
        : info.kind === "markdown"
          ? "text/markdown; charset=utf-8"
          : "text/plain; charset=utf-8";
    const name = info.path.split("/").pop() ?? info.path;
    return c.body(obj.body as Uint8Array<ArrayBuffer>, 200, {
      "Content-Type": type,
      "Content-Disposition": `attachment; filename="${name.replace(/[^\w.\- ]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "X-Sharedoc-Version": String(version),
      "Cache-Control": "no-store",
    });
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
    await setReanchored(sql, r.id, r.changed ? r.anchor : null, r.status);
  }
  return { anchored, outdated };
}
