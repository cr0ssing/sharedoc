/**
 * SPIKE (phase 0 of docs/concept-snapshot-previews.md): runs the capture corpus (`/spike/capture`)
 * in Blink, Gecko and WebKit, gives the page a real screenshot of every captured area to compare
 * with, and writes the figures and pictures to apps/web/screenshots/spike/<engine>/.
 *
 *   pnpm --filter @sharedoc/web exec tsx scripts/spike-capture.ts
 *
 * Env: SPIKE_ENGINES (default "chromium,firefox,webkit"), SPIKE_ONLY (fixture names, comma separated),
 * SPIKE_N (captures per fixture, default 5), SPIKE_DRAWS, SPIKE_WEBKIT_WS (a Playwright server to
 * run WebKit in, e.g. `docker run --network host mcr.microsoft.com/playwright:v<version>-noble npx
 * playwright run-server --port 3939` → ws://127.0.0.1:3939/; without it WebKit is launched locally),
 * SPIKE_URL (an already running app instead of a local Vite).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, firefox, webkit, type Browser, type BrowserType } from "playwright-core";

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, "..");
const outRoot = path.join(webRoot, "screenshots", "spike");
const PORT = 5219;
const BASE = process.env.SPIKE_URL ?? `http://localhost:${PORT}`;
const TYPES: Record<string, BrowserType> = { chromium, firefox, webkit };
const children: ChildProcess[] = [];

interface Result {
  name: string;
  klass: string;
  expect: string;
  outcome: string;
  outcomeOk: boolean;
  reason: string | null;
  first: number | null;
  warmP95: number | null;
  bytes: number | null;
  nonBlank: boolean | null;
  markShows: boolean | null;
  probeMax: number | null;
  probes: { kind: string; state: string; err: number | null; detail: string }[];
  diff: number | null;
  diffMark: number | null;
  image: string | null;
  reference: string | null;
  forced: boolean;
  scaling: string | null;
  modes: {
    scaling: string;
    ok: boolean;
    textMax: number | null;
    boxMax: number | null;
    image: string | null;
  }[];
  report: {
    maxSlice: number;
    fontsFellBack: string[];
    unsupported: string | null;
    flags: Record<string, number>;
    lastError?: string;
  } | null;
  runs: {
    ms: number;
    timing?: {
      draws?: number;
      draw?: number;
      walk?: number;
      raster?: number;
      encode?: number;
      svgChars?: number;
    };
  }[];
}

async function waitHttp(url: string) {
  for (let i = 0; i < 300; i++) {
    if ((await fetch(url).catch(() => null))?.ok) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timeout waiting for ${url}`);
}

function save(file: string, dataUrl: string) {
  writeFileSync(file, Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64"));
}

async function runEngine(name: string) {
  const type = TYPES[name];
  if (!type) throw new Error(`unknown engine ${name}`);
  const ws = name === "webkit" ? process.env.SPIKE_WEBKIT_WS : undefined;
  const browser: Browser = ws ? await type.connect(ws) : await type.launch();
  const dir = path.join(outRoot, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  try {
    const context = await browser.newContext({
      viewport: { width: 1100, height: 900 },
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    page.on("pageerror", (e) => console.log(`  [${name}] page error: ${e.message}`));
    await page.exposeFunction(
      "__spikeShotNode",
      async (info: { clip: { x: number; y: number; width: number; height: number } }) => {
        const png = await page.screenshot({ clip: info.clip });
        return `data:image/png;base64,${png.toString("base64")}`;
      },
    );
    await page.addInitScript(() => {
      const w = window as unknown as {
        __spikeShot: (info: unknown) => Promise<string | null>;
        __spikeShotNode: (info: unknown) => Promise<string | null>;
      };
      w.__spikeShot = (info) => w.__spikeShotNode(info);
    });
    const query = new URLSearchParams({ auto: "1", n: process.env.SPIKE_N ?? "5" });
    if (process.env.SPIKE_ONLY) query.set("only", process.env.SPIKE_ONLY);
    if (process.env.SPIKE_DRAWS) query.set("draws", process.env.SPIKE_DRAWS);
    await page.goto(`${BASE}/spike/capture?${query}`);
    await page.waitForFunction(
      () => (window as unknown as { __spike?: { done: boolean } }).__spike?.done,
      null,
      {
        timeout: 900_000,
      },
    );
    const data = (await page.evaluate(() => (window as unknown as { __spike: unknown }).__spike)) as {
      results: Result[];
      env: Record<string, unknown>;
    };
    for (const r of data.results) {
      if (r.image) save(path.join(dir, `${r.name}-capture.jpg`), r.image);
      if (r.reference) save(path.join(dir, `${r.name}-reference.png`), r.reference);
      // capture and screenshot side by side, with the mark and base outlines, as the page shows them
      const pair = page.locator(`[data-fixture="${r.name}"]`);
      if (await pair.count()) await pair.screenshot({ path: path.join(dir, `${r.name}-pair.png`) });
    }
    writeFileSync(
      path.join(dir, "results.json"),
      JSON.stringify(
        {
          env: data.env,
          results: data.results.map((r) => ({
            ...r,
            image: null,
            reference: null,
            modes: r.modes.map((m) => ({ ...m, image: null })),
          })),
        },
        null,
        1,
      ),
    );
    console.log(`\n${name} ${browser.version()} — ${String(data.env.userAgent)}`);
    console.log(
      [
        "fixture".padEnd(20),
        "expect",
        "outcome".padEnd(9),
        "ok",
        "blank",
        "probe",
        "first",
        "warm95",
        "slice",
        "draw",
        "KB".padStart(4),
        "diff/mark",
        "notes",
      ].join(" | "),
    );
    for (const r of data.results) {
      const draw = Math.max(0, ...r.runs.map((x) => x.timing?.draw ?? 0));
      const notes = [
        r.reason,
        r.report?.unsupported,
        r.report?.fontsFellBack.length ? `fallback ${r.report.fontsFellBack.join(",")}` : null,
        r.report && Object.keys(r.report.flags).length ? JSON.stringify(r.report.flags) : null,
        r.report?.lastError,
        ...r.probes
          .filter((p) => p.state !== "ok" && p.state !== "outside")
          .map((p) => `${p.kind} ${p.state} ${p.detail}`),
        ...r.modes
          .filter((m) => !m.ok || (m.textMax ?? 0) > 3 || (m.boxMax ?? 0) > 3)
          .map((m) => `[${m.scaling}: text ${m.textMax}, box ${m.boxMax}${m.ok ? "" : " no picture"}]`),
      ].filter(Boolean);
      console.log(
        [
          r.name.padEnd(20),
          r.expect.padEnd(6),
          r.outcome.padEnd(9),
          r.outcomeOk ? "✓ " : "✗ ",
          (r.outcome === "stored" ? (r.nonBlank && r.markShows ? "no" : "YES") : "–").padEnd(5),
          String(r.probeMax ?? "–").padEnd(5),
          String(r.first ?? "–").padEnd(5),
          String(r.warmP95 ?? "–").padEnd(6),
          String(r.report?.maxSlice ?? "–").padEnd(5),
          `${draw || "–"}×${Math.max(0, ...r.runs.map((x) => x.timing?.draws ?? 0))}`.padEnd(6),
          String(r.outcome === "stored" && r.bytes ? Math.round(r.bytes / 1024) : "–").padStart(4),
          `${r.diff ?? "–"}/${r.diffMark ?? "–"}`.padEnd(9),
          notes.join("; "),
        ].join(" | "),
      );
    }
  } finally {
    await browser.close();
  }
}

try {
  if (!process.env.SPIKE_URL) {
    const vite = path.join(webRoot, "node_modules/.bin/vite");
    children.push(spawn(vite, ["--port", String(PORT), "--strictPort"], { cwd: webRoot, stdio: "ignore" }));
    await waitHttp(`${BASE}/`);
  }
  for (const engine of (process.env.SPIKE_ENGINES ?? "chromium,firefox,webkit").split(",")) {
    try {
      await runEngine(engine.trim());
    } catch (err) {
      console.log(`\n${engine}: FAILED — ${(err as Error).message.split("\n")[0]}`);
    }
  }
} finally {
  for (const c of children) c.kill();
}
