/**
 * Conversion child process: one per PDF, started by `convert.ts` with `fork` and killed (SIGKILL) when
 * the conversion ends, fails or overruns a limit. MuPDF (WASM) and the picture encoding (sharp) run
 * here, so neither their CPU time nor their memory (WASM heaps are outside V8's limits, decoded images
 * can be large) is the API process's. The parent watches this process's memory from outside.
 *
 * Pages are produced one at a time on request, so the parent decides each page's picture budget and
 * checks every page before asking for the next:
 *
 *   parent → child: { type: "job", bytes, options }, then { type: "next", budget } per page
 *   child → parent: { type: "open", pageCount, title }
 *                 | { type: "page", index, width, height, runs, links, image: { data, width, height } }
 *                 | { type: "error", code, message }
 *
 * Nothing here is trusted by the parent: every message is validated there (convert.ts).
 */
import * as mupdf from "mupdf";
import sharp from "sharp";
import { extractPage, openPdf, PageError, type PdfOptions } from "./extract.ts";

export interface ChildJob {
  type: "job";
  bytes: Uint8Array;
  options: PdfOptions;
}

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

const send = (msg: unknown) => {
  if (process.connected) process.send!(msg);
};
// The parent went away (or killed the IPC channel): nothing left to do.
process.on("disconnect", () => process.exit(0));

let doc: mupdf.Document | null = null;
let options: PdfOptions | null = null;
let pageCount = 0;
let index = 0;
let busy = false;

process.on("message", (msg: { type?: string; bytes?: Uint8Array; options?: PdfOptions; budget?: number }) => {
  if (msg?.type === "job" && !doc && msg.bytes && msg.options) {
    options = msg.options;
    const opened = openPdf(msg.bytes, options);
    if (!opened.ok) return send({ type: "error", code: opened.code, message: opened.message });
    doc = opened.doc;
    pageCount = opened.pageCount;
    send({ type: "open", pageCount, title: opened.title.slice(0, 1000) });
    return;
  }
  if (msg?.type === "next" && doc && options && !busy && index < pageCount) {
    busy = true;
    void nextPage(doc, options, Number(msg.budget) || 0).finally(() => (busy = false));
  }
});

async function nextPage(d: mupdf.Document, opts: PdfOptions, budget: number) {
  const i = index++;
  let page;
  try {
    page = extractPage(d, i, opts);
  } catch (err) {
    return send({
      type: "error",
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
    return send({
      type: "error",
      code: "pdf-page-failed",
      message: `The picture of page ${i + 1} could not be encoded (${String((err as Error)?.message ?? err).slice(0, 120)})`,
    });
  }
  send({ type: "page", ...rest, image });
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
