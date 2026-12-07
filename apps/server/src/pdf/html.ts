/**
 * The HTML page a PDF becomes: every page a `<section id="page-N">` holding its rendered picture
 * and a transparent text layer of the PDF's real text, positioned over the glyphs. Anchoring treats
 * it like any uploaded page: text anchors match the text layer's DOM text, regions and drawings sit
 * on a page's section (found again by its `#page-N` id after a new version).
 *
 * The page is stored WITHOUT its pictures: each `<img>` has `src=""`, and the pictures' `data:` URIs
 * are kept apart with the offsets at which they go (`images.ts`). Everything the server parses (policy
 * check, anchors, re-anchoring, the CSP / bridge-marker insertion) sees only this small page; the
 * pictures are spliced in at those recorded offsets when the page is delivered, never found by
 * looking at the content.
 *
 * The DOM text is final as stored: the inline script only stretches each run (`scaleX`) to the width
 * the PDF gives it, because the fallback fonts are narrower or wider than the PDF's own; it never
 * touches text, so the server (which anchors without running scripts) and the browser read the same
 * characters. Sizes are in container units (`cqw`) of the page, so a page scales to any width
 * without the text drifting off its glyphs.
 *
 * A region or drawing on a page must sit on its section, which survives every new version by its id
 * (the viewer takes as base the smallest element with a box that contains the area): the picture and
 * the text layer ignore the pointer, the text layer is a pixel larger than the page, and the runs and
 * links have no size of their own (a run's text overflows its zero-width box, a link's hit area is its
 * `::before`), so none of them can be that element, wherever the area is drawn.
 */
import type { PdfLink, PdfRun } from "./extract.ts";
import type { ImageInsert } from "./images.ts";

export interface RenderedPage {
  /** Page size in points. */
  width: number;
  height: number;
  /** `src` is the picture's `data:` URI (base64). */
  image: { src: string; width: number; height: number };
  runs: PdfRun[];
  links: PdfLink[];
}

/** One CSS px per 3/4 point: a page shows at its print size at most (letter: 816 px wide). */
const PX_PER_PT = 4 / 3;

const FAMILIES: Record<PdfRun["family"], string> = {
  serif: "s",
  sans: "a",
  mono: "m",
};

/*
 * Runs and links are placed with custom properties in units of the page width (`--x`, `--y`, `--f`
 * font size, `--l` line height; `--w`, `--h` for links), turned into cqw here, and a run's widths for
 * the fit script are custom properties too (`--w`, `--g`): one short attribute per run, which keeps
 * the markup the server parses small.
 */
const STYLE = `
html{-webkit-text-size-adjust:none;text-size-adjust:none}
body{margin:0;padding:16px 12px 40px;background:#e8e8ea;font-family:Arial,Helvetica,"Liberation Sans",sans-serif}
@media (prefers-color-scheme:dark){body{background:#26262a}}
@media (max-width:480px){body{padding:8px 6px 24px}}
.pdf-page{position:relative;container-type:inline-size;width:100%;margin:0 auto 16px;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.25)}
.pdf-page>img{position:absolute;inset:0;width:100%;height:100%;display:block;user-select:none;-webkit-user-select:none;pointer-events:none}
.tl{position:absolute;inset:-1px;border:1px solid transparent;overflow:hidden;line-height:1;pointer-events:none}
.tl>span{position:absolute;width:0;left:calc(var(--x)*1cqw);top:calc(var(--y)*1cqw);font-size:calc(var(--f)*1cqw);line-height:calc(var(--l)*1cqw);white-space:pre;color:transparent;transform-origin:0 0;cursor:text;pointer-events:auto}
.tl>span::selection{background:rgba(0,95,255,.3);color:transparent}
.s,.tl>.s{font-family:"Times New Roman",Times,"Liberation Serif",serif}
.a,.tl>.a{font-family:Arial,Helvetica,"Liberation Sans",sans-serif}
.m,.tl>.m{font-family:"Courier New",Courier,"Liberation Mono",monospace}
.tl>.b{font-weight:700}
.tl>.i{font-style:italic}
.pdf-page>a{position:absolute;display:block;width:0;height:0;left:calc(var(--x)*1cqw);top:calc(var(--y)*1cqw)}
.pdf-page>a::before{content:"";position:absolute;left:0;top:0;width:calc(var(--w)*1cqw);height:calc(var(--h)*1cqw)}
@media print{body{padding:0;background:none}.pdf-page{box-shadow:none;margin:0;break-after:page}}
`
  .trim()
  .replace(/\n/g, "");

/*
 * Fits every run to the box the PDF gives it. The fallback font's glyphs are wider or narrower than
 * the PDF's and its spaces differ again (justified lines stretch them), so each run gets a horizontal
 * scale that makes its glyphs as wide as in the PDF (`--g`, only on runs with spaces) and a word
 * spacing that makes the whole run as wide (`--w`). Widths are measured on a canvas at 100px and
 * everything is in units of the page width (cqw, em), so the fit needs no layout and holds at any
 * page width.
 */
const FIT_SCRIPT = `(function(){
var c=document.createElement("canvas").getContext("2d");if(!c)return;
var spans=document.querySelectorAll(".pdf-page>.tl>span"),fonts={};
for(var i=0;i<spans.length;i++){var s=spans[i],t=s.textContent,st=s.style,f=parseFloat(st.getPropertyValue("--f")),
W=parseFloat(st.getPropertyValue("--w")),G=parseFloat(st.getPropertyValue("--g")),a=s.getAttribute("data-a");
var key=s.parentNode.className+"|"+s.className,font=fonts[key];if(!font){var cs=getComputedStyle(s);font=fonts[key]=cs.fontStyle+" "+cs.fontWeight+" 100px "+cs.fontFamily;}
c.font=font;var words=t.replace(/ /g,""),k=t.length-words.length,g=c.measureText(words).width*f/100;
if(!f||!g||!W)continue;var sc=k&&G?G/g:W/(c.measureText(t).width*f/100),ws=0;
if(k&&G){var sp=c.measureText(" ").width*f/100;ws=((W/sc-g)/k-sp)/f;}
if(ws)s.style.wordSpacing=ws.toFixed(4)+"em";
s.style.transform=(a?"rotate("+a+"deg) translate("+(-W/2)+"cqw,-50%) ":"")+"scaleX("+sc.toFixed(4)+")";}
})();`;

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Text from a PDF as it goes into the page: well-formed UTF-16 (lone surrogates would not survive storage). */
function cleanText(s: string): string {
  return s.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "\ufffd");
}

/** Two decimals of a per cent of the page width: under 0.1 px on a page shown 1,000 px wide. */
const n = (v: number) => {
  const r = Math.round(v * 100) / 100;
  return Object.is(r, -0) ? "0" : String(r);
};

/** The family most runs of a page use: set on the text layer, so only the other runs need a class. */
function pageFamily(runs: PdfRun[]): PdfRun["family"] {
  const count = { serif: 0, sans: 0, mono: 0 };
  for (const r of runs) count[r.family] += r.text.length;
  return count.serif > count.sans && count.serif >= count.mono
    ? "serif"
    : count.mono > count.sans
      ? "mono"
      : "sans";
}

/** Text layer markup of one page: runs in reading order with their separators as real text. */
export function textLayer(
  page: Pick<RenderedPage, "width" | "runs">,
  family = pageFamily(page.runs),
): string {
  const k = 100 / page.width; // points → cqw
  let out = "";
  for (const run of page.runs) {
    const text = cleanText(run.text);
    if (!text) continue;
    out += run.sep;
    const cls = [
      run.family === family ? "" : FAMILIES[run.family],
      run.bold ? "b" : "",
      run.italic ? "i" : "",
    ]
      .filter(Boolean)
      .join(" ");
    let x = run.x;
    let y = run.y;
    let len = run.w;
    let thick = run.h;
    let glyphs = run.g;
    let angle = "";
    if (run.angle !== 0) {
      // The box is axis-aligned: the run starts at its centre and the script rotates it about its
      // start, then moves it back by half its length and thickness.
      const vertical = Math.abs(Math.sin((run.angle * Math.PI) / 180)) > 0.7;
      if (vertical) [len, thick] = [run.h, run.w];
      glyphs = 0; // glyph boxes of turned text do not add up to its length: fitted as a whole
      x = run.x + run.w / 2;
      y = run.y + run.h / 2;
      angle = ` data-a="${run.angle}"`;
    }
    // the glyph width only matters for a run with spaces (word spacing); without, the run is fitted whole
    const g = glyphs && text.includes(" ") ? `;--g:${n(glyphs * k)}` : "";
    const style = `--x:${n(x * k)};--y:${n(y * k)};--f:${n(run.size * k)};--l:${n(thick * k)};--w:${n(len * k)}${g}`;
    out += `<span${cls ? ` class="${cls}"` : ""} style="${style}"${angle}>${escapeHtml(text)}</span>`;
  }
  return out;
}

/**
 * One page's markup around its picture: `before` ends inside `<img … src="` and `after` starts with
 * its closing quote, so the stored page reads `src=""` and the picture's `data:` URI goes in between.
 */
export function pageMarkup(
  page: Omit<RenderedPage, "image"> & { image: { width: number; height: number } },
  number: number,
): { before: string; after: string } {
  const k = 100 / page.width;
  const img = page.image;
  const family = pageFamily(page.runs);
  const links = page.links
    .map(
      (l) =>
        `<a href="${escapeHtml(l.href)}" rel="noreferrer" aria-label="${escapeHtml(l.href)}" style="--x:${n(l.x * k)};--y:${n(l.y * k)};--w:${n(l.w * k)};--h:${n(l.h * k)}"></a>`,
    )
    .join("");
  return {
    before:
      `<section class="pdf-page" id="page-${number}" aria-label="Page ${number}" style="max-width:${n(page.width * PX_PER_PT)}px;aspect-ratio:${n(page.width)}/${n(page.height)}">` +
      `<img alt="" width="${img.width}" height="${img.height}" loading="lazy" decoding="async" src="`,
    after: `"><div class="tl ${FAMILIES[family]}">${textLayer(page, family)}</div>${links}</section>\n`,
  };
}

const HEAD_START = `<!doctype html>\n<html><head>`;

export function pdfHead(title: string): string {
  return (
    `${HEAD_START}<meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>${escapeHtml(cleanText(title))}</title><style>${STYLE}</style></head>\n<body>\n`
  );
}

export const PDF_TAIL = `<script>${FIT_SCRIPT}</script>\n</body></html>\n`;

/**
 * Builds the page as it is stored (no pictures) and where each picture goes: offsets in UTF-16 code
 * units of `html`, each right after an `<img … src="` this function wrote.
 */
export class PdfHtmlBuilder {
  private parts: string[];
  private length: number;
  readonly images: ImageInsert[] = [];
  /** UTF-8 bytes of the stored page so far (what the server parses). */
  bytes: number;

  constructor(title: string) {
    const head = pdfHead(title);
    this.parts = [head];
    this.length = head.length;
    this.bytes = Buffer.byteLength(head, "utf8") + Buffer.byteLength(PDF_TAIL, "utf8");
  }

  /** Markup of the next page, before it is added (to check it against a budget first). */
  static markup(page: RenderedPage, number: number) {
    const m = pageMarkup(page, number);
    return { ...m, bytes: Buffer.byteLength(m.before, "utf8") + Buffer.byteLength(m.after, "utf8") };
  }

  add(markup: { before: string; after: string; bytes: number }, src: string): void {
    this.parts.push(markup.before);
    this.length += markup.before.length;
    this.images.push({ at: this.length, data: src });
    this.parts.push(markup.after);
    this.length += markup.after.length;
    this.bytes += markup.bytes;
  }

  /** `head`: where the `<head>` start tag ends (the viewer's CSP and bridge marker go there). */
  finish(): { html: string; head: number; images: ImageInsert[] } {
    return { html: this.parts.join("") + PDF_TAIL, head: HEAD_START.length, images: this.images };
  }
}

/** The stored page and its pictures for already rendered pages (tests, fixtures). */
export function buildPdfHtml(
  title: string,
  pages: RenderedPage[],
): { html: string; head: number; images: ImageInsert[] } {
  const b = new PdfHtmlBuilder(title);
  pages.forEach((p, i) => b.add(PdfHtmlBuilder.markup(p, i + 1), p.image.src));
  return b.finish();
}
