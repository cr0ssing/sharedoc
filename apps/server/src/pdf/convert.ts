/**
 * PDF upload → one HTML page (see html.ts). The parsing and rendering run in a worker thread per
 * conversion (worker.ts), never on the thread that serves requests and realtime rooms; page pictures
 * are encoded here with sharp (libuv threads), one page at a time.
 *
 * Uploads may be anonymous, so a conversion is a CPU and memory cost anyone can ask for: at most
 * `concurrency` run at once, a bounded queue waits (`pdf-busy` beyond it), each has a wall-clock
 * limit after which its worker is terminated (`pdf-timeout`), and pages, pixels per page, text per
 * page and the size of the resulting HTML are capped.
 */
import { Worker } from "node:worker_threads";
import sharp from "sharp";
import { LIMITS, type PolicyIssue } from "@sharedoc/shared";
import type { PdfOptions, PdfPageData } from "./extract.ts";
import { buildPdfHtml, pageOverhead, type RenderedPage } from "./html.ts";

export interface ConverterOptions {
  /** Conversions running at once. */
  concurrency: number;
  /** Conversions waiting for a slot; more are refused with `pdf-busy`. */
  maxQueue: number;
  /** Wall-clock limit of one conversion, queueing excluded. */
  timeoutMs: number;
  /** Size budget of the resulting HTML. */
  maxHtmlBytes: number;
  pdf: PdfOptions;
}

export const DEFAULT_CONVERTER_OPTIONS: ConverterOptions = {
  concurrency: 2,
  maxQueue: 8,
  timeoutMs: 60_000,
  maxHtmlBytes: LIMITS.maxPdfHtmlBytes,
  pdf: {
    maxPages: LIMITS.maxPdfPages,
    // 144 dpi: sharp at a page's print size on 1.5x screens, readable when zoomed on phones
    scale: 2,
    // a letter page at scale 2 is 1.94 Mpx; larger pages (posters, A3) are rendered coarser
    maxPixels: 2_500_000,
    maxCharsPerPage: 30_000,
  },
};

/**
 * Picture encodings, best first. A page whose share of the budget is too small for the first steps
 * gets a later one; the last one is used whatever its size.
 */
const IMAGE_STEPS = [
  { scale: 1, quality: 60 },
  { scale: 0.8, quality: 50 },
  { scale: 0.62, quality: 45 },
  { scale: 0.45, quality: 40 },
] as const;

export type PdfResult =
  | { ok: true; html: string; title: string; pageCount: number; imageBytes: number; ms: number }
  | { ok: false; issue: PolicyIssue };

class Timeout extends Error {}

export class PdfConverter {
  private running = 0;
  private readonly queue: (() => void)[] = [];
  readonly options: ConverterOptions;

  constructor(options: Partial<ConverterOptions> = {}) {
    this.options = { ...DEFAULT_CONVERTER_OPTIONS, ...options };
  }

  async convert(path: string, bytes: Uint8Array, fallbackTitle: string): Promise<PdfResult> {
    if (this.running >= this.options.concurrency) {
      if (this.queue.length >= this.options.maxQueue)
        return {
          ok: false,
          issue: { path, code: "pdf-busy", message: "The server is busy converting PDFs; try again shortly" },
        };
      await new Promise<void>((resolve) => this.queue.push(resolve));
    } else this.running++;
    try {
      return await this.run(path, bytes, fallbackTitle);
    } finally {
      const next = this.queue.shift();
      if (next)
        next(); // hand the slot over
      else this.running--;
    }
  }

  private async run(path: string, bytes: Uint8Array, fallbackTitle: string): Promise<PdfResult> {
    const started = performance.now();
    const opts = this.options;
    // the worker gets its own copy: the caller's buffer stays usable (it is stored as the source)
    const worker = new Worker(new URL("./worker.ts", import.meta.url), {
      workerData: { bytes: new Uint8Array(bytes), options: opts.pdf },
    });
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Timeout()), opts.timeoutMs);
    });
    const inbox = new Inbox(worker);
    try {
      const work = async (): Promise<PdfResult> => {
        const open = await inbox.next();
        if (open.type === "error")
          return { ok: false, issue: { path, code: open.code, message: open.message } };
        if (open.type !== "open") throw new Error("unexpected worker message");
        const title = open.title || fallbackTitle;
        const pages: RenderedPage[] = [];
        let used = Buffer.byteLength(buildPdfHtml(title, []), "utf8");
        let imageBytes = 0;
        worker.postMessage({ type: "next" });
        for (let i = 0; i < open.pageCount; i++) {
          const msg = await inbox.next();
          if (msg.type === "error")
            return { ok: false, issue: { path, code: msg.code, message: msg.message } };
          if (msg.type !== "page") throw new Error("unexpected worker message");
          // render the next page while this one is encoded
          if (i + 1 < open.pageCount) worker.postMessage({ type: "next" });
          const { pixels, pixelWidth, pixelHeight, ...rest } = msg.page;
          const overhead = pageOverhead(rest);
          // this page's fair share of what is left, as base64 (4/3) → bytes
          const share = ((opts.maxHtmlBytes - used) / (open.pageCount - i) - overhead) * 0.75;
          const image = await encodePage(pixels, pixelWidth, pixelHeight, share);
          pages.push({ width: rest.width, height: rest.height, runs: rest.runs, links: rest.links, image });
          used += overhead + Math.ceil(image.data.length / 3) * 4;
          imageBytes += image.data.length;
        }
        const html = buildPdfHtml(title, pages);
        const size = Buffer.byteLength(html, "utf8");
        if (size > opts.maxHtmlBytes)
          return {
            ok: false,
            issue: {
              path,
              code: "pdf-too-large",
              message: `The PDF converts to ${mb(size)} even at the lowest image quality; the limit is ${mb(opts.maxHtmlBytes)}`,
            },
          };
        return {
          ok: true,
          html,
          title,
          pageCount: open.pageCount,
          imageBytes,
          ms: Math.round(performance.now() - started),
        };
      };
      return await Promise.race([work(), timedOut, inbox.failed]);
    } catch (err) {
      if (err instanceof Timeout)
        return {
          ok: false,
          issue: {
            path,
            code: "pdf-timeout",
            message: `Converting the PDF took longer than ${Math.round(opts.timeoutMs / 1000)} s`,
          },
        };
      if (err instanceof WorkerFailed)
        return { ok: false, issue: { path, code: "pdf-invalid", message: "The PDF could not be converted" } };
      throw err;
    } finally {
      clearTimeout(timer);
      void worker.terminate();
    }
  }
}

type WorkerMessage =
  | { type: "open"; pageCount: number; title: string }
  | { type: "page"; page: PdfPageData }
  | { type: "error"; code: string; message: string };

class WorkerFailed extends Error {}

/** Worker messages as a queue; `failed` rejects when the worker dies (crash, out of memory). */
class Inbox {
  private readonly messages: WorkerMessage[] = [];
  private waiting: ((m: WorkerMessage) => void) | null = null;
  readonly failed: Promise<never>;

  constructor(worker: Worker) {
    worker.on("message", (m: WorkerMessage) => {
      if (this.waiting) {
        const w = this.waiting;
        this.waiting = null;
        w(m);
      } else this.messages.push(m);
    });
    this.failed = new Promise<never>((_, reject) => {
      worker.once("error", (err: Error) => {
        console.error("[sharedoc] pdf worker failed:", err.message);
        reject(new WorkerFailed());
      });
      worker.once("exit", () => reject(new WorkerFailed()));
    });
    this.failed.catch(() => {}); // only observed while a conversion waits on it
  }

  next(): Promise<WorkerMessage> {
    const m = this.messages.shift();
    if (m) return Promise.resolve(m);
    return new Promise((resolve) => (this.waiting = resolve));
  }
}

async function encodePage(
  pixels: Uint8Array,
  width: number,
  height: number,
  budget: number,
): Promise<RenderedPage["image"]> {
  let last: RenderedPage["image"] | null = null;
  for (const step of IMAGE_STEPS) {
    const w = Math.max(1, Math.round(width * step.scale));
    const h = Math.max(1, Math.round(height * step.scale));
    let img = sharp(pixels, { raw: { width, height, channels: 3 } });
    if (step.scale !== 1) img = img.resize(w, h, { kernel: "lanczos3" });
    const data = await img.webp({ quality: step.quality, effort: 4 }).toBuffer();
    last = { mime: "image/webp", data, width: w, height: h };
    if (data.length <= budget) break;
  }
  return last!;
}

function mb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** The server's converter (tests make their own with other limits). */
export const pdfConverter = new PdfConverter();
