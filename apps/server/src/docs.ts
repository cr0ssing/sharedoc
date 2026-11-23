/** Document persistence (Postgres rows + S3 objects) and DocMeta assembly. */
import type { ActivityKind, DocMeta, LinkMode, PageInfo, PageKind } from "@sharedoc/shared";
import type { Services } from "./services.ts";
import type { Sql } from "./db.ts";
import { keys } from "./storage.ts";
import { HttpError } from "./errors.ts";
import { getDocOwners, isOwnerAccount, type DocAccess } from "./roles.ts";

export interface DocRow {
  id: string;
  editTokenHash: string;
  passwordHash: string | null;
  titleOverride: string | null;
  description: string;
  currentVersion: number;
  createdAt: Date;
  updatedAt: Date;
  expiresAt: Date | null;
  linkMode: LinkMode;
  lastActivityAt: Date;
  lastActivityKind: ActivityKind;
  lastActivityBy: string | null;
  /** Newest comment `seq` of the doc (0 = none); compared with `user_docs.seen_comment_seq` for unread. */
  lastCommentSeq: number;
}

export interface VersionRow {
  version: number;
  contentHash: string;
  totalBytes: number;
  entry: string;
  createdAt: Date;
}

interface RawDocRow {
  id: string;
  edit_token_hash: string;
  password_hash: string | null;
  title_override: string | null;
  description: string;
  current_version: number;
  created_at: Date;
  updated_at: Date;
  expires_at: Date | null;
  link_mode: string;
  last_activity_at: Date | null;
  last_activity_kind: string | null;
  last_activity_by: string | null;
  last_comment_seq: string | number | null;
}

function mapDoc(r: RawDocRow): DocRow {
  return {
    id: r.id,
    editTokenHash: r.edit_token_hash,
    passwordHash: r.password_hash,
    titleOverride: r.title_override,
    description: r.description,
    currentVersion: r.current_version,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    expiresAt: r.expires_at,
    linkMode: r.link_mode === "restricted" ? "restricted" : "link",
    lastActivityAt: r.last_activity_at ?? r.updated_at,
    lastActivityKind: (r.last_activity_kind ?? "created") as ActivityKind,
    lastActivityBy: r.last_activity_by,
    lastCommentSeq: Number(r.last_comment_seq ?? 0),
  };
}

const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 } as const;

/** `30m`/`12h`/`7d`/`2w` → absolute Date; `never` → null. */
export function parseExpiresIn(value: string | undefined, now = Date.now()): Date | null {
  if (!value || value === "never") return null;
  const m = /^(\d{1,4})([mhdw])$/.exec(value);
  if (!m) throw new HttpError(400, "invalid-request", "expiresIn must look like 30m, 12h, 7d, 2w or never");
  const n = Number(m[1]);
  if (n <= 0) throw new HttpError(400, "invalid-request", "expiresIn must be positive");
  return new Date(now + n * UNIT_MS[m[2] as keyof typeof UNIT_MS]);
}

/** Live (non-expired) doc or null. */
export async function getDoc(sql: Sql, id: string): Promise<DocRow | null> {
  const rows = await sql<RawDocRow[]>`
    SELECT * FROM docs WHERE id = ${id} AND (expires_at IS NULL OR expires_at > now())`;
  const r = rows[0];
  return r ? mapDoc(r) : null;
}

/**
 * Live doc row, locked until the transaction ends. `FOR UPDATE` by default (settings, versions,
 * deletion); `noKey` takes `FOR NO KEY UPDATE`, which serialises with all of those just the same but
 * does not block inserts referencing the doc (comments, grants, webhooks).
 */
export async function getDocForUpdate(sql: Sql, id: string, noKey = false): Promise<DocRow | null> {
  const rows = noKey
    ? await sql<RawDocRow[]>`
        SELECT * FROM docs WHERE id = ${id} AND (expires_at IS NULL OR expires_at > now()) FOR NO KEY UPDATE`
    : await sql<RawDocRow[]>`
        SELECT * FROM docs WHERE id = ${id} AND (expires_at IS NULL OR expires_at > now()) FOR UPDATE`;
  const r = rows[0];
  return r ? mapDoc(r) : null;
}

/** Columns a settings change / new version may touch. Only the keys present are written. */
export interface DocColumns {
  title_override?: string | null;
  description?: string;
  password_hash?: string | null;
  expires_at?: Date | null;
  current_version?: number;
  link_mode?: LinkMode;
}

/**
 * One UPDATE of exactly the given columns (+ updated_at), so concurrent changes to other
 * columns are never overwritten with stale values. Returns the updated row (null if gone).
 */
export async function updateDocColumns(sql: Sql, id: string, cols: DocColumns): Promise<DocRow | null> {
  const entries = Object.entries(cols).filter(([, v]) => v !== undefined);
  const rows =
    entries.length === 0
      ? await sql<RawDocRow[]>`SELECT * FROM docs WHERE id = ${id}`
      : await sql<RawDocRow[]>`
          UPDATE docs SET ${sql(Object.fromEntries(entries))}, updated_at = now() WHERE id = ${id} RETURNING *`;
  const r = rows[0];
  return r ? mapDoc(r) : null;
}

export async function getVersions(sql: Sql, id: string): Promise<VersionRow[]> {
  const rows = await sql<
    { version: number; content_hash: string; total_bytes: number; entry: string; created_at: Date }[]
  >`
    SELECT version, content_hash, total_bytes, entry, created_at FROM doc_versions WHERE doc_id = ${id} ORDER BY version`;
  return rows.map((r) => ({
    version: r.version,
    contentHash: r.content_hash,
    totalBytes: r.total_bytes,
    entry: r.entry,
    createdAt: r.created_at,
  }));
}

export async function getVersion(sql: Sql, id: string, version: number): Promise<VersionRow | null> {
  const rows = await sql<
    { version: number; content_hash: string; total_bytes: number; entry: string; created_at: Date }[]
  >`
    SELECT version, content_hash, total_bytes, entry, created_at FROM doc_versions WHERE doc_id = ${id} AND version = ${version}`;
  const r = rows[0];
  return r
    ? {
        version: r.version,
        contentHash: r.content_hash,
        totalBytes: r.total_bytes,
        entry: r.entry,
        createdAt: r.created_at,
      }
    : null;
}

export async function getPages(sql: Sql, id: string, version: number): Promise<PageInfo[]> {
  const rows = await sql<{ path: string; kind: string; title: string; bytes: number }[]>`
    SELECT path, kind, title, bytes FROM doc_pages WHERE doc_id = ${id} AND version = ${version} ORDER BY position`;
  return rows.map((r) => ({ path: r.path, kind: r.kind as PageKind, title: r.title, bytes: r.bytes }));
}

export function docTitle(doc: DocRow, pages: PageInfo[], entry: string): string {
  return doc.titleOverride ?? pages.find((p) => p.path === entry)?.title ?? entry;
}

export function docUrls(services: Services, id: string) {
  return { url: `${services.config.publicUrl}/d/${id}`, rawUrl: `${services.config.publicUrl}/d/${id}/raw` };
}

/**
 * `DocMeta` of the document. With `pagesOf` (a version number), `entry` and `pages` describe that
 * version instead of the latest one (404 when it does not exist); everything else is unchanged.
 */
export async function buildMeta(
  services: Services,
  doc: DocRow,
  access: Pick<DocAccess, "role" | "editToken" | "memberRole">,
  pagesOf?: number,
): Promise<DocMeta> {
  const versions = await getVersions(services.sql, doc.id);
  const current = versions.find((v) => v.version === doc.currentVersion);
  const latestEntry = current?.entry ?? "index.html";
  const latestPages = await getPages(services.sql, doc.id, doc.currentVersion);
  let entry = latestEntry;
  let pages = latestPages;
  if (pagesOf !== undefined && pagesOf !== doc.currentVersion) {
    const row = versions.find((v) => v.version === pagesOf);
    if (!row) throw new HttpError(404, "not-found", `Version ${pagesOf} not found`);
    entry = row.entry;
    pages = await getPages(services.sql, doc.id, pagesOf);
  }
  // Account fields only exist with login on; without it the shape is exactly the one before accounts.
  let accountFields = {};
  if (services.config.auth) {
    const pending =
      isOwnerAccount(access) && doc.linkMode === "restricted"
        ? (
            await services.sql<{ n: number }[]>`
              SELECT count(*)::int AS n FROM access_requests WHERE doc_id = ${doc.id}`
          )[0]?.n
        : undefined;
    accountFields = {
      ...(access.role ? { role: access.role } : {}),
      linkMode: doc.linkMode,
      owners: await getDocOwners(services.sql, doc.id),
      editToken: access.editToken,
      ...(pending !== undefined ? { pendingRequests: pending } : {}),
    };
  }
  return {
    id: doc.id,
    locked: false,
    protected: doc.passwordHash !== null,
    title: docTitle(doc, latestPages, latestEntry),
    description: doc.description,
    version: doc.currentVersion,
    versions: versions.map((v) => ({ version: v.version, createdAt: v.createdAt.toISOString() })),
    entry,
    pages,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
    expiresAt: doc.expiresAt?.toISOString() ?? null,
    owner: access.role === "owner",
    ...docUrls(services, doc.id),
    ...accountFields,
  };
}

// Rendered pages are immutable per (doc, version, path) → cache a few in memory.
const pageCache = new Map<string, string>();
const PAGE_CACHE_MAX_BYTES = 32 * 1024 * 1024;
let pageCacheBytes = 0;

export function cachePage(docId: string, version: number, path: string, html: string): void {
  const key = keys.page(docId, version, path);
  if (pageCache.has(key)) return;
  pageCache.set(key, html);
  pageCacheBytes += html.length;
  while (pageCacheBytes > PAGE_CACHE_MAX_BYTES) {
    const oldest = pageCache.keys().next();
    if (oldest.done) break;
    pageCacheBytes -= pageCache.get(oldest.value)?.length ?? 0;
    pageCache.delete(oldest.value);
  }
}

export function evictDocFromCache(docId: string): void {
  const prefix = keys.doc(docId);
  for (const [k, v] of pageCache) {
    if (k.startsWith(prefix)) {
      pageCacheBytes -= v.length;
      pageCache.delete(k);
    }
  }
}

export async function loadPageHtml(
  services: Services,
  docId: string,
  version: number,
  path: string,
): Promise<string | null> {
  const key = keys.page(docId, version, path);
  const cached = pageCache.get(key);
  if (cached !== undefined) return cached;
  const html = await services.storage.get(key);
  if (html !== null) cachePage(docId, version, path, html);
  return html;
}

/**
 * Deletes rows (cascades to versions/pages/comments/reactions/webhooks), closes the room and
 * deletes the S3 objects. The object prefix is recorded in `pending_deletions` in the same
 * transaction as the row delete and only cleared once S3 confirms, so a failed or partial
 * deletion is retried by the sweeper (`drainPendingDeletions`).
 *
 * `authorize` runs inside the transaction with the doc row locked (`FOR UPDATE`), right before the
 * delete: the caller's rights are checked again there, so a grant removed meanwhile cannot delete.
 */
export async function deleteDoc(
  services: Services,
  id: string,
  authorize?: (sql: Sql, doc: DocRow) => Promise<void>,
): Promise<void> {
  const prefix = keys.doc(id);
  await services.sql.begin(async (tx) => {
    if (authorize) {
      const doc = await getDocForUpdate(tx as unknown as Sql, id);
      if (!doc) throw new HttpError(404, "not-found", "Document not found");
      await authorize(tx as unknown as Sql, doc);
    }
    await tx`DELETE FROM docs WHERE id = ${id}`;
    await tx`INSERT INTO pending_deletions (prefix) VALUES (${prefix}) ON CONFLICT DO NOTHING`;
  });
  evictDocFromCache(id);
  services.hub.docDeleted(id);
  await deletePending(services, prefix);
}

async function deletePending(services: Services, prefix: string): Promise<boolean> {
  try {
    await services.storage.deletePrefix(prefix);
    await services.sql`DELETE FROM pending_deletions WHERE prefix = ${prefix}`;
    return true;
  } catch (err) {
    console.error(
      `[sharedoc] failed to delete objects under ${prefix} (will retry):`,
      (err as Error).message,
    );
    await services.sql`UPDATE pending_deletions SET attempts = attempts + 1 WHERE prefix = ${prefix}`.catch(
      () => {},
    );
    return false;
  }
}

/**
 * Deletes the objects under `prefix` (or the one object `prefix` names) now, and keeps it queued in
 * `pending_deletions` for the sweeper if that fails.
 */
export async function queueDeletion(services: Services, prefix: string): Promise<void> {
  await services.sql`INSERT INTO pending_deletions (prefix) VALUES (${prefix}) ON CONFLICT DO NOTHING`;
  await deletePending(services, prefix);
}

/** Retries object deletions that failed earlier. Returns how many prefixes were cleared. */
export async function drainPendingDeletions(services: Services, limit = 100): Promise<number> {
  const rows = await services.sql<{ prefix: string }[]>`
    SELECT prefix FROM pending_deletions ORDER BY attempts, created_at LIMIT ${limit}`;
  let done = 0;
  for (const { prefix } of rows) if (await deletePending(services, prefix)) done++;
  return done;
}
