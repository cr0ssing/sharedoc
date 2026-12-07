/**
 * Upload pipeline: limits, entry detection, Markdown rendering, PDF conversion, HTML policy, titles,
 * content hash. No storage or database I/O, so `POST /api/check` and the create/update routes share
 * it (`processFiles`); text uploads are processed synchronously (`processUpload`), a PDF is checked
 * and decoded first (`prepareUpload`, so a new version can be recognised as unchanged from its bytes
 * alone) and converted in a child process (pdf/convert.ts).
 */
import { createHash } from "node:crypto";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { LIMITS, type PageInfo, type PageKind, type PolicyIssue, type UploadFile } from "@sharedoc/shared";
import { renderMarkdown } from "@sharedoc/shared/markdown";
import { pdfConverter, type PdfConverter, type Ticket } from "./pdf/convert.ts";
import type { ImageInsert } from "./pdf/images.ts";
import { checkHtml } from "./policy.ts";

export interface ProcessedPage extends PageInfo {
  /** Rendered, policy-checked HTML document as stored (a converted PDF's without its pictures). */
  html: string;
  /** A converted PDF's pictures and where they go in `html` (stored apart, see pdf/images.ts). */
  images?: { head: number; inserts: ImageInsert[] };
  /** The upload as stored: text, or a PDF's bytes. */
  source: string | Uint8Array;
}

export interface ProcessedUpload {
  issues: PolicyIssue[];
  pages: ProcessedPage[];
  entry: string | null;
  totalBytes: number;
  contentHash: string;
}

const ENTRY_CANDIDATES = ["index.html", "index.htm", "index.md", "index.markdown"];

export function pageKind(path: string): PageKind {
  return /\.(md|markdown)$/i.test(path) ? "markdown" : /\.pdf$/i.test(path) ? "pdf" : "html";
}

export function findEntry(paths: string[]): string | null {
  if (paths.length === 1) return paths[0] ?? null;
  for (const c of ENTRY_CANDIDATES) {
    const hit = paths.find((p) => p.toLowerCase() === c);
    if (hit) return hit;
  }
  return null;
}

/**
 * sha256 over files sorted by path, each field length-prefixed (`<bytes>:<path><bytes>:<content>`),
 * so no two different file sets share an encoding. Text uploads only; a PDF has `pdfHash`.
 */
export function contentHash(files: UploadFile[]): string {
  const h = createHash("sha256");
  const field = (s: string) => h.update(`${Buffer.byteLength(s, "utf8")}:`).update(s, "utf8");
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    field(f.path);
    field(f.content);
  }
  return h.digest("hex");
}

/** A PDF's content hash: its page path and its decoded bytes (`<bytes>:<path>pdf:<bytes>:<bytes…>`). */
export function pdfHash(path: string, bytes: Uint8Array): string {
  return createHash("sha256")
    .update(`${Buffer.byteLength(path, "utf8")}:`)
    .update(path, "utf8")
    .update(`pdf:${bytes.byteLength}:`)
    .update(bytes)
    .digest("hex");
}

function baseName(path: string): string {
  const file = path.split("/").pop() ?? path;
  return file.replace(/\.(html?|md|markdown|pdf)$/i, "");
}

type P5Node = DefaultTreeAdapterTypes.Node;
type P5Element = DefaultTreeAdapterTypes.Element;

/** Document-order iteration without recursion (deeply nested input must not overflow the stack). */
function* descendants(root: P5Node): Generator<P5Node> {
  const stack: P5Node[] = [root];
  while (stack.length) {
    const n = stack.pop() as P5Node;
    yield n;
    if ("childNodes" in n)
      for (let i = n.childNodes.length - 1; i >= 0; i--) stack.push(n.childNodes[i] as P5Node);
  }
}

function textOf(node: P5Node): string {
  let out = "";
  for (const n of descendants(node))
    if (n.nodeName === "#text") out += (n as DefaultTreeAdapterTypes.TextNode).value;
  return out;
}

/** `<title>`, else the first `<h1>`, else null. */
export function htmlTitle(html: string): string | null {
  let h1: string | null = null;
  for (const n of descendants(parse(html))) {
    if (!("tagName" in n)) continue;
    const el = n as P5Element;
    if (el.tagName === "title") {
      const t = textOf(el).replace(/\s+/g, " ").trim();
      if (t) return t;
    } else if (el.tagName === "h1" && h1 === null) {
      const t = textOf(el).replace(/\s+/g, " ").trim();
      if (t) h1 = t;
    }
  }
  return h1;
}

export function processUpload(files: UploadFile[]): ProcessedUpload {
  const issues: PolicyIssue[] = [];
  const totalBytes = files.reduce((n, f) => n + Buffer.byteLength(f.content, "utf8"), 0);
  if (totalBytes > LIMITS.maxTotalBytes) {
    issues.push({
      path: "",
      code: "too-large",
      message: `Upload is ${totalBytes} bytes; the limit is ${LIMITS.maxTotalBytes} bytes`,
    });
  }
  if (files.length > LIMITS.maxPages) {
    issues.push({
      path: "",
      code: "too-many-pages",
      message: `At most ${LIMITS.maxPages} pages are allowed`,
    });
  }
  // Over a size limit nothing is rendered or parsed: the routes that take PDFs accept larger bodies.
  if (issues.length) return { issues, pages: [], entry: null, totalBytes, contentHash: "" };
  const seen = new Set<string>();
  for (const f of files) {
    const key = f.path.toLowerCase();
    if (seen.has(key))
      issues.push({ path: f.path, code: "duplicate-path", message: `Duplicate page path ${f.path}` });
    seen.add(key);
  }
  const entry = findEntry(files.map((f) => f.path));
  if (!entry) {
    issues.push({
      path: "",
      code: "missing-index",
      message: "A multi-page upload needs an index.html or index.md entry page",
    });
  }

  const pages: ProcessedPage[] = files.map((f) => {
    const kind = pageKind(f.path);
    const bytes = Buffer.byteLength(f.content, "utf8");
    if (kind === "markdown") {
      let rendered: ReturnType<typeof renderMarkdown>;
      try {
        rendered = renderMarkdown(f.content, baseName(f.path));
      } catch (err) {
        if (!(err instanceof RangeError)) throw err;
        // the Markdown renderer recurses per nesting level (blockquotes, lists, emphasis)
        issues.push({ path: f.path, code: "too-deep", message: "Markdown is nested too deeply to render" });
        return { path: f.path, kind, title: baseName(f.path), bytes, html: "", source: f.content };
      }
      const { html, h1 } = rendered;
      for (const issue of checkHtml(html, f.path)) {
        // line numbers refer to rendered output, not the Markdown source
        const { line: _line, ...rest } = issue;
        issues.push(rest);
      }
      return { path: f.path, kind, title: h1 ?? baseName(f.path), bytes, html, source: f.content };
    }
    for (const issue of checkHtml(f.content, f.path)) issues.push(issue);
    return {
      path: f.path,
      kind,
      title: htmlTitle(f.content) ?? baseName(f.path),
      bytes,
      html: f.content,
      source: f.content,
    };
  });
  // Entry first, the rest in upload order.
  pages.sort((a, b) => (a.path === entry ? -1 : b.path === entry ? 1 : 0));

  return { issues, pages, entry, totalBytes, contentHash: contentHash(files) };
}

/** The largest base64 text of a PDF within `LIMITS.maxPdfBytes`. */
const MAX_PDF_BASE64 = Math.ceil(LIMITS.maxPdfBytes / 3) * 4;

/**
 * Strict base64 → bytes: whitespace (line wrapping) is allowed and dropped; then the text must be the
 * canonical encoding of what it decodes to (length a multiple of 4, padding only at the end, only the
 * standard alphabet, no stray bits), checked by decoding once and encoding again (a regex over 27 MB
 * costs the event loop several times as much). The decoded length is checked exactly against the limit
 * before decoding.
 */
export function decodePdfBase64(
  content: string,
): { ok: true; bytes: Uint8Array } | { ok: false; code: "pdf-too-large" | "invalid-encoding" } {
  const b64 = /\s/.test(content) ? content.replace(/\s+/g, "") : content;
  if (b64.length > MAX_PDF_BASE64 + 4) return { ok: false, code: "pdf-too-large" };
  if (b64.length % 4 !== 0) return { ok: false, code: "invalid-encoding" };
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  const size = (b64.length / 4) * 3 - pad;
  if (size > LIMITS.maxPdfBytes) return { ok: false, code: "pdf-too-large" };
  const buf = Buffer.from(b64, "base64");
  if (buf.length !== size || buf.toString("base64") !== b64) return { ok: false, code: "invalid-encoding" };
  return { ok: true, bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
}

/** A PDF upload checked and decoded, not yet converted. */
export interface PreparedPdf {
  kind: "pdf";
  /** The page path it is stored under (the doc's PDF page path for a new version). */
  path: string;
  /** The uploaded file's name (`path` unless the doc keeps an older one). */
  fileName: string;
  bytes: Uint8Array;
  contentHash: string;
}

export type PreparedUpload =
  { kind: "text"; files: UploadFile[] } | PreparedPdf | { kind: "refused"; issue: PolicyIssue };

/**
 * Everything about an upload that is cheap and needs no conversion: which kind it is, the PDF rules
 * (alone, base64, size) and, for a PDF, its bytes and content hash. `pdfPath`: the page path a PDF gets
 * instead of its file name (a new version of a PDF doc keeps the doc's page, so comments stay on it).
 */
export function prepareUpload(files: UploadFile[], pdfPath?: string): PreparedUpload {
  const pdfs = files.filter((f) => pageKind(f.path) === "pdf");
  const encoded = files.filter((f) => f.encoding === "base64" && pageKind(f.path) !== "pdf");
  if (!pdfs.length && !encoded.length) return { kind: "text", files };
  const refuse = (issue: PolicyIssue): PreparedUpload => ({ kind: "refused", issue });
  if (encoded.length)
    return refuse({
      path: encoded[0]!.path,
      code: "invalid-encoding",
      message: "Only PDFs are sent base64-encoded; HTML and Markdown are sent as text",
    });
  if (files.length > 1)
    return refuse({
      path: pdfs[0]!.path,
      code: "pdf-mixed",
      message: "A PDF is uploaded on its own: one PDF per document, without other files",
    });
  const file = pdfs[0]!;
  if (file.encoding !== "base64")
    return refuse({
      path: file.path,
      code: "invalid-encoding",
      message: 'Send a PDF base64-encoded (encoding: "base64")',
    });
  const decoded = decodePdfBase64(file.content);
  if (!decoded.ok)
    return refuse({
      path: file.path,
      code: decoded.code,
      message:
        decoded.code === "pdf-too-large"
          ? `The PDF is larger than ${LIMITS.maxPdfBytes / 1024 / 1024} MB`
          : "The PDF's content is not valid base64",
    });
  const path = pdfPath ?? file.path;
  return {
    kind: "pdf",
    path,
    fileName: file.path,
    bytes: decoded.bytes,
    contentHash: pdfHash(path, decoded.bytes),
  };
}

export interface ProcessOptions {
  /** Converter (default: one with the default limits). */
  converter?: PdfConverter | undefined;
  /** Conversion ticket taken at admission, the client's address and the request's signal. */
  ticket?: Ticket | undefined;
  address?: string | undefined;
  signal?: AbortSignal | undefined;
}

function refused(issue: PolicyIssue): ProcessedUpload {
  return { issues: [issue], pages: [], entry: null, totalBytes: 0, contentHash: "" };
}

/** Converts / renders a prepared upload. */
export async function processPrepared(
  prepared: PreparedUpload,
  opts: ProcessOptions = {},
): Promise<ProcessedUpload> {
  if (prepared.kind === "text") return processUpload(prepared.files);
  if (prepared.kind === "refused") return refused(prepared.issue);
  const { path, fileName, bytes } = prepared;
  const converter = opts.converter ?? pdfConverter;
  const converted = await converter.convert(path, bytes, baseName(fileName), opts);
  if (!converted.ok) return refused(converted.issue);
  const issues = checkHtml(converted.html, path).map(({ line: _line, ...rest }) => rest);
  return {
    issues,
    pages: [
      {
        path,
        kind: "pdf",
        title: converted.title,
        bytes: bytes.byteLength,
        ...(fileName !== path ? { fileName } : {}),
        html: converted.html,
        images: { head: converted.head, inserts: converted.images },
        source: bytes,
      },
    ],
    entry: path,
    totalBytes: bytes.byteLength,
    contentHash: prepared.contentHash,
  };
}

/**
 * Any upload. A PDF must be the only file and arrive base64-encoded; it becomes one page of kind
 * `pdf` whose HTML is the conversion and whose source is the PDF's bytes.
 */
export async function processFiles(
  files: UploadFile[],
  converter: PdfConverter = pdfConverter,
  opts: Omit<ProcessOptions, "converter"> & { pdfPath?: string | undefined } = {},
): Promise<ProcessedUpload> {
  return processPrepared(prepareUpload(files, opts.pdfPath), { ...opts, converter });
}

/** The same upload under another PDF page path (the doc's, decided again under its lock). */
export function withPdfPath(processed: ProcessedUpload, prepared: PreparedPdf): ProcessedUpload {
  return {
    ...processed,
    entry: prepared.path,
    contentHash: prepared.contentHash,
    pages: processed.pages.map((p) => {
      const { fileName: _old, ...rest } = p;
      return {
        ...rest,
        path: prepared.path,
        ...(prepared.fileName !== prepared.path ? { fileName: prepared.fileName } : {}),
      };
    }),
  };
}

export function toPageInfo(p: PageInfo): PageInfo {
  return {
    path: p.path,
    kind: p.kind,
    title: p.title,
    bytes: p.bytes,
    ...(p.fileName ? { fileName: p.fileName } : {}),
  };
}
