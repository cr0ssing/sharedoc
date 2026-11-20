/**
 * Markdown → full, self-contained HTML document (GFM, GitHub-style heading ids, built-in
 * light/dark stylesheet). Raw HTML inside Markdown is sanitised with an allowlist.
 */
import { Marked, type Token, type Tokens } from "marked";
import { gfmHeadingId } from "marked-gfm-heading-id";
import sanitizeHtml from "sanitize-html";

export const MARKDOWN_CSS = `
:root { color-scheme: light dark; --fg:#1f2328; --muted:#59636e; --bg:#ffffff; --subtle:#f6f8fa; --border:#d1d9e0; --accent:#0969da; --mark:#fff8c5; --code-bg:#f2f4f7; }
@media (prefers-color-scheme: dark) {
  :root { --fg:#e6edf3; --muted:#9198a1; --bg:#0d1117; --subtle:#151b23; --border:#3d444d; --accent:#4493f8; --mark:#bb800926; --code-bg:#1c232c; }
}
*, *::before, *::after { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }
body { margin: 0; background: var(--bg); color: var(--fg);
  font: 16px/1.65 ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  -webkit-font-smoothing: antialiased; }
main { max-width: 760px; margin: 0 auto; padding: 48px 24px 96px; overflow-wrap: break-word; }
h1, h2, h3, h4, h5, h6 { line-height: 1.25; font-weight: 650; margin: 2em 0 0.6em; letter-spacing: -0.01em; scroll-margin-top: 16px; }
h1 { font-size: 2.1em; margin-top: 0; letter-spacing: -0.02em; }
h2 { font-size: 1.5em; padding-bottom: 0.3em; border-bottom: 1px solid var(--border); }
h3 { font-size: 1.25em; } h4 { font-size: 1.05em; } h5, h6 { font-size: 0.95em; color: var(--muted); }
p, ul, ol, dl, table, pre, blockquote, details, figure { margin: 0 0 1.1em; }
a { color: var(--accent); text-decoration: none; text-underline-offset: 2px; }
a:hover { text-decoration: underline; }
strong { font-weight: 650; }
ul, ol { padding-left: 1.6em; }
li + li { margin-top: 0.25em; }
li > ul, li > ol { margin: 0.25em 0 0; }
li:has(> input[type="checkbox"]) { list-style: none; margin-left: -1.4em; }
input[type="checkbox"] { margin: 0 0.5em 0 0; vertical-align: -0.1em; accent-color: var(--accent); }
hr { border: 0; height: 1px; background: var(--border); margin: 2.4em 0; }
img, video { max-width: 100%; height: auto; border-radius: 6px; }
mark { background: var(--mark); color: inherit; padding: 0 2px; border-radius: 3px; }
blockquote { margin-left: 0; padding: 0.2em 1em; color: var(--muted); border-left: 4px solid var(--border); }
blockquote > :last-child { margin-bottom: 0; }
code, kbd, samp, pre { font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace; font-size: 0.875em; }
:not(pre) > code { background: var(--code-bg); padding: 0.15em 0.4em; border-radius: 5px; }
kbd { border: 1px solid var(--border); border-bottom-width: 2px; border-radius: 5px; padding: 0.1em 0.4em; background: var(--subtle); }
pre { background: var(--subtle); border: 1px solid var(--border); border-radius: 8px; padding: 14px 16px; overflow-x: auto; line-height: 1.5; }
pre code { background: none; padding: 0; font-size: inherit; }
table { display: block; width: max-content; max-width: 100%; overflow-x: auto; border-collapse: collapse; font-size: 0.95em; }
th, td { border: 1px solid var(--border); padding: 6px 13px; text-align: left; vertical-align: top; }
th { font-weight: 650; background: var(--subtle); }
tr:nth-child(2n) td { background: color-mix(in srgb, var(--subtle) 60%, transparent); }
details { border: 1px solid var(--border); border-radius: 8px; padding: 0.5em 1em; }
summary { cursor: pointer; font-weight: 600; }
.footnotes { font-size: 0.9em; color: var(--muted); }
@media (max-width: 600px) { main { padding: 28px 16px 64px; } body { font-size: 15.5px; } }
@media print { main { max-width: none; padding: 0; } }
`.trim();

const SANITIZE: sanitizeHtml.IOptions = {
  allowedTags: [
    ...sanitizeHtml.defaults.allowedTags,
    "img",
    "input",
    "details",
    "summary",
    "del",
    "ins",
    "s",
    "sup",
    "sub",
    "kbd",
    "samp",
    "mark",
    "span",
    "picture",
    "source",
    "video",
    "audio",
    "figure",
    "figcaption",
    "dl",
    "dt",
    "dd",
    "abbr",
    "small",
  ],
  allowedAttributes: {
    "*": ["id", "title", "lang", "dir", "class", "align"],
    a: ["href", "name", "target", "rel"],
    img: ["src", "srcset", "alt", "width", "height", "loading"],
    source: ["src", "srcset", "type", "media"],
    video: ["src", "poster", "controls", "width", "height", "loop", "muted", "playsinline"],
    audio: ["src", "controls", "loop", "muted"],
    input: ["type", "checked", "disabled"],
    details: ["open"],
    ol: ["start", "reversed", "type"],
    li: ["value"],
    th: ["align", "colspan", "rowspan", "scope", "style"],
    td: ["align", "colspan", "rowspan", "style"],
    code: ["class"],
    abbr: ["title"],
  },
  allowedStyles: {
    th: { "text-align": [/^(left|right|center)$/] },
    td: { "text-align": [/^(left|right|center)$/] },
  },
  allowedSchemes: ["http", "https", "mailto", "tel"],
  allowedSchemesByTag: { img: ["http", "https", "data"], source: ["http", "https", "data"] },
  allowProtocolRelative: false,
  transformTags: {
    input: (tagName, attribs) => {
      // Only task-list checkboxes survive
      if (attribs.type !== "checkbox") return { tagName: "span", attribs: {} };
      const out: Record<string, string> = { type: "checkbox", disabled: "" };
      if (attribs.checked !== undefined) out.checked = "";
      return { tagName, attribs: out };
    },
  },
};

export function escapeHtml(s: string): string {
  return s.replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch,
  );
}

function firstH1(tokens: Token[]): string | null {
  for (const t of tokens) {
    if (t.type === "heading" && (t as Tokens.Heading).depth === 1) {
      const plain = plainText((t as Tokens.Heading).tokens);
      if (plain.trim()) return plain.trim();
    }
  }
  return null;
}

function plainText(tokens: Token[] | undefined): string {
  if (!tokens) return "";
  return tokens
    .map((t) => {
      if ("tokens" in t && Array.isArray(t.tokens)) return plainText(t.tokens as Token[]);
      if (t.type === "html") return "";
      return "text" in t && typeof t.text === "string" ? t.text : "";
    })
    .join("")
    .replace(
      /&(amp|lt|gt|quot|#39);/g,
      (_, e: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[e] ?? "",
    );
}

export interface RenderedMarkdown {
  html: string;
  /** First `# heading`, if any. */
  h1: string | null;
}

/** Renders a Markdown source into a complete HTML document. */
export function renderMarkdown(source: string, fallbackTitle: string): RenderedMarkdown {
  // A fresh instance per call: the heading-id slugger is per-document.
  const md = new Marked({ gfm: true, breaks: false, async: false });
  md.use(gfmHeadingId());
  const src = source.replace(/^\uFEFF/, "");
  const tokens = md.lexer(src);
  const h1 = firstH1(tokens);
  // parse() (not parser(tokens)) so the heading-id extension's hooks reset its slugger
  const body = sanitizeHtml(md.parse(src, { async: false }), SANITIZE);
  const title = h1 ?? fallbackTitle;
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="generator" content="sharedoc">
<title>${escapeHtml(title)}</title>
<style>
${MARKDOWN_CSS}
</style>
</head>
<body>
<main class="markdown-body">
${body}
</main>
</body>
</html>
`;
  return { html, h1 };
}
