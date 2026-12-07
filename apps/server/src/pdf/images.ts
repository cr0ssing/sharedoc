/**
 * The pictures of a converted PDF page, stored apart from its HTML (`docs/{id}/v{n}/pdf-images/{path}`)
 * and put back in when the page is delivered. The stored HTML has `src=""` on every picture; each
 * picture goes in as a `data:image/webp;base64,…` URI at an offset recorded when that HTML was built
 * (`PdfHtmlBuilder`), in UTF-16 code units of the stored HTML. Delivery splices at those offsets: it
 * never parses the page with its pictures and never searches the content (which holds the PDF's text)
 * for a place.
 *
 * The builder also records where the document's `<head>` start tag ends (`head`): the viewer's CSP
 * `<meta>` and bridge marker go there, so delivering a converted PDF needs no parse at all.
 *
 * Fail closed: the object belongs to exactly one stored HTML (it carries that HTML's SHA-256), every
 * offset must sit between the quotes of an empty `src=""`, and every part must be a WebP file. The
 * object holds the raw WebP bytes; the base64 of the `data:` URI is made here, at delivery, so nothing
 * stored is spliced into a page as it is.
 *
 * Object format: `SDPDFIMG2\n`, a 4-byte big-endian header length, the header as JSON
 * `{"html":<sha256 hex>,"head":…,"at":[…],"len":[…]}`, then the pictures' WebP bytes back to back.
 */
import { createHash } from "node:crypto";

export interface ImageInsert {
  /** Offset in the stored HTML (UTF-16 code units), between the quotes of an `<img … src="">`. */
  at: number;
  /** The picture (a WebP file). */
  webp: Uint8Array;
}

/** A decoded picture object: offsets and the `data:` URIs that go there (ASCII, JSON- and attribute-safe). */
export interface PageImages {
  /** End of the `<head>` start tag in the stored HTML. */
  head: number;
  at: number[];
  parts: Buffer[];
  /** Total bytes of the parts. */
  bytes: number;
}

const MAGIC = Buffer.from("SDPDFIMG2\n", "latin1");
const PREFIX = "data:image/webp;base64,";

export class ImagesFormatError extends Error {
  /** `mismatch`: a well-formed object of another HTML (or offsets that do not fit this one). */
  readonly kind: "malformed" | "mismatch";
  constructor(kind: "malformed" | "mismatch", message: string) {
    super(message);
    this.kind = kind;
  }
}

const malformed = (m: string) => new ImagesFormatError("malformed", m);
const mismatch = (m: string) => new ImagesFormatError("mismatch", m);

export function htmlDigest(html: string): string {
  return createHash("sha256").update(html, "utf8").digest("hex");
}

/** `RIFF <size> WEBP` with the size matching. */
export function isWebp(b: Uint8Array): boolean {
  if (b.byteLength < 16) return false;
  const buf = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
  return (
    buf.toString("latin1", 0, 4) === "RIFF" &&
    buf.toString("latin1", 8, 12) === "WEBP" &&
    buf.readUInt32LE(4) + 8 === buf.length
  );
}

/** An offset between the quotes of an empty `src=""` in `html`. */
function emptySrcAt(html: string, at: number): boolean {
  return at >= 5 && html.startsWith('src="', at - 5) && html.charCodeAt(at) === 34;
}

function checkOffsets(html: string, head: number, at: readonly unknown[]): void {
  if (!Number.isSafeInteger(head) || head < 0 || head > html.length) throw mismatch("bad head offset");
  let prev = head;
  for (const a of at) {
    if (typeof a !== "number" || !Number.isSafeInteger(a) || a <= prev)
      throw malformed("offsets must increase");
    if (!emptySrcAt(html, a)) throw mismatch(`offset ${a} is not an empty src attribute`);
    prev = a;
  }
}

/** The object for `html` as `PdfHtmlBuilder` made it (`head`: its head offset). */
export function encodeImages(html: string, head: number, inserts: ImageInsert[]): Buffer {
  checkOffsets(
    html,
    head,
    inserts.map((i) => i.at),
  );
  for (const i of inserts) if (!isWebp(i.webp)) throw malformed("not a WebP file");
  const header = Buffer.from(
    JSON.stringify({
      html: htmlDigest(html),
      head,
      at: inserts.map((i) => i.at),
      len: inserts.map((i) => i.webp.byteLength),
    }),
  );
  const size = Buffer.alloc(4);
  size.writeUInt32BE(header.length);
  return Buffer.concat([MAGIC, size, header, ...inserts.map((i) => i.webp)]);
}

/**
 * Reads an object written by `encodeImages` for the stored page `html`. Throws `ImagesFormatError` on
 * anything else: wrong magic, a header that does not add up, another page's object (`mismatch`), an
 * offset that is not an empty `src=""` of this page, a part that is not a WebP file.
 */
export function decodeImages(raw: Uint8Array, html: string): PageImages {
  const buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (buf.length < MAGIC.length + 4 || !buf.subarray(0, MAGIC.length).equals(MAGIC))
    throw malformed("not a picture object");
  const headerLen = buf.readUInt32BE(MAGIC.length);
  const start = MAGIC.length + 4 + headerLen;
  if (start > buf.length) throw malformed("truncated header");
  let header: { html?: unknown; head?: unknown; at?: unknown; len?: unknown };
  try {
    header = JSON.parse(buf.subarray(MAGIC.length + 4, start).toString("utf8")) as typeof header;
  } catch {
    throw malformed("unreadable header");
  }
  if (header === null || typeof header !== "object") throw malformed("header mismatch");
  const { head, at, len } = header;
  if (!Array.isArray(at) || !Array.isArray(len) || at.length !== len.length || typeof head !== "number")
    throw malformed("header mismatch");
  if (typeof header.html !== "string" || header.html !== htmlDigest(html))
    throw mismatch("the object belongs to another page");
  checkOffsets(html, head, at);
  const parts: Buffer[] = [];
  let offset = start;
  let bytes = 0;
  for (const l of len as unknown[]) {
    if (typeof l !== "number" || !Number.isSafeInteger(l) || l < 0 || offset + l > buf.length)
      throw malformed("bad length");
    const webp = buf.subarray(offset, offset + l);
    if (!isWebp(webp)) throw malformed("a part is not a WebP file");
    const part = Buffer.from(PREFIX + webp.toString("base64"), "latin1");
    parts.push(part);
    bytes += part.length;
    offset += l;
  }
  if (offset !== buf.length) throw malformed("trailing bytes");
  return { head, at: at as number[], parts, bytes };
}

/** Offsets moved for `length` code units inserted at `at` (an insertion before a picture moves it). */
export function shiftImages(images: PageImages, at: number, length: number): PageImages {
  return { ...images, at: images.at.map((a) => (a >= at ? a + length : a)) };
}

/** The complete page as UTF-8 bytes: `html` with every picture at its offset. */
export function spliceBytes(html: string, images: PageImages): Buffer {
  const chunks: Buffer[] = [];
  let pos = 0;
  images.at.forEach((a, i) => {
    chunks.push(Buffer.from(html.slice(pos, a), "utf8"), images.parts[i]!);
    pos = a;
  });
  chunks.push(Buffer.from(html.slice(pos), "utf8"));
  return Buffer.concat(chunks);
}

/**
 * The complete page as the body of a JSON string (no quotes): the HTML between the pictures is
 * JSON-escaped, the pictures go in as they are (base64 data URIs need no escaping).
 */
export function spliceJsonString(html: string, images: PageImages): Buffer[] {
  const esc = (s: string) => Buffer.from(JSON.stringify(s).slice(1, -1), "utf8");
  const chunks: Buffer[] = [];
  let pos = 0;
  images.at.forEach((a, i) => {
    chunks.push(esc(html.slice(pos, a)), images.parts[i]!);
    pos = a;
  });
  chunks.push(esc(html.slice(pos)));
  return chunks;
}

/** The complete page as a string (tests, the web e2e's mock server). */
export function spliceString(html: string, inserts: ImageInsert[]): string {
  let out = "";
  let pos = 0;
  for (const i of inserts) {
    out += html.slice(pos, i.at) + PREFIX + Buffer.from(i.webp).toString("base64");
    pos = i.at;
  }
  return out + html.slice(pos);
}
