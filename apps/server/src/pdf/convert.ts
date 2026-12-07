/**
 * PDF upload → one HTML page (see html.ts) and its pictures (images.ts). The parsing, rendering and
 * picture encoding run in a child process per conversion (child.ts), never in the process that serves
 * requests and realtime rooms: its CPU, its memory (MuPDF's WASM heap, decoded images, libvips) and its
 * crashes stay there, and the parent can kill it at any moment.
 *
 * Uploads may be anonymous, so a conversion is a cost anyone can ask for. What bounds it:
 * - Admission: a conversion needs a ticket. Tickets are limited in total (`concurrency` running +
 *   `maxQueue` waiting) and per client address (`maxPerAddress`), and taking one counts against the
 *   address's rate limit (`ratePerWindow` per `rateWindowMs`; an unused ticket gives its hit back to the
 *   window it was charged in). A large upload body takes its ticket before the body is read (app.ts), a
 *   small one as soon as the parsed request is seen to hold a PDF, before it is decoded (routes/docs.ts).
 * - Waiting: at most `queueTimeoutMs` for a slot (`pdf-busy`); a request whose client went away
 *   leaves the queue, or its child is killed.
 * - Time: `timeoutMs` per conversion, then the child is killed (`pdf-timeout`). On Linux the kernel
 *   also stops the child after `cpuLimitSeconds` of CPU time (RLIMIT_CPU): an orphaned child — its
 *   parent killed while the child was stuck in WASM — ends without anyone watching it.
 * - Memory: on Linux the child is started under a hard limit of its data segment (RLIMIT_DATA,
 *   `dataLimitBytes`, by default `memoryLimitBytes` + V8's code range): allocations past it are
 *   refused by the kernel, which ends the conversion as `pdf-too-complex`. Node's own reservations
 *   count (≈ 640 MB before a byte of the PDF is read, 512 MB of it the code range, never resident), so
 *   the value was calibrated (ARCHITECTURE.md). As a second line the parent samples the child's
 *   resident set (`/proc/<pid>/status`) every `memoryPollMs` and kills it above `memoryLimitBytes`. Where the hard limits cannot be set (not Linux, no `/bin/sh` or its `ulimit`
 *   refuses the values) the server says so once at startup (`hardLimits`); then only V8's heap cap
 *   (`--max-old-space-size`), the sampling (Linux) and the wall-clock limit hold.
 * - Output: results come as length-prefixed frames on a pipe (frames.ts). Every frame header is
 *   checked before its payload is read: a type not asked for, a page index other than the one asked
 *   for, a declared length over the cap (the pictures' budget, the text budget) ends the child at once.
 *   Every page is then checked field by field (page count, characters, links, the stored HTML against
 *   `maxTextBytes`).
 * - A slot is free again only once the child has exited. Live children are tracked; `close()` (server
 *   shutdown) and the process's exit kill them.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { LIMITS, type PolicyIssue } from "@sharedoc/shared";
import { RateLimiter } from "../access.ts";
import type { PdfLink, PdfOptions, PdfRun } from "./extract.ts";
import {
  encodeFrame,
  FRAME,
  FrameReader,
  OUT_OF_MEMORY,
  OUT_OF_MEMORY_EXIT,
  type FrameHeader,
} from "./frames.ts";
import { PdfHtmlBuilder, type RenderedPage } from "./html.ts";
import { isWebp, type ImageInsert } from "./images.ts";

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
  /** How long a request holding a ticket may take to send its body (408, connection closed). */
  bodyDeadlineMs: number;
  /**
   * Hard limit of the child's data segment in bytes (RLIMIT_DATA; Linux with `/bin/sh`); 0 = none.
   * Includes Node's own reservations (see above; `dataLimitFor`).
   */
  dataLimitBytes: number;
  /** Hard limit of the child's CPU time in seconds (RLIMIT_CPU; Linux with `/bin/sh`); 0 = none. */
  cpuLimitSeconds: number;
  /** Resident memory of the child above which the parent kills it (`pdf-too-complex`); Linux only. */
  memoryLimitBytes: number;
  memoryPollMs: number;
  /** V8 heap of the child (MB). */
  childHeapMb: number;
  /** The stored HTML (markup + text layer, what the server parses). */
  maxTextBytes: number;
  /** The pictures together (WebP bytes, before base64). */
  maxImageBytes: number;
  pdf: PdfOptions;
  /** The child's module (tests substitute misbehaving ones). */
  child: URL;
}

/**
 * What RLIMIT_DATA counts of a Node process that is never resident: V8's code range, reserved
 * writable at startup (x64: a 510 MB mapping of `node -e` VmData 573 MB; smaller on arm64, where the
 * limit is then looser by the difference).
 */
export const V8_CODE_RANGE_BYTES = 512 * 1024 * 1024;

/**
 * The hard data limit for a conversion allowed `memoryLimitBytes`: that plus the code range. With the
 * default 768 MB, 1280 MB. Calibrated (ARCHITECTURE.md, "PDF uploads"): the smallest limit under which
 * the sample PDFs and a 40-page PDF at the size limits convert was 830 MB on the host (Debian, glibc)
 * and 760 MB in the image (Alpine, musl); the default leaves 450 MB (54 %) above the larger.
 */
export const dataLimitFor = (memoryLimitBytes: number) => memoryLimitBytes + V8_CODE_RANGE_BYTES;

export const DEFAULT_CONVERTER_OPTIONS: ConverterOptions = {
  concurrency: 2,
  maxQueue: 8,
  maxPerAddress: 2,
  ratePerWindow: 30,
  rateWindowMs: 10 * 60_000,
  queueTimeoutMs: 30_000,
  timeoutMs: 60_000,
  bodyDeadlineMs: 60_000,
  dataLimitBytes: dataLimitFor(768 * 1024 * 1024),
  // CPU time counts every thread (V8's compiler and GC threads too): twice the wall-clock limit
  cpuLimitSeconds: 120,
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

/** Caps on what one frame of the child may declare (checked before its payload is read). */
const SMALL_FRAME_BYTES = 16 * 1024;
/**
 * A page's text layer and links as JSON: at most `2 × maxCharsPerPage` characters in runs of ~200
 * bytes of fields each, `maxLinksPerPage` links of ≤ 2 KB. Far above what a real page sends.
 */
const pageMetaCap = (o: PdfOptions) => o.maxCharsPerPage * 2 * 256 + o.maxLinksPerPage * 2_200 + 64 * 1024;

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
  /** The rate-limit window the ticket was charged to (a refund goes there, or nowhere). */
  readonly window: number | undefined;
  constructor(owner: PdfConverter, address: string, window: number | undefined) {
    this.owner = owner;
    this.address = address;
    this.window = window;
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

/** Whether the kernel limits are put on conversion children, and how. */
export type HardLimits =
  { applied: true; shell: string; dataKb: number; cpuSeconds: number } | { applied: false; reason: string };

const SHELL = "/bin/sh";
const limitsProbed = new Map<string, HardLimits>();

/**
 * `ulimit` commands for the limits that are set (0 = not set). CPU: the soft limit sends SIGXCPU (so
 * the parent can tell it from a crash), the hard limit 5 s later SIGKILL (in case it is caught).
 */
function ulimitCommands(dataKb: number, cpuSeconds: number): string {
  const parts: string[] = [];
  if (dataKb > 0) parts.push(`ulimit -d ${dataKb}`);
  if (cpuSeconds > 0) parts.push(`ulimit -S -t ${cpuSeconds}`, `ulimit -H -t ${cpuSeconds + 5}`);
  return parts.join(" && ");
}

/** A process's data segment in bytes (Linux; what RLIMIT_DATA limits), or null. */
function dataBytes(pid: number): number | null {
  try {
    const m = /^VmData:\s+(\d+)\s+kB/m.exec(readFileSync(`/proc/${pid}/status`, "latin1"));
    return m ? Number(m[1]) * 1024 : null;
  } catch {
    return null;
  }
}

/**
 * A child that was seen this close to its data limit and then died of a signal without a word ran
 * out of memory: under RLIMIT_DATA some refusals (a thread stack, a guard page) end the process with
 * SIGSEGV or SIGABRT before anything can be reported.
 */
const NEAR_DATA_LIMIT = 128 * 1024 * 1024;

/**
 * Whether children can be started under these limits: Linux (RLIMIT_DATA covers `mmap` there since
 * 4.7; elsewhere it does not bound what WASM and native code allocate), `/bin/sh`, and its `ulimit`
 * accepting the values (a hard limit below them, set by the container, refuses). Probed once per
 * value pair.
 */
export function hardLimits(dataLimitBytes: number, cpuLimitSeconds: number): HardLimits {
  const dataKb = Math.max(0, Math.floor(dataLimitBytes / 1024));
  const cpuSeconds = Math.max(0, Math.ceil(cpuLimitSeconds));
  const key = `${dataKb}/${cpuSeconds}`;
  const known = limitsProbed.get(key);
  if (known) return known;
  let result: HardLimits;
  if (dataKb === 0 && cpuSeconds === 0) result = { applied: false, reason: "disabled by configuration" };
  else if (process.platform !== "linux")
    result = {
      applied: false,
      reason: `the kernel limits are used on Linux only (this is ${process.platform})`,
    };
  else if (!existsSync(SHELL)) result = { applied: false, reason: `${SHELL} is missing` };
  else {
    const probe = spawnSync(SHELL, ["-c", `${ulimitCommands(dataKb, cpuSeconds)} && echo ok`], {
      encoding: "utf8",
      env: {},
      timeout: 5_000,
    });
    result =
      probe.stdout?.trim() === "ok"
        ? { applied: true, shell: SHELL, dataKb, cpuSeconds }
        : {
            applied: false,
            reason: `${SHELL} refused the limits (${(probe.stderr || probe.error?.message || "no output").trim().slice(0, 200)})`,
          };
  }
  limitsProbed.set(key, result);
  return result;
}

/** Every live child of every converter: killed when this process exits, however it exits normally. */
const LIVE = new Set<ChildProcess>();
let exitHook = false;
function track(child: ChildProcess): void {
  LIVE.add(child);
  if (exitHook) return;
  exitHook = true;
  process.on("exit", () => {
    for (const c of LIVE) {
      try {
        c.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }
  });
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
  /** Running conversions: their child and how to stop them (`close`). */
  private readonly runs = new Map<ChildProcess, { stop: (r: PdfResult) => void; closed: Promise<unknown> }>();
  private closing = false;
  readonly options: ConverterOptions;

  constructor(options: Partial<ConverterOptions> = {}) {
    this.options = { ...DEFAULT_CONVERTER_OPTIONS, ...options };
    this.rate = new RateLimiter(this.options.ratePerWindow, this.options.rateWindowMs);
  }

  /** Conversions running and tickets held (tests, health). */
  get load(): { running: number; tickets: number; queued: number } {
    return { running: this.running, tickets: this.tickets, queued: this.queue.length };
  }

  /** Process ids of the live conversion children (tests). */
  get pids(): number[] {
    return [...this.runs.keys()].flatMap((c) => (c.pid === undefined ? [] : [c.pid]));
  }

  /** The kernel limits this converter's children get (probed once; see `hardLimits`). */
  limits(): HardLimits {
    return hardLimits(this.options.dataLimitBytes, this.options.cpuLimitSeconds);
  }

  /** Takes a conversion ticket for `address`, or says why not (`pdf-busy`, `pdf-rate-limited`). */
  reserve(address: string, path = ""): Reservation {
    const o = this.options;
    if (
      this.closing ||
      this.tickets >= o.concurrency + o.maxQueue ||
      (this.perAddress.get(address) ?? 0) >= o.maxPerAddress
    )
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
    return { ok: true, ticket: new Ticket(this, address, this.rate.windowOf(address)) };
  }

  /** Called by `Ticket.release`. */
  releaseTicket(t: Ticket): void {
    this.tickets--;
    const n = (this.perAddress.get(t.address) ?? 1) - 1;
    if (n > 0) this.perAddress.set(t.address, n);
    else this.perAddress.delete(t.address);
    if (!t.used && t.window !== undefined) this.rate.refund(t.address, t.window);
  }

  /**
   * Server shutdown: no new tickets, queued conversions are dropped and running ones killed
   * (`pdf-cancelled`). Resolves once every child has exited.
   */
  async close(): Promise<void> {
    this.closing = true;
    for (const q of this.queue.splice(0)) q.drop();
    const runs = [...this.runs.values()];
    for (const r of runs)
      r.stop(issue("", "pdf-cancelled", "The server is shutting down; try again shortly"));
    await Promise.all(runs.map((r) => r.closed));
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
        // `close()` may have run while this waited: no child is started behind it
        if (this.closing)
          return issue(path, "pdf-cancelled", "The server is shutting down; try again shortly");
        return await this.run(path, bytes, fallbackTitle, opts.signal);
      } finally {
        this.releaseSlot();
      }
    } finally {
      if (own) ticket!.release();
    }
  }

  private acquire(signal: AbortSignal | undefined): Promise<"ok" | "timeout" | "cancelled"> {
    if (signal?.aborted || this.closing) return Promise.resolve("cancelled");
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
        drop: () => leave("cancelled"),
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

  /** A child under the kernel limits where they can be set (see `hardLimits`). */
  private spawnChild(): ChildProcess {
    const o = this.options;
    // A fixed number of V8 worker threads: their stacks count against RLIMIT_DATA, so the baseline the
    // data limit was calibrated with must not grow with the machine's core count.
    const args = [`--max-old-space-size=${o.childHeapMb}`, "--v8-pool-size=2", fileURLToPath(o.child)];
    const options = { env: childEnv(), stdio: ["pipe", "ignore", "pipe", "pipe"] as const };
    const limits = this.limits();
    if (!limits.applied) return spawn(process.execPath, args, { ...options, stdio: [...options.stdio] });
    // `exec` keeps the pid and the pipes: the shell becomes the child, with its limits
    return spawn(
      limits.shell,
      [
        "-c",
        `${ulimitCommands(limits.dataKb, limits.cpuSeconds)} && exec "$0" "$@"`,
        process.execPath,
        ...args,
      ],
      { ...options, stdio: [...options.stdio] },
    );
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
    const unavailable = () =>
      issue(path, "pdf-unavailable", "The PDF converter could not be started; try again later");
    let child: ChildProcess;
    try {
      child = this.spawnChild();
    } catch (err) {
      console.error("[sharedoc] pdf converter could not start:", (err as Error).message);
      return unavailable();
    }
    track(child);
    /** Set by the first outcome (result or failure); later ones are ignored. */
    let finished = false;
    let ready = false;
    let stderr = "";
    child.stderr?.on("data", (d: Buffer) => {
      if (stderr.length < 4000) stderr += d.toString("utf8");
    });
    const stdin = child.stdin as Writable | null;
    const results = child.stdio[3] as Readable | null;
    stdin?.on("error", () => {}); // a child that is gone: reported by its exit
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once("close", (code, sig) => resolve({ code, signal: sig }));
      child.on("error", (err) => {
        if (child.pid === undefined) resolve({ code: null, signal: null });
        else if (!finished) console.error("[sharedoc] pdf converter:", err.message);
      });
    });
    void closed.then(() => {
      LIVE.delete(child);
      this.runs.delete(child);
    });

    let reader: FrameReader | null = null;
    const tooComplex = () =>
      issue(path, "pdf-too-complex", "Converting the PDF needs more memory than a conversion may use");
    // The first failure wins; it kills the child.
    let failed: ((r: PdfResult) => void) | null = null;
    const failure = new Promise<PdfResult>((resolve) => (failed = resolve));
    const fail = (r: PdfResult) => {
      if (finished) return;
      finished = true;
      reader?.stop();
      child.kill("SIGKILL");
      failed!(r);
    };
    this.runs.set(child, {
      stop: (r) => fail({ ...r, ...(r.ok ? {} : { issue: { ...r.issue, path } }) }),
      closed,
    });
    void closed.then(({ code, signal: sig }) => {
      if (finished) return;
      const log = `(code ${code}, signal ${sig})${stderr ? `: ${stderr.trim().slice(0, 500)}` : ""}`;
      if (!ready) {
        console.error(`[sharedoc] pdf converter could not start ${log}`);
        return fail(unavailable());
      }
      console.error(`[sharedoc] pdf converter exited ${log}`);
      if (sig === "SIGXCPU")
        return fail(
          issue(path, "pdf-timeout", `Converting the PDF took more than ${o.cpuLimitSeconds} s of CPU time`),
        );
      if (code === OUT_OF_MEMORY_EXIT || OUT_OF_MEMORY.test(stderr)) return fail(tooComplex());
      if (
        sig !== null &&
        limits.applied &&
        limits.dataKb > 0 &&
        peakData > limits.dataKb * 1024 - NEAR_DATA_LIMIT
      )
        return fail(tooComplex());
      // a clean exit with an answer still owed is the converter breaking its protocol, not this PDF
      if (code === 0 && sig === null) return fail(badOutput(path, "an exit before its answer"));
      fail(
        issue(
          path,
          "pdf-crashed",
          "The PDF converter stopped on this file; it would stop the same way again",
        ),
      );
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
    let peakData = 0;
    const limits = this.limits();
    const watch =
      process.platform === "linux"
        ? setInterval(() => {
            const rss = child.pid ? residentBytes(child.pid) : null;
            if (rss === null) return;
            peakRss = Math.max(peakRss, rss);
            if (limits.applied) peakData = Math.max(peakData, dataBytes(child.pid!) ?? 0);
            if (rss > o.memoryLimitBytes) fail(tooComplex());
          }, o.memoryPollMs)
        : undefined;
    const onAbort = () => fail(issue(path, "pdf-cancelled", "The request was cancelled"));
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();

    /*
     * The channel. The parent asks, the child answers with exactly one frame; `expect` is what may
     * come. Anything else — a frame while nothing was asked, another type, another page, a length over
     * the cap — ends the child before its payload is read.
     */
    let expect: { types: number[]; index: number; metaCap: number; dataCap: number } | null = null;
    let deliver: ((f: { type: number; meta: unknown; data: Buffer }) => void) | null = null;
    const violation = (what: string) => fail(badOutput(path, what));
    reader = new FrameReader(
      (h: FrameHeader) => {
        const e = expect;
        expect = null; // one answer per question
        if (!e) return (violation("a frame nobody asked for"), false);
        if (!e.types.includes(h.type)) return (violation(`an unexpected frame (type ${h.type})`), false);
        if (h.type === FRAME.page && h.index !== e.index)
          return (violation(`page ${h.index + 1} when page ${e.index + 1} was asked for`), false);
        if (h.metaLength > (h.type === FRAME.page ? e.metaCap : SMALL_FRAME_BYTES))
          return (violation(`a frame of ${h.metaLength} bytes`), false);
        if (h.type !== FRAME.page && h.dataLength > 0) return (violation("data on a small frame"), false);
        if (h.type === FRAME.page && h.dataLength > e.dataCap) {
          fail(picturesTooLarge(e.index));
          return false;
        }
        return true;
      },
      (h, metaBytes, data) => {
        let meta: unknown;
        try {
          meta = JSON.parse(metaBytes.toString("utf8"));
        } catch {
          return violation("a frame that is not JSON");
        }
        const d = deliver;
        deliver = null;
        d?.({ type: h.type, meta, data });
      },
    );
    results?.on("data", (chunk: Buffer) => reader?.push(chunk));
    results?.on("error", () => {});
    const ask = (
      types: number[],
      index = 0,
      caps: { metaCap: number; dataCap: number } = { metaCap: SMALL_FRAME_BYTES, dataCap: 0 },
    ) =>
      new Promise<{ type: number; meta: unknown; data: Buffer }>((resolve) => {
        expect = { types, index, ...caps };
        deliver = resolve;
      });
    const post = (type: number, index: number, meta: unknown, data?: Uint8Array) => {
      if (finished || !stdin?.writable) return;
      for (const b of encodeFrame(type, index, meta, data)) stdin.write(b);
    };
    const picturesTooLarge = (i: number) =>
      issue(
        path,
        "pdf-too-large",
        `The pictures of the PDF's pages need more than ${mb(o.maxImageBytes)} even at the lowest quality (stopped at page ${i + 1})`,
      );

    const work = async (): Promise<PdfResult> => {
      await ask([FRAME.ready]);
      ready = true;
      const opening = ask([FRAME.open, FRAME.error]);
      post(FRAME.job, 0, { pdf: o.pdf }, bytes);
      const first = classify(await opening);
      if (first.type === "error") return issue(path, first.code, first.message);
      if (first.type !== "open" || first.pageCount > o.pdf.maxPages)
        return badOutput(path, "an unexpected first frame");
      const title = first.title.replace(/\s+/g, " ").trim().slice(0, 500) || fallbackTitle;
      const builder = new PdfHtmlBuilder(title);
      let imageBytes = 0;
      for (let i = 0; i < first.pageCount; i++) {
        const left = o.maxImageBytes - imageBytes;
        // this page's fair share of what is left of the picture budget
        const budget = Math.max(0, left / (first.pageCount - i));
        const answer = ask([FRAME.page, FRAME.error], i, { metaCap: pageMetaCap(o.pdf), dataCap: left });
        post(FRAME.next, i, { budget });
        const msg = classify(await answer);
        if (msg.type === "error") return issue(path, msg.code, msg.message);
        if (msg.type !== "page") return badOutput(path, "an unexpected frame");
        const page = checkPage(msg.meta, msg.data, o.pdf);
        if (typeof page === "string") return badOutput(path, page);
        imageBytes += page.webp.byteLength;
        const rendered: RenderedPage = {
          width: page.width,
          height: page.height,
          runs: page.runs,
          links: page.links,
          image: page.image,
        };
        const markup = PdfHtmlBuilder.markup(rendered, i + 1);
        if (builder.bytes + markup.bytes > o.maxTextBytes)
          return issue(
            path,
            "pdf-too-large",
            `The PDF's text and layout need more than ${mb(o.maxTextBytes)} (stopped at page ${i + 1})`,
          );
        builder.add(markup, page.webp);
      }
      const { html, head, images } = builder.finish();
      return {
        ok: true,
        html,
        head,
        images,
        title,
        pageCount: first.pageCount,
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
          return badOutput(path, "something the parent could not read");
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
      reader.stop();
      child.kill("SIGKILL");
    }
    await closed;
    if (result.ok) result.peakRss = peakRss;
    return result;
  }
}

/** The child broke the protocol: a fault of the service (retryable), not of the PDF. */
function badOutput(path: string, what: string): PdfResult {
  console.error(`[sharedoc] pdf converter sent ${what}`);
  return issue(path, "pdf-bad-output", "The PDF converter misbehaved; try again later");
}

function mb(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

type ChildMessage =
  | { type: "open"; pageCount: number; title: string }
  | { type: "page"; meta: Record<string, unknown>; data: Buffer }
  | { type: "error"; code: string; message: string }
  | { type: "invalid" };

const ERROR_CODES = new Set([
  "pdf-invalid",
  "pdf-encrypted",
  "pdf-too-many-pages",
  "pdf-page-failed",
  "pdf-too-complex",
]);

/** Shape check of a frame's JSON; anything unexpected becomes `invalid`. */
function classify(f: { type: number; meta: unknown; data: Buffer }): ChildMessage {
  const o = f.meta as Record<string, unknown> | null;
  if (!o || typeof o !== "object") return { type: "invalid" };
  if (
    f.type === FRAME.open &&
    Number.isSafeInteger(o.pageCount) &&
    (o.pageCount as number) >= 1 &&
    typeof o.title === "string"
  )
    return { type: "open", pageCount: o.pageCount as number, title: o.title };
  if (
    f.type === FRAME.error &&
    typeof o.code === "string" &&
    ERROR_CODES.has(o.code) &&
    typeof o.message === "string"
  )
    return { type: "error", code: o.code, message: o.message.slice(0, 300) };
  if (f.type === FRAME.page) return { type: "page", meta: o, data: f.data };
  return { type: "invalid" };
}

interface CheckedPage {
  width: number;
  height: number;
  runs: PdfRun[];
  links: PdfLink[];
  image: { width: number; height: number };
  webp: Buffer;
}

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const FAMILIES = new Set(["serif", "sans", "mono"]);
const SEPS = new Set(["", " ", "\n"]);
const HREF = /^https?:\/\/[^\s]+$/i;

/** A page frame checked field by field against the limits; a string says what was wrong. */
function checkPage(m: Record<string, unknown>, webp: Buffer, o: PdfOptions): CheckedPage | string {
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
    !Number.isSafeInteger(img.width) ||
    !Number.isSafeInteger(img.height) ||
    (img.width as number) < 1 ||
    (img.height as number) < 1 ||
    (img.width as number) > o.maxSide ||
    (img.height as number) > o.maxSide ||
    !isWebp(webp)
  )
    return "a malformed picture";
  return {
    width,
    height,
    runs: runs as PdfRun[],
    links: links as PdfLink[],
    image: { width: img.width as number, height: img.height as number },
    webp,
  };
}

/** A converter with the default limits (the server makes its own from its configuration; tests too). */
export const pdfConverter = new PdfConverter();
