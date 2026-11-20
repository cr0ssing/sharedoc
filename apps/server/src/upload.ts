/**
 * Upload pipeline: limits, entry detection, Markdown rendering, HTML policy, titles, content hash.
 * Pure (no I/O) so `POST /api/check` and the create/update routes share it.
 */
import { createHash } from "node:crypto";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { LIMITS, type PageInfo, type PageKind, type PolicyIssue, type UploadFile } from "@sharedoc/shared";
import { renderMarkdown } from "@sharedoc/shared/markdown";
import { checkHtml } from "./policy.ts";

export interface ProcessedPage extends PageInfo {
  /** Rendered, policy-checked HTML document. */
  html: string;
  source: string;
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
  return /\.(md|markdown)$/i.test(path) ? "markdown" : "html";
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
    field(f.content);
  }
  return h.digest("hex");
}

function baseName(path: string): string {
  const file = path.split("/").pop() ?? path;
  return file.replace(/\.(html?|md|markdown)$/i, "");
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

export function toPageInfo(p: PageInfo): PageInfo {
  return { path: p.path, kind: p.kind, title: p.title, bytes: p.bytes };
}
