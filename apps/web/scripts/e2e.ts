/**
 * End-to-end check of the sharedoc web app with two (and more) browser contexts.
 *
 *   pnpm --filter @sharedoc/web e2e
 *       → starts the in-memory mock API (port 4848) and Vite (port 5199), runs, stops them.
 *   BASE_URL=http://localhost:5173 API_URL=http://localhost:4747 pnpm --filter @sharedoc/web e2e
 *       → runs against already running servers (e.g. the real API + `pnpm dev`).
 *
 * Env: BASE_URL (web app), API_URL (direct API, defaults to BASE_URL), CHROMIUM_PATH (optional
 * browser binary; otherwise Playwright's cached headless shell), HEADFUL=1, SLOWMO=ms,
 * E2E_ONLY=accounts (only the account flows, see e2e-accounts.ts) or a regex of step names (e.g. `^annotate:`
 * for the annotate tools, see e2e-annotate.ts; `^outline:` for the outline, see e2e-outline.ts), SCREENS_DIR (extra copy of the
 * account screenshots). Screenshots are written to apps/web/screenshots/.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type BrowserContext, type Frame, type Page } from "playwright-core";
import { runAccountFlows } from "./e2e-accounts";
import { runAnnotateFlows } from "./e2e-annotate";
import { runOutlineFlows } from "./e2e-outline";

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, "..");
const shots = path.join(webRoot, "screenshots");
mkdirSync(shots, { recursive: true });

let BASE_URL = process.env.BASE_URL?.replace(/\/$/, "");
let API_URL = process.env.API_URL?.replace(/\/$/, "");
const children: ChildProcess[] = [];

// ───────────────────────────── harness ─────────────────────────────

let passed = 0;
const failures: string[] = [];
class Abort extends Error {}
/** `accounts` = only the account flows; anything else = a regex of step names to run. */
const only = process.env.E2E_ONLY;
const onlyRe = only && only !== "accounts" ? new RegExp(only) : null;
async function step(name: string, fn: () => Promise<void>, opts: { critical?: boolean } = {}) {
  if (only === "accounts" && !name.startsWith("accounts:")) return;
  if (onlyRe && !onlyRe.test(name)) return;
  const t0 = Date.now();
  try {
    await fn();
    passed++;
    console.log(`  \x1b[32m✓\x1b[0m ${name} \x1b[2m(${Date.now() - t0} ms)\x1b[0m`);
  } catch (err) {
    failures.push(name);
    console.log(
      `  \x1b[31m✗ ${name}\x1b[0m\n    ${(err as Error).message.split("\n").slice(0, 6).join("\n    ")}`,
    );
    if (opts.critical) throw new Abort(`critical step failed: ${name}`);
  }
}
function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => Promise<T> | T, msg: string, timeout = 8000): Promise<NonNullable<T>> {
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

async function waitHttp(url: string, timeout = 30_000) {
  await until(async () => (await fetch(url).catch(() => null))?.ok, `waiting for ${url}`, timeout);
}

async function startLocalStack() {
  const mockPort = 4848;
  const webPort = 5199;
  const env = {
    ...process.env,
    MOCK_PORT: String(mockPort),
    PUBLIC_PORT: String(webPort),
    SHAREDOC_API_URL: `http://localhost:${mockPort}`,
  };
  const tsx = path.join(webRoot, "node_modules/.bin/tsx");
  const vite = path.join(webRoot, "node_modules/.bin/vite");
  children.push(spawn(tsx, ["scripts/mock-server.ts"], { cwd: webRoot, env, stdio: "ignore" }));
  children.push(
    spawn(vite, ["--port", String(webPort), "--strictPort"], { cwd: webRoot, env, stdio: "ignore" }),
  );
  BASE_URL = `http://localhost:${webPort}`;
  API_URL = `http://localhost:${mockPort}`;
  await waitHttp(`${API_URL}/api/health`);
  await waitHttp(`${BASE_URL}/`);
}

function stopLocalStack() {
  for (const c of children) c.kill("SIGTERM");
}

// ───────────────────────────── page helpers ─────────────────────────────

async function docFrame(page: Page): Promise<Frame> {
  return until(
    async () => {
      const handle = await page.$('[data-testid="doc-frame"]');
      const f = await handle?.contentFrame();
      if (!f) return null;
      // wait until the bridge is live (it injects its style element)
      const ok = await f.evaluate(() => !!document.querySelector("style[data-sharedoc]")).catch(() => false);
      return ok ? f : null;
      // generous: a cold Vite dev server compiles the viewer on first use
    },
    "document iframe with bridge",
    20_000,
  );
}

/** Select `text` inside the iframe by building a DOM range (like a user drag). */
async function selectText(frame: Frame, text: string) {
  const ok = await frame.evaluate((needle) => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let n: Node | null;
    while ((n = walker.nextNode())) {
      const i = (n.nodeValue ?? "").indexOf(needle);
      if (i >= 0) {
        const r = document.createRange();
        r.setStart(n, i);
        r.setEnd(n, i + needle.length);
        (n.parentElement as HTMLElement).scrollIntoView({ block: "center" });
        const sel = getSelection()!;
        sel.removeAllRanges();
        sel.addRange(r);
        return true;
      }
    }
    return false;
  }, text);
  assert(ok, `text not found in document: ${text}`);
}

async function scrollY(frame: Frame) {
  return frame.evaluate(() => Math.round(window.scrollY));
}

async function threadByText(page: Page, text: string) {
  return page.locator('[data-testid="thread"]', { hasText: text });
}

/** Longer than nothing, shorter than the frame's stall notice (15 s): it must stay away. */
const STALL_WAIT_MS = 1500;

async function nameDialog(page: Page, name: string) {
  const dialog = page.getByRole("dialog", { name: /what should we call you/i });
  await dialog.waitFor({ state: "visible", timeout: 5000 });
  await dialog.getByLabel("Display name").fill(name);
  await dialog.getByRole("button", { name: "Continue" }).click();
  await dialog.waitFor({ state: "hidden" });
}

async function shot(page: Page, name: string, opts: { fullPage?: boolean } = {}) {
  await sleep(250);
  await page.screenshot({ path: path.join(shots, `${name}.png`), fullPage: opts.fullPage ?? false });
}

const fixture = (name: string) => readFileSync(path.join(here, "fixtures", name));

/** The bridge's overlay lives in a closed shadow root; tests open it (see `newContext`) to inspect it. */
async function overlayCount(frame: Frame, selector: string) {
  return frame.evaluate(
    (sel) => document.querySelector("sharedoc-layer")?.shadowRoot?.querySelectorAll(sel).length ?? -1,
    selector,
  );
}
async function highlightSize(frame: Frame, name: string) {
  return frame.evaluate((n) => CSS.highlights.get(n)?.size ?? 0, name);
}

/** Presence messages each page sends, to check the client-side throttle against the server's limit. */
const presenceSent = new Map<Page, number[]>();
function maxPresencePerSecond() {
  let max = 0;
  for (const times of presenceSent.values()) {
    for (let i = 0, j = 0; i < times.length; i++) {
      while (times[i]! - times[j]! >= 1000) j++;
      max = Math.max(max, i - j + 1);
    }
  }
  return max;
}

/** A small HTML document with an inline script (counter), a fetch() that the CSP must block, and a quote to comment on. */
function cspProbeHtml(apiUrl: string) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>CSP probe</title>
<style>body{font:16px/1.6 system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem}</style></head>
<body>
<h1>CSP probe</h1>
<p id="quote">Inline scripts keep working under the document security policy.</p>
<p><button id="counter" type="button">Count: 0</button></p>
<p id="fetch-result">fetch: pending</p>
<p>Some more text so that a remote cursor has room to move around in this document.</p>
<script>
  var n = 0;
  document.getElementById("counter").addEventListener("click", function () {
    n++;
    this.textContent = "Count: " + n;
  });
  document.addEventListener("securitypolicyviolation", function (e) {
    document.body.setAttribute("data-violation", e.violatedDirective);
  });
  fetch(${JSON.stringify(`${apiUrl}/api/health`)}).then(
    function () { document.getElementById("fetch-result").textContent = "fetch: allowed"; },
    function () { document.getElementById("fetch-result").textContent = "fetch: blocked"; }
  );
</script>
</body></html>`;
}

/** Publish `files` through the API; returns the id and edit token. */
async function createDoc(files: { path: string; content: string }[], title = "probe") {
  const res = await fetch(`${API_URL}/api/docs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title, files }),
  });
  if (!res.ok) throw new Error(`create status ${res.status}: ${await res.text()}`);
  const body = (await res.json()) as { id: string; editToken: string };
  return { id: body.id, editToken: body.editToken };
}

/** A page whose markup fooled the old regex-based bridge injection, plus the fetch() probe. */
function hostileHtml(apiUrl: string, shape: "attr" | "comment") {
  const head =
    shape === "attr"
      ? `<!doctype html><html><head data-x="a>b"><title>Hostile attr</title>`
      : `<!-- a comment with <head> in it --><!doctype html><html><head><title>Hostile comment</title>`;
  return `${head}</head><body><h1>Hostile markup</h1><p id="fetch-result">fetch: pending</p>
<script>
  fetch(${JSON.stringify(`${apiUrl}/api/health`)}).then(
    function () { document.getElementById("fetch-result").textContent = "fetch: allowed"; },
    function () { document.getElementById("fetch-result").textContent = "fetch: blocked"; }
  );
</script></body></html>`;
}

/** What the document can learn about where it is shown. */
async function frameLocation(frame: Frame) {
  return frame.evaluate(() => ({
    baseURI: document.baseURI,
    href: location.href,
    referrer: document.referrer,
    url: document.URL,
  }));
}

// ───────────────────────────── the run ─────────────────────────────

async function main() {
  if (!BASE_URL) {
    console.log("Starting mock API + Vite …");
    await startLocalStack();
  }
  API_URL ??= BASE_URL!;
  console.log(`BASE_URL=${BASE_URL} API_URL=${API_URL}`);

  const browser: Browser = await chromium.launch({
    headless: !process.env.HEADFUL,
    slowMo: Number(process.env.SLOWMO ?? 0),
    executablePath: process.env.CHROMIUM_PATH || undefined,
  });
  const consoleErrors: string[] = [];
  const newContext = async (opts: Parameters<Browser["newContext"]>[0] = {}) => {
    const ctx = await browser.newContext({
      viewport: { width: 1360, height: 860 },
      colorScheme: "light",
      ...opts,
    });
    await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE_URL }).catch(() => {});
    // Test-only: make the bridge's closed shadow root inspectable (runs in every frame, before page scripts).
    await ctx.addInitScript(() => {
      const attach = Element.prototype.attachShadow;
      Element.prototype.attachShadow = function (init: ShadowRootInit) {
        return attach.call(this, { ...init, mode: "open" });
      };
    });
    ctx.on("page", (p) => watch(p));
    return ctx;
  };
  const watch = (p: Page) => {
    const times: number[] = [];
    presenceSent.set(p, times);
    p.on("websocket", (ws) =>
      ws.on("framesent", (f) => {
        if (typeof f.payload === "string" && f.payload.startsWith('{"type":"presence"'))
          times.push(Date.now());
      }),
    );
    p.on("pageerror", (e) =>
      consoleErrors.push(
        `[pageerror] ${p.url()}: ${e.message}\n      ${(e.stack ?? "").split("\n").slice(1, 3).join(" | ")}`,
      ),
    );
    p.on("console", (m) => {
      // CSP reports from the CSP probe document are expected
      if (
        m.type() === "error" &&
        !/WebSocket|ERR_CONNECTION|Failed to load resource|Content Security Policy|Ignored call to/.test(
          m.text(),
        )
      ) {
        consoleErrors.push(`[console] ${m.text()}`);
      }
    });
  };

  const [alice, bob]: BrowserContext[] = await Promise.all([newContext(), newContext()]);
  const [A, B] = await Promise.all([alice!.newPage(), bob!.newPage()]);
  let docUrl = "";
  let docId = "";

  try {
    await step(
      "landing page renders",
      async () => {
        await A.goto(`${BASE_URL}/`);
        await A.getByRole("heading", { name: /your agent writes the plan/i }).waitFor();
        await shot(A, "01-landing");
        await A.emulateMedia({ colorScheme: "dark" });
        await shot(A, "01-landing-dark");
        await A.emulateMedia({ colorScheme: "light" });
      },
      { critical: true },
    );

    await step("policy violations from a 422 are listed", async () => {
      await A.getByTestId("file-input").setInputFiles({
        name: "index.html",
        mimeType: "text/html",
        buffer: fixture("policy-bad.html"),
      });
      await A.getByTestId("publish").click();
      const err = A.getByTestId("upload-error");
      await err.waitFor();
      const text = await err.innerText();
      assert(/external-script/.test(text) && /form/.test(text), `expected policy issues, got: ${text}`);
      await shot(A, "02-upload-policy-error");
      await A.getByRole("button", { name: "Remove index.html" }).click();
    });

    await step(
      "a file name with characters that cannot be used is refused when picked, saying which",
      async () => {
        await A.getByTestId("file-input").setInputFiles([
          { name: "Plan #2.html", mimeType: "text/html", buffer: fixture("plan.html") },
          {
            name: "Dashboard-Integration ADRs(1).html",
            mimeType: "text/html",
            buffer: fixture("notes.html"),
          },
        ]);
        const err = A.getByTestId("upload-error");
        await err.waitFor();
        const text = await err.innerText();
        assert(
          /File not added/.test(text) && /path-characters/.test(text) && /cannot be used: #/.test(text),
          `expected the refused name, got: ${text}`,
        );
        await A.getByRole("button", { name: "Remove Dashboard-Integration ADRs(1).html" }).waitFor();
        await shot(A, "02-upload-name-error");
        await A.getByRole("button", { name: "Remove Dashboard-Integration ADRs(1).html" }).click();
      },
    );

    await step(
      "upload two pages from the landing page → receipt",
      async () => {
        await A.getByTestId("file-input").setInputFiles([
          { name: "index.html", mimeType: "text/html", buffer: fixture("plan.html") },
          { name: "notes.html", mimeType: "text/html", buffer: fixture("notes.html") },
        ]);
        await A.getByLabel(/^Title/).fill("Q1 Launch Plan");
        await A.getByTestId("publish").click();
        await A.getByTestId("receipt").waitFor();
        docUrl = await A.getByTestId("receipt-url").inputValue();
        const token = await A.getByTestId("receipt-token").inputValue();
        assert(/\/d\/[a-z0-9]+$/.test(docUrl), `bad share url ${docUrl}`);
        assert(token.startsWith("sde_"), `bad edit token ${token}`);
        const editUrl = await A.getByTestId("receipt-edit-url").inputValue();
        assert(editUrl === `${docUrl}/edit#${token}`, `bad edit url ${editUrl}`);
        docId = docUrl.split("/d/")[1]!;
        docUrl = `${BASE_URL}/d/${docId}`; // the receipt URL uses the server's PUBLIC_URL
        await shot(A, "03-upload-receipt");
        await A.getByTestId("open-doc").click();
        await A.waitForURL(`**/d/${docId}`);
        await docFrame(A);
      },
      { critical: true },
    );

    await step(
      "second user opens the doc; presence shows both",
      async () => {
        await B.goto(docUrl);
        await docFrame(B);
        await until(async () => (await A.getByTestId("peer-avatar").count()) === 1, "Alice sees one peer");
        await until(async () => (await B.getByTestId("peer-avatar").count()) === 1, "Bob sees one peer");
      },
      { critical: true },
    );

    await step(
      "edit link: another browser becomes owner; Share offers read-only and edit links",
      async () => {
        const token = await A.evaluate(
          (id) =>
            (
              JSON.parse(localStorage.getItem("sharedoc:docs") ?? "[]") as { id: string; editToken: string }[]
            ).find((d) => d.id === id)?.editToken,
          docId,
        );
        assert(token, "uploader has no edit token");
        const ctx = await newContext();
        try {
          const P = await ctx.newPage();
          // A wrong token: read-only, says so, stores nothing.
          await P.goto(`${docUrl}/edit#sde_${"x".repeat(40)}`);
          await docFrame(P);
          await P.getByText("This edit link is not valid").waitFor();
          assert(
            (await P.evaluate(() => localStorage.getItem("sharedoc:docs"))) === null,
            "bad token stored",
          );
          assert(!(await P.getByTestId("owner-delete").count()), "owner items for a bad token");

          await P.goto(`${docUrl}/edit#${token}`);
          await docFrame(P);
          await P.getByText("Edit link opened").waitFor();
          assert(P.url() === `${docUrl}/edit#${token}`, `address bar changed: ${P.url()}`);
          await P.getByTestId("share").click();
          await P.getByTestId("share-read").waitFor();
          await shot(P, "03b-share-menu-owner");
          await P.getByTestId("share-edit").click();
          const copied = await until(
            () => P.evaluate(() => navigator.clipboard.readText()).catch(() => ""),
            "edit link copied",
          );
          assert(copied === `${docUrl}/edit#${token}`, `copied ${copied}`);
          // reopen only once the menu has closed (a click while it closes toggles it shut again)
          await P.getByTestId("share-read").waitFor({ state: "hidden" });
          await P.getByTestId("share").click();
          await P.getByTestId("share-read").click();
          await until(
            async () => (await P.evaluate(() => navigator.clipboard.readText())) === docUrl,
            "read-only link copied",
          );
          // Owner features are on; in-app navigation keeps the edit link in the address bar.
          await P.getByTestId("more-menu").click();
          await P.getByTestId("owner-delete").waitFor();
          await P.keyboard.press("Escape");
          await P.getByTestId("page-switcher").click();
          await P.getByRole("menuitem", { name: /notes/i }).click();
          await until(() => P.url().includes(`/d/${docId}/edit?page=`), `edit path lost: ${P.url()}`);
          assert(P.url().endsWith(`#${token}`), `token fragment lost: ${P.url()}`);
        } finally {
          await ctx.close();
        }
        // A reviewer without the token keeps the plain Share button.
        assert(!(await B.getByTestId("share-read").count()), "reviewer sees the share menu");
      },
    );

    await step("text selection → Comment → name dialog → thread (live for the other user)", async () => {
      const f = await docFrame(A);
      await selectText(f, "reduce time-to-first-value for new teams");
      await A.getByTestId("selection-comment").waitFor();
      await shot(A, "04a-selection-comment-button");
      await A.getByTestId("selection-comment").click();
      const composer = A.getByTestId("new-thread-composer");
      await composer.waitFor();
      await composer
        .locator("textarea")
        .fill("Is **one hour** realistic? See https://example.com/benchmarks for `p50` numbers.");
      await shot(A, "04b-new-thread-composer");
      await composer.locator("textarea").press("Control+Enter");
      await A.getByRole("dialog", { name: /what should we call you/i }).waitFor();
      await shot(A, "04c-name-dialog");
      await nameDialog(A, "Alice");
      await (await threadByText(A, "realistic")).waitFor();
      await (await threadByText(B, "realistic")).waitFor({ timeout: 5000 });
      const html = await (await threadByText(B, "realistic")).innerHTML();
      assert(
        html.includes("<strong>one hour</strong>") &&
          html.includes("<code>p50</code>") &&
          html.includes('href="https://example.com/benchmarks"'),
        "markdown rendering",
      );
    });

    await step("element pick mode → element comment", async () => {
      await A.getByTestId("tool-select").click();
      const f = await docFrame(A);
      await f.locator("table").scrollIntoViewIfNeeded();
      await f.locator("table tbody tr").nth(1).hover();
      await shot(A, "04d-pick-mode-hover");
      await f.locator("table tbody tr").nth(1).click();
      const composer = A.getByTestId("new-thread-composer");
      await composer.waitFor();
      assert(
        /<t[rd]>/.test(await composer.innerText()),
        `element descriptor shown in composer: ${await composer.innerText()}`,
      );
      await composer.locator("textarea").fill("Team price feels low next to Business.");
      await composer.getByTestId("composer-submit").click();
      await (await threadByText(B, "Team price feels low")).waitFor();
      await shot(A, "04e-element-comment");
      // clicking while picking must not have triggered the demo button / links
    });

    await step("picking does not trigger the document's own handlers", async () => {
      await A.getByTestId("tool-select").click();
      const f = await docFrame(A);
      await f.locator("button.demo").scrollIntoViewIfNeeded();
      await f.locator("button.demo").click();
      await A.getByTestId("new-thread-composer").locator("textarea").press("Escape");
      await A.getByTestId("new-thread-composer").waitFor({ state: "hidden" });
      const label = await f.locator("button.demo").innerText();
      assert(label === "Interactive demo button", `demo button was clicked while picking: ${label}`);
      await f.locator("button.demo").click();
      assert((await f.locator("button.demo").innerText()).startsWith("Clicked"), "normal clicks still work");
    });

    await step("reply + reaction from Bob appear live for Alice", async () => {
      const thread = await threadByText(B, "realistic");
      await thread.getByTestId("reply-button").click();
      await thread
        .getByTestId("reply-composer")
        .locator("textarea")
        .fill("Probably for teams under 10 people.");
      await thread.getByTestId("reply-composer").locator("textarea").press("Control+Enter");
      await nameDialog(B, "Bob");
      await (await threadByText(A, "Probably for teams under 10")).waitFor();
      await thread.getByTestId("comment").first().hover();
      await thread.getByTestId("add-reaction").first().click();
      await B.getByRole("button", { name: "👍" }).click();
      const chip = (await threadByText(A, "realistic")).getByTestId("reaction-chip").first();
      await chip.waitFor();
      assert((await chip.innerText()).includes("1"), "reaction count");
    });

    await step("agent comment via the API appears live with an agent badge", async () => {
      const res = await fetch(`${API_URL}/api/docs/${docId}/comments`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          body: "Agent here: pricing table updated in the next version.",
          author: { name: "planner-bot", kind: "agent", id: "agent-planner-0001" },
          anchor: { type: "text", exact: "Pricing stays unchanged for existing customers" },
        }),
      });
      if (res.status !== 201) throw new Error(`API comment status ${res.status}: ${await res.text()}`);
      const t = await threadByText(A, "Agent here");
      await t.waitFor();
      assert((await t.innerText()).toLowerCase().includes("agent"), "agent badge");
    });

    await step("other user's cursor and selection are visible", async () => {
      const fb = await docFrame(B);
      await selectText(fb, "Cut setup steps from 11 to 4.");
      const box = await B.locator('[data-testid="doc-frame"]').boundingBox();
      assert(box, "frame box");
      await B.mouse.move(box.x + 260, box.y + 300);
      await B.mouse.move(box.x + 300, box.y + 320, { steps: 5 });
      const fa = await docFrame(A);
      await fa.evaluate(() => {
        const li = [...document.querySelectorAll("li")].find((x) =>
          x.textContent?.includes("Cut setup steps"),
        );
        li?.scrollIntoView({ block: "center" });
      });
      await sleep(600);
      await shot(A, "04f-two-users-presence");
    });

    await step("cursors toggle hides other people's cursors (not their selections)", async () => {
      const cursorShown = (f: Frame) =>
        f.evaluate(() =>
          [
            ...(document
              .querySelector("sharedoc-layer")
              ?.shadowRoot?.querySelectorAll<HTMLElement>(".cursor") ?? []),
          ].some((c) => c.style.opacity === "1"),
        );
      const moveBob = async () => {
        const box = await B.locator('[data-testid="doc-frame"]').boundingBox();
        assert(box, "frame box");
        await B.mouse.move(box.x + 240, box.y + 280);
        await B.mouse.move(box.x + 310, box.y + 330, { steps: 5 });
      };
      const toggle = A.getByTestId("cursors-toggle");
      let fa = await docFrame(A);
      assert((await toggle.getAttribute("aria-pressed")) === "true", "cursors are shown by default");
      await moveBob();
      await until(() => cursorShown(fa), "Bob's cursor is drawn before hiding");
      await toggle.click();
      await until(async () => !(await cursorShown(fa)), "Bob's cursor is hidden");
      assert((await highlightSize(fa, "sd-peer-0")) > 0, "Bob's selection stays visible");
      await shot(A, "04g-cursors-hidden");

      await A.reload();
      fa = await docFrame(A);
      assert((await toggle.getAttribute("aria-pressed")) === "false", "the choice is remembered");
      await until(async () => (await highlightSize(fa, "sd-peer-0")) > 0, "Bob's selection after reload");
      await moveBob();
      await sleep(800);
      assert(!(await cursorShown(fa)), "Bob's cursor stays hidden after reload");

      await toggle.click();
      await until(async () => (await toggle.getAttribute("aria-pressed")) === "true", "toggle is on again");
      await moveBob();
      await until(() => cursorShown(fa), "Bob's cursor is drawn again");
    });

    await step("viewer with comments — light & dark", async () => {
      await (await threadByText(A, "realistic")).getByTestId("thread-anchor").click();
      await sleep(500);
      await shot(A, "05-viewer-light");
      await A.emulateMedia({ colorScheme: "dark" });
      await sleep(400);
      await shot(A, "06-viewer-dark");
      await A.emulateMedia({ colorScheme: "light" });
    });

    await step("resolve in one browser → moves to Resolved in the other", async () => {
      const t = await threadByText(B, "Team price feels low");
      await t.getByTestId("resolve").click();
      await until(
        async () => (await (await threadByText(A, "Team price feels low")).count()) === 0,
        "thread leaves the Open filter",
      );
      await A.getByRole("tab", { name: /Resolved/ }).click();
      await (await threadByText(A, "Team price feels low")).waitFor();
      await A.getByRole("tab", { name: /Open/ }).click();
    });

    await step("highlights follow the sidebar tab; closed sidebar → open threads only", async () => {
      const f = await docFrame(A);
      const openCard = await threadByText(A, "realistic"); // open text thread
      const card = await threadByText(A, "Team price feels low"); // resolved element thread
      const openHighlights = async () =>
        (await highlightSize(f, "sd-c")) + (await highlightSize(f, "sd-c-active"));
      const tab = (name: RegExp) => A.getByRole("tab", { name });

      // the selected (active) open thread is hidden on Resolved too
      await openCard.getByTestId("thread-anchor").click();
      await until(async () => (await highlightSize(f, "sd-c-active")) > 0, "open text thread active");
      await tab(/Resolved/).click();
      await until(async () => (await openHighlights()) === 0, "open text highlights hidden on Resolved");

      const id = (await card.getAttribute("id"))!.replace(/^thread-/, "");
      const pin = `.pin[data-id="${id}"]`;
      await card.getByTestId("thread-anchor").click(); // scrolls the resolved element on screen
      await until(async () => (await overlayCount(f, pin)) === 1, "resolved pin shown on the Resolved tab");
      assert((await openHighlights()) === 0, "open text highlights stay hidden on Resolved");
      await shot(A, "05b-resolved-tab-highlights");
      await tab(/Open/).click();
      await until(async () => (await overlayCount(f, pin)) === 0, "resolved pin hidden on the Open tab");
      await until(async () => (await openHighlights()) > 0, "open text highlights shown on Open");
      await tab(/All/).click();
      await until(async () => (await overlayCount(f, pin)) === 1, "resolved pin shown on the All tab");
      await until(async () => (await openHighlights()) > 0, "open text highlights shown on All");

      // sidebar closed (Resolved tab remembered): only open threads
      await tab(/Resolved/).click();
      await A.getByTestId("sidebar-toggle").click();
      await until(
        async () => (await overlayCount(f, pin)) === 0,
        "resolved pin hidden with the sidebar closed",
      );
      await until(async () => (await openHighlights()) > 0, "open highlights shown with the sidebar closed");
      await shot(A, "05c-sidebar-closed-highlights");

      // clicking an open highlight reopens the sidebar on All, showing its card
      const at = await f.evaluate((needle) => {
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let n: Node | null;
        while ((n = walker.nextNode())) {
          const i = (n.nodeValue ?? "").indexOf(needle);
          if (i < 0) continue;
          (n.parentElement as HTMLElement).scrollIntoView({ block: "center" });
          const r = document.createRange();
          r.setStart(n, i);
          r.setEnd(n, i + needle.length);
          const b = r.getClientRects()[0]!;
          return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
        }
        return null;
      }, "reduce time-to-first-value for new teams");
      assert(at, "open thread's text found");
      await sleep(300); // let the bridge redraw after scrolling
      const box = (await A.locator('[data-testid="doc-frame"]').boundingBox())!;
      await A.mouse.click(box.x + at.x, box.y + at.y);
      await until(async () => (await tab(/All/).getAttribute("data-state")) === "active", "sidebar on All");
      await openCard.waitFor();
      await tab(/Open/).click();
    });

    await step("follow: Alice follows Bob and mirrors his scroll", async () => {
      const [fa, fb] = await Promise.all([docFrame(A), docFrame(B)]);
      await Promise.all([fb.evaluate(() => window.scrollTo(0, 0)), fa.evaluate(() => window.scrollTo(0, 0))]);
      await A.getByTestId("peer-avatar").first().click();
      await A.getByTestId("follow-peer").click();
      await A.getByTestId("follow-banner").waitFor();
      const [before, box] = await Promise.all([
        scrollY(fa),
        B.locator('[data-testid="doc-frame"]').boundingBox(),
      ]);
      await B.mouse.move(box!.x + 300, box!.y + 300);
      for (let i = 0; i < 6; i++) {
        await B.mouse.wheel(0, 250);
        await sleep(60);
      }
      const target = await until(async () => {
        const y = await scrollY(fb);
        return y > 600 ? y : null;
      }, "Bob scrolled");
      await until(
        async () => Math.abs((await scrollY(fa)) - target) < 120 && (await scrollY(fa)) !== before,
        `Alice follows to ~${target}`,
      );
      await shot(A, "07-follow-mode");
    });

    await step("user scroll breaks follow", async () => {
      const box = await A.locator('[data-testid="doc-frame"]').boundingBox();
      await A.mouse.move(box!.x + 300, box!.y + 300);
      await A.mouse.wheel(0, -200);
      await A.getByTestId("follow-banner").waitFor({ state: "hidden" });
    });

    await step("bring everyone to me: Bob follows Alice's view", async () => {
      const [fa, fb] = await Promise.all([docFrame(A), docFrame(B)]);
      await fb.evaluate(() => window.scrollTo(0, 0));
      await sleep(200);
      await fa.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await sleep(300);
      const target = await scrollY(fa);
      assert(target > 400, "Alice scrolled down");
      await A.getByTestId("summon").click();
      await B.getByText(/brought you to their view/).waitFor();
      await until(
        async () => Math.abs((await scrollY(fb)) - target) < 150,
        `Bob's iframe follows to ~${target} (is ${await scrollY(fb)})`,
      );
      await B.getByTestId("follow-banner").waitFor();
      await shot(B, "08-summoned");
      await B.getByTestId("follow-stop").click();
    });

    await step("presence is throttled well below the server's 60 msg/s limit", async () => {
      // a burst of cursor moves + scrolling (far more input events than presence messages allowed)
      const box = await B.locator('[data-testid="doc-frame"]').boundingBox();
      for (let i = 0; i < 4; i++) {
        await B.mouse.move(box!.x + 100, box!.y + 100);
        await B.mouse.move(box!.x + 500, box!.y + 500, { steps: 80 });
        await B.mouse.wheel(0, i % 2 ? -300 : 300);
      }
      await sleep(300);
      const max = maxPresencePerSecond();
      assert(max > 0, "presence messages were sent");
      assert(max <= 20, `at most 20 presence messages per second per tab (saw ${max})`);
      const res = await fetch(`${API_URL}/api/health`);
      if (!res.ok) throw new Error(`health status ${res.status}`);
      const health = (await res.json()) as { droppedMessages?: number };
      assert(!health.droppedMessages, `the mock dropped ${health.droppedMessages} rate-limited messages`);
      console.log(`    max presence messages in any 1 s window: ${max}`);
    });

    await step("multi-page: link in the document navigates to the other page", async () => {
      const fa = await docFrame(A);
      await fa.evaluate(() => window.scrollTo(0, 0));
      await fa.getByText("Research notes").click();
      await A.waitForURL(/page=notes\.html/);
      const f2 = await docFrame(A);
      await f2.getByText("Twelve interviews").waitFor();
      // B sees A on another page (badge) and no cursor; the comment groups show "Other pages"
      await until(
        async () =>
          (await B.locator('[data-testid="peer-avatar"][aria-label*="on Research notes"]').count()) === 1,
        "page indicator on Bob's avatar for Alice",
      );
      await A.getByText("Other pages").waitFor();
      await shot(A, "09-other-page");
      await A.goBack();
      await docFrame(A);
    });

    await step("new version → live toast + refresh", async () => {
      const token = await A.evaluate(
        () => JSON.parse(localStorage.getItem("sharedoc:docs") ?? "[]")[0]?.editToken as string,
      );
      const html = fixture("plan.html")
        .toString()
        .replace("Week 1–2 design sprint", "Week 1 design sprint (shortened)");
      const res = await fetch(`${API_URL}/api/docs/${docId}`, {
        method: "PUT",
        headers: { "content-type": "application/json", "x-sharedoc-edit-token": token },
        body: JSON.stringify({
          files: [
            { path: "index.html", content: html },
            { path: "notes.html", content: fixture("notes.html").toString() },
          ],
        }),
      });
      assert(res.ok, `PUT status ${res.status}`);
      await B.getByText(/version 2|v2/i)
        .first()
        .waitFor();
      await until(
        async () => (await (await docFrame(B)).locator("body").innerText()).includes("shortened"),
        "Bob's document refreshed to v2",
      );
    });
    await step("narrow desktop: header fits with version + page switchers and peers", async () => {
      await A.setViewportSize({ width: 680, height: 860 });
      await sleep(300);
      const overflow = await A.getByTestId("top-bar").evaluate((h) => h.scrollWidth - h.clientWidth);
      assert(overflow <= 0, `header overflows by ${overflow}px`);
      await shot(A, "09b-narrow-header");
      await A.setViewportSize({ width: 1360, height: 860 });
    });

    await step("version switcher → old version is read-only", async () => {
      await B.getByTestId("version-switcher").click();
      await B.getByRole("menuitemradio", { name: /Version 1/ }).click();
      await B.getByTestId("old-version-banner").waitFor();
      const f = await docFrame(B);
      await until(
        async () => !(await f.locator("body").innerText()).includes("shortened"),
        "v1 content shown",
      );
      assert((await B.getByTestId("annotate-toolbar").count()) === 0, "no annotate tools on old versions");
      await shot(B, "14-old-version");
      await B.getByRole("button", { name: "View latest" }).click();
      await B.getByTestId("old-version-banner").waitFor({ state: "hidden" });
    });

    await step("hold Alt to pick an element", async () => {
      const f = await docFrame(A);
      await f.locator("h2", { hasText: "Timeline" }).scrollIntoViewIfNeeded();
      await A.getByTestId("doc-title").click();
      await A.keyboard.down("Alt");
      await until(
        async () => (await A.getByTestId("tool-select").getAttribute("aria-pressed")) === "true",
        "pick mode while Alt is held",
      );
      await f.locator("h2", { hasText: "Timeline" }).click();
      await A.keyboard.up("Alt");
      const composer = A.getByTestId("new-thread-composer");
      await composer.waitFor();
      assert((await composer.innerText()).includes("<h2>"), "h2 picked");
      await composer.locator("textarea").press("Escape");
      await composer.waitFor({ state: "hidden" });
    });

    await step("H1: hostile <head> markup cannot displace the bridge or the CSP", async () => {
      for (const shape of ["attr", "comment"] as const) {
        const { id } = await createDoc([{ path: "index.html", content: hostileHtml(API_URL!, shape) }]);
        const P = await alice!.newPage();
        try {
          await P.goto(`${BASE_URL}/d/${id}`);
          const f = await docFrame(P); // the bridge started (its style is in the document) …
          const head = await f.evaluate(() => {
            const first = document.head.firstElementChild;
            const bridge = document.querySelector("script[data-sharedoc]");
            return {
              first: first?.getAttribute("http-equiv") ?? first?.tagName,
              bridgeRightAfter: !!bridge && bridge.previousElementSibling === first,
            };
          });
          assert(head.first?.toLowerCase() === "content-security-policy", `${shape}: CSP meta first`);
          assert(head.bridgeRightAfter, `${shape}: bridge right after the CSP meta`);
          await until(
            async () => (await f.locator("#fetch-result").innerText()) === "fetch: blocked",
            `${shape}: fetch() stays blocked`,
          );
          await P.getByTestId("doc-title").waitFor(); // … and reported ready to the app
        } finally {
          await P.close();
        }
      }
    });

    await step("M7: follow works on a page with a sticky header", async () => {
      const filler = Array.from(
        { length: 60 },
        (_, i) => `<p>Paragraph ${i + 1}: some text so that the page is long enough to scroll.</p>`,
      ).join("\n");
      const [{ id }, A2, B2] = await Promise.all([
        createDoc([
          {
            path: "index.html",
            content: `<!doctype html><html><head><title>Sticky</title><style>body{margin:0;font:16px/1.6 system-ui}
header{position:sticky;top:0;height:90px;background:#eef;display:flex;align-items:center;padding:0 1rem}
main{padding:1rem}</style></head><body><header><strong>Sticky header</strong></header><main>${filler}</main></body></html>`,
          },
        ]),
        alice!.newPage(),
        bob!.newPage(),
      ]);
      try {
        await Promise.all([A2.goto(`${BASE_URL}/d/${id}`), B2.goto(`${BASE_URL}/d/${id}`)]);
        const [fa, fb] = await Promise.all([docFrame(A2), docFrame(B2)]);
        await until(async () => (await B2.getByTestId("peer-avatar").count()) === 1, "Bob sees Alice");
        await B2.getByTestId("peer-avatar").first().click();
        await B2.getByTestId("follow-peer").click();
        await B2.getByTestId("follow-banner").waitFor();
        for (const target of [900, 1700, 400]) {
          await fa.evaluate((y) => window.scrollTo(0, y), target);
          await until(
            async () => Math.abs((await scrollY(fb)) - (await scrollY(fa))) < 60,
            `Bob follows Alice to ~${target} (Bob at ${await scrollY(fb)})`,
          );
        }
        await shot(B2, "18-follow-sticky-header");
      } finally {
        await Promise.all([A2.close(), B2.close()]);
      }
    });

    await step("M8: no follow cycles; Back stops following", async () => {
      await A.getByTestId("peer-avatar").first().click();
      await A.getByTestId("follow-peer").click();
      await A.getByTestId("follow-banner").waitFor();
      // Bob tries to follow Alice, who follows him
      await until(
        async () => (await B.locator('[data-testid="peer-avatar"]').count()) === 1,
        "Bob sees Alice",
      );
      await B.getByTestId("peer-avatar").first().click();
      await B.getByTestId("follow-peer").click();
      await B.getByText(/is following you/).waitFor();
      assert((await B.getByTestId("follow-banner").count()) === 0, "Bob does not follow back");
      // Alice presses Back: she is moving on her own
      await A.evaluate(() => history.pushState(null, "", location.href));
      await A.goBack();
      await A.getByTestId("follow-banner").waitFor({ state: "hidden" });
    });

    await step("M1: external links open only from a real click; a script needs confirmation", async () => {
      const A2 = await alice!.newPage();
      try {
        await A2.goto(docUrl);
        const f = await docFrame(A2);
        const popup = alice!.waitForEvent("page", { timeout: 8000 });
        await f.getByText("External spec").click();
        const opened = await popup;
        await opened.waitForLoadState("domcontentloaded").catch(() => {});
        console.log(`    opened from a real click: ${opened.url()}`);
        await opened.close();
        // a document script impersonating the bridge (it can read the channel token), with no user
        // activation: on a timer, after the transient activation window (5 s) of anything the test
        // harness did (Playwright's evaluate() and navigation count as gestures)
        const { id: rogueId } = await createDoc([
          {
            path: "index.html",
            content: `<!doctype html><title>Rogue</title><p>Rogue document</p><script>
setTimeout(function () {
  var src = document.querySelector("script[data-sharedoc]").textContent;
  var token = /"token":"([0-9a-f]+)"/.exec(src)[1];
  for (var i = 0; i < 5; i++)
    parent.postMessage({ __sd: token, type: "openExternal", data: { url: "https://example.org/x" } }, "*");
}, 6500);
</script>`,
          },
        ]);
        await A2.close();
        // a fresh tab that was never clicked (Chromium keeps activation across same-origin navigations)
        const A3 = await alice!.newPage();
        let popups = 0;
        const count = () => popups++;
        alice!.on("page", count);
        try {
          await A3.goto(`${BASE_URL}/d/${rogueId}`);
          // Nothing may touch the page while the document's timer runs: Playwright's evaluate() and
          // locator polling run with a user gesture, i.e. they keep the page activated like clicks would.
          await sleep(11_000);
          assert(
            (await A3.getByText("Open example.org?").count()) === 1,
            "the app asked before opening the link",
          );
          assert(popups === 0, `no tab opened without a click (${popups})`);
          assert((await A3.getByText("Open example.org?").count()) === 1, "one confirmation (rate-limited)");
          await shot(A3, "19-open-external-confirm");
        } finally {
          alice!.off("page", count);
          await A3.close();
        }
      } finally {
        if (!A2.isClosed()) await A2.close();
      }
    });

    await step("#fragment links drive a hash-routed page (hashchange), no history entries", async () => {
      const { id } = await createDoc([
        {
          path: "index.html",
          content: `<!doctype html><title>Routes</title>
<nav><a href="#a">Tab A</a> <a href="#b">Tab B</a></nav>
<section id="a" data-route>Section alpha</section>
<section id="b" data-route hidden>Section beta</section>
<script>
var routes = document.querySelectorAll("[data-route]");
function show() {
  var id = location.hash.slice(1) || "a";
  routes.forEach(function (s) { s.hidden = s.id !== id; });
}
addEventListener("hashchange", show);
show();
</script>`,
        },
      ]);
      const P = await alice!.newPage();
      try {
        await P.goto(`${BASE_URL}/d/${id}`);
        const f = await docFrame(P);
        const entries = await P.evaluate(() => window.history.length);
        await f.getByText("Section alpha").waitFor();
        await f.getByText("Tab B").click();
        await f.getByText("Section beta").waitFor(); // the page's hashchange router
        assert(!(await f.getByText("Section alpha").isVisible()), "the other route is hidden");
        assert((await f.evaluate(() => location.hash)) === "#b", "the document sees its new hash");
        await f.getByText("Tab A").click();
        await f.getByText("Section alpha").waitFor();
        assert((await P.evaluate(() => window.history.length)) === entries, "no history entries added");
        assert(P.url().endsWith(`/d/${id}`), `the viewer URL is unchanged: ${P.url()}`);
      } finally {
        await P.close();
      }
    });

    await step(
      "M3: a comment anchored on an outdated version keeps its draft (409 → reload → re-select)",
      async () => {
        const [{ id, editToken }, P] = await Promise.all([
          createDoc([
            {
              path: "index.html",
              content: "<!doctype html><title>Stale</title><p>The first sentence stays.</p>",
            },
          ]),
          alice!.newPage(),
        ]);
        try {
          await P.goto(`${BASE_URL}/d/${id}`);
          const f = await docFrame(P);
          await selectText(f, "first sentence");
          await P.getByTestId("selection-comment").click();
          const composer = P.getByTestId("new-thread-composer");
          await composer.locator("textarea").fill("Draft written on version 1");
          const put = await fetch(`${API_URL}/api/docs/${id}`, {
            method: "PUT",
            headers: { "content-type": "application/json", "x-sharedoc-edit-token": editToken },
            body: JSON.stringify({
              files: [
                {
                  path: "index.html",
                  content: "<!doctype html><title>Stale</title><p>The first sentence stays. New.</p>",
                },
              ],
            }),
          });
          assert(put.ok, `PUT ${put.status}`);
          await P.getByText(/New version v2/).waitFor(); // not reloaded under the typing user
          await composer.getByTestId("composer-submit").click();
          await P.getByText("The document was updated while you were writing").waitFor();
          const f2 = await until(async () => {
            const fr = await docFrame(P);
            return (await fr.locator("body").innerText()).includes("New.") ? fr : null;
          }, "reloaded to v2");
          await shot(P, "20-stale-version");
          await selectText(f2, "first sentence");
          await P.getByTestId("selection-comment").click();
          const text = await P.getByTestId("new-thread-composer").locator("textarea").inputValue();
          assert(text === "Draft written on version 1", `draft kept: ${text}`);
          await P.getByTestId("new-thread-composer").getByTestId("composer-submit").click();
          await (await threadByText(P, "Draft written on version 1")).waitFor();
        } finally {
          await P.close();
        }
      },
    );

    await step("M3: rejoining after missing doc.updated triggers the new-version refresh", async () => {
      const [{ id, editToken }, P] = await Promise.all([
        createDoc([{ path: "index.html", content: "<p>Offline v1</p>" }]),
        alice!.newPage(),
      ]);
      // a flaky connection: drop the doc.updated event, then the socket
      let pageSide: { close: (o?: { code?: number; reason?: string }) => Promise<void> } | null = null;
      await P.routeWebSocket(/\/api\/docs\/[^/]+\/ws/, (ws) => {
        const server = ws.connectToServer();
        pageSide = ws;
        server.onMessage((m) => {
          if (!String(m).includes('"doc.updated"')) ws.send(m);
        });
        ws.onMessage((m) => server.send(m));
      });
      try {
        await P.goto(`${BASE_URL}/d/${id}`);
        await docFrame(P);
        await until(async () => (await P.getByTestId("connection-status").count()) === 0, "connected");
        const put = await fetch(`${API_URL}/api/docs/${id}`, {
          method: "PUT",
          headers: { "content-type": "application/json", "x-sharedoc-edit-token": editToken },
          body: JSON.stringify({ files: [{ path: "index.html", content: "<p>Offline v2</p>" }] }),
        });
        assert(put.ok, `PUT ${put.status}`);
        await sleep(500);
        assert(
          (await (await docFrame(P)).locator("body").innerText()).includes("Offline v1"),
          "the update was not seen",
        );
        await pageSide!.close({ code: 4000, reason: "network" });
        await until(
          async () => (await (await docFrame(P)).locator("body").innerText()).includes("Offline v2"),
          "refreshed to v2 after reconnecting",
          30_000,
        );
      } finally {
        await P.close();
      }
    });

    await step("M6: picking an element created by the document's script is refused clearly", async () => {
      const [{ id }, P] = await Promise.all([
        createDoc([
          {
            path: "index.html",
            content: `<!doctype html><title>Scripted</title><body><p>Static paragraph</p>
<script>var d = document.createElement("p"); d.id = "made"; d.textContent = "Made by a script"; document.body.insertBefore(d, document.body.firstChild);</script></body>`,
          },
        ]),
        alice!.newPage(),
      ]);
      try {
        await P.goto(`${BASE_URL}/d/${id}`);
        const f = await docFrame(P);
        await P.getByTestId("tool-select").click();
        await f.locator("#made").click();
        await P.getByTestId("new-thread-composer").locator("textarea").fill("On the scripted div");
        await P.getByTestId("new-thread-composer").getByTestId("composer-submit").click();
        await P.getByText(/only exists \(there\) after the document's scripts ran/).waitFor();
        await shot(P, "21-pick-scripted-element");
        // the static paragraph (moved down by the script) still lands on the right element
        await P.getByTestId("new-thread-composer").locator("textarea").press("Escape");
        await P.getByTestId("tool-select").click();
        await f.getByText("Static paragraph").click();
        await P.getByTestId("new-thread-composer").locator("textarea").fill("On the static paragraph");
        await P.getByTestId("new-thread-composer").getByTestId("composer-submit").click();
        const t = await threadByText(P, "On the static paragraph");
        await t.waitFor();
        const res = await fetch(`${API_URL}/api/docs/${id}/comments`);
        if (!res.ok) throw new Error(`comments status ${res.status}`);
        const list = (await res.json()) as { threads: { body: string; anchor: { text?: string } | null }[] };
        const anchor = list.threads.find((x) => x.body === "On the static paragraph")?.anchor;
        assert(anchor?.text === "Static paragraph", `anchored on the paragraph: ${JSON.stringify(anchor)}`);
      } finally {
        await P.close();
      }
    });

    await step(
      "document CSP: inline script runs, fetch() is blocked, highlights + remote cursors render",
      async () => {
        const created = await fetch(`${API_URL}/api/docs`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            title: "CSP probe",
            files: [{ path: "index.html", content: cspProbeHtml(API_URL!) }],
          }),
        });
        if (!created.ok) throw new Error(`create status ${created.status}: ${await created.text()}`);
        const probeId = ((await created.json()) as { id: string }).id;
        const commented = await fetch(`${API_URL}/api/docs/${probeId}/comments`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            body: "Highlight me",
            author: { name: "csp-bot", kind: "agent", id: "agent-csp-000001" },
            anchor: { type: "text", exact: "keep working under the document security policy" },
          }),
        });
        if (commented.status !== 201)
          throw new Error(`comment status ${commented.status}: ${await commented.text()}`);
        const [A2, B2] = await Promise.all([alice!.newPage(), bob!.newPage()]);
        try {
          await Promise.all([A2.goto(`${BASE_URL}/d/${probeId}`), B2.goto(`${BASE_URL}/d/${probeId}`)]);
          const [fa, fb] = await Promise.all([docFrame(A2), docFrame(B2)]);
          const head = await fa.evaluate(() => {
            const first = document.head.firstElementChild;
            const bridge = document.querySelector("script[data-sharedoc]");
            return {
              first: first?.getAttribute("http-equiv") ?? first?.tagName,
              csp: first?.getAttribute("content") ?? "",
              bridgeRightAfter: !!bridge && bridge.previousElementSibling === first,
            };
          });
          assert(
            head.first?.toLowerCase() === "content-security-policy",
            `CSP meta is the first element of <head> (got ${head.first})`,
          );
          assert(/connect-src 'none'/.test(head.csp), `document CSP blocks connections: ${head.csp}`);
          assert(head.bridgeRightAfter, "the bridge script is injected right after the CSP meta");
          // H2: the document cannot learn the share link (doc id / viewer path) from where it is loaded
          const where = await frameLocation(fa);
          for (const [k, v] of Object.entries(where)) {
            assert(!v.includes(probeId) && !v.includes("/d/"), `document.${k} leaks the share link: ${v}`);
          }
          assert(where.href.startsWith("blob:"), `loaded from a blob: URL (${where.href})`);
          assert(where.referrer === "", `no referrer (${where.referrer})`);
          await fa.locator("#counter").click();
          await fa.locator("#counter").click();
          assert(
            (await fa.locator("#counter").innerText()) === "Count: 2",
            "the document's inline script runs",
          );
          await until(
            async () => (await fa.locator("#fetch-result").innerText()) === "fetch: blocked",
            "fetch() from the document is blocked",
          );
          const violation = await fa.locator("body").getAttribute("data-violation");
          assert(violation === "connect-src", `blocked by connect-src (got ${violation})`);
          await until(
            async () =>
              (await highlightSize(fa, "sd-c")) +
                (await highlightSize(fa, "sd-c-active")) +
                (await overlayCount(fa, ".mark.text")) >
              0,
            "the comment's highlight is drawn",
          );
          await selectText(fb, "a remote cursor has room");
          const box = await B2.locator('[data-testid="doc-frame"]').boundingBox();
          await B2.mouse.move(box!.x + 220, box!.y + 140);
          await B2.mouse.move(box!.x + 280, box!.y + 200, { steps: 6 });
          await until(
            () =>
              fa.evaluate(() =>
                [
                  ...(document
                    .querySelector("sharedoc-layer")
                    ?.shadowRoot?.querySelectorAll<HTMLElement>(".cursor") ?? []),
                ].some((c) => c.style.opacity === "1"),
              ),
            "Bob's cursor is drawn in Alice's view",
          );
          await until(
            async () => (await highlightSize(fa, "sd-peer-0")) > 0,
            "Bob's text selection is drawn in Alice's view",
          );
          await shot(A2, "17-csp-probe");
        } finally {
          await Promise.all([A2.close(), B2.close()]);
        }
      },
    );

    await step("owner sets a password → new visitors get the password screen", async () => {
      await A.getByTestId("more-menu").click();
      await A.getByTestId("owner-password").click();
      await A.getByLabel("New password").fill("hunter22");
      await A.getByRole("button", { name: "Save password" }).click();
      await A.getByText(/Password set/).waitFor();
      const carol = await newContext();
      const C = await carol.newPage();
      await C.goto(docUrl);
      await C.getByText("This document is password protected").waitFor();
      // existing non-owner viewers are asked for the password too (the room was closed with 4401)
      await B.getByText("This document is password protected").waitFor();
      await shot(C, "10-password-screen");
      await C.getByLabel("Password").fill("wrong-one");
      await C.getByRole("button", { name: "Unlock" }).click();
      await C.getByText("That password is not correct.").waitFor();
      await C.getByLabel("Password").fill("hunter22");
      await C.getByRole("button", { name: "Unlock" }).click();
      await docFrame(C);
      await until(
        async () => (await C.getByTestId("peer-avatar").count()) >= 1,
        "Carol joins the live room after unlocking",
      );
      await carol.close();
    });

    await step(
      "owner of a protected doc joins the live room in a fresh browser without the password",
      async () => {
        const owned = await A.evaluate(() => localStorage.getItem("sharedoc:docs"));
        assert(owned, "Alice's browser holds the edit token");
        const ownerCtx = await newContext();
        await ownerCtx.addInitScript((docs) => {
          // only the app itself: not the initial about:blank or the sandboxed document frame (no storage there)
          if (window !== window.top || !location.protocol.startsWith("http")) return;
          if (!localStorage.getItem("sharedoc:docs")) localStorage.setItem("sharedoc:docs", docs);
        }, owned);
        const O = await ownerCtx.newPage();
        const unlocks: string[] = [];
        O.on("request", (r) => {
          if (r.method() === "POST" && r.url().endsWith(`/api/docs/${docId}/unlock`))
            unlocks.push(r.postData() ?? "");
        });
        try {
          await O.goto(docUrl);
          await docFrame(O);
          assert(
            !(await O.getByText("This document is password protected").isVisible()),
            "no password screen for the owner",
          );
          await until(
            async () => (await O.getByTestId("connection-status").count()) === 0,
            "the owner's live connection is open",
          );
          await until(
            async () => (await O.getByTestId("peer-avatar").count()) >= 1,
            "the owner sees Alice in the room",
          );
          await until(
            async () => (await A.locator('[data-testid="peer-avatar"]').count()) >= 1,
            "Alice sees the owner's second browser",
          );
          assert(
            unlocks.length >= 1 && unlocks.every((body) => body === ""),
            `unlocked with the edit token and no body (${JSON.stringify(unlocks)})`,
          );
          await shot(O, "10b-owner-protected-live");
        } finally {
          await ownerCtx.close();
        }
      },
    );

    await step("paste Markdown → rendered page in dark mode", async () => {
      const dark = await newContext({ colorScheme: "dark" });
      const D = await dark.newPage();
      await D.goto(`${BASE_URL}/`);
      await D.getByTestId("paste-tab").click();
      await D.getByTestId("paste-input").fill(
        "# Release notes\n\nThe **new importer** ships behind a flag.\n\n- Faster setup\n- Templates\n\n```\nnpx sharedoc upload notes.md\n```\n",
      );
      await D.getByTestId("publish").click();
      await D.getByTestId("receipt").waitFor();
      await D.getByTestId("open-doc").click();
      const f = await docFrame(D);
      await f.getByText("new importer").waitFor();
      await D.getByTestId("general-comment").click();
      await D.getByTestId("general-composer").locator("textarea").fill("Looks good overall — ship it.");
      await D.getByTestId("general-composer").locator("textarea").press("Control+Enter");
      await nameDialog(D, "Dana");
      await (await threadByText(D, "ship it")).waitFor();
      await shot(D, "15-markdown-dark-general-comment");
      await dark.close();
    });

    await step(
      "pdf: upload a PDF, comment on text over two lines and on a page, download the original",
      async () => {
        const pdf = readFileSync(path.join(webRoot, "../server/test/fixtures/pdf/report.pdf"));
        const ctx = await newContext();
        const P = await ctx.newPage();
        try {
          await P.goto(`${BASE_URL}/`);
          // a PDF with other files is refused from the names, before anything is read
          await P.getByTestId("file-input").setInputFiles([
            { name: "report.pdf", mimeType: "application/pdf", buffer: pdf },
            { name: "notes.html", mimeType: "text/html", buffer: fixture("notes.html") },
          ]);
          await P.getByTestId("upload-error").getByText("A PDF is published on its own").waitFor();
          assert((await P.getByTestId("file-list").count()) === 0, "nothing added from a mixed selection");
          assert(await P.getByTestId("publish").isDisabled(), "publish is disabled with nothing selected");
          // ... and so is a PDF added to an HTML file already chosen
          await P.getByTestId("file-input").setInputFiles([
            { name: "notes.html", mimeType: "text/html", buffer: fixture("notes.html") },
          ]);
          await P.getByTestId("upload-error").waitFor({ state: "detached" });
          await P.getByTestId("file-input").setInputFiles([
            { name: "report.pdf", mimeType: "application/pdf", buffer: pdf },
          ]);
          await P.getByTestId("upload-error").waitFor();
          await P.getByRole("button", { name: "Remove notes.html" }).click();
          await P.getByTestId("file-input").setInputFiles([
            { name: "report.pdf", mimeType: "application/pdf", buffer: pdf },
          ]);
          await P.getByTestId("upload-error").waitFor({ state: "detached" });
          await shot(P, "pdf-01-upload-panel");
          await P.getByTestId("publish").click();
          // the button says what the request in flight does
          await P.getByTestId("publish").getByText("Converting…").waitFor();
          await P.getByTestId("receipt").waitFor({ timeout: 30_000 });
          await P.getByTestId("open-doc").click();
          const f = await docFrame(P);
          const layout = await f.evaluate(() => ({
            pages: [...document.querySelectorAll("section.pdf-page")].map((s) => s.id),
            spans: document.querySelectorAll(".pdf-page .tl > span").length,
            fitted: [...document.querySelectorAll<HTMLElement>(".pdf-page .tl > span")].every((s) =>
              s.style.transform.includes("scaleX"),
            ),
            overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          }));
          assert(layout.pages.join() === "page-1,page-2", `page sections: ${layout.pages.join()}`);
          assert(layout.spans > 10 && layout.fitted, `text layer fitted (${layout.spans} spans)`);
          assert(layout.overflow <= 0, `no horizontal scrolling (${layout.overflow}px)`);
          await shot(P, "pdf-02-viewer");

          // a selection from the end of one line into the next, like a drag across them
          await f.evaluate(() => {
            const spans = [...document.querySelectorAll(".pdf-page .tl > span")];
            const a = spans.find((s) => s.textContent!.includes("Measurements were"))!;
            const b = spans[spans.indexOf(a) + 1]!;
            const r = document.createRange();
            r.setStart(a.firstChild!, a.textContent!.indexOf("Measurements were"));
            r.setEnd(b.firstChild!, b.textContent!.indexOf("taken at fifteen") + "taken at fifteen".length);
            a.scrollIntoView({ block: "center" });
            getSelection()!.removeAllRanges();
            getSelection()!.addRange(r);
          });
          await P.getByTestId("selection-comment").waitFor();
          await shot(P, "pdf-03-selection-comment");
          await P.getByTestId("selection-comment").click();
          const composer = P.getByTestId("new-thread-composer");
          await composer.locator("textarea").fill("Which sites exactly?");
          await composer.locator("textarea").press("Control+Enter");
          await nameDialog(P, "Pia");
          await (await threadByText(P, "Which sites exactly?")).waitFor();
          await until(
            async () => (await highlightSize(f, "sd-c")) + (await highlightSize(f, "sd-c-active")) > 0,
            "text highlight on the PDF page",
          );
          const id = new URL(P.url()).pathname.split("/")[2]!;
          const res = await fetch(`${API_URL}/api/docs/${id}/comments`);
          if (!res.ok) throw new Error(`comments status ${res.status}`);
          const listed = (await res.json()) as {
            threads: { body: string; anchor?: { exact?: string } }[];
          };
          const quote = listed.threads.find((t) => t.body === "Which sites exactly?")?.anchor?.exact;
          assert(quote === "Measurements were taken at fifteen", `quote over two lines: ${quote}`);

          // a region on page 2, made through the API like an agent would
          const region = await fetch(`${API_URL}/api/docs/${id}/comments`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              body: "This list needs a third item",
              author: { name: "pdf-bot", kind: "agent", id: "agent-pdf-000001" },
              anchor: {
                type: "region",
                page: "report.pdf",
                selector: "#page-2",
                rect: { x: 900, y: 1300, w: 5000, h: 900 },
              },
            }),
          });
          assert(region.status === 201, `region comment status ${region.status}`);
          await (await threadByText(P, "This list needs a third item")).waitFor();
          await f.evaluate(() => document.getElementById("page-2")!.scrollIntoView());
          await until(async () => (await overlayCount(f, ".mark.rg")) > 0, "region drawn on page 2");

          await P.getByTestId("more-menu").click();
          await P.getByTestId("download-menu").hover();
          await P.getByTestId("download-raw").waitFor();
          const items = await P.getByRole("menuitem").allInnerTexts();
          assert(
            items.some((t) => /Original PDF/.test(t)),
            `original PDF offered: ${items.join(" | ")}`,
          );
          assert((await P.getByTestId("download-pdf").count()) === 0, "no print-to-PDF for a PDF");
          const [download] = await Promise.all([
            P.waitForEvent("download"),
            P.getByTestId("download-raw").click(),
          ]);
          assert(download.suggestedFilename() === "report.pdf", `file name ${download.suggestedFilename()}`);
          const saved = readFileSync((await download.path())!);
          assert(saved.equals(pdf), "the downloaded PDF is the uploaded file");
        } finally {
          await ctx.close();
        }
      },
    );

    await step("download: Markdown source and PDF (print dialog)", async () => {
      const upload = async (files: { path: string; content: string }[], title: string) => {
        const res = await fetch(`${API_URL}/api/docs`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ files, title }),
        });
        return ((await res.json()) as { id: string }).id;
      };
      const md = "# Download me\n\nPlain **Markdown** source.\n";
      const mdId = await upload([{ path: "index.md", content: md }], "Download me");
      // No <meta charset>; content written by a script and drawn on a canvas; a modal on load.
      const scripted = await upload(
        [
          {
            path: "index.html",
            content: `<!doctype html><title>Scripted</title><p id="static">Über static</p><canvas id="c" width="40" height="20"></canvas>
<script>
  document.body.insertAdjacentHTML("beforeend", "<p>Rendered by script</p>");
  document.getElementById("c").getContext("2d").fillRect(0, 0, 40, 20);
  window.addEventListener("load", () => alert("modal from the document"));
</script>`,
          },
        ],
        "Scripted",
      );
      const ctx = await newContext();
      // Test-only: report what the print frame holds when print() is called.
      await ctx.addInitScript(() => {
        const print = window.print.bind(window);
        window.print = () => {
          window.parent.postMessage(
            {
              e2ePrinted: {
                text: document.body.innerText,
                images: document.images.length,
                canvases: document.getElementsByTagName("canvas").length,
                docScripts: Array.from(document.scripts).filter((s) => !s.nonce).length,
              },
            },
            "*",
          );
          print();
        };
      });
      const P = await ctx.newPage();
      const dialogs: string[] = [];
      P.on("dialog", (d) => {
        dialogs.push(d.message());
        void d.dismiss();
      });

      await P.goto(`${BASE_URL}/d/${mdId}`);
      await (await docFrame(P)).getByText("Plain").waitFor();
      await P.getByTestId("more-menu").click();
      await P.getByTestId("download-menu").hover();
      const download = P.waitForEvent("download");
      await P.getByTestId("download-raw").click();
      const dl = await download;
      assert(dl.suggestedFilename() === "download-me.md", `file name ${dl.suggestedFilename()}`);
      assert(readFileSync(await dl.path(), "utf8") === md, "downloaded source differs from the upload");

      await P.goto(`${BASE_URL}/d/${scripted}`);
      await (await docFrame(P)).getByText("Rendered by script").waitFor();
      await P.evaluate(() => {
        window.addEventListener("message", (e) => {
          const printed = (e.data as { e2ePrinted?: unknown } | null)?.e2ePrinted;
          if (printed) (window as { e2ePrinted?: unknown }).e2ePrinted = printed;
        });
      });
      await P.getByTestId("more-menu").click();
      await P.getByTestId("download-menu").hover();
      await P.getByTestId("download-pdf").click();
      const printed = (await until(
        () => P.evaluate(() => (window as { e2ePrinted?: unknown }).e2ePrinted),
        "print() called",
      )) as { text: string; images: number; canvases: number; docScripts: number };
      assert(printed.text.includes("Über static"), `encoding/static text: ${printed.text}`);
      assert(
        printed.text.includes("Rendered by script"),
        "script-rendered content missing from the printout",
      );
      assert(printed.images === 1 && printed.canvases === 0, "canvas was not turned into an image");
      assert(printed.docScripts === 0, "document scripts are present in the print frame");
      // Headless print opens no real dialog: beforeprint → afterprint → success; frames released.
      await until(
        async () => (await P.locator('iframe[title="Print preview"]').count()) === 0,
        "print frames removed",
      );
      await until(async () => (await P.getByText("Save as PDF").count()) === 0, "print hint dismissed");
      assert((await P.getByText("Could not prepare the PDF").count()) === 0, "success reported as failure");
      assert(dialogs.length === 0, `the document opened a dialog: ${dialogs.join(", ")}`);
      await ctx.close();

      // A browser that silently declines to print (no beforeprint): reported, frames released.
      const declining = await newContext();
      await declining.addInitScript(() => {
        window.print = () => {};
      });
      const Q = await declining.newPage();
      await Q.goto(`${BASE_URL}/d/${scripted}`);
      await (await docFrame(Q)).getByText("Rendered by script").waitFor();
      await Q.getByTestId("more-menu").click();
      await Q.getByTestId("download-menu").hover();
      await Q.getByTestId("download-pdf").click();
      await Q.getByText("The browser did not open the print dialog.").waitFor();
      assert(
        (await Q.locator('iframe[title="Print preview"]').count()) === 0,
        "print frames left after a declined print",
      );
      await declining.close();
    });

    await step(
      "iOS (Firefox for iOS): frames load from data: URLs, never blob: (Firefox iOS downloads those)",
      async () => {
        // Firefox for iOS cancels every blob: navigation, in any frame, and downloads it instead. Its
        // user agent makes the viewer use data: URLs; any blob: navigation of a frame fails the step.
        const html = `<!doctype html><html><head><title>iOS probe</title></head><body>
<h1>iOS probe</h1><p>Grüße — the frame must show this paragraph on an iPhone.</p>
<p><button id="counter" onclick="this.textContent = 'Count: ' + (++window.n)">Count: 0</button></p>
<script>window.n = 0;</script>
</body></html>`;
        const { id } = await createDoc([{ path: "index.html", content: html }], "iOS probe");
        const anchored = await fetch(`${API_URL}/api/docs/${id}/comments`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            body: "On the paragraph",
            author: { name: "ios-bot", kind: "agent", id: "agent-ios-0000001" },
            anchor: { type: "text", exact: "the frame must show this paragraph" },
          }),
        });
        assert(anchored.status === 201, `comment status ${anchored.status}`);
        const sketched = await fetch(`${API_URL}/api/docs/${id}/comments`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            body: "",
            author: { name: "ios-bot", kind: "agent", id: "agent-ios-0000001" },
            anchor: {
              type: "drawing",
              selector: "body > h1",
              box: { w: 300, h: 40 },
              pen: true,
              shapes: [{ kind: "ellipse", color: "red", size: 2, x: 0, y: 0, w: 6000, h: 10000 }],
            },
          }),
        });
        assert(sketched.status === 201, `drawing status ${sketched.status}`);
        const ios = await newContext({
          viewport: { width: 393, height: 852 },
          isMobile: true,
          hasTouch: true,
          deviceScaleFactor: 3,
          userAgent:
            "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/146.0 Mobile/15E148 Safari/605.1.15",
        });
        try {
          const P = await ios.newPage();
          const blobNavigations: string[] = [];
          P.on("framenavigated", (f) => {
            if (f.url().startsWith("blob:")) blobNavigations.push(f.url());
          });
          await P.goto(`${BASE_URL}/d/${id}`);
          const f = await docFrame(P);
          await f.getByText("the frame must show this paragraph").waitFor();
          const where = await frameLocation(f);
          assert(
            where.href.startsWith("data:text/html"),
            `loaded from a data: URL (${where.href.slice(0, 40)})`,
          );
          // what the document sees as its address is the data: URL of its own HTML (base64), or empty
          for (const [k, v] of Object.entries(where))
            assert(
              v === "" || v.startsWith("data:text/html;charset=utf-8;base64,"),
              `document.${k} is not its own data: URL: ${v.slice(0, 60)}`,
            );
          assert(where.referrer === "", `no referrer (${where.referrer})`);
          // an opaque origin: the document cannot reach the app
          assert(
            (await f.evaluate(() => {
              try {
                return String(window.parent.document);
              } catch {
                return "blocked";
              }
            })) === "blocked",
            "the document reached the app",
          );
          await f.locator("#counter").tap();
          await until(
            async () => (await f.locator("#counter").innerText()) === "Count: 1",
            "the document's script runs",
          );
          await until(async () => (await highlightSize(f, "sd-c")) > 0, "the comment is highlighted");
          // the sidebar's miniature behind the drawing is a frame too
          await P.getByTestId("sidebar-toggle").click();
          await P.getByTestId("comment-sidebar").waitFor();
          await P.locator('[data-testid="miniature"][data-live]').first().waitFor({ timeout: 15_000 });
          const mini = await P.locator('[data-testid="miniature-frame"]').first().getAttribute("src");
          assert(
            mini?.startsWith("data:text/html"),
            `the miniature loads from a data: URL (${mini?.slice(0, 30)})`,
          );
          await sleep(500);
          await shot(P, "ios-firefox-viewer");
          assert(
            blobNavigations.length === 0,
            `frames navigated to blob: URLs: ${blobNavigations.join(", ")}`,
          );
        } finally {
          await ios.close();
        }
      },
    );

    await step("a document frame that never reports ready offers to load it again", async () => {
      // a stylesheet that never arrives blocks the script after it, so the bridge never says ready
      const html = `<!doctype html><html><head><title>Stall</title>
<link rel="stylesheet" href="https://stall.example/never.css"><script>window.x = 1;</script>
</head><body><h1>Stalled page</h1></body></html>`;
      const { id } = await createDoc([{ path: "index.html", content: html }], "Stall");
      const ctx = await newContext();
      let hang = true;
      await ctx.route("https://stall.example/**", (route) => {
        if (!hang) return route.fulfill({ status: 200, contentType: "text/css", body: "h1{color:teal}" });
        // never answered while hanging
      });
      try {
        const P = await ctx.newPage();
        await P.goto(`${BASE_URL}/d/${id}`);
        const notice = P.getByTestId("frame-stalled");
        await sleep(3000);
        assert((await notice.count()) === 0, "the notice shows before the timeout");
        await notice.waitFor({ timeout: 20_000 });
        await shot(P, "frame-stalled");
        hang = false;
        await notice.getByRole("button", { name: "Try again" }).click();
        await notice.waitFor({ state: "hidden" });
        const f = await docFrame(P);
        await f.getByRole("heading", { name: "Stalled page" }).waitFor();
        await sleep(STALL_WAIT_MS);
        assert((await notice.count()) === 0, "the notice came back for a page that is ready");
      } finally {
        await ctx.close();
      }
    });

    await step("mobile width: drawer with comments", async () => {
      const phone = await newContext({
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
        deviceScaleFactor: 2,
      });
      const P = await phone.newPage();
      await P.goto(`${BASE_URL}/`);
      await P.getByRole("heading", { name: /your agent writes the plan/i }).waitFor();
      await shot(P, "11-mobile-landing");
      await P.goto(docUrl);
      await P.getByLabel("Password").fill("hunter22");
      await P.getByRole("button", { name: "Unlock" }).click();
      await docFrame(P);
      await shot(P, "12-mobile-viewer");
      await P.getByTestId("sidebar-toggle").click();
      await P.getByTestId("comment-sidebar").waitFor();
      await sleep(400);
      await shot(P, "13-mobile-comments-drawer");
      // M9: closing the drawer keeps drafts (general comment and reply)
      await P.getByTestId("general-comment").click();
      await P.getByTestId("general-composer").locator("textarea").fill("General draft on mobile");
      const thread = P.getByTestId("thread").first();
      await thread.getByTestId("reply-button").click();
      await thread.getByTestId("reply-composer").locator("textarea").fill("Reply draft on mobile");
      await P.getByRole("button", { name: "Close comments" }).click();
      await P.getByTestId("comment-sidebar").waitFor({ state: "hidden" });
      await P.getByTestId("sidebar-toggle").click();
      await P.getByTestId("comment-sidebar").waitFor();
      const [general, reply] = await Promise.all([
        P.getByTestId("general-composer").locator("textarea").inputValue(),
        P.getByTestId("thread").first().getByTestId("reply-composer").locator("textarea").inputValue(),
      ]);
      assert(general === "General draft on mobile", `general draft kept: ${general}`);
      assert(reply === "Reply draft on mobile", `reply draft kept: ${reply}`);
      await shot(P, "13b-mobile-drafts-kept");
      await phone.close();
    });

    await step("owner deletes the doc → others see the deleted state", async () => {
      // Bob was sent to the password screen when the password was set
      if (
        await B.getByText("This document is password protected")
          .isVisible()
          .catch(() => false)
      ) {
        await B.getByLabel("Password").fill("hunter22");
        await B.getByRole("button", { name: "Unlock" }).click();
      }
      await docFrame(B);
      await A.getByTestId("more-menu").click();
      await A.getByTestId("owner-delete").click();
      await A.getByTestId("confirm-delete").click();
      await A.waitForURL(`${BASE_URL}/`);
      await B.getByText("This document was deleted").waitFor();
      await shot(B, "16-deleted");
    });

    // Annotate tools: toolbar, regions, sketches, thread preview, touch and stylus.
    const e2e = {
      baseUrl: BASE_URL!,
      apiUrl: API_URL!,
      shots,
      fixtures: path.join(here, "fixtures"),
      step,
      assert,
      until,
      sleep,
      newContext,
      docFrame,
      selectText,
    };
    if (only !== "accounts") await runAnnotateFlows(e2e);

    // The document outline: headings, jumps, current section, counts, folding, sheet, phone menu.
    if (only !== "accounts") await runOutlineFlows(e2e);

    // Login, doc list, folders, sharing, restricted docs, device approval, tokens (mock API only).
    await runAccountFlows(e2e);
  } catch (err) {
    if (!(err instanceof Abort)) throw err;
    console.log(`  aborted: ${err.message}`);
  } finally {
    if (consoleErrors.length) {
      console.log(`\nConsole errors (${consoleErrors.length}):`);
      for (const e of [...new Set(consoleErrors)].slice(0, 20)) console.log(`  ${e}`);
    }
    await browser.close();
    stopLocalStack();
  }
  console.log(
    `\n${passed} passed, ${failures.length} failed${failures.length ? `: ${failures.join("; ")}` : ""}`,
  );
  console.log(`Screenshots: ${shots}`);
  process.exit(failures.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  stopLocalStack();
  process.exit(1);
});
