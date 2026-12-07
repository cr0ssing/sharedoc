/**
 * The HTML page a PDF becomes: every page a `<section id="page-N">` holding its rendered picture
 * and a transparent text layer of the PDF's real text, positioned over the glyphs. Anchoring treats
 * it like any uploaded page: text anchors match the text layer's DOM text, regions and drawings sit
 * on a page's section (found again by its `#page-N` id after a new version).
 *
 * The DOM text is final as stored: the inline script only stretches each run (`scaleX`) to the width
 * the PDF gives it, because the fallback fonts are narrower or wider than the PDF's own; it never
 * touches text, so the server (which anchors without running scripts) and the browser read the same
 * characters. Sizes are in container units (`cqw`) of the page, so a page scales to any width
 * without the text drifting off its glyphs.
 *
 * A region or drawing on a page should sit on its section (the viewer takes the smallest element
 * containing the area): the picture ignores the pointer and the text layer is a pixel larger than
 * the page, so neither can be that element.
 */
import type { PdfLink, PdfRun } from "./extract.ts";

export interface RenderedPage {
  /** Page size in points. */
  width: number;
  height: number;
  image: { mime: string; data: Buffer; width: number; height: number };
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

const STYLE = `
html{-webkit-text-size-adjust:none;text-size-adjust:none}
body{margin:0;padding:16px 12px 40px;background:#e8e8ea;font-family:Arial,Helvetica,"Liberation Sans",sans-serif}
@media (prefers-color-scheme:dark){body{background:#26262a}}
@media (max-width:480px){body{padding:8px 6px 24px}}
.pdf-page{position:relative;container-type:inline-size;width:100%;margin:0 auto 16px;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.25)}
.pdf-page>img{position:absolute;inset:0;width:100%;height:100%;display:block;user-select:none;-webkit-user-select:none;pointer-events:none}
.tl{position:absolute;inset:-1px;border:1px solid transparent;overflow:hidden;line-height:1;pointer-events:none}
.tl>span{position:absolute;white-space:pre;color:transparent;transform-origin:0 0;cursor:text;pointer-events:auto}
.tl>span::selection{background:rgba(0,95,255,.3);color:transparent}
.tl>.s{font-family:"Times New Roman",Times,"Liberation Serif",serif}
.tl>.a{font-family:Arial,Helvetica,"Liberation Sans",sans-serif}
.tl>.m{font-family:"Courier New",Courier,"Liberation Mono",monospace}
.tl>.b{font-weight:700}
.tl>.i{font-style:italic}
.pdf-page>a{position:absolute;display:block}
@media print{body{padding:0;background:none}.pdf-page{box-shadow:none;margin:0;break-after:page}}
`
  .trim()
  .replace(/\n/g, "");

/*
 * Fits every run to the box the PDF gives it. The fallback font's glyphs are wider or narrower than
 * the PDF's and its spaces differ again (justified lines stretch them), so each run gets a horizontal
 * scale that makes its glyphs as wide as in the PDF (`data-g`) and a word spacing that makes the
 * whole run as wide (`data-w`). Widths are measured on a canvas at 100px and everything is in units
 * of the page width (cqw, em), so the fit needs no layout and holds at any page width.
 */
const FIT_SCRIPT = `(function(){
var c=document.createElement("canvas").getContext("2d");if(!c)return;
var spans=document.querySelectorAll(".pdf-page>.tl>span"),fonts={};
for(var i=0;i<spans.length;i++){var s=spans[i],t=s.textContent,f=parseFloat(s.style.fontSize),
W=parseFloat(s.getAttribute("data-w")),G=parseFloat(s.getAttribute("data-g")),a=s.getAttribute("data-a");
var key=s.className,font=fonts[key];if(!font){var cs=getComputedStyle(s);font=fonts[key]=cs.fontStyle+" "+cs.fontWeight+" 100px "+cs.fontFamily;}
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

const n = (v: number) => {
  const r = Math.round(v * 1000) / 1000;
  return Object.is(r, -0) ? "0" : String(r);
};

/** Text layer markup of one page: runs in reading order with their separators as real text. */
export function textLayer(page: Pick<RenderedPage, "width" | "runs">): string {
  const k = 100 / page.width; // points → cqw
  let out = "";
  for (const run of page.runs) {
    const text = cleanText(run.text);
    if (!text) continue;
    out += run.sep;
    const cls = [FAMILIES[run.family], run.bold ? "b" : "", run.italic ? "i" : ""].filter(Boolean).join(" ");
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
    const style = `left:${n(x * k)}cqw;top:${n(y * k)}cqw;font-size:${n(run.size * k)}cqw;line-height:${n(thick * k)}cqw`;
    out += `<span class="${cls}" style="${style}" data-w="${n(len * k)}" data-g="${n(glyphs * k)}"${angle}>${escapeHtml(text)}</span>`;
  }
  return out;
}

function pageMarkup(page: RenderedPage, number: number): string {
  const k = 100 / page.width;
  const img = page.image;
  const links = page.links
    .map(
      (l) =>
        `<a href="${escapeHtml(l.href)}" rel="noreferrer" aria-label="${escapeHtml(l.href)}" style="left:${n(l.x * k)}cqw;top:${n(l.y * k)}cqw;width:${n(l.w * k)}cqw;height:${n(l.h * k)}cqw"></a>`,
    )
    .join("");
  return (
    `<section class="pdf-page" id="page-${number}" aria-label="Page ${number}" style="max-width:${n(page.width * PX_PER_PT)}px;aspect-ratio:${n(page.width)}/${n(page.height)}">` +
    `<img alt="" width="${img.width}" height="${img.height}" loading="lazy" decoding="async" src="data:${img.mime};base64,${img.data.toString("base64")}">` +
    `<div class="tl">${textLayer(page)}</div>${links}</section>\n`
  );
}

export function pdfHead(title: string): string {
  return (
    `<!doctype html>\n<html><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>${escapeHtml(cleanText(title))}</title><style>${STYLE}</style></head>\n<body>\n`
  );
}

export const PDF_TAIL = `<script>${FIT_SCRIPT}</script>\n</body></html>\n`;

/** Bytes a page adds besides its picture's base64 (markup, text layer, links). */
export function pageOverhead(page: Omit<RenderedPage, "image">): number {
  const probe: RenderedPage = {
    ...page,
    image: { mime: "image/webp", data: Buffer.alloc(0), width: 0, height: 0 },
  };
  return Buffer.byteLength(pageMarkup(probe, 999), "utf8");
}

export function buildPdfHtml(title: string, pages: RenderedPage[]): string {
  return pdfHead(title) + pages.map((p, i) => pageMarkup(p, i + 1)).join("") + PDF_TAIL;
}
