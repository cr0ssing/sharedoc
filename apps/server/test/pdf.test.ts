/**
 * PDF uploads: conversion (child process), the text layer as anchoring sees it, pictures kept apart
 * from the page, limits and refusals. Fixtures in test/fixtures/pdf are made by
 * `node test/fixtures/pdf/make.mjs` (headless Chromium `page.pdf()` from the .html next to them;
 * encrypted.pdf with MuPDF); odd PDFs are made in code (helpers/pdf.ts).
 */
import { readFileSync } from "node:fs";
import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";
import { LIMITS, type RegionAnchor, type TextAnchor, type UploadFile } from "@sharedoc/shared";
import { matchText, parsePage, reanchor, resolveAnchor } from "../src/anchors.ts";
import { PdfConverter, type ConverterOptions } from "../src/pdf/convert.ts";
import { layoutRuns, renderScale, type Char, type TextLine } from "../src/pdf/extract.ts";
import { escapeHtml, textLayer } from "../src/pdf/html.ts";
import { decodeImages, encodeImages, spliceBytes, spliceString } from "../src/pdf/images.ts";
import { checkHtml, prepareViewerHtml } from "../src/policy.ts";
import { decodePdfBase64, prepareUpload, processFiles, processUpload } from "../src/upload.ts";
import { buildIndex, resolveText as bridgeResolve } from "../../web/src/bridge/text-match.js";
import { makePdf } from "./helpers/pdf.ts";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/pdf/${name}`, import.meta.url));
const pdfFile = (name: string, path = name): UploadFile => ({
  path,
  content: fixture(name).toString("base64"),
  encoding: "base64",
});
const bytesFile = (bytes: Uint8Array, path = "a.pdf"): UploadFile => ({
  path,
  content: Buffer.from(bytes).toString("base64"),
  encoding: "base64",
});
const child = (name: string) => new URL(`./fixtures/pdf/children/${name}.ts`, import.meta.url);

const converter = new PdfConverter({ ratePerWindow: 10_000, maxPerAddress: 100 });
const make = (o: Partial<ConverterOptions>) =>
  new PdfConverter({ ratePerWindow: 10_000, maxPerAddress: 100, ...o });

async function convert(name: string, c = converter) {
  const r = await processFiles([pdfFile(name)], c);
  expect(r.issues).toEqual([]);
  const page = r.pages[0]!;
  return {
    ...r,
    page,
    model: parsePage(page.html, "pdf"),
    full: spliceString(page.html, page.images!.inserts),
  };
}

const text = (exact: string, extra: Partial<TextAnchor> = {}): TextAnchor => ({
  type: "text",
  page: "report.pdf",
  exact,
  ...extra,
});

describe("PDF conversion", () => {
  it("converts a PDF into one policy-clean page; the pictures are kept apart, with their offsets", async () => {
    const { page, entry, totalBytes, contentHash: hash, full } = await convert("report.pdf");
    expect(entry).toBe("report.pdf");
    expect(page).toMatchObject({ path: "report.pdf", kind: "pdf", title: "Quarterly Field Report" });
    expect(page.bytes).toBe(fixture("report.pdf").length);
    expect(totalBytes).toBe(page.bytes);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(Buffer.from(page.source as Uint8Array).equals(fixture("report.pdf"))).toBe(true);
    expect(checkHtml(page.html, "report.pdf")).toEqual([]);
    const sections = [...page.html.matchAll(/<section class="pdf-page" id="(page-\d+)"/g)].map((m) => m[1]);
    expect(sections).toEqual(["page-1", "page-2"]);
    // stored: no picture data at all; every picture offset sits right after an `<img … src="`
    expect(page.html).not.toContain("base64");
    const { head, inserts } = page.images!;
    expect(inserts).toHaveLength(2);
    for (const i of inserts) {
      expect(page.html.slice(i.at - 5, i.at + 1)).toBe('src=""');
      expect(i.data).toMatch(/^data:image\/webp;base64,[A-Za-z0-9+/]+=*$/);
    }
    expect(page.html.slice(0, head)).toMatch(/<head>$/);
    // delivered: the same page with its pictures, still policy-clean
    expect(full).toMatch(
      /<img alt="" width="\d+" height="\d+" loading="lazy"[^>]* src="data:image\/webp;base64,/,
    );
    expect(checkHtml(full, "report.pdf")).toEqual([]);
    expect(parsePage(full).text).toBe(parsePage(page.html).text);
    // external http(s) links stay as plain anchors without text
    expect(page.html).toContain('<a href="https://example.com/spec" rel="noreferrer"');
  });

  it("reads the PDF's text in order: lines, columns and pages", async () => {
    const { model } = await convert("report.pdf");
    expect(model.text).toContain(
      "The left column starts here. Measurements were taken at fifteen sites across the northern region",
    );
    // column one ends, column two follows; page one ends, page two follows
    expect(model.text).toContain("affected by interference. The right column continues");
    expect(model.text).toContain("wind direction. Page two begins");
    // ligatures come out as letters, a word hyphenated at a line end is joined
    expect(model.text).toContain("the office staff found five efficient fixes for the flow");
    expect(model.text).toContain("attribute to differences in humidity");
    expect(model.text).not.toMatch(/dif[-‐] ?ferences/);
    // nothing but the text layer is text: no image data, script or link text in the stream
    expect(model.text).not.toMatch(/base64|function|https:/);
  });

  it("resolves quotes over two lines, over the hyphen join and across columns", async () => {
    const { model } = await convert("report.pdf");
    for (const quote of [
      "Measurements were taken at fifteen sites",
      "prevailing wind direction",
      "we attribute to differences in humidity",
      "some readings were affected by interference. The right column continues",
    ]) {
      expect(resolveAnchor(model, text(quote), true)).toMatchObject({ ok: true, anchor: { exact: quote } });
    }
  });

  it("keeps characters outside the BMP (mathematical letters) for selection and matchText", async () => {
    const { model, page } = await convert("selection.pdf");
    expect(model.text).toContain("Measured area 𝐀𝐁 next to 𝑥 values.");
    expect(page.html).not.toContain("�");
    const m = matchText(model.text, "area 𝐀𝐁 next to 𝑥", "", "", null);
    expect(m).toMatchObject({ count: 1, unique: true });
    expect(model.text.slice(m.start, m.end)).toBe("area 𝐀𝐁 next to 𝑥");
    expect(resolveAnchor(model, text("𝐀𝐁 next to 𝑥", { page: "selection.pdf" }), true)).toMatchObject({
      ok: true,
    });
  });

  it("keeps text, region and drawing anchors on a new version of the PDF", async () => {
    const v1 = await convert("report.pdf");
    const v2 = await convert("report-v2.pdf");
    const region: RegionAnchor = {
      type: "region",
      page: "report.pdf",
      selector: "#page-2",
      tag: "section",
      text: "Page two begins",
      rect: { x: 1000, y: 1000, w: 3000, h: 2000 },
      box: { w: 800, h: 1131 },
    };
    expect(resolveAnchor(v1.model, region, true)).toMatchObject({ ok: true });
    const quote = resolveAnchor(v1.model, text("calibrated instruments and a consistent"), true);
    const gone = resolveAnchor(v1.model, text("approved in March"), true);
    expect(quote.ok && gone.ok).toBe(true);
    if (!quote.ok || !gone.ok) return;
    const out = reanchor(
      [
        { id: "t", anchor: quote.anchor },
        { id: "r", anchor: region },
        { id: "g", anchor: gone.anchor },
      ],
      new Map([["report.pdf", v2.page.html]]),
      new Set(["report.pdf"]),
    );
    expect(out.find((o) => o.id === "t")?.status).toBe("anchored");
    expect(out.find((o) => o.id === "r")).toMatchObject({
      status: "anchored",
      anchor: { selector: "#page-2", rect: region.rect },
    });
    expect(out.find((o) => o.id === "g")?.status).toBe("outdated");
  });

  it("keeps a repeated quote on its occurrence across versions, though its run moved (selector hint)", async () => {
    const v1 = await convert("selection.pdf");
    const v2 = await convert("selection-v2.pdf");
    // the hint a selection inside one run gets in the viewer: that run, by position
    const runs = [...parseHTML(v1.page.html).document.querySelectorAll("#page-1 > div.tl > span")];
    const k = runs.findIndex((r) => r.textContent!.startsWith("Second mention")) + 1;
    const selected = text("same words", {
      page: "selection.pdf",
      prefix: "ame words here. Second mention: ",
      suffix: " here. Third mention: same words",
      selector: `#page-1 > div.tl > span:nth-child(${k})`,
    });
    const created = resolveAnchor(v1.model, selected, true);
    expect(created).toMatchObject({ ok: true, anchor: { selector: "#page-1" } });
    if (!created.ok) return;
    // the resolved context is read from where the quote was found
    expect((created.anchor as TextAnchor).prefix).toMatch(/Second mention: $/);
    // in v2 the run at that position is "First mention: …": the page-wide hint still finds the second
    for (const anchor of [created.anchor, selected]) {
      const [out] = reanchor(
        [{ id: "t", anchor }],
        new Map([["selection.pdf", v2.page.html]]),
        new Set(["selection.pdf"]),
      );
      expect(out).toMatchObject({ status: "anchored", anchor: { selector: "#page-1" } });
      expect((out!.anchor as TextAnchor).prefix).toMatch(/Second mention: $/);
    }
  });

  it("leaves the hint of uploaded HTML that merely looks like a PDF text layer alone (bridge agrees)", () => {
    // markup shaped like a converted PDF, uploaded as HTML; the hint `#two` singles out the second
    // occurrence although the prefix points at the first
    const html =
      '<!doctype html><html><head><title>t</title></head><body><section class="pdf-page" id="page-1"><div class="tl">' +
      '<span id="one">Alpha same words here</span> <span id="two">Beta same words here</span></div></section></body></html>';
    const quote = text("same words", { page: "index.html", prefix: "Alpha ", selector: "#two" });
    const second = (t: string) => t.indexOf("same words", t.indexOf("same words") + 1);
    const asHtml = parsePage(html);
    const created = resolveAnchor(asHtml, quote, true);
    expect(created).toMatchObject({ ok: true, anchor: { selector: "#two" } });
    expect((created as { anchor: TextAnchor }).anchor.prefix).toMatch(/Beta $/);
    const stored = (created as { anchor: TextAnchor }).anchor;
    // re-anchoring on a new version keeps it there too
    const [again] = reanchor([{ id: "t", anchor: stored }], new Map([["index.html", html]]));
    expect(again).toMatchObject({ status: "anchored", anchor: { selector: "#two" } });
    expect((again!.anchor as TextAnchor).prefix).toMatch(/Beta $/);
    // the bridge, given the stored anchor, highlights the same occurrence
    const { document } = parseHTML(html) as unknown as { document: Document };
    const idx = buildIndex(document.body);
    const bridge = bridgeResolve(idx, stored, document.querySelector("#two"));
    expect(bridge).toEqual([second(asHtml.text), second(asHtml.text) + "same words".length]);
    // only a page stored as a converted PDF gets the page-wide hint
    expect(resolveAnchor(parsePage(html, "pdf"), quote, true)).toMatchObject({
      ok: true,
      anchor: { selector: "#page-1" },
    });
  });

  it("converts a PDF without text: pictures only, nothing to select", async () => {
    const { page, model, full } = await convert("scanned.pdf");
    expect(page.html).toContain('id="page-1"');
    expect(full).toContain("data:image/webp;base64,");
    expect(model.text).toBe("");
    expect(page.title).toBe("scanned");
  });

  it("renders very wide, very tall and nearly flat pages within the picture limits", async () => {
    const wide = makePdf([
      { w: 14400, h: 36, text: [{ x: 10, y: 20, s: "a wide banner page" }] },
      { w: 36, h: 14400 },
      { w: 14400, h: 0.5 },
      { w: 0.5, h: 0.5 },
    ]);
    const r = await processFiles([bytesFile(wide)], converter);
    expect(r.issues).toEqual([]);
    const sizes = [...r.pages[0]!.html.matchAll(/<img alt="" width="(\d+)" height="(\d+)"/g)].map((m) => [
      Number(m[1]),
      Number(m[2]),
    ]);
    expect(sizes).toHaveLength(4);
    for (const [w, h] of sizes) {
      expect(w).toBeGreaterThanOrEqual(1);
      expect(h).toBeGreaterThanOrEqual(1);
      expect(Math.max(w!, h!)).toBeLessThanOrEqual(16_000);
    }
    expect(parsePage(r.pages[0]!.html).text).toContain("a wide banner page");
  });

  it("caps both picture sides and the pixel count before rendering, rounding included", () => {
    const opts = { scale: 2, maxPixels: 2_500_000, maxSide: 16_000 };
    for (const [w, h] of [
      [14_400, 36],
      [36, 14_400],
      [14_400, 14_400],
      [200_000, 1],
      [612, 792],
      [1e-3, 1e-3],
    ] as const) {
      const s = renderScale(w, h, opts)!;
      expect(s).toBeGreaterThan(0);
      // MuPDF rounds the box outwards: at most one pixel more on each edge
      expect(Math.ceil(w * s) + 2).toBeLessThanOrEqual(opts.maxSide);
      expect(Math.ceil(h * s) + 2).toBeLessThanOrEqual(opts.maxSide);
      expect(w * s * h * s).toBeLessThanOrEqual(opts.maxPixels + 1e-6);
    }
    expect(renderScale(0, 10, opts)).toBeNull();
    expect(renderScale(Number.NaN, 10, opts)).toBeNull();
    expect(renderScale(Infinity, 10, opts)).toBeNull();
  });

  it("makes text, title and link targets from the PDF inert (without relying on the policy check)", async () => {
    const hostile = `</span><script>alert("x")</script>&amp; '"<b onmouseover=alert(1)>`;
    const title = `</title><script>alert("t")</script>"'&<!--`;
    const uri = `https://example.com/a"><script>alert(1)</script>'x`;
    const evil = makePdf(
      [
        {
          w: 600,
          h: 200,
          text: [{ x: 10, y: 30, size: 10, s: hostile }],
          links: [{ x: 10, y: 50, w: 100, h: 20, uri }],
        },
      ],
      { title },
    );
    const r = await processFiles([bytesFile(evil)], converter);
    expect(r.issues).toEqual([]);
    const page = r.pages[0]!;
    const full = spliceString(page.html, page.images!.inserts);
    const { document } = parseHTML(full) as unknown as { document: Document };
    // exactly one script: the fit script the converter writes; no event handler attributes anywhere
    expect(document.querySelectorAll("script")).toHaveLength(1);
    expect(document.querySelector("script")!.textContent).toContain("measureText");
    for (const el of document.querySelectorAll("*"))
      for (const a of el.attributes)
        expect(a.name.startsWith("on"), `${el.localName}[${a.name}]`).toBe(false);
    // the text, title and link target are exactly the PDF's, as text and attribute values
    expect(document.title).toBe(title.replace(/\s+/g, " ").trim());
    expect(document.querySelector(".tl > span")!.textContent).toBe(hostile);
    const links = document.querySelectorAll("a");
    expect(links).toHaveLength(1);
    expect(links[0]!.getAttribute("href")).toBe(uri);
    expect(links[0]!.textContent).toBe("");
    // no markup from the PDF survives as markup in the source either
    expect(full).not.toMatch(/<script>alert|<b |<\/title><script/);
    expect(escapeHtml(`a"<>&`)).toBe("a&quot;&lt;&gt;&amp;");
  });

  it("escapes text in the text layer", () => {
    const html = textLayer({
      width: 100,
      runs: [
        {
          x: 1,
          y: 1,
          w: 50,
          h: 10,
          g: 40,
          size: 9,
          text: '</span><script>alert("x")</script>&amp;',
          family: "sans",
          bold: false,
          italic: false,
          angle: 0,
          sep: "\n",
        },
      ],
    });
    expect(html).toContain("&lt;/span&gt;&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;amp;");
  });
});

describe("PDF line ends (layoutRuns)", () => {
  const font = { isMono: () => false, isSerif: () => false, isBold: () => false, isItalic: () => false };
  /** One line of glyphs 5 pt wide from x = 10, block `block`. */
  const line = (s: string, y: number, block = 1): TextLine => ({
    block,
    dir: [1, 0],
    chars: [...s].map((c, i): Char => ({
      c,
      x0: 10 + i * 5,
      x1: 14 + i * 5,
      y0: y,
      y1: y + 9,
      size: 9,
      font,
    })),
  });
  const textOf = (lines: TextLine[]) =>
    layoutRuns(lines, 1000, 1000)
      .map((r) => r.sep + r.text)
      .join("")
      .replace(/^\n/, "");

  it("joins a word hyphenated at a line end when the next line goes on in lower case", () => {
    expect(textOf([line("an exam-", 10), line("ple of it", 20)])).toBe("an example of it");
    // the same paragraph broken elsewhere (a later version, another width) reads the same
    expect(textOf([line("an example", 10), line("of it", 20)])).toBe("an example\nof it");
    expect(textOf([line("an example of it", 10)])).toBe("an example of it");
    // and quotes across the old break match both
    for (const t of ["an example\nof it", "an example of it"])
      expect(matchText(t.replace(/\n/g, " "), "example of", "", "", null).unique).toBe(true);
  });

  it("keeps the hyphen when the next line starts in upper case, is another block or a number", () => {
    expect(textOf([line("the Franco-", 10), line("Prussian war", 20)])).toBe("the Franco-\nPrussian war");
    expect(textOf([line("see page-", 10), line("next block", 20, 2)])).toBe("see page-\nnext block");
    expect(textOf([line("range 3-", 10), line("4 items", 20)])).toBe("range 3-\n4 items");
  });

  it("joins a compound broken at its own hyphen (known limit: 'well-known' reads 'wellknown')", () => {
    expect(textOf([line("a well-", 10), line("known fact", 20)])).toBe("a wellknown fact");
  });

  it("always removes a soft hyphen at a line end and joins the word", () => {
    expect(textOf([line("an exam­", 10), line("ple of it", 20)])).toBe("an example of it");
    // whatever follows: upper case too (the break was only ever a possible one)
    expect(textOf([line("the Bundes­", 10), line("Tag met", 20)])).toBe("the BundesTag met");
    // at the end of a block: dropped, no join
    expect(textOf([line("last word­", 10), line("Next block", 20, 2)])).toBe("last word\nNext block");
    // inside a line: invisible
    expect(textOf([line("in­side", 10)])).toBe("inside");
  });
});

describe("PDF pictures apart from the page (images.ts)", () => {
  const html =
    '<!doctype html><html><head><title>t</title></head><body><img src=""><p>x</p><img src=""></body></html>';
  const first = html.indexOf('src="') + 5;
  const second = html.lastIndexOf('src="') + 5;
  const inserts = [
    { at: first, data: "data:image/webp;base64,AAAA" },
    { at: second, data: "data:image/webp;base64,BBBB" },
  ];
  const head = html.indexOf("<head>") + 6;

  it("round-trips and splices at the recorded offsets only", () => {
    const decoded = decodeImages(encodeImages(head, inserts), html.length);
    expect(decoded.head).toBe(head);
    expect(decoded.at).toEqual([first, second]);
    const full = spliceBytes(html, decoded).toString("utf8");
    expect(full).toBe(spliceString(html, inserts));
    expect(full).toContain(
      '<img src="data:image/webp;base64,AAAA"><p>x</p><img src="data:image/webp;base64,BBBB">',
    );
  });

  it("does not look at the content: text that looks like a placeholder stays text", () => {
    const tricky = `<!doctype html><html><head></head><body><p>src="" data:image/webp;base64, SDPDFIMG1</p><img src=""></body></html>`;
    const at = tricky.lastIndexOf('src="') + 5;
    const decoded = decodeImages(
      encodeImages(tricky.indexOf("<head>") + 6, [{ at, data: "data:image/webp;base64,QQ==" }]),
      tricky.length,
    );
    const full = spliceBytes(tricky, decoded).toString("utf8");
    expect(full).toContain(
      '<p>src="" data:image/webp;base64, SDPDFIMG1</p><img src="data:image/webp;base64,QQ==">',
    );
  });

  it("puts the viewer's CSP and marker at the recorded head offset, before the pictures", () => {
    const viewer = prepareViewerHtml(html, head);
    expect(viewer.html.indexOf("<head>") + 6).toBe(
      viewer.html.indexOf('<meta http-equiv="Content-Security-Policy"'),
    );
    expect(viewer.at).toBe(head);
    // same place as found by parsing
    expect(prepareViewerHtml(html).at).toBe(head);
  });

  it("refuses malformed picture objects", () => {
    const good = encodeImages(head, inserts);
    expect(() => decodeImages(Buffer.from("nope"), html.length)).toThrow();
    expect(() => decodeImages(good, first)).toThrow(); // an offset past the page
    expect(() => decodeImages(Buffer.concat([good, Buffer.from("x")]), html.length)).toThrow();
    expect(() => decodeImages(good.subarray(0, good.length - 1), html.length)).toThrow();
    expect(() => encodeImages(head, [inserts[1]!, inserts[0]!])).toThrow();
    expect(() => encodeImages(head, [{ at: first, data: "javascript:alert(1)" }])).toThrow();
  });
});

describe("PDF uploads: refusals and limits", () => {
  const codes = async (files: UploadFile[], c = converter) =>
    (await processFiles(files, c)).issues.map((i) => i.code);

  it("refuses files that are not PDFs, encrypted PDFs and broken base64", async () => {
    const html = Buffer.from("<!doctype html><title>x</title><p>not a pdf</p>").toString("base64");
    expect(await codes([{ path: "a.pdf", content: html, encoding: "base64" }])).toEqual(["pdf-invalid"]);
    const truncated = fixture("report.pdf").subarray(0, 600).toString("base64");
    expect(await codes([{ path: "a.pdf", content: truncated, encoding: "base64" }])).toEqual(["pdf-invalid"]);
    expect(await codes([pdfFile("encrypted.pdf")])).toEqual(["pdf-encrypted"]);
    expect(await codes([{ path: "a.pdf", content: "%%%not base64", encoding: "base64" }])).toEqual([
      "invalid-encoding",
    ]);
    expect(await codes([{ path: "a.pdf", content: fixture("report.pdf").toString("latin1") }])).toEqual([
      "invalid-encoding",
    ]);
    expect(await codes([{ path: "a.html", content: "PGI+eDwvYj4=", encoding: "base64" }])).toEqual([
      "invalid-encoding",
    ]);
  });

  it("validates base64 strictly: length, padding, alphabet, trailing bits", () => {
    const ok = (s: string) => decodePdfBase64(s).ok;
    expect(ok("QUJD")).toBe(true);
    expect(ok("QUI=")).toBe(true);
    expect(ok("QQ==")).toBe(true);
    expect(ok("QUJ\nD")).toBe(true); // line-wrapped
    expect(ok("QUJ")).toBe(false); // length
    expect(ok("QQ=")).toBe(false);
    expect(ok("Q===")).toBe(false); // padding
    expect(ok("QQ==QUJD")).toBe(false); // padding in the middle
    expect(ok("Q=QQ")).toBe(false);
    expect(ok("QR==")).toBe(false); // stray bits: not the canonical encoding of what it decodes to
    expect(ok("-_-_")).toBe(false); // base64url alphabet
    expect(ok("QU*D")).toBe(false);
  });

  it("checks the decoded size exactly: the limit passes, one byte more does not", () => {
    const at = Buffer.alloc(LIMITS.maxPdfBytes, 1).toString("base64");
    const over = Buffer.alloc(LIMITS.maxPdfBytes + 1, 1).toString("base64");
    expect(decodePdfBase64(at)).toMatchObject({ ok: true });
    expect(decodePdfBase64(over)).toEqual({ ok: false, code: "pdf-too-large" });
    const big = "A".repeat(Math.ceil(LIMITS.maxPdfBytes / 3) * 4 + 8);
    expect(decodePdfBase64(big)).toEqual({ ok: false, code: "pdf-too-large" });
  });

  it("refuses a PDF together with other files", async () => {
    expect(await codes([pdfFile("report.pdf"), { path: "index.html", content: "<p>x</p>" }])).toEqual([
      "pdf-mixed",
    ]);
    expect(await codes([pdfFile("report.pdf"), pdfFile("scanned.pdf")])).toEqual(["pdf-mixed"]);
  });

  it("refuses PDFs over the byte and page limits", async () => {
    const big = "A".repeat(Math.ceil(LIMITS.maxPdfBytes / 3) * 4 + 4);
    expect(await codes([{ path: "a.pdf", content: big, encoding: "base64" }])).toEqual(["pdf-too-large"]);
    const onePage = make({ pdf: { ...converter.options.pdf, maxPages: 1 } });
    expect(await codes([pdfFile("report.pdf")], onePage)).toEqual(["pdf-too-many-pages"]);
  });

  it("refuses text uploads over the size limit before rendering or parsing them", () => {
    // over the limit and full of things the policy and the renderer would report: only the size is
    const md = `${"> ".repeat(200_000)}x\n<form></form>\n${"y".repeat(LIMITS.maxTotalBytes)}`;
    const r = processUpload([{ path: "index.md", content: md }]);
    expect(r.issues.map((i) => i.code)).toEqual(["too-large"]);
    expect(r.pages).toEqual([]);
    const html = `<form></form>${"<p>x</p>".repeat(LIMITS.maxTotalBytes / 8)}`;
    expect(processUpload([{ path: "index.html", content: html }]).issues.map((i) => i.code)).toEqual([
      "too-large",
    ]);
  });

  it("renders pictures coarser to fit their budget, and refuses what cannot fit", async () => {
    const full = await convert("report.pdf");
    const size = full.page.images!.inserts.reduce((n, i) => n + (i.data.length * 3) / 4, 0);
    const tight = make({ maxImageBytes: Math.round(size * 0.6) });
    const fitted = await processFiles([pdfFile("report.pdf")], tight);
    expect(fitted.issues).toEqual([]);
    const fittedSize = fitted.pages[0]!.images!.inserts.reduce((n, i) => n + (i.data.length * 3) / 4, 0);
    expect(fittedSize).toBeLessThanOrEqual(Math.round(size * 0.6) + 4);
    const tiny = make({ maxImageBytes: 2_000 });
    const refused = await processFiles([pdfFile("report.pdf")], tiny);
    expect(refused.issues).toMatchObject([
      { code: "pdf-too-large", message: expect.stringMatching(/pictures.*page 1/) },
    ]);
    expect(tiny.load).toEqual({ running: 0, tickets: 0, queued: 0 });
  });

  it("stops at the first page whose text layer overruns the parse budget (the child is killed)", async () => {
    const small = make({ maxTextBytes: 4_000 });
    const r = await processFiles([pdfFile("report.pdf")], small);
    expect(r.issues).toMatchObject([
      { code: "pdf-too-large", message: expect.stringMatching(/text and layout.*page 1/) },
    ]);
    expect(small.load).toEqual({ running: 0, tickets: 0, queued: 0 });
  });

  it("kills a conversion above the memory ceiling", async () => {
    if (process.platform !== "linux") return; // enforced on Linux only (see convert.ts)
    const lean = make({ memoryLimitBytes: 40 * 1024 * 1024, memoryPollMs: 10 });
    expect(await codes([pdfFile("report.pdf")], lean)).toEqual(["pdf-too-complex"]);
    expect(lean.load).toEqual({ running: 0, tickets: 0, queued: 0 });
    // with the default ceiling the same file converts, and its peak is reported
    const r = await converter.convert("report.pdf", fixture("report.pdf"), "report");
    expect(r.ok && r.peakRss > 0).toBe(true);
  });

  it("stops a conversion at its time limit", async () => {
    const slow = make({ timeoutMs: 5 });
    expect(await codes([pdfFile("report.pdf")], slow)).toEqual(["pdf-timeout"]);
    const silent = make({ timeoutMs: 1_000, child: child("silent") });
    const t0 = Date.now();
    expect(await codes([pdfFile("report.pdf")], silent)).toEqual(["pdf-timeout"]);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(silent.load).toEqual({ running: 0, tickets: 0, queued: 0 });
  });

  it("turns a crashing child and unusable messages into specific refusals", async () => {
    expect(await codes([pdfFile("report.pdf")], make({ child: child("crash") }))).toEqual(["pdf-crashed"]);
    expect(await codes([pdfFile("report.pdf")], make({ child: child("malformed") }))).toEqual([
      "pdf-bad-output",
    ]);
    const flood = make({ child: child("flood") });
    expect(await codes([pdfFile("report.pdf")], flood)).toEqual(["pdf-bad-output"]);
    expect(flood.load).toEqual({ running: 0, tickets: 0, queued: 0 });
  });

  it("runs a bounded number of conversions and refuses beyond its tickets", async () => {
    const one = make({ concurrency: 1, maxQueue: 1 });
    const results = await Promise.all([1, 2, 3].map(() => codes([pdfFile("report.pdf")], one)));
    expect(results.filter((r) => r.length === 0)).toHaveLength(2);
    expect(results.filter((r) => r[0] === "pdf-busy")).toHaveLength(1);
    // the slots are free again afterwards
    expect(one.load).toEqual({ running: 0, tickets: 0, queued: 0 });
    expect(await codes([pdfFile("scanned.pdf")], one)).toEqual([]);
  });

  it("limits tickets per client address and conversions per address and window", async () => {
    const c = new PdfConverter({ maxPerAddress: 1, ratePerWindow: 2 });
    const held = c.reserve("10.0.0.1");
    expect(held.ok).toBe(true);
    expect(c.reserve("10.0.0.1")).toMatchObject({ ok: false, issue: { code: "pdf-busy" } });
    expect(c.reserve("10.0.0.2").ok).toBe(true); // another address
    if (held.ok) held.ticket.release(); // unused: its rate-limit hit is given back
    const opts = { address: "10.0.0.1" };
    expect((await c.convert("a.pdf", fixture("scanned.pdf"), "a", opts)).ok).toBe(true);
    expect((await c.convert("a.pdf", fixture("scanned.pdf"), "a", opts)).ok).toBe(true);
    expect(await c.convert("a.pdf", fixture("scanned.pdf"), "a", opts)).toMatchObject({
      ok: false,
      issue: { code: "pdf-rate-limited" },
    });
  });

  it("gives up waiting for a slot at the queue deadline", async () => {
    const c = make({
      concurrency: 1,
      maxQueue: 4,
      queueTimeoutMs: 200,
      timeoutMs: 3_000,
      child: child("silent"),
    });
    const running = c.convert("a.pdf", fixture("scanned.pdf"), "a");
    await new Promise((r) => setTimeout(r, 50));
    const t0 = Date.now();
    const waited = await c.convert("b.pdf", fixture("scanned.pdf"), "b");
    expect(waited).toMatchObject({
      ok: false,
      issue: { code: "pdf-busy", message: expect.stringMatching(/waited/) },
    });
    expect(Date.now() - t0).toBeLessThan(1_500);
    expect(await running).toMatchObject({ ok: false, issue: { code: "pdf-timeout" } });
    expect(c.load).toEqual({ running: 0, tickets: 0, queued: 0 });
  });

  it("drops a queued conversion and kills a running one when the client goes away", async () => {
    const c = make({ concurrency: 1, maxQueue: 4, timeoutMs: 10_000, child: child("silent") });
    const first = new AbortController();
    const second = new AbortController();
    const running = c.convert("a.pdf", fixture("scanned.pdf"), "a", { signal: first.signal });
    await new Promise((r) => setTimeout(r, 50));
    const queued = c.convert("b.pdf", fixture("scanned.pdf"), "b", { signal: second.signal });
    await new Promise((r) => setTimeout(r, 20));
    expect(c.load).toMatchObject({ running: 1, queued: 1 });
    second.abort();
    expect(await queued).toMatchObject({ ok: false, issue: { code: "pdf-cancelled" } });
    expect(c.load).toMatchObject({ running: 1, queued: 0 });
    const t0 = Date.now();
    first.abort();
    expect(await running).toMatchObject({ ok: false, issue: { code: "pdf-cancelled" } });
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(c.load).toEqual({ running: 0, tickets: 0, queued: 0 });
  });

  it("hashes the PDF's bytes and page path, not how they were encoded", () => {
    const b64 = fixture("report.pdf").toString("base64");
    const wrapped = b64.replace(/(.{76})/g, "$1\n");
    const a = prepareUpload([{ path: "r.pdf", content: b64, encoding: "base64" }]);
    const b = prepareUpload([{ path: "r.pdf", content: wrapped, encoding: "base64" }]);
    expect(a.kind === "pdf" && b.kind === "pdf" && a.contentHash === b.contentHash).toBe(true);
    // a new version under another name keeps the doc's page path: same page, same hash
    const renamed = prepareUpload([{ path: "r-final.pdf", content: b64, encoding: "base64" }], "r.pdf");
    expect(renamed).toMatchObject({ kind: "pdf", path: "r.pdf", fileName: "r-final.pdf" });
    expect(renamed.kind === "pdf" && a.kind === "pdf" && renamed.contentHash === a.contentHash).toBe(true);
  });
});
