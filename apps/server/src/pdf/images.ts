/**
 * The pictures of a converted PDF page, stored apart from its HTML (`docs/{id}/v{n}/pdf-images/{path}`)
 * and put back in when the page is delivered. The stored HTML has `src=""` on every picture; each
 * picture's `data:` URI goes at an offset recorded when that HTML was built (`PdfHtmlBuilder`), in
 * UTF-16 code units of the stored HTML. Delivery splices at those offsets: it never parses the page
 * with its pictures and never searches the content (which holds the PDF's text) for a place.
 *
 * The builder also records where the document's `<head>` start tag ends (`head`): the viewer's CSP
 * `<meta>` and bridge marker go there, so delivering a converted PDF needs no parse at all.
 *
 * Object format: `SDPDFIMG1\n`, a 4-byte big-endian header length, the header as JSON
 * `{"head":…,"at":[…],"len":[…]}`, then the pictures' `data:` URIs back to back (ASCII).
 */

export interface ImageInsert {
  /** Offset in the stored HTML (UTF-16 code units), right after an `<img … src="`. */
  at: number;
  /** `data:image/webp;base64,…` */
  data: string;
}

/** A decoded picture object: offsets and the bytes that go there (ASCII, JSON- and HTML-attribute-safe). */
export interface PageImages {
  /** End of the `<head>` start tag in the stored HTML. */
  head: number;
  at: number[];
  parts: Buffer[];
  /** Total bytes of the parts. */
  bytes: number;
}

const MAGIC = Buffer.from("SDPDFIMG1\n", "latin1");
const PREFIX = "data:image/webp;base64,";
export class ImagesFormatError extends Error {}

/**
 * The object for a page built by `PdfHtmlBuilder` (`head`: its head offset). The parts are base64 the
 * converter encoded itself (`Buffer.toString("base64")`), so only their prefix is checked here: a
 * regex over megabytes of base64 would cost the event loop more than the rest of the upload.
 */
export function encodeImages(head: number, inserts: ImageInsert[]): Buffer {
  let prev = head;
  if (!Number.isSafeInteger(head) || head < 0) throw new ImagesFormatError("bad head offset");
  for (const i of inserts) {
    if (!Number.isSafeInteger(i.at) || i.at <= prev) throw new ImagesFormatError("offsets must increase");
    if (!i.data.startsWith(PREFIX)) throw new ImagesFormatError("not a WebP data URI");
    prev = i.at;
  }
  const header = Buffer.from(
    JSON.stringify({ head, at: inserts.map((i) => i.at), len: inserts.map((i) => i.data.length) }),
  );
  const size = Buffer.alloc(4);
  size.writeUInt32BE(header.length);
  return Buffer.concat([MAGIC, size, header, ...inserts.map((i) => Buffer.from(i.data, "latin1"))]);
}

/**
 * Reads an object written by `encodeImages` for a stored page of `htmlLength` code units. Throws
 * `ImagesFormatError` on anything else (wrong magic, offsets out of order or past the page, lengths
 * that do not add up, a part that is not a WebP data URI).
 */
export function decodeImages(raw: Uint8Array, htmlLength: number): PageImages {
  const buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (buf.length < MAGIC.length + 4 || !buf.subarray(0, MAGIC.length).equals(MAGIC))
    throw new ImagesFormatError("not a picture object");
  const headerLen = buf.readUInt32BE(MAGIC.length);
  const start = MAGIC.length + 4 + headerLen;
  if (start > buf.length) throw new ImagesFormatError("truncated header");
  let header: { head?: unknown; at?: unknown; len?: unknown };
  try {
    header = JSON.parse(buf.subarray(MAGIC.length + 4, start).toString("utf8")) as typeof header;
  } catch {
    throw new ImagesFormatError("unreadable header");
  }
  const { head, at, len } = header;
  if (!Array.isArray(at) || !Array.isArray(len) || at.length !== len.length)
    throw new ImagesFormatError("header mismatch");
  if (typeof head !== "number" || !Number.isSafeInteger(head) || head < 0 || head > htmlLength)
    throw new ImagesFormatError("bad head offset");
  const parts: Buffer[] = [];
  let offset = start;
  let prev = head;
  for (let i = 0; i < at.length; i++) {
    const a = at[i] as unknown;
    const l = len[i] as unknown;
    if (typeof a !== "number" || !Number.isSafeInteger(a) || a <= prev || a > htmlLength)
      throw new ImagesFormatError("bad offset");
    if (typeof l !== "number" || !Number.isSafeInteger(l) || l < PREFIX.length || offset + l > buf.length)
      throw new ImagesFormatError("bad length");
    const part = buf.subarray(offset, offset + l);
    if (part.toString("latin1", 0, PREFIX.length) !== PREFIX) throw new ImagesFormatError("bad part");
    parts.push(part);
    offset += l;
    prev = a;
  }
  if (offset !== buf.length) throw new ImagesFormatError("trailing bytes");
  return { head, at: at as number[], parts, bytes: offset - start };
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
    out += html.slice(pos, i.at) + i.data;
    pos = i.at;
  }
  return out + html.slice(pos);
}
