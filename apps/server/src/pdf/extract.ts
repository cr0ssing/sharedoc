/**
 * PDF → page pictures + positioned text, with MuPDF (WASM). Runs only inside the conversion worker
 * (`worker.ts`): MuPDF parses untrusted input and can take a long time, so it never runs on the
 * thread that serves requests and realtime rooms.
 *
 * Coordinates are PDF points from the page's top-left corner (the page box as MuPDF lays it out,
 * i.e. after /Rotate and the crop box).
 */
import * as mupdf from "mupdf";

export interface PdfRun {
  /** Left edge and top of the glyph boxes, width and height of the run (points). */
  x: number;
  y: number;
  w: number;
  h: number;
  /** Width of the visible glyphs alone, without the spaces between them (points). */
  g: number;
  /** Font size (points). */
  size: number;
  text: string;
  family: "serif" | "sans" | "mono";
  bold: boolean;
  italic: boolean;
  /** Text direction in degrees (0 = left to right); other angles are rare (rotated labels). */
  angle: number;
  /**
   * What separates this run from the previous one in the text stream: `" "` inside a line, `"\n"`
   * between lines and blocks, `""` after a line that ended in a hyphen that was taken out.
   */
  sep: "" | " " | "\n";
}

export interface PdfLink {
  x: number;
  y: number;
  w: number;
  h: number;
  /** http(s) only; everything else (local files, JavaScript, in-document jumps) is left out. */
  href: string;
}

export interface PdfPageData {
  index: number;
  /** Page size in points. */
  width: number;
  height: number;
  /** Raw RGB pixels of the rendered page. */
  pixels: Uint8Array;
  pixelWidth: number;
  pixelHeight: number;
  runs: PdfRun[];
  links: PdfLink[];
}

export interface PdfOptions {
  maxPages: number;
  /** Render scale (pixels per point) before the pixel cap. */
  scale: number;
  /** A page is rendered smaller when it would have more pixels than this. */
  maxPixels: number;
  /** Characters of text kept per page (the rest of a pathological page is dropped). */
  maxCharsPerPage: number;
}

export type OpenResult =
  | { ok: true; doc: mupdf.Document; pageCount: number; title: string }
  | { ok: false; code: "pdf-invalid" | "pdf-encrypted" | "pdf-too-many-pages"; message: string };

export function openPdf(bytes: Uint8Array, opts: Pick<PdfOptions, "maxPages">): OpenResult {
  // MuPDF also opens HTML, XPS, EPUB, images…: only real PDFs get past here.
  if (!hasPdfHeader(bytes)) return { ok: false, code: "pdf-invalid", message: "Not a PDF file" };
  let doc: mupdf.Document;
  try {
    doc = mupdf.Document.openDocument(bytes, "application/pdf");
  } catch {
    return { ok: false, code: "pdf-invalid", message: "The PDF could not be read" };
  }
  if (!doc.isPDF()) return { ok: false, code: "pdf-invalid", message: "Not a PDF file" };
  if (doc.needsPassword())
    return { ok: false, code: "pdf-encrypted", message: "The PDF is password-protected; upload it unlocked" };
  let pageCount: number;
  try {
    pageCount = doc.countPages();
  } catch {
    return { ok: false, code: "pdf-invalid", message: "The PDF could not be read" };
  }
  if (pageCount < 1) return { ok: false, code: "pdf-invalid", message: "The PDF has no pages" };
  if (pageCount > opts.maxPages)
    return {
      ok: false,
      code: "pdf-too-many-pages",
      message: `The PDF has ${pageCount} pages; at most ${opts.maxPages} are allowed`,
    };
  let title: string;
  try {
    title = (doc.getMetaData(mupdf.Document.META_INFO_TITLE) ?? "").replace(/\s+/g, " ").trim();
  } catch {
    title = "";
  }
  return { ok: true, doc, pageCount, title };
}

/** `%PDF-` within the first KiB, as PDF readers accept it. */
export function hasPdfHeader(bytes: Uint8Array): boolean {
  const head = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 1024));
  return head.includes("%PDF-");
}

interface Char {
  c: string;
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  size: number;
  font: mupdf.Font;
}

const HYPHENS = new Set(["-", "‐", "­"]);

/** Renders and reads one page. Throws on a broken page (the caller reports the whole PDF unreadable). */
export function extractPage(doc: mupdf.Document, index: number, opts: PdfOptions): PdfPageData {
  const page = doc.loadPage(index);
  try {
    const [bx0, by0, bx1, by1] = page.getBounds();
    const width = Math.max(1, bx1 - bx0);
    const height = Math.max(1, by1 - by0);
    const scale = Math.min(opts.scale, Math.sqrt(opts.maxPixels / (width * height)));
    const matrix = mupdf.Matrix.scale(scale, scale);
    // Annotations are drawn (they are part of what the author sees), form widgets are not.
    const pixmap = page.toPixmap(matrix, mupdf.ColorSpace.DeviceRGB, false, false);
    let pixels: Uint8Array;
    let pixelWidth: number;
    let pixelHeight: number;
    try {
      pixelWidth = pixmap.getWidth();
      pixelHeight = pixmap.getHeight();
      const stride = pixmap.getStride();
      const src = pixmap.getPixels();
      // copy out of the WASM heap, dropping any row padding
      pixels = new Uint8Array(pixelWidth * pixelHeight * 3);
      for (let y = 0; y < pixelHeight; y++)
        pixels.set(src.subarray(y * stride, y * stride + pixelWidth * 3), y * pixelWidth * 3);
    } finally {
      pixmap.destroy();
    }
    const runs = readText(page, bx0, by0, width, height, opts.maxCharsPerPage);
    const links: PdfLink[] = [];
    for (const link of page.getLinks()) {
      try {
        const uri = link.getURI();
        if (!link.isExternal() || !/^https?:\/\/[^\s]+$/i.test(uri) || uri.length > 2000) continue;
        const [lx0, ly0, lx1, ly1] = link.getBounds();
        const x = Math.max(0, lx0 - bx0);
        const y = Math.max(0, ly0 - by0);
        const w = Math.min(width, lx1 - bx0) - x;
        const h = Math.min(height, ly1 - by0) - y;
        if (w > 0 && h > 0) links.push({ x, y, w, h, href: uri });
      } finally {
        link.destroy();
      }
    }
    return { index, width, height, pixels, pixelWidth, pixelHeight, runs, links };
  } finally {
    page.destroy();
  }
}

/**
 * Lines of MuPDF's structured text, in its reading order, cut into runs where a line has a wide gap
 * (table cells, tab stops) or changes font size, so each run can be fitted to the width it covers.
 */
function readText(
  page: mupdf.Page,
  ox: number,
  oy: number,
  width: number,
  height: number,
  maxChars: number,
): PdfRun[] {
  const stext = page.toStructuredText("preserve-whitespace");
  const lines: { chars: Char[]; dir: [number, number]; block: number }[] = [];
  let block = 0;
  let total = 0;
  let current: Char[] | null = null;
  try {
    stext.walk({
      beginTextBlock() {
        block++;
      },
      beginLine(_bbox, _wmode, direction) {
        current = [];
        lines.push({ chars: current, dir: [direction[0], direction[1]], block });
      },
      onChar(c, _origin, font, size, quad) {
        if (!current || total >= maxChars) return;
        total++;
        const xs = [quad[0], quad[2], quad[4], quad[6]];
        const ys = [quad[1], quad[3], quad[5], quad[7]];
        current.push({
          c,
          x0: Math.min(...xs) - ox,
          x1: Math.max(...xs) - ox,
          y0: Math.min(...ys) - oy,
          y1: Math.max(...ys) - oy,
          size,
          font,
        });
      },
      endLine() {
        current = null;
      },
    });
  } finally {
    stext.destroy();
  }

  const runs: PdfRun[] = [];
  let sep: PdfRun["sep"] = "\n";
  for (const [li, line] of lines.entries()) {
    const chars = line.chars
      .map((ch) => ({ ...ch, c: cleanChar(ch.c) }))
      .filter((ch) => ch.c !== "" && ch.x1 > 0 && ch.y1 > 0 && ch.x0 < width && ch.y0 < height);
    // A line ending in a hyphen whose next line (same block) goes on in lower case: the word is
    // joined in the text (no hyphen, no space), so quotes read "example", not "exam- ple".
    const next = lines[li + 1];
    const nextFirst = next?.block === line.block ? next.chars.find((ch) => ch.c.trim() !== "")?.c : undefined;
    let joined = false;
    let end = chars.length;
    while (end > 0 && chars[end - 1]!.c === " ") end--;
    const last = chars[end - 1];
    const beforeLast = chars[end - 2];
    if (
      last &&
      beforeLast &&
      HYPHENS.has(last.c) &&
      /\p{L}/u.test(beforeLast.c) &&
      nextFirst !== undefined &&
      /\p{Ll}/u.test(nextFirst)
    ) {
      end--;
      joined = true;
    }
    const angle = Math.round((Math.atan2(line.dir[1], line.dir[0]) * 180) / Math.PI);
    let run: Char[] = [];
    const flush = () => {
      while (run.length && run[run.length - 1]!.c === " ") run.pop();
      while (run.length && run[0]!.c === " ") run.shift();
      if (run.length) {
        runs.push(toRun(run, angle, sep));
        sep = " ";
      }
      run = [];
    };
    let prev: Char | undefined; // last visible char of the run
    for (let i = 0; i < end; i++) {
      const ch = chars[i]!;
      if (ch.c === "­") continue; // soft hyphen inside a line: invisible
      if (ch.c !== " ") {
        if (prev && angle === 0) {
          // MuPDF's own space chars may span a gap, so it is measured between visible glyphs
          const gap = ch.x0 - prev.x1;
          const size = Math.max(prev.size, ch.size);
          const sizeChange = Math.abs(ch.size - prev.size) > 0.15 * size;
          if (gap > size * 0.8 || gap < -size || sizeChange) {
            const spaced = run[run.length - 1]?.c === " " || gap > size * 0.15;
            flush();
            // flush() made `sep` a space when it emitted a run; glyphs that touch stay one word
            if (!spaced && runs.length) sep = "";
          }
        }
        prev = ch;
      }
      run.push(ch);
    }
    flush();
    if (runs.length) sep = joined ? "" : "\n";
  }
  return runs;
}

/** Whitespace → one space; control and non-characters dropped (they would not survive HTML parsing alike). */
function cleanChar(c: string): string {
  if (/^\s$/u.test(c)) return " ";
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f￾￿]/u.test(c)) return "";
  return c;
}

function toRun(chars: Char[], angle: number, sep: PdfRun["sep"]): PdfRun {
  let x0 = Infinity;
  let x1 = -Infinity;
  let y0 = Infinity;
  let y1 = -Infinity;
  let size = 0;
  let g = 0;
  for (const ch of chars) {
    if (ch.c !== " ") g += ch.x1 - ch.x0;
    x0 = Math.min(x0, ch.x0);
    x1 = Math.max(x1, ch.x1);
    y0 = Math.min(y0, ch.y0);
    y1 = Math.max(y1, ch.y1);
    size = Math.max(size, ch.size);
  }
  const font = chars[0]!.font;
  const text = chars
    .map((ch) => ch.c)
    .join("")
    .replace(/ {2,}/g, " ");
  return {
    x: x0,
    y: y0,
    w: Math.max(0, x1 - x0),
    h: Math.max(0, y1 - y0),
    g,
    size,
    text,
    family: font.isMono() ? "mono" : font.isSerif() ? "serif" : "sans",
    bold: font.isBold(),
    italic: font.isItalic(),
    angle,
    sep,
  };
}
