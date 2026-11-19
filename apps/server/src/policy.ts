/**
 * HTML policy (postplan-style). Inline scripts and event handlers are allowed — documents run in
 * an opaque-origin sandbox. Rejected: external scripts, forms, frames/embeds/objects, `javascript:`
 * URLs, meta refresh, `<base>`, and `<link>` other than https stylesheets / icons / preconnect.
 */
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import type { PolicyIssue } from "@sharedoc/shared";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;
type Template = DefaultTreeAdapterTypes.Template;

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

  const visit = (node: Node) => {
    if (isElement(node)) checkElement(node, add);
    if ("childNodes" in node) for (const child of node.childNodes) visit(child);
    if (isElement(node) && node.tagName === "template") visit((node as Template).content);
  };
  visit(doc);
  return issues;
}

function checkElement(el: Element, add: (el: Element, code: string, message: string) => void): void {
  const tag = el.tagName.toLowerCase();
  switch (tag) {
    case "script": {
      const src = attr(el, "src") ?? attr(el, "href") ?? attr(el, "xlink:href");
      if (src !== undefined) add(el, "external-script", `External script not allowed (${truncate(src)}); inline the script instead`);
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
      const iconOnly = rels.every((r) => r === "icon" || r === "shortcut" || r === "apple-touch-icon" || r === "mask-icon");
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
