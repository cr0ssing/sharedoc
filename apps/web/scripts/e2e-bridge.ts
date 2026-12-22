/**
 * Browser check of the document bridge's annotate tools (region, draw, erase, select), its mouse /
 * touch / stylus input, the unsent sketch and the hit-testing of all four anchor kinds.
 *
 *   pnpm --filter @sharedoc/web e2e:bridge
 *       → starts the mock API (port 4858) and Vite (port 5209), runs, stops them.
 *
 * The app is real, but the steps talk to the bridge directly: they read the channel token inside
 * the frame, post `ParentMessage`s to it and record its replies. JSON messages go through the app’s
 * `parseBridgeMessage`, binary captures are checked in the browser. Input is real: the mouse, touches through CDP
 * `Input.dispatchTouchEvent` and a stylus through CDP `Input.dispatchMouseEvent` with
 * `pointerType: "pen"`.
 *
 * Env: CHROMIUM_PATH (optional browser binary), HEADFUL=1, E2E_ONLY (regex of step names).
 * Screenshots: apps/web/screenshots/annotate-bridge-*.png.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { drawingAnchorSchema, regionAnchorSchema, type Anchor, type DrawingAnchor } from "@sharedoc/shared";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Frame,
  type Page,
} from "playwright-core";

/** Types and the app's message parser (src/ is not part of the scripts' TS project, so loaded at runtime). */
interface ToolState {
  tool: "pointer" | "select" | "region" | "draw" | "erase";
  shape: "path" | "line" | "arrow" | "rect" | "ellipse" | "text";
  color: string;
  size: 1 | 2 | 3;
  penDraws: boolean;
  penSeen?: boolean;
}
interface BridgeAnchor {
  id: string;
  anchor: Anchor;
  resolved: boolean;
}
interface Hover {
  id: string | null;
  ids: string[];
  rect: { x: number; y: number; w: number; h: number } | null;
}
const PROTOCOL = "../src/bridge/protocol.ts";
const { parseBridgeMessage } = (await import(PROTOCOL)) as {
  parseBridgeMessage: (raw: unknown, token: string) => { type: string } | null;
};

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, "..");
const shots = path.join(webRoot, "screenshots");
mkdirSync(shots, { recursive: true });

const MOCK_PORT = 4858;
const WEB_PORT = 5209;
const BASE_URL = `http://localhost:${WEB_PORT}`;
const API_URL = `http://localhost:${MOCK_PORT}`;
const children: ChildProcess[] = [];

// ───────────────────────────── harness ─────────────────────────────

let passed = 0;
const failures: string[] = [];
const onlyRe = process.env.E2E_ONLY ? new RegExp(process.env.E2E_ONLY) : null;

async function step(name: string, fn: () => Promise<void>) {
  if (onlyRe && !onlyRe.test(name)) return;
  const t0 = Date.now();
  try {
    await fn();
    passed++;
    console.log(`  \x1b[32m✓\x1b[0m ${name} \x1b[2m(${Date.now() - t0} ms)\x1b[0m`);
  } catch (err) {
    failures.push(name);
    console.log(
      `  \x1b[31m✗ ${name}\x1b[0m\n    ${(err as Error).message.split("\n").slice(0, 8).join("\n    ")}`,
    );
  }
}
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
function near(a: number, b: number, tol: number, what: string) {
  assert(Math.abs(a - b) <= tol, `${what}: ${a.toFixed(2)} vs ${b.toFixed(2)} (tolerance ${tol})`);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => Promise<T> | T, msg: string, timeout = 5000): Promise<NonNullable<T>> {
  const t0 = Date.now();
  let last: unknown;
  while (Date.now() - t0 < timeout) {
    try {
      const v = await fn();
      if (v) return v as NonNullable<T>;
    } catch (e) {
      last = e;
    }
    await sleep(50);
  }
  throw new Error(`timeout: ${msg}${last ? ` (${(last as Error).message})` : ""}`);
}

async function waitHttp(url: string, timeout = 30_000) {
  await until(async () => (await fetch(url).catch(() => null))?.ok, `waiting for ${url}`, timeout);
}

async function startLocalStack() {
  const env = {
    ...process.env,
    MOCK_PORT: String(MOCK_PORT),
    PUBLIC_PORT: String(WEB_PORT),
    SHAREDOC_API_URL: API_URL,
    ALLOWED_ORIGINS: BASE_URL,
  };
  const tsx = path.join(webRoot, "node_modules/.bin/tsx");
  const vite = path.join(webRoot, "node_modules/.bin/vite");
  children.push(spawn(tsx, ["scripts/mock-server.ts"], { cwd: webRoot, env, stdio: "ignore" }));
  children.push(
    spawn(vite, ["--port", String(WEB_PORT), "--strictPort"], { cwd: webRoot, env, stdio: "ignore" }),
  );
  await waitHttp(`${API_URL}/api/health`);
  await waitHttp(`${BASE_URL}/`);
}

// ───────────────────────────── the test document ─────────────────────────────

const DOC_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Bridge harness</title>
<style>
  body{font:17px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif;max-width:46rem;margin:2rem auto;padding:0 1rem;color:#1f2328;background:#fff}
  .card{border:1px solid #d0d7de;border-radius:12px;padding:1rem 1.25rem;margin:1.25rem 0;background:#f6f8fa}
  #chart{height:240px;display:flex;align-items:flex-end;gap:14px;padding:1.5rem 2rem}
  #chart div{flex:1;background:#8fb8e8;border-radius:6px 6px 0 0}
  h1{font-size:2rem;margin:.2rem 0 1rem}
  .spacer{height:1500px}
  #pane{height:120px;overflow:auto}
  .pany{touch-action:pan-y!important}
  @media (prefers-color-scheme: dark){
    body{background:#0d1117;color:#e6edf3}
    .card{background:#161b22;border-color:#30363d}
    #chart div{background:#2f6fb3}
  }
</style></head>
<body>
<h1 id="title">Quarterly roadmap</h1>
<p id="intro">This plan describes what we ship next quarter, in which order, and who signs off on each step.</p>
<section id="plan" class="card"><h2 style="margin-top:0">Milestones</h2>
<ol><li>Design review on <b>March 3</b> with the whole team</li><li>Public beta in April</li><li>General availability in June</li></ol>
</section>
<div id="chart" class="card"><div style="height:40%"></div><div style="height:65%"></div><div style="height:55%"></div><div style="height:90%"></div><div style="height:75%"></div></div>
<p id="para2">Pricing will change with the beta; see the <a id="link" href="https://example.org/pricing">pricing page</a> for the details.</p>
<p><button id="btn" type="button">Clicked 0</button> <input id="field" placeholder="type here"></p>
<div id="pane" class="card"><div style="height:420px"><p id="deep" class="pany">Deep inside a scrolling pane, styled pan-y !important.</p><p id="inline" style="touch-action: pan-x !important; color: #1f2328">Inline touch-action pan-x !important.</p></div></div>
<div class="spacer"></div>
<p id="end">The end.</p>
<script>
  window.__doc = { click: 0, pointerdown: 0, mousedown: 0, touchstart: 0, keydown: 0 };
  ["click", "pointerdown", "mousedown", "keydown"].forEach(function (t) {
    document.addEventListener(t, function () { window.__doc[t]++; });
  });
  document.addEventListener("touchstart", function () { window.__doc.touchstart++; }, { passive: true });
  var n = 0;
  document.getElementById("btn").addEventListener("click", function () { n++; this.textContent = "Clicked " + n; });
</script>
</body></html>`;

async function createDoc() {
  const res = await fetch(`${API_URL}/api/docs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "Bridge harness", files: [{ path: "index.html", content: DOC_HTML }] }),
  });
  if (!res.ok) throw new Error(`create status ${res.status}: ${await res.text()}`);
  return ((await res.json()) as { id: string }).id;
}

// ───────────────────────────── talking to the bridge ─────────────────────────────

interface Msg {
  type: string;
  data: unknown;
  raw: unknown;
  validCapture?: boolean;
  t: number;
}

/** A loaded document page: the frame, the channel token, input helpers and the message log. */
class Doc {
  page: Page;
  frame!: Frame;
  token = "";
  cdp!: CDPSession;
  off = { x: 0, y: 0 };
  invalid: string[] = [];

  constructor(page: Page) {
    this.page = page;
  }

  async open(docId: string) {
    await this.page.goto(`${BASE_URL}/d/${docId}`);
    this.frame = await until(
      async () => {
        const h = await this.page.$('[data-testid="doc-frame"]');
        const f = await h?.contentFrame();
        if (!f) return null;
        const ok = await f
          .evaluate(() => !!document.querySelector("style[data-sharedoc]"))
          .catch(() => false);
        return ok ? f : null;
      },
      "document frame with bridge",
      30_000,
    );
    this.token = await this.frame.evaluate(
      () => /"token":"([0-9a-f]+)"/.exec(document.querySelector("script[data-sharedoc]")!.textContent!)![1]!,
    );
    await this.page.evaluate(() => {
      const w = window as unknown as { __sdlog: unknown[] };
      w.__sdlog = [];
      window.addEventListener("message", (e) => {
        const d = e.data as { __sd?: string; type?: string; data?: unknown } | null;
        if (!d || typeof d !== "object" || !d.__sd) return;
        // DocFrame routes binary captures outside the JSON inbox. Check the buffer before
        // Playwright serializes the log and loses its ArrayBuffer type.
        const entry = { type: d.type, data: d.data, raw: d, t: Date.now() };
        if (d.type === "captured") {
          const pic = d.data as Record<string, unknown> | null;
          const validCapture =
            typeof pic?.id === "string" &&
            (pic.ok === false
              ? typeof pic.error === "string"
              : pic.ok === true &&
                pic.bytes instanceof ArrayBuffer &&
                pic.bytes.byteLength > 0 &&
                (pic.mime === "image/jpeg" || pic.mime === "image/png"));
          w.__sdlog.push({ ...entry, validCapture });
        } else w.__sdlog.push(entry);
      });
    });
    this.cdp = await this.page.context().newCDPSession(this.page);
    await this.measure();
    // the app sends its own state once ready; let it settle before steps take over
    await sleep(300);
    return this;
  }

  async measure() {
    const box = await (await this.page.$('[data-testid="doc-frame"]'))!.boundingBox();
    this.off = { x: box!.x, y: box!.y };
  }

  async send(type: string, data: unknown) {
    await this.page.evaluate(
      ({ token, type, data }) => {
        const f = document.querySelector<HTMLIFrameElement>('[data-testid="doc-frame"]')!;
        f.contentWindow!.postMessage({ __sd: token, type, data }, "*");
      },
      { token: this.token, type, data },
    );
    await sleep(60);
  }

  async setTool(t: Partial<ToolState>) {
    await this.send("setTool", {
      tool: "pointer",
      shape: "path",
      color: "red",
      size: 2,
      penDraws: true,
      ...t,
    });
  }

  async setAnchors(anchors: BridgeAnchor[], show: "open" | "resolved" | "all" = "all") {
    await this.send("setAnchors", { anchors, show });
    await sleep(120);
  }

  /** Every validated message the bridge posted since the last `clear`. */
  async log(type?: string): Promise<Msg[]> {
    // this document's channel only (thread-card miniatures in the app have channels of their own)
    const all = (
      (await this.page.evaluate(() => (window as unknown as { __sdlog: Msg[] }).__sdlog)) as Msg[]
    ).filter((m) => (m.raw as { __sd?: string }).__sd === this.token);
    for (const m of all) {
      if (m.type === "captured" ? !m.validCapture : !parseBridgeMessage(m.raw, this.token))
        this.invalid.push(`${m.type}: ${JSON.stringify(m.data).slice(0, 300)}`);
    }
    return type ? all.filter((m) => m.type === type) : all;
  }
  async last<T = unknown>(type: string): Promise<T | undefined> {
    const l = await this.log(type);
    return l.length ? (l[l.length - 1]!.data as T) : undefined;
  }
  /** The last `draft` message, kept across `clear`. */
  lastDraft: unknown = undefined;
  async clear() {
    const d = await this.last("draft");
    if (d !== undefined) this.lastDraft = d;
    await this.page.evaluate(() => {
      (window as unknown as { __sdlog: unknown[] }).__sdlog.length = 0;
    });
  }
  async waitFor<T = unknown>(type: string, pred: (d: T) => boolean = () => true, msg = type): Promise<T> {
    const found = await until(async () => (await this.log(type)).find((m) => pred(m.data as T)), msg);
    return found.data as T;
  }

  async counters() {
    return this.frame.evaluate(() => ({ ...(window as unknown as { __doc: Record<string, number> }).__doc }));
  }

  /** Viewport rect (frame coordinates) of a document element. */
  async rect(sel: string) {
    return this.frame.evaluate((s) => {
      const r = document.querySelector(s)!.getBoundingClientRect();
      return { x: r.left, y: r.top, w: r.width, h: r.height };
    }, sel);
  }

  /** Bounding box (frame coordinates) of something in the bridge's overlay (opened by the init script). */
  async overlayRect(sel: string) {
    return this.frame.evaluate((s) => {
      const el = document.querySelector("sharedoc-layer")?.shadowRoot?.querySelector(s);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left, y: r.top, w: r.width, h: r.height };
    }, sel);
  }
  async overlayCount(sel: string) {
    return this.frame.evaluate(
      (s) => document.querySelector("sharedoc-layer")?.shadowRoot?.querySelectorAll(s).length ?? -1,
      sel,
    );
  }

  async scrollY() {
    return this.frame.evaluate(() => window.scrollY);
  }
  async scrollTo(y: number) {
    await this.frame.evaluate((v) => window.scrollTo(0, v), y);
    await sleep(150);
  }

  /** Frame → page coordinates. */
  p(x: number, y: number) {
    return { x: this.off.x + x, y: this.off.y + y };
  }

  // ── input ──

  async mouseDrag(pts: [number, number][], opts: { shift?: boolean; steps?: number } = {}) {
    const m = this.page.mouse;
    const first = this.p(...pts[0]!);
    await m.move(first.x, first.y);
    if (opts.shift) await this.page.keyboard.down("Shift");
    await m.down();
    for (let i = 1; i < pts.length; i++) {
      const q = this.p(...pts[i]!);
      await m.move(q.x, q.y, { steps: opts.steps ?? 4 });
    }
    await m.up();
    if (opts.shift) await this.page.keyboard.up("Shift");
    await sleep(80);
  }

  async click(x: number, y: number) {
    const q = this.p(x, y);
    await this.page.mouse.click(q.x, q.y);
    await sleep(80);
  }

  async hover(x: number, y: number) {
    const q = this.p(x, y);
    await this.page.mouse.move(q.x, q.y, { steps: 2 });
    await sleep(140);
  }

  private async touchEvent(type: string, points: { x: number; y: number; id: number }[]) {
    await this.cdp.send("Input.dispatchTouchEvent", {
      type: type as "touchStart",
      touchPoints: points.map((p) => {
        const q = this.p(p.x, p.y);
        return { x: q.x, y: q.y, id: p.id, radiusX: 6, radiusY: 6, force: 1 };
      }),
    });
  }

  /** One finger along `pts`. */
  async fingerDrag(pts: [number, number][], steps = 6) {
    await this.touchEvent("touchStart", [{ x: pts[0]![0], y: pts[0]![1], id: 1 }]);
    let [px, py] = pts[0]!;
    for (let i = 1; i < pts.length; i++) {
      const [x, y] = pts[i]!;
      for (let s = 1; s <= steps; s++) {
        await this.touchEvent("touchMove", [
          { x: px + ((x - px) * s) / steps, y: py + ((y - py) * s) / steps, id: 1 },
        ]);
        await sleep(8);
      }
      px = x;
      py = y;
    }
    await this.touchEvent("touchEnd", []);
    await sleep(150);
  }

  async tap(x: number, y: number) {
    await this.touchEvent("touchStart", [{ x, y, id: 1 }]);
    await sleep(40);
    await this.touchEvent("touchEnd", []);
    await sleep(200);
  }

  /** Two fingers moving together by (dx, dy). */
  async twoFingerDrag(x: number, y: number, dx: number, dy: number, steps = 10) {
    await this.touchEvent("touchStart", [{ x, y, id: 1 }]);
    await sleep(16);
    await this.touchEvent("touchStart", [
      { x, y, id: 1 },
      { x: x + 60, y, id: 2 },
    ]);
    for (let s = 1; s <= steps; s++) {
      const ox = (dx * s) / steps;
      const oy = (dy * s) / steps;
      await this.touchEvent("touchMove", [
        { x: x + ox, y: y + oy, id: 1 },
        { x: x + 60 + ox, y: y + oy, id: 2 },
      ]);
      await sleep(16);
    }
    await this.touchEvent("touchEnd", []);
    await sleep(300);
  }

  private async penEvent(type: string, x: number, y: number, buttons: number, force: number) {
    const q = this.p(x, y);
    await this.cdp.send("Input.dispatchMouseEvent", {
      type: type as "mouseMoved",
      x: q.x,
      y: q.y,
      button: type === "mouseMoved" && !buttons ? "none" : "left",
      buttons,
      clickCount: type === "mouseMoved" ? 0 : 1,
      pointerType: "pen",
      force,
    });
  }

  /** A stylus along `pts`, pressure from `force(i, n)` (0..1). */
  async penDrag(pts: [number, number][], force: (i: number, n: number) => number = () => 0.5, steps = 5) {
    const all: [number, number][] = [pts[0]!];
    for (let i = 1; i < pts.length; i++) {
      const [ax, ay] = pts[i - 1]!;
      const [bx, by] = pts[i]!;
      for (let s = 1; s <= steps; s++) all.push([ax + ((bx - ax) * s) / steps, ay + ((by - ay) * s) / steps]);
    }
    const n = all.length;
    await this.penEvent("mousePressed", all[0]![0], all[0]![1], 1, force(0, n));
    for (let i = 1; i < n; i++) await this.penEvent("mouseMoved", all[i]![0], all[i]![1], 1, force(i, n));
    await this.penEvent("mouseReleased", all[n - 1]![0], all[n - 1]![1], 0, 0);
    await sleep(120);
  }

  /** Hover (frame coordinates) and return the hover report once the pointer rests. */
  async hoverAt(x: number, y: number): Promise<Hover | undefined> {
    await this.clear();
    await this.hover(x, y);
    await sleep(120);
    return this.last<Hover>("hoverThread");
  }

  async penHover(x: number, y: number) {
    await this.penEvent("mouseMoved", x, y, 0, 0);
    await sleep(140);
  }

  async draft() {
    const d = await this.last("draft");
    if (d !== undefined) this.lastDraft = d;
    return this.lastDraft as
      | {
          anchor: DrawingAnchor | null;
          region: unknown;
          rect: { x: number; y: number; w: number; h: number } | null;
          canUndo: boolean;
          canRedo: boolean;
          pen: boolean;
        }
      | undefined;
  }

  async shot(name: string) {
    await sleep(200);
    await this.page.screenshot({ path: path.join(shots, `annotate-bridge-${name}.png`) });
  }
}

/** Points of a little wave from (x, y), `w` wide. */
function wave(x: number, y: number, w: number, amp = 14, n = 24): [number, number][] {
  const pts: [number, number][] = [];
  for (let i = 0; i <= n; i++) pts.push([x + (w * i) / n, y + amp * Math.sin((i / n) * Math.PI * 2)]);
  return pts;
}

/** The letters "Hi" as pen strokes, handwriting-ish, at (x, y) with height h. */
function handwriting(x: number, y: number, h: number): [number, number][][] {
  return [
    [
      [x, y],
      [x + 1, y + h * 0.5],
      [x, y + h],
    ],
    [
      [x, y + h * 0.5],
      [x + h * 0.25, y + h * 0.45],
      [x + h * 0.5, y + h * 0.5],
    ],
    [
      [x + h * 0.5, y],
      [x + h * 0.52, y + h * 0.5],
      [x + h * 0.5, y + h],
    ],
    [
      [x + h * 0.8, y + h * 0.4],
      [x + h * 0.82, y + h * 0.7],
      [x + h * 0.8, y + h],
    ],
    [
      [x + h * 0.8, y + h * 0.15],
      [x + h * 0.81, y + h * 0.17],
    ],
  ];
}

// ───────────────────────────── the run ─────────────────────────────

async function main() {
  console.log("Starting mock API + Vite …");
  await startLocalStack();
  console.log(`BASE_URL=${BASE_URL} API_URL=${API_URL}`);
  const docId = await createDoc();

  const browser: Browser = await chromium.launch({
    headless: !process.env.HEADFUL,
    executablePath: process.env.CHROMIUM_PATH || undefined,
  });
  const pageErrors: string[] = [];
  const newContext = async (opts: Parameters<Browser["newContext"]>[0] = {}) => {
    const ctx = await browser.newContext({
      viewport: { width: 1360, height: 860 },
      colorScheme: "light",
      ...opts,
    });
    // Test-only: make the bridge's closed shadow root inspectable (runs in every frame, before page scripts).
    await ctx.addInitScript(() => {
      const attach = Element.prototype.attachShadow;
      Element.prototype.attachShadow = function (init: ShadowRootInit) {
        return attach.call(this, { ...init, mode: "open" });
      };
    });
    ctx.on("page", (p) => p.on("pageerror", (e) => pageErrors.push(`${e.message}\n${e.stack ?? ""}`)));
    return ctx;
  };
  const contexts: BrowserContext[] = [];
  const docs: Doc[] = [];
  const openDoc = async (opts: Parameters<Browser["newContext"]>[0] = {}) => {
    const ctx = await newContext(opts);
    contexts.push(ctx);
    const d = await new Doc(await ctx.newPage()).open(docId);
    docs.push(d);
    return d;
  };

  try {
    const D = await openDoc();

    await step("select: a mouse click picks the element, the document sees nothing", async () => {
      await D.setTool({ tool: "select" });
      await D.clear();
      const before = await D.counters();
      const r = await D.rect("#intro");
      await D.click(r.x + 40, r.y + 10);
      const pick = await D.waitFor<{ anchor: Anchor }>("pick");
      assert(
        pick.anchor.type === "element" && pick.anchor.selector === "#intro",
        `picked ${JSON.stringify(pick)}`,
      );
      const after = await D.counters();
      assert(after.click === before.click && after.mousedown === before.mousedown, "document saw the pick");
      await D.setTool({ tool: "pointer" });
    });

    await step("region: a mouse drag posts a region anchor; tiny drags and Escape do not", async () => {
      await D.setTool({ tool: "region" });
      await D.clear();
      const before = await D.counters();
      const c = await D.rect("#chart");
      await D.mouseDrag([
        [c.x + 30, c.y + 30],
        [c.x + 230, c.y + 150],
      ]);
      const reg = await D.waitFor<{ anchor: Anchor; rect: { x: number; y: number; w: number; h: number } }>(
        "region",
      );
      assert(regionAnchorSchema.safeParse(reg.anchor).success, "invalid region anchor");
      assert(
        reg.anchor.type === "region" && reg.anchor.selector === "#chart",
        `base ${JSON.stringify(reg.anchor)}`,
      );
      near(reg.rect.x, c.x + 30, 1, "region x");
      near(reg.rect.w, 200, 1, "region w");
      near(reg.anchor.rect.x, (30 / c.w) * 10_000, 2, "region units x");
      const after = await D.counters();
      assert(
        after.click === before.click &&
          after.pointerdown === before.pointerdown &&
          after.mousedown === before.mousedown,
        `document handlers fired: ${JSON.stringify([before, after])}`,
      );
      await D.clear();
      await D.mouseDrag([
        [c.x + 30, c.y + 30],
        [c.x + 34, c.y + 35],
      ]);
      // Escape during a drag
      const m = D.page.mouse;
      const a = D.p(c.x + 30, c.y + 30);
      await m.move(a.x, a.y);
      await m.down();
      await m.move(a.x + 120, a.y + 90, { steps: 4 });
      assert((await D.overlayCount(".band")) === 1, "no rubber band");
      await D.page.keyboard.press("Escape");
      await m.move(a.x + 140, a.y + 100, { steps: 2 });
      await m.up();
      await sleep(150);
      assert((await D.log("region")).length === 0, "a tiny or cancelled drag posted a region");
      assert((await D.log("escape")).length === 0, "Escape during a drag reached the app");
    });

    await step("draw: freehand with the mouse becomes a smoothed, valid drawing anchor", async () => {
      await D.send("drawCommand", { cmd: "clear" });
      await D.setTool({ tool: "draw", shape: "path", color: "blue", size: 2 });
      await D.clear();
      const before = await D.counters();
      const c = await D.rect("#chart");
      await D.mouseDrag(wave(c.x + 40, c.y + 60, 260), { steps: 3 });
      const d = await D.waitFor<{ anchor: DrawingAnchor | null }>("draft", (x) => !!x.anchor);
      const parsed = drawingAnchorSchema.safeParse(d.anchor);
      assert(parsed.success, `invalid drawing anchor: ${JSON.stringify(parsed.error?.issues)}`);
      const a = d.anchor!;
      assert(
        a.selector === "#chart" && a.shapes.length === 1 && a.shapes[0]!.kind === "path",
        JSON.stringify(a),
      );
      const s = a.shapes[0] as { points: number[]; color: string };
      assert(s.color === "blue", "colour");
      assert(
        s.points.length / 2 < 75 && s.points.length / 2 >= 6,
        `points not simplified: ${s.points.length / 2}`,
      );
      const after = await D.counters();
      assert(after.click === before.click && after.mousedown === before.mousedown, "document handlers fired");
      assert((await D.overlayCount(".dw.draft path")) === 1, "draft not drawn");
    });

    await step("draw: shift constrains lines, arrows, rectangles and ellipses", async () => {
      const c = await D.rect("#chart");
      await D.setTool({ tool: "draw", shape: "line", color: "red", size: 2 });
      await D.mouseDrag(
        [
          [c.x + 60, c.y + 200],
          [c.x + 260, c.y + 190],
        ],
        { shift: true },
      );
      await D.setTool({ tool: "draw", shape: "arrow", color: "green", size: 3 });
      await D.mouseDrag(
        [
          [c.x + 400, c.y + 40],
          [c.x + 490, c.y + 140],
        ],
        { shift: true },
      );
      await D.setTool({ tool: "draw", shape: "rect", color: "orange", size: 2 });
      await D.mouseDrag(
        [
          [c.x + 330, c.y + 60],
          [c.x + 390, c.y + 160],
        ],
        { shift: true },
      );
      await D.setTool({ tool: "draw", shape: "ellipse", color: "purple", size: 1 });
      await D.mouseDrag(
        [
          [c.x + 520, c.y + 40],
          [c.x + 600, c.y + 70],
        ],
        { shift: true },
      );
      const d = (await D.draft())!;
      const shapes = d.anchor!.shapes;
      assert(shapes.length === 5, `expected 5 shapes, got ${shapes.length}`);
      const box = d.anchor!.box;
      const px = (u: number, ext: number) => (u / 10_000) * ext;
      const line = shapes[1] as { y1: number; y2: number };
      near(px(line.y1, box.h), px(line.y2, box.h), 0.1, "shift-line horizontal");
      const arrow = shapes[2] as { x1: number; y1: number; x2: number; y2: number; kind: string };
      const ang =
        (Math.atan2(px(arrow.y2 - arrow.y1, box.h), px(arrow.x2 - arrow.x1, box.w)) * 180) / Math.PI;
      near(ang % 15 === 0 ? 0 : Math.min(ang % 15, 15 - (ang % 15)), 0, 0.6, `arrow angle ${ang}`);
      const rect = shapes[3] as { w: number; h: number };
      near(px(rect.w, box.w), px(rect.h, box.h), 0.6, "shift-rect square");
      const ell = shapes[4] as { w: number; h: number };
      near(px(ell.w, box.w), px(ell.h, box.h), 0.6, "shift-ellipse circle");
      assert(drawingAnchorSchema.safeParse(d.anchor).success, "invalid anchor");
    });

    await step(
      "draw: the text tool places a label (Enter commits, Escape cancels, text stays text)",
      async () => {
        const c = await D.rect("#chart");
        await D.setTool({ tool: "draw", shape: "text", color: "black", size: 2 });
        await D.click(c.x + 60, c.y + 30);
        assert((await D.overlayCount("input.txt")) === 1, "no label input");
        await D.page.keyboard.type("<b>Ship it</b>");
        await D.page.keyboard.press("Enter");
        await sleep(120);
        const d = (await D.draft())!;
        const label = d.anchor!.shapes.at(-1) as { kind: string; text: string };
        assert(label.kind === "text" && label.text === "<b>Ship it</b>", `label ${JSON.stringify(label)}`);
        const svgText = await D.frame.evaluate(() => {
          const t = document.querySelector("sharedoc-layer")!.shadowRoot!.querySelector(".dw.draft text");
          return { text: t?.textContent, children: t?.children.length };
        });
        assert(
          svgText.text === "<b>Ship it</b>" && svgText.children === 0,
          `label rendered as ${JSON.stringify(svgText)}`,
        );
        // Escape cancels a label in progress, and is not posted
        await D.clear();
        await D.click(c.x + 300, c.y + 200);
        await D.page.keyboard.type("nope");
        await D.page.keyboard.press("Escape");
        await sleep(100);
        assert((await D.overlayCount("input.txt")) === 0, "label input still open");
        assert((await D.log("escape")).length === 0, "Escape posted while cancelling the label");
        assert((await D.log("draft")).length === 0, "cancelled label changed the sketch");
        // and typing into the label did not trigger shortcuts
        assert((await D.log("shortcut")).length === 0, "typing a label posted shortcuts");
      },
    );

    await step("undo / redo / clear: drawCommand and Ctrl+Z, Shift+Ctrl+Z, Ctrl+Y", async () => {
      const n0 = (await D.draft())?.anchor?.shapes.length ?? 0;
      assert(n0 === 6, `expected 6 shapes before undo, got ${n0}`);
      await D.send("drawCommand", { cmd: "undo" });
      assert((await D.draft())!.anchor!.shapes.length === 5, "undo");
      assert((await D.draft())!.canRedo, "canRedo");
      await D.send("drawCommand", { cmd: "redo" });
      assert((await D.draft())!.anchor!.shapes.length === 6, "redo");
      const c = await D.rect("#chart");
      await D.setTool({ tool: "pointer" });
      await D.click(c.x + 5, c.y + 5); // focus the frame
      await D.page.keyboard.press("Control+z");
      await sleep(80);
      assert((await D.draft())!.anchor!.shapes.length === 5, "Ctrl+Z");
      await D.page.keyboard.press("Control+Shift+Z");
      await sleep(80);
      assert((await D.draft())!.anchor!.shapes.length === 6, "Shift+Ctrl+Z");
      await D.page.keyboard.press("Control+z");
      await D.page.keyboard.press("Control+y");
      await sleep(80);
      assert((await D.draft())!.anchor!.shapes.length === 6, "Ctrl+Y");
      await D.shot("draw-light");
    });

    await step(
      "erase: dragging over sketch shapes removes them (undoable), never posted drawings",
      async () => {
        const d0 = (await D.draft())!;
        const c = await D.rect("#chart");
        // a posted drawing right next to the sketch
        const posted: DrawingAnchor = {
          ...d0.anchor!,
          shapes: [d0.anchor!.shapes[0]!],
        };
        await D.setAnchors([{ id: "posted-1", anchor: posted, resolved: false }]);
        await D.setTool({ tool: "erase" });
        await D.clear();
        // across the shift-line (y ≈ c.y + 200), from left to right
        await D.mouseDrag([
          [c.x + 100, c.y + 185],
          [c.x + 110, c.y + 215],
        ]);
        let d = (await D.draft())!;
        assert(d.anchor!.shapes.length === 5, `erase removed ${6 - d.anchor!.shapes.length} shapes`);
        assert(!d.anchor!.shapes.some((s) => s.kind === "line"), "the line survived");
        // the posted drawing sits where the freehand wave is: erasing there removes only the sketch's wave
        await D.mouseDrag([
          [c.x + 40, c.y + 50],
          [c.x + 300, c.y + 70],
        ]);
        d = (await D.draft())!;
        assert(!d.anchor!.shapes.some((s) => s.kind === "path"), "the wave survived");
        assert(
          (await D.overlayCount(".dw:not(.draft):not(.live) path")) === 1,
          "the posted drawing was touched",
        );
        await D.send("drawCommand", { cmd: "undo" });
        await D.send("drawCommand", { cmd: "undo" });
        d = (await D.draft())!;
        assert((d.anchor!.shapes.length as number) === 6, `undo after erase: ${d.anchor!.shapes.length}`);
        await D.setAnchors([]);
      },
    );

    await step("draft stays on its content when scrolling (and reports where it went)", async () => {
      await D.setTool({ tool: "pointer" });
      const ink0 = (await D.overlayRect(".dw.draft g"))!;
      const base0 = await D.rect("#chart");
      const reported0 = (await D.draft())!;
      await D.clear();
      await D.scrollTo(180);
      const ink1 = (await D.overlayRect(".dw.draft g"))!;
      const base1 = await D.rect("#chart");
      near(base0.y - base1.y, 180, 1, "scrolled");
      near(ink1.y - base1.y, ink0.y - base0.y, 0.5, "ink y relative to its base");
      near(ink1.x - base1.x, ink0.x - base0.x, 0.5, "ink x relative to its base");
      await sleep(150);
      const moved = (await D.draft())!;
      near(reported0.rect!.y - moved.rect!.y, 180, 1, "reported rect follows the scroll");
      await D.scrollTo(0);
    });

    await step("draft stays on its content when the viewport is resized", async () => {
      const base0 = await D.rect("#chart");
      const ink0 = (await D.overlayRect(".dw.draft g"))!;
      const rep0 = (await D.draft())!;
      try {
        await D.page.setViewportSize({ width: 560, height: 860 });
        await sleep(600);
        await D.measure();
        const base1 = await D.rect("#chart");
        assert(Math.abs(base1.w - base0.w) > 20, `the base did not change width (${base0.w} → ${base1.w})`);
        const ink1 = (await D.overlayRect(".dw.draft g"))!;
        // positions follow the base box proportionally
        near((ink1.x - base1.x) / base1.w, (ink0.x - base0.x) / base0.w, 0.01, "relative x");
        near(ink1.y - base1.y, ink0.y - base0.y, 2, "y relative to the base");
        const d = (await D.draft())!;
        near(
          (d.rect!.x - base1.x) / base1.w,
          (rep0.rect!.x - base0.x) / base0.w,
          0.01,
          "reported rect after resize",
        );
        await D.shot("draw-resized");
      } finally {
        await D.page.setViewportSize({ width: 1360, height: 860 });
        await sleep(500);
        await D.measure();
      }
    });

    await step("draft → posted anchor renders in the same place (no jump)", async () => {
      const d = (await D.draft())!;
      const ink = (await D.overlayRect(".dw.draft g"))!;
      await D.setAnchors([{ id: "mine", anchor: d.anchor!, resolved: false }]);
      const posted = (await D.overlayRect(".dw:not(.draft):not(.live) g"))!;
      near(posted.x, ink.x, 1.5, "x");
      near(posted.y, ink.y, 1.5, "y");
      near(posted.w, ink.w, 1.5, "w");
      near(posted.h, ink.h, 1.5, "h");
      await D.send("drawCommand", { cmd: "clear" });
      const after = (await D.overlayRect(".dw:not(.draft):not(.live) g"))!;
      near(after.y, ink.y, 0.5, "posted stays after clear");
      const cleared = (await D.draft())!;
      assert(
        !cleared.anchor && !cleared.canUndo && !cleared.canRedo,
        "clear empties the sketch and its history",
      );
      // and setDraft restores it
      await D.send("setDraft", { anchor: d.anchor });
      const restored = (await D.draft())!;
      assert(restored.anchor?.shapes.length === d.anchor!.shapes.length && !restored.canUndo, "setDraft");
      const again = (await D.overlayRect(".dw.draft g"))!;
      near(again.y, ink.y, 0.5, "restored sketch in place");
      await D.send("drawCommand", { cmd: "clear" });
      await D.setAnchors([]);
    });

    // anchors of all four kinds, with overlaps
    const plan = await D.rect("#plan");
    const chart = await D.rect("#chart");
    const textAnchor: Anchor = {
      type: "text",
      page: "index.html",
      exact: "March 3",
      selector: "#plan > ol:nth-of-type(1) > li:nth-of-type(1) > b:nth-of-type(1)",
    };
    const elementAnchor: Anchor = { type: "element", page: "index.html", selector: "#plan", tag: "section" };
    const regionInPlan: Anchor = {
      type: "region",
      page: "index.html",
      selector: "#plan",
      tag: "section",
      rect: { x: 6500, y: 4000, w: 3300, h: 3000 },
      box: { w: Math.round(plan.w), h: Math.round(plan.h) },
    };
    const regionInChart: Anchor = {
      type: "region",
      page: "index.html",
      selector: "#chart",
      tag: "div",
      rect: { x: 6000, y: 1000, w: 3500, h: 5000 },
      box: { w: Math.round(chart.w), h: Math.round(chart.h) },
    };
    const drawing: DrawingAnchor = {
      type: "drawing",
      page: "index.html",
      selector: "#chart",
      tag: "div",
      box: { w: Math.round(chart.w), h: Math.round(chart.h) },
      shapes: [
        { kind: "ellipse", color: "red", size: 2, x: 500, y: 1500, w: 3000, h: 4000 },
        { kind: "arrow", color: "red", size: 2, x1: 3600, y1: 3500, x2: 6200, y2: 3500 },
      ],
    };
    const all: BridgeAnchor[] = [
      { id: "t-text", anchor: textAnchor, resolved: false },
      { id: "t-element", anchor: elementAnchor, resolved: false },
      { id: "t-region", anchor: regionInPlan, resolved: false },
      { id: "t-region2", anchor: regionInChart, resolved: true },
      { id: "t-drawing", anchor: drawing, resolved: false },
    ];

    await step("anchors: all four kinds resolve, with pins", async () => {
      await D.setTool({ tool: "pointer" });
      await D.clear();
      await D.setAnchors(all);
      const res = await D.waitFor<{ results: { id: string; ok: boolean }[] }>("anchors");
      const bad = res.results.filter((r) => !r.ok).map((r) => r.id);
      assert(!bad.length, `unresolved: ${bad.join(", ")}`);
      assert((await D.overlayCount(".mark.rg:not(.pending)")) === 2, "region marks");
      assert((await D.overlayCount(".dw:not(.draft):not(.live) path")) === 2, "drawing paths");
      assert((await D.overlayCount(".pin")) === 4, `pins: ${await D.overlayCount(".pin")}`);
      await D.shot("anchors-light");
    });

    await step("hover: ids and rect for text, element, region and drawing, best first", async () => {
      const mark = await D.frame.evaluate(() => {
        const b = document.querySelector("#plan b")!.getBoundingClientRect();
        return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
      });
      let h = (await D.hoverAt(mark.x, mark.y))!;
      assert(
        h.id === "t-text" && h.ids.join() === "t-text,t-element",
        `text in element: ${JSON.stringify(h)}`,
      );
      assert(h.rect && h.rect.h < 40, "text hover rect is the line");
      // inside the region that lies in the element: the region (smaller) first
      const ry = plan.y + plan.h * 0.55;
      h = (await D.hoverAt(plan.x + plan.w * 0.8, ry))!;
      assert(h.ids.join() === "t-region,t-element", `region in element: ${JSON.stringify(h.ids)}`);
      near(h.rect!.y, plan.y + plan.h * 0.4, 1, "region hover rect");
      // the active thread first
      await D.send("setActive", { id: "t-element" });
      h = (await D.hoverAt(plan.x + plan.w * 0.8 + 3, ry + 3))!;
      assert(h.ids.join() === "t-element,t-region", `active first: ${JSON.stringify(h.ids)}`);
      await D.send("setActive", { id: null });
      // the drawing: on its ink (the arrow), and not inside the ellipse's empty middle
      h = (await D.hoverAt(chart.x + chart.w * 0.5, chart.y + chart.h * 0.35 + 2))!;
      assert(h.id === "t-drawing" && h.rect, `drawing: ${JSON.stringify(h)}`);
      h = (await D.hoverAt(chart.x + chart.w * 0.2, chart.y + chart.h * 0.35))!;
      assert(h.id === null && h.ids.length === 0, `inside the ellipse but off its ink: ${JSON.stringify(h)}`);
      // resolved region
      h = (await D.hoverAt(chart.x + chart.w * 0.8, chart.y + chart.h * 0.4))!;
      assert(h.id === "t-region2", `resolved region: ${JSON.stringify(h)}`);
      await D.shot("hover-light");
    });

    await step("click: focusThread with the hit rect and the pointer kind", async () => {
      await D.clear();
      await D.click(plan.x + plan.w * 0.8, plan.y + plan.h * 0.55);
      const f = await D.waitFor<{ id: string; rect: { x: number }; pointer: string }>("focusThread");
      assert(f.id === "t-region" && f.pointer === "mouse" && f.rect, JSON.stringify(f));
      // in a tool, a click is the tool's
      await D.setTool({ tool: "region" });
      await D.clear();
      await D.click(plan.x + plan.w * 0.8, plan.y + plan.h * 0.55);
      assert((await D.log("focusThread")).length === 0, "focusThread in the region tool");
      await D.setTool({ tool: "pointer" });
    });

    await step("peers: a peer's region selection is outlined in their colour with their name", async () => {
      await D.send("setPeers", {
        peers: [{ connId: "p1", name: "Robin", color: "#0ea5e9", cursor: null, selection: regionInChart }],
      });
      await sleep(120);
      const outline = await D.frame.evaluate(() => {
        const o = document.querySelector("sharedoc-layer")!.shadowRoot!.querySelector<HTMLElement>(".pel");
        const t = document.querySelector("sharedoc-layer")!.shadowRoot!.querySelector<HTMLElement>(".ptag");
        return o && t
          ? { outline: o.style.outline, name: t.textContent, w: o.getBoundingClientRect().width }
          : null;
      });
      assert(
        outline && /rgb\(14, 165, 233\)|#0ea5e9/.test(outline.outline) && outline.name === "Robin",
        JSON.stringify(outline),
      );
      near(outline.w, chart.w * 0.35, 1.5, "peer region width");
      await D.shot("peer-region");
      await D.send("setPeers", { peers: [] });
    });

    await step(
      "keys: shortcuts for plain letters and digits only; Escape is posted when nothing is in progress",
      async () => {
        await D.click(chart.x + 5, chart.y + 5);
        await D.clear();
        await D.page.keyboard.press("r");
        await D.page.keyboard.press("7");
        await D.page.keyboard.press("Shift+D");
        await D.page.keyboard.press("Alt+x");
        await sleep(100);
        const keys = (await D.log("shortcut")).map((m) => (m.data as { key: string }).key);
        assert(keys.join() === "r,7", `shortcuts: ${keys.join()}`);
        // typing into a field of the document (the app switched tools on "r": back to Pointer)
        await D.setTool({ tool: "pointer" });
        await D.frame.click("#field");
        await D.clear();
        await D.page.keyboard.type("abc");
        assert((await D.log("shortcut")).length === 0, "typing into a field posted shortcuts");
        // (clicking the field scrolled it into view)
        const c = await D.rect("#chart");
        await D.click(c.x + 5, c.y + 5);
        await D.page.keyboard.press("Escape");
        await D.waitFor("escape");
        await D.scrollTo(0);
      },
    );

    await step("dark page", async () => {
      await D.page.emulateMedia({ colorScheme: "dark" });
      await D.setTool({ tool: "draw", shape: "path", color: "orange", size: 2 });
      const c = await D.rect("#chart");
      await D.mouseDrag(wave(c.x + 60, c.y + 200, 300, 10), { steps: 3 });
      await D.shot("dark");
      await D.send("drawCommand", { cmd: "clear" });
      await D.page.emulateMedia({ colorScheme: "light" });
      await D.setTool({ tool: "pointer" });
    });

    await step(
      "lock: Region, Draw and Erase set touch-action none on every element; Pointer restores it",
      async () => {
        type Probe = Record<"html" | "body" | "pane" | "deep" | "inline" | "bar", string> & {
          inlineAttr: string | null;
          top: string | null;
        };
        // source text: functions compiled by tsx may reference its helpers, absent in the frame
        const probe = () =>
          D.frame.evaluate(`(() => {
            var ta = function (sel) { return getComputedStyle(document.querySelector(sel)).touchAction; };
            var mid = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
            return { html: ta("html"), body: ta("body"), pane: ta("#pane"), deep: ta("#deep"), inline: ta("#inline"),
              bar: ta("#chart div"), inlineAttr: document.querySelector("#inline").getAttribute("style"),
              top: mid ? mid.localName : null };
          })()`) as Promise<Probe>;
        const before = await probe();
        assert(
          before.deep === "pan-y" && before.inline === "pan-x",
          `the page's own styles: ${JSON.stringify(before)}`,
        );
        for (const t of ["region", "draw", "erase"] as const) {
          await D.setTool({ tool: t });
          const p = await probe();
          // the layered backup reaches every element but one with an inline !important (which the
          // bridge does not rewrite: the surface on top is the lock)
          for (const k of ["html", "body", "pane", "deep", "bar"] as const)
            assert(p[k] === "none", `${t}: touch-action of ${k} is ${p[k]}`);
          assert(p.inline === "pan-x", `${t}: the document's inline style was rewritten (${p.inline})`);
          assert(p.top === "sharedoc-surface", `${t}: the capture surface is on top (${p.top})`);
        }
        await D.setTool({ tool: "pointer" });
        const after = await probe();
        assert(
          after.deep === "pan-y" && after.inline === "pan-x" && after.html === before.html,
          `restored: ${JSON.stringify(after)}`,
        );
        assert(after.inlineAttr === before.inlineAttr, `inline style restored exactly: ${after.inlineAttr}`);
        assert(after.top !== "sharedoc-surface", "the surface is gone in the Pointer tool");
        // the document changes its own inline style while locked: that change stays after unlocking
        await D.setTool({ tool: "draw" });
        await D.frame.evaluate(() =>
          (document.querySelector("#inline") as HTMLElement).style.setProperty(
            "touch-action",
            "pan-y",
            "important",
          ),
        );
        await D.setTool({ tool: "pointer" });
        const kept = await D.frame.evaluate(
          () => getComputedStyle(document.querySelector("#inline")!).touchAction,
        );
        assert(kept === "pan-y", `unlocking overwrote the document's own change (${kept})`);
        await D.frame.evaluate(() =>
          document
            .querySelector("#inline")!
            .setAttribute("style", "touch-action: pan-x !important; color: #1f2328"),
        );
      },
    );

    await step(
      "lock: holding Alt in Draw makes it Select: the surface steps aside and a click picks",
      async () => {
        await D.setTool({ tool: "draw" });
        await D.clear();
        const alt = (type: string) =>
          D.frame.evaluate(
            `window.dispatchEvent(new KeyboardEvent(${JSON.stringify(type)}, { key: "Alt", altKey: ${type === "keydown"}, bubbles: true }))`,
          );
        await alt("keydown");
        const top = await D.frame.evaluate(
          `document.elementFromPoint(innerWidth / 2, innerHeight / 2).localName`,
        );
        assert(top !== "sharedoc-surface", `the surface stayed while Alt was held (${top})`);
        const r = await D.rect("#intro");
        await D.click(r.x + 30, r.y + 8);
        await D.waitFor<{ anchor: { selector: string } }>("pick", () => true, "a pick with Alt held in Draw");
        await alt("keyup");
        await D.setTool({ tool: "pointer" });
      },
    );

    await step("lock: a wheel over a nested pane scrolls the pane in Draw", async () => {
      await D.frame.evaluate(() => document.querySelector("#pane")!.scrollIntoView({ block: "center" }));
      await sleep(200);
      await D.setTool({ tool: "draw" });
      const pr = await D.rect("#pane");
      const y0 = await D.scrollY();
      const p0 = await D.frame.evaluate(() => document.querySelector("#pane")!.scrollTop);
      const at = D.p(pr.x + 40, pr.y + pr.h / 2);
      await D.page.mouse.move(at.x, at.y);
      await D.page.mouse.wheel(0, 120);
      await sleep(300);
      const p1 = await D.frame.evaluate(() => document.querySelector("#pane")!.scrollTop);
      assert(p1 > p0 + 20, `the pane did not scroll (${p0} → ${p1})`);
      assert(Math.abs((await D.scrollY()) - y0) < 1, "the page scrolled instead");
      await D.setTool({ tool: "pointer" });
      await D.frame.evaluate(() => (document.querySelector("#pane")!.scrollTop = 0));
      await D.scrollTo(0);
    });

    await step("lock: entering a drawing tool blurs a focused document field (Scribble)", async () => {
      await D.setTool({ tool: "pointer" });
      await D.frame.focus("#field");
      assert((await D.frame.evaluate(() => document.activeElement?.id)) === "field", "focused");
      await D.setTool({ tool: "draw" });
      const active = await D.frame.evaluate(() => document.activeElement?.id ?? "");
      assert(active !== "field", "the field kept the focus under the Draw tool");
      await D.setTool({ tool: "pointer" });
    });

    // ── touch and stylus (a touch-enabled context, iPad-sized) ──

    const T = await openDoc({ viewport: { width: 1024, height: 1366 }, hasTouch: true });

    await step("touch: a tap in the select tool picks the element", async () => {
      await T.setTool({ tool: "select" });
      await T.clear();
      const r = await T.rect("#intro");
      await T.tap(r.x + 40, r.y + 10);
      const pick = await T.waitFor<{ anchor: Anchor }>("pick", () => true, "pick from a tap");
      assert(pick.anchor.type === "element" && pick.anchor.selector === "#intro", JSON.stringify(pick));
      const input = await T.last<{ pointer: string }>("input");
      assert(input?.pointer === "touch", `input: ${JSON.stringify(input)}`);
      await T.setTool({ tool: "pointer" });
    });

    await step(
      "touch: one finger draws in the draw tool, two fingers scroll and cancel the stroke",
      async () => {
        await T.setTool({ tool: "draw", shape: "path", color: "red", size: 2 });
        await T.clear();
        const before = await T.counters();
        const c = await T.rect("#chart");
        const y0 = await T.scrollY();
        await T.fingerDrag(wave(c.x + 40, c.y + 80, 240), 2);
        const d = await T.waitFor<{ anchor: DrawingAnchor | null }>(
          "draft",
          (x) => !!x.anchor,
          "stroke from a finger",
        );
        assert(d.anchor!.shapes.length === 1, "one stroke");
        assert(Math.abs((await T.scrollY()) - y0) < 1, "a drawing finger scrolled the page");
        const after = await T.counters();
        assert(
          after.touchstart === before.touchstart && after.click === before.click,
          `document saw the stroke: ${JSON.stringify([before, after])}`,
        );
        await T.twoFingerDrag(c.x + 100, c.y + 30, 0, -300);
        const y1 = await T.scrollY();
        assert(y1 > y0 + 150, `two fingers did not scroll (${y0} → ${y1})`);
        assert((await T.draft())!.anchor!.shapes.length === 1, "two fingers drew");
        await T.scrollTo(0);
      },
    );

    await step("touch: one finger drags a region; a finger scrolls in the pointer tool", async () => {
      await T.setTool({ tool: "region" });
      await T.clear();
      const c = await T.rect("#chart");
      await T.fingerDrag([
        [c.x + 20, c.y + 20],
        [c.x + 200, c.y + 120],
      ]);
      const reg = await T.waitFor<{ anchor: Anchor }>("region", () => true, "region from a finger");
      assert(reg.anchor.type === "region", "region");
      await T.setTool({ tool: "pointer" });
      const y0 = await T.scrollY();
      await T.fingerDrag([
        [c.x + 100, c.y + 200],
        [c.x + 100, c.y - 100],
      ]);
      await sleep(400);
      const y1 = await T.scrollY();
      assert(y1 > y0 + 100, `a finger did not scroll in the pointer tool (${y0} → ${y1})`);
      await T.scrollTo(0);
    });

    await step("touch: a tap on a drawing focuses it (pointer: touch, generous tolerance)", async () => {
      await T.send("drawCommand", { cmd: "clear" });
      const c = await T.rect("#chart");
      await T.setAnchors([
        {
          id: "t-drawing",
          anchor: { ...drawing, box: { w: Math.round(c.w), h: Math.round(c.h) } },
          resolved: false,
        },
      ]);
      await T.clear();
      // 10 px off the arrow's shaft
      await T.tap(c.x + c.w * 0.5, c.y + c.h * 0.35 + 10);
      const f = await T.waitFor<{ id: string; pointer: string; rect: unknown }>(
        "focusThread",
        () => true,
        "focus from a tap",
      );
      assert(f.id === "t-drawing" && f.pointer === "touch" && f.rect, JSON.stringify(f));
      await T.setAnchors([]);
    });

    await step(
      "stylus: in the Pointer tool the first contact asks for Draw (no ink, no scroll); then it draws with pressure",
      async () => {
        await T.setTool({ tool: "pointer", color: "blue", size: 2, penDraws: true });
        await T.clear();
        const r = await T.rect("#intro");
        const y0 = await T.scrollY();
        // a long vertical first stroke: it must neither ink nor scroll the page
        await T.penDrag([
          [r.x + 20, r.y + r.h + 10],
          [r.x + 24, r.y + r.h + 260],
        ]);
        await T.waitFor("penTool", () => true, "the bridge asked for the Draw tool");
        assert((await T.scrollY()) === y0, "the first pen stroke scrolled");
        assert(!(await T.log("draft")).some((m) => (m.data as { anchor: unknown }).anchor), "it inked");
        // the app answers with the Draw tool (freehand): the scroll lock is on
        await until(
          () => T.frame.evaluate(() => document.documentElement.classList.contains("sd-lock")),
          "the app switched the frame to Draw",
        );
        const strokes = handwriting(r.x + 30, r.y + r.h + 20, 60);
        for (const st of strokes)
          await T.penDrag(st, (i, n) => 0.25 + 0.6 * Math.sin((i / Math.max(1, n - 1)) * Math.PI));
        assert((await T.scrollY()) === y0, "pen strokes scrolled the page");
        const d = (await T.draft())!;
        assert(
          d.anchor && d.anchor.shapes.length === strokes.length,
          `pen strokes: ${d.anchor?.shapes.length}`,
        );
        assert(d.pen && d.anchor.pen === true, "pen flag");
        const withPressure = d.anchor.shapes.filter(
          (sh) => sh.kind === "path" && sh.pressure && sh.pressure.length > 0,
        );
        assert(withPressure.length >= 4, `pressure recorded on ${withPressure.length} strokes`);
        assert(drawingAnchorSchema.safeParse(d.anchor).success, "invalid pen anchor");
        const kinds = (await T.log("input")).map((m) => (m.data as { pointer: string }).pointer);
        assert(kinds.at(-1) === "pen", `input kinds ${kinds.join()}`);
        assert(
          (await T.overlayCount('.dw.draft path[stroke="none"]')) >= 4,
          "pressure strokes not drawn as outlines",
        );
        // a finger scrolls (by hand: native panning is locked), and draws nothing
        const c = await T.rect("#chart");
        await T.fingerDrag([
          [c.x + 100, c.y + 200],
          [c.x + 100, c.y - 100],
        ]);
        await sleep(400);
        assert((await T.scrollY()) > y0 + 100, "finger did not scroll after the pen");
        assert((await T.draft())!.anchor!.shapes.length === strokes.length, "the finger drew");
        await T.scrollTo(0);
        await T.shot("ipad-pen");
      },
    );

    await step(
      "stylus: the Pointer-tool switch: contact only, asked once, reserved strokes draw nothing",
      async () => {
        const W = await openDoc({ viewport: { width: 1024, height: 1366 }, hasTouch: true });
        await sleep(1500); // the app sends its own tool state once its frame is ready: let that pass
        const r = await W.rect("#intro");
        // hovering never switches
        await W.clear();
        await W.penHover(r.x + 40, r.y + r.h + 40);
        await W.penHover(r.x + 80, r.y + r.h + 60);
        await sleep(400);
        assert((await W.log("penTool")).length === 0, "a hovering pen asked for Draw");
        // the user chose Pointer by hand: the app ignores the next request for a few seconds
        await W.page.getByTestId("tool-pointer").click();
        await W.clear();
        await W.penDrag([
          [r.x + 30, r.y + r.h + 30],
          [r.x + 30, r.y + r.h + 120],
        ]);
        await sleep(600);
        // a second contact while the request is unanswered: reserved (no ink), and not asked again
        await W.penDrag([
          [r.x + 90, r.y + r.h + 30],
          [r.x + 90, r.y + r.h + 120],
        ]);
        await sleep(300);
        assert((await W.log("penTool")).length === 1, `asked ${(await W.log("penTool")).length} times`);
        assert(
          !(await W.log("draft")).some((m) => (m.data as { anchor: unknown }).anchor),
          "a reserved stroke inked",
        );
        assert(
          !(await W.frame.evaluate(() => document.documentElement.classList.contains("sd-lock"))),
          "the app switched right after the user chose Pointer",
        );
        // later, the next contact asks again exactly once and the app switches
        await sleep(3200);
        await W.clear();
        await W.penDrag([
          [r.x + 150, r.y + r.h + 30],
          [r.x + 150, r.y + r.h + 60],
        ]);
        await until(
          () => W.frame.evaluate(() => document.documentElement.classList.contains("sd-lock")),
          "Draw",
        );
        assert((await W.log("penTool")).length === 1, "asked once");
        await W.penDrag(wave(r.x + 40, r.y + r.h + 80, 160, 8, 8), () => 0.5, 2);
        await W.waitFor<{ anchor: unknown }>("draft", (d) => !!d.anchor, "the next stroke draws");
      },
    );

    await step("stylus: once used, fingers scroll in the draw tool while the pen draws", async () => {
      await T.setTool({ tool: "draw", shape: "path", penDraws: true });
      const c = await T.rect("#chart");
      const n0 = (await T.draft())!.anchor!.shapes.length;
      const y0 = await T.scrollY();
      await T.fingerDrag([
        [c.x + 100, c.y + 200],
        [c.x + 100, c.y - 100],
      ]);
      await sleep(400);
      assert((await T.scrollY()) > y0 + 100, "finger did not scroll in the draw tool after a pen");
      assert((await T.draft())!.anchor!.shapes.length === n0, "finger drew after a pen was used");
      await T.scrollTo(0);
      const c2 = await T.rect("#chart");
      await T.penDrag(wave(c2.x + 40, c2.y + 100, 200, 10, 10));
      assert((await T.draft())!.anchor!.shapes.length === n0 + 1, "pen did not draw in the draw tool");
    });

    await step(
      "stylus: penSeen from the app (a pen used on another page): fingers scroll in a fresh frame",
      async () => {
        const U = await openDoc({ viewport: { width: 1024, height: 1366 }, hasTouch: true });
        // the app sends its own tool state once its frame is ready: let that pass before taking over
        await sleep(1500); // the app sends its own tool state once its frame is ready: let that pass
        await U.setTool({ tool: "draw", shape: "path", penDraws: true, penSeen: true });
        await U.clear();
        const c = await U.rect("#chart");
        const y0 = await U.scrollY();
        await U.fingerDrag([
          [c.x + 100, c.y + 200],
          [c.x + 100, c.y - 100],
        ]);
        await sleep(400);
        assert((await U.scrollY()) > y0 + 100, "a finger did not scroll with penSeen");
        assert(
          !(await U.log("draft")).some((m) => (m.data as { anchor: unknown }).anchor),
          "a finger drew with penSeen",
        );
        // without it, in a frame that never saw a stylus, one finger draws
        await U.scrollTo(0);
        await U.setTool({ tool: "draw", shape: "path", penDraws: true, penSeen: false });
        const c2 = await U.rect("#chart");
        await U.fingerDrag(wave(c2.x + 40, c2.y + 80, 200), 2);
        await U.waitFor<{ anchor: unknown }>("draft", (d) => !!d.anchor, "a finger draws without penSeen");
        await U.send("drawCommand", { cmd: "clear" });
      },
    );

    await step(
      "lock: in a tool strokes never scroll; two fingers scroll a nested pane by hand; a finger tap still clicks",
      async () => {
        const V = await openDoc({ viewport: { width: 1024, height: 1366 }, hasTouch: true });
        await sleep(1500); // the app sends its own tool state once its frame is ready: let that pass
        // through the app's toolbar (the app re-sends its tool state when it first sees a pen)
        await V.page.getByTestId("tool-draw").click();
        await until(
          () => V.frame.evaluate(() => document.documentElement.classList.contains("sd-lock")),
          "Draw",
        );
        const c = await V.rect("#chart");
        const y0 = await V.scrollY();
        // a vertical finger stroke (no pen yet: the finger draws) and a vertical pen stroke
        await V.fingerDrag([
          [c.x + 60, c.y + 20],
          [c.x + 70, c.y + 220],
        ]);
        await V.penDrag([
          [c.x + 160, c.y + 20],
          [c.x + 170, c.y + 220],
        ]);
        assert((await V.scrollY()) === y0, "a stroke scrolled the page");
        const shapes = (await V.draft())?.anchor?.shapes.length ?? 0;
        assert(shapes === 2, `strokes drawn: ${shapes}`);
        // two fingers on the nested pane scroll the pane, by hand
        await V.frame.evaluate(() => document.querySelector("#pane")!.scrollIntoView({ block: "center" }));
        await sleep(200);
        const pr = await V.rect("#pane");
        const p0 = await V.frame.evaluate(() => document.querySelector("#pane")!.scrollTop);
        await V.twoFingerDrag(pr.x + 40, pr.y + pr.h - 20, 0, -80);
        const p1 = await V.frame.evaluate(() => document.querySelector("#pane")!.scrollTop);
        assert(p1 > p0 + 20, `the pane did not scroll (${p0} → ${p1})`);
        // after the pen, a finger tap on a button still clicks it (forwarded), in the Draw tool
        const before = await V.frame.evaluate(() => document.querySelector("#btn")!.textContent);
        const btn = await V.rect("#btn");
        await V.tap(btn.x + btn.w / 2, btn.y + btn.h / 2);
        await sleep(200);
        const after = await V.frame.evaluate(() => document.querySelector("#btn")!.textContent);
        assert(after !== before, `the tap did not click the button (${before} → ${after})`);
        // a tap on a text field gives it the focus
        const field = await V.rect("#field");
        await V.tap(field.x + 20, field.y + field.h / 2);
        await sleep(200);
        assert(
          (await V.frame.evaluate(() => document.activeElement?.id)) === "field",
          "a forwarded tap left the focus elsewhere",
        );
        await V.frame.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await sleep(400); // focusing the field may have scrolled it into view
        // a resting finger and a stylus moving: the pen never drives hand scrolling (synthetic touches
        // with touchType, as Safari sends them; CDP cannot mark a touch as a stylus)
        const yR = await V.scrollY();
        await V.frame.evaluate(`(() => {
          var el = document.querySelector("#chart");
          var r = el.getBoundingClientRect();
          function touch(id, x, y, type) {
            // Chromium's Touch has no touchType: give it one, as WebKit's touches carry it
            var t = new Touch({ identifier: id, target: el, clientX: x, clientY: y });
            Object.defineProperty(t, "touchType", { value: type });
            return t;
          }
          function fire(kind, touches, changed) {
            el.dispatchEvent(new TouchEvent(kind, { touches: touches, changedTouches: changed, targetTouches: touches,
              bubbles: true, cancelable: true }));
          }
          var finger = touch(1, r.left + 30, r.top + 40, "direct");
          fire("touchstart", [finger], [finger]);
          var pen = touch(2, r.left + 200, r.top + 20, "stylus");
          fire("touchstart", [finger, pen], [pen]);
          for (var i = 1; i <= 10; i++) {
            pen = touch(2, r.left + 200, r.top + 20 + i * 25, "stylus");
            fire("touchmove", [finger, pen], [pen]);
          }
          fire("touchend", [finger], [pen]);
          fire("touchend", [], [finger]);
        })()`);
        await sleep(300);
        assert(
          Math.abs((await V.scrollY()) - yR) < 1,
          `the pen's movement scrolled the page (${yR} → ${await V.scrollY()})`,
        );
        // a fling, then leaving the tool: the momentum stops at once
        const c2 = await V.rect("#chart");
        const fl = async (type: string, pts: { x: number; y: number }[]) =>
          V.cdp.send("Input.dispatchTouchEvent", {
            type: type as "touchStart",
            touchPoints: pts.map((p, i) => ({
              ...V.p(p.x, p.y),
              id: i + 1,
              radiusX: 6,
              radiusY: 6,
              force: 1,
            })),
          });
        const fx = c2.x + 100;
        const fy = c2.y + 200;
        await fl("touchStart", [{ x: fx, y: fy }]);
        await fl("touchStart", [
          { x: fx, y: fy },
          { x: fx + 60, y: fy },
        ]);
        for (let i = 1; i <= 6; i++)
          await fl("touchMove", [
            { x: fx, y: fy - i * 30 },
            { x: fx + 60, y: fy - i * 30 },
          ]);
        await fl("touchEnd", []);
        await V.send("setTool", { tool: "pointer", shape: "path", color: "red", size: 2, penDraws: true });
        await sleep(50);
        const yA = await V.scrollY();
        await sleep(400);
        assert(
          Math.abs((await V.scrollY()) - yA) < 1,
          `the fling went on after leaving the tool (${yA} → ${await V.scrollY()})`,
        );
        await V.send("drawCommand", { cmd: "clear" });
      },
    );

    await step(
      "stylus: penDraws off makes the stylus a finger; the eraser end erases in any tool",
      async () => {
        await T.setTool({ tool: "pointer", penDraws: false });
        const n0 = (await T.draft())!.anchor!.shapes.length;
        const r = await T.rect("#intro");
        await T.penDrag([
          [r.x + 300, r.y + 5],
          [r.x + 420, r.y + 10],
        ]);
        assert((await T.draft())!.anchor!.shapes.length === n0, "a stylus drew with penDraws off");
        // the eraser end (buttons & 32) — CDP cannot send it, so synthetic pointer events
        const c = await T.rect("#chart");
        await T.setTool({ tool: "pointer", penDraws: true });
        const x0 = c.x + 40;
        const y0 = c.y + 100;
        // a string: the bundler's helpers (__name) do not exist in the frame
        await T.frame.evaluate(`(() => {
          var t = document.elementFromPoint(${x0}, ${y0});
          function ev(type, dx, buttons) {
            return new PointerEvent(type, { pointerId: 77, pointerType: "pen", buttons: buttons,
              button: type === "pointermove" ? -1 : 5, clientX: ${x0} + dx, clientY: ${y0},
              bubbles: true, cancelable: true });
          }
          t.dispatchEvent(ev("pointerdown", 0, 32));
          for (var i = 1; i <= 20; i++) t.dispatchEvent(ev("pointermove", i * 10, 32));
          t.dispatchEvent(ev("pointerup", 200, 0));
        })()`);

        await sleep(150);
        assert((await T.draft())!.anchor!.shapes.length === n0 - 1, "the eraser end did not erase");
      },
    );

    await step("stylus: a hovering pen reports hover", async () => {
      const c = await T.rect("#chart");
      await T.setAnchors([{ id: "t-region2", anchor: regionInChart, resolved: false }]);
      await T.clear();
      await T.penHover(c.x + c.w * 0.8, c.y + c.h * 0.4);
      const h = await T.waitFor<{ id: string | null }>("hoverThread", (x) => !!x.id, "pen hover");
      assert(h.id === "t-region2", JSON.stringify(h));
      await T.setAnchors([]);
    });

    // ── a phone ──

    const P = await openDoc({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      deviceScaleFactor: 2,
    });

    await step("stylus: a handwritten sketch on the iPad (screenshot)", async () => {
      await T.send("drawCommand", { cmd: "clear" });
      await T.setTool({ tool: "draw", shape: "path", color: "red", size: 2, penDraws: true });
      const taper = (i: number, n: number) => 0.2 + 0.65 * Math.sin((i / Math.max(1, n - 1)) * Math.PI);
      const bar = await T.rect("#chart div:nth-child(4)");
      const cx = bar.x + bar.w / 2;
      const cy = bar.y + 40;
      const loop: [number, number][] = [];
      for (let i = 0; i <= 44; i++) {
        const a = (-110 + (i / 44) * 385) * (Math.PI / 180);
        const r = 1 + 0.06 * Math.sin(i / 5);
        loop.push([cx + (bar.w / 2 + 22) * r * Math.cos(a), cy + 46 * r * Math.sin(a)]);
      }
      await T.penDrag(loop, taper, 2);
      const b = await T.frame.evaluate(() => {
        const r = document.querySelector("#plan b")!.getBoundingClientRect();
        return { x: r.right, y: r.top + r.height / 2 };
      });
      await T.setTool({ tool: "draw", shape: "path", color: "green", size: 3, penDraws: true });
      await T.penDrag(
        [
          [b.x + 14, b.y],
          [b.x + 22, b.y + 9],
          [b.x + 40, b.y - 14],
        ],
        taper,
        6,
      );
      const li = await T.rect("#plan li:nth-child(3)");
      await T.setTool({ tool: "draw", shape: "path", color: "blue", size: 2, penDraws: true });
      await T.penDrag(wave(li.x + 40, li.y + li.h + 2, 220, 2, 12), taper, 3);
      const d = (await T.draft())!;
      assert(d.anchor?.shapes.length === 3 && d.pen, `sketch: ${d.anchor?.shapes.length}`);
      await T.shot("ipad-sketch");
    });

    await step("phone: draw with a finger, the sketch fits the narrow page", async () => {
      await P.setTool({ tool: "draw", shape: "path", color: "red", size: 2 });
      const c = await P.rect("#chart");
      await P.fingerDrag(wave(c.x + 20, c.y + 70, c.w - 40, 16), 2);
      await P.setTool({ tool: "draw", shape: "arrow", color: "blue", size: 2 });
      await P.fingerDrag([
        [c.x + 30, c.y + 200],
        [c.x + c.w * 0.6, c.y + 140],
      ]);
      const d = (await P.draft())!;
      assert(d.anchor?.shapes.length === 2, `phone shapes ${d.anchor?.shapes.length}`);
      await P.shot("phone");
    });

    await step(
      "thumb mode: a miniature posts only ready and the anchor's bounds; no input reaches it",
      async () => {
        const res = await fetch(`${API_URL}/api/docs/${docId}/comments`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            body: "Miniature probe",
            author: { id: "g_thumb_probe", name: "Probe", kind: "human" },
            anchor: {
              type: "drawing",
              selector: "#chart",
              box: { w: 600, h: 240 },
              shapes: [{ kind: "ellipse", color: "red", size: 2, x: 2000, y: 2000, w: 4000, h: 5000 }],
            },
          }),
        });
        assert(res.ok, `seed: ${res.status}`);
        const ctx = await newContext();
        contexts.push(ctx);
        // record every channel message in the app page from the very start (source text: no tsx helpers)
        await ctx.addInitScript({
          content: `if (window.parent === window) { window.__all = []; window.addEventListener("message", function (e) {
          var d = e.data; if (d && typeof d === "object" && d.__sd) window.__all.push({ sd: d.__sd, type: d.type, data: d.data });
        }); }`,
        });
        const page = await ctx.newPage();
        page.on("pageerror", (e) => pageErrors.push(`${e.message}\n${e.stack ?? ""}`));
        await page.goto(`${BASE_URL}/d/${docId}`);
        const handle = await until(
          () => page.$('[data-testid="miniature"][data-live] iframe'),
          "a live miniature in the thread card",
          20_000,
        );
        const mini = (await handle.contentFrame())!;
        const token = await mini.evaluate(
          () =>
            /"token":"([0-9a-f]+)"/.exec(document.querySelector("script[data-sharedoc]")!.textContent!)![1]!,
        );
        const mine = async () =>
          (
            (await page.evaluate(
              () => (window as unknown as { __all: { sd: string; type: string; data: unknown }[] }).__all,
            )) ?? []
          ).filter((m) => m.sd === token);
        type R = { x: number; y: number; w: number; h: number };
        const thumb = (await mine()).filter((m) => m.type === "thumb").at(-1)?.data as
          { rect: R | null; base?: R | null } | undefined;
        assert(thumb?.rect && thumb.base, `bounds and base reported: ${JSON.stringify(thumb)}`);
        const chart = await mini.evaluate(() => {
          const r = document.querySelector("#chart")!.getBoundingClientRect();
          return { x: r.left, y: r.top, w: r.width, h: r.height };
        });
        near(thumb.base.x, chart.x, 1, "base x");
        near(thumb.base.y, chart.y, 1, "base y");
        near(thumb.base.w, chart.w, 1, "base w");
        const vp = await mini.evaluate(() => ({ w: innerWidth, h: innerHeight }));
        // in the middle of the viewport, unless the page cannot scroll that far
        const sy = await mini.evaluate(() => scrollY);
        if (sy > 0)
          near(thumb.rect.y + thumb.rect.h / 2, vp.h / 2, 2, "the anchor sits in the middle of the viewport");
        assert(
          (await mini.evaluate(
            () => document.querySelector("sharedoc-layer")?.shadowRoot?.querySelectorAll(".pin").length ?? -1,
          )) === 0,
          "no pins in a miniature",
        );
        // the frame draws nothing of ours (the app draws the ink over the miniature)
        const drawn = await mini.evaluate(() => {
          const root = document.querySelector("sharedoc-layer")?.shadowRoot;
          return root ? root.querySelectorAll(".mark, .dw path").length : -1;
        });
        assert(drawn === 0, `the miniature drew ${drawn} marks`);
        // input aimed at the miniature's document: nothing happens, nothing is posted
        await mini.evaluate(`(() => {
        window.__seen = 0;
        document.addEventListener("click", function () { window.__seen++; }, true);
        var t = document.querySelector("#chart");
        var r = t.getBoundingClientRect();
        var o = { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + 20, pointerType: "mouse" };
        t.dispatchEvent(new PointerEvent("pointerdown", o));
        t.dispatchEvent(new PointerEvent("pointermove", o));
        t.dispatchEvent(new PointerEvent("pointerup", o));
        t.dispatchEvent(new MouseEvent("click", o));
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "d", bubbles: true }));
        window.scrollBy(0, 40);
      })()`);
        await sleep(500);
        assert(
          (await mini.evaluate(() => (window as unknown as { __seen: number }).__seen)) === 0,
          "a click reached the document",
        );
        const types = [...new Set((await mine()).map((m) => m.type))].sort();
        assert(types.join() === "ready,thumb", `posted: ${types.join()}`);
        // a click on the tile in the app does not reach the frame (it is inert)
        const tile = await page.$('[data-testid="anchor-tile"]');
        await tile!.click();
        assert(
          await mini.evaluate(() => document.activeElement === document.body || !document.hasFocus()),
          "focus",
        );
        for (const m of await mine()) {
          if (!parseBridgeMessage({ __sd: token, type: m.type, data: m.data }, token))
            throw new Error(`invalid ${m.type}`);
        }
      },
    );

    await step("bridge messages and binary captures are valid", async () => {
      for (const d of docs) await d.log();
      const invalid = docs.flatMap((d) => d.invalid);
      assert(!invalid.length, `invalid messages:\n${[...new Set(invalid)].slice(0, 5).join("\n")}`);
    });

    await step("no page errors", async () => {
      assert(!pageErrors.length, pageErrors.slice(0, 3).join("\n"));
    });
  } finally {
    for (const c of contexts) await c.close().catch(() => {});
    await browser.close();
  }
}

main()
  .catch((e) => {
    console.error(e);
    failures.push("main");
  })
  .finally(() => {
    for (const c of children) c.kill("SIGTERM");
    console.log(
      `\n${passed} passed, ${failures.length} failed${failures.length ? `: ${failures.join(", ")}` : ""}`,
    );
    process.exit(failures.length ? 1 : 0);
  });
