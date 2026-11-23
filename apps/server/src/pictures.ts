/**
 * Pictures stored with comments: the snapshot of the page behind a region or drawing comment
 * (docs/concept-snapshot-previews.md) and images the author attached to any comment or reply.
 *
 * Every picture comes from the uploader and is untrusted: it is decoded here with pixel and byte limits,
 * must be a single-frame raster, and is re-encoded as JPEG without any metadata before it is stored.
 * Only the re-encoded bytes are ever served.
 *
 * Every upload gets its own object key and a `pending_uploads` record written before the bytes. A
 * comment row names the key only through a commit that consumes the unexpired record in the same
 * transaction; the sweeper removes the objects of expired records. So an object is always either named by
 * a row, or recorded as in flight, or queued for deletion.
 */
import sharp from "sharp";
import {
  LIMITS,
  snapshotMetaSchema,
  type CommentImage,
  type CommentSnapshot,
  type SnapshotMeta,
  type SnapshotSource,
} from "@sharedoc/shared";
import type { Sql } from "./db.ts";
import { queueDeletion } from "./docs.ts";
import type { Services } from "./services.ts";

/** How long an upload may take between its record and its commit. */
const UPLOAD_TTL_MINUTES = 10;
/** JPEG qualities tried in turn until a picture fits its byte limit. */
const QUALITIES = [85, 72, 60, 48];

/** Why a snapshot was not stored (the comment is created anyway). Sent in the `x-sharedoc-snapshot` header. */
export type SnapshotDrop =
  "not-applicable" | "too-large" | "invalid-image" | "rate-limited" | "doc-limit" | "expired" | "storage";

export class PictureRefused extends Error {
  readonly reason: SnapshotDrop;
  constructor(reason: SnapshotDrop, message: string = reason) {
    super(message);
    this.reason = reason;
  }
}

/** The `comments.snapshot` column: the picture's metadata, its object key and size. */
export interface StoredSnapshot {
  key: string;
  bytes: number;
  source: SnapshotSource;
  by: string;
  version: number;
  page: string;
  width: number;
  height: number;
  pixelWidth: number;
  pixelHeight: number;
  base: { x: number; y: number; w: number; h: number };
  scheme: "light" | "dark" | null;
  createdAt: string;
}

/** One entry of the `comments.images` column. */
export interface StoredImage {
  id: string;
  key: string;
  bytes: number;
  width: number;
  height: number;
  createdAt: string;
}

/** The API shape of a root comment's snapshot. */
export function snapshotOf(
  docId: string,
  commentId: string,
  state: string,
  stored: StoredSnapshot | null,
): CommentSnapshot {
  if (state === "declined") return { state: "declined" };
  if (state !== "present" || !stored || !stored.base) return null;
  return {
    state: "present",
    source: stored.source,
    by: stored.by,
    version: stored.version,
    page: stored.page,
    width: stored.width,
    height: stored.height,
    pixelWidth: stored.pixelWidth,
    pixelHeight: stored.pixelHeight,
    base: stored.base,
    scheme: stored.scheme,
    createdAt: stored.createdAt,
    url: `/api/docs/${docId}/comments/${commentId}/snapshot`,
  };
}

/** The API shape of a comment's attached images. */
export function imagesOf(docId: string, commentId: string, stored: StoredImage[] | null): CommentImage[] {
  return (stored ?? []).map((i) => ({
    id: i.id,
    width: i.width,
    height: i.height,
    createdAt: i.createdAt,
    url: `/api/docs/${docId}/comments/${commentId}/images/${i.id}`,
  }));
}

/** The ETag of a stored picture: its object's own id, unique per object. */
export function pictureEtag(key: string): string {
  const id = key.slice(key.lastIndexOf("/") + 1).replace(/\.jpg$/, "");
  return `"${id}"`;
}

/**
 * Decodes an uploaded picture and re-encodes it as a JPEG of at most `maxBytes`. Anything that is not a
 * single-frame JPEG, PNG or WebP of at most `maxInputSide` px is refused; with `fitSide` a larger
 * picture is scaled down to fit, otherwise it must be at most `maxInputSide` already.
 */
async function reencode(
  input: Uint8Array,
  limits: { maxUploadBytes: number; maxInputSide: number; fitSide?: number; maxBytes: number },
): Promise<{ jpeg: Buffer; pixelWidth: number; pixelHeight: number }> {
  if (input.byteLength === 0 || input.byteLength > limits.maxUploadBytes)
    throw new PictureRefused("too-large", "The picture is too large");
  const side = limits.maxInputSide;
  const open = () =>
    sharp(input, { limitInputPixels: side * side, failOn: "error", pages: 1, sequentialRead: true });
  let meta;
  try {
    meta = await open().metadata();
  } catch {
    throw new PictureRefused("invalid-image", "The picture could not be read");
  }
  if (meta.format !== "jpeg" && meta.format !== "png" && meta.format !== "webp")
    throw new PictureRefused("invalid-image", "The picture must be a JPEG, PNG or WebP image");
  if ((meta.pages ?? 1) > 1) throw new PictureRefused("invalid-image", "The picture must be a still image");
  const w = meta.width ?? 0;
  const h = meta.height ?? 0;
  if (w < 1 || h < 1 || w > side || h > side)
    throw new PictureRefused("invalid-image", `The picture must be at most ${side} px wide and high`);
  for (const quality of QUALITIES) {
    let out;
    try {
      let img = open();
      if (limits.fitSide)
        img = img.resize({
          width: limits.fitSide,
          height: limits.fitSide,
          fit: "inside",
          withoutEnlargement: true,
        });
      // no `.withMetadata()`: EXIF, ICC and XMP are dropped; transparency is flattened onto white
      out = await img
        .flatten({ background: "#ffffff" })
        .jpeg({ quality, mozjpeg: true })
        .toBuffer({ resolveWithObject: true });
    } catch {
      throw new PictureRefused("invalid-image", "The picture could not be read");
    }
    if (out.data.byteLength <= limits.maxBytes)
      return { jpeg: out.data, pixelWidth: out.info.width, pixelHeight: out.info.height };
  }
  throw new PictureRefused("too-large", "The picture is too large");
}

/** A snapshot of the page, as the browser made it (never scaled: its geometry is in its pixels). */
export function encodeSnapshot(input: Uint8Array) {
  return reencode(input, {
    maxUploadBytes: LIMITS.maxSnapshotUploadBytes,
    maxInputSide: LIMITS.maxSnapshotSide,
    maxBytes: LIMITS.maxSnapshotBytes,
  });
}

/** An attached image, scaled down to `LIMITS.maxImageSide` when larger. */
export function encodeImage(input: Uint8Array) {
  return reencode(input, {
    maxUploadBytes: LIMITS.maxImageUploadBytes,
    maxInputSide: LIMITS.maxImageUploadSide,
    fitSide: LIMITS.maxImageSide,
    maxBytes: LIMITS.maxImageBytes,
  });
}

/** Parses the `snapshotMeta` field (defaults: `author`). */
export function parseSnapshotMeta(raw: unknown) {
  return snapshotMetaSchema.safeParse(raw);
}

/** Records an upload before its bytes are written. */
export async function recordUpload(sql: Sql, key: string, docId: string): Promise<void> {
  await sql`INSERT INTO pending_uploads (key, doc_id, expires_at)
    VALUES (${key}, ${docId}, now() + make_interval(mins => ${UPLOAD_TTL_MINUTES}))`;
}

/** Consumes an unexpired upload record (inside the commit's transaction); false when it expired. */
export async function consumeUpload(sql: Sql, key: string): Promise<boolean> {
  const rows = await sql`DELETE FROM pending_uploads WHERE key = ${key} AND expires_at > now() RETURNING key`;
  return rows.length > 0;
}

/**
 * Whether the document still has room for `count` more pictures of `bytes` together (inside the
 * commit's transaction, with the doc row locked). Snapshots and attached images count alike.
 */
export async function withinDocLimits(
  services: Services,
  sql: Sql,
  docId: string,
  count: number,
  bytes: number,
) {
  const { maxPerDoc, maxBytesPerDoc } = services.config.pictures;
  const rows = await sql<{ n: number; total: string | number }[]>`
    SELECT
      count(*) FILTER (WHERE snapshot_state = 'present')::int
        + COALESCE(sum(jsonb_array_length(images)), 0)::int AS n,
      COALESCE(sum((snapshot->>'bytes')::bigint) FILTER (WHERE snapshot_state = 'present'), 0)
        + COALESCE(sum((SELECT sum((i->>'bytes')::bigint) FROM jsonb_array_elements(images) i)), 0) AS total
    FROM comments WHERE doc_id = ${docId}`;
  const row = rows[0] ?? { n: 0, total: 0 };
  return row.n + count <= maxPerDoc && Number(row.total) + bytes <= maxBytesPerDoc;
}

/** Removes an object that no row names (and its upload record): queued, so a failure is retried. */
export async function discardUpload(services: Services, key: string): Promise<void> {
  await services.sql`DELETE FROM pending_uploads WHERE key = ${key}`;
  await queueDeletion(services, key);
}

/** Sweeper: queues the objects of expired upload records for deletion. Returns how many. */
export async function sweepPendingUploads(services: Services): Promise<number> {
  const rows = await services.sql`
    WITH gone AS (DELETE FROM pending_uploads WHERE expires_at <= now() RETURNING key)
    INSERT INTO pending_deletions (prefix) SELECT key FROM gone ON CONFLICT DO NOTHING RETURNING prefix`;
  return rows.length;
}

/** What a browser sends next to a snapshot, turned into the stored metadata (bounds already checked). */
export function storedSnapshot(
  meta: SnapshotMeta,
  encoded: { pixelWidth: number; pixelHeight: number; bytes: number; key: string },
  context: { by: string; version: number; page: string },
): StoredSnapshot {
  const scale = meta.scale ?? 1;
  const round = (n: number) => Math.round(n * 100) / 100;
  return {
    key: encoded.key,
    bytes: encoded.bytes,
    source: "author",
    by: context.by,
    version: context.version,
    page: context.page,
    width: round(encoded.pixelWidth / scale),
    height: round(encoded.pixelHeight / scale),
    pixelWidth: encoded.pixelWidth,
    pixelHeight: encoded.pixelHeight,
    base: { x: round(meta.base.x), y: round(meta.base.y), w: round(meta.base.w), h: round(meta.base.h) },
    scheme: meta.scheme ?? null,
    createdAt: new Date().toISOString(),
  };
}
