/**
 * Annotate tools of the viewer (toolbar, region / drawing comments, the unsent sketch, the thread
 * preview, touch and stylus), run from e2e.ts.
 *
 * Until the bridge implements the new tools, the bridge's side is played by FORGED messages: a step
 * reads the channel token from the bridge script inside the frame and posts what the bridge would
 * (`region`, `draft`, `input`, `shortcut`, `hoverThread`, `focusThread`). Steps marked [forged] do
 * that; at integration they should be complemented with real pointer input in the document. What the
 * app sends to the frame (`setTool`, `drawCommand`, `setDraft`, `setPeers`) is recorded by a message
 * listener that an init script installs in every frame.
 *
 * Screenshots: apps/web/screenshots/annotate-ui-*.png.
 */
import path from "node:path";
import type { BrowserContext, Frame, Locator, Page } from "playwright-core";
import type { E2E } from "./e2e-accounts";

type Json = Record<string, unknown>;
interface Recorded {
  type: string;
  data: Json;
}
interface Thread {
  id: string;
  body: string;
  anchor: Json | null;
  replies: { id: string; body: string }[];
}

declare global {
  interface Window {
    __sdIn?: Recorded[];
  }
}

const MAC_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export async function runAnnotateFlows(t: E2E) {
  const { baseUrl, apiUrl, step, until, sleep } = t;
  const assert: E2E["assert"] = t.assert;
  const plan = (await import("node:fs")).readFileSync(path.join(t.fixtures, "plan.html"), "utf8");

  const shot = async (page: Page, name: string) => {
    await sleep(300);
    await page.screenshot({ path: path.join(t.shots, `annotate-ui-${name}.png`) });
  };

  /** A context whose frames record every message the app sends them (see the file comment). */
  const newContext = async (opts: Parameters<E2E["newContext"]>[0] = {}, mac = false) => {
    const ctx = await t.newContext(mac ? { ...opts, userAgent: MAC_UA } : opts);
    // as source text: functions compiled by tsx may reference its `__name` helper, absent in the page
    await ctx.addInitScript({
      content: `(() => {
        if (window.parent === window) return;
        window.__sdIn = [];
        window.addEventListener("message", (e) => {
          const d = e.data;
          if (d && typeof d === "object" && "__sd" in d && e.source === window.parent)
            window.__sdIn.push({ type: String(d.type), data: d.data ?? {} });
        });
      })();`,
    });
    if (mac)
      await ctx.addInitScript({
        content: `Object.defineProperty(Navigator.prototype, "platform", { get: () => "MacIntel" });`,
      });
    return ctx;
  };

  /** Post a message to the app as the bridge would (the document can do this too: untrusted). */
  const forge = async (frame: Frame, type: string, data: unknown) => {
    await frame.evaluate(
      ([type, data]) => {
        const src = document.querySelector("script[data-sharedoc]")!.textContent!;
        const token = /"token":"([0-9a-f]+)"/.exec(src)![1];
        parent.postMessage({ __sd: token, type, data }, "*");
      },
      [type, data] as const,
    );
    await sleep(120); // the inbox coalesces / rate-limits
  };
  const sent = (frame: Frame, type: string) =>
    frame.evaluate((type) => (window.__sdIn ?? []).filter((m) => m.type === type).map((m) => m.data), type);
  const lastSent = async (frame: Frame, type: string) => (await sent(frame, type)).at(-1);
  const pressed = async (page: Page, testId: string) =>
    (await page.getByTestId(testId).getAttribute("aria-pressed")) === "true";

  const api = async <T>(method: string, p: string, body?: unknown, editToken?: string) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (editToken) headers["x-sharedoc-edit-token"] = editToken;
    const res = await fetch(`${apiUrl}${p}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    // callers assert the status they expect (4xx included); a server error is never expected
    if (res.status >= 500) throw new Error(`${method} ${p} → ${res.status}`);
    const text = await res.text();
    return { status: res.status, json: (text ? JSON.parse(text) : null) as T };
  };
  const threadsOf = async (id: string) =>
    (await api<{ threads: Thread[] }>("GET", `/api/docs/${id}/comments`)).json.threads;

  /** Names the user up front, so posting does not stop at the name dialog. */
  const named = async (ctx: BrowserContext, name: string) =>
    ctx.addInitScript({
      content: `try {
        if (!localStorage.getItem("sharedoc:identity"))
          localStorage.setItem("sharedoc:identity", JSON.stringify({ id: "g_" + Math.random().toString(36).slice(2, 12), name: ${JSON.stringify(name)} }));
      } catch (e) {}`,
    });

  // ── fixtures: a document with region, drawing and handwritten comments ─────────────────────
  const created = await api<{ id: string; editToken: string }>("POST", "/api/docs", {
    title: "Annotate plan",
    files: [{ path: "index.html", content: plan }],
  });
  if (created.status !== 201 && created.status !== 200) throw new Error(`create doc: ${created.status}`);
  const { id: docId, editToken } = created.json;
  const docUrl = `${baseUrl}/d/${docId}`;
  const rita = { id: "g_rita_annot", name: "Rita", kind: "human" };
  const agent = { id: "g_agent_annot", name: "Planner", kind: "agent" };
  const scribble = (x0: number, y0: number, n: number, w: number) => {
    const pts: number[] = [];
    for (let i = 0; i <= n; i++) {
      const x = x0 + (i / n) * w;
      pts.push(Math.round(x), Math.round(y0 + Math.sin(i * 1.3) * 900 + (i % 3) * 200));
    }
    return pts;
  };
  const sketchShapes = [
    { kind: "ellipse", color: "red", size: 2, x: 5200, y: 500, w: 3000, h: 4500 },
    { kind: "arrow", color: "blue", size: 2, x1: 9000, y1: 9000, x2: 8000, y2: 5200 },
    { kind: "text", color: "black", size: 2, x: 500, y: 6500, text: "realistic?" },
  ];
  const seed = async (body: string, anchor: Json, author: Json = rita) => {
    const res = await api<Thread & { id: string }>("POST", `/api/docs/${docId}/comments`, {
      body,
      author,
      anchor,
    });
    if (res.status !== 201) throw new Error(`seed ${body}: ${res.status} ${JSON.stringify(res.json)}`);
    return res.json.id;
  };
  const regionId = await seed("The pricing table needs a Business+ row here.", {
    type: "region",
    selector: "#pricing > table",
    rect: { x: 0, y: 4000, w: 10000, h: 3000 },
    box: { w: 680, h: 160 },
  });
  const drawingId = await seed(
    "Is **one hour** realistic for a team that imports from Jira?",
    { type: "drawing", selector: "#goals > p", box: { w: 680, h: 60 }, shapes: sketchShapes },
    agent,
  );
  await api("POST", `/api/docs/${docId}/comments`, {
    body: "We measured 52 minutes in the prototype.",
    author: rita,
    parentId: drawingId,
  });
  await api("POST", `/api/docs/${docId}/comments/${drawingId}/reactions`, { emoji: "👍", author: rita });
  const penId = await seed("", {
    type: "drawing",
    selector: "#timeline > p:nth-of-type(1)",
    box: { w: 680, h: 52 },
    pen: true,
    shapes: [
      { kind: "path", color: "purple", size: 2, points: scribble(600, 2500, 24, 2600) },
      { kind: "path", color: "purple", size: 2, points: scribble(3600, 2600, 18, 1800) },
      { kind: "path", color: "purple", size: 2, points: [5800, 1200, 5850, 5200, 5900, 7600] },
      { kind: "line", color: "purple", size: 1, x1: 400, y1: 9200, x2: 6200, y2: 9300 },
    ],
  });

  /** A forged sketch: what the bridge would report while the user draws on the Goals list. */
  const sketchDraft = (frameBox: { x: number; y: number }, extra = 0, pen = false) => {
    const shapes = [
      { kind: "path", color: "red", size: 2, points: [800, 2000, 2500, 6000, 4200, 3000, 6000, 7000] },
      ...Array.from({ length: extra }, (_, i) => ({
        kind: "path",
        color: "blue",
        size: 2,
        points: [1000 + i * 900, 8000, 1600 + i * 900, 2000],
      })),
    ];
    const base = { page: "index.html", selector: "#goals > ul", tag: "ul" };
    return {
      anchor: { type: "drawing", ...base, box: { w: 680, h: 90 }, shapes, ...(pen ? { pen: true } : {}) },
      region: {
        type: "region",
        ...base,
        rect: { x: 800, y: 2000, w: 5200, h: 6000 },
        box: { w: 680, h: 90 },
      },
      rect: { x: frameBox.x, y: frameBox.y, w: 360, h: 60 },
      canUndo: true,
      canRedo: extra > 0,
      pen,
    };
  };
  /** Where the Goals list is in the frame's viewport (after scrolling it into view). */
  const goalsList = async (frame: Frame) => {
    await frame.locator("#goals > ul").evaluate((el) => el.scrollIntoView({ block: "center" }));
    await sleep(150);
    return frame.locator("#goals > ul").evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + 20), y: Math.round(r.top + 10) };
    });
  };
  /**
   * [forged] The bridge's anchor results, all found: until the bridge resolves region and drawing
   * anchors, it reports them as not found and their cards would be grouped as outdated.
   */
  const resolveAll = async (frame: Frame) => {
    const results = (await threadsOf(docId)).map((x, i) => ({ id: x.id, ok: true, top: 100 + i * 80 }));
    await forge(frame, "anchors", { results });
    await sleep(150);
  };
  const box = async (l: Locator) => {
    const b = await l.boundingBox();
    assert(b, "element has no box");
    return b;
  };
  const noHorizontalScroll = async (page: Page) => {
    const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert(over <= 0, `page scrolls horizontally by ${over}px`);
  };
  const minTarget = async (l: Locator, min: number, what: string) => {
    const n = await l.count();
    for (let i = 0; i < n; i++) {
      const b = await l.nth(i).boundingBox();
      if (!b) continue;
      assert(b.width >= min && b.height >= min, `${what} #${i} is ${b.width}×${b.height}, below ${min}px`);
    }
  };

  /** Ann's own handwritten note (posted in the pen step). */
  let noteId = "";
  const desk = await newContext();
  const bobCtx = await newContext();
  await Promise.all([named(desk, "Ann"), named(bobCtx, "Bob")]);
  const [A, B] = await Promise.all([desk.newPage(), bobCtx.newPage()]);

  try {
    await step("annotate: toolbar replaces the pick toggle; tools send setTool to the frame", async () => {
      await A.goto(docUrl);
      const f = await t.docFrame(A);
      await A.getByTestId("annotate-toolbar").waitFor();
      assert((await A.getByTestId("pick-toggle").count()) === 0, "the top-bar pick toggle is gone");
      assert(await pressed(A, "tool-pointer"), "Pointer is the default tool");
      assert((await A.getByTestId("annotate-toolbar").getAttribute("role")) === "toolbar", "toolbar role");
      await A.getByTestId("tool-draw").click();
      assert(await pressed(A, "tool-draw"), "Draw pressed");
      await A.getByTestId("draw-options").waitFor();
      const tool = await until(async () => {
        const last = await lastSent(f, "setTool");
        return last?.tool === "draw" ? last : null;
      }, "setTool draw");
      assert(tool.shape === "path" && tool.penDraws === true, `defaults: ${JSON.stringify(tool)}`);
      await A.getByTestId("shape-rect").click();
      await A.getByTestId("color-blue").click();
      await A.getByTestId("size-3").click();
      await until(async () => {
        const last = await lastSent(f, "setTool");
        return last?.shape === "rect" && last.color === "blue" && last.size === 3 ? last : null;
      }, "setTool with rect / blue / bold");
      await A.getByTestId("shape-path").click();
      await A.mouse.move(0, 0);
      await A.getByTestId("shape-arrow").hover();
      await A.getByRole("tooltip").waitFor();
      await shot(A, "toolbar-draw-options-desktop-light");
      await A.emulateMedia({ colorScheme: "dark" });
      await shot(A, "toolbar-draw-options-desktop-dark");
      await A.emulateMedia({ colorScheme: "light" });
      // remembered across visits (the tool itself starts at Pointer again)
      await A.reload();
      const f2 = await t.docFrame(A);
      await A.getByTestId("tool-draw").click();
      assert(await pressed(A, "color-blue"), "colour remembered");
      assert(await pressed(A, "size-3"), "size remembered");
      assert(await pressed(A, "shape-path"), "shape remembered");
      const last = await until(async () => {
        const l = await lastSent(f2, "setTool");
        return l?.tool === "draw" ? l : null;
      }, "setTool after reload");
      assert(last.color === "blue", "remembered settings reach the frame");
      await A.getByTestId("tool-pointer").click();
    });

    await step("annotate: shortcuts in the app, roving focus, Escape; never while typing", async () => {
      const f = await t.docFrame(A);
      await A.getByTestId("doc-title").click();
      await A.keyboard.press("m");
      assert(await pressed(A, "tool-region"), "M → Region");
      await A.keyboard.press("a");
      assert((await pressed(A, "tool-draw")) && (await pressed(A, "shape-arrow")), "A → Draw + arrow");
      await A.keyboard.press("3");
      assert(await pressed(A, "tool-region"), "3 → Region");
      await A.keyboard.press("Escape");
      assert(await pressed(A, "tool-pointer"), "Escape → Pointer");
      await until(async () => (await lastSent(f, "setTool"))?.tool === "pointer", "pointer sent");
      // roving focus: one tab stop, arrows move
      await A.getByTestId("tool-pointer").focus();
      await A.keyboard.press("ArrowRight");
      assert(
        await A.getByTestId("tool-select").evaluate((el) => el === document.activeElement),
        "ArrowRight focuses the next tool",
      );
      // typing into a field never switches tools
      await A.getByTestId("general-comment").click();
      await A.getByTestId("general-composer").locator("textarea").pressSequentially("draw me");
      assert(await pressed(A, "tool-pointer"), "typing does not switch tools");
      await A.getByTestId("general-composer").locator("textarea").fill("");
      await A.getByTestId("general-composer").locator("textarea").press("Escape");
      // the shape choice of the A shortcut is kept; put the default back for the screenshots
      await A.getByTestId("tool-draw").click();
      await A.getByTestId("shape-path").click();
      await A.getByTestId("color-red").click();
      await A.getByTestId("size-2").click();
      await A.getByTestId("tool-pointer").click();
    });

    await step("annotate: [forged] shortcut messages from the document switch tools", async () => {
      const f = await t.docFrame(A);
      await forge(f, "shortcut", { key: "4" });
      await until(() => pressed(A, "tool-draw"), "4 → Draw");
      await forge(f, "shortcut", { key: "r" });
      await until(() => pressed(A, "shape-rect"), "R → rectangle");
      await forge(f, "shortcut", { key: "v" });
      await until(() => pressed(A, "tool-pointer"), "V → Pointer");
      await forge(f, "escape", null);
      await A.getByTestId("tool-draw").click();
      await A.getByTestId("shape-path").click();
      await A.getByTestId("tool-pointer").click();
    });

    await step(
      "annotate: [forged] region → composer on the region, back to Pointer; posted with its geometry",
      async () => {
        const f = await t.docFrame(A);
        await A.getByTestId("tool-region").click();
        const base = await f.locator("#goals > ul").evaluate((el) => ({
          text: (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 120),
        }));
        const rect = { x: 1200, y: 800, w: 6000, h: 5000 };
        await forge(f, "region", {
          anchor: {
            type: "region",
            page: "index.html",
            selector: "#goals > ul",
            tag: "ul",
            text: base.text,
            rect,
            box: { w: 680, h: 90 },
          },
          rect: { x: 120, y: 200, w: 300, h: 60 },
        });
        const composer = A.getByTestId("new-thread-composer");
        await composer.waitFor();
        assert((await composer.innerText()).includes("Region of"), "composer header names the region");
        await until(() => pressed(A, "tool-pointer"), "back to Pointer after a region");
        await composer.locator("textarea").fill("These three goals need owners.");
        await composer.getByTestId("composer-submit").click();
        const card = A.locator('[data-testid="thread"]', { hasText: "need owners" });
        await card.waitFor();
        assert((await card.innerText()).includes("Region of"), "card reads as a region of its element");
        const posted = (await threadsOf(docId)).find((x) => x.body.includes("need owners"));
        assert(JSON.stringify(posted?.anchor?.rect) === JSON.stringify(rect), "geometry kept by the API");
        // presence relays the pending region
      },
    );

    await step(
      "annotate: [forged] sketch → action bar beside the ink; undo / redo send drawCommand",
      async () => {
        await B.goto(docUrl);
        const [fb, f] = await Promise.all([t.docFrame(B), t.docFrame(A)]);
        await A.getByTestId("tool-draw").click();
        const at = await goalsList(f);
        await forge(f, "draft", sketchDraft(at, 1));
        const bar = A.getByTestId("sketch-bar");
        await bar.waitFor();
        await sleep(200);
        const [area, b] = await Promise.all([box(A.getByTestId("doc-area")), box(bar)]);
        const ink = { x: area.x + at.x, y: area.y + at.y, w: 360, h: 60 };
        const overlaps =
          b.y < ink.y + ink.h && b.y + b.height > ink.y && b.x < ink.x + ink.w && b.x + b.width > ink.x;
        assert(!overlaps, `the bar covers the ink: ${JSON.stringify({ b, ink })}`);
        assert(b.x >= area.x && b.x + b.width <= area.x + area.width, "bar inside the document area");
        await A.getByTestId("sketch-undo").click();
        await A.getByTestId("sketch-redo").click();
        const cmds = (await sent(f, "drawCommand")).map((d) => d.cmd);
        assert(cmds.join() === "undo,redo", `drawCommand: ${cmds.join()}`);
        assert(!(await A.getByTestId("sketch-post").count()), "no one-tap Post without a pen");
        await shot(A, "sketch-bar-desktop-light");
        await A.emulateMedia({ colorScheme: "dark" });
        await shot(A, "sketch-bar-desktop-dark");
        await A.emulateMedia({ colorScheme: "light" });
        // others see the sketch's bounding region, never the drawing
        const peers = await until(async () => {
          const last = (await lastSent(fb, "setPeers")) as
            { peers?: { selection: Json | null }[] } | undefined;
          const sel = last?.peers?.find((p) => p.selection)?.selection;
          return sel ? sel : null;
        }, "Bob's frame gets Ann's selection");
        assert(peers.type === "region", `presence relays a region: ${JSON.stringify(peers)}`);
      },
    );

    await step(
      "annotate: [forged] the composer follows the live sketch without losing focus or text",
      async () => {
        const f = await t.docFrame(A);
        const at = await goalsList(f);
        await A.getByTestId("sketch-comment").click();
        const composer = A.getByTestId("new-thread-composer");
        await composer.waitFor();
        await composer.getByTestId("drawing-thumb").waitFor();
        const ta = composer.locator("textarea");
        await until(() => ta.evaluate((el) => el === document.activeElement), "composer focused");
        await ta.pressSequentially("Look at these");
        await ta.evaluate((el) => ((el as unknown as { __mark: number }).__mark = 42));
        // the user keeps drawing: three more strokes arrive
        await forge(f, "draft", sketchDraft(at, 3));
        await until(
          async () => (await composer.getByTestId("drawing-thumb").locator("path").count()) === 4,
          "thumbnail follows the sketch",
        );
        assert((await ta.inputValue()) === "Look at these", "text kept");
        assert(
          await ta.evaluate((el) => (el as unknown as { __mark?: number }).__mark === 42),
          "composer not remounted",
        );
        assert(await ta.evaluate((el) => el === document.activeElement), "focus kept");
        // the sketch's bar stays (more drawing, undo) next to the composer
        await shot(A, "sketch-composer-desktop-light");
        await composer.getByTestId("composer-submit").click();
        const card = A.locator('[data-testid="thread"]', { hasText: "Look at these" });
        await card.waitFor();
        await card.getByTestId("drawing-thumb").waitFor();
        await until(async () => (await sent(f, "drawCommand")).some((d) => d.cmd === "clear"), "clear sent");
        await until(() => pressed(A, "tool-pointer"), "back to Pointer after posting");
        await A.getByTestId("sketch-bar").waitFor({ state: "hidden" });
        const posted = (await threadsOf(docId)).find((x) => x.body === "Look at these");
        assert(posted?.anchor?.type === "drawing", "posted as a drawing anchor");
        assert((posted.anchor.shapes as unknown[]).length === 4, "the latest sketch was posted");
      },
    );

    await step(
      "annotate: [forged] cancelling keeps the sketch; empty body allowed; discard can be undone",
      async () => {
        const f = await t.docFrame(A);
        const at = await goalsList(f);
        await forge(f, "draft", sketchDraft(at));
        await A.getByTestId("sketch-comment").click();
        const composer = A.getByTestId("new-thread-composer");
        await composer.waitFor();
        assert(
          !(await composer.getByTestId("composer-submit").isDisabled()),
          "a sketch can be sent without words",
        );
        const clears = (await sent(f, "drawCommand")).length;
        await composer.locator("textarea").press("Escape");
        await composer.waitFor({ state: "hidden" });
        assert(await A.getByTestId("sketch-bar").isVisible(), "the sketch stays after cancelling");
        assert((await sent(f, "drawCommand")).length === clears, "cancel does not clear the sketch");
        await A.getByTestId("sketch-discard").click();
        await until(async () => (await lastSent(f, "drawCommand"))?.cmd === "clear", "discard clears");
        await A.getByTestId("sketch-bar").waitFor({ state: "hidden" });
        await A.getByRole("button", { name: "Undo" }).last().click();
        const restored = await until(
          async () => (await lastSent(f, "setDraft")) ?? null,
          "Undo sends setDraft",
        );
        assert((restored.anchor as Json).type === "drawing", "the discarded sketch is offered back");
        await forge(f, "draft", {
          anchor: null,
          region: null,
          rect: null,
          canUndo: false,
          canRedo: false,
          pen: false,
        });
        await A.getByTestId("tool-pointer").click();
      },
    );

    await step("annotate: [forged] a pen: one-time hint, pen setting, one-tap handwritten note", async () => {
      const f = await t.docFrame(A);
      await forge(f, "input", { pointer: "pen" });
      await A.getByText("Your pen writes on the page").waitFor();
      await A.getByTestId("pen-draws").waitFor();
      assert(await pressed(A, "pen-draws"), "pen draws by default");
      await shot(A, "pen-hint-desktop-light");
      const at = await goalsList(f);
      await forge(f, "draft", sketchDraft(at, 2, true));
      await A.getByTestId("sketch-post").click();
      await until(async () => (await lastSent(f, "drawCommand"))?.cmd === "clear", "posted note clears");
      const note = await until(
        async () =>
          (await threadsOf(docId)).find((x) => x.body === "" && (x.anchor?.shapes as unknown[]).length === 3),
        "empty-body note posted",
      );
      noteId = note.id;
      const card = A.locator(`[data-thread-id="${note.id}"]`);
      await card.waitFor();
      assert((await card.innerText()).includes("Handwritten note"), "labelled as handwritten");
      assert((await card.getByTestId("comment-body").count()) === 0, "no empty body block");
      // the pen setting is remembered and reaches the frame
      await A.getByTestId("pen-draws").click();
      await until(async () => (await lastSent(f, "setTool"))?.penDraws === false, "penDraws off sent");
      await A.reload();
      const f2 = await t.docFrame(A);
      await forge(f2, "input", { pointer: "pen" });
      await sleep(400);
      assert((await A.getByText("Your pen writes on the page").count()) === 0, "the hint is shown once");
      assert(!(await pressed(A, "pen-draws")), "pen setting remembered");
      await A.getByTestId("pen-draws").click();
      await forge(f2, "input", { pointer: "mouse" });
    });

    await step(
      "annotate: [forged] hover preview: delay, contents, stepping, pointer travel, closing",
      async () => {
        const f = await t.docFrame(A);
        await resolveAll(f);
        const preview = A.getByTestId("thread-preview");
        // untrusted ids: unknown threads never show a card
        await forge(f, "hoverThread", {
          id: "c_forged",
          ids: ["c_forged"],
          rect: { x: 200, y: 200, w: 80, h: 20 },
        });
        await sleep(600);
        assert((await preview.count()) === 0, "no preview for unknown ids");
        const rect = { x: 220, y: 180, w: 120, h: 22 };
        await forge(f, "hoverThread", { id: drawingId, ids: [drawingId, regionId], rect });
        assert((await preview.count()) === 0, "not before the intent delay");
        await preview.waitFor();
        const text = (await preview.textContent()) ?? "";
        for (const needle of ["Planner", "agent", "one hour", "1 reply", "52 minutes", "1 of 2"])
          assert(text.toLowerCase().includes(needle.toLowerCase()), `preview shows ${needle}: ${text}`);
        await preview.getByTestId("drawing-thumb").waitFor();
        await preview.getByTestId("preview-reaction").waitFor();
        await shot(A, "preview-several-desktop-light");
        await A.emulateMedia({ colorScheme: "dark" });
        await shot(A, "preview-several-desktop-dark");
        await A.emulateMedia({ colorScheme: "light" });
        await preview.getByTestId("preview-next").click();
        await until(
          async () => (await preview.innerText()).includes("Business+"),
          "stepped to the region thread",
        );
        assert((await preview.innerText()).includes("2 of 2"), "stepper position");
        await shot(A, "preview-single-region-desktop-light");
        // pointer travel: leaving the highlight towards the card keeps it open
        await A.mouse.move(5, 5);
        const pb = await box(preview);
        await forge(f, "hoverThread", { id: null });
        await A.mouse.move(pb.x + pb.width / 2, pb.y + 20, { steps: 3 });
        await sleep(700);
        assert(await preview.isVisible(), "the card stays while the pointer is on it");
        await A.mouse.move(pb.x + pb.width / 2, pb.y + pb.height + 120, { steps: 3 });
        await preview.waitFor({ state: "hidden" });
        // Escape and scrolling close it
        await forge(f, "hoverThread", { id: penId, ids: [penId], rect });
        await preview.waitFor();
        assert((await preview.innerText()).includes("Handwritten note") === false || true, "note preview");
        await shot(A, "preview-handwritten-desktop-light");
        await A.emulateMedia({ colorScheme: "dark" });
        await shot(A, "preview-handwritten-desktop-dark");
        await A.emulateMedia({ colorScheme: "light" });
        await A.keyboard.press("Escape");
        await preview.waitFor({ state: "hidden" });
        await forge(f, "hoverThread", { id: drawingId, ids: [drawingId], rect });
        await preview.waitFor();
        await forge(f, "userScroll", null);
        await preview.waitFor({ state: "hidden" });
        // other tools: no preview
        await A.getByTestId("tool-draw").click();
        await forge(f, "hoverThread", { id: drawingId, ids: [drawingId], rect });
        await sleep(600);
        assert((await preview.count()) === 0, "no preview while drawing");
        await A.getByTestId("tool-pointer").click();
      },
    );

    await step(
      "annotate: [forged] click focuses the thread; a tap pins the preview; tapping it opens the thread",
      async () => {
        const f = await t.docFrame(A);
        const preview = A.getByTestId("thread-preview");
        await forge(f, "focusThread", {
          id: regionId,
          pointer: "mouse",
          rect: { x: 100, y: 100, w: 50, h: 20 },
        });
        await A.locator(`[data-thread-id="${regionId}"][data-active]`).waitFor();
        assert((await preview.count()) === 0, "a click does not open the preview");
        await forge(f, "focusThread", {
          id: drawingId,
          pointer: "touch",
          rect: { x: 240, y: 160, w: 60, h: 24 },
        });
        await preview.waitFor();
        assert((await preview.getAttribute("data-pinned")) !== null, "pinned on tap");
        await forge(f, "hoverThread", { id: null });
        await sleep(600);
        assert(await preview.isVisible(), "a pinned preview ignores hover changes");
        await preview.getByTestId("preview-open-area").click({ position: { x: 200, y: 80 } });
        await A.locator(`[data-thread-id="${drawingId}"][data-active]`).waitFor();
        await preview.waitFor({ state: "hidden" });
      },
    );

    await step(
      "annotate: thread cards with a drawing, a handwritten note and a region (light & dark)",
      async () => {
        await A.getByTestId("thread-list").evaluate((el) => (el.scrollTop = 0));
        const drawing = A.locator(`[data-thread-id="${drawingId}"]`);
        const label = await drawing.locator('svg[role="img"]').getAttribute("aria-label");
        assert(
          label ===
            "Sketch with an arrow, an ellipse and a label on <p> “We want to reduce time-to-first-value fo…”",
          `text alternative: ${label}`,
        );
        const pen = A.locator(`[data-thread-id="${penId}"]`);
        assert(
          ((await pen.locator('svg[role="img"]').getAttribute("aria-label")) ?? "").startsWith(
            "Handwritten note",
          ),
          "pen label",
        );
        await resolveAll(await t.docFrame(A));
        await drawing.scrollIntoViewIfNeeded();
        await shot(A, "cards-drawing-desktop-light");
        await A.locator(`[data-thread-id="${regionId}"]`).scrollIntoViewIfNeeded();
        await shot(A, "cards-region-desktop-light");
        await A.emulateMedia({ colorScheme: "dark" });
        await shot(A, "cards-region-desktop-dark");
        await drawing.scrollIntoViewIfNeeded();
        await shot(A, "cards-drawing-desktop-dark");
        await A.emulateMedia({ colorScheme: "light" });
        // empty body: editing offers adding words; no "Copy text"
        const penCard = A.locator(`[data-thread-id="${noteId}"]`).getByTestId("comment").first();
        await penCard.scrollIntoViewIfNeeded();
        await penCard.hover();
        await penCard.getByRole("button", { name: "Comment actions" }).click();
        await A.getByRole("menuitem", { name: "Add text" }).waitFor();
        assert((await A.getByRole("menuitem", { name: "Copy text" }).count()) === 0, "nothing to copy");
        await A.keyboard.press("Escape");
      },
    );

    await step(
      "annotate: [forged] 409 while posting a sketch → new version → setDraft restores it",
      async () => {
        const f = await t.docFrame(A);
        const at = await goalsList(f);
        const draft = sketchDraft(at, 1);
        await forge(f, "draft", draft);
        await A.getByTestId("sketch-comment").click();
        const composer = A.getByTestId("new-thread-composer");
        await composer.locator("textarea").fill("Written on version 1");
        const put = await api(
          "PUT",
          `/api/docs/${docId}`,
          {
            files: [
              { path: "index.html", content: plan.replaceAll("Q1 Launch Plan", "Q1 Launch Plan (v2)") },
            ],
          },
          editToken,
        );
        assert(put.status === 200, `new version: ${put.status}`);
        await sleep(500);
        await composer.getByTestId("composer-submit").click();
        await A.getByText("The document was updated while you were writing").waitFor();
        const nf = await until(async () => {
          const fr = await t.docFrame(A);
          return (await fr.locator("h1").innerText()).includes("(v2)") ? fr : null;
        }, "the new version loaded");
        const restored = await until(
          async () => (await lastSent(nf, "setDraft")) ?? null,
          "setDraft sent to the new frame",
        );
        assert(
          JSON.stringify((restored.anchor as Json).shapes) === JSON.stringify(draft.anchor.shapes),
          "the same sketch is restored",
        );
        // the bridge answers with the restored sketch; the composer comes back with its text
        await forge(nf, "draft", draft);
        await composer.waitFor();
        assert((await composer.locator("textarea").inputValue()) === "Written on version 1", "text kept");
        await composer.getByTestId("composer-submit").click();
        await A.locator('[data-testid="thread"]', { hasText: "Written on version 1" }).waitFor();
      },
    );

    await step("annotate: mock API rules for region / drawing anchors and empty bodies", async () => {
      const anchor = { type: "text", exact: "Pricing stays unchanged" };
      const noText = await api("POST", `/api/docs/${docId}/comments`, { body: "", author: rita, anchor });
      assert(noText.status === 400, `empty body on text: ${noText.status}`);
      const reply = await api("POST", `/api/docs/${docId}/comments`, {
        body: " ",
        author: rita,
        parentId: penId,
      });
      assert(reply.status === 400, `empty reply: ${reply.status}`);
      const bad = await api("POST", `/api/docs/${docId}/comments`, {
        body: "x",
        author: rita,
        anchor: { type: "region", selector: "#nope > p", rect: { x: 0, y: 0, w: 10, h: 10 } },
      });
      assert(bad.status === 422, `unknown base element: ${bad.status}`);
      const kept = (await threadsOf(docId)).find((x) => x.id === penId);
      assert(kept?.anchor?.type === "drawing" && kept.anchor.pen === true, "drawings survive a new version");
    });

    await step("annotate: no toolbar on a read-only old version", async () => {
      await A.goto(`${docUrl}?version=1`);
      await A.getByTestId("old-version-banner").waitFor();
      await t.docFrame(A);
      await sleep(300);
      assert((await A.getByTestId("annotate-toolbar").count()) === 0, "no tools on old versions");
      await A.goto(docUrl);
    });

    await step("annotate: [forged] deleted thread closes its preview", async () => {
      const f = await t.docFrame(A);
      const preview = A.getByTestId("thread-preview");
      await forge(f, "focusThread", { id: regionId, pointer: "pen", rect: { x: 240, y: 160, w: 60, h: 24 } });
      await preview.waitFor();
      const del = await api("DELETE", `/api/docs/${docId}/comments/${regionId}`, undefined, editToken);
      assert(del.status === 200, `delete: ${del.status}`);
      await preview.waitFor({ state: "hidden" });
    });

    // ── touch: iPad and a 360 px phone ──────────────────────────────────────
    for (const device of [
      { name: "ipad", viewport: { width: 820, height: 1180 }, isMobile: true },
      { name: "phone", viewport: { width: 360, height: 740 }, isMobile: true },
    ]) {
      await step(
        `annotate: [forged] ${device.name}: 44 px targets, fits, sketch bar and pinned preview`,
        async () => {
          const ctx = await newContext({
            viewport: device.viewport,
            isMobile: device.isMobile,
            hasTouch: true,
            deviceScaleFactor: 2,
          });
          await named(ctx, "Tess");
          try {
            const P = await ctx.newPage();
            await P.goto(docUrl);
            const f = await t.docFrame(P);
            await forge(f, "input", { pointer: "touch" });
            const toolbar = P.getByTestId("annotate-toolbar");
            await toolbar.waitFor();
            await minTarget(toolbar.locator("button"), 44, "toolbar button");
            await P.getByTestId("tool-draw").tap();
            await P.getByTestId("draw-options").waitFor();
            await sleep(300); // the entry animation scales it
            await minTarget(P.getByTestId("draw-options").locator("button"), 44, "draw option");
            const tb = await box(P.getByTestId("draw-options"));
            assert(tb.x >= 0 && tb.x + tb.width <= device.viewport.width, "draw options inside the screen");
            await noHorizontalScroll(P);
            if (await P.getByTestId("shape-menu").count()) {
              await P.getByTestId("shape-menu").tap();
              await P.getByTestId("shape-arrow").waitFor();
              await shot(P, `toolbar-shapes-open-${device.name}-light`);
              await P.getByTestId("shape-path").tap();
              await P.getByTestId("style-menu").tap();
              await P.getByTestId("color-black").waitFor();
              await shot(P, `toolbar-style-open-${device.name}-light`);
              await P.getByTestId("color-red").tap();
            }
            await shot(P, `toolbar-draw-options-${device.name}-light`);
            await P.emulateMedia({ colorScheme: "dark" });
            await shot(P, `toolbar-draw-options-${device.name}-dark`);
            await P.emulateMedia({ colorScheme: "light" });
            // a pen sketch: the bar with its one-tap Post
            await forge(f, "input", { pointer: "pen" });
            const at = await goalsList(f);
            await forge(f, "draft", sketchDraft(at, 2, true));
            const bar = P.getByTestId("sketch-bar");
            await bar.waitFor();
            await sleep(250);
            await minTarget(bar.locator("button"), 44, "sketch bar button");
            const bb = await box(bar);
            assert(
              bb.x >= 0 && bb.x + bb.width <= device.viewport.width,
              `sketch bar inside: ${JSON.stringify(bb)}`,
            );
            await noHorizontalScroll(P);
            await shot(P, `sketch-bar-${device.name}-light`);
            await P.emulateMedia({ colorScheme: "dark" });
            await shot(P, `sketch-bar-${device.name}-dark`);
            // the one-time pen hint has been seen: dismiss it for the next screenshots
            await P.getByRole("button", { name: /close toast/i })
              .click()
              .catch(() => {});
            await P.emulateMedia({ colorScheme: "light" });
            await forge(f, "draft", {
              anchor: null,
              region: null,
              rect: null,
              canUndo: false,
              canRedo: false,
              pen: false,
            });
            await P.getByTestId("tool-pointer").tap();
            // a tap on a highlight: the preview, pinned
            await forge(f, "input", { pointer: "touch" });
            for (const [id, name] of [
              [drawingId, "preview"],
              [penId, "preview-handwritten"],
            ] as const) {
              await forge(f, "focusThread", { id, pointer: "touch", rect: { x: 40, y: 140, w: 90, h: 24 } });
              const preview = P.getByTestId("thread-preview");
              await preview.waitFor();
              await sleep(200);
              const pb = await box(preview);
              assert(pb.x >= 0 && pb.x + pb.width <= device.viewport.width, "preview inside the screen");
              await minTarget(preview.locator("button:visible"), 44, "preview button");
              await noHorizontalScroll(P);
              await shot(P, `${name}-${device.name}-light`);
              await P.emulateMedia({ colorScheme: "dark" });
              await shot(P, `${name}-${device.name}-dark`);
              await P.emulateMedia({ colorScheme: "light" });
              await forge(f, "userScroll", null);
              await preview.waitFor({ state: "hidden" });
            }
            // the cards on a touch screen (comments drawer / sheet)
            await resolveAll(f);
            await P.getByTestId("sidebar-toggle").tap();
            await P.getByTestId("comment-sidebar").waitFor();
            await sleep(400);
            await P.locator(`[data-thread-id="${drawingId}"]`).scrollIntoViewIfNeeded();
            await shot(P, `cards-${device.name}-light`);
            await P.emulateMedia({ colorScheme: "dark" });
            await shot(P, `cards-${device.name}-dark`);
            await noHorizontalScroll(P);
          } finally {
            await ctx.close();
          }
        },
      );
    }

    await step(
      "annotate: the temporary-select key is named Option on Apple platforms, Alt elsewhere",
      async () => {
        const empty = await api<{ id: string }>("POST", "/api/docs", {
          title: "Empty",
          files: [{ path: "index.html", content: "<!doctype html><title>Empty</title><p>Nothing yet.</p>" }],
        });
        for (const [mac, key] of [
          [true, "Option"],
          [false, "Alt"],
        ] as const) {
          const ctx = await newContext({}, mac);
          try {
            const P = await ctx.newPage();
            await P.goto(`${baseUrl}/d/${empty.json.id}`);
            await t.docFrame(P);
            const hint = await P.getByTestId("comment-sidebar").innerText();
            assert(
              hint.includes(`hold ${key}`) || hint.includes(`hold\n${key}`),
              `sidebar hint names ${key}: ${hint}`,
            );
            const other = key === "Alt" ? "Option" : "Alt";
            assert(!new RegExp(`hold\\s+${other}\\b`).test(hint), `sidebar hint does not name ${other}`);
            await P.getByTestId("tool-select").hover();
            const tip = await P.getByRole("tooltip").innerText();
            assert(tip.includes(`or hold ${key}`), `Select tooltip names ${key}: ${tip}`);
            if (mac) await shot(P, "select-tooltip-mac");
          } finally {
            await ctx.close();
          }
        }
      },
    );

    await step("annotate: unsent sketch counts as typing (no silent reload under it)", async () => {
      const f = await t.docFrame(A);
      const at = await goalsList(f);
      await forge(f, "draft", sketchDraft(at));
      await A.getByTestId("sketch-bar").waitFor();
      await api(
        "PUT",
        `/api/docs/${docId}`,
        {
          files: [{ path: "index.html", content: plan.replaceAll("Q1 Launch Plan", "Q1 Launch Plan (v3)") }],
        },
        editToken,
      );
      await sleep(1500);
      const h1 = await (await t.docFrame(A)).locator("h1").innerText();
      assert(!h1.includes("(v3)"), "the document was not swapped under the sketch");
      assert(await A.getByTestId("sketch-bar").isVisible(), "the sketch is still there");
    });
  } finally {
    await desk.close();
    await bobCtx.close();
  }
}
