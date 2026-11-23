/**
 * SPIKE (phase 0 of docs/concept-snapshot-previews.md): runs one fixture of the corpus in a sandboxed
 * frame exactly like the viewer does (same bridge, same CSP, same kind of URL), asks the bridge for
 * captures and measures them.
 */
import { buildFrameHtml, newChannelToken } from "@/bridge/frame-html";
import { frameUrl } from "@/bridge/frame-url";
import type { Fixture } from "./corpus";

export const FRAME_W = 900;
export const FRAME_H = 650;
/** The same policy the server puts into every document (`DOC_CSP` in apps/server/src/policy.ts). */
const DOC_CSP =
  "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline' https:; " +
  "img-src https: data: blob:; font-src https: data:; media-src https: data: blob:; connect-src 'none'; " +
  "worker-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'";
const MAX_BYTES = 2 * 1024 * 1024;
/** Fixtures that are also captured with the other way of scaling, to compare both on a device. */
const VARIANTS = new Set(["text", "clip-scale", "dark", "data-font"]);

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface CaptureReport {
  visited: number;
  emitted: number;
  lines: number;
  slices: number;
  maxSlice: number;
  flags: Record<string, number>;
  missing: (Rect & { kind: string; underMark: boolean })[];
  share: number;
  underMark: boolean;
  fontsFellBack: string[];
  fontFallbackUnderMark: boolean;
  fontsEmbedded: string[];
  unsupported: string | null;
  lastError?: string;
}
export interface CaptureTiming {
  total: number;
  walk?: number;
  images?: number;
  compose?: number;
  raster?: number;
  draw?: number;
  draws?: number;
  settled?: boolean;
  encode?: number;
  svgChars?: number;
  scaling?: string;
}
/** The bridge's `captured` message (untrusted in the product; this page runs its own fixtures). */
export interface Captured {
  id: string;
  ok: boolean;
  refused?: string;
  wouldRefuse?: string;
  error?: string;
  bytes?: ArrayBuffer;
  mime?: string;
  width?: number;
  height?: number;
  quality?: number;
  crop?: Rect;
  mark?: Rect;
  base?: Rect;
  scale?: number;
  report?: CaptureReport;
  timing?: CaptureTiming;
  probes?: (Rect & { name: string; kind?: string })[];
}

export interface ProbeResult {
  name: string;
  kind: "box" | "text";
  /** Largest offset in CSS px; null when the probe is not in the picture or was not found. */
  err: number | null;
  state: "ok" | "off" | "missing" | "outside";
  detail: string;
}
/** One capture with a forced way of scaling: how far its reference points are off, and for some fixtures the picture. */
export interface ModeResult {
  scaling: string;
  ok: boolean;
  textMax: number | null;
  boxMax: number | null;
  image: string | null;
}
export interface RunResult {
  ms: number;
  ok: boolean;
  refused?: string;
  error?: string;
  bytes?: number;
  timing?: CaptureTiming;
  maxSlice?: number;
}
export interface FixtureResult {
  name: string;
  klass: string;
  expect: "store" | "refuse";
  outcome: "stored" | "refused" | "failed";
  outcomeOk: boolean;
  reason: string | null;
  /** All runs, the first one (right after load) first. */
  runs: RunResult[];
  first: number | null;
  warmP95: number | null;
  bytes: number | null;
  mime: string | null;
  width: number | null;
  height: number | null;
  scale: number | null;
  quality: number | null;
  nonBlank: boolean | null;
  /** The area under the mark shows something (an image that did not make it into the picture leaves it flat). */
  markShows: boolean | null;
  probes: ProbeResult[];
  probeMax: number | null;
  crop: Rect | null;
  mark: Rect | null;
  base: Rect | null;
  report: CaptureReport | null;
  /** The picture (of the forced run when the capture refused). */
  image: string | null;
  forced: boolean;
  /** A screenshot of the same area, when the harness supplied one, and how far the capture is from it. */
  reference: string | null;
  /** How the picture was scaled (see capture.js), and the same capture with the other ways (not counted). */
  scaling: string | null;
  modes: ModeResult[];
  /** Mean absolute difference (0..255) to the reference over the visible part / inside the mark. */
  diff: number | null;
  diffMark: number | null;
  must: string;
  accept: string;
}

export interface RunOptions {
  repeats: number;
  draws: number;
  /** Also capture every stored fixture with the other ways of scaling. */
  modes: boolean;
  /** Supplies a screenshot (PNG data URL) of `clip` (page px), e.g. the Playwright harness. */
  shot?: (info: {
    name: string;
    clip: { x: number; y: number; width: number; height: number };
  }) => Promise<string | null>;
}

function delay(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function pageOf(fixture: Fixture) {
  const hex = newChannelToken();
  const bridgeMarker = `<script id="sd-bridge-${hex}"></script>`;
  const meta = `<meta http-equiv="Content-Security-Policy" content="${DOC_CSP}">`;
  if (fixture.html.split("<head>").length !== 2)
    throw new Error(`fixture ${fixture.name}: one <head> expected`);
  return { html: fixture.html.replace("<head>", `<head>${meta}${bridgeMarker}`), bridgeMarker };
}

async function toCanvas(src: Blob | string): Promise<HTMLCanvasElement> {
  const url = typeof src === "string" ? src : URL.createObjectURL(src);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    canvas.getContext("2d")!.drawImage(img, 0, 0);
    return canvas;
  } finally {
    if (typeof src !== "string") URL.revokeObjectURL(url);
  }
}

function hexRgb(hex: string): [number, number, number] | null {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  return m ? [parseInt(m[1]!, 16), parseInt(m[2]!, 16), parseInt(m[3]!, 16)] : null;
}

/** More than a flat colour: the picture (or `area` of it, in px) shows something. */
function nonBlank(canvas: HTMLCanvasElement, area?: Rect): boolean {
  const x0 = Math.max(0, Math.round(area?.x ?? 0));
  const y0 = Math.max(0, Math.round(area?.y ?? 0));
  const width = Math.min(canvas.width - x0, Math.round(area?.w ?? canvas.width));
  const height = Math.min(canvas.height - y0, Math.round(area?.h ?? canvas.height));
  if (width < 2 || height < 2) return false;
  const data = canvas.getContext("2d")!.getImageData(x0, y0, width, height).data;
  const seen = new Set<number>();
  const step = Math.max(1, Math.floor(Math.min(width, height) / 120));
  for (let y = 0; y < height; y += step)
    for (let x = 0; x < width; x += step) {
      const i = (y * width + x) * 4;
      seen.add(((data[i]! >> 4) << 8) | ((data[i + 1]! >> 4) << 4) | (data[i + 2]! >> 4));
      if (seen.size > 3) return true;
    }
  return false;
}

/**
 * Where a reference point of the fixture landed in the picture: its colour is searched around the
 * place the live page reported. A box is compared by its centre, a line of text by its left and
 * right ink edges (its height depends on the glyphs).
 */
function locate(
  canvas: HTMLCanvasElement,
  probe: Rect & { name: string },
  scale: number,
  isText: boolean,
): ProbeResult {
  const kind = isText ? "text" : "box";
  const rgb = hexRgb(probe.name);
  const ex = {
    l: probe.x * scale,
    t: probe.y * scale,
    r: (probe.x + probe.w) * scale,
    b: (probe.y + probe.h) * scale,
  };
  if (!rgb || ex.l < 0 || ex.t < 0 || ex.r > canvas.width || ex.b > canvas.height)
    return { name: probe.name, kind, err: null, state: "outside", detail: "not in the picture" };
  const pad = Math.round(24 * scale);
  const x0 = Math.max(0, Math.floor(ex.l) - pad);
  const y0 = Math.max(0, Math.floor(ex.t) - pad);
  const x1 = Math.min(canvas.width, Math.ceil(ex.r) + pad);
  const y1 = Math.min(canvas.height, Math.ceil(ex.b) + pad);
  const data = canvas.getContext("2d")!.getImageData(x0, y0, x1 - x0, y1 - y0).data;
  const tol = isText ? 120 : 90;
  let l = Infinity;
  let t = Infinity;
  let r = -Infinity;
  let b = -Infinity;
  let n = 0;
  const w = x1 - x0;
  for (let y = 0; y < y1 - y0; y++)
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      if (
        Math.abs(data[i]! - rgb[0]) + Math.abs(data[i + 1]! - rgb[1]) + Math.abs(data[i + 2]! - rgb[2]) >
        tol
      )
        continue;
      n++;
      if (x < l) l = x;
      if (x > r) r = x;
      if (y < t) t = y;
      if (y > b) b = y;
    }
  if (n < 4) return { name: probe.name, kind, err: null, state: "missing", detail: "colour not found" };
  const found = { l: x0 + l, t: y0 + t, r: x0 + r + 1, b: y0 + b + 1 };
  let err: number;
  let detail: string;
  if (isText) {
    const dl = (found.l - ex.l) / scale;
    const dr = (found.r - ex.r) / scale;
    err = Math.max(Math.abs(dl), Math.abs(dr));
    detail = `left ${dl.toFixed(1)}, right ${dr.toFixed(1)}`;
  } else {
    const dx = ((found.l + found.r) / 2 - (ex.l + ex.r) / 2) / scale;
    const dy = ((found.t + found.b) / 2 - (ex.t + ex.b) / 2) / scale;
    err = Math.max(Math.abs(dx), Math.abs(dy));
    detail = `dx ${dx.toFixed(1)}, dy ${dy.toFixed(1)}`;
  }
  return { name: probe.name, kind, err: Math.round(err * 10) / 10, state: err <= 3 ? "ok" : "off", detail };
}

/** Mean absolute difference of two canvases inside `area` (px of the capture), compared at a quarter size. */
function difference(a: HTMLCanvasElement, b: HTMLCanvasElement, area: Rect): number | null {
  const w = Math.max(1, Math.round(area.w / 4));
  const h = Math.max(1, Math.round(area.h / 4));
  if (area.w < 4 || area.h < 4) return null;
  const small = (src: HTMLCanvasElement) => {
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const g = c.getContext("2d")!;
    g.imageSmoothingQuality = "high";
    g.drawImage(src, area.x, area.y, area.w, area.h, 0, 0, w, h);
    return g.getImageData(0, 0, w, h).data;
  };
  const da = small(a);
  const db = small(b);
  let sum = 0;
  for (let i = 0; i < da.length; i += 4)
    sum +=
      (Math.abs(da[i]! - db[i]!) + Math.abs(da[i + 1]! - db[i + 1]!) + Math.abs(da[i + 2]! - db[i + 2]!)) / 3;
  return Math.round((sum / (da.length / 4)) * 10) / 10;
}

function intersect(a: Rect, b: Rect): Rect | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const r = Math.min(a.x + a.w, b.x + b.w);
  const bt = Math.min(a.y + a.h, b.y + b.h);
  return r - x > 1 && bt - y > 1 ? { x, y, w: r - x, h: bt - y } : null;
}

function p95(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!;
}

export async function runFixture(
  fixture: Fixture,
  stage: HTMLElement,
  opts: RunOptions,
): Promise<FixtureResult> {
  const token = newChannelToken();
  const html = buildFrameHtml(pageOf(fixture), {
    token,
    page: "index.html",
    canPick: false,
    historical: false,
    capture: true,
  });
  const url = frameUrl(html);
  const iframe = document.createElement("iframe");
  iframe.setAttribute("sandbox", "allow-scripts");
  iframe.referrerPolicy = "no-referrer";
  iframe.style.cssText = `display:block;border:0;width:${FRAME_W}px;height:${FRAME_H}px;background:#fff`;
  const waiters = new Map<string, (data: Captured) => void>();
  let ready: (() => void) | null = null;
  const isReady = new Promise<void>((resolve) => (ready = resolve));
  const listener = (e: MessageEvent) => {
    if (e.source !== iframe.contentWindow) return;
    const raw = e.data as { __sd?: unknown; type?: unknown; data?: unknown } | null;
    if (!raw || typeof raw !== "object" || raw.__sd !== token) return;
    if (raw.type === "ready") ready?.();
    if (raw.type === "captured" && raw.data && typeof raw.data === "object") {
      const data = raw.data as Captured;
      waiters.get(data.id)?.(data);
      waiters.delete(data.id);
    }
  };
  window.addEventListener("message", listener);
  const loaded = new Promise<void>((resolve) =>
    iframe.addEventListener("load", () => resolve(), { once: true }),
  );
  stage.replaceChildren(iframe);
  iframe.src = url.url;

  const result: FixtureResult = {
    name: fixture.name,
    klass: fixture.klass,
    expect: fixture.expect,
    outcome: "failed",
    outcomeOk: false,
    reason: null,
    runs: [],
    first: null,
    warmP95: null,
    bytes: null,
    mime: null,
    width: null,
    height: null,
    scale: null,
    quality: null,
    nonBlank: null,
    markShows: null,
    probes: [],
    probeMax: null,
    crop: null,
    mark: null,
    base: null,
    report: null,
    image: null,
    forced: false,
    reference: null,
    scaling: null,
    modes: [],
    diff: null,
    diffMark: null,
    must: fixture.must,
    accept: fixture.accept,
  };

  const request = (force: boolean, scaling?: string) =>
    new Promise<{ data: Captured | null; ms: number }>((resolve) => {
      const id = newChannelToken();
      const t0 = performance.now();
      const timer = setTimeout(() => {
        waiters.delete(id);
        resolve({ data: null, ms: performance.now() - t0 });
      }, 15_000);
      waiters.set(id, (data) => {
        clearTimeout(timer);
        resolve({ data, ms: performance.now() - t0 });
      });
      iframe.contentWindow?.postMessage(
        {
          __sd: token,
          type: "capture",
          data: {
            id,
            anchor: {
              type: "region",
              page: "index.html",
              selector: "#mark",
              rect: { x: 0, y: 0, w: 10_000, h: 10_000 },
            },
            probes: true,
            force,
            draws: opts.draws,
            scaling,
          },
        },
        "*",
      );
    });

  try {
    await Promise.race([isReady, delay(10_000)]);
    // subresources (remote images, fonts) and the fixture's own scripts have settled
    await Promise.race([loaded, delay(6_000)]);
    await delay(500);

    let shown: Captured | null = null;
    for (let i = 0; i < Math.max(1, opts.repeats); i++) {
      const { data, ms } = await request(false);
      result.runs.push({
        ms: Math.round(ms),
        ok: !!data?.ok,
        refused: data?.refused,
        error: data ? data.error : "no answer",
        bytes: data?.bytes?.byteLength,
        timing: data?.timing,
        maxSlice: data?.report?.maxSlice,
      });
      if (i === 0) {
        shown = data;
        result.report = data?.report ?? null;
        result.reason = data?.refused ?? data?.error ?? (data ? null : "no answer");
        result.outcome = data?.ok && data.bytes ? "stored" : data?.refused ? "refused" : "failed";
      }
      await delay(60);
    }
    result.outcomeOk =
      (fixture.expect === "store" && result.outcome === "stored") ||
      (fixture.expect === "refuse" && result.outcome === "refused");
    result.first = result.runs[0]?.ms ?? null;
    result.warmP95 = p95(
      result.runs
        .slice(1)
        .filter((r) => r.ok)
        .map((r) => r.ms),
    );

    if (result.outcome === "refused") {
      // what would have been stored: shown for the record, never counted as stored
      shown = (await request(true)).data;
      result.forced = true;
    }
    if (
      shown?.ok &&
      shown.bytes &&
      shown.bytes.byteLength <= MAX_BYTES &&
      /^image\//.test(shown.mime ?? "")
    ) {
      const blob = new Blob([shown.bytes], { type: shown.mime });
      const canvas = await toCanvas(blob);
      const scale = shown.scale ?? 1;
      result.bytes = shown.bytes.byteLength;
      result.mime = shown.mime ?? null;
      result.width = canvas.width;
      result.height = canvas.height;
      result.scale = scale;
      result.quality = shown.quality ?? null;
      result.crop = shown.crop ?? null;
      result.mark = shown.mark ?? null;
      result.base = shown.base ?? null;
      result.nonBlank = nonBlank(canvas);
      result.markShows = shown.mark
        ? nonBlank(canvas, {
            x: (shown.mark.x + 3) * scale,
            y: (shown.mark.y + 3) * scale,
            w: (shown.mark.w - 6) * scale,
            h: (shown.mark.h - 6) * scale,
          })
        : null;
      result.image = await new Promise<string>((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.readAsDataURL(blob);
      });
      if (!result.forced) {
        for (const probe of shown.probes ?? [])
          result.probes.push(locate(canvas, probe, scale, probe.kind === "text"));
        const errs = result.probes.map((p) => p.err).filter((e): e is number => e !== null);
        result.probeMax = errs.length ? Math.max(...errs) : null;
        if (result.probes.some((p) => p.state === "missing")) result.probeMax = Infinity;
      }
      result.scaling = shown.timing?.scaling ?? null;
      if (!result.forced && opts.modes) {
        for (const scaling of ["zoom", "zoom-fit", "transform"]) {
          if (scaling === result.scaling) continue;
          const alt = (await request(false, scaling)).data;
          const mode: ModeResult = { scaling, ok: false, textMax: null, boxMax: null, image: null };
          result.modes.push(mode);
          if (!alt?.ok || !alt.bytes || alt.bytes.byteLength > MAX_BYTES || alt.timing?.scaling !== scaling)
            continue;
          const blobAlt = new Blob([alt.bytes], { type: alt.mime });
          const canvasAlt = await toCanvas(blobAlt);
          const located = (alt.probes ?? []).map((p) =>
            locate(canvasAlt, p, alt.scale ?? 1, p.kind === "text"),
          );
          const worst = (kind: string) => {
            const of = located.filter((p) => p.kind === kind && p.state !== "outside");
            if (!of.length) return null;
            return of.some((p) => p.err === null) ? Infinity : Math.max(...of.map((p) => p.err ?? 0));
          };
          mode.ok = true;
          mode.textMax = worst("text");
          mode.boxMax = worst("box");
          if (VARIANTS.has(fixture.name))
            mode.image = await new Promise<string>((resolve) => {
              const reader = new FileReader();
              reader.onload = () => resolve(String(reader.result));
              reader.readAsDataURL(blobAlt);
            });
        }
      }
      const crop = shown.crop;
      if (opts.shot && crop) {
        const visible = intersect(crop, { x: 0, y: 0, w: FRAME_W, h: FRAME_H });
        const box = iframe.getBoundingClientRect();
        if (visible) {
          const png = await opts.shot({
            name: fixture.name,
            clip: { x: box.left + visible.x, y: box.top + visible.y, width: visible.w, height: visible.h },
          });
          if (png) {
            const ref = await toCanvas(png);
            // the reference covers only what the frame shows of the crop: bring it to the capture's size
            const full = document.createElement("canvas");
            full.width = canvas.width;
            full.height = canvas.height;
            const area = {
              x: (visible.x - crop.x) * scale,
              y: (visible.y - crop.y) * scale,
              w: visible.w * scale,
              h: visible.h * scale,
            };
            const g = full.getContext("2d")!;
            // grey: the part of the crop the frame does not show (no screenshot of it exists)
            g.fillStyle = "#e2e8f0";
            g.fillRect(0, 0, full.width, full.height);
            g.drawImage(ref, area.x, area.y, area.w, area.h);
            result.reference = full.toDataURL("image/jpeg", 0.9);
            result.diff = difference(canvas, full, area);
            const mark = shown.mark
              ? intersect(area, {
                  x: shown.mark.x * scale,
                  y: shown.mark.y * scale,
                  w: shown.mark.w * scale,
                  h: shown.mark.h * scale,
                })
              : null;
            result.diffMark = mark ? difference(canvas, full, mark) : null;
          }
        }
      }
    }
  } catch (err) {
    result.reason = `runner: ${String(err)}`;
  } finally {
    window.removeEventListener("message", listener);
    url.release();
  }
  return result;
}
