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
  type PageInfo,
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
import { listCreatedDoc, markOwnChange, recordActivity, recordOpen } from "../doclist.ts";
import { folderRoleAt, type FolderCaller } from "../folderContents.ts";
import { folderCredentials, reverifyFolderCredentials } from "../folderLinks.ts";
import { needRole } from "../folderOps.ts";
import { loadFolderState, lockFolderChain } from "../folderSharing.ts";
import {
  buildMeta,
  cachePage,
  deleteDoc,
  docTitle,
  docUrls,
  getDocForUpdate,
  getPages,
  getVersion,
  loadPage,
  parseExpiresIn,
  pdfPagePath,
  updateDocColumns,
  type DocColumns,
  type DocRow,
} from "../docs.ts";
import { HttpError, forbidden, invalid, loginRequired, notFound, restricted } from "../errors.ts";
import {
  accessFor,
  accessRequestOf,
  clientIp,
  docWithAccess,
  docWithRole,
  loadDoc,
  parseVersion,
  principalFor,
  readJson,
  requirePrincipal,
  type AppContext,
  type AppEnv,
} from "../http.ts";
import { newEditToken, newId, sha256Hex } from "../ids.ts";
import { reanchor } from "../anchors.ts";
import { decodeImages, encodeImages, shiftImages, spliceJsonString } from "../pdf/images.ts";
import { prepareViewerHtml } from "../policy.ts";
import { raceHook } from "../racehooks.ts";
import {
  folderOwnerForbidden,
  hasRole,
  isIndependentOwner,
  isOwnerAccount,
  requireLockedRole,
  type DocAccess,
} from "../roles.ts";
import { memberIds } from "../sharing.ts";
import type { Services } from "../services.ts";
import { keys } from "../storage.ts";
import {
  pdfHash,
  prepareUpload,
  processPrepared,
  toPageInfo,
  withPdfPath,
  type PreparedUpload,
  type ProcessOptions,
  type ProcessedUpload,
} from "../upload.ts";
import { removeUnverifiableWebhooks } from "../webhooks.ts";

const TOO_LARGE = new Set(["too-large", "too-many-pages", "pdf-too-large", "pdf-too-many-pages"]);

/**
 * A conversion refused for something other than the document (load, rate, time, a client that went
 * away, a converter that failed to start or misbehaved): retryable statuses, never the 422 of a
 * refusal that would come out the same again.
 */
export function transientError(issue: PolicyIssue, issues: PolicyIssue[] = [issue]): HttpError | null {
  switch (issue.code) {
    case "pdf-busy":
    case "pdf-cancelled":
      return new HttpError(503, "busy", issue.message, issues);
    case "pdf-timeout":
      return new HttpError(503, "pdf-timeout", issue.message, issues);
    // the converter could not start or broke its protocol: a fault of the service, not of the PDF
    case "pdf-unavailable":
    case "pdf-bad-output":
      return new HttpError(503, "pdf-unavailable", issue.message, issues);
    case "pdf-rate-limited":
      return new HttpError(429, "rate-limited", issue.message, issues);
    default:
      return null;
  }
}

function rejectTransient(issues: PolicyIssue[]): void {
  for (const i of issues) {
    const err = transientError(i, issues);
    if (err) throw err;
  }
}

export function rejectIssues(issues: PolicyIssue[]): never {
  rejectTransient(issues);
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

/**
 * Writes the version's objects: page HTML, a converted PDF's pictures (apart from its HTML) and the
 * original. Returns the picture objects by page path, for the cache. Pages are cached only after the
 * DB commit (`cachePages`).
 *
 * Returns or throws only once every write has settled: a failed write must not leave a sibling in
 * flight that lands after the cleanup, or over the objects of a retry that reuses the version number.
 */
async function storeObjects(
  services: Services,
  docId: string,
  version: number,
  processed: ProcessedUpload,
): Promise<Map<string, Buffer>> {
  const pictures = new Map<string, Buffer>();
  for (const p of processed.pages)
    if (p.images) pictures.set(p.path, encodeImages(p.html, p.images.head, p.images.inserts));
  const settled = await Promise.allSettled(
    processed.pages.flatMap((p) => [
      services.storage.put(keys.page(docId, version, p.path), p.html, "text/html; charset=utf-8"),
      ...(pictures.has(p.path)
        ? [
            services.storage.putBytes(
              keys.pdfImages(docId, version, p.path),
              pictures.get(p.path)!,
              "application/octet-stream",
            ),
          ]
        : []),
      typeof p.source === "string"
        ? services.storage.put(
            keys.source(docId, version, p.path),
            p.source,
            p.kind === "markdown" ? "text/markdown; charset=utf-8" : "text/html; charset=utf-8",
          )
        : services.storage.putBytes(keys.source(docId, version, p.path), p.source, "application/pdf"),
    ]),
  );
  const failed = settled.find((r) => r.status === "rejected");
  if (failed) throw failed.reason;
  return pictures;
}

function cachePages(
  docId: string,
  version: number,
  processed: ProcessedUpload,
  pictures: Map<string, Buffer>,
) {
  for (const p of processed.pages) {
    const raw = pictures.get(p.path);
    cachePage(docId, version, p.path, p.html, raw ? decodeImages(raw, p.html) : undefined);
  }
}

/** Conversion options of this request: its ticket (large bodies), client address and signal. */
function convertOptions(c: AppContext): ProcessOptions {
  return {
    converter: c.get("services").converter,
    ticket: c.get("pdfTicket"),
    address: clientIp(c),
    signal: c.req.raw.signal,
  };
}

/**
 * The upload body. A request holding a conversion ticket (a large body, admitted before it was read)
 * gets a deadline for sending it; past it the connection is closed (app.ts releases the ticket).
 */
function readUpload(c: AppContext) {
  const deadline = c.get("pdfTicket") ? c.get("services").converter.options.bodyDeadlineMs : undefined;
  return readJson(c, uploadRequestSchema, deadline);
}

const isPdfFile = (f: UploadFile) => f.encoding === "base64" || /\.pdf$/i.test(f.path);

/**
 * A small upload that holds a PDF takes its conversion ticket here, right after the JSON was parsed
 * and before the PDF is decoded or hashed: a caller over the rate limit costs no more than the parse.
 * (A large body took its ticket before it was read, in app.ts, which releases either.) From here on
 * the ticket counts as used: decoding and hashing are work done, so its rate-limit hit is not given
 * back, even when the PDF is then refused or found unchanged without a conversion.
 */
function admitPdf(c: AppContext, files: UploadFile[]): void {
  if (!files.some(isPdfFile)) return;
  let ticket = c.get("pdfTicket");
  if (!ticket) {
    const reserved = c.get("services").converter.reserve(clientIp(c), files.find(isPdfFile)!.path);
    if (!reserved.ok)
      throw transientError(reserved.issue) ?? new HttpError(503, "busy", reserved.issue.message);
    ticket = reserved.ticket;
    c.set("pdfTicket", ticket);
  }
  ticket.used = true;
}

/**
 * Best effort, after a failed publish (every write of it settled, see `storeObjects`): the objects
 * under `prefix`, unless the row they belong to exists after all — a commit that failed on the way
 * back but went through, or another upload that published the same version number meanwhile. Decided
 * under the doc's row lock, so no upload can publish that version while its objects are deleted. When
 * the database cannot be asked, `unverifiable` decides: a new doc's objects go (its id is fresh, nobody
 * else writes there), a new version's stay. What is left behind is harmless (pages are found through
 * their rows, and a picture object is only used with the exact HTML it was made for) and goes with the
 * document's prefix.
 */
async function discardUnpublished(
  services: Services,
  docId: string,
  version: number,
  prefix: string,
  unverifiable: "delete" | "keep",
) {
  const remove = async () => {
    try {
      await services.storage.deletePrefix(prefix);
    } catch (err) {
      console.error(`[sharedoc] failed to clean up objects under ${prefix}:`, (err as Error).message);
    }
  };
  try {
    await services.sql.begin(async (tx) => {
      const sql = tx as unknown as Sql;
      await sql`SELECT 1 FROM docs WHERE id = ${docId} FOR UPDATE`;
      if (!(await getVersion(sql, docId, version))) await remove();
    });
  } catch (err) {
    console.error(`[sharedoc] cannot tell whether ${prefix} was published:`, (err as Error).message);
    if (unverifiable === "delete") await remove();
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
      INSERT INTO doc_pages (doc_id, version, path, position, kind, title, bytes, file_name)
      VALUES (${docId}, ${version}, ${p.path}, ${i}, ${p.kind}, ${p.title.slice(0, LIMITS.maxTitleLength)}, ${p.bytes},
              ${p.fileName ?? null})`;
  }
}

function receipt(
  services: Services,
  doc: Pick<DocRow, "id" | "passwordHash" | "expiresAt">,
  action: UploadReceipt["action"],
  version: number,
  processed: { contentHash: string; totalBytes: number; pages: PageInfo[] },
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
    const services = c.get("services");
    // Converting a PDF is the expensive part of an upload: where uploads need a login, so does that.
    const refuseAnonymousPdf = async () => {
      if (services.config.auth?.requireLoginForUpload && !(await principalFor(c)))
        throw loginRequired("This instance requires a login to check or convert PDFs");
    };
    if (c.get("pdfTicket")) await refuseAnonymousPdf(); // a body this large can only be a PDF
    const req = await readUpload(c);
    if (req.files.some(isPdfFile)) await refuseAnonymousPdf();
    admitPdf(c, req.files);
    const processed = await processPrepared(prepareUpload(req.files), convertOptions(c));
    rejectTransient(processed.issues);
    const body: CheckResponse = {
      ok: processed.issues.length === 0,
      issues: processed.issues,
      pages: processed.pages.map(toPageInfo),
      totalBytes: processed.totalBytes,
      limits: {
        maxTotalBytes: LIMITS.maxTotalBytes,
        maxPages: LIMITS.maxPages,
        maxPdfBytes: LIMITS.maxPdfBytes,
        maxPdfPages: LIMITS.maxPdfPages,
      },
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
    const req = await readUpload(c);
    if (!principal && (req.folderId !== undefined || req.linkMode !== undefined))
      throw loginRequired("folderId and linkMode need a logged-in caller");
    if (req.linkMode === "restricted" && req.password !== undefined)
      throw invalid("A restricted doc cannot have a password: only the people it is shared with can open it");
    const folderId = req.folderId ?? null;
    // A workspace folder (editor there; a logged-in caller's editor folder link counts) files the doc
    // for every member and makes it restricted unless asked otherwise; a personal one must be the caller's.
    let caller: (FolderCaller & { userId: string }) | null = null;
    let workspace = false;
    if (principal && folderId) {
      caller = {
        userId: principal.user.id,
        creds: await folderCredentials(services.sql, services.config.sessionSecret, accessRequestOf(c)),
      };
      const state = await loadFolderState(services.sql, folderId);
      const at = state ? folderRoleAt(state, caller) : null;
      if (!state || !at?.role) throw notFound("Folder");
      workspace = state.shared;
      needRole(at, workspace ? "editor" : "owner", "Uploading into the folder");
    }
    const linkMode = req.linkMode ?? (workspace && req.password === undefined ? "restricted" : "link");
    const expiresAt = parseExpiresIn(req.expiresIn);
    admitPdf(c, req.files);
    const processed = await processPrepared(prepareUpload(req.files), convertOptions(c));
    if (processed.issues.length) rejectIssues(processed.issues);

    const id = newId();
    const editToken = newEditToken();
    const passwordHash = req.password ? await hashPassword(req.password) : null;
    const title = req.title?.trim() ? req.title.trim() : null;
    let pictures: Map<string, Buffer>;
    try {
      pictures = await storeObjects(services, id, 1, processed);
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
          if (workspace && caller && folderId) {
            // Decided again with the folder chain locked (a grant or link revoked meanwhile wins).
            const sql = tx as unknown as Sql;
            const state = await lockFolderChain(sql, folderId);
            if (!state) throw notFound("Folder");
            const creds = await reverifyFolderCredentials(sql, caller.creds);
            needRole(folderRoleAt(state, { ...caller, creds }), "editor", "Uploading into the folder");
            await sql`
              INSERT INTO folder_docs (folder_id, doc_id, added_by) VALUES (${folderId}, ${id}, ${principal.user.id})`;
          }
          await listCreatedDoc(tx as unknown as Sql, principal.user.id, id, workspace ? null : folderId);
        }
      });
    } catch (err) {
      await discardUnpublished(services, id, 1, keys.doc(id), "delete");
      throw err;
    }
    cachePages(id, 1, processed, pictures);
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
   *
   * A PDF on top of a PDF version keeps that version's page path (comments stay on their page whatever
   * the file is called; the file's name is kept for downloads). A PDF whose bytes hash like the current
   * version is `unchanged` without being converted (the caller is authorised first). Both are decided
   * before the lock from the version then current and again under it; when they no longer hold there,
   * the upload is redone outside the lock (at most twice).
   */
  app.put("/docs/:id", async (c) => {
    const services = c.get("services");
    const { doc: existing, access } = await docWithRole(
      c,
      c.req.param("id"),
      "editor",
      "Uploading a new version",
    );
    const req = await readUpload(c);
    // Password and expiry are owner settings, also when sent along with a new version: the caller's own
    // owner role (owner rights only through a workspace folder do not include them).
    const ownerSettings = req.password !== undefined || req.expiresIn !== undefined;
    const checkUpload = (doc: DocRow, now: DocAccess) => {
      if (ownerSettings && !isIndependentOwner(now))
        throw hasRole(now, "owner")
          ? folderOwnerForbidden("Setting the password or expiry")
          : forbidden("Setting the password or expiry needs the owner role");
      if (req.password !== undefined && doc.linkMode === "restricted")
        throw invalid("A restricted doc cannot have a password");
    };
    checkUpload(existing, access);
    admitPdf(c, req.files);
    const [current, currentPages] = await Promise.all([
      getVersion(services.sql, existing.id, existing.currentVersion),
      getPages(services.sql, existing.id, existing.currentVersion),
    ]);
    let prepared: PreparedUpload = prepareUpload(req.files, pdfPagePath(currentPages));
    let processed: ProcessedUpload | null = null;
    const process = async () => {
      processed = await processPrepared(prepared, convertOptions(c));
      if (processed.issues.length) rejectIssues(processed.issues);
    };
    if (!(prepared.kind === "pdf" && current?.contentHash === prepared.contentHash)) await process();
    const settings = await settingsColumns(req);
    const actor = access.principal ? accountName(access.principal.user.name) : null;
    await raceHook("docs.put.beforeLock");

    type Outcome =
      | { retry: "convert" }
      | { retry: "path"; path: string | undefined }
      | {
          retry?: undefined;
          doc: DocRow;
          version: number;
          action: "updated" | "unchanged";
          comments: { anchored: number; outdated: number } | undefined;
          access: DocAccess;
          receipt: { contentHash: string; totalBytes: number; pages: PageInfo[] };
          pictures?: Map<string, Buffer>;
          stored?: ProcessedUpload;
        };
    let result: Outcome | undefined;
    for (let attempt = 0; ; attempt++) {
      /** The version whose objects this attempt started writing (cleaned up if it does not commit). */
      let writing: number | null = null;
      try {
        result = await services.sql.begin(async (tx): Promise<Outcome> => {
          const sql = tx as unknown as Sql;
          const doc = await getDocForUpdate(sql, existing.id);
          if (!doc) throw notFound();
          const now = await requireLockedRole(
            sql,
            doc,
            existing,
            access,
            "editor",
            "Uploading a new version",
          );
          checkUpload(doc, now);
          const locked = await getVersion(sql, doc.id, doc.currentVersion);
          const lockedPages = await getPages(sql, doc.id, doc.currentVersion);
          if (prepared.kind === "pdf") {
            const path = pdfPagePath(lockedPages);
            if ((path ?? prepared.fileName) !== prepared.path) return { retry: "path", path };
          }
          const hash = prepared.kind === "pdf" ? prepared.contentHash : processed!.contentHash;
          if (typeof req.password === "string") await removeUnverifiableWebhooks(sql, doc.id);
          if (locked && locked.contentHash === hash) {
            const updated = (await updateDocColumns(sql, doc.id, settings)) ?? doc;
            return {
              doc: updated,
              version: doc.currentVersion,
              action: "unchanged",
              comments: undefined,
              access: now,
              receipt: { contentHash: hash, totalBytes: locked.totalBytes, pages: lockedPages },
            };
          }
          const upload: ProcessedUpload | null = processed;
          if (!upload) return { retry: "convert" };
          const version = doc.currentVersion + 1;
          writing = version;
          const pictures = await storeObjects(services, doc.id, version, upload);
          await insertVersion(sql, doc.id, version, upload);
          const updated = await updateDocColumns(sql, doc.id, { ...settings, current_version: version });
          if (!updated) throw notFound();
          await recordActivity(sql, doc.id, "version", actor);
          const comments = await reanchorComments(sql, doc.id, upload);
          // The uploader's own version is not news to them; anything they had not seen stays unread.
          if (access.principal)
            await markOwnChange(sql, access.principal.user.id, doc.id, {
              version: { before: doc.currentVersion, after: version },
            });
          return {
            doc: updated,
            version,
            action: "updated",
            comments,
            access: now,
            receipt: upload,
            pictures,
            stored: upload,
          };
        });
      } catch (err) {
        // any failure after the writes began, a failed commit included
        if (writing !== null)
          await discardUnpublished(
            services,
            existing.id,
            writing,
            keys.version(existing.id, writing),
            "keep",
          );
        throw err;
      }
      if (result.retry === undefined) break;
      if (attempt >= 2)
        throw new HttpError(
          409,
          "conflict",
          "The document changed while this version was uploaded; try again",
        );
      if (result.retry === "path" && prepared.kind === "pdf") {
        const path = result.path ?? prepared.fileName;
        prepared = { ...prepared, path, contentHash: pdfHash(path, prepared.bytes) };
        if (processed) processed = withPdfPath(processed, prepared);
      } else await process();
    }
    const done = result;

    // Members may upload without the edit token; the edit link is only echoed to a caller who sent it.
    const editToken = access.editToken ? c.req.header(HEADERS.editToken) : undefined;
    const body = receipt(services, done.doc, done.action, done.version, done.receipt, editToken, {
      role: done.access.role ?? "editor",
      owned: done.access.owned,
      linkMode: done.doc.linkMode,
    });
    if (done.comments) body.comments = done.comments;
    if (typeof req.password === "string") {
      // Connections were authorised without (or under another) password: everyone re-authenticates.
      services.hub.closeRoom(done.doc.id, WS_CLOSE.locked, "password changed");
    }
    if (done.action === "updated") {
      if (done.stored) cachePages(done.doc.id, done.version, done.stored, done.pictures ?? new Map());
      services.hub.broadcast(done.doc.id, { type: "doc.updated", version: done.version });
      services.webhooks.dispatch({
        event: "doc.updated",
        docId: done.doc.id,
        docUrl: body.url,
        version: done.version,
      });
    }
    return c.json(body);
  });

  /**
   * Settings. Title and description need the editor role; password and expiry the caller's own owner
   * role (an owner account, or the edit token on an ownerless doc; never owner rights only through a
   * workspace folder); the link mode an owner account. Everything is decided again and applied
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
    // Password and expiry: the caller's own owner role, never owner rights only through a folder.
    const need =
      req.password !== undefined || req.expiresIn !== undefined
        ? ("independentOwner" as const)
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
    // The caller's own owner role: owner rights only through a workspace folder never delete a doc.
    const { doc, access } = await docWithRole(c, c.req.param("id"), "independentOwner", "Deleting the doc");
    await raceHook("docs.delete.beforeLock");
    // Checked again with the row locked: an owner removed meanwhile cannot delete.
    await deleteDoc(c.get("services"), doc.id, async (sql, current) => {
      await requireLockedRole(sql, current, doc, access, "independentOwner", "Deleting the doc");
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
      await recordOpen(services.sql, access.principal.user.id, doc, access.independentRole !== null);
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
    const page = await loadPage(services, doc.id, version, info);
    if (page === null) throw notFound("Page");
    // The viewer renders this in a sandboxed iframe: the CSP <meta> enforces the same rules as /raw,
    // and the per-response marker right after it is where the viewer puts its bridge script.
    // (a converted PDF's head offset was recorded when it was built: no parse at all)
    const viewer = prepareViewerHtml(page.html, page.images?.head);
    const meta = {
      path: info.path,
      kind: info.kind,
      title: info.title,
      version,
      bridgeMarker: viewer.bridgeMarker,
    };
    if (!page.images) return c.json({ ...meta, html: viewer.html } satisfies PageContent);
    // A converted PDF: its pictures go in at their recorded offsets (moved along by the CSP and
    // marker), straight into the JSON string, so the page with its pictures is never parsed or
    // serialised as one string here.
    const images = shiftImages(page.images, viewer.at, viewer.inserted);
    const head = JSON.stringify(meta satisfies Omit<PageContent, "html">);
    const json = Buffer.concat([
      Buffer.from(`${head.slice(0, -1)},"html":"`, "utf8"),
      ...spliceJsonString(viewer.html, images),
      Buffer.from('"}', "utf8"),
    ]);
    return c.body(json as Uint8Array<ArrayBuffer>, 200, { "Content-Type": "application/json" });
  });

  app.get("/docs/:id/source", async (c) => {
    const services = c.get("services");
    const { doc } = await docWithAccess(c, c.req.param("id"));
    const { version, entry } = await resolveVersion(services.sql, doc, parseVersion(c.req.query("version")));
    const pages = await getPages(services.sql, doc.id, version);
    const title = docTitle(doc, pages, entry);
    const pdf = pages.length === 1 && pages[0]!.kind === "pdf" ? pages[0]! : null;
    if (pdf) {
      // One PDF, listed under the name it was uploaded with; its base64 goes into the JSON as it is
      // (no escaping needed), not through JSON.stringify.
      const obj = await services.storage.getBytes(keys.source(doc.id, version, pdf.path));
      const head = JSON.stringify({
        id: doc.id,
        version,
        title,
        files: [{ path: pdf.fileName ?? pdf.path, encoding: "base64", content: "" }],
      } satisfies DocSource);
      const b64 = obj
        ? Buffer.from(obj.body.buffer, obj.body.byteOffset, obj.body.byteLength).toString("base64")
        : "";
      return c.body(`${head.slice(0, -4)}${b64}"}]}`, 200, { "Content-Type": "application/json" });
    }
    const files: UploadFile[] = await Promise.all(
      pages.map(async (p): Promise<UploadFile> => ({
        path: p.path,
        content: (await services.storage.get(keys.source(doc.id, version, p.path))) ?? "",
      })),
    );
    const body: DocSource = { id: doc.id, version, title, files };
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
    const key = keys.source(doc.id, version, info.path);
    // Hono answers HEAD through this GET handler: then the length comes from the object's metadata
    // and no body is opened (an opened, abandoned S3 stream holds on to a pooled connection)
    const head = c.req.method === "HEAD";
    const obj: { body?: ReadableStream<Uint8Array>; length: number | undefined } | null = head
      ? await services.storage.head(key)
      : await services.storage.getStream(key);
    if (!obj) throw notFound("Page");
    const type =
      info.kind === "pdf"
        ? "application/pdf"
        : info.kind === "markdown"
          ? "text/markdown; charset=utf-8"
          : "text/plain; charset=utf-8";
    const file = info.fileName ?? info.path;
    const name = file.split("/").pop() ?? file;
    const headers = {
      ...(obj.length !== undefined ? { "Content-Length": String(obj.length) } : {}),
      "Content-Type": type,
      "Content-Disposition": `attachment; filename="${name.replace(/[^\w.\- ]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)}`,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "X-Sharedoc-Version": String(version),
      "Cache-Control": "no-store",
    };
    // streamed from the object store: a 20 MB original is never held in memory as a whole
    return obj.body ? c.body(obj.body, 200, headers) : c.body(null, 200, headers);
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
  const pdfPages = new Set(processed.pages.filter((p) => p.kind === "pdf").map((p) => p.path));
  const results = reanchor(roots, pages, pdfPages);
  let anchored = 0;
  let outdated = 0;
  for (const r of results) {
    if (r.status === "anchored") anchored++;
    else outdated++;
    await setReanchored(sql, r.id, r.changed ? r.anchor : null, r.status);
  }
  return { anchored, outdated };
}
