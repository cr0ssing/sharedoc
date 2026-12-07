/**
 * PDF documents against the REAL server (MuPDF conversion, Postgres, S3), with real mouse input, in
 * Chromium, Firefox and WebKit:
 *
 * - text selected by dragging the mouse (one line, across two lines, a quote that occurs three times,
 *   characters outside the BMP, from one column into the next, from one page onto the next) becomes a
 *   text comment whose quote is what was selected and which resolves to the selected occurrence;
 * - regions dragged over a link, inside a text run and across two paragraphs, and a drawing, anchor
 *   to the page (`#page-N`);
 * - after a new version of the PDF (a line inserted above everything), all of them stay anchored and
 *   the repeated quote still marks the occurrence that was selected.
 *
 *   pnpm --filter @sharedoc/web e2e:pdf
 *       → starts the server (port 4791, needs Postgres + S3 from docker-compose.dev.yaml) and Vite
 *         (port 5198), runs, stops them.
 *
 * Env: E2E_ENGINES (default chromium,firefox,webkit), WEBKIT_WS (a Playwright run-server for WebKit,
 * e.g. ws://127.0.0.1:3939/ from the mcr.microsoft.com/playwright container with --network host;
 * without it WebKit is launched locally), SHOTS_DIR (default apps/web/screenshots).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, firefox, webkit, type Browser, type Frame, type Page } from "playwright-core";

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, "..");
const serverRoot = path.resolve(webRoot, "../server");
const shots = process.env.SHOTS_DIR ?? path.join(webRoot, "screenshots");
mkdirSync(shots, { recursive: true });
const SERVER_PORT = 4791;
const WEB_PORT = 5198;
const API = `http://localhost:${SERVER_PORT}`;
const BASE = `http://localhost:${WEB_PORT}`;
const fixture = (name: string) => readFileSync(path.join(serverRoot, "test/fixtures/pdf", name));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
async function until<T>(fn: () => Promise<T> | T, msg: string, timeout = 10_000): Promise<NonNullable<T>> {
  const t0 = Date.now();
  let last: unknown;
  while (Date.now() - t0 < timeout) {
    try {
      const v = await fn();
      if (v) return v as NonNullable<T>;
    } catch (e) {
      last = e;
    }
    await sleep(100);
  }
  throw new Error(`timeout: ${msg}${last ? ` (${(last as Error).message})` : ""}`);
}

// ───────────────────────────── stack ─────────────────────────────

const children: ChildProcess[] = [];
async function start() {
  const env = {
    ...process.env,
    PORT: String(SERVER_PORT),
    HOST: "127.0.0.1",
    PUBLIC_URL: BASE,
    SHAREDOC_API_URL: API,
  };
  children.push(spawn(process.execPath, ["src/index.ts"], { cwd: serverRoot, env, stdio: "ignore" }));
  const vite = path.join(webRoot, "node_modules/.bin/vite");
  children.push(
    spawn(vite, ["--port", String(WEB_PORT), "--strictPort"], { cwd: webRoot, env, stdio: "ignore" }),
  );
  for (const url of [`${API}/api/health`, `${BASE}/`])
    await until(async () => (await fetch(url).catch(() => null))?.ok, `waiting for ${url}`, 60_000);
}

interface Receipt {
  id: string;
  editToken: string;
  version: number;
  comments?: { anchored: number; outdated: number };
}
async function upload(name: string, doc?: Receipt): Promise<Receipt> {
  const res = await fetch(`${API}/api/docs${doc ? `/${doc.id}` : ""}`, {
    method: doc ? "PUT" : "POST",
    headers: {
      "content-type": "application/json",
      ...(doc ? { "x-sharedoc-edit-token": doc.editToken } : {}),
    },
    body: JSON.stringify({
      files: [{ path: name, content: fixture(name).toString("base64"), encoding: "base64" }],
    }),
  });
  const text = await res.text();
  assert(res.ok, `upload ${name}: ${res.status} ${text}`);
  return JSON.parse(text) as Receipt;
}
interface Thread {
  id: string;
  body: string;
  anchorStatus: string;
  anchor: { type: string; exact?: string; prefix?: string; selector?: string } | null;
}
async function threads(id: string): Promise<Thread[]> {
  const res = await fetch(`${API}/api/docs/${id}/comments?status=all`);
  return ((await res.json()) as { threads: Thread[] }).threads;
}

// ───────────────────────────── page helpers ─────────────────────────────

async function docFrame(page: Page): Promise<Frame> {
  return until(
    async () => {
      const f = await (await page.$('[data-testid="doc-frame"]'))?.contentFrame();
      const ok = await f
        ?.evaluate(() => !!document.querySelector("style[data-sharedoc]") && !!document.fonts)
        .catch(() => false);
      return ok ? f : null;
    },
    "document frame with bridge",
    30_000,
  );
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
/**
 * The box (frame viewport coordinates) of the first or last character of the `nth` occurrence of
 * `needle` inside one run of the text layer; scrolls it into view first.
 */
async function charBox(
  f: Frame,
  needle: string,
  edge: "first" | "last",
  nth = 0,
  run?: string,
): Promise<Box> {
  return f.evaluate(
    ({ needle, edge, nth, run }) => {
      let seen = 0;
      for (const span of document.querySelectorAll<HTMLElement>(".pdf-page .tl > span")) {
        const node = span.firstChild;
        if (!node || node.nodeType !== Node.TEXT_NODE) continue;
        const text = node.nodeValue ?? "";
        if (run !== undefined && text !== run) continue;
        let i = text.indexOf(needle);
        while (i >= 0 && seen < nth) {
          seen++;
          i = text.indexOf(needle, i + 1);
        }
        if (i < 0) continue;
        const end = i + needle.length;
        const r = document.createRange();
        if (edge === "first") {
          const cp = text.codePointAt(i)!;
          r.setStart(node, i);
          r.setEnd(node, i + (cp > 0xffff ? 2 : 1));
        } else {
          const low = text.charCodeAt(end - 1);
          r.setStart(node, end - (low >= 0xdc00 && low <= 0xdfff ? 2 : 1));
          r.setEnd(node, end);
        }
        const b = r.getBoundingClientRect();
        return { x: b.left, y: b.top, w: b.width, h: b.height };
      }
      throw new Error(`not in the text layer: ${needle}`);
    },
    { needle, edge, nth, run },
  );
}
/** Scrolls the run containing `needle` to the middle of the frame; boxes are taken after this. */
async function show(f: Frame, needle: string) {
  await f.evaluate((needle) => {
    const span = [...document.querySelectorAll(".pdf-page .tl > span")].find((s) =>
      (s.textContent ?? "").includes(needle),
    );
    if (!span) throw new Error(`not in the text layer: ${needle}`);
    span.scrollIntoView({ block: "center" });
  }, needle);
  await sleep(300);
}
/** The text-layer run containing `needle` (frame viewport coordinates). */
async function runBox(f: Frame, needle: string): Promise<Box> {
  const a = await charBox(f, needle, "first");
  const b = await charBox(f, needle, "last");
  return { x: a.x, y: Math.min(a.y, b.y), w: b.x + b.w - a.x, h: Math.max(a.h, b.h) };
}

async function frameOffset(page: Page) {
  const b = await page.getByTestId("doc-frame").boundingBox();
  assert(b, "frame has no box");
  return b;
}
/** A real mouse drag through `pts` (frame coordinates). */
async function drag(page: Page, pts: [number, number][], steps = 8) {
  const o = await frameOffset(page);
  await page.mouse.move(o.x + pts[0]![0], o.y + pts[0]![1]);
  await page.mouse.down();
  for (const [x, y] of pts.slice(1)) await page.mouse.move(o.x + x, o.y + y, { steps });
  await page.mouse.up();
  await sleep(200);
}

let named = false;
async function post(page: Page, body: string) {
  const composer = page.getByTestId("new-thread-composer");
  await composer.waitFor();
  await composer.locator("textarea").fill(body);
  await composer.getByTestId("composer-submit").click();
  if (!named) {
    const dialog = page.getByRole("dialog", { name: /what should we call you/i });
    await dialog.waitFor({ state: "visible", timeout: 5000 });
    await dialog.getByLabel("Display name").fill("Pia");
    await dialog.getByRole("button", { name: "Continue" }).click();
    await dialog.waitFor({ state: "hidden" });
    named = true;
  }
  await page.locator('[data-testid="thread"]', { hasText: body }).first().waitFor();
}

/** Drag from the first character of `from` to the last of `to` and comment on the selection. */
async function selectAndComment(
  page: Page,
  f: Frame,
  sel: { from: string; to: string; nth?: number; toRun?: string },
  body: string,
  shot?: string,
): Promise<string> {
  await page.getByTestId("tool-pointer").click();
  await show(f, sel.from);
  const a = await charBox(f, sel.from, "first", sel.nth ?? 0);
  const b = await charBox(f, sel.to, "last", sel.nth ?? 0, sel.toRun);
  await drag(page, [
    [a.x + 1, a.y + a.h / 2],
    [b.x + b.w - 1, b.y + b.h / 2],
  ]);
  const selected = await f.evaluate(() => getSelection()?.toString() ?? "");
  await page.getByTestId("selection-comment").waitFor({ timeout: 5000 });
  if (shot) await page.screenshot({ path: path.join(shots, `${shot}.png`) });
  await page.getByTestId("selection-comment").click();
  await post(page, body);
  return selected;
}

/** Region marks the bridge draws (frame viewport coordinates). */
async function regionRects(f: Frame): Promise<Box[]> {
  return f.evaluate(() =>
    [...(document.querySelector("sharedoc-layer")?.shadowRoot?.querySelectorAll(".mark.rg") ?? [])].map(
      (m) => {
        const r = m.getBoundingClientRect();
        return { x: r.left, y: r.top, w: r.width, h: r.height };
      },
    ),
  );
}

/**
 * The region marks drawn while the frame scrolls through the places they were made, relative to the
 * page section (fractions of its width).
 */
async function pageRegions(f: Frame): Promise<Box[]> {
  const out: Box[] = [];
  for (const needle of ["specification document online", "Alpha line one is short.", "Upper paragraph"]) {
    await show(f, needle);
    // the marks follow a scroll on the next frames: read until two reads agree
    const read = async () => {
      const page = await f.evaluate(() => {
        const r = document.getElementById("page-1")!.getBoundingClientRect();
        return { x: r.left, y: r.top, w: r.width };
      });
      return (await regionRects(f)).map((r) => ({
        x: (r.x - page.x) / page.w,
        y: (r.y - page.y) / page.w,
        w: r.w / page.w,
        h: r.h / page.w,
      }));
    };
    const settled = await until(async () => {
      const a = await read();
      await sleep(250);
      const b = await read();
      return JSON.stringify(a) === JSON.stringify(b) ? b : null;
    }, "region marks settle");
    for (const rel of settled)
      if (!out.some((o) => Math.abs(o.x - rel.x) + Math.abs(o.y - rel.y) + Math.abs(o.w - rel.w) < 0.005))
        out.push(rel);
  }
  return out;
}

/** Ranges of the comment highlights, as the text of the run each starts in. */
async function highlightedRuns(f: Frame): Promise<string[] | null> {
  return f.evaluate(() => {
    if (typeof CSS === "undefined" || !("highlights" in CSS)) return null;
    const out: string[] = [];
    for (const name of ["sd-c", "sd-c-active"]) {
      const h = CSS.highlights.get(name) as unknown as Iterable<Range> | undefined;
      for (const r of h ?? []) out.push(r.startContainer.parentElement?.textContent ?? "");
    }
    return out;
  });
}

// ───────────────────────────── one engine ─────────────────────────────

type Result = Record<string, string>;
async function runEngine(name: string, browser: Browser): Promise<Result> {
  const result: Result = {};
  const check = async (label: string, fn: () => Promise<string | void>) => {
    try {
      const note = await fn();
      result[label] = note ? `ok (${note})` : "ok";
    } catch (err) {
      result[label] = `FAIL: ${(err as Error).message.split("\n")[0]}`;
    }
  };
  named = false;
  const doc = await upload("selection.pdf");
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  // test-only: make the bridge's closed shadow root inspectable (runs in every frame, before page scripts)
  await ctx.addInitScript(() => {
    const attach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (init: ShadowRootInit) {
      return attach.call(this, { ...init, mode: "open" });
    };
  });
  const page = await ctx.newPage();
  try {
    await page.goto(`${BASE}/d/${doc.id}`);
    const f = await docFrame(page);
    await f.evaluate(() => document.fonts.ready);
    await sleep(500);
    if (name === "chromium") await page.screenshot({ path: path.join(shots, "pdf-desktop.png") });
    if (name === "webkit") await page.screenshot({ path: path.join(shots, "pdf-webkit.png") });

    const text = async (
      label: string,
      sel: { from: string; to: string; nth?: number; toRun?: string },
      expect: string,
    ) => {
      const body = `${label} (${name})`;
      let selected = "";
      await check(label, async () => {
        selected = await selectAndComment(
          page,
          f,
          sel,
          body,
          name === "chromium" && label === "multi-line" ? "pdf-drag-selection" : undefined,
        );
        const t = (await threads(doc.id)).find((x) => x.body === body);
        const exact = t?.anchor?.exact;
        assert(
          exact === expect,
          `quote ${JSON.stringify(exact)} ≠ ${JSON.stringify(expect)} (selected ${JSON.stringify(selected)})`,
        );
        return label === "multi-line" ? `…${expect.slice(-24)}` : undefined;
      });
    };
    await text("single-line", { from: "line one", to: "short." }, "line one is short.");
    // across the line break of the survey paragraph: last word of its first line, first of the next
    const [line0 = "", line1 = ""] = await f.evaluate(() => {
      const spans = [...document.querySelectorAll(".pdf-page .tl > span")].map((s) => s.textContent ?? "");
      const i = spans.findIndex((s) => s.includes("quick survey"));
      return [spans[i], spans[i + 1]];
    });
    const firstWord = line1.trim().split(/\s+/)[0] ?? "";
    const fromQuick = line0.slice(line0.indexOf("quick survey"));
    await text(
      "multi-line",
      { from: "quick survey", to: firstWord, toRun: line1 },
      `${fromQuick} ${firstWord}`.replace(/\s+/g, " ").trim(),
    );
    await text("repeated-quote", { from: "same words", to: "same words", nth: 1 }, "same words");
    await check("repeated-quote resolves to the 2nd", async () => {
      const t = (await threads(doc.id)).find((x) => x.body === `repeated-quote (${name})`);
      assert(t?.anchor?.prefix?.includes("Second mention"), `prefix ${JSON.stringify(t?.anchor?.prefix)}`);
      // ... and the viewer marks that one
      const runs = await until(async () => {
        const r = (await highlightedRuns(f))?.filter((x) => x.includes("same words"));
        return r?.length ? r : null;
      }, "highlight");
      assert(
        runs.length === 1 && runs[0]!.includes("Second mention"),
        `repeated quote marks ${JSON.stringify(runs)}`,
      );
    });
    await text("astral", { from: "area 𝐀𝐁", to: "𝐀𝐁 next" }, "area 𝐀𝐁 next");

    // regions and a drawing, by real drags with the annotate tools
    const area = async (label: string, box: Box) => {
      await check(label, async () => {
        await page.getByTestId("tool-region").click();
        await drag(page, [
          [box.x, box.y],
          [box.x + box.w, box.y + box.h],
        ]);
        await post(page, `${label} (${name})`);
        const t = (await threads(doc.id)).find((x) => x.body === `${label} (${name})`);
        assert(t?.anchor?.type === "region", `anchor ${JSON.stringify(t?.anchor)}`);
        assert(/^#page-\d+$/.test(t.anchor.selector ?? ""), `base ${t.anchor.selector}`);
        return t.anchor.selector;
      });
    };
    await show(f, "specification document online");
    const link = await runBox(f, "specification document online");
    await area("region over a link", { x: link.x - 4, y: link.y - 4, w: link.w + 8, h: link.h + 8 });
    await show(f, "Alpha line one is short.");
    const run = await runBox(f, "Alpha line one is short.");
    await area("region inside a run", {
      x: run.x + run.w * 0.25,
      y: run.y + run.h * 0.2,
      w: run.w * 0.4,
      h: run.h * 0.6,
    });
    await show(f, "Upper paragraph");
    const upper = await runBox(f, "Upper paragraph");
    const lower = await runBox(f, "Lower paragraph");
    await area("region across paragraphs", {
      x: upper.x + 10,
      y: upper.y + upper.h / 2,
      w: 160,
      h: lower.y + lower.h / 2 - (upper.y + upper.h / 2),
    });
    await check("drawing across paragraphs and a link", async () => {
      await page.getByTestId("tool-draw").click();
      await show(f, "Upper paragraph");
      const u = await runBox(f, "Upper paragraph");
      const l = await runBox(f, "Lower paragraph");
      await drag(page, [
        [u.x + 20, u.y + u.h / 2],
        [u.x + 120, u.y + u.h],
        [l.x + 200, l.y + l.h / 2],
      ]);
      await page.getByTestId("sketch-comment").click();
      await post(page, `drawing (${name})`);
      const t = (await threads(doc.id)).find((x) => x.body === `drawing (${name})`);
      assert(t?.anchor?.type === "drawing", `anchor ${JSON.stringify(t?.anchor)}`);
      assert(/^#page-\d+$/.test(t.anchor.selector ?? ""), `base ${t.anchor.selector}`);
      return t.anchor.selector;
    });
    await page.getByTestId("tool-pointer").click();
    if (name === "chromium") {
      await page.locator('[data-testid="thread"]', { hasText: "repeated-quote" }).first().click();
      await sleep(600);
      await page.screenshot({ path: path.join(shots, "pdf-highlight.png") });
    }

    const before = await pageRegions(f);
    // a new version with a line inserted above everything
    const all = await threads(doc.id);
    const v2 = await upload("selection-v2.pdf", doc);
    await check("v2 re-anchors everything", async () => {
      assert(v2.version === 2, `version ${v2.version}`);
      assert(
        v2.comments?.anchored === all.length && v2.comments.outdated === 0,
        `receipt ${JSON.stringify(v2.comments)} for ${all.length} threads`,
      );
      const after = await threads(doc.id);
      const lost = after.filter((t) => t.anchorStatus !== "anchored").map((t) => t.body);
      assert(lost.length === 0, `not anchored: ${lost.join(", ")}`);
      return `${all.length} threads`;
    });
    await check("v2 in the viewer: highlights, regions, the 2nd occurrence", async () => {
      await page.reload();
      const g = await docFrame(page);
      await g.evaluate(() => document.fonts.ready);
      // a region keeps its place on the page (it sits on the page, not on the text, which moved down
      // a line): drawn where it was in version 1
      const now = await pageRegions(g);
      const missing = before.filter(
        (b) => !now.some((n) => Math.abs(n.x - b.x) + Math.abs(n.y - b.y) + Math.abs(n.w - b.w) < 0.01),
      );
      assert(now.length >= 3 && missing.length === 0, `regions ${JSON.stringify({ before, now })}`);
      const runs = await until(async () => {
        const r = await highlightedRuns(g);
        return r && r.length >= 4 ? r : null;
      }, "four text highlights");
      const repeated = runs.filter((r) => r.includes("same words"));
      assert(
        repeated.length === 1 && repeated[0]!.includes("Second mention"),
        `repeated quote marks ${JSON.stringify(repeated)}`,
      );
      return `${runs.length} highlights`;
    });
    // columns and pages (report.pdf): from the end of the left column into the right one, and from
    // the end of page 1 onto page 2; a tall viewport holds both ends of each drag
    const report = await upload("report.pdf");
    const tall = await browser.newContext({ viewport: { width: 1280, height: 1800 } });
    const rp = await tall.newPage();
    try {
      await rp.goto(`${BASE}/d/${report.id}`);
      const rf = await docFrame(rp);
      await rf.evaluate(() => document.fonts.ready);
      await sleep(500);
      named = false;
      const cases = [
        ["across columns", { from: "interference.", to: "right column" }, "interference. The right column"],
        ["across pages", { from: "direction.", to: "Page two" }, "direction. Page two"],
      ] as const;
      for (const [label, sel, expect] of cases) {
        await check(label, async () => {
          const body = `${label} (${name})`;
          const shot = name === "chromium" && label === "across pages" ? "pdf-drag-pages" : undefined;
          const selected = await selectAndComment(rp, rf, sel, body, shot);
          const t = (await threads(report.id)).find((x) => x.body === body);
          assert(
            t?.anchor?.exact === expect && t.anchorStatus === "anchored",
            `quote ${JSON.stringify(t?.anchor?.exact)} ≠ ${JSON.stringify(expect)} (selected ${JSON.stringify(selected)})`,
          );
          // the viewer marks it: one highlight range per run it covers, starting where the drag did
          const runs = await until(async () => {
            const r = (await highlightedRuns(rf))?.filter((x) => x.includes(sel.from));
            return r?.length ? r : null;
          }, "highlight");
          return `${runs.length} marked`;
        });
      }
    } finally {
      await tall.close();
    }
    if (name === "chromium") {
      const phone = await browser.newContext({
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 2,
        isMobile: true,
        hasTouch: true,
      });
      const p = await phone.newPage();
      await p.goto(`${BASE}/d/${doc.id}`);
      await docFrame(p);
      await sleep(800);
      await p.screenshot({ path: path.join(shots, "pdf-phone.png") });
      await phone.close();
    }
  } finally {
    await ctx.close();
  }
  return result;
}

// ───────────────────────────── main ─────────────────────────────

const engines = (process.env.E2E_ENGINES ?? "chromium,firefox,webkit").split(",").map((s) => s.trim());
const results: Record<string, Result> = {};
let failed = false;
try {
  await start();
  for (const name of engines) {
    let browser: Browser;
    try {
      browser =
        name === "chromium"
          ? await chromium.launch()
          : name === "firefox"
            ? await firefox.launch()
            : process.env.WEBKIT_WS
              ? await webkit.connect(process.env.WEBKIT_WS)
              : await webkit.launch();
    } catch (err) {
      results[name] = { launch: `FAIL: ${(err as Error).message.split("\n")[0]}` };
      failed = true;
      continue;
    }
    try {
      results[name] = await runEngine(name, browser);
    } catch (err) {
      results[name] = { ...results[name], run: `FAIL: ${(err as Error).message.split("\n")[0]}` };
    } finally {
      await browser.close();
    }
  }
} finally {
  for (const c of children) c.kill("SIGTERM");
}
for (const [engine, r] of Object.entries(results)) {
  console.log(`\n${engine}`);
  for (const [label, v] of Object.entries(r)) {
    if (v.startsWith("FAIL")) failed = true;
    console.log(`  ${v.startsWith("FAIL") ? "\x1b[31m✗" : "\x1b[32m✓"}\x1b[0m ${label}: ${v}`);
  }
}
console.log(`\nScreenshots: ${shots}`);
process.exit(failed ? 1 : 0);
