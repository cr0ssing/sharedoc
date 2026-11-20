/**
 * Unit tests for the image inliner (end-to-end behaviour is covered in cli.test.ts). Markdown results
 * are checked against the server's own renderer (packages/shared/src/markdown.ts).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { LIMITS } from "@sharedoc/shared";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { renderMarkdown } from "@sharedoc/shared/markdown";
import {
  AssetLoader,
  findCssUrls,
  InlineBudget,
  inlineHtml,
  inlineMarkdown,
  isLocalRef,
  parseSrcset,
  safeFragment,
} from "../src/inline.ts";

type Node = DefaultTreeAdapterTypes.Node;

const tmp = mkdtempSync(join(tmpdir(), "sharedoc-inline-test-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

let n = 0;
/** A fresh upload root with the given files (string or Buffer contents). */
function fixture(files: Record<string, string | Buffer>): string {
  const dir = join(tmp, `root-${n++}`);
  for (const [rel, data] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), data);
  }
  mkdirSync(dir, { recursive: true });
  return dir;
}

function ctx(dir: string, page = "index", loader = new AssetLoader(dir)) {
  return { page, baseDir: dir, loader, budget: new InlineBudget(LIMITS.maxTotalBytes, 0) };
}

const uri = (mime: string, data: string) => `data:${mime};base64,${Buffer.from(data).toString("base64")}`;

/** `<img src>` values in the server-rendered Markdown, in order. */
function renderedSrcs(md: string): string[] {
  return [...renderMarkdown(md, "t").html.matchAll(/<img\b[^>]*?\bsrc="([^"]*)"/g)].map((m) => m[1]!);
}

test("parseSrcset: descriptors, commas inside data: URLs, no descriptor", () => {
  const strip = (v: string) => parseSrcset(v).map(({ url, descriptor }) => ({ url, descriptor }));
  assert.deepEqual(strip("a.png 1x, b.png 2x"), [
    { url: "a.png", descriptor: "1x" },
    { url: "b.png", descriptor: "2x" },
  ]);
  assert.deepEqual(strip("data:image/png;base64,AAA= 1x,b.png,  c.png 300w"), [
    { url: "data:image/png;base64,AAA=", descriptor: "1x" },
    { url: "b.png", descriptor: "" },
    { url: "c.png", descriptor: "300w" },
  ]);
  assert.deepEqual(parseSrcset("  "), []);
  const v = "a.png 1x,  b.png";
  for (const c of parseSrcset(v)) assert.equal(v.slice(c.start, c.end), c.url);
});

test("isLocalRef: only relative paths", () => {
  for (const ref of ["img/a.png", "./a.png", "../a.png", "a b.png", "a.png?x#y"])
    assert.ok(isLocalRef(ref), ref);
  for (const ref of [
    "",
    "#x",
    "/a.png",
    "//host/a.png",
    "https://x/a.png",
    "data:image/png,x",
    "blob:x",
    "C:/a.png",
  ])
    assert.ok(!isLocalRef(ref), ref);
});

test("markdown: only what the server renders as an image is rewritten (marked-confirmed)", () => {
  const dir = fixture({ "a.png": "A" });
  const A = uri("image/png", "A");
  const notImages = [
    ">     ![code in quote](a.png)", // indented code inside a blockquote
    "- item\n\n      ![code in list](a.png)", // list item, blank line, 6-space indent: code
    "![unclosed](a.png",
    "<script>\nconst x = '![in script](a.png)';\nconst y = '<img src=\"a.png\">';\n</script>",
    '```\n![fenced](a.png)\n<img src="a.png">\n```',
    '`![span](a.png)` and `` <img src="a.png"> ``',
    '<!-- ![comment](a.png) <img src="a.png"> -->',
    "\\![escaped](a.png)",
    "<div>\n![inside html block](a.png)\n</div>",
  ];
  for (const md of notImages) {
    const res = inlineMarkdown(md, ctx(dir, "x.md"));
    assert.equal(res.content, md, md);
    assert.deepEqual(res.inlined, [], md);
  }

  const images = [
    "![plain](a.png)",
    "> ![quoted](a.png)",
    "- item\n\n    ![list continuation](a.png)",
    "| h |\n| - |\n| ![cell](a.png) |",
    "[![in a link](a.png)](https://example.com)",
    '![title](<a.png> "t")',
    'text <img src="a.png" alt="raw"> text',
    '<p>\n<img src="a.png" srcset="a.png 2x">\n</p>',
  ];
  const doc = [...notImages, ...images].join("\n\n");
  const res = inlineMarkdown(doc, ctx(dir, "x.md"));
  // Server-equivalent check: the rendered images are exactly the original's, with a.png inlined.
  assert.deepEqual(
    renderedSrcs(res.content),
    renderedSrcs(doc).map((s) => (s === "a.png" ? A : s)),
  );
  assert.equal(renderedSrcs(doc).filter((s) => s === "a.png").length, 8);
  assert.equal(res.inlined[0]!.refs, 9, "8 src + 1 srcset");
  assert.ok(res.content.includes(`srcset="${A} 2x"`));
  for (const md of notImages) assert.ok(res.content.includes(md), md);
});

test("CSS: url() in quoted strings and comments is not rewritten", () => {
  const css = `.x::before { content: "url(a.png)" } /* url(a.png) */ .y { background: url(a.png) url( "a.png" ) URL('a.png') } .z { --u: myurl(a.png); content: '\\'url(a.png)' }`;
  const found = findCssUrls(css).map((u) => css.slice(u.start, u.end));
  assert.deepEqual(found, ["a.png", "a.png", "a.png"]);

  const dir = fixture({ "a.png": "A" });
  const A = uri("image/png", "A");
  const html = `<style>${css}</style><div style='content: "url(a.png)"; background: url(a.png)'></div>`;
  const out = inlineHtml(html, ctx(dir)).content;
  assert.equal(
    out,
    `<style>.x::before { content: "url(a.png)" } /* url(a.png) */ .y { background: url(${A}) url( "${A}" ) URL('${A}') } .z { --u: myurl(a.png); content: '\\'url(a.png)' }</style>` +
      `<div style='content: "url(a.png)"; background: url(${A})'></div>`,
  );
});

test("fragments are kept on the data: URL (SVG sprites); fragment-only refs untouched", () => {
  const dir = fixture({ "sprite.svg": "<svg/>" });
  const S = uri("image/svg+xml", "<svg/>");
  const out = inlineHtml(
    `<img src="sprite.svg?v=1#detail"><img src="#detail"><div style="background:url(sprite.svg#a%20b)"></div>`,
    ctx(dir),
  ).content;
  assert.equal(
    out,
    `<img src="${S}#detail"><img src="#detail"><div style="background:url(${S}#a%20b)"></div>`,
  );
  const md = inlineMarkdown("![s](sprite.svg#detail)", ctx(dir)).content;
  assert.equal(md, `![s](${S}#detail)`);
});

test("backslashes: '/' in HTML/CSS URLs, CommonMark escape in Markdown (POSIX)", () => {
  const dir = fixture({ "img/chart.png": "C", "img\\chart.png": "B", "a(1).png": "P" });
  const C = uri("image/png", "C");
  const html = inlineHtml(
    `<img src="img\\chart.png"><i style="background:url('img\\\\chart.png')"></i>`,
    ctx(dir),
  );
  assert.equal(html.content, `<img src="${C}"><i style="background:url('${C}')"></i>`);
  // Markdown: `\\` is an escaped backslash (a literal "\" in the file name), `\(` an escaped paren.
  const md = inlineMarkdown("![b](img\\\\chart.png) ![p](a\\(1\\).png)", ctx(dir));
  assert.equal(md.content, `![b](${uri("image/png", "B")}) ![p](${uri("image/png", "P")})`);
  // A backslash cannot climb out of the root either.
  const esc = inlineHtml(`<img src="..\\secret.png">`, ctx(dir));
  assert.equal(esc.warnings[0]!.code, "asset-outside-root");
});

test("reads: special files, unreadable files and swaps after the check are warnings, not crashes", () => {
  const outside = fixture({ "secret.png": "SECRET" });
  const dir = fixture({ "img/a.png": "A", "img/b.png": "B", "locked.png": "L" });
  mkdirSync(join(dir, "dir.png"));
  execFileSync("mkfifo", [join(dir, "fifo.png")]);
  const codes = (html: string, loader?: AssetLoader) =>
    inlineHtml(html, ctx(dir, "index", loader)).warnings.map((w) => w.code);

  assert.deepEqual(codes(`<img src="dir.png"><img src="fifo.png">`), ["asset-missing", "asset-missing"]);
  if (process.getuid?.() !== 0) {
    chmodSync(join(dir, "locked.png"), 0);
    assert.deepEqual(codes(`<img src="locked.png">`), ["asset-unreadable"]);
  }

  // The file is replaced by another one between the check and the open-time identity check.
  const swapFile = new AssetLoader(dir, {
    onOpen: (real) => {
      renameSync(real, real + ".old");
      writeFileSync(real, "other");
    },
  });
  assert.deepEqual(codes(`<img src="img/a.png">`, swapFile), ["asset-unreadable"]);

  // The folder is swapped for a symlink pointing outside the root after the file was opened.
  const swapDir = new AssetLoader(dir, {
    onOpen: () => {
      renameSync(join(dir, "img"), join(dir, "img-old"));
      symlinkSync(outside, join(dir, "img"));
      writeFileSync(join(outside, "b.png"), "OUTSIDE");
    },
  });
  const res = inlineHtml(`<img src="img/b.png">`, ctx(dir, "index", swapDir));
  assert.deepEqual(
    res.warnings.map((w) => w.code),
    ["asset-outside-root"],
  );
  assert.equal(res.content, `<img src="img/b.png">`);
});

test("budget: inlining stops before the upload exceeds the limit (no huge strings)", () => {
  const png = Buffer.alloc(60 * 1024, 1);
  const dir = fixture({ "a.png": png });
  const srcset = Array.from({ length: 7500 }, (_, i) => `a.png ${i + 1}w`).join(", ");
  const html = `<img srcset="${srcset}" sizes="100vw"><style>.x{background:url(a.png)}</style>`;
  const c = ctx(dir);
  c.budget = new InlineBudget(LIMITS.maxTotalBytes, Buffer.byteLength(html));
  const res = inlineHtml(html, c);
  assert.equal(c.budget.exceeded, true);
  // The upload fails as too-large; what was rewritten before the budget ran out stays within it.
  assert.ok(Buffer.byteLength(res.content) <= LIMITS.maxTotalBytes);
  assert.ok(c.budget.attempted > LIMITS.maxTotalBytes);
});

/** Inlines `html` with an unlimited budget, then at exactly the resulting size and one byte less. */
function boundary(html: string, dir: string, limit?: number) {
  const run = (lim: number) => {
    const c = ctx(dir);
    c.budget = new InlineBudget(lim, Buffer.byteLength(html));
    return { res: inlineHtml(html, c), budget: c.budget };
  };
  const full = run(Number.MAX_SAFE_INTEGER);
  const size = Buffer.byteLength(full.res.content);
  assert.equal(full.budget.used, size, "the budget tracks the exact serialized size");
  if (limit !== undefined) assert.equal(size, limit);
  const exact = run(size);
  assert.equal(exact.budget.exceeded, false);
  assert.equal(exact.res.content, full.res.content);
  const under = run(size - 1);
  assert.equal(under.budget.exceeded, true);
  return full.res.content;
}

test("budget: charges the exact serialized edit (entities, added quotes, srcset separators)", () => {
  const dir = fixture({ "a.png": "A" });
  const A = uri("image/png", "A");
  // Entity-encoded reference: the edit is 3 bytes larger than the source span, the decoded URL 21.
  const tag = `<img src="&#97;&#46;&#112;n&#103;">`;
  const pad = "x".repeat(LIMITS.maxTotalBytes - (Buffer.byteLength(tag) + 3) - "<p></p>".length);
  const page = `<p>${pad}</p>${tag}`;
  assert.equal(boundary(page, dir, LIMITS.maxTotalBytes), `<p>${pad}</p><img src="${A}">`);
  // Unquoted value (quotes added with the replacement) and a srcset: only the URLs change.
  assert.equal(
    boundary(`<img src=a.png srcset="a.png 1x,a.png 2x">`, dir),
    `<img src="${A}" srcset="${A} 1x,${A} 2x">`,
  );
});

test("markdown raw HTML comes from marked's html tokens of the original source", () => {
  const dir = fixture({ "a=.png": "Q", "a.png": "A" });
  // (a) Not a tag for marked (invalid unquoted value): the server shows it as text, so it stays text.
  const text = "text <img src=a=.png> text\n";
  assert.deepEqual(renderedSrcs(text), []);
  assert.equal(inlineMarkdown(text, ctx(dir)).content, text);
  // (b) An unclosed <textarea> inside a fenced code block does not hide a later real <img>.
  const md = '```html\n<textarea>\n```\n\n<img src="a.png" alt="x">\n';
  assert.deepEqual(renderedSrcs(md), ["a.png"]);
  const out = inlineMarkdown(md, ctx(dir)).content;
  assert.equal(out, md.replace('src="a.png"', `src="${uri("image/png", "A")}"`));
  assert.deepEqual(renderedSrcs(out), [uri("image/png", "A")]);
  // CRLF sources and a BOM map back to the right offsets.
  const crlf = "\uFEFF# T\r\n\r\n> ![q](a.png)\r\n> <img src=a.png>\r\n";
  assert.equal(
    inlineMarkdown(crlf, ctx(dir)).content,
    `\uFEFF# T\r\n\r\n> ![q](${uri("image/png", "A")})\r\n> <img src="${uri("image/png", "A")}">\r\n`,
  );
});

test("CSS: an escaped CRLF/CR/FF continues a string; url() after it stays inside the string", () => {
  for (const nl of ["\r\n", "\r", "\n", "\f"]) {
    const css = `.x::before { content: "a\\${nl}url(a.png)" } .y { background: url(a.png) }`;
    const found = findCssUrls(css).map((u) => css.slice(u.start, u.end));
    assert.deepEqual(found, ["a.png"], JSON.stringify(nl));
    assert.equal(css.slice(findCssUrls(css)[0]!.start - 4, findCssUrls(css)[0]!.start), "url(");
    assert.ok(findCssUrls(css)[0]!.start > css.indexOf(".y"));
  }
  const dir = fixture({ "a.png": "A" });
  const html = `<style>.x::before{content:"a\\\r\nurl(a.png)"} .y{background:url(a.png)}</style>`;
  assert.equal(
    inlineHtml(html, ctx(dir)).content,
    `<style>.x::before{content:"a\\\r\nurl(a.png)"} .y{background:url(${uri("image/png", "A")})}</style>`,
  );
});

test("fragments: percent-encoded per code point; valid escapes kept", () => {
  assert.equal(safeFragment("😃"), "%F0%9F%98%83");
  assert.equal(safeFragment("a%20b%zz é"), "a%20b%25zz%20%C3%A9");
  assert.equal(safeFragment("\uD800x"), "%EF%BF%BDx");
  const dir = fixture({ "sprite.svg": "<svg/>" });
  assert.equal(
    inlineHtml(`<img src="sprite.svg#😃">`, ctx(dir)).content,
    `<img src="${uri("image/svg+xml", "<svg/>")}#%F0%9F%98%83">`,
  );
});

test("deep nesting: no stack overflow (HTML walk is iterative; marked failures are a warning)", () => {
  const dir = fixture({ "a.png": "A" });
  const html = "<div>".repeat(10_000) + `<img src="a.png">` + "</div>".repeat(10_000);
  const res = inlineHtml(html, ctx(dir));
  assert.equal(res.inlined.length, 1);

  const quotes = ">".repeat(10_000) + " ![a](a.png)\n";
  const md = inlineMarkdown(quotes, ctx(dir));
  assert.equal(md.content, quotes);
  assert.deepEqual(
    md.warnings.map((w) => w.code),
    ["asset-inline-failed"],
  );
  // Nesting marked can lex is walked without recursion.
  const nested = "> ".repeat(300) + "![a](a.png)\n";
  assert.equal(
    inlineMarkdown(nested, ctx(dir)).content,
    "> ".repeat(300) + `![a](${uri("image/png", "A")})\n`,
  );
});

test("markdown candidate discovery is linear: 20,000 '![' in well under 2 s", () => {
  const dir = fixture({ "a.png": "A" });
  const md = "![".repeat(20_000) + "\n\n![ok](a.png)\n";
  const t0 = performance.now();
  const res = inlineMarkdown(md, ctx(dir));
  assert.ok(performance.now() - t0 < 2000, `${performance.now() - t0} ms`);
  assert.ok(res.content.endsWith(`![ok](${uri("image/png", "A")})\n`));
});

test("dotfiles, dot-folders and node_modules are never inlined (as in folder uploads)", () => {
  const dir = fixture({ ".hidden/a.png": "H", ".b.png": "B", "node_modules/x/a.png": "N", "ok.png": "O" });
  symlinkSync(join(dir, ".hidden", "a.png"), join(dir, "link.png"));
  const res = inlineHtml(
    `<img src=".hidden/a.png"><img src=".b.png"><img src="node_modules/x/a.png"><img src="link.png"><img src="ok.png">`,
    ctx(dir),
  );
  assert.deepEqual(
    res.warnings.map((w) => w.code),
    ["asset-excluded", "asset-excluded", "asset-excluded", "asset-excluded"],
  );
  assert.deepEqual(
    res.inlined.map((a) => a.file),
    ["ok.png"],
  );
});

test("foreign <template> (SVG/MathML) has no content fragment: no crash", () => {
  const dir = fixture({ "a.png": "A" });
  for (const html of [
    `<svg><template></template></svg><img src=a.png>`,
    `<math><template><mi>x</mi></template></math><img src=a.png>`,
    `<template><img src=a.png></template>`,
  ]) {
    const res = inlineHtml(html, ctx(dir));
    assert.equal(res.inlined[0]?.refs, 1, html);
  }
});

test("srcset/style read files lazily: at most a couple of loads before the budget stops", () => {
  const files: Record<string, Buffer> = {};
  for (let i = 0; i < 12; i++) files[`big${i}.png`] = Buffer.alloc(2 * 1024 * 1024 - 1, i);
  const dir = fixture(files);
  const names = Object.keys(files);
  for (const html of [
    `<img srcset="${names.map((f, i) => `${f} ${i + 1}x`).join(", ")}">`,
    `<div style="${names.map((f) => `background-image: url(${f});`).join(" ")}"></div>`,
  ]) {
    let opens = 0;
    const c = ctx(dir, "index", new AssetLoader(dir, { onOpen: () => opens++ }));
    c.budget = new InlineBudget(LIMITS.maxTotalBytes, Buffer.byteLength(html));
    const res = inlineHtml(html, c);
    assert.equal(c.budget.exceeded, true);
    assert.ok(Buffer.byteLength(res.content) <= LIMITS.maxTotalBytes);
    assert.ok(opens <= 3, `${opens} files opened`);
  }
});

test("exclusions apply to the path as written: node_modules/../a.png, .hidden/../a.png", () => {
  const dir = fixture({ "a.png": "A", "sub/x.txt": "" });
  const res = inlineHtml(
    `<img src="node_modules/../a.png"><img src=".hidden/../a.png"><img src="./a.png"><img src="sub/../a.png">`,
    ctx(dir),
  );
  assert.deepEqual(
    res.warnings.map((w) => w.code),
    ["asset-excluded", "asset-excluded"],
  );
  assert.equal(res.inlined[0]!.refs, 2);
});

test("markdown destinations: Unicode spaces belong to it; angle form and titles; never partial", () => {
  const dir = fixture({ "a b.png": "N", "a b.png": "S", "a.png": "A" });
  const N = uri("image/png", "N");
  assert.equal(inlineMarkdown("![a](a b.png)", ctx(dir)).content, `![a](${N})`);
  assert.equal(inlineMarkdown("![a](a b.png 'title')", ctx(dir)).content, `![a](${N} 'title')`);
  assert.equal(
    inlineMarkdown('![s](<a b.png> "t") ![p](a.png (paren title))', ctx(dir)).content,
    `![s](<${uri("image/png", "S")}> "t") ![p](${uri("image/png", "A")} (paren title))`,
  );
});

test("markdown: entity-encoded destinations resolve as the rendered <img src> decodes them", () => {
  const dir = fixture({ "a&b.png": "AMP", "a&amp;b.png": "LITERAL" });
  const md = "![a](a&amp;b.png)\n";
  assert.deepEqual(renderedSrcs(md), ["a&amp;b.png"]); // HTML-escaped in the output: the URL is a&b.png
  assert.equal(inlineMarkdown(md, ctx(dir)).content, `![a](${uri("image/png", "AMP")})\n`);
});

test("markdown tables: an escaped pipe in one cell does not stop later cells and rows", () => {
  const dir = fixture({ "a.png": "A" });
  const A = uri("image/png", "A");
  const md = [
    "| escaped \\| pipe | ![a](a.png) |",
    "| --- | --- |",
    "| x \\| y | ![b](a.png) |",
    "| ![c](a.png) | <img src=a.png> |",
    "",
  ].join("\n");
  const res = inlineMarkdown(md, ctx(dir));
  assert.equal(res.inlined[0]!.refs, 4);
  assert.deepEqual(renderedSrcs(res.content), [A, A, A, A]);
  assert.deepEqual(renderedSrcs(md), ["a.png", "a.png", "a.png", "a.png"]);
});

/** `src` and `srcset` values of the rendered images, in order. */
function renderedImageAttrs(md: string): string[] {
  const html = renderMarkdown(md, "t").html;
  return [...html.matchAll(/<(?:img|source)\b[^>]*>/g)].flatMap((m) =>
    [...m[0].matchAll(/\b(src|srcset)="([^"]*)"/g)].map((a) => `${a[1]}=${a[2]}`),
  );
}

test("property: the server render of the inlined doc equals the original's with local images swapped", () => {
  const dir = fixture({ "a.png": "A" });
  const A = uri("image/png", "A");
  const rawText = [
    "textarea",
    "style",
    "xmp",
    "title",
    "noscript",
    "noembed",
    "noframes",
    "plaintext",
    "script",
    "iframe",
    "select",
    "option",
    "template",
    "svg",
    "math",
    "table",
  ];
  const inputs = [
    ...rawText.flatMap((t) => [
      `text <${t}><img src=a.png></${t}> text\n`,
      `<${t}>\n<img src="a.png">\n</${t}>\n`,
      `text <${t}>![m](a.png)</${t}> text\n`,
    ]),
    "text <img src=a=.png> text\n<img src=a.png>",
    '```\n<textarea>\n```\n\n<img src="a.png">\n',
    ">     ![code](a.png)\n\n> ![quote](a.png)\n",
    "- item\n\n      ![code](a.png)\n\n- item\n\n  ![para](a.png)\n",
    "![unclosed](a.png\n\n`![span](a.png)` ![ok](a.png)\n",
    '<!-- <img src=a.png> -->\n\n<div>\n![in html block](a.png)\n<img srcset="a.png 2x" src=a.png>\n</div>\n',
    "[![linked](a.png)](https://x.example) <img src='a.png' alt=\"'\">\n",
    "| a \\| b | ![t](a.png) |\n|---|---|\n| <img src=a.png> | c |\n",
    "\uFEFF# T\r\n\r\n> ![crlf](a.png)\r\n> <img src=a.png>\r\n",
    '<p>\n<img src="a.png" srcset="a.png 1x, https://x.example/b.png 2x">\n</p>\n',
  ];
  for (const md of inputs) {
    const res = inlineMarkdown(md, ctx(dir));
    const before = renderMarkdown(md, "t").html;
    const after = renderMarkdown(res.content, "t").html;
    // Same rendered document once the data: URIs are swapped back: nothing else changed anywhere.
    assert.equal(after.replaceAll(A, "a.png"), before, md);
    // Every local image the server renders was inlined (and only those).
    assert.deepEqual(
      renderedImageAttrs(res.content),
      renderedImageAttrs(md).map((a) => a.replaceAll("a.png", A)),
      md,
    );
  }
});

test("markdown raw-tag discovery stays linear on unclosed or huge attribute values", () => {
  const dir = fixture({ "a.png": "A" });
  for (const md of [
    "<div>\n" + '<img src="'.repeat(20_000) + "\n</div>\n",
    "<div>\n" + '<img src="'.repeat(20_000) + '">\n</div>\n',
  ]) {
    const t0 = performance.now();
    inlineMarkdown(md, ctx(dir));
    assert.ok(performance.now() - t0 < 2000, `${performance.now() - t0} ms`);
  }
});

test("attributes keep their original spelling: only replaced URL spans change (Markdown tables too)", () => {
  const dir = fixture({ "a.png": "A" });
  const A = uri("image/png", "A");
  const md = [
    "| image | text |",
    "| --- | --- |",
    '| <img srcset="a.png 1x, https://example.com/a&#124;b.png 2x"> | keep |',
    "",
  ].join("\n");
  const res = inlineMarkdown(md, ctx(dir));
  assert.equal(res.content, md.replace("a.png 1x", `${A} 1x`));
  const before = renderMarkdown(md, "t").html;
  assert.match(before, /keep/);
  assert.equal(renderMarkdown(res.content, "t").html.replaceAll(A, "a.png"), before);

  const html = `<img srcset="a.png 1x, x&#124;y.png 2x" alt="&amp;"><i style='content:"&#40;";background:url(a.png)'></i><img src=a.png>`;
  assert.equal(
    inlineHtml(html, ctx(dir)).content,
    `<img srcset="${A} 1x, x&#124;y.png 2x" alt="&amp;"><i style='content:"&#40;";background:url(${A})'></i><img src="${A}">`,
  );
});

test("markdown: only URLs the server's sanitiser keeps are read (scheme, srcset descriptor)", () => {
  const dir = fixture({ "foo bar:a.png": "F", "a.png": "A" });
  let opens = 0;
  const loader = () => new AssetLoader(dir, { onOpen: () => opens++ });
  for (const md of ['<img src="foo bar:a.png">\n', '<img srcset="a.png 1q">\n']) {
    assert.deepEqual(renderedImageAttrs(md), [], md); // the server drops the URL
    const res = inlineMarkdown(md, ctx(dir, "x.md", loader()));
    assert.equal(res.content, md);
    assert.deepEqual(res.inlined, []);
  }
  assert.equal(opens, 0, "no file opened for unconfirmed candidates");
  // Per candidate: the 1q candidate is dropped by the server, the 2x one is kept and inlined.
  const md = '<img srcset="a.png 1q, a.png 2x">\n';
  const res = inlineMarkdown(md, ctx(dir, "x.md", loader()));
  assert.equal(res.content, `<img srcset="a.png 1q, ${uri("image/png", "A")} 2x">\n`);
  assert.equal(opens, 1);
});

test("no stack overflow on huge reference counts (140,000 images); warnings are capped", () => {
  const dir = fixture({});
  const table = "| h |\n|---|\n" + "| ![a](https://x.example/a.png) |\n".repeat(140_000);
  assert.equal(inlineMarkdown(table, ctx(dir)).content, table);
  const html = "<img src=missing.png>\n".repeat(140_000);
  const res = inlineHtml(html, ctx(dir));
  assert.equal(res.warnings.length, 100);
  assert.equal(res.omittedWarnings, 139_900);
});

test("budget: an unchanged attribute is never charged (exactly 4 MiB page with a missing srcset)", () => {
  const dir = fixture({});
  const tag = "<img srcset=missing.png>";
  const page = "<!--" + "x".repeat(LIMITS.maxTotalBytes - tag.length - 7) + "-->" + tag;
  assert.equal(Buffer.byteLength(page), LIMITS.maxTotalBytes);
  const c = ctx(dir);
  c.budget = new InlineBudget(LIMITS.maxTotalBytes, Buffer.byteLength(page));
  const res = inlineHtml(page, c);
  assert.equal(c.budget.exceeded, false);
  assert.equal(res.content, page);
  assert.equal(res.warnings[0]!.code, "asset-missing");
});

test("URL trimming follows the URL parser (C0/space), not Unicode whitespace", () => {
  const dir = fixture({ "a.png": "A", " a.png": "N" });
  const N = uri("image/png", "N");
  assert.deepEqual(renderedSrcs("![x](&nbsp;a.png)\n"), [" a.png"]);
  assert.equal(inlineMarkdown("![x](&nbsp;a.png)\n", ctx(dir)).content, `![x](${N})\n`);
  assert.equal(inlineHtml(`<img src="&nbsp;a.png">`, ctx(dir)).content, `<img src="${N}">`);
  // Only the URL itself is replaced; the surrounding whitespace (ignored by browsers) stays.
  assert.equal(
    inlineHtml(`<img src=" a.png\t">`, ctx(dir)).content,
    `<img src=" ${uri("image/png", "A")}\t">`,
  );
});

test("directory-shaped URLs never name a file (a.png/, a.png%2F, ., x/..)", () => {
  const dir = fixture({ "a.png": "A", "sub/x.png": "X" });
  let opens = 0;
  const loader = () => new AssetLoader(dir, { onOpen: () => opens++ });
  const html = `<img src=a.png/><img src="a.png/"><img src="a.png%2F"><img src="a.png/."><img src="sub/.."><img src="./">`;
  const res = inlineHtml(html, ctx(dir, "index", loader()));
  assert.equal(res.content, html);
  assert.deepEqual(new Set(res.warnings.map((w) => w.code)), new Set(["asset-missing"]));
  assert.equal(res.warnings.length, 6);
  for (const md of ["![a](a.png/)\n", "![a](a.png%2F)\n", '<img src="a.png/">\n', "<img src=a.png/>\n"]) {
    const r = inlineMarkdown(md, ctx(dir, "x.md", loader()));
    assert.equal(r.content, md, md);
    assert.deepEqual(r.inlined, [], md);
  }
  assert.equal(opens, 0);
});

/** Attributes of the first element, with data: URIs swapped back to `a.png`. */
function firstAttrs(html: string, A: string): Record<string, string> {
  const doc = parse(html);
  const stack: Node[] = [doc];
  while (stack.length) {
    const n = stack.shift()!;
    if ("tagName" in n && n.tagName === "img")
      return Object.fromEntries(n.attrs.map((a) => [a.name, a.value.replaceAll(A, "a.png")]));
    if ("childNodes" in n) stack.push(...(n.childNodes as Node[]));
  }
  throw new Error("no img");
}

test("unquoted attributes get a delimiter they do not contain (or are left alone)", () => {
  const dir = fixture({ "a.png": "A" });
  const A = uri("image/png", "A");
  const cases: [string, string | null][] = [
    [
      `<img style=background:url(a.png);content:"hello" alt=x>`,
      `<img style='background:url(${A});content:"hello"' alt=x>`,
    ],
    [
      `<img style=background:url(a.png);content:'hi' alt=x>`,
      `<img style="background:url(${A});content:'hi'" alt=x>`,
    ],
    [`<img style=background:url(a.png);content:"a"'b' alt=x>`, null],
  ];
  for (const [html, expected] of cases) {
    let opens = 0;
    const res = inlineHtml(html, ctx(dir, "index", new AssetLoader(dir, { onOpen: () => opens++ })));
    assert.equal(res.content, expected ?? html, html);
    assert.equal(opens, expected ? 1 : 0, "no file read when the attribute cannot be rewritten");
    // Re-parsed, the attributes are the original ones with only the URL swapped.
    assert.deepEqual(firstAttrs(res.content, A), firstAttrs(html, A));
  }
});
