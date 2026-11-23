/**
 * The document outline (left sidebar / sheet with the page's headings), run from e2e.ts.
 * Step names start with `outline:` (`E2E_ONLY=^outline:`).
 *
 * Fixture: fixtures/outline.html — nested headings that start at h1, skip from h2 to h4, a hidden
 * heading, an empty one and one whose only text is hidden (none listed), an ARIA heading, and quotes
 * to anchor comments on. Smaller documents inline: a responsive one (the panel must not oscillate),
 * one that scrolls in an inner pane, one with a region in a wrapper of several sections.
 *
 * Screenshots: apps/web/screenshots/outline-*.png.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Frame, Page } from "playwright-core";
import type { E2E } from "./e2e-accounts";

interface Item {
  text: string;
  depth: number;
  current: boolean;
  count: number;
  folded: boolean | null;
}

/** The fixture's outline: text and nesting depth (hidden and empty headings are left out). */
const EXPECTED: [string, number][] = [
  ["Field guide", 0],
  ["Getting started", 1],
  ["Install", 2],
  ["Configure", 2],
  ["Concepts", 1],
  ["Documents", 2],
  ["Versions", 3],
  ["Comments", 2],
  ["Reference", 1],
  ["Flags", 2], // an h4 right under an h2: no stray indentation
  ["API", 2],
  ["Appendix", 1], // role=heading aria-level=2
];

export async function runOutlineFlows(t: E2E) {
  const { baseUrl, apiUrl, step, until, sleep } = t;
  const assert: E2E["assert"] = t.assert;
  const html = readFileSync(path.join(t.fixtures, "outline.html"), "utf8");

  const shot = async (page: Page, name: string) => {
    await sleep(300);
    await page.screenshot({ path: path.join(t.shots, `outline-${name}.png`) });
  };
  const api = async <T>(method: string, p: string, body?: unknown) => {
    const res = await fetch(`${apiUrl}${p}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status >= 300) throw new Error(`${method} ${p} → ${res.status}: ${await res.text()}`);
    return (await res.json()) as T;
  };
  const createDoc = async (title: string, content: string) => {
    const { id } = await api<{ id: string }>("POST", "/api/docs", {
      title,
      files: [{ path: "index.html", content }],
    });
    return id;
  };

  // ── fixture: the guide, with comments in several sections ──
  const docId = await createDoc("Field guide", html);
  const docUrl = `${baseUrl}/d/${docId}`;
  const rita = { id: "g_rita_outline", name: "Rita", kind: "human" };
  const seed = (exact: string, body = "A note") =>
    api<{ id: string }>("POST", `/api/docs/${docId}/comments`, {
      body,
      author: rita,
      anchor: { type: "text", page: "index.html", exact },
    });
  await seed("Quote intro: this guide walks through the whole product.");
  await seed("Quote configure: settings live in one small file.");
  await seed("Quote documents: every upload becomes a new version.");
  const resolved = await seed("every upload becomes a new version", "Resolved: not counted");
  await api("PATCH", `/api/docs/${docId}/comments/${resolved.id}`, { resolved: true, author: rita });
  await seed("Quote comments: threads stay attached to the text they quote.");
  await seed("Quote flags: flags override the settings file.");
  /** Open threads whose anchor is in each section (own count, before folding). */
  const COUNTS: Record<string, number> = {
    "Field guide": 1,
    Configure: 1,
    Documents: 1,
    Comments: 1,
    Flags: 1,
  };

  const items = (page: Page) =>
    page.locator('[data-testid="outline-panel"][data-open] [data-testid="outline-item"]').evaluateAll((lis) =>
      lis.map((li) => {
        const entry = li.querySelector('[data-testid="outline-entry"]')!;
        const fold = li.querySelector('[data-testid="outline-fold"]');
        return {
          text: entry.getAttribute("title") ?? "",
          depth: Number(li.getAttribute("data-depth")),
          current: entry.getAttribute("aria-current") === "location",
          count: Number(li.querySelector('[data-testid="outline-count"]')?.textContent ?? 0),
          folded: fold ? fold.getAttribute("aria-expanded") === "false" : null,
        };
      }),
    ) as Promise<Item[]>;
  const current = async (page: Page) => (await items(page)).find((i) => i.current)?.text ?? null;
  const entry = (page: Page, text: string) =>
    page.locator('[data-testid="outline-panel"][data-open] [data-testid="outline-entry"]', {
      has: page.getByText(text, { exact: true }),
    });
  /** Where heading `text` is in the frame's viewport. */
  const headingTop = (frame: Frame, text: string) =>
    frame.evaluate((needle) => {
      const h = [...document.querySelectorAll("h1,h2,h3,h4,h5,h6,[role=heading]")].find(
        (x) => x.textContent?.trim() === needle,
      );
      return h ? Math.round(h.getBoundingClientRect().top) : null;
    }, text);
  /** Scroll the document so heading `text` sits `offset` px below the top. */
  const scrollHeadingTo = (frame: Frame, text: string, offset: number) =>
    frame.evaluate(
      ([needle, off]) => {
        const h = [...document.querySelectorAll("h1,h2,h3,h4,h5,h6")].find(
          (x) => x.textContent?.trim() === needle,
        )!;
        window.scrollTo(0, window.scrollY + h.getBoundingClientRect().top - (off as number));
      },
      [text, offset] as const,
    );
  /** Run `fn` on the heading (or ARIA heading) with text `needle` inside the frame. */
  const onHeading = (f: Frame, needle: string, fn: string) =>
    f.evaluate(
      ([n, body]) => {
        const h = [...document.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6,[role=heading]")].find(
          (x) => x.textContent?.trim() === n,
        )!;
        new Function("h", body)(h);
      },
      [needle, fn] as const,
    );
  const foldOf = (page: Page, text: string) =>
    page
      .locator('[data-testid="outline-panel"][data-open] [data-testid="outline-item"]', {
        has: page.getByText(text, { exact: true }),
      })
      .getByTestId("outline-fold");
  const focused = (page: Page) => page.evaluate(() => document.activeElement?.getAttribute("data-testid"));
  const panelWidth = async (page: Page) =>
    Math.round((await page.getByTestId("outline-panel").boundingBox())?.width ?? -1);

  const ctx = await t.newContext();
  const P = await ctx.newPage();
  let frame: Frame | null = null;

  await step("outline: lists the page's headings, nested by actual nesting", async () => {
    await P.goto(docUrl);
    frame = await t.docFrame(P);
    const got = await until(async () => {
      const list = await items(P);
      return list.length === EXPECTED.length ? list : null;
    }, "outline with all headings");
    assert(
      JSON.stringify(got.map((i) => [i.text, i.depth])) === JSON.stringify(EXPECTED),
      `entries: ${JSON.stringify(got.map((i) => [i.text, i.depth]))}`,
    );
    assert((await P.getByTestId("outline-toggle").getAttribute("aria-pressed")) === "true", "toggle pressed");
    await until(async () => (await panelWidth(P)) === 256, "inline sidebar, 256px wide");
    // the toggle sits directly left of the comments toggle
    const [o, c] = await Promise.all([
      P.getByTestId("outline-toggle").boundingBox(),
      P.getByTestId("sidebar-toggle").boundingBox(),
    ]);
    assert(o && c && o.x < c.x && c.x - (o.x + o.width) < 12, "outline toggle left of the comments toggle");
    assert((await P.getByRole("navigation", { name: "Outline" }).count()) === 1, "nav landmark");
  });

  await step("outline: open comment counts per section", async () => {
    await until(async () => {
      const list = await items(P);
      return list.every((i) => i.count === (COUNTS[i.text] ?? 0));
    }, "counts: one per quoted section, resolved threads not counted");
  });

  await step("outline: a click jumps to the heading and keeps it highlighted", async () => {
    const f = frame!;
    await entry(P, "Reference").click();
    // highlighted at once and while the document scrolls through the sections in between
    for (let i = 0; i < 6; i++) {
      const now = await current(P);
      assert(now === "Reference", `current during the jump: ${now}`);
      await sleep(80);
    }
    await until(async () => {
      const top = await headingTop(f, "Reference");
      return top !== null && Math.abs(top) <= 4;
    }, "Reference heading at the top");
    await sleep(500);
    assert((await current(P)) === "Reference", "still Reference after the scroll settled");
    // the bridge flashes the heading
    const flashed = await f.evaluate(
      () => document.querySelector("sharedoc-layer")?.shadowRoot?.querySelectorAll(".flash").length ?? 0,
    );
    assert(flashed > 0, "the heading flashes");
  });

  await step("outline: scrolling moves the current section", async () => {
    const f = frame!;
    await scrollHeadingTo(f, "Documents", 8);
    await until(async () => (await current(P)) === "Documents", "Documents current");
    await scrollHeadingTo(f, "Versions", 8);
    await until(async () => (await current(P)) === "Versions", "Versions current");
    // the very end: the last visible heading wins
    await f.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await until(async () => (await current(P)) === "Appendix", "Appendix current at the bottom");
    await f.evaluate(() => window.scrollTo(0, 0));
    await until(async () => {
      const c = await current(P);
      return c === null || c === "Field guide";
    }, "back at the top");
  });

  await step("outline: folding hides sub-sections; the folded entry sums and stands for them", async () => {
    const f = frame!;
    await scrollHeadingTo(f, "Versions", 8);
    await until(async () => (await current(P)) === "Versions", "Versions current");
    const fold = P.locator('[data-testid="outline-panel"][data-open] [data-testid="outline-item"]', {
      has: P.getByText("Concepts", { exact: true }),
    }).getByTestId("outline-fold");
    await fold.click();
    const list = await until(async () => {
      const l = await items(P);
      return l.length === EXPECTED.length - 3 ? l : null;
    }, "Documents, Versions, Comments hidden");
    const concepts = list.find((i) => i.text === "Concepts")!;
    assert(concepts.folded === true, "aria-expanded=false on the folded entry");
    assert(concepts.count === 2, `folded Concepts shows the subtree's count: ${concepts.count}`);
    assert(concepts.current, "the folded parent stands for the current section");
    // the screenshot: outline + comments, a current entry, a folded entry, counts
    await scrollHeadingTo(f, "Configure", 8);
    await until(async () => (await current(P)) === "Configure", "Configure current");
    if ((await P.getByTestId("sidebar-toggle").getAttribute("aria-pressed")) !== "true")
      await P.getByTestId("sidebar-toggle").click();
    await P.getByTestId("comment-sidebar").waitFor();
    await shot(P, "wide");
    await fold.click();
    await until(async () => (await items(P)).length === EXPECTED.length, "unfolded");
  });

  await step("outline: dark mode", async () => {
    await P.emulateMedia({ colorScheme: "dark" });
    await shot(P, "dark");
    await P.emulateMedia({ colorScheme: "light" });
  });

  await step("outline: collapse and reopen; the choice is remembered", async () => {
    await P.getByTestId("outline-close").click();
    await until(async () => (await panelWidth(P)) === 0, "collapsed to zero width");
    assert((await P.getByTestId("outline-toggle").getAttribute("aria-pressed")) === "false", "not pressed");
    assert((await P.getByTestId("outline-panel").getAttribute("aria-hidden")) === "true", "aria-hidden");
    await shot(P, "collapsed");
    await P.reload();
    frame = await t.docFrame(P);
    await sleep(800);
    assert((await panelWidth(P)) === 0, "still collapsed after a reload");
    await P.getByTestId("outline-toggle").click();
    await until(async () => (await panelWidth(P)) === 256, "open again");
    const stored = await P.evaluate(() => localStorage.getItem("sharedoc:outline"));
    assert(stored === "open", `remembered: ${stored}`);
  });

  await step("outline: a page without headings disables the toggle", async () => {
    const flat = await createDoc(
      "Flat",
      `<!doctype html><html><head><title>Flat</title></head><body><h1>Only one heading</h1><p>No sections here.</p></body></html>`,
    );
    await P.goto(`${baseUrl}/d/${flat}`);
    await t.docFrame(P);
    await sleep(800);
    assert(await P.getByTestId("outline-toggle").isDisabled(), "toggle disabled");
    assert((await panelWidth(P)) === 0, "panel closed whatever was remembered");
    await P.getByTestId("outline-toggle").locator("..").hover();
    await P.getByRole("tooltip", { name: "No headings on this page" }).waitFor({ timeout: 3000 });
    // back on the guide, the remembered choice applies again
    await P.goto(docUrl);
    frame = await t.docFrame(P);
    await until(async () => (await panelWidth(P)) === 256, "open on the guide");
  });

  await step("outline: a jump follows its heading when one is inserted above it meanwhile", async () => {
    const f = frame!;
    await until(async () => (await items(P)).length === EXPECTED.length, "outline");
    await f.evaluate(() => window.scrollTo(0, 0));
    await sleep(300);
    await entry(P, "Reference").click();
    await f.evaluate(() => {
      const h = document.createElement("h2");
      h.className = "sd-test-inserted";
      h.textContent = "Inserted first";
      document.body.prepend(h);
    });
    await until(async () => (await items(P))[0]?.text === "Inserted first", "the inserted heading listed");
    for (let i = 0; i < 6; i++) {
      const now = await current(P);
      assert(now === "Reference", `current while the list changed: ${now}`);
      await sleep(100);
    }
    // the flash marks the Reference heading itself (not whatever now has its old position)
    await until(
      () =>
        f.evaluate(() => {
          const h = [...document.querySelectorAll("h2")].find((x) => x.textContent?.trim() === "Reference")!;
          const r = h.getBoundingClientRect();
          const flashes = [
            ...(document.querySelector("sharedoc-layer")?.shadowRoot?.querySelectorAll(".flash") ?? []),
          ];
          return flashes.some((el) => {
            const b = el.getBoundingClientRect();
            return b.bottom > r.top && b.top < r.bottom;
          });
        }),
      "the flash is on Reference",
    );
    await sleep(500);
    assert((await current(P)) === "Reference", "still Reference after the scroll settled");
    await f.evaluate(() => document.querySelectorAll(".sd-test-inserted").forEach((x) => x.remove()));
    await until(async () => (await items(P)).length === EXPECTED.length, "inserted heading gone");
  });

  await step("outline: a fold stays with its heading when one with the same text is inserted", async () => {
    const f = frame!;
    await foldOf(P, "Concepts").click();
    await until(async () => (await items(P)).length === EXPECTED.length - 3, "Concepts folded");
    // another "Concepts" section, before the folded one
    await onHeading(
      f,
      "Getting started",
      `const a = document.createElement("h2"); a.className = "sd-test-inserted"; a.textContent = "Concepts";
       const b = document.createElement("h3"); b.className = "sd-test-inserted"; b.textContent = "Early concept";
       h.before(a, b);`,
    );
    const list = await until(async () => {
      const l = await items(P);
      return l.some((i) => i.text === "Early concept") ? l : null;
    }, "the inserted section listed");
    const both = list.filter((i) => i.text === "Concepts");
    assert(
      both.length === 2 && both[0]!.folded === false && both[1]!.folded === true,
      `folds: ${JSON.stringify(both)}`,
    );
    assert(!list.some((i) => i.text === "Documents"), "the original Concepts still hides its sub-sections");
    await f.evaluate(() => document.querySelectorAll(".sd-test-inserted").forEach((x) => x.remove()));
    await until(async () => (await items(P)).length === EXPECTED.length - 3, "inserted section gone");
    await foldOf(P, "Concepts").click();
    await until(async () => (await items(P)).length === EXPECTED.length, "unfolded");
  });

  await step("outline: attribute edits (aria-level, role, hidden) update the outline", async () => {
    const f = frame!;
    const depthOf = async (text: string) => (await items(P)).find((i) => i.text === text)?.depth;
    // no layout change: only the attribute observer notices these
    await onHeading(f, "Appendix", `h.setAttribute("aria-level", "4")`);
    await until(async () => (await depthOf("Appendix")) === 3, "aria-level 4: under API");
    await onHeading(f, "Appendix", `h.setAttribute("aria-level", "2")`);
    await until(async () => (await depthOf("Appendix")) === 1, "aria-level 2 again");
    await onHeading(f, "Appendix", `h.removeAttribute("role")`);
    await until(async () => (await items(P)).length === EXPECTED.length - 1, "no role: not a heading");
    await f.evaluate(() => {
      const d = [...document.querySelectorAll("div[aria-level]")].find(
        (x) => x.textContent?.trim() === "Appendix",
      )!;
      d.setAttribute("role", "heading");
    });
    await until(async () => (await items(P)).length === EXPECTED.length, "role=heading again");
    await onHeading(f, "Install", `h.hidden = true`);
    await until(async () => !(await items(P)).some((i) => i.text === "Install"), "hidden: not listed");
    await onHeading(f, "Install", `h.hidden = false`);
    await until(async () => (await items(P)).length === EXPECTED.length, "shown again");
  });
  await ctx.close();

  await step("outline: a layout that loses a heading once the panel is open does not oscillate", async () => {
    const [id, c] = await Promise.all([
      createDoc(
        "Responsive",
        `<!doctype html><html><head><title>Responsive</title><style>
        body { font: 16px/1.6 system-ui, sans-serif; max-width: 680px; margin: 0 auto; padding: 24px; }
        @media (max-width: 800px) { .wide-only { display: none; } }
      </style></head><body>
        <h1>Responsive</h1><p>The next heading only exists in a wide viewport.</p>
        <h2 class="wide-only">Only on wide screens</h2><p>More text.</p>
      </body></html>`,
      ),
      t.newContext(),
    ]);
    try {
      const R = await c.newPage();
      await R.goto(`${baseUrl}/d/${id}`);
      const f = await t.docFrame(R);
      await R.getByTestId("comment-sidebar").waitFor();
      await until(async () => (await panelWidth(R)) === 256, "the outline opens (two headings)");
      // open: the frame is narrower than the media query, one heading remains
      await until(async () => (await f.evaluate(() => window.innerWidth)) < 800, "frame below 800px");
      await until(async () => (await items(R)).length === 1, "one heading listed");
      const widths: number[] = [];
      for (let i = 0; i < 15; i++) {
        widths.push(await panelWidth(R));
        await sleep(200);
      }
      assert(
        widths.every((w) => w === 256),
        `the panel stays open: ${widths.join(",")}`,
      );
      assert(!(await R.getByTestId("outline-toggle").isDisabled()), "toggle stays enabled");
      assert((await f.evaluate(() => window.innerWidth)) < 800, "still the narrow frame");
    } finally {
      await c.close();
    }
  });

  await step(
    "outline: an inner scroll pane below a header measures the current section in the pane",
    async () => {
      const tall = `<p style="height: 500px">Body text.</p>`;
      const [id, c] = await Promise.all([
        createDoc(
          "Pane",
          `<!doctype html><html><head><title>Pane</title><style>
        html, body { margin: 0; height: 100%; overflow: hidden; font: 16px/1.6 system-ui, sans-serif; }
        header { height: 200px; box-sizing: border-box; padding: 24px; }
        #pane { height: 400px; overflow: auto; padding: 0 24px; }
        h2 { margin: 16px 0; }
        footer { padding: 0 24px; }
      </style></head><body>
        <header><h1>Report</h1></header>
        <div id="pane">
          <h2>Alpha</h2>${tall}<h2>Beta</h2>${tall}<h2>Gamma</h2>${tall}
          <h2>Delta</h2><p style="height: 60px">The end.</p>
        </div>
        <footer><h2>Footer notes</h2></footer>
      </body></html>`,
        ),
        t.newContext(),
      ]);

      try {
        const R = await c.newPage();
        await R.goto(`${baseUrl}/d/${id}`);
        const f = await t.docFrame(R);
        await until(async () => (await items(R)).length === 6, "outline of the pane document");
        // Beta 30px below the pane's top (200px below the viewport's): passed in the pane
        await f.evaluate(() => {
          const pane = document.getElementById("pane")!;
          const h = [...pane.querySelectorAll("h2")].find((x) => x.textContent === "Beta")!;
          pane.scrollTop += h.getBoundingClientRect().top - pane.getBoundingClientRect().top - 30;
        });
        await until(async () => (await current(R)) === "Beta", "Beta current");
        // the end of the pane: its last visible heading, not the footer's below it
        await f.evaluate(() => {
          const pane = document.getElementById("pane")!;
          pane.scrollTop = pane.scrollHeight;
        });
        await until(async () => (await current(R)) === "Delta", "Delta current at the pane's end");
        await sleep(400);
        assert((await current(R)) === "Delta", "not the footer heading");
      } finally {
        await c.close();
      }
    },
  );

  await step(
    "outline: a region in a wrapper of several sections counts for the section it is in",
    async () => {
      const id = await createDoc(
        "Wrapper",
        `<!doctype html><html><head><title>Wrapper</title><style>
        body { font: 16px/1.6 system-ui, sans-serif; max-width: 680px; margin: 0 auto; padding: 24px; }
      </style></head><body>
        <h1>Shared wrapper</h1><p>Intro.</p>
        <div id="wrap">
          <h2>Alpha section</h2><p style="height: 120px">Alpha text.</p>
          <h2>Beta section</h2><p style="height: 600px">Beta text.</p>
        </div>
      </body></html>`,
      );
      await api("POST", `/api/docs/${id}/comments`, {
        body: "A region low in the wrapper",
        author: rita,
        anchor: {
          type: "region",
          page: "index.html",
          selector: "#wrap",
          tag: "div",
          rect: { x: 1000, y: 7500, w: 3000, h: 1000 },
          box: { w: 680, h: 900 },
        },
      });
      const c = await t.newContext();
      try {
        const R = await c.newPage();
        await R.goto(`${baseUrl}/d/${id}`);
        await t.docFrame(R);
        await until(async () => {
          const l = await items(R);
          return l.length === 3 && l.find((i) => i.text === "Beta section")?.count === 1;
        }, "the region counts for Beta");
        const l = await items(R);
        assert(
          l.filter((i) => i.text !== "Beta section").every((i) => i.count === 0),
          `no other section counts it: ${JSON.stringify(l)}`,
        );
      } finally {
        await c.close();
      }
    },
  );

  await step("outline: narrower screens use a sheet that closes after a jump", async () => {
    const c = await t.newContext({ viewport: { width: 1100, height: 800 } });
    const N = await c.newPage();
    await N.goto(docUrl);
    const f = await t.docFrame(N);
    await until(async () => !(await N.getByTestId("outline-toggle").isDisabled()), "toggle enabled");
    assert((await N.locator('[data-testid="outline-panel"][data-open]').count()) === 0, "closed by default");
    await N.getByTestId("outline-toggle").click();
    await until(async () => (await items(N)).length === EXPECTED.length, "sheet with the outline");
    await shot(N, "sheet");
    await entry(N, "Reference").click();
    await N.locator('[data-testid="outline-panel"][data-open]').waitFor({ state: "hidden" });
    await until(async () => {
      const top = await headingTop(f, "Reference");
      return top !== null && Math.abs(top) <= 4;
    }, "Reference at the top");
    await until(async () => (await focused(N)) === "outline-toggle", "focus back on the toggle after a jump");
    // Escape: focus returns to the toggle too
    await N.getByTestId("outline-toggle").click();
    await N.locator('[data-testid="outline-panel"][data-open]').waitFor();
    await N.keyboard.press("Escape");
    await N.locator('[data-testid="outline-panel"][data-open]').waitFor({ state: "hidden" });
    await until(async () => (await focused(N)) === "outline-toggle", "focus back on the toggle after Escape");
    // an open sheet does not come back after the layout was wide in between
    await N.getByTestId("outline-toggle").click();
    await N.locator('[data-testid="outline-panel"][data-open]').waitFor();
    await N.setViewportSize({ width: 1300, height: 800 });
    await until(async () => (await panelWidth(N)) === 256, "the inline sidebar when wide");
    await N.setViewportSize({ width: 1100, height: 800 });
    await sleep(600);
    assert(
      (await N.locator('[data-testid="outline-panel"][data-open]').count()) === 0,
      "no sheet when narrow again",
    );
    await c.close();
  });

  await step("outline: phone layout offers the outline in the More menu", async () => {
    const c = await t.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      deviceScaleFactor: 2,
    });
    const M = await c.newPage();
    await M.goto(docUrl);
    await t.docFrame(M);
    assert((await M.getByTestId("outline-toggle").count()) === 0, "no outline toggle in the top bar");
    await M.getByTestId("more-menu").click();
    const item = M.getByTestId("outline-menu-item");
    await until(async () => (await item.getAttribute("data-disabled")) === null, "menu item enabled");
    await shot(M, "phone-menu");
    await item.click();
    await until(async () => (await items(M)).length === EXPECTED.length, "sheet with the outline");
    await shot(M, "phone-sheet");
    await M.keyboard.press("Escape");
    await M.locator('[data-testid="outline-panel"][data-open]').waitFor({ state: "hidden" });
    await until(async () => (await focused(M)) === "more-menu", "focus back on the More menu");
    await c.close();
  });
}
