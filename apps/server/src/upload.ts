/**
 * Upload pipeline: limits, entry detection, Markdown rendering, HTML policy, titles, content hash.
 * Pure (no I/O) so `POST /api/check` and the create/update routes share it.
 */
import { createHash } from "node:crypto";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { LIMITS, type PageInfo, type PageKind, type PolicyIssue, type UploadFile } from "@sharedoc/shared";
import { renderMarkdown } from "./markdown.ts";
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

/** sha256 over files sorted by path (path, NUL, content, NUL …). */
export function contentHash(files: UploadFile[]): string {
  const h = createHash("sha256");
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    h.update(f.path).update("\0").update(f.content).update("\0");
  }
  return h.digest("hex");
}

function baseName(path: string): string {
  const file = path.split("/").pop() ?? path;
  return file.replace(/\.(html?|md|markdown)$/i, "");
}

type P5Node = DefaultTreeAdapterTypes.Node;
type P5Element = DefaultTreeAdapterTypes.Element;

function textOf(node: P5Node): string {
  if (node.nodeName === "#text") return (node as DefaultTreeAdapterTypes.TextNode).value;
  if ("childNodes" in node) return node.childNodes.map(textOf).join("");
  return "";
}

/** `<title>`, else the first `<h1>`, else null. */
export function htmlTitle(html: string): string | null {
  const doc = parse(html);
  let title: string | null = null;
  let h1: string | null = null;
  const visit = (n: P5Node) => {
    if (title !== null) return;
    if ("tagName" in n) {
      const el = n as P5Element;
      if (el.tagName === "title") {
        const t = textOf(el).replace(/\s+/g, " ").trim();
        if (t) title = t;
        return;
      }
      if (el.tagName === "h1" && h1 === null) {
        const t = textOf(el).replace(/\s+/g, " ").trim();
        if (t) h1 = t;
      }
    }
    if ("childNodes" in n) for (const c of n.childNodes) visit(c);
  };
  visit(doc);
  return title ?? h1;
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
    issues.push({ path: "", code: "too-many-pages", message: `At most ${LIMITS.maxPages} pages are allowed` });
  }
  const seen = new Set<string>();
  for (const f of files) {
    const key = f.path.toLowerCase();
    if (seen.has(key)) issues.push({ path: f.path, code: "duplicate-path", message: `Duplicate page path ${f.path}` });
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
      const { html, h1 } = renderMarkdown(f.content, baseName(f.path));
      for (const issue of checkHtml(html, f.path)) {
        // line numbers refer to rendered output, not the Markdown source
        const { line: _line, ...rest } = issue;
        issues.push(rest);
      }
      return { path: f.path, kind, title: h1 ?? baseName(f.path), bytes, html, source: f.content };
    }
    issues.push(...checkHtml(f.content, f.path));
    return { path: f.path, kind, title: htmlTitle(f.content) ?? baseName(f.path), bytes, html: f.content, source: f.content };
  });
  // Entry first, the rest in upload order.
  pages.sort((a, b) => (a.path === entry ? -1 : b.path === entry ? 1 : 0));

  return { issues, pages, entry, totalBytes, contentHash: contentHash(files) };
}

export function toPageInfo(p: PageInfo): PageInfo {
  return { path: p.path, kind: p.kind, title: p.title, bytes: p.bytes };
}
