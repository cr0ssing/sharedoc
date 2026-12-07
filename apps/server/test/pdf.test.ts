/**
 * PDF uploads: conversion (worker), the text layer as anchoring sees it, limits and refusals.
 * Fixtures in test/fixtures/pdf are made by `node test/fixtures/pdf/make.mjs` (headless Chromium
 * `page.pdf()` from the .html next to them; encrypted.pdf with MuPDF).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LIMITS, type RegionAnchor, type TextAnchor, type UploadFile } from "@sharedoc/shared";
import { parsePage, reanchor, resolveAnchor } from "../src/anchors.ts";
import { PdfConverter } from "../src/pdf/convert.ts";
import { escapeHtml, textLayer } from "../src/pdf/html.ts";
import { checkHtml } from "../src/policy.ts";
import { contentHash, processFiles } from "../src/upload.ts";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/pdf/${name}`, import.meta.url));
const pdfFile = (name: string, path = name): UploadFile => ({
  path,
  content: fixture(name).toString("base64"),
  encoding: "base64",
});

const converter = new PdfConverter();

async function convert(name: string) {
  const r = await processFiles([pdfFile(name)], converter);
  expect(r.issues).toEqual([]);
  const page = r.pages[0]!;
  return { ...r, page, model: parsePage(page.html) };
}

const text = (exact: string, extra: Partial<TextAnchor> = {}): TextAnchor => ({
  type: "text",
  page: "report.pdf",
  exact,
  ...extra,
});

describe("PDF conversion", () => {
  it("converts a PDF into one policy-clean HTML page with a section per page", async () => {
    const { page, entry, totalBytes, contentHash: hash } = await convert("report.pdf");
    expect(entry).toBe("report.pdf");
    expect(page).toMatchObject({ path: "report.pdf", kind: "pdf", title: "Quarterly Field Report" });
    expect(page.bytes).toBe(fixture("report.pdf").length);
    expect(totalBytes).toBe(page.bytes);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(Buffer.from(page.source as Uint8Array).equals(fixture("report.pdf"))).toBe(true);
    expect(checkHtml(page.html, "report.pdf")).toEqual([]);
    const sections = [...page.html.matchAll(/<section class="pdf-page" id="(page-\d+)"/g)].map((m) => m[1]);
    expect(sections).toEqual(["page-1", "page-2"]);
    expect(page.html).toMatch(
      /<img alt="" width="\d+" height="\d+" loading="lazy"[^>]* src="data:image\/webp;base64,/,
    );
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
    );
    expect(out.find((o) => o.id === "t")?.status).toBe("anchored");
    expect(out.find((o) => o.id === "r")).toMatchObject({
      status: "anchored",
      anchor: { selector: "#page-2", rect: region.rect },
    });
    expect(out.find((o) => o.id === "g")?.status).toBe("outdated");
  });

  it("converts a PDF without text: pictures only, nothing to select", async () => {
    const { page, model } = await convert("scanned.pdf");
    expect(page.html).toContain('id="page-1"');
    expect(page.html).toContain("data:image/webp;base64,");
    expect(model.text).toBe("");
    expect(page.title).toBe("scanned");
  });

  it("escapes text from the PDF", () => {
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
    expect(escapeHtml('a"<>&')).toBe("a&quot;&lt;&gt;&amp;");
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

  it("refuses a PDF together with other files", async () => {
    expect(await codes([pdfFile("report.pdf"), { path: "index.html", content: "<p>x</p>" }])).toEqual([
      "pdf-mixed",
    ]);
    expect(await codes([pdfFile("report.pdf"), pdfFile("scanned.pdf")])).toEqual(["pdf-mixed"]);
  });

  it("refuses PDFs over the byte and page limits", async () => {
    const big = "A".repeat(Math.ceil(LIMITS.maxPdfBytes / 3) * 4 + 4);
    expect(await codes([{ path: "a.pdf", content: big, encoding: "base64" }])).toEqual(["pdf-too-large"]);
    const onePage = new PdfConverter({ pdf: { ...converter.options.pdf, maxPages: 1 } });
    expect(await codes([pdfFile("report.pdf")], onePage)).toEqual(["pdf-too-many-pages"]);
  });

  it("renders pictures coarser to fit the HTML budget, and refuses what cannot fit", async () => {
    const full = await processFiles([pdfFile("report.pdf")], converter);
    const fullSize = full.pages[0]!.html.length;
    const tight = new PdfConverter({ maxHtmlBytes: Math.round(fullSize * 0.6) });
    const fitted = await processFiles([pdfFile("report.pdf")], tight);
    expect(fitted.issues).toEqual([]);
    expect(fitted.pages[0]!.html.length).toBeLessThanOrEqual(Math.round(fullSize * 0.6));
    const tiny = new PdfConverter({ maxHtmlBytes: 20_000 });
    expect(await codes([pdfFile("report.pdf")], tiny)).toEqual(["pdf-too-large"]);
  });

  it("stops a conversion at its time limit", async () => {
    const slow = new PdfConverter({ timeoutMs: 5 });
    expect(await codes([pdfFile("report.pdf")], slow)).toEqual(["pdf-timeout"]);
  });

  it("runs a bounded number of conversions and refuses beyond the queue", async () => {
    const one = new PdfConverter({ concurrency: 1, maxQueue: 1 });
    const results = await Promise.all([1, 2, 3].map(() => codes([pdfFile("report.pdf")], one)));
    expect(results.filter((r) => r.length === 0)).toHaveLength(2);
    expect(results.filter((r) => r[0] === "pdf-busy")).toHaveLength(1);
    // the slots are free again afterwards
    expect(await codes([pdfFile("scanned.pdf")], one)).toEqual([]);
  });

  it("hashes the PDF's bytes, not how they were encoded", () => {
    const b64 = fixture("report.pdf").toString("base64");
    const wrapped = b64.replace(/(.{76})/g, "$1\n");
    expect(contentHash([{ path: "r.pdf", content: b64, encoding: "base64" }])).toBe(
      contentHash([{ path: "r.pdf", content: wrapped, encoding: "base64" }]),
    );
  });
});
