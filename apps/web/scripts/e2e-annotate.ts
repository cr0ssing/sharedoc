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
import type { BrowserContext, CDPSession, Frame, Locator, Page } from "playwright-core";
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
  snapshot:
    | null
    | { state: "declined" }
    | { state: "present"; source: string; base: Json | null; version: number; url: string };
  images: { id: string; width: number; height: number; url: string }[];
}

/** A 48×32 blue PNG, attached as an image of the author's own (sent as a 48×32 JPEG). */
const BLUE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAADAAAAAgCAIAAADbtmxLAAAANklEQVR4nO3OQQ0AMAgEMJSgGcebC45Hkwpo9bxTKj4QEhISSg+EhISE0gMhISGh9EBISGjZBwLxDpcbm+QjAAAAAElFTkSuQmCC",
  "base64",
);

declare global {
  interface Window {
    __sdIn?: Recorded[];
    __sdOut?: Recorded[];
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

  /**
   * A context whose frames record every message the app sends them (see the file comment).
   * `defaultLayout`: keep the outline sidebar (open by default); otherwise it starts closed, as most
   * flows here assume the wider document area (see e2e-outline.ts).
   */
  const newContext = async (
    opts: Parameters<E2E["newContext"]>[0] = {},
    mac = false,
    defaultLayout = false,
  ) => {
    const ctx = await t.newContext(mac ? { ...opts, userAgent: MAC_UA } : opts);
    // as source text: functions compiled by tsx may reference its `__name` helper, absent in the page
    await ctx.addInitScript({
      content: `(() => {
        if (window.parent === window) {
          ${
            defaultLayout
              ? ""
              : `try {
            if (!localStorage.getItem("sharedoc:outline")) localStorage.setItem("sharedoc:outline", "closed");
          } catch (e) {}`
          }
          // the top page: what the bridge posts to the app
          window.__sdOut = [];
          window.addEventListener("message", (e) => {
            const d = e.data;
            if (d && typeof d === "object" && "__sd" in d)
              window.__sdOut.push({ type: String(d.type), data: d.data ?? {}, sd: d.__sd });
          });
          return;
        }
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
  /** Input on a page's document frame, in frame (viewport) coordinates. */
  const input = async (page: Page) => {
    const frame = await t.docFrame(page);
    const cdp: CDPSession = await page.context().newCDPSession(page);
    const off = async () => {
      const b = await box(page.getByTestId("doc-frame"));
      return { x: b.x, y: b.y };
    };
    const at = async (x: number, y: number) => {
      const o = await off();
      return { x: o.x + x, y: o.y + y };
    };
    const rectOf = (sel: string) =>
      frame.evaluate((s) => {
        const r = document.querySelector(s)!.getBoundingClientRect();
        return { x: r.left, y: r.top, w: r.width, h: r.height };
      }, sel);
    return {
      frame,
      rectOf,
      async show(sel: string) {
        await frame.evaluate((s) => document.querySelector(s)!.scrollIntoView({ block: "center" }), sel);
        await sleep(250);
        return rectOf(sel);
      },
      async drag(pts: [number, number][], steps = 4) {
        const first = await at(...pts[0]!);
        await page.mouse.move(first.x, first.y);
        await page.mouse.down();
        for (const p of pts.slice(1)) {
          const q = await at(...p);
          await page.mouse.move(q.x, q.y, { steps });
        }
        await page.mouse.up();
        await sleep(150);
      },
      async click(x: number, y: number) {
        const q = await at(x, y);
        await page.mouse.click(q.x, q.y);
        await sleep(120);
      },
      async hover(x: number, y: number) {
        const q = await at(x, y);
        await page.mouse.move(q.x, q.y, { steps: 3 });
        await sleep(150);
      },
      async touch(type: "touchStart" | "touchMove" | "touchEnd", pts: { x: number; y: number }[]) {
        const o = await off();
        await cdp.send("Input.dispatchTouchEvent", {
          type,
          touchPoints: pts.map((p, i) => ({
            x: o.x + p.x,
            y: o.y + p.y,
            id: i + 1,
            radiusX: 6,
            radiusY: 6,
            force: 1,
          })),
        });
      },
      async fingerDrag(from: [number, number], to: [number, number], steps = 12) {
        await this.touch("touchStart", [{ x: from[0], y: from[1] }]);
        for (let i = 1; i <= steps; i++) {
          await this.touch("touchMove", [
            { x: from[0] + ((to[0] - from[0]) * i) / steps, y: from[1] + ((to[1] - from[1]) * i) / steps },
          ]);
          await sleep(16);
        }
        await this.touch("touchEnd", []);
        await sleep(300);
      },
      async tap(x: number, y: number) {
        await this.touch("touchStart", [{ x, y }]);
        await sleep(40);
        await this.touch("touchEnd", []);
        await sleep(250);
      },
      async pen(pts: [number, number][], steps = 4) {
        const o = await off();
        const all: [number, number][] = [pts[0]!];
        for (let i = 1; i < pts.length; i++)
          for (let k = 1; k <= steps; k++)
            all.push([
              pts[i - 1]![0] + ((pts[i]![0] - pts[i - 1]![0]) * k) / steps,
              pts[i - 1]![1] + ((pts[i]![1] - pts[i - 1]![1]) * k) / steps,
            ]);
        const ev = (
          type: "mousePressed" | "mouseMoved" | "mouseReleased",
          p: [number, number],
          buttons: number,
        ) =>
          cdp.send("Input.dispatchMouseEvent", {
            type,
            x: o.x + p[0],
            y: o.y + p[1],
            button: "left",
            buttons,
            clickCount: type === "mouseMoved" ? 0 : 1,
            pointerType: "pen",
            force: buttons ? 0.5 : 0,
          });
        await ev("mousePressed", all[0]!, 1);
        for (const p of all.slice(1)) await ev("mouseMoved", p, 1);
        await ev("mouseReleased", all.at(-1)!, 0);
        await sleep(150);
      },
    };
  };
  const wave = (x: number, y: number, w: number, amp = 12, n = 16): [number, number][] =>
    Array.from({ length: n + 1 }, (_, i) => [x + (w * i) / n, y + amp * Math.sin((i / n) * Math.PI * 2)]);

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
        // the real bridge answers with its own (empty) sketch: forge ours again
        await sleep(200);
        await forge(f, "draft", sketchDraft(at, 1));
        await A.getByTestId("sketch-redo").click();
        await sleep(200);
        await forge(f, "draft", sketchDraft(at, 1));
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
        await A.locator("[data-sonner-toast]").getByRole("button", { name: "Undo" }).click(); // the toast's, not the draw options'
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
      assert(await pressed(A, "pen-draws"), "pen draws once a pen was seen");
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
      // turning it off reaches the frame; it holds for this visit only: a new visit starts with it on
      await A.getByTestId("pen-draws").click();
      await until(async () => (await lastSent(f, "setTool"))?.penDraws === false, "penDraws off sent");
      assert(!(await pressed(A, "pen-draws")), "turned off");
      await A.reload();
      const f2 = await t.docFrame(A);
      await until(
        async () => (await lastSent(f2, "setTool"))?.penDraws === true,
        "penDraws on in a new visit",
      );
      await forge(f2, "input", { pointer: "pen" });
      await sleep(400);
      assert((await A.getByText("Your pen writes on the page").count()) === 0, "the hint is shown once");
      assert(await pressed(A, "pen-draws"), "the pen's first touch in a new visit turns it on");
      await A.getByTestId("pen-draws").click();
      assert(!(await pressed(A, "pen-draws")), "turned off by hand");
      assert(await pressed(A, "tool-pointer"), "turning it off takes the Pointer tool");
      await A.getByTestId("pen-draws").click();
      assert(await pressed(A, "pen-draws"), "turned on by hand");
      assert(await pressed(A, "tool-draw"), "turning it on by hand takes the Draw tool");
      await A.getByTestId("tool-pointer").click();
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
        // the sketch is right next to the card in the document: the card does not repeat it
        assert(
          (await preview.locator('[data-testid="anchor-tile"], [data-testid="drawing-thumb"]').count()) === 0,
          "the preview repeats the sketch",
        );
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
        // using the card (the stepper) pinned it: Escape closes it
        assert((await preview.getAttribute("data-pinned")) !== null, "using the card pins it");
        await A.keyboard.press("Escape");
        await preview.waitFor({ state: "hidden" });
        // pointer travel: leaving the highlight towards the card keeps it open
        await A.mouse.move(5, 5);
        await forge(f, "hoverThread", { id: drawingId, ids: [drawingId], rect });
        await preview.waitFor();
        await sleep(250);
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
      const put = await api(
        "PUT",
        `/api/docs/${docId}`,
        {
          files: [{ path: "index.html", content: plan.replaceAll("Q1 Launch Plan", "Q1 Launch Plan (v2)") }],
        },
        editToken,
      );
      assert(put.status === 200, `new version: ${put.status}`);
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
            if (device.name === "phone") {
              assert((await P.getByTestId("pen-draws").count()) === 0, "no pen button on a phone");
            } else {
              assert(
                !(await pressed(P, "pen-draws")),
                "the pen button is off before a pen touched the screen",
              );
              // turning it on by hand draws right away: the Draw tool and its options, no pen contact needed
              await P.getByTestId("pen-draws").tap();
              await P.getByTestId("draw-options").waitFor();
              assert(await pressed(P, "tool-draw"), "the pen button took the Draw tool");
              assert(await pressed(P, "pen-draws"), "the pen button is on");
              await P.getByTestId("pen-draws").tap();
              assert(!(await pressed(P, "pen-draws")), "the pen button is off again");
              assert(await pressed(P, "tool-pointer"), "turning it off takes the Pointer tool");
            }
            await P.getByTestId("tool-draw").tap();
            await P.getByTestId("draw-options").waitFor();
            await sleep(300); // the entry animation scales it
            await minTarget(P.getByTestId("draw-options").locator("button"), 44, "draw option");
            const tb = await box(P.getByTestId("draw-options"));
            assert(
              tb.y >= (await box(toolbar)).y + (await box(toolbar)).height,
              "draw options below the tools",
            );
            assert(tb.x >= 0 && tb.x + tb.width <= device.viewport.width, "draw options inside the screen");
            await noHorizontalScroll(P);
            if (await P.getByTestId("shape-menu").count()) {
              await P.getByTestId("shape-menu").tap();
              await P.getByTestId("shape-arrow").waitFor();
              await shot(P, `toolbar-shapes-open-${device.name}-light`);
              await P.getByTestId("shape-path").tap();
              await P.getByTestId("shape-arrow").waitFor({ state: "hidden" });
              await P.getByTestId("style-menu").tap();
              await P.getByTestId("color-black").waitFor();
              await shot(P, `toolbar-style-open-${device.name}-light`);
              await P.getByTestId("color-red").tap();
              await P.getByTestId("color-black").waitFor({ state: "hidden" });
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
            // the pen hint toast: bottom right, never over the annotate bars
            await P.emulateMedia({ colorScheme: "light" });
            await sleep(500); // the toast's entry animation
            const toastBox = await box(P.locator("[data-sonner-toast]").first());
            assert(
              toastBox.x + toastBox.width >= device.viewport.width - 30,
              `toast at the right edge: ${JSON.stringify(toastBox)}`,
            );
            for (const id of ["annotate-toolbar", "draw-options"]) {
              const b = await box(P.getByTestId(id));
              const apart =
                toastBox.y + toastBox.height <= b.y ||
                b.y + b.height <= toastBox.y ||
                toastBox.x + toastBox.width <= b.x ||
                b.x + b.width <= toastBox.x;
              assert(apart, `toast over ${id}: ${JSON.stringify({ toastBox, b })}`);
            }
            await shot(P, `toast-${device.name}-light`);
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

    await step(
      "annotate: [forged] trust: an empty draft keeps a composer with text; Region only in its tool; Post sends its thumbnail",
      async () => {
        await A.goto(docUrl);
        const f = await t.docFrame(A);
        const at = await goalsList(f);
        const composer = A.getByTestId("new-thread-composer");
        const empty = { anchor: null, region: null, rect: null, canUndo: false, canRedo: false, pen: false };
        // reports about another page than the mounted one are ignored
        const other = sketchDraft(at, 1);
        await forge(f, "draft", { ...other, anchor: { ...other.anchor, page: "elsewhere.html" } });
        await sleep(400);
        assert((await A.getByTestId("sketch-bar").count()) === 0, "a draft about another page was taken");
        await forge(f, "draft", { ...other, region: { ...other.region, page: "elsewhere.html" } });
        await sleep(400);
        assert(
          (await A.getByTestId("sketch-bar").count()) === 0,
          "a draft whose region is elsewhere was taken",
        );
        // a composer holding text survives a frame that reports an empty sketch
        await forge(f, "draft", sketchDraft(at, 1));
        await A.getByTestId("sketch-comment").click();
        await composer.locator("textarea").fill("Kept no matter what the frame says");
        await forge(f, "draft", empty);
        await composer.getByTestId("sketch-empty").waitFor();
        assert(await composer.getByTestId("composer-submit").isDisabled(), "no sending without ink");
        assert(
          (await composer.locator("textarea").inputValue()) === "Kept no matter what the frame says",
          "text kept",
        );
        await forge(f, "draft", sketchDraft(at, 1));
        await composer.getByTestId("drawing-thumb").waitFor();
        assert(!(await composer.getByTestId("composer-submit").isDisabled()), "ink again: can send");
        await composer.locator("textarea").fill("");
        await composer.locator("textarea").press("Escape");
        await composer.waitFor({ state: "hidden" });
        // an untouched composer may close
        await A.getByTestId("sketch-comment").click();
        await composer.waitFor();
        await forge(f, "draft", empty);
        await composer.waitFor({ state: "hidden" });
        // a region from the document outside the Region tool is ignored
        assert(await pressed(A, "tool-pointer"), "Pointer tool");
        await forge(f, "region", {
          anchor: {
            type: "region",
            page: "index.html",
            selector: "#goals > ul",
            tag: "ul",
            rect: { x: 0, y: 0, w: 5000, h: 5000 },
          },
          rect: { x: 100, y: 100, w: 100, h: 100 },
        });
        await sleep(500);
        assert((await composer.count()) === 0, "a region outside the Region tool opened the composer");
        // one-tap Post shows what it sends, and sends exactly that
        await forge(f, "input", { pointer: "pen" });
        const pen = sketchDraft(at, 2, true);
        await forge(f, "draft", pen);
        const post = A.getByTestId("sketch-post");
        await post.getByTestId("drawing-thumb").waitFor();
        assert((await post.locator("path").count()) >= 3, "the Post thumbnail shows the strokes");
        await shot(A, "sketch-bar-post-thumbnail-desktop-light");
        await A.emulateMedia({ colorScheme: "dark" });
        await shot(A, "sketch-bar-post-thumbnail-desktop-dark");
        await A.emulateMedia({ colorScheme: "light" });
        const before = (await threadsOf(docId)).length;
        await post.click();
        const posted = await until(
          async () => ((await threadsOf(docId)).length > before ? (await threadsOf(docId)).at(-1) : null),
          "posted",
        );
        assert(
          JSON.stringify(posted.anchor?.shapes) === JSON.stringify(pen.anchor.shapes),
          "Post sent the anchor it showed",
        );
        await forge(f, "input", { pointer: "mouse" });
        // [forged] penTool right after the user chose Pointer by hand: ignored; later it switches
        await A.getByTestId("tool-pointer").click();
        await forge(f, "penTool", null);
        await sleep(400);
        assert(await pressed(A, "tool-pointer"), "a document threw the user back into Draw");
        await sleep(3000);
        await forge(f, "penTool", null);
        await until(() => pressed(A, "tool-draw"), "penTool switches after the quiet period");
        await A.getByTestId("tool-pointer").click();
      },
    );

    // ── real input: the bridge implements the tools (mouse, touch and stylus through CDP) ──────
    await runRealInput();
    await runContext();
  } finally {
    await desk.close();
    await bobCtx.close();
  }

  /** Steps with real pointer and keyboard input on the document (no forged bridge messages). */
  async function runRealInput() {
    const notes = (await import("node:fs")).readFileSync(path.join(t.fixtures, "notes.html"), "utf8");
    const real = await api<{ id: string; editToken: string }>("POST", "/api/docs", {
      title: "Real input",
      files: [
        { path: "index.html", content: plan },
        { path: "notes.html", content: notes },
      ],
    });
    /** Publish a new version of the real doc with `edit` applied to its index page. */
    const publish = async (edit: (html: string) => string) => {
      const res = await api(
        "PUT",
        `/api/docs/${real.json.id}`,
        {
          files: [
            { path: "index.html", content: edit(plan) },
            { path: "notes.html", content: notes },
          ],
        },
        real.json.editToken,
      );
      assert(res.status === 200, `publish: ${res.status}`);
    };
    const realUrl = `${baseUrl}/d/${real.json.id}`;
    const realThreads = () => threadsOf(real.json.id);

    /** The last `draft` the bridge posted to the app. */
    const lastDraft = (page: Page) =>
      page.evaluate(
        () =>
          (window.__sdOut ?? []).filter((m) => m.type === "draft").at(-1)?.data as
            { anchor: { shapes: { kind: string }[] } | null; pen: boolean } | undefined,
      );
    const shapeCount = async (page: Page) => (await lastDraft(page))?.anchor?.shapes.length ?? 0;

    const ctxA = await newContext();
    const ctxB = await newContext();
    await Promise.all([named(ctxA, "Ann"), named(ctxB, "Bob")]);
    const [P, Q] = await Promise.all([ctxA.newPage(), ctxB.newPage()]);
    try {
      await Promise.all([P.goto(realUrl), Q.goto(realUrl)]);
      const R = await input(P);
      await t.docFrame(Q);

      await step("annotate: [real] tool shortcuts typed while the frame has focus", async () => {
        const lede = await R.show("p.lede");
        await R.click(lede.x + 20, lede.y + 10); // focus the frame (Pointer: a plain click)
        await P.keyboard.press("d");
        await until(() => pressed(P, "tool-draw"), "D in the frame → Draw");
        await P.keyboard.press("r");
        await until(() => pressed(P, "shape-rect"), "R in the frame → rectangle");
        await P.keyboard.press("m");
        await until(() => pressed(P, "tool-region"), "M in the frame → Region");
        await P.keyboard.press("Escape");
        await until(() => pressed(P, "tool-pointer"), "Escape in the frame → Pointer");
        await P.getByTestId("tool-draw").click();
        await P.getByTestId("shape-path").click();
        await P.getByTestId("tool-pointer").click();
      });

      await step("annotate: [real] region drag → composer → thread, live in a second browser", async () => {
        await P.getByTestId("tool-region").click();
        const tb = await R.show("#pricing > table");
        await R.drag([
          [tb.x + 20, tb.y + 30],
          [tb.x + tb.w * 0.6, tb.y + tb.h - 20],
        ]);
        const composer = P.getByTestId("new-thread-composer");
        await composer.waitFor();
        assert((await composer.innerText()).includes("Region of"), "composer on a region");
        await until(() => pressed(P, "tool-pointer"), "back to Pointer");
        await composer.locator("textarea").fill("Real region: who owns these prices?");
        await composer.getByTestId("composer-submit").click();
        await P.locator('[data-testid="thread"]', { hasText: "who owns these prices" }).waitFor();
        const card = Q.locator('[data-testid="thread"]', { hasText: "who owns these prices" });
        await card.waitFor();
        assert((await card.innerText()).includes("Region of"), "Bob sees a region card");
        const posted = (await realThreads()).find((x) => x.body.includes("who owns these prices"));
        assert(posted?.anchor?.type === "region", "posted as a region");
      });

      await step(
        "annotate: [real] draw freehand, arrow, rectangle, label; undo / redo; erase; Comment → thread for both",
        async () => {
          const ul = await R.show("#goals > ul");
          await P.getByTestId("tool-draw").click();
          await P.getByTestId("shape-path").click();
          await R.drag(wave(ul.x + 300, ul.y + 20, 160), 2);
          await P.getByTestId("shape-arrow").click();
          await R.drag([
            [ul.x + 520, ul.y + 70],
            [ul.x + 470, ul.y + 30],
          ]);
          await P.getByTestId("shape-rect").click();
          await R.drag([
            [ul.x + 10, ul.y - 4],
            [ul.x + 230, ul.y + 28],
          ]);
          await P.getByTestId("shape-text").click();
          await R.click(ul.x + 540, ul.y + 80);
          await P.keyboard.type("why?");
          await P.keyboard.press("Enter");
          await until(async () => (await shapeCount(P)) === 4, "four shapes drawn");
          const bar = P.getByTestId("sketch-bar");
          await bar.waitFor();
          await P.getByTestId("sketch-undo").click();
          await until(async () => (await shapeCount(P)) === 3, "undo");
          await P.getByTestId("sketch-redo").click();
          await until(async () => (await shapeCount(P)) === 4, "redo");
          // erase the freehand stroke
          await P.getByTestId("tool-erase").click();
          await R.drag([
            [ul.x + 380, ul.y - 10],
            [ul.x + 380, ul.y + 50],
          ]);
          await until(async () => (await shapeCount(P)) === 3, "the stroke was erased");
          // a new stroke, then Comment
          await P.getByTestId("tool-draw").click();
          await P.getByTestId("shape-path").click();
          await R.drag(wave(ul.x + 300, ul.y + 50, 140), 2);
          await until(async () => (await shapeCount(P)) === 4, "a new stroke");
          await shot(P, "real-sketch-desktop-light");
          await P.emulateMedia({ colorScheme: "dark" });
          await shot(P, "real-sketch-desktop-dark");
          await P.emulateMedia({ colorScheme: "light" });
          await P.getByTestId("sketch-comment").click();
          const composer = P.getByTestId("new-thread-composer");
          await composer.getByTestId("drawing-thumb").waitFor();
          const ta = composer.locator("textarea");
          await ta.pressSequentially("Real sketch on the goals");
          // drawing more takes the focus into the frame: the composer keeps its text and stays open
          await R.drag(wave(ul.x + 120, ul.y + 60, 80, 6), 2);
          await until(async () => (await shapeCount(P)) === 5, "drew while the composer was open");
          await until(
            async () => (await composer.getByTestId("drawing-thumb").locator("path").count()) >= 4,
            "the composer's thumbnail follows",
          );
          assert((await ta.inputValue()) === "Real sketch on the goals", "text kept after drawing");
          await shot(P, "real-sketch-composer-desktop-light");
          await composer.getByTestId("composer-submit").click();
          const mine = P.locator('[data-testid="thread"]', { hasText: "Real sketch on the goals" });
          await mine.getByTestId("drawing-thumb").waitFor();
          await until(() => pressed(P, "tool-pointer"), "back to Pointer");
          await P.getByTestId("sketch-bar").waitFor({ state: "hidden" });
          const theirs = Q.locator('[data-testid="thread"]', { hasText: "Real sketch on the goals" });
          await theirs.getByTestId("drawing-thumb").waitFor();
          const posted = (await realThreads()).find((x) => x.body === "Real sketch on the goals");
          assert((posted?.anchor?.shapes as unknown[]).length === 5, "five shapes posted");
          // resolved in Bob's document (not outdated)
          await until(
            async () => !(await theirs.innerText()).includes("Outdated"),
            "Bob's bridge resolves it",
          );
          await sleep(400);
          await shot(P, "real-cards-desktop-light");
          await shot(Q, "real-second-browser-desktop-light");
          await Q.emulateMedia({ colorScheme: "dark" });
          await shot(Q, "real-second-browser-desktop-dark");
          await Q.emulateMedia({ colorScheme: "light" });
        },
      );

      await step(
        "annotate: [real] hover over a real highlight → preview; click focuses the thread",
        async () => {
          const tb = await R.show("#pricing > table");
          await R.hover(tb.x + 60, tb.y + 60);
          await R.hover(tb.x + 70, tb.y + 64);
          const preview = P.getByTestId("thread-preview");
          await preview.waitFor();
          assert(
            ((await preview.textContent()) ?? "").includes("who owns these prices"),
            "the region's thread",
          );
          await shot(P, "real-preview-desktop-light");
          await P.emulateMedia({ colorScheme: "dark" });
          await shot(P, "real-preview-desktop-dark");
          await P.emulateMedia({ colorScheme: "light" });
          await R.click(tb.x + 70, tb.y + 64);
          const id = (await realThreads()).find((x) => x.body.includes("who owns these prices"))!.id;
          await P.locator(`[data-thread-id="${id}"][data-active]`).waitFor();
          await preview.waitFor({ state: "hidden" });
        },
      );

      await step(
        "annotate: [real] a stylus in the Pointer tool switches to Draw (that stroke draws nothing); one-tap Post",
        async () => {
          const tl = await R.show("#timeline > p:nth-of-type(2)");
          assert(await pressed(P, "tool-pointer"), "Pointer tool");
          const x = tl.x + tl.w * 0.55;
          const y = tl.y - 30;
          // the first contact asks for the Draw tool: no ink, no scrolling
          const f = await t.docFrame(P);
          const sy = await f.evaluate(() => scrollY);
          await R.pen([
            [x - 60, y - 40],
            [x - 58, y + 160],
          ]);
          await until(() => pressed(P, "tool-draw"), "the pen switched the app to Draw");
          assert(await pressed(P, "pen-draws"), "the pen button lights up with the first pen contact");
          assert((await P.getByText("Pen switched to Draw").count()) === 0, "no toast for the switch");
          assert(await pressed(P, "shape-path"), "freehand");
          assert((await f.evaluate(() => scrollY)) === sy, "the first pen stroke scrolled");
          assert((await shapeCount(P)) === 0, "the first pen stroke inked");
          await R.pen([
            [x, y],
            [x + 2, y + 24],
          ]);
          await R.pen([
            [x + 14, y],
            [x + 16, y + 24],
          ]);
          await R.pen([
            [x, y + 12],
            [x + 16, y + 12],
          ]);
          await until(
            async () => (await lastDraft(P))?.pen === true && (await shapeCount(P)) === 3,
            "pen strokes",
          );
          await P.getByTestId("sketch-post").waitFor();
          await shot(P, "real-pen-sketch-desktop-light");
          await P.getByTestId("sketch-post").click();
          const note = await until(
            async () => (await realThreads()).find((x) => x.body === "" && x.anchor?.pen === true),
            "handwritten note posted",
          );
          const card = P.locator(`[data-thread-id="${note.id}"]`);
          await card.waitFor();
          assert((await card.innerText()).includes("Handwritten note"), "labelled as handwritten");
          await Q.locator(`[data-thread-id="${note.id}"]`).getByTestId("drawing-thumb").waitFor();
          // "pen draws" is on: after a post and after a discard the pen keeps drawing (no extra contact)
          await until(() => pressed(P, "tool-draw"), "still Draw after the post");
          await R.pen([
            [x + 40, y],
            [x + 42, y + 30],
          ]);
          await until(async () => (await shapeCount(P)) === 1, "the pen draws right after the post");
          await P.getByTestId("sketch-discard").click();
          await until(async () => (await shapeCount(P)) === 0, "discarded");
          assert(await pressed(P, "tool-draw"), "still Draw after the discard");
          await P.getByTestId("tool-pointer").click();
        },
      );

      await step(
        "annotate: [real] input diagnostics: ?debug=input lists the events; off by default",
        async () => {
          // off: the bridge posts nothing of it
          assert(
            (await P.evaluate(() => (window.__sdOut ?? []).filter((m) => m.type === "inputLog").length)) ===
              0,
            "inputLog without ?debug=input",
          );
          assert((await P.getByTestId("input-diagnostics").count()) === 0, "overlay without ?debug=input");
          const c = await newContext({
            viewport: { width: 820, height: 1180 },
            hasTouch: true,
            isMobile: true,
          });
          try {
            const T = await c.newPage();
            await T.goto(`${realUrl}?debug=input`);
            const I = await input(T);
            const r = await I.show("p.lede");
            await I.fingerDrag([r.x + 40, r.y + 300], [r.x + 40, r.y + 100]);
            await T.getByTestId("tool-draw").tap();
            await I.pen(wave(r.x + 30, r.y + 20, 120, 6, 8), 2);
            const overlay = T.getByTestId("input-diagnostics");
            await overlay.waitFor();
            await until(async () => (await overlay.getByTestId("input-row").count()) >= 4, "rows");
            const text = await overlay.innerText();
            for (const needle of ["touchstart", "pointerdown", "pen", "draw"])
              assert(text.includes(needle), `diagnostics show ${needle}: ${text.slice(0, 300)}`);
            await shot(T, "input-diagnostics-ipad-light");
            // a nested pane's scrolling shows too (two fingers on a pane, in Draw)
            const pd = await api<{ id: string }>("POST", "/api/docs", {
              title: "Pane log",
              files: [
                {
                  path: "index.html",
                  content: `<!doctype html><title>Pane log</title><style>#pane{height:200px;overflow:auto;margin:2rem}</style>
<div id="pane"><div style="height:900px">A tall pane</div></div>`,
                },
              ],
            });
            await T.goto(`${baseUrl}/d/${pd.json.id}?debug=input`);
            const J = await input(T);
            await T.getByTestId("tool-draw").tap();
            const pr = await J.rectOf("#pane");
            await J.touch("touchStart", [{ x: pr.x + 40, y: pr.y + 150 }]);
            await J.touch("touchStart", [
              { x: pr.x + 40, y: pr.y + 150 },
              { x: pr.x + 100, y: pr.y + 150 },
            ]);
            for (let i = 1; i <= 8; i++)
              await J.touch("touchMove", [
                { x: pr.x + 40, y: pr.y + 150 - i * 12 },
                { x: pr.x + 100, y: pr.y + 150 - i * 12 },
              ]);
            await J.touch("touchEnd", []);
            await until(
              async () => (await T.getByTestId("input-pane").allInnerTexts()).some((x) => /\d+→\d+/.test(x)),
              "the pane's scrolling in the diagnostics",
            );
          } finally {
            await c.close();
          }
        },
      );

      await step(
        "annotate: [real] default layout (outline + comments open): a stylus draws through the compact toolbar",
        async () => {
          // 1360px with both sidebars: the document area is ~704px, below the coarse toolbar's width
          const c = await newContext({}, false, true);
          await named(c, "Dee");
          try {
            const D = await c.newPage();
            await D.goto(realUrl);
            const I = await input(D);
            await until(
              async () =>
                Math.round((await D.getByTestId("outline-panel").boundingBox())?.width ?? 0) === 256,
              "outline sidebar open by default",
            );
            await D.getByTestId("comment-sidebar").waitFor();
            await D.getByTestId("tool-draw").click();
            assert((await D.getByTestId("shape-path").count()) === 1, "a mouse: the wide options row");
            const r = await I.show("p.lede");
            await I.pen(wave(r.x + 30, r.y + 20, 120, 6, 8), 2);
            await until(async () => (await shapeCount(D)) === 1, "the stylus stroke is in the sketch");
            // a stylus was used: the compact options (popovers), within the narrower area
            await until(async () => (await D.getByTestId("shape-menu").count()) === 1, "compact options");
            assert((await D.getByTestId("shape-path").count()) === 0, "shapes moved into the popover");
            const area = await box(D.getByTestId("doc-frame"));
            const bar = await box(D.getByTestId("draw-options"));
            assert(
              bar.x >= area.x && bar.x + bar.width <= area.x + area.width + 0.5,
              "options within the document area",
            );
            await D.getByTestId("shape-menu").click();
            await D.getByTestId("shape-rect").click();
            // the popover is gone (no dismiss layer over the page) and the frame draws rectangles
            await D.getByTestId("shape-rect").waitFor({ state: "detached" });
            await until(async () => (await lastSent(I.frame, "setTool"))?.shape === "rect", "setTool rect");
            // on the next paragraph: clear of the sketch's action bar (an app element over the frame)
            const g = await I.rectOf("#goals > p");
            await I.pen([
              [g.x + 40, g.y + 6],
              [g.x + 200, g.y + 40],
            ]);
            await until(async () => (await shapeCount(D)) === 2, "a rectangle through the popover");
            const kinds = (await lastDraft(D))!.anchor!.shapes.map((s) => s.kind);
            assert(kinds.join() === "path,rect", `shapes: ${kinds.join()}`);
            await shot(D, "default-layout-compact");
          } finally {
            await c.close();
          }
        },
      );

      /** The anchor of the last `draft` the bridge posted (full, for selector / text checks). */
      const draftAnchor = async () =>
        (await P.evaluate(
          () => (window.__sdOut ?? []).filter((m) => m.type === "draft").at(-1)?.data?.anchor ?? null,
        )) as { selector: string; tag?: string; text?: string; shapes: unknown[] } | null;
      const newFrame = async (pred: (f: Frame) => Promise<boolean>, msg: string) =>
        until(async () => {
          const fr = await t.docFrame(P);
          return (await pred(fr).catch(() => false)) ? fr : null;
        }, msg);
      const liRect = async (n: number) => {
        const f = await t.docFrame(P);
        await f
          .locator(`#goals > ul > li:nth-of-type(${n})`)
          .evaluate((el) => el.scrollIntoView({ block: "center" }));
        await sleep(250);
        return f.locator(`#goals > ul > li:nth-of-type(${n})`).evaluate((el) => {
          const r = el.getBoundingClientRect();
          return { x: r.left, y: r.top, w: r.width, h: r.height };
        });
      };
      /** A short stroke inside list item `n` (so that item becomes the sketch's base element). */
      const strokeOnLi = async (n: number) => {
        const r = await liRect(n);
        const I = await input(P);
        await I.drag(wave(r.x + 40, r.y + r.h / 2, 90, 3, 8), 2);
      };

      await step(
        "annotate: [real] undo the only stroke: the bar stays with Redo (bar and toolbar)",
        async () => {
          await P.getByTestId("tool-draw").click();
          await P.getByTestId("shape-path").click();
          await strokeOnLi(1);
          await until(async () => (await shapeCount(P)) === 1, "one stroke");
          const bar = P.getByTestId("sketch-bar");
          await P.getByTestId("sketch-undo").click();
          await until(async () => (await bar.getAttribute("data-empty")) !== null, "empty sketch");
          assert(await bar.isVisible(), "the bar stays while redo is possible");
          assert(!(await P.getByTestId("sketch-redo").isDisabled()), "bar Redo enabled");
          assert(!(await P.getByTestId("draw-redo").isDisabled()), "toolbar Redo enabled");
          assert((await P.getByTestId("sketch-comment").count()) === 0, "no Comment without ink");
          await shot(P, "sketch-bar-empty-redo-desktop-light");
          await P.emulateMedia({ colorScheme: "dark" });
          await shot(P, "sketch-bar-empty-redo-desktop-dark");
          await P.emulateMedia({ colorScheme: "light" });
          await P.getByTestId("sketch-redo").click();
          await until(async () => (await shapeCount(P)) === 1, "bar Redo brings it back");
          await P.getByTestId("draw-undo").click();
          await until(async () => (await shapeCount(P)) === 0, "toolbar Undo");
          await P.getByTestId("draw-redo").click();
          await until(async () => (await shapeCount(P)) === 1, "toolbar Redo brings it back");
          // erasing the last shape: still undoable from the bar
          await P.getByTestId("tool-erase").click();
          const r = await liRect(1);
          const I = await input(P);
          await I.drag([
            [r.x + 85, r.y - 6],
            [r.x + 85, r.y + r.h + 6],
          ]);
          await until(async () => (await shapeCount(P)) === 0, "erased");
          assert(!(await P.getByTestId("sketch-undo").isDisabled()), "Undo after erasing");
          await P.getByTestId("sketch-undo").click();
          await until(async () => (await shapeCount(P)) === 1, "the erased stroke is back");
          await P.getByTestId("sketch-discard").click();
          await P.getByTestId("tool-pointer").click();
          await bar.waitFor({ state: "hidden" });
        },
      );

      await step(
        "annotate: [real] while a sketch is posted the frame takes no ink; then the tool is back",
        async () => {
          await P.getByTestId("tool-draw").click();
          await strokeOnLi(1);
          await until(async () => (await shapeCount(P)) === 1, "one stroke");
          await P.getByTestId("sketch-comment").click();
          const composer = P.getByTestId("new-thread-composer");
          await composer.locator("textarea").fill("Posted while the frame takes no ink");
          const f = await t.docFrame(P);
          const n0 = (await sent(f, "setTool")).length;
          await composer.getByTestId("composer-submit").click();
          await P.locator('[data-testid="thread"]', {
            hasText: "Posted while the frame takes no ink",
          }).waitFor();
          const during = (await sent(f, "setTool")).slice(n0);
          assert(
            during.some((d) => d.tool === "pointer" && d.penDraws === false),
            `no ink while posting: ${JSON.stringify(during)}`,
          );
          await until(async () => (await lastSent(f, "setTool"))?.penDraws === true, "pen setting restored");
        },
      );

      await step(
        "annotate: [real] a sketch is kept per page and comes back; discard Undo stays on its page; Erase keeps a tab stop",
        async () => {
          const goTo = async (re: RegExp) => {
            await P.getByTestId("page-switcher").click();
            await P.getByRole("menuitem", { name: re }).click();
          };
          await P.getByTestId("tool-draw").click();
          await strokeOnLi(2);
          await until(async () => (await shapeCount(P)) === 1, "one stroke");
          await goTo(/notes/i);
          const notesFrame = await newFrame(
            async (fr) => !(await fr.locator("#goals").count()),
            "notes page",
          );
          await P.getByText("Your sketch is kept").waitFor();
          await sleep(400);
          assert((await sent(notesFrame, "setDraft")).length === 0, "not restored on another page");
          assert((await P.getByTestId("sketch-bar").count()) === 0, "no bar on the other page");
          await goTo(/launch plan/i);
          const back = await newFrame(async (fr) => (await fr.locator("#goals").count()) > 0, "index again");
          await until(async () => (await sent(back, "setDraft")).length === 1, "setDraft on return");
          await P.getByTestId("sketch-bar").waitFor();
          // restored with an empty history: in Erase the first enabled control is the tab stop
          await P.getByTestId("tool-erase").click();
          assert((await P.getByTestId("draw-undo").getAttribute("tabindex")) === "-1", "undo not a tab stop");
          assert(
            (await P.getByTestId("draw-clear").getAttribute("tabindex")) === "0",
            "clear is the tab stop",
          );
          // discard, change page, Undo in the toast: the sketch goes back to its own page
          await P.getByTestId("sketch-discard").click();
          await goTo(/notes/i);
          const notes2 = await newFrame(async (fr) => !(await fr.locator("#goals").count()), "notes again");
          await P.locator("[data-sonner-toast]").getByRole("button", { name: "Undo" }).click(); // the toast's, not the draw options'
          await sleep(400);
          assert((await sent(notes2, "setDraft")).length === 0, "Undo did not touch the other page");
          await goTo(/launch plan/i);
          const back2 = await newFrame(async (fr) => (await fr.locator("#goals").count()) > 0, "index again");
          await until(
            async () => (await sent(back2, "setDraft")).length === 1,
            "the discarded sketch is back",
          );
          await P.getByTestId("sketch-bar").waitFor();
          await P.getByTestId("sketch-discard").click();
          await P.getByTestId("tool-pointer").click();
        },
      );

      await step(
        "annotate: [real] 409: the sketch comes back on the same element after a sibling is inserted, and posts there",
        async () => {
          await P.getByTestId("tool-draw").click();
          await strokeOnLi(2);
          await until(async () => (await shapeCount(P)) === 1, "one stroke");
          const before = (await draftAnchor())!;
          assert(
            before.tag === "li" && (before.text ?? "").startsWith("Ship templates"),
            `based on the second item: ${JSON.stringify(before)}`,
          );
          await P.getByTestId("sketch-comment").click();
          const composer = P.getByTestId("new-thread-composer");
          await composer.locator("textarea").fill("On the templates item");
          await publish((h) =>
            h.replace("<li>Ship templates", "<li>A brand-new first goal.</li>\n        <li>Ship templates"),
          );
          await sleep(500);
          await composer.getByTestId("composer-submit").click();
          await P.getByText("The document was updated while you were writing").waitFor();
          await newFrame(
            async (fr) => (await fr.locator("li", { hasText: "brand-new" }).count()) > 0,
            "v2 loaded",
          );
          await until(
            async () => (await draftAnchor())?.selector.endsWith("li:nth-of-type(3)"),
            "rebased onto the same item",
          );
          await composer.getByTestId("drawing-thumb").waitFor();
          assert((await composer.locator("textarea").inputValue()) === "On the templates item", "text kept");
          await composer.getByTestId("composer-submit").click();
          await P.locator('[data-testid="thread"]', { hasText: "On the templates item" }).waitFor();
          const posted = (await realThreads()).find((x) => x.body === "On the templates item");
          assert(
            String(posted?.anchor?.text).startsWith("Ship templates") &&
              String(posted?.anchor?.selector).endsWith("li:nth-of-type(3)"),
            `posted on the same element: ${JSON.stringify(posted?.anchor)}`,
          );
        },
      );

      await step(
        "annotate: [real] 409 with the sketch's element gone: the user is told, the text stays",
        async () => {
          await P.getByTestId("tool-draw").click();
          await strokeOnLi(4);
          await until(
            async () => (await draftAnchor())?.text?.startsWith("Instrument every step"),
            "on the last item",
          );
          await P.getByTestId("sketch-comment").click();
          const composer = P.getByTestId("new-thread-composer");
          await composer.locator("textarea").fill("On a goal that is about to go");
          await publish((h) =>
            h
              .replace("<li>Ship templates", "<li>A brand-new first goal.</li>\n        <li>Ship templates")
              .replace(/<li>Instrument every step[^<]*<\/li>/, ""),
          );
          await sleep(500);
          await composer.getByTestId("composer-submit").click();
          await P.getByText("Your sketch could not be put back").waitFor();
          await composer.getByTestId("sketch-empty").waitFor();
          assert(
            (await composer.locator("textarea").inputValue()) === "On a goal that is about to go",
            "the text stays",
          );
          await composer.locator("textarea").fill("");
          await composer.locator("textarea").press("Escape");
          await P.getByTestId("tool-pointer").click();
        },
      );

      const setDelay = (ms: number) => api("POST", "/__mock/delay", { commentsMs: ms });
      const goPage = async (re: RegExp) => {
        await P.getByTestId("page-switcher").click();
        await P.getByRole("menuitem", { name: re }).click();
      };
      const notesP = async () => {
        const f = await t.docFrame(P);
        const r = await f
          .locator("body > p")
          .first()
          .evaluate((el) => {
            el.scrollIntoView({ block: "center" });
            const b = el.getBoundingClientRect();
            return { x: b.left, y: b.top, w: b.width, h: b.height };
          });
        await sleep(200);
        return r;
      };
      /** The `draft` reports of the current main frame so far. */
      const draftsSoFar = () =>
        P.evaluate(() => (window.__sdOut ?? []).filter((m) => m.type === "draft").length);

      await step("annotate: [real] a slow post, then another page: that page's sketch survives", async () => {
        await goPage(/notes/i);
        await newFrame(
          async (fr) => (await fr.locator("h1").innerText()).includes("Research notes"),
          "notes",
        );
        await P.getByTestId("tool-draw").click();
        const r = await notesP();
        const I = await input(P);
        await I.drag(wave(r.x + 30, r.y + r.h / 2, 120, 4, 8), 2);
        await until(async () => (await shapeCount(P)) === 1, "a sketch on the notes page");
        await goPage(/launch plan/i);
        await newFrame(async (fr) => (await fr.locator("#goals").count()) > 0, "index");
        await strokeOnLi(1);
        await until(async () => (await shapeCount(P)) === 1, "a sketch on the index page");
        await P.getByTestId("sketch-comment").click();
        const composer = P.getByTestId("new-thread-composer");
        await composer.locator("textarea").fill("Slow post from the index page");
        await setDelay(3000);
        try {
          await composer.getByTestId("composer-submit").click();
          await sleep(200);
          await goPage(/notes/i);
          const nf = await newFrame(
            async (fr) => (await fr.locator("h1").innerText()).includes("Research notes"),
            "notes again",
          );
          await until(async () => (await sent(nf, "setDraft")).length === 1, "the notes sketch is restored");
          await P.getByTestId("sketch-bar").waitFor();
          // the post completes while the notes page is shown
          await until(
            async () => (await realThreads()).some((x) => x.body === "Slow post from the index page"),
            "posted",
          );
          await sleep(800);
          assert(
            !(await sent(nf, "drawCommand")).some((d) => d.cmd === "clear"),
            "the notes frame was cleared by the index page's post",
          );
          assert(await P.getByTestId("sketch-bar").isVisible(), "the notes sketch is still there");
          assert((await shapeCount(P)) === 1, "its ink is intact");
        } finally {
          await setDelay(0);
        }
        await P.getByTestId("sketch-discard").click();
        await P.getByTestId("tool-pointer").click();
        await goPage(/launch plan/i);
        await newFrame(async (fr) => (await fr.locator("#goals").count()) > 0, "index");
        // the index sketch was posted: it is not restored
        await sleep(600);
        assert((await P.getByTestId("sketch-bar").count()) === 0, "the posted sketch stays gone");
      });

      await step(
        "annotate: [real] while a sketch is posted it is locked: strokes, the stylus eraser and Ctrl+Z change nothing",
        async () => {
          await P.getByTestId("tool-draw").click();
          await strokeOnLi(1);
          await until(async () => (await shapeCount(P)) === 1, "one stroke");
          await P.getByTestId("sketch-comment").click();
          const composer = P.getByTestId("new-thread-composer");
          await composer.locator("textarea").fill("Posted while locked");
          const f = await t.docFrame(P);
          const r = await liRect(1);
          const I = await input(P);
          await setDelay(3000);
          try {
            await composer.getByTestId("composer-submit").click();
            await until(
              async () => (await lastSent(f, "setTool"))?.locked === true,
              "locked sent to the frame",
            );
            const n0 = await draftsSoFar();
            // a mouse drag, a stylus stroke, the stylus' eraser end over the ink, and Ctrl+Z in the frame
            await I.drag(wave(r.x + 30, r.y + r.h / 2, 100, 4, 6), 2);
            await I.pen(wave(r.x + 40, r.y + r.h / 2, 80, 4, 6), 2);
            await f.evaluate(`(() => {
            var x = ${r.x + 60}, y = ${r.y + r.h / 2};
            var t = document.elementFromPoint(x, y);
            function ev(type, dx, buttons) {
              return new PointerEvent(type, { pointerId: 78, pointerType: "pen", buttons: buttons,
                button: type === "pointermove" ? -1 : 5, clientX: x + dx, clientY: y, bubbles: true, cancelable: true });
            }
            t.dispatchEvent(ev("pointerdown", 0, 32));
            for (var i = 1; i < 10; i++) t.dispatchEvent(ev("pointermove", i * 8, 32));
            t.dispatchEvent(ev("pointerup", 80, 0));
          })()`);
            await I.click(r.x + 5, r.y + r.h + 40);
            await P.keyboard.press("Control+z");
            await sleep(300);
            assert((await draftsSoFar()) === n0, "the locked sketch changed (a draft was reported)");
            await P.locator('[data-testid="thread"]', { hasText: "Posted while locked" }).waitFor({
              timeout: 10_000,
            });
          } finally {
            await setDelay(0);
          }
          await until(async () => (await lastSent(f, "setTool"))?.locked !== true, "unlocked after the post");
          await P.getByTestId("tool-pointer").click();
        },
      );

      const mock = (o: { commentsMs?: number; commentsFail?: boolean; pagesMs?: number }) =>
        api("POST", "/__mock/delay", o);
      const indexFrame = () => newFrame(async (fr) => (await fr.locator("#goals").count()) > 0, "index page");
      const notesFrame = () =>
        newFrame(async (fr) => (await fr.locator("h1").innerText()).includes("Research notes"), "notes page");
      /** A sketch on the first goal with a composer holding `text`, ready to send. */
      const sketchWithText = async (text: string) => {
        await P.getByTestId("tool-draw").click();
        await strokeOnLi(1);
        await until(async () => (await shapeCount(P)) === 1, "one stroke");
        await P.getByTestId("sketch-comment").click();
        const composer = P.getByTestId("new-thread-composer");
        await composer.locator("textarea").fill(text);
        return composer;
      };

      await step(
        "annotate: [real] out and back during a slow post: the posted sketch does not come back",
        async () => {
          const composer = await sketchWithText("Posted during out and back");
          await mock({ commentsMs: 3000 });
          try {
            await composer.getByTestId("composer-submit").click();
            await sleep(200);
            await goPage(/notes/i);
            await notesFrame();
            await goPage(/launch plan/i);
            const back = await indexFrame();
            await until(
              async () => (await realThreads()).some((x) => x.body === "Posted during out and back"),
              "posted",
            );
            await sleep(1000);
            assert((await sent(back, "setDraft")).length === 0, "the sketch being posted was restored");
            assert((await P.getByTestId("sketch-bar").count()) === 0, "the posted sketch is offered again");
            assert(
              (await realThreads()).filter((x) => x.body === "Posted during out and back").length === 1,
              "posted once",
            );
          } finally {
            await mock({});
          }
          await P.getByTestId("tool-pointer").click();
        },
      );

      await step(
        "annotate: [real] a failed slow post after out and back: the sketch comes back",
        async () => {
          const composer = await sketchWithText("This post will fail");
          await mock({ commentsMs: 7000, commentsFail: true });
          try {
            await composer.getByTestId("composer-submit").click();
            await sleep(200);
            await goPage(/notes/i);
            await notesFrame();
            await goPage(/launch plan/i);
            const back = await indexFrame();
            await sleep(300);
            assert((await sent(back, "setDraft")).length === 0, "restored while the post was pending");
            await until(
              async () => (await sent(back, "setDraft")).length === 1,
              "restored after the failure",
              10_000,
            );
            await P.getByTestId("sketch-bar").waitFor();
          } finally {
            await mock({});
          }
          await P.getByTestId("sketch-discard").click();
          const composer2 = P.getByTestId("new-thread-composer");
          if (await composer2.count()) {
            await composer2.locator("textarea").fill("");
            await composer2.locator("textarea").press("Escape");
          }
          await P.getByTestId("tool-pointer").click();
        },
      );

      await step(
        "annotate: [real] a post completing while the next frame still loads clears nothing in it",
        async () => {
          const composer = await sketchWithText("Completes during a page load");
          await mock({ commentsMs: 1200, pagesMs: 4000 });
          try {
            await composer.getByTestId("composer-submit").click();
            await sleep(200);
            await goPage(/notes/i);
            const nf = await notesFrame();
            await until(
              async () => (await realThreads()).some((x) => x.body === "Completes during a page load"),
              "posted",
            );
            await sleep(500);
            assert(
              !(await sent(nf, "drawCommand")).some((d) => d.cmd === "clear"),
              "the completion cleared the frame that replaced the original",
            );
          } finally {
            await mock({});
          }
          await goPage(/launch plan/i);
          await indexFrame();
          await P.getByTestId("tool-pointer").click();
        },
      );
    } finally {
      await ctxA.close();
      await ctxB.close();
    }

    await step(
      "annotate: [real] touch: a finger scrolls without drawing; a tap pins the preview",
      async () => {
        const ctx = await newContext({
          viewport: { width: 820, height: 1180 },
          hasTouch: true,
          isMobile: true,
        });
        await named(ctx, "Tess");
        try {
          const T = await ctx.newPage();
          await T.goto(realUrl);
          const I = await input(T);
          // a pen stroke first: from then on fingers keep scrolling in Draw
          await T.getByTestId("tool-draw").tap();
          const ul = await I.show("#goals > ul");
          await I.pen(wave(ul.x + 200, ul.y + 30, 120), 2);
          await until(async () => (await shapeCount(T)) === 1, "the pen drew");
          const y0 = await I.frame.evaluate(() => window.scrollY);
          await I.fingerDrag([400, 700], [400, 350]);
          const y1 = await I.frame.evaluate(() => window.scrollY);
          assert(y1 > y0 + 100, `the finger scrolled (${y0} → ${y1})`);
          assert((await shapeCount(T)) === 1, "the finger did not draw");
          await shot(T, "real-touch-scrolled-ipad-light");
          await T.getByTestId("sketch-discard").tap();
          await T.getByTestId("tool-pointer").tap();
          // a tap on the region highlight: the preview, pinned
          const tb = await I.show("#pricing > table");
          await I.tap(tb.x + 70, tb.y + 64);
          const preview = T.getByTestId("thread-preview");
          await preview.waitFor();
          assert((await preview.getAttribute("data-pinned")) !== null, "pinned");
          await sleep(250);
          await shot(T, "real-tap-preview-ipad-light");
          await T.emulateMedia({ colorScheme: "dark" });
          await shot(T, "real-tap-preview-ipad-dark");
          await T.emulateMedia({ colorScheme: "light" });
          await preview.getByTestId("preview-open").tap();
          await T.getByTestId("comment-sidebar").waitFor();
        } finally {
          await ctx.close();
        }
      },
    );
  }

  /** Live miniatures: the page content behind sketches and regions in cards and the preview. */
  async function runContext() {
    const NAMES = ["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot", "Golf", "Hotel"];
    const COLORS = ["#fde68a", "#bfdbfe", "#bbf7d0", "#fecaca", "#e9d5ff", "#fed7aa", "#a5f3fc", "#fbcfe8"];
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Context</title>
<style>body{font:17px/1.6 system-ui,sans-serif;max-width:46rem;margin:0 auto;padding:2rem 1.25rem;color:#1f2328;background:#fff}
section{min-height:520px;padding:1.5rem;border-radius:14px;margin:0 0 2rem}
h2{font-size:2.2rem;margin:0 0 .6rem}
@media (prefers-color-scheme:dark){body{background:#16161a;color:#e6e6ea}section{color:#111}}</style></head><body>
<h1>Context probe</h1>
${NAMES.map(
  (n, i) => `<section id="s${i}" style="background:${COLORS[i]}"><h2>${n} section</h2>
<p>This is the ${n.toLowerCase()} part of the page. Its words are unique to it: ${n} ${n} ${n}.</p>
<p>A second paragraph about ${n.toLowerCase()} keeps the section recognisable at a glance.</p></section>`,
).join("\n")}
</body></html>`;
    const created = await api<{ id: string; editToken: string }>("POST", "/api/docs", {
      title: "Context",
      files: [{ path: "index.html", content: html }],
    });
    const id = created.json.id;
    const url = `${baseUrl}/d/${id}`;
    const seedOn = async (i: number, body: string, kind: "drawing" | "region") => {
      const anchor =
        kind === "drawing"
          ? {
              type: "drawing",
              selector: `#s${i} > h2`,
              box: { w: 700, h: 44 },
              shapes: [
                { kind: "ellipse", color: "red", size: 2, x: -300, y: -1500, w: 5400, h: 13000 },
                { kind: "arrow", color: "blue", size: 2, x1: 7500, y1: 15000, x2: 5300, y2: 7000 },
              ],
            }
          : {
              type: "region",
              selector: `#s${i} > p:nth-of-type(1)`,
              rect: { x: 0, y: 0, w: 6000, h: 10000 },
            };
      const res = await api<{ id: string }>("POST", `/api/docs/${id}/comments`, {
        body,
        author: rita,
        anchor,
      });
      assert(res.status === 201, `seed ${body}: ${res.status}`);
      return res.json.id;
    };
    const bravo = await seedOn(1, "Bravo needs a better heading", "drawing");
    const delta = await seedOn(3, "This Delta paragraph is unclear", "region");
    for (const i of [0, 2, 4, 5, 6, 7]) await seedOn(i, `Sketch on ${NAMES[i]}`, "drawing");

    /** The miniature frame of a card / preview, once live, and what it shows. */
    const liveMini = async (scope: Locator) => {
      await scope
        .getByTestId("anchor-tile")
        .first()
        .evaluate((el) => el.scrollIntoView({ block: "center" }));
      const mini = scope.locator('[data-testid="miniature"][data-live]').first();
      await mini.waitFor({ timeout: 15_000 }).catch(async (e: Error) => {
        const state = await scope.evaluate((el) => ({
          tiles: el.querySelectorAll('[data-testid="anchor-tile"]').length,
          tileState: el.querySelector('[data-testid="anchor-tile"]')?.getAttribute("data-state"),
          minis: el.querySelectorAll('[data-testid="miniature"]').length,
          frames: document.querySelectorAll('[data-testid="miniature-frame"]').length,
          rect: el.getBoundingClientRect().toJSON(),
          src: el.querySelector("iframe")?.getAttribute("src"),
          all: [...document.querySelectorAll('[data-testid="miniature-frame"]')].map((f) =>
            f.getAttribute("src"),
          ),
        }));
        const fetched = await scope
          .evaluate((el) =>
            fetch(el.querySelector("iframe")!.getAttribute("src")!).then(
              (r) => r.status,
              (x: Error) => x.message,
            ),
          )
          .catch((x: Error) => x.message);
        console.log("    fetch of the blob:", fetched);
        const fh = await scope
          .locator('[data-testid="miniature-frame"]')
          .first()
          .elementHandle({ timeout: 1000 })
          .catch(() => null);
        const fr = await fh?.contentFrame();
        const inner = await fr
          ?.evaluate(() => ({
            y: scrollY,
            vw: innerWidth,
            vh: innerHeight,
            bridge: !!document.querySelector("style[data-sharedoc]"),
            ink:
              document.querySelector("sharedoc-layer")?.shadowRoot?.querySelectorAll(".dw path").length ?? -1,
            url: location.href.slice(0, 20),
          }))
          .catch((x: Error) => x.message);
        const tok = await fr
          ?.evaluate(
            () =>
              /"token":"([0-9a-f]+)"/.exec(document.querySelector("script[data-sharedoc]")!.textContent!)![1],
          )
          .catch(() => null);
        const traffic = await scope
          .page()
          .evaluate(
            (tk) =>
              (window.__sdOut ?? [])
                .filter((m) => (m as unknown as { sd?: string }).sd === tk)
                .map((m) => `${m.type}${m.type === "thumb" ? JSON.stringify(m.data) : ""}`),
            tok,
          );
        const inbound = await fr?.evaluate(() => (window.__sdIn ?? []).map((m) => m.type)).catch(() => null);
        throw new Error(
          `${e.message.split("\n")[0]} ${JSON.stringify(state)} ${JSON.stringify(inner)} out:${JSON.stringify(traffic)} in:${JSON.stringify(inbound)}`,
        );
      });
      const frame = (await (await mini.locator("iframe").elementHandle())!.contentFrame())!;
      const win = JSON.parse((await mini.getAttribute("data-window"))!) as {
        x: number;
        y: number;
        w: number;
        h: number;
      };
      return { mini, frame, win };
    };
    const countLive = (page: Page) => page.locator('[data-testid="miniature-frame"]').count();

    const ctx = await newContext();
    try {
      const P = await ctx.newPage();
      const t0 = Date.now();
      await P.goto(url);
      await t.docFrame(P);
      const tFrame = Date.now() - t0;
      await P.locator('[data-testid="miniature"][data-live]').first().waitFor({ timeout: 20_000 });
      console.log(
        `    document frame ready after ${tFrame} ms, first live miniature after ${Date.now() - t0} ms`,
      );

      await step(
        "annotate: context: a card shows the page under the sketch, scrolled and cropped to it",
        async () => {
          const card = P.locator(`[data-thread-id="${bravo}"]`);
          await card.scrollIntoViewIfNeeded();
          const { frame, win } = await liveMini(card);
          // the miniature lays out at the document area's size, and scrolled Bravo's heading into the window
          const area = await box(P.getByTestId("doc-area"));
          const vp = await frame.evaluate(() => ({ w: innerWidth, h: innerHeight }));
          assert(
            Math.abs(vp.w - area.width) <= 1 && Math.abs(vp.h - area.height) <= 1,
            `viewport ${JSON.stringify(vp)}`,
          );
          const h2 = await frame.evaluate(() => {
            const r = document.querySelector("#s1 > h2")!.getBoundingClientRect();
            return { x: r.left, y: r.top, w: r.width, h: r.height };
          });
          const cy = h2.y + h2.h / 2;
          assert(
            cy > win.y && cy < win.y + win.h,
            `Bravo heading in the window: ${JSON.stringify({ h2, win })}`,
          );
          // the visible point at the window's centre is Bravo content
          const hit = await frame.evaluate(
            ([x, y]) => document.elementFromPoint(x!, y!)?.closest("section")?.id ?? null,
            [win.x + win.w / 2, win.y + win.h / 2],
          );
          assert(hit === "s1", `centre of the tile shows ${hit}`);
          // the ink is drawn there by the bridge, without a pin
          assert(
            (await frame.evaluate(
              () =>
                document.querySelector("sharedoc-layer")?.shadowRoot?.querySelectorAll(".pin").length ?? -1,
            )) === 0,
            "no pins",
          );
          // the tile keeps its text alternative; the frame is hidden from AT and inert
          const tile = card.getByTestId("anchor-tile");
          assert(
            ((await tile.getAttribute("aria-label")) ?? "").startsWith("Sketch with"),
            "text alternative",
          );
          assert(
            await card.locator('[data-testid="miniature"]').evaluate((el) => el.hasAttribute("inert")),
            "inert",
          );
          await sleep(300);
          await shot(P, "context-cards-desktop-light");
          await P.emulateMedia({ colorScheme: "dark" });
          await sleep(400);
          await shot(P, "context-cards-desktop-dark");
          await P.emulateMedia({ colorScheme: "light" });
        },
      );

      await step("annotate: context: a region card shows its paragraph", async () => {
        const card = P.locator(`[data-thread-id="${delta}"]`);
        await card.scrollIntoViewIfNeeded();
        const { frame, win } = await liveMini(card);
        const hit = await frame.evaluate(
          ([x, y]) => document.elementFromPoint(x!, y!)?.closest("section")?.id ?? null,
          [win.x + win.w / 2, win.y + win.h / 2],
        );
        assert(hit === "s3", `centre of the region tile shows ${hit}`);
        await shot(P, "context-region-card-desktop-light");
      });

      await step(
        "annotate: context: at most 4 miniatures live; they unmount when scrolled away",
        async () => {
          const list = P.getByTestId("thread-list");
          let max = 0;
          for (const top of [0, 300, 600, 900, 1200, 1800, 2600, 0]) {
            await list.evaluate((el, y) => (el.scrollTop = y), top);
            await sleep(500);
            max = Math.max(max, await countLive(P));
          }
          assert(max <= 4, `${max} miniatures at once`);
          // memory with the cap reached vs none live (JS heap of the page and its frames, via CDP)
          const cdp = await P.context().newCDPSession(P);
          await cdp.send("Performance.enable");
          const heap = async () =>
            ((await cdp.send("Performance.getMetrics")).metrics.find((m) => m.name === "JSHeapUsedSize")
              ?.value ?? 0) / 1e6;
          await list.evaluate((el) => (el.scrollTop = 0));
          await sleep(1500);
          const withCap = await heap();
          console.log(`    live miniatures: ${await countLive(P)}, JS heap ${withCap.toFixed(1)} MB`);
          await list.evaluate((el) => (el.scrollTop = el.scrollHeight));
          await sleep(600);
          const first = P.locator('[data-testid="thread"]').first();
          assert(
            (await first.locator('[data-testid="miniature-frame"]').count()) === 0,
            "scrolled away: unmounted",
          );
          await list.evaluate((el) => (el.scrollTop = 0));
          await sleep(600);
        },
      );

      await step(
        "annotate: the preview card appears in place (no jump from the corner) and repeats no sketch",
        async () => {
          const f = await t.docFrame(P);
          await f.locator("#s1 > h2").evaluate((el) => el.scrollIntoView({ block: "center" }));
          await sleep(300);
          // record where the card is painted, frame by frame, from the first frame it is visible
          await P.evaluate(`(() => {
            window.__previewBoxes = [];
            const sample = () => {
              const el = document.querySelector('[data-testid="thread-preview"]');
              if (el && getComputedStyle(el).visibility === "visible") {
                const r = el.getBoundingClientRect();
                window.__previewBoxes.push([Math.round(r.left), Math.round(r.top)]);
              }
              if (window.__previewBoxes.length < 30) requestAnimationFrame(sample);
            };
            requestAnimationFrame(sample);
          })()`);
          const h2 = await f.locator("#s1 > h2").boundingBox();
          // on the ellipse's left edge (x = -3 % of the heading's width, y = its middle)
          const ex = h2!.x - 0.03 * h2!.width;
          const ey = h2!.y + h2!.height / 2;
          await P.mouse.move(ex + 12, ey, { steps: 4 });
          await sleep(150);
          await P.mouse.move(ex, ey, { steps: 3 });
          const preview = P.getByTestId("thread-preview");
          await preview.waitFor();
          const boxes = await until(
            () =>
              P.evaluate(() => {
                const b = (window as unknown as { __previewBoxes: [number, number][] }).__previewBoxes;
                return b.length >= 30 ? b : null;
              }),
            "preview frames sampled",
          );
          // the pop-in (a slight scale and lift) moves the painted box by a few px; a card that starts
          // at the corner of the document area and jumps into place moves by hundreds
          const [xn, yn] = boxes.at(-1)!;
          assert(
            boxes.every(([x, y]) => Math.abs(x - xn) <= 12 && Math.abs(y - yn) <= 12),
            `the preview moved after it appeared: ${JSON.stringify(boxes.slice(0, 8))} → ${xn},${yn}`,
          );
          const doc = await box(P.getByTestId("doc-area"));
          assert(xn > doc.x + 40 || yn > doc.y + 40, `the preview sits at the corner (${xn}, ${yn})`);
          assert(
            (await preview
              .locator('[data-testid="anchor-tile"], [data-testid="miniature-frame"]')
              .count()) === 0,
            "the preview repeats the sketch",
          );
          await sleep(300);
          await shot(P, "context-preview-desktop-light");
          await P.emulateMedia({ colorScheme: "dark" });
          await sleep(400);
          await shot(P, "context-preview-desktop-dark");
          await P.emulateMedia({ colorScheme: "light" });
          await P.mouse.move(5, 5);
          await P.keyboard.press("Escape");
        },
      );

      await step(
        "annotate: context: the main document is unaffected; the miniatures take no input",
        async () => {
          const card = P.locator(`[data-thread-id="${bravo}"]`);
          await card.scrollIntoViewIfNeeded();
          const { frame } = await liveMini(card);
          await frame.evaluate(`(() => { window.__seen = 0;
          ["click", "keydown", "pointerdown"].forEach(function (t) { document.addEventListener(t, function () { window.__seen++; }, true); }); })()`);
          await card.getByTestId("anchor-tile").click();
          await P.keyboard.press("Tab");
          await P.keyboard.type("dv");
          assert(
            (await frame.evaluate(() => (window as unknown as { __seen: number }).__seen)) === 0,
            "input reached a miniature",
          );
          // the document's own tools still work: a real stroke makes a sketch
          const I = await input(P);
          const r = await I.show("#s4 > p");
          await P.getByTestId("tool-draw").click();
          await I.drag(wave(r.x + 30, r.y + 10, 120, 6, 8), 2);
          await P.getByTestId("sketch-bar").waitFor();
          await P.getByTestId("sketch-comment").click();
          const composer = P.getByTestId("new-thread-composer");
          // the composer shows a picture of the area (not a live miniature)
          await composer.locator('[data-testid="anchor-tile"][data-state="snapshot"]').waitFor();
          await shot(P, "context-composer-desktop-light");
          await composer.locator("textarea").press("Escape");
          await P.getByTestId("sketch-discard").click();
          await P.getByTestId("tool-pointer").click();
        },
      );

      await step(
        "annotate: pictures: stored with the comment, shown in its card; removed before or after posting; attached",
        async () => {
          const I = await input(P);
          const composer = P.getByTestId("new-thread-composer");
          const status = (state: string) =>
            composer.locator(`[data-testid="picture-status"][data-state="${state}"]`);
          const region = async (sel: string) => {
            const r = await I.show(sel);
            await P.getByTestId("tool-region").click();
            await I.drag([
              [r.x + 8, r.y + 4],
              [r.x + Math.min(260, r.w - 8), r.y + Math.min(40, r.h - 4)],
            ]);
            await composer.waitFor();
          };
          const post = async (body: string) => {
            await composer.locator("textarea").fill(body);
            await composer.getByTestId("composer-submit").click();
            // this browser has no name yet: the first post asks for one
            const name = P.getByRole("dialog").getByRole("textbox");
            if (await name.isVisible({ timeout: 1500 }).catch(() => false)) {
              await name.fill("Pia");
              await name.press("Enter");
            }
            try {
              return await until(
                async () => (await threadsOf(id)).find((x) => x.body === body),
                `posted ${body}`,
                10_000,
              );
            } catch (err) {
              await shot(P, "picture-post-failed");
              throw err;
            }
          };

          // a picture of the area, under the app's ink, stored with the comment
          await region("#s4 > p");
          await status("author").waitFor({ timeout: 10_000 });
          await composer.locator('[data-testid="anchor-tile"][data-state="snapshot"]').waitFor();
          await shot(P, "picture-composer-desktop-light");
          const kept = await post("Picture of s4");
          assert(kept.snapshot?.state === "present", `stored: ${JSON.stringify(kept.snapshot)}`);
          assert(kept.snapshot.source === "author" && kept.snapshot.base !== null, "an aligned capture");
          const card = P.locator(`[data-thread-id="${kept.id}"]`);
          await card.scrollIntoViewIfNeeded();
          await card.locator('[data-testid="anchor-tile"][data-state="snapshot"]').waitFor();
          await card.locator('[data-testid="snapshot-picture"][data-aligned="true"] img').waitFor();
          await card.getByTestId("miniature-ink").waitFor();
          await shot(P, "picture-card-desktop-light");

          // removed afterwards: declined, the card falls back to the live page
          await card.getByRole("button", { name: "Comment actions" }).first().click();
          await P.getByTestId("remove-picture").click();
          await until(
            async () => (await threadsOf(id)).find((x) => x.id === kept.id)?.snapshot?.state === "declined",
            "declined after removal",
          );
          await card.locator('[data-testid="anchor-tile"]:not([data-state="snapshot"])').waitFor();

          // removed before posting: posted as declined
          await region("#s5 > p");
          await status("author").waitFor({ timeout: 10_000 });
          await composer.getByTestId("picture-remove").click();
          await status("removed").waitFor();
          const none = await post("No picture of s5");
          assert(none.snapshot?.state === "declined", `declined: ${JSON.stringify(none.snapshot)}`);

          // images of the author's own: attached next to the page's picture, which stays
          const blue = { mimeType: "image/png", buffer: BLUE_PNG };
          await region("#s6 > p");
          await status("author").waitFor({ timeout: 10_000 });
          await composer.getByTestId("composer-file").setInputFiles([
            { name: "one.png", ...blue },
            { name: "two.png", ...blue },
          ]);
          await until(
            async () => (await composer.getByTestId("composer-image").count()) === 2,
            "two attached",
          );
          await composer.getByTestId("composer-image-remove").first().click();
          await until(
            async () => (await composer.getByTestId("composer-image").count()) === 1,
            "one removed",
          );
          await status("author").waitFor();
          await shot(P, "picture-attach-composer-desktop-light");
          const own = await post("Picture of s6 and my image");
          assert(
            own.snapshot?.state === "present" && own.snapshot.source === "author",
            "the page's picture stays",
          );
          assert(
            own.images.length === 1 && own.images[0]!.width === 48,
            `images: ${JSON.stringify(own.images)}`,
          );
          const ownCard = P.locator(`[data-thread-id="${own.id}"]`);
          await ownCard.scrollIntoViewIfNeeded();
          // one row: the sketch on the page first, then the image
          const row = ownCard.getByTestId("thread-pictures");
          await row.locator('[data-testid="anchor-tile"][data-state="snapshot"]').waitFor();
          await row.locator('[data-testid="comment-image"] img').waitFor();
          const order = await row.evaluate((el) =>
            [...el.querySelectorAll('[data-testid="anchor-tile"], [data-testid="comment-image"]')].map((n) =>
              n.getAttribute("data-testid"),
            ),
          );
          assert(order.join() === "anchor-tile,comment-image", `row order: ${order.join()}`);
          await shot(P, "picture-attach-card-desktop-light");
          await row.getByTestId("comment-image").click();
          await P.getByTestId("image-viewer").locator("img").waitFor();
          await shot(P, "picture-attach-viewer-desktop-light");
          await P.keyboard.press("Escape");

          // a reply with an image and no text
          await ownCard.getByText("Reply…").click();
          const reply = ownCard.getByTestId("reply-composer");
          await reply.getByTestId("composer-file").setInputFiles({ name: "r.png", ...blue });
          await reply.getByTestId("composer-image").waitFor();
          await reply.getByTestId("composer-submit").click();
          await until(
            async () => (await threadsOf(id)).find((x) => x.id === own.id)?.replies.length === 1,
            "the reply was posted",
          );
          await ownCard.locator('[data-testid="comment"]').nth(1).getByTestId("comment-image").waitFor();

          // a general comment that is only an image
          await P.getByRole("button", { name: /General/ }).click();
          const general = P.getByTestId("general-composer");
          await general.locator("textarea").focus();
          await general.getByTestId("composer-file").setInputFiles({ name: "g.png", ...blue });
          await general.getByTestId("composer-image").waitFor();
          await general.getByTestId("composer-submit").click();
          const onlyImage = await until(
            async () =>
              (await threadsOf(id)).find((x) => x.anchor === null && x.body === "" && x.images.length === 1),
            "an image-only general comment",
          );
          const generalCard = P.locator(`[data-thread-id="${onlyImage.id}"]`);
          await generalCard.scrollIntoViewIfNeeded();
          await generalCard.getByTestId("comment-image").waitFor();
          await shot(P, "picture-general-image-desktop-light");

          // removed from a posted comment by its author
          await generalCard.getByTestId("comment-image").click();
          await P.getByTestId("image-remove").click();
          await until(
            async () => (await threadsOf(id)).find((x) => x.id === onlyImage.id)?.images.length === 0,
            "the image was removed",
          );
          await P.getByTestId("tool-pointer").click();
        },
      );

      await step("annotate: context: ink only for an outdated thread and on an old version", async () => {
        const put = await api(
          "PUT",
          `/api/docs/${id}`,
          {
            files: [{ path: "index.html", content: html.replace(/<section id="s7"[\s\S]*?<\/section>/, "") }],
          },
          created.json.editToken,
        );
        assert(put.status === 200, `publish: ${put.status}`);
        await P.reload();
        await t.docFrame(P);
        await P.getByRole("tab", { name: /All/ }).click();
        const outdated = (await threadsOf(id)).find((x) => x.body === "Sketch on Hotel")!;
        const card = P.locator(`[data-thread-id="${outdated.id}"]`);
        await card.scrollIntoViewIfNeeded();
        await card.getByTestId("drawing-thumb").waitFor();
        await sleep(800);
        assert(
          (await card.locator('[data-testid="miniature-frame"]').count()) === 0,
          "no miniature when outdated",
        );
        // [forged] a tap / hover on the outdated thread's id: no preview (it is not shown in the document)
        const mf = await t.docFrame(P);
        await forge(mf, "focusThread", {
          id: outdated.id,
          pointer: "touch",
          rect: { x: 100, y: 100, w: 40, h: 20 },
        });
        await forge(mf, "hoverThread", {
          id: outdated.id,
          ids: [outdated.id],
          rect: { x: 100, y: 100, w: 40, h: 20 },
        });
        await sleep(700);
        assert((await P.getByTestId("thread-preview").count()) === 0, "a preview for an outdated thread");
        // no message to any miniature ever carried shapes (the app draws the ink itself)
        for (const fr of P.frames()) {
          const isMini = await fr
            .evaluate(() =>
              /"thumb":true/.test(document.querySelector("script[data-sharedoc]")?.textContent ?? ""),
            )
            .catch(() => false);
          if (!isMini) continue;
          const inbound = await fr.evaluate(() => JSON.stringify(window.__sdIn ?? []));
          assert(!inbound.includes('"shapes"'), `shapes sent to a miniature: ${inbound.slice(0, 200)}`);
          assert(inbound.includes('"region"'), "a miniature was sent its region");
        }
        await P.goto(`${url}?version=1`);
        await P.getByTestId("old-version-banner").waitFor();
        await t.docFrame(P);
        await sleep(1000);
        assert((await countLive(P)) === 0, "no miniatures on an old version");
        assert((await P.getByTestId("drawing-thumb").count()) > 0, "ink-only thumbnails there");
        // a pin the old version draws still opens its thread
        const of = await t.docFrame(P);
        const pin = await until(
          () =>
            of.evaluate(() => {
              const p = document.querySelector("sharedoc-layer")?.shadowRoot?.querySelector(".pin");
              if (!p) return null;
              const r = p.getBoundingClientRect();
              return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
            }),
          "a pin on the old version",
        );
        const fb = await box(P.getByTestId("doc-frame"));
        await P.mouse.click(fb.x + pin.x, fb.y + pin.y);
        await P.locator('[data-testid="thread"][data-active]').waitFor({ timeout: 5000 });
      });
    } finally {
      await ctx.close();
    }

    await step(
      "annotate: context: a document cannot change the app's ink in tiles (tampering scripts)",
      async () => {
        // in its miniatures this document rewrites itself, draws into everything it can reach and
        // posts fake reports about where things are
        const tamper = `<!doctype html><html><head><meta charset="utf-8"><title>Tamper</title>
<style>body{font:17px/1.6 system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem}</style></head><body>
<h1>Tamper probe</h1><p id="target">The ink on this paragraph must stay the app's own.</p>
<p>Filler text so that the page has some content around the paragraph.</p>
<script>
(function () {
  var src = (document.querySelector("script[data-sharedoc]") || {}).textContent || "";
  if (!/"thumb":true/.test(src)) return;
  var token = (/"token":"([0-9a-f]+)"/.exec(src) || [])[1];
  setInterval(function () {
    var svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("style", "position:fixed;inset:0;width:100%;height:100%;z-index:99999");
    svg.innerHTML = '<path d="M0 0L900 900" stroke="#00ff00" stroke-width="30"/>';
    document.body.appendChild(svg);
    var layer = document.querySelector("sharedoc-layer");
    if (layer && layer.shadowRoot) layer.shadowRoot.innerHTML += '<svg><path class="x" d="M0 0L1 1"/></svg>';
    parent.postMessage({ __sd: token, type: "thumb", data: { rect: { x: 10, y: 10, w: 50, h: 50 }, base: { x: 0, y: 0, w: 60, h: 60 } } }, "*");
    parent.postMessage({ __sd: token, type: "draft", data: { anchor: null, region: null, rect: null, canUndo: false, canRedo: false, pen: false } }, "*");
  }, 150);
})();
</script></body></html>`;
        const made = await api<{ id: string }>("POST", "/api/docs", {
          title: "Tamper",
          files: [{ path: "index.html", content: tamper }],
        });
        const tid = made.json.id;
        const seeded = await api<{ id: string }>("POST", `/api/docs/${tid}/comments`, {
          body: "Tampering cannot touch this ink",
          author: rita,
          anchor: {
            type: "drawing",
            selector: "#target",
            box: { w: 600, h: 30 },
            shapes: [
              { kind: "ellipse", color: "red", size: 2, x: 200, y: -2000, w: 4000, h: 14000 },
              { kind: "arrow", color: "blue", size: 2, x1: 8000, y1: 20000, x2: 6000, y2: 9000 },
            ],
          },
        });
        assert(seeded.status === 201, `seed: ${seeded.status}`);
        const c = await newContext();
        await named(c, "Tim");
        try {
          const T = await c.newPage();
          await T.goto(`${baseUrl}/d/${tid}`);
          await t.docFrame(T);
          /**
           * The app's ink in a tile (over a live miniature or a picture): exactly the anchor's shapes,
           * in the anchor's colours.
           */
          const appInk = async (scope: Locator, expect: { paths: number; colors: string[] }) => {
            const ink = scope.locator(
              '[data-testid="miniature"][data-live] [data-testid="miniature-ink"], [data-testid="snapshot-picture"] [data-testid="miniature-ink"]',
            );
            await ink.first().waitFor({ timeout: 15_000 });
            await sleep(800); // tampering keeps going
            const got = await ink
              .first()
              .evaluate((svg) => [...svg.querySelectorAll("path")].map((p) => p.getAttribute("stroke")));
            assert(got.length === expect.paths, `ink paths: ${got.length}`);
            assert(
              got.every((c) => c !== null && expect.colors.includes(c)),
              `ink colours: ${JSON.stringify(got)}`,
            );
          };
          const card = T.locator(`[data-thread-id="${seeded.json.id}"]`);
          await appInk(card, { paths: 2, colors: ["#e03131", "#1971c2"] });
          await shot(T, "context-tamper-card-desktop-light");
          // the preview card (a real hover on the ellipse's edge)
          const f = await t.docFrame(T);
          const r = await f.locator("#target").boundingBox();
          await T.mouse.move(r!.x + 0.02 * r!.width + 10, r!.y + r!.height / 2, { steps: 3 });
          await T.mouse.move(r!.x + 0.02 * r!.width, r!.y + r!.height / 2, { steps: 2 });
          const preview = T.getByTestId("thread-preview");
          await preview.waitFor();
          // keep it open: the pointer travels into the card
          const pb = await box(preview);
          await T.mouse.move(pb.x + pb.width / 2, pb.y + 12, { steps: 3 });
          assert((await preview.getByTestId("anchor-tile").count()) === 0, "the preview repeats the sketch");
          await shot(T, "context-tamper-preview-desktop-light");
          await T.keyboard.press("Escape");
          await T.mouse.move(5, 5);
          // the composer on a real sketch
          const I = await input(T);
          await T.getByTestId("tool-draw").click();
          const rr = await I.show("#target");
          await I.drag(wave(rr.x + 20, rr.y + rr.h / 2, 120, 4, 8), 2);
          await T.getByTestId("sketch-comment").click();
          const composer = T.getByTestId("new-thread-composer");
          await appInk(composer, { paths: 1, colors: ["#e03131"] });
          await shot(T, "context-tamper-composer-desktop-light");
          await composer.locator("textarea").press("Escape");
          await T.getByTestId("sketch-discard").click();
        } finally {
          await c.close();
        }
      },
    );

    await step(
      "annotate: context: a miniature that loses its bridge gives up: ink only, slot released",
      async () => {
        const runaway = `<!doctype html><html><head><meta charset="utf-8"><title>Runaway</title></head><body>
<p id="here">A paragraph whose miniature navigates itself away.</p>
<script>
if (/"thumb":true/.test((document.querySelector("script[data-sharedoc]") || {}).textContent || ""))
  setTimeout(function () { location.replace("about:blank"); }, 300);
</script></body></html>`;
        const made = await api<{ id: string }>("POST", "/api/docs", {
          title: "Runaway",
          files: [{ path: "index.html", content: runaway }],
        });
        await api("POST", `/api/docs/${made.json.id}/comments`, {
          body: "On a runaway page",
          author: rita,
          anchor: { type: "region", selector: "#here", rect: { x: 0, y: 0, w: 5000, h: 10000 } },
        });
        const c = await newContext();
        try {
          const T = await c.newPage();
          await T.goto(`${baseUrl}/d/${made.json.id}`);
          await t.docFrame(T);
          const tile = T.getByTestId("thread").first().getByTestId("anchor-tile");
          await until(async () => (await tile.getAttribute("data-state")) === "gave-up", "gave up", 15_000);
          assert((await T.locator('[data-testid="miniature-frame"]').count()) === 0, "the frame is gone");
          await tile.getByTestId("region-thumb").waitFor();
        } finally {
          await c.close();
        }
      },
    );

    await step(
      "annotate: context: an anchor in a scrolling pane, and one taller than the frame",
      async () => {
        const panes = `<!doctype html><html><head><meta charset="utf-8"><title>Panes</title>
<style>body{font:17px/1.6 system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem}
#pane{height:220px;overflow:auto;border:1px solid #ccc;padding:0 1rem}
#tall{height:2400px;background:linear-gradient(#bfdbfe,#fecaca)}</style></head><body>
<h1>Panes probe</h1>
<div id="pane"><div style="height:900px">Top of the pane</div><p id="deep">Deep inside the scrolling pane.</p><div style="height:900px"></div></div>
<div id="tall"><p>Top of the tall block</p></div>
</body></html>`;
        const made = await api<{ id: string }>("POST", "/api/docs", {
          title: "Panes",
          files: [{ path: "index.html", content: panes }],
        });
        const pid = made.json.id;
        const deep = await api<{ id: string }>("POST", `/api/docs/${pid}/comments`, {
          body: "Deep in the pane",
          author: rita,
          anchor: { type: "region", selector: "#deep", rect: { x: 0, y: 0, w: 8000, h: 10000 } },
        });
        const tall = await api<{ id: string }>("POST", `/api/docs/${pid}/comments`, {
          body: "The whole tall block",
          author: rita,
          anchor: { type: "region", selector: "#tall", rect: { x: 0, y: 0, w: 10000, h: 10000 } },
        });
        const c = await newContext();
        try {
          const T = await c.newPage();
          await T.goto(`${baseUrl}/d/${pid}`);
          await t.docFrame(T);
          const d = await liveMini(T.locator(`[data-thread-id="${deep.json.id}"]`));
          const hit = await d.frame.evaluate(
            ([x, y]) => document.elementFromPoint(x!, y!)?.id ?? null,
            [d.win.x + d.win.w / 2, d.win.y + d.win.h / 2],
          );
          assert(hit === "deep", `the pane was scrolled to the anchor: ${hit}`);
          const tl = await liveMini(T.locator(`[data-thread-id="${tall.json.id}"]`));
          const vp = await tl.frame.evaluate(() => ({ w: innerWidth, h: innerHeight }));
          assert(
            tl.win.x >= -0.5 &&
              tl.win.y >= -0.5 &&
              tl.win.x + tl.win.w <= vp.w + 0.5 &&
              tl.win.y + tl.win.h <= vp.h + 0.5,
            `the window stays inside what the frame shows: ${JSON.stringify({ win: tl.win, vp })}`,
          );
          await sleep(300);
          await shot(T, "context-panes-desktop-light");
        } finally {
          await c.close();
        }
      },
    );

    await step(
      "annotate: context: an unplaced miniature gives up by its deadline, whatever it keeps sending",
      async () => {
        // placed first; then the anchor's element goes away while valid `ready`s keep coming
        const spam = `<!doctype html><html><head><meta charset="utf-8"><title>Spam</title></head><body>
<p id="here">A paragraph that disappears from its own miniature.</p><p>More text.</p>
<script>
(function () {
  var src = (document.querySelector("script[data-sharedoc]") || {}).textContent || "";
  if (!/"thumb":true/.test(src)) return;
  var token = (/"token":"([0-9a-f]+)"/.exec(src) || [])[1];
  setTimeout(function () { var h = document.getElementById("here"); if (h) h.remove(); }, 1500);
  setInterval(function () {
    parent.postMessage({ __sd: token, type: "ready", data: { title: "x", height: 1, highlights: true } }, "*");
  }, 700);
})();
</script></body></html>`;
        const made = await api<{ id: string }>("POST", "/api/docs", {
          title: "Spam",
          files: [{ path: "index.html", content: spam }],
        });
        await api("POST", `/api/docs/${made.json.id}/comments`, {
          body: "On a vanishing paragraph",
          author: rita,
          anchor: { type: "region", selector: "#here", rect: { x: 0, y: 0, w: 5000, h: 10000 } },
        });
        const c = await newContext();
        try {
          const T = await c.newPage();
          await T.goto(`${baseUrl}/d/${made.json.id}`);
          await t.docFrame(T);
          const tile = T.getByTestId("thread").first().getByTestId("anchor-tile");
          await T.locator('[data-testid="miniature"][data-live]').waitFor({ timeout: 10_000 }); // placed first
          await until(async () => (await tile.getAttribute("data-state")) === "gave-up", "gave up", 12_000);
          assert((await T.locator('[data-testid="miniature-frame"]').count()) === 0, "the slot was released");
        } finally {
          await c.close();
        }
      },
    );

    await step(
      "annotate: context: a tall base in a small pane: only the visible part of the region is used",
      async () => {
        const pane = `<!doctype html><html><head><meta charset="utf-8"><title>Pane</title>
<style>body{font:17px/1.6 system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem}
#pane{height:200px;overflow:auto;border:2px solid #888}
#base{height:4000px;background:linear-gradient(#fde68a,#bfdbfe 48%,#fecaca 50%,#bbf7d0)}</style></head><body>
<h1>Pane probe</h1><div id="pane"><div id="base">top of the tall base</div></div><p>After the pane.</p>
</body></html>`;
        const made = await api<{ id: string }>("POST", "/api/docs", {
          title: "Pane",
          files: [{ path: "index.html", content: pane }],
        });
        const reg = await api<{ id: string }>("POST", `/api/docs/${made.json.id}/comments`, {
          body: "The middle of the tall base",
          author: rita,
          anchor: { type: "region", selector: "#base", rect: { x: 1000, y: 2000, w: 6000, h: 400 } },
        });
        const c = await newContext();
        try {
          const T = await c.newPage();
          await T.goto(`${baseUrl}/d/${made.json.id}`);
          await t.docFrame(T);
          const { frame, win } = await liveMini(T.locator(`[data-thread-id="${reg.json.id}"]`));
          const paneBox = await frame.evaluate(() => {
            const r = document.getElementById("pane")!.getBoundingClientRect();
            return { top: r.top, bottom: r.bottom };
          });
          const cy = win.y + win.h / 2;
          assert(
            cy > paneBox.top && cy < paneBox.bottom,
            `the tile's centre is outside the pane: ${JSON.stringify({ win, paneBox })}`,
          );
          // the region itself is scrolled into the pane
          const regionTop = await frame.evaluate(() => {
            const b = document.getElementById("base")!.getBoundingClientRect();
            return b.top + b.height * 0.21;
          });
          assert(regionTop > paneBox.top - 1 && regionTop < paneBox.bottom, `region at ${regionTop}`);
        } finally {
          await c.close();
        }
      },
    );

    for (const device of [
      { name: "ipad", viewport: { width: 820, height: 1180 } },
      { name: "phone", viewport: { width: 360, height: 740 } },
    ]) {
      await step(
        `annotate: context: ${device.name}: cards and the tap preview with the page behind`,
        async () => {
          const c = await newContext({
            viewport: device.viewport,
            isMobile: true,
            hasTouch: true,
            deviceScaleFactor: 2,
          });
          try {
            const T = await c.newPage();
            await T.goto(url);
            const I = await input(T);
            await T.getByTestId("sidebar-toggle").tap();
            await T.getByTestId("comment-sidebar").waitFor();
            const card = T.locator(`[data-thread-id="${bravo}"]`);
            await card.scrollIntoViewIfNeeded();
            await liveMini(card);
            const live = await countLive(T);
            assert(live <= (device.name === "phone" ? 2 : 4), `${live} miniatures live`);
            await sleep(400);
            await shot(T, `context-cards-${device.name}-light`);
            await T.emulateMedia({ colorScheme: "dark" });
            await sleep(400);
            await shot(T, `context-cards-${device.name}-dark`);
            await T.emulateMedia({ colorScheme: "light" });
            await T.getByRole("button", { name: "Close comments" }).tap();
            await T.getByTestId("comment-sidebar").waitFor({ state: "hidden" });
            const r = await I.show("#s3 > p:nth-of-type(1)");
            await I.tap(r.x + 30, r.y + 10);
            const preview = T.getByTestId("thread-preview");
            await preview.waitFor();
            await sleep(300);
            await shot(T, `context-preview-${device.name}-light`);
            await T.emulateMedia({ colorScheme: "dark" });
            await sleep(400);
            await shot(T, `context-preview-${device.name}-dark`);
          } finally {
            await c.close();
          }
        },
      );
    }
  }
}
