/**
 * Upload pipeline: limits, entry detection, Markdown rendering, PDF conversion, HTML policy, titles,
 * content hash. No storage or database I/O, so `POST /api/check` and the create/update routes share
 * it (`processFiles`); text uploads are processed synchronously (`processUpload`), a PDF is converted
 * in a worker thread (pdf/convert.ts).
 */
import { createHash } from "node:crypto";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { LIMITS, type PageInfo, type PageKind, type PolicyIssue, type UploadFile } from "@sharedoc/shared";
import { renderMarkdown } from "@sharedoc/shared/markdown";
import { pdfConverter, type PdfConverter } from "./pdf/convert.ts";
import { checkHtml } from "./policy.ts";

export interface ProcessedPage extends PageInfo {
  /** Rendered, policy-checked HTML document. */
  html: string;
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
 * so no two different file sets share an encoding.
 */
export function contentHash(files: UploadFile[]): string {
  const h = createHash("sha256");
  const field = (s: string) => h.update(`${Buffer.byteLength(s, "utf8")}:`).update(s, "utf8");
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    field(f.path);
    // the same bytes hash the same however the client wrapped or padded its base64
    field(
      f.encoding === "base64" ? `base64:${Buffer.from(f.content, "base64").toString("base64")}` : f.content,
    );
  }
  return h.digest("hex");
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

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * Any upload. A PDF must be the only file and arrive base64-encoded; it becomes one page of kind
 * `pdf` whose HTML is the conversion and whose source is the PDF's bytes.
 */
export async function processFiles(
  files: UploadFile[],
  converter: PdfConverter = pdfConverter,
): Promise<ProcessedUpload> {
  const pdfs = files.filter((f) => pageKind(f.path) === "pdf");
  const encoded = files.filter((f) => f.encoding === "base64" && pageKind(f.path) !== "pdf");
  if (!pdfs.length && !encoded.length) return processUpload(files);
  const fail = (issue: PolicyIssue): ProcessedUpload => ({
    issues: [issue],
    pages: [],
    entry: null,
    totalBytes: 0,
    contentHash: "",
  });
  if (encoded.length)
    return fail({
      path: encoded[0]!.path,
      code: "invalid-encoding",
      message: "Only PDFs are sent base64-encoded; HTML and Markdown are sent as text",
    });
  if (files.length > 1)
    return fail({
      path: pdfs[0]!.path,
      code: "pdf-mixed",
      message: "A PDF is uploaded on its own: one PDF per document, without other files",
    });
  const file = pdfs[0]!;
  if (file.encoding !== "base64")
    return fail({
      path: file.path,
      code: "invalid-encoding",
      message: 'Send a PDF base64-encoded (encoding: "base64")',
    });
  const b64 = file.content.replace(/\s+/g, "");
  // checked before decoding: the body limit lets through a bit more than the largest PDF
  if (b64.length > Math.ceil(LIMITS.maxPdfBytes / 3) * 4 || !BASE64_RE.test(b64)) {
    const tooLarge = b64.length > Math.ceil(LIMITS.maxPdfBytes / 3) * 4;
    return fail({
      path: file.path,
      code: tooLarge ? "pdf-too-large" : "invalid-encoding",
      message: tooLarge
        ? `The PDF is larger than ${LIMITS.maxPdfBytes / 1024 / 1024} MB`
        : "The PDF's content is not valid base64",
    });
  }
  const bytes = new Uint8Array(Buffer.from(b64, "base64"));
  const converted = await converter.convert(file.path, bytes, baseName(file.path));
  if (!converted.ok) return fail(converted.issue);
  const issues = checkHtml(converted.html, file.path).map(({ line: _line, ...rest }) => rest);
  return {
    issues,
    pages: [
      {
        path: file.path,
        kind: "pdf",
        title: converted.title,
        bytes: bytes.byteLength,
        html: converted.html,
        source: bytes,
      },
    ],
    entry: file.path,
    totalBytes: bytes.byteLength,
    contentHash: contentHash([{ path: file.path, content: b64, encoding: "base64" }]),
  };
}

export function toPageInfo(p: PageInfo): PageInfo {
  return { path: p.path, kind: p.kind, title: p.title, bytes: p.bytes };
}
