/**
 * HTML policy (postplan-style). Inline scripts and event handlers are allowed — documents run in
 * an opaque-origin sandbox. Rejected: external scripts, forms, frames/embeds/objects, `javascript:`
 * URLs, meta refresh, `<base>`, and `<link>` other than https stylesheets / icons / preconnect.
 * Remote script loading is additionally blocked at runtime by `DOC_CSP`.
 */
import { randomBytes } from "node:crypto";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import type { PolicyIssue } from "@sharedoc/shared";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;
type Template = DefaultTreeAdapterTypes.Template;
type TextNode = DefaultTreeAdapterTypes.TextNode;

/**
 * Content-Security-Policy every document is rendered under (the policy is enforced at runtime, not
 * only by `checkHtml`): inline scripts/handlers and eval run, but no script, worker, frame or module
 * can be loaded from anywhere; stylesheets come from https: or inline; images/fonts/media from
 * https:/data:/blob:; no fetch/XHR/WebSocket/beacon (`connect-src 'none'`), no form posts.
 */
export const DOC_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval'",
  "style-src 'unsafe-inline' https:",
  "img-src https: data: blob:",
  "font-src https: data:",
  "media-src https: data: blob:",
  "connect-src 'none'",
  "worker-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

/** Header value for `/d/:id/raw`: the document CSP in an opaque-origin sandbox. */
export const RAW_CSP = `sandbox allow-scripts; ${DOC_CSP}`;

/** `<meta>` form (no `sandbox`: invalid in meta; the viewer's iframe sandbox attribute covers it). */
export const CSP_META = `<meta http-equiv="Content-Security-Policy" content="${DOC_CSP}">`;

/** Deeper element nesting is rejected (`too-deep`); browsers flatten beyond ~512 anyway. */
export const MAX_DEPTH = 512;

/**
 * Where `CSP_META` goes: right after the `<head>` start tag, or, for an implied `<head>`, right before
 * the first thing that ends up in head or body (the parser then places it into the head, ahead of
 * every script or style). From the parse5 tree, not from pattern matching.
 */
export function cspOffset(html: string): number {
  const doc = parse(html, { sourceCodeLocationInfo: true });
  const htmlEl = doc.childNodes.find((n): n is Element => isElement(n) && n.tagName === "html");
  const head = htmlEl?.childNodes.find((n): n is Element => isElement(n) && n.tagName === "head");
  const body = htmlEl?.childNodes.find((n): n is Element => isElement(n) && n.tagName === "body");
  const at: number | undefined = head?.sourceCodeLocation?.startTag?.endOffset;
  if (at !== undefined) return at;
  // (an explicit <body> tag counts: a <meta> after it would land in body, where CSP is ignored)
  const first = [
    head?.childNodes[0]?.sourceCodeLocation,
    body?.sourceCodeLocation?.startTag,
    body?.childNodes[0]?.sourceCodeLocation,
  ].flatMap((loc) => (loc ? [loc.startOffset] : []));
  return first.length ? Math.min(...first) : (htmlEl?.sourceCodeLocation?.startTag?.endOffset ?? html.length);
}

/**
 * Inserts `CSP_META` as the first child of <head> (implied or explicit) without re-serialising the
 * document. Done at serve time; stored HTML (and thus anchor/text resolution) never contains it.
 */
export function injectCspMeta(html: string, after = ""): string {
  const at = cspOffset(html);
  return html.slice(0, at) + CSP_META + after + html.slice(at);
}

/**
 * The page as the viewer gets it (`GET …/pages`): `CSP_META` first in <head>, immediately followed by
 * a placeholder element carrying a fresh random token. The location comes from the parse5 tree (not
 * from pattern matching), and the token never occurs in the document itself (a new one is drawn if it
 * does), so the returned marker occurs exactly once in the returned HTML and document content can
 * neither forge it nor move it. The viewer swaps that exact string for its bridge script.
 *
 * `at` and `inserted` say where and how much was inserted (UTF-16 code units), so the pictures of a
 * converted PDF (spliced in afterwards at offsets recorded in the stored page) can be moved along. The
 * pictures are base64 `data:` URIs, which cannot contain the marker (`<`, `"`, `-`), so checking the
 * stored page for the token suffices.
 */
export function prepareViewerHtml(
  html: string,
  /** Where `<head>` ends when it is known without parsing (a converted PDF records it when built). */
  headOffset?: number,
): { html: string; bridgeMarker: string; at: number; inserted: number } {
  const at = headOffset ?? cspOffset(html);
  for (;;) {
    const token = randomBytes(16).toString("hex");
    if (html.includes(token)) continue;
    const bridgeMarker = `<script id="sd-bridge-${token}"></script>`;
    const insert = CSP_META + bridgeMarker;
    return { html: html.slice(0, at) + insert + html.slice(at), bridgeMarker, at, inserted: insert.length };
  }
}

/** Statically obvious remote module loads inside inline scripts (best effort; CSP is the real guard). */
const REMOTE_IMPORT =
  /\bimport\s*(?:\(\s*|[\w$*{}\s,]+?\bfrom\s*)?["'`]\s*(?:[a-z][a-z0-9+.-]*:)?\/\/|\bimportScripts\s*\(\s*["'`]\s*(?:[a-z][a-z0-9+.-]*:)?\/\//i;

/** Attributes whose value is a URL (javascript: check). */
const URL_ATTRS = new Set([
  "href",
  "src",
  "action",
  "formaction",
  "xlink:href",
  "data",
  "poster",
  "background",
  "cite",
  "longdesc",
  "manifest",
  "codebase",
  "ping",
  "srcset",
]);

const ALLOWED_LINK_RELS = new Set([
  "stylesheet",
  "icon",
  "shortcut",
  "apple-touch-icon",
  "mask-icon",
  "preconnect",
  "dns-prefetch",
  "alternate",
]);

function isElement(n: Node): n is Element {
  return "tagName" in n;
}

function attr(el: Element, name: string): string | undefined {
  return el.attrs.find((a) => (a.prefix ? `${a.prefix}:${a.name}` : a.name) === name)?.value;
}

/** Browsers ignore ASCII whitespace/control chars inside the scheme. */
function isJavascriptUrl(value: string): boolean {
  // eslint-disable-next-line no-control-regex
  const v = value.replace(/[\u0000- \u007f]/g, "").toLowerCase();
  return v.startsWith("javascript:") || v.startsWith("vbscript:");
}

export function checkHtml(html: string, path: string): PolicyIssue[] {
  const issues: PolicyIssue[] = [];
  const doc = parse(html, { sourceCodeLocationInfo: true });
  const add = (el: Element, code: string, message: string) => {
    const line = el.sourceCodeLocation?.startLine;
    issues.push(line ? { path, code, message, line } : { path, code, message });
  };

  // Iterative walk: deeply nested markup must produce an issue, never a stack overflow.
  const stack: [Node, number][] = [[doc, 0]];
  let tooDeep = false;
  while (stack.length) {
    const [node, depth] = stack.pop() as [Node, number];
    if (depth > MAX_DEPTH) {
      if (!tooDeep && isElement(node)) {
        tooDeep = true;
        add(node, "too-deep", `Elements are nested more than ${MAX_DEPTH} levels deep`);
      }
      continue;
    }
    if (isElement(node)) checkElement(node, add);
    const children: Node[] = [];
    // a loop, not push(...childNodes): a spread of ~100k siblings overflows the call stack
    if ("childNodes" in node) for (const child of node.childNodes) children.push(child);
    // Only HTML <template> has a content fragment (an svg/math "template" does not).
    if (isElement(node) && node.tagName === "template") {
      const content = (node as Template).content as Template["content"] | undefined;
      if (content) children.push(content);
    }
    for (let i = children.length - 1; i >= 0; i--) stack.push([children[i] as Node, depth + 1]);
  }
  return issues;
}

function checkElement(el: Element, add: (el: Element, code: string, message: string) => void): void {
  const tag = el.tagName.toLowerCase();
  switch (tag) {
    case "script": {
      const src = attr(el, "src") ?? attr(el, "href") ?? attr(el, "xlink:href");
      if (src !== undefined)
        add(
          el,
          "external-script",
          `External script not allowed (${truncate(src)}); inline the script instead`,
        );
      else {
        const code = el.childNodes.map((n) => (n.nodeName === "#text" ? (n as TextNode).value : "")).join("");
        if (REMOTE_IMPORT.test(code)) {
          add(
            el,
            "external-script",
            "Inline script imports a remote script or module; inline the code instead",
          );
        }
      }
      break;
    }
    case "form":
      add(el, "form", "<form> is not allowed");
      break;
    case "iframe":
    case "frame":
    case "frameset":
      add(el, "iframe", `<${tag}> is not allowed`);
      break;
    case "embed":
      add(el, "embed", "<embed> is not allowed");
      break;
    case "object":
    case "applet":
      add(el, "object", `<${tag}> is not allowed`);
      break;
    case "portal":
      add(el, "iframe", "<portal> is not allowed");
      break;
    case "base":
      add(el, "base", "<base> is not allowed");
      break;
    case "meta": {
      const equiv = attr(el, "http-equiv")?.trim().toLowerCase();
      if (equiv === "refresh") add(el, "meta-refresh", "<meta http-equiv=refresh> is not allowed");
      break;
    }
    case "link": {
      const rels = (attr(el, "rel") ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      const href = (attr(el, "href") ?? "").trim();
      const badRel = rels.length === 0 || rels.some((r) => !ALLOWED_LINK_RELS.has(r));
      const iconOnly = rels.every(
        (r) => r === "icon" || r === "shortcut" || r === "apple-touch-icon" || r === "mask-icon",
      );
      const okHref = /^https:\/\//i.test(href) || (iconOnly && /^data:image\//i.test(href));
      if (badRel || !okHref) {
        add(
          el,
          "disallowed-link",
          `<link rel="${rels.join(" ")}"> is not allowed; only https stylesheets, icons and preconnect links are`,
        );
      }
      break;
    }
  }
  for (const a of el.attrs) {
    const name = a.prefix ? `${a.prefix}:${a.name}` : a.name;
    if (URL_ATTRS.has(name.toLowerCase()) && isJavascriptUrl(a.value)) {
      add(el, "javascript-url", `javascript: URL in ${name} attribute of <${tag}> is not allowed`);
    }
  }
}

function truncate(s: string, n = 80): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}
