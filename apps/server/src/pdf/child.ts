/**
 * Conversion child process: one per PDF, started by `convert.ts` (through `sh -c 'ulimit …; exec node …'`
 * on Linux, so the kernel bounds its memory and CPU time) and killed (SIGKILL) when the conversion ends,
 * fails or overruns a limit. MuPDF (WASM) and the picture encoding (sharp) run here, so neither their
 * CPU time nor their memory is the API process's.
 *
 * Pages are produced one at a time on request, so the parent decides each page's picture budget and
 * checks every page before asking for the next. Frames (frames.ts): READY once loaded; JOB → OPEN or
 * ERROR; NEXT i → PAGE i or ERROR. Results go to fd 3; stdout is not used.
 *
 * An allocation refused by the hard memory limit (MuPDF's `malloc … failed`, an `ArrayBuffer` or libvips
 * buffer that cannot be had) is reported as `pdf-too-complex`; when even that cannot be sent, the
 * process exits with `OUT_OF_MEMORY_EXIT` and the parent reports the same.
 *
 * Nothing here is trusted by the parent: every frame is checked there (convert.ts).
 */
import { Socket } from "node:net";
import * as mupdf from "mupdf";
import sharp from "sharp";
import { extractPage, openPdf, PageError, type PdfOptions } from "./extract.ts";
import { encodeFrame, FRAME, FrameReader, OUT_OF_MEMORY, OUT_OF_MEMORY_EXIT } from "./frames.ts";

/** Picture encodings, best first; a page gets the first that fits its budget, else the last. */
const IMAGE_STEPS = [
  { scale: 1, quality: 60 },
  { scale: 0.8, quality: 50 },
  { scale: 0.62, quality: 45 },
  { scale: 0.45, quality: 40 },
] as const;

// One libvips thread and no cache: this process converts one PDF, a page at a time.
sharp.cache(false);
sharp.concurrency(1);
// MuPDF reports every oddity of a broken file; uploads are untrusted, so that is not log material
mupdf.setLog(() => {});

const out = new Socket({ fd: 3, readable: false, writable: true });
// the parent is gone: nothing left to do
out.on("error", () => process.exit(0));
process.stdin.on("end", () => process.exit(0));
process.stdin.on("error", () => process.exit(0));

const send = (type: number, index: number, meta: unknown, data?: Uint8Array) => {
  for (const b of encodeFrame(type, index, meta, data)) out.write(b);
};
const message = (err: unknown) => String((err as Error)?.message ?? err);
const outOfMemory = (err: unknown) => OUT_OF_MEMORY.test(message(err));
const tooComplex = (index: number) =>
  send(FRAME.error, index, {
    code: "pdf-too-complex",
    message: "Converting the PDF needs more memory than a conversion may use",
  });

process.on("uncaughtException", (err) => {
  if (!outOfMemory(err)) throw err;
  try {
    tooComplex(0);
    out.end(() => process.exit(OUT_OF_MEMORY_EXIT));
  } catch {
    process.exit(OUT_OF_MEMORY_EXIT);
  }
});

let doc: mupdf.Document | null = null;
let options: PdfOptions | null = null;
let pageCount = 0;
let index = 0;
let busy = false;

const input = new FrameReader(
  () => true, // the parent is trusted
  (h, meta, data) => {
    const m = JSON.parse(meta.toString("utf8")) as { pdf?: PdfOptions; budget?: number };
    if (h.type === FRAME.job && !doc && m.pdf) return void open(new Uint8Array(data), m.pdf);
    if (h.type === FRAME.next && doc && options && !busy && h.index === index && index < pageCount) {
      busy = true;
      void nextPage(doc, options, Number(m.budget) || 0).finally(() => (busy = false));
    }
  },
);
process.stdin.on("data", (chunk: Buffer) => input.push(chunk));

function open(bytes: Uint8Array, opts: PdfOptions) {
  let opened;
  try {
    opened = openPdf(bytes, opts);
  } catch (err) {
    if (outOfMemory(err)) return tooComplex(0);
    throw err;
  }
  if (!opened.ok) return send(FRAME.error, 0, { code: opened.code, message: opened.message });
  options = opts;
  doc = opened.doc;
  pageCount = opened.pageCount;
  send(FRAME.open, 0, { pageCount, title: opened.title.slice(0, 1000) });
}

async function nextPage(d: mupdf.Document, opts: PdfOptions, budget: number) {
  const i = index++;
  let page;
  try {
    page = extractPage(d, i, opts);
  } catch (err) {
    if (outOfMemory(err)) return tooComplex(i);
    return send(FRAME.error, i, {
      code: err instanceof PageError ? "pdf-page-failed" : "pdf-invalid",
      message:
        err instanceof PageError
          ? `Page ${i + 1} of the PDF cannot be rendered (${err.message})`
          : `Page ${i + 1} of the PDF could not be read`,
    });
  }
  const { pixels, pixelWidth, pixelHeight, ...rest } = page;
  let image;
  try {
    image = await encodePage(pixels, pixelWidth, pixelHeight, budget);
  } catch (err) {
    if (outOfMemory(err)) return tooComplex(i);
    return send(FRAME.error, i, {
      code: "pdf-page-failed",
      message: `The picture of page ${i + 1} could not be encoded (${message(err).slice(0, 120)})`,
    });
  }
  send(FRAME.page, i, { ...rest, image: { width: image.width, height: image.height } }, image.data);
}

async function encodePage(pixels: Uint8Array, width: number, height: number, budget: number) {
  let last: { data: Uint8Array; width: number; height: number } | null = null;
  for (const step of IMAGE_STEPS) {
    const w = Math.max(1, Math.round(width * step.scale));
    const h = Math.max(1, Math.round(height * step.scale));
    let img = sharp(pixels, { raw: { width, height, channels: 3 } });
    if (step.scale !== 1) img = img.resize(w, h, { kernel: "lanczos3" });
    const data = await img.webp({ quality: step.quality, effort: 4 }).toBuffer();
    last = { data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength), width: w, height: h };
    if (data.length <= budget) break;
  }
  return last!;
}

send(FRAME.ready, 0, {});
