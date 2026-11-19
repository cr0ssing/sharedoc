/** Document persistence (Postgres rows + S3 objects) and DocMeta assembly. */
import type { DocMeta, PageInfo, PageKind } from "@sharedoc/shared";
import type { Services } from "./services.ts";
import type { Sql } from "./db.ts";
import { keys } from "./storage.ts";
import { HttpError } from "./errors.ts";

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

export async function getDocForUpdate(sql: Sql, id: string): Promise<DocRow | null> {
  const rows = await sql<RawDocRow[]>`
    SELECT * FROM docs WHERE id = ${id} AND (expires_at IS NULL OR expires_at > now()) FOR UPDATE`;
  const r = rows[0];
  return r ? mapDoc(r) : null;
}

export async function getVersions(sql: Sql, id: string): Promise<VersionRow[]> {
  const rows = await sql<{ version: number; content_hash: string; total_bytes: number; entry: string; created_at: Date }[]>`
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
  const rows = await sql<{ version: number; content_hash: string; total_bytes: number; entry: string; created_at: Date }[]>`
    SELECT version, content_hash, total_bytes, entry, created_at FROM doc_versions WHERE doc_id = ${id} AND version = ${version}`;
  const r = rows[0];
  return r
    ? { version: r.version, contentHash: r.content_hash, totalBytes: r.total_bytes, entry: r.entry, createdAt: r.created_at }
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

export async function buildMeta(services: Services, doc: DocRow, owner: boolean): Promise<DocMeta> {
  const versions = await getVersions(services.sql, doc.id);
  const current = versions.find((v) => v.version === doc.currentVersion);
  const entry = current?.entry ?? "index.html";
  const pages = await getPages(services.sql, doc.id, doc.currentVersion);
  return {
    id: doc.id,
    locked: false,
    protected: doc.passwordHash !== null,
    title: docTitle(doc, pages, entry),
    description: doc.description,
    version: doc.currentVersion,
    versions: versions.map((v) => ({ version: v.version, createdAt: v.createdAt.toISOString() })),
    entry,
    pages,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
    expiresAt: doc.expiresAt?.toISOString() ?? null,
    owner,
    ...docUrls(services, doc.id),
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

export async function loadPageHtml(services: Services, docId: string, version: number, path: string): Promise<string | null> {
  const key = keys.page(docId, version, path);
  const cached = pageCache.get(key);
  if (cached !== undefined) return cached;
  const html = await services.storage.get(key);
  if (html !== null) cachePage(docId, version, path, html);
  return html;
}

/** Deletes rows (cascades to versions/pages/comments/reactions/webhooks), S3 objects and closes the room. */
export async function deleteDoc(services: Services, id: string): Promise<void> {
  await services.sql`DELETE FROM docs WHERE id = ${id}`;
  evictDocFromCache(id);
  services.hub.docDeleted(id);
  try {
    await services.storage.deletePrefix(keys.doc(id));
  } catch (err) {
    console.error(`[sharedoc] failed to delete objects of ${id}:`, (err as Error).message);
  }
}
