/**
 * PDF upload → one HTML page (see html.ts) and its pictures (images.ts). The parsing, rendering and
 * picture encoding run in a child process per conversion (child.ts), never in the process that serves
 * requests and realtime rooms: its CPU, its memory (MuPDF's WASM heap, decoded images, libvips) and its
 * crashes stay there, and the parent can kill it at any moment.
 *
 * Uploads may be anonymous, so a conversion is a cost anyone can ask for. What bounds it:
 * - Admission: a conversion needs a ticket. Tickets are limited in total (`concurrency` running +
 *   `maxQueue` waiting) and per client address (`maxPerAddress`), and taking one counts against the
 *   address's rate limit (`ratePerWindow` per `rateWindowMs`). A large upload body takes its ticket
 *   before the body is read (app.ts); a small one when the conversion starts.
 * - Waiting: at most `queueTimeoutMs` for a slot (`pdf-busy`); a request whose client went away
 *   leaves the queue, or its child is killed.
 * - Time: `timeoutMs` per conversion, then the child is killed (`pdf-timeout`).
 * - Memory: on Linux the parent reads the child's resident set (`/proc/<pid>/status`) every
 *   `memoryPollMs` and kills it above `memoryLimitBytes` (`pdf-too-complex`). Elsewhere only V8's own
 *   heap is capped (`--max-old-space-size`); WASM and native memory are not.
 * - Output: every page is checked as it arrives (page count, characters, links, the stored HTML
 *   against `maxTextBytes`, the pictures against `maxImageBytes`) and the child is killed the moment
 *   one is exceeded.
 * - A slot is free again only once the child has exited.
 */
import { fork, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { LIMITS, type PolicyIssue } from "@sharedoc/shared";
import { RateLimiter } from "../access.ts";
import type { PdfLink, PdfOptions, PdfRun } from "./extract.ts";
import { PdfHtmlBuilder, type RenderedPage } from "./html.ts";
import type { ImageInsert } from "./images.ts";

export interface ConverterOptions {
  /** Conversions running at once. */
  concurrency: number;
  /** Conversions waiting for a slot; tickets beyond running + waiting are refused (`pdf-busy`). */
  maxQueue: number;
  /** Tickets one client address may hold at once. */
  maxPerAddress: number;
  /** Conversions per address and window (`pdf-rate-limited`). */
  ratePerWindow: number;
  rateWindowMs: number;
  /** Longest wait for a slot (`pdf-busy`). */
  queueTimeoutMs: number;
  /** Wall-clock limit of one conversion, queueing excluded (`pdf-timeout`). */
  timeoutMs: number;
  /** Resident memory of the child above which it is killed (`pdf-too-complex`); Linux only. */
  memoryLimitBytes: number;
  memoryPollMs: number;
  /** V8 heap of the child (MB); the one memory limit that also holds off Linux. */
  childHeapMb: number;
  /** The stored HTML (markup + text layer, what the server parses). */
  maxTextBytes: number;
  /** The pictures together (WebP bytes). */
  maxImageBytes: number;
  pdf: PdfOptions;
  /** The child's module (tests substitute misbehaving ones). */
  child: URL;
}

export const DEFAULT_CONVERTER_OPTIONS: ConverterOptions = {
  concurrency: 2,
  maxQueue: 8,
  maxPerAddress: 2,
  ratePerWindow: 30,
  rateWindowMs: 10 * 60_000,
  queueTimeoutMs: 30_000,
  timeoutMs: 60_000,
  memoryLimitBytes: 768 * 1024 * 1024,
  memoryPollMs: 50,
  childHeapMb: 256,
  maxTextBytes: LIMITS.maxTotalBytes,
  maxImageBytes: LIMITS.maxPdfImageBytes,
  child: new URL("./child.ts", import.meta.url),
  pdf: {
    maxPages: LIMITS.maxPdfPages,
    // 144 dpi: sharp at a page's print size on 1.5x screens, readable when zoomed on phones
    scale: 2,
    // a letter page at scale 2 is 1.94 Mpx; larger pages (posters, A3) are rendered coarser
    maxPixels: 2_500_000,
    // WebP's limit is 16,383 px per side
    maxSide: 16_000,
    maxCharsPerPage: 30_000,
    maxLinksPerPage: 500,
  },
};

export type PdfResult =
  | {
      ok: true;
      /** The stored page: no pictures (`src=""`), what the server parses. */
      html: string;
      /** Where the pictures go in `html`, and where its `<head>` start tag ends. */
      images: ImageInsert[];
      head: number;
      title: string;
      pageCount: number;
      /** Pictures (WebP bytes) and stored HTML (UTF-8 bytes). */
      imageBytes: number;
      textBytes: number;
      ms: number;
      /** Highest resident memory of the child seen (bytes; 0 where it cannot be read). */
      peakRss: number;
    }
  | { ok: false; issue: PolicyIssue };

/** A reserved conversion: held from admission until the request is done with it. */
export class Ticket {
  private done = false;
  /** Set once a conversion ran on it: releasing an unused ticket gives its rate-limit hit back. */
  used = false;
  private readonly owner: PdfConverter;
  readonly address: string;
  constructor(owner: PdfConverter, address: string) {
    this.owner = owner;
    this.address = address;
  }
  get released(): boolean {
    return this.done;
  }
  release(): void {
    if (this.done) return;
    this.done = true;
    this.owner.releaseTicket(this);
  }
}

export type Reservation = { ok: true; ticket: Ticket } | { ok: false; issue: PolicyIssue };

export interface ConvertOptions {
  /** A ticket taken at admission; without one, one is taken now for `address`. */
  ticket?: Ticket | undefined;
  address?: string | undefined;
  /** The request's signal: aborted when the client goes away. */
  signal?: AbortSignal | undefined;
}

/** The child sees nothing of the server's environment (database URL, secrets, keys). */
function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { NODE_ENV: process.env.NODE_ENV ?? "production" };
  if (process.env.PATH) env.PATH = process.env.PATH;
  return env;
}

/** Resident memory of a process in bytes (Linux), or null where it cannot be read. */
export function residentBytes(pid: number): number | null {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "latin1");
    const m = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
    return m ? Number(m[1]) * 1024 : null;
  } catch {
    return null;
  }
}

const issue = (path: string, code: string, message: string): PdfResult => ({
  ok: false,
  issue: { path, code, message },
});

export class PdfConverter {
  private running = 0;
  private readonly queue: { grant: () => void; drop: () => void }[] = [];
  private tickets = 0;
  private readonly perAddress = new Map<string, number>();
  private readonly rate: RateLimiter;
  readonly options: ConverterOptions;

  constructor(options: Partial<ConverterOptions> = {}) {
    this.options = { ...DEFAULT_CONVERTER_OPTIONS, ...options };
    this.rate = new RateLimiter(this.options.ratePerWindow, this.options.rateWindowMs);
  }

  /** Conversions running and tickets held (tests, health). */
  get load(): { running: number; tickets: number; queued: number } {
    return { running: this.running, tickets: this.tickets, queued: this.queue.length };
  }

  /** Takes a conversion ticket for `address`, or says why not (`pdf-busy`, `pdf-rate-limited`). */
  reserve(address: string, path = ""): Reservation {
    const o = this.options;
    if (this.tickets >= o.concurrency + o.maxQueue || (this.perAddress.get(address) ?? 0) >= o.maxPerAddress)
      return {
        ok: false,
        issue: { path, code: "pdf-busy", message: "The server is busy converting PDFs; try again shortly" },
      };
    if (!this.rate.hit(address))
      return {
        ok: false,
        issue: {
          path,
          code: "pdf-rate-limited",
          message: `At most ${o.ratePerWindow} PDF conversions per ${Math.round(o.rateWindowMs / 60_000)} minutes from one address; try again later`,
        },
      };
    this.tickets++;
    this.perAddress.set(address, (this.perAddress.get(address) ?? 0) + 1);
    return { ok: true, ticket: new Ticket(this, address) };
  }

  /** Called by `Ticket.release`. */
  releaseTicket(t: Ticket): void {
    this.tickets--;
    const n = (this.perAddress.get(t.address) ?? 1) - 1;
    if (n > 0) this.perAddress.set(t.address, n);
    else this.perAddress.delete(t.address);
    if (!t.used) this.rate.refund(t.address);
  }

  async convert(
    path: string,
    bytes: Uint8Array,
    fallbackTitle: string,
    opts: ConvertOptions = {},
  ): Promise<PdfResult> {
    let ticket = opts.ticket;
    const own = !ticket || ticket.released;
    if (own) {
      const r = this.reserve(opts.address ?? "unknown", path);
      if (!r.ok) return { ok: false, issue: r.issue };
      ticket = r.ticket;
    }
    ticket!.used = true;
    try {
      const slot = await this.acquire(opts.signal);
      if (slot !== "ok")
        return slot === "timeout"
          ? issue(
              path,
              "pdf-busy",
              `The server is busy converting PDFs (waited ${Math.round(this.options.queueTimeoutMs / 1000)} s); try again shortly`,
            )
          : issue(path, "pdf-cancelled", "The request was cancelled");
      try {
        return await this.run(path, bytes, fallbackTitle, opts.signal);
      } finally {
        this.releaseSlot();
      }
    } finally {
      if (own) ticket!.release();
    }
  }

  private acquire(signal: AbortSignal | undefined): Promise<"ok" | "timeout" | "cancelled"> {
    if (signal?.aborted) return Promise.resolve("cancelled");
    if (this.running < this.options.concurrency) {
      this.running++;
      return Promise.resolve("ok");
    }
    return new Promise((resolve) => {
      const entry = {
        grant: () => {
          cleanup();
          resolve("ok"); // the slot was handed over: `running` already counts it
        },
        drop: () => {},
      };
      const leave = (why: "timeout" | "cancelled") => {
        const i = this.queue.indexOf(entry);
        if (i >= 0) this.queue.splice(i, 1);
        cleanup();
        resolve(why);
      };
      const timer = setTimeout(() => leave("timeout"), this.options.queueTimeoutMs);
      const onAbort = () => leave("cancelled");
      signal?.addEventListener("abort", onAbort, { once: true });
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      this.queue.push(entry);
    });
  }

  private releaseSlot(): void {
    const next = this.queue.shift();
    if (next) next.grant();
    else this.running--;
  }

  /** One conversion in a fresh child; returns only after the child has exited. */
  private async run(
    path: string,
    bytes: Uint8Array,
    fallbackTitle: string,
    signal?: AbortSignal,
  ): Promise<PdfResult> {
    const started = performance.now();
    const o = this.options;
    let child: ChildProcess;
    try {
      child = fork(o.child, [], {
        serialization: "advanced",
        execArgv: [`--max-old-space-size=${o.childHeapMb}`],
        env: childEnv(),
        stdio: ["ignore", "ignore", "pipe", "ipc"],
      });
    } catch (err) {
      console.error("[sharedoc] pdf converter could not start:", (err as Error).message);
      return issue(path, "pdf-crashed", "The PDF converter could not be started; try again later");
    }
    /** Set by the first outcome (result or failure); later ones are ignored. */
    let finished = false;
    let stderr = "";
    child.stderr?.on("data", (d: Buffer) => {
      if (stderr.length < 2000) stderr += d.toString("utf8");
    });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once("exit", (code, sig) => resolve({ code, signal: sig }));
      // spawn failures, kill / IPC errors: reported through `exit` (or right here when it never started)
      child.on("error", (err) => {
        if (child.pid === undefined) resolve({ code: null, signal: null });
        else if (!finished) console.error("[sharedoc] pdf converter:", err.message);
      });
    });
    // errors of a send to a child that is gone are reported by its exit, never as an 'error' event
    const post = (msg: unknown) => {
      if (child.connected) child.send(msg as object, () => {});
    };

    // The first failure wins; it kills the child.
    let failed: ((r: PdfResult) => void) | null = null;
    const failure = new Promise<PdfResult>((resolve) => (failed = resolve));
    const fail = (r: PdfResult) => {
      if (finished) return;
      finished = true;
      child.kill("SIGKILL");
      failed!(r);
    };
    void exited.then(({ code, signal: sig }) => {
      if (finished) return;
      console.error(
        `[sharedoc] pdf converter exited (code ${code}, signal ${sig})${stderr ? `: ${stderr.trim().slice(0, 500)}` : ""}`,
      );
      fail(issue(path, "pdf-crashed", "The PDF converter stopped on this file"));
    });
    const timer = setTimeout(
      () =>
        fail(
          issue(
            path,
            "pdf-timeout",
            `Converting the PDF took longer than ${Math.round(o.timeoutMs / 1000)} s`,
          ),
        ),
      o.timeoutMs,
    );
    let peakRss = 0;
    const watch =
      process.platform === "linux"
        ? setInterval(() => {
            const rss = child.pid ? residentBytes(child.pid) : null;
            if (rss === null) return;
            peakRss = Math.max(peakRss, rss);
            if (rss > o.memoryLimitBytes)
              fail(
                issue(
                  path,
                  "pdf-too-complex",
                  `Converting the PDF needs more than ${Math.round(o.memoryLimitBytes / 1024 / 1024)} MB of memory`,
                ),
              );
          }, o.memoryPollMs)
        : undefined;
    const onAbort = () => fail(issue(path, "pdf-cancelled", "The request was cancelled"));
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();

    const inbox = new Inbox(child);
    const work = async (): Promise<PdfResult> => {
      post({ type: "job", bytes, options: o.pdf });
      const open = await inbox.next();
      if (open.type === "error") return issue(path, open.code, open.message);
      if (open.type !== "open" || open.pageCount > o.pdf.maxPages)
        return badOutput(path, "an unexpected first message");
      const title = open.title.replace(/\s+/g, " ").trim().slice(0, 500) || fallbackTitle;
      const builder = new PdfHtmlBuilder(title);
      let imageBytes = 0;
      for (let i = 0; i < open.pageCount; i++) {
        // this page's fair share of what is left of the picture budget
        const budget = Math.max(0, (o.maxImageBytes - imageBytes) / (open.pageCount - i));
        post({ type: "next", budget });
        const msg = await inbox.next();
        if (msg.type === "error") return issue(path, msg.code, msg.message);
        if (msg.type !== "page") return badOutput(path, "an unexpected message");
        const page = checkPage(msg, o.pdf);
        if (typeof page === "string") return badOutput(path, page);
        imageBytes += page.image.data.length;
        if (imageBytes > o.maxImageBytes)
          return issue(
            path,
            "pdf-too-large",
            `The pictures of the PDF's pages need more than ${mb(o.maxImageBytes)} even at the lowest quality (stopped at page ${i + 1})`,
          );
        const rendered: RenderedPage = {
          width: page.width,
          height: page.height,
          runs: page.runs,
          links: page.links,
          image: { src: "", width: page.image.width, height: page.image.height },
        };
        const markup = PdfHtmlBuilder.markup(rendered, i + 1);
        if (builder.bytes + markup.bytes > o.maxTextBytes)
          return issue(
            path,
            "pdf-too-large",
            `The PDF's text and layout need more than ${mb(o.maxTextBytes)} (stopped at page ${i + 1})`,
          );
        const data = Buffer.from(
          page.image.data.buffer,
          page.image.data.byteOffset,
          page.image.data.byteLength,
        );
        builder.add(markup, `data:image/webp;base64,${data.toString("base64")}`);
      }
      const { html, head, images } = builder.finish();
      return {
        ok: true,
        html,
        head,
        images,
        title,
        pageCount: open.pageCount,
        imageBytes,
        textBytes: builder.bytes,
        ms: Math.round(performance.now() - started),
        peakRss,
      };
    };

    let result: PdfResult;
    try {
      result = await Promise.race([
        work().catch((err: unknown) => {
          console.error("[sharedoc] pdf conversion failed:", (err as Error)?.message ?? err);
          return issue(path, "pdf-crashed", "The PDF converter stopped on this file");
        }),
        failure,
      ]);
    } finally {
      clearTimeout(timer);
      if (watch) clearInterval(watch);
      signal?.removeEventListener("abort", onAbort);
    }
    // a refusal decided here (budgets, bad output) also ends the child
    if (!finished) {
      finished = true;
      child.kill("SIGKILL");
    }
    await exited;
    inbox.close();
    if (result.ok) result.peakRss = peakRss;
    return result;
  }
}

function badOutput(path: string, what: string): PdfResult {
  console.error(`[sharedoc] pdf converter sent ${what}`);
  return issue(path, "pdf-bad-output", "The PDF converter produced unusable output for this file");
}

function mb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

type ChildMessage =
  | { type: "open"; pageCount: number; title: string }
  | { type: "page"; [k: string]: unknown }
  | { type: "error"; code: string; message: string }
  | { type: "invalid" };

const ERROR_CODES = new Set(["pdf-invalid", "pdf-encrypted", "pdf-too-many-pages", "pdf-page-failed"]);

/** Shape check of a raw message; anything unexpected becomes `invalid`. */
function classify(m: unknown): ChildMessage {
  const o = m as Record<string, unknown> | null;
  if (!o || typeof o !== "object") return { type: "invalid" };
  if (
    o.type === "open" &&
    Number.isSafeInteger(o.pageCount) &&
    (o.pageCount as number) >= 1 &&
    typeof o.title === "string"
  )
    return { type: "open", pageCount: o.pageCount as number, title: o.title };
  if (
    o.type === "error" &&
    typeof o.code === "string" &&
    ERROR_CODES.has(o.code) &&
    typeof o.message === "string"
  )
    return { type: "error", code: o.code, message: o.message.slice(0, 300) };
  if (o.type === "page") return o as ChildMessage;
  return { type: "invalid" };
}

interface CheckedPage {
  width: number;
  height: number;
  runs: PdfRun[];
  links: PdfLink[];
  image: { data: Uint8Array; width: number; height: number };
}

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const FAMILIES = new Set(["serif", "sans", "mono"]);
const SEPS = new Set(["", " ", "\n"]);
const HREF = /^https?:\/\/[^\s]+$/i;

/** A page message checked field by field against the limits; a string says what was wrong. */
function checkPage(m: Record<string, unknown>, o: PdfOptions): CheckedPage | string {
  const { width, height, runs, links, image } = m;
  if (!finite(width) || !finite(height) || width <= 0 || height <= 0) return "a page without a size";
  if (!Array.isArray(runs) || !Array.isArray(links)) return "a page without text or links";
  if (links.length > o.maxLinksPerPage) return "too many links";
  let chars = 0;
  for (const r of runs as Record<string, unknown>[]) {
    if (
      !r ||
      typeof r.text !== "string" ||
      ![r.x, r.y, r.w, r.h, r.g, r.size, r.angle].every(finite) ||
      !FAMILIES.has(r.family as string) ||
      typeof r.bold !== "boolean" ||
      typeof r.italic !== "boolean" ||
      !SEPS.has(r.sep as string)
    )
      return "a malformed text run";
    chars += r.text.length;
    if (chars > o.maxCharsPerPage * 2) return "more text than allowed";
  }
  for (const l of links as Record<string, unknown>[]) {
    if (
      !l ||
      ![l.x, l.y, l.w, l.h].every(finite) ||
      typeof l.href !== "string" ||
      l.href.length > 2000 ||
      !HREF.test(l.href)
    )
      return "a malformed link";
  }
  const img = image as Record<string, unknown> | null;
  if (
    !img ||
    !(img.data instanceof Uint8Array) ||
    !Number.isSafeInteger(img.width) ||
    !Number.isSafeInteger(img.height) ||
    (img.width as number) < 1 ||
    (img.height as number) < 1 ||
    (img.width as number) > o.maxSide ||
    (img.height as number) > o.maxSide
  )
    return "a malformed picture";
  return {
    width,
    height,
    runs: runs as PdfRun[],
    links: links as PdfLink[],
    image: img as CheckedPage["image"],
  };
}

/** Child messages as a queue. */
class Inbox {
  private readonly messages: ChildMessage[] = [];
  private waiting: ((m: ChildMessage) => void) | null = null;
  private readonly onMessage: (m: unknown) => void;
  private readonly child: ChildProcess;

  constructor(child: ChildProcess) {
    this.child = child;
    this.onMessage = (raw: unknown) => {
      const m = classify(raw);
      if (this.waiting) {
        const w = this.waiting;
        this.waiting = null;
        w(m);
      } else if (this.messages.length < 4) this.messages.push(m);
      // the child speaks only when asked: a flood is a protocol error
      else this.messages.splice(0, this.messages.length, { type: "invalid" });
    };
    child.on("message", this.onMessage);
  }

  next(): Promise<ChildMessage> {
    const m = this.messages.shift();
    if (m) return Promise.resolve(m);
    return new Promise((resolve) => (this.waiting = resolve));
  }

  close(): void {
    this.child.off("message", this.onMessage);
  }
}

/** A converter with the default limits (the server makes its own from its configuration; tests too). */
export const pdfConverter = new PdfConverter();
