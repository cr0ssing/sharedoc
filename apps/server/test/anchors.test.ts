import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  anchorSchema,
  normalizeText,
  type DrawingAnchor,
  type ElementAnchor,
  type RegionAnchor,
  type TextAnchor,
} from "@sharedoc/shared";
import {
  buildSelector,
  matchText,
  parsePage,
  reanchor,
  resolveAnchor,
  resolveElementAnchor,
  resolveTextAnchor,
  textSimilarity,
} from "../src/anchors.ts";

const html = `<!doctype html><html><head><title>t</title><style>.x{}</style></head><body>
  <h1 id="top">Pricing   overview</h1>
  <p>The plan costs <b>TBD</b> per month.</p>
  <p>Launch date: TBD</p>
  <script>var TBD = "TBD in script";</script>
  <table><tr><td>Basic</td><td>$5</td></tr><tr><td>Pro</td><td>$20</td></tr></table>
  <section id="faq"><p>First</p><p>Second answer here</p></section>
</body></html>`;

const text = (exact: string, extra: Partial<TextAnchor> = {}): TextAnchor => ({
  type: "text",
  page: "index.html",
  exact,
  ...extra,
});
const el = (selector: string, extra: Partial<ElementAnchor> = {}): ElementAnchor => ({
  type: "element",
  page: "index.html",
  selector,
  ...extra,
});

describe("page model", () => {
  it("normalises body text and skips script/style", () => {
    const page = parsePage(html);
    expect(page.text).toBe(
      "Pricing overview The plan costs TBD per month. Launch date: TBD Basic$5Pro$20 FirstSecond answer here",
    );
    expect(page.text).not.toContain("in script");
  });
});

describe("text anchors (strict / API)", () => {
  const page = parsePage(html);

  it("finds a unique quote (whitespace-insensitive) and fills prefix/suffix", () => {
    const r = resolveTextAnchor(page, text("Pricing \n overview"), true);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.anchor.exact).toBe("Pricing overview");
    expect(r.anchor.prefix).toBe("");
    expect(r.anchor.suffix).toBe(" The plan costs TBD per month. L");
    expect(r.anchor.suffix?.length).toBe(32);
  });

  it("reports not-found", () => {
    const r = resolveTextAnchor(page, text("not on the page"), true);
    expect(r).toMatchObject({ ok: false, reason: "not-found" });
    // text only inside <script> doesn't count
    expect(resolveTextAnchor(page, text("in script"), true)).toMatchObject({
      ok: false,
      reason: "not-found",
    });
  });

  it("reports ambiguous repeated quotes, disambiguated by prefix, suffix or selector", () => {
    expect(resolveTextAnchor(page, text("TBD"), true)).toMatchObject({ ok: false, reason: "ambiguous" });
    const byPrefix = resolveTextAnchor(page, text("TBD", { prefix: "Launch date: " }), true);
    expect(byPrefix.ok && byPrefix.anchor.suffix).toBe(" Basic$5Pro$20 FirstSecond answe");
    const bySuffix = resolveTextAnchor(page, text("TBD", { suffix: " per month" }), true);
    expect(bySuffix.ok && bySuffix.anchor.prefix).toBe("Pricing overview The plan costs ");
    const bySelector = resolveTextAnchor(page, text("TBD", { selector: "body > p:nth-of-type(2)" }), true);
    expect(bySelector.ok && bySelector.anchor.prefix?.endsWith("Launch date: ")).toBe(true);
  });

  it("matches across element boundaries without whitespace", () => {
    const r = resolveTextAnchor(page, text("Basic $5 Pro"), true);
    expect(r.ok).toBe(true);
  });
});

describe("element anchors (strict / API)", () => {
  const page = parsePage(html);

  it("needs exactly one match and fills tag/text; tbody is implied like in browsers", () => {
    const r = resolveElementAnchor(page, el("body > table:nth-of-type(1) > tbody > tr:nth-of-type(2)"), true);
    expect(r).toMatchObject({ ok: true, anchor: { tag: "tr", text: "Pro$20" } });
    expect(resolveElementAnchor(page, el("#faq > p:nth-of-type(2)"), true)).toMatchObject({
      ok: true,
      anchor: { tag: "p", text: "Second answer here" },
    });
  });

  it("invalid / missing → not-found, several → ambiguous", () => {
    expect(resolveElementAnchor(page, el("p[["), true)).toMatchObject({ ok: false, reason: "not-found" });
    expect(resolveElementAnchor(page, el("#nope"), true)).toMatchObject({ ok: false, reason: "not-found" });
    expect(resolveElementAnchor(page, el("p"), true)).toMatchObject({ ok: false, reason: "ambiguous" });
  });

  it("a viewer pick (tag + text of the live element) must describe the element the selector names", () => {
    // matches → kept (light differences such as a script-updated counter are fine)
    expect(
      resolveElementAnchor(
        page,
        el("#faq > p:nth-of-type(2)", { tag: "p", text: "Second answer here!" }),
        true,
      ),
    ).toMatchObject({
      ok: true,
      anchor: { selector: "#faq > p:nth-of-type(2)", text: "Second answer here" },
    });
    // a script moved elements: the selector names another element, the tag + text find the real one
    expect(
      resolveElementAnchor(
        page,
        el("#faq > p:nth-of-type(1)", { tag: "p", text: "Second answer here" }),
        true,
      ),
    ).toMatchObject({
      ok: true,
      anchor: { selector: "#faq > p:nth-of-type(2)", text: "Second answer here" },
    });
    // wrong tag at that position, no such element elsewhere: the element only exists after scripts ran
    const created = resolveElementAnchor(
      page,
      el("#faq > p:nth-of-type(1)", { tag: "div", text: "Injected by a script" }),
      true,
    );
    expect(created).toMatchObject({ ok: false, reason: "not-found" });
    expect(created.ok ? "" : created.message).toMatch(/scripts ran/);
    // without tag/text (agents) the selector alone decides, as before
    expect(resolveElementAnchor(page, el("#faq > p:nth-of-type(1)"), true)).toMatchObject({
      ok: true,
      anchor: { text: "First" },
    });
  });

  it("builds id-or-nth-of-type selectors that resolve back", () => {
    const target = page.document.querySelectorAll("#faq > p")[1];
    expect(target).toBeDefined();
    if (!target) return;
    expect(buildSelector(page, target)).toBe("#faq > p:nth-of-type(2)");
    const td = page.document.querySelectorAll("td")[3];
    if (!td) throw new Error("no td");
    const sel = buildSelector(page, td);
    expect(sel).toBe(
      "body > table:nth-of-type(1) > tbody:nth-of-type(1) > tr:nth-of-type(2) > td:nth-of-type(2)",
    );
    expect(page.document.querySelectorAll(sel)[0]).toBe(td);
  });
});

describe("re-anchoring", () => {
  const v1 = parsePage(html);
  const quote = resolveTextAnchor(v1, text("TBD", { prefix: "Launch date: " }), true);
  const second = resolveElementAnchor(v1, el("#faq > p:nth-of-type(2)"), true);
  const gone = resolveTextAnchor(v1, text("Pricing overview"), true);
  if (!quote.ok || !second.ok || !gone.ok) throw new Error("setup failed");

  const v2 = `<html><body>
    <h1 id="top">Prices</h1>
    <p>Intro paragraph.</p>
    <p>The plan costs $9 per month.</p>
    <p>Launch date: TBD</p>
    <section id="faq"><p>New first</p><p>First</p><p>Second answer here</p></section>
  </body></html>`;

  it("keeps found anchors, follows moved elements, marks missing ones outdated", () => {
    const out = reanchor(
      [
        { id: "q", anchor: quote.anchor },
        { id: "e", anchor: second.anchor },
        { id: "g", anchor: gone.anchor },
        { id: "p", anchor: { ...gone.anchor, page: "deleted.html" } },
      ],
      new Map([["index.html", v2]]),
    );
    const byId = Object.fromEntries(out.map((o) => [o.id, o]));
    expect(byId.q?.status).toBe("anchored");
    expect(byId.e?.status).toBe("anchored");
    // fell back to tag + text, selector updated
    expect(byId.e?.anchor).toMatchObject({
      type: "element",
      selector: "#faq > p:nth-of-type(3)",
      text: "Second answer here",
    });
    expect(byId.g?.status).toBe("outdated");
    expect(byId.g?.anchor).toEqual(gone.anchor); // old anchor kept
    expect(byId.p?.status).toBe("outdated");
  });

  it("a short quote does not jump to an unrelated occurrence", () => {
    const v3 = `<body><p>The plan costs TBD per month.</p><p>Launch date: March 3</p></body>`;
    expect(reanchor([{ id: "q", anchor: quote.anchor }], new Map([["index.html", v3]]))[0]?.status).toBe(
      "outdated",
    );
    const v4 = `<body><p>New intro.</p><p>Launch date: TBD (tentative)</p></body>`;
    expect(reanchor([{ id: "q", anchor: quote.anchor }], new Map([["index.html", v4]]))[0]?.status).toBe(
      "anchored",
    );
  });

  it("an outdated anchor can become anchored again", () => {
    const out = reanchor([{ id: "g", anchor: gone.anchor }], new Map([["index.html", html]]));
    expect(out[0]?.status).toBe("anchored");
  });

  it("keeps an element whose content was lightly edited when the selector still matches", () => {
    const out = reanchor(
      [{ id: "e", anchor: second.anchor }],
      new Map([
        [
          "index.html",
          `<body><section id="faq"><p>First</p><p>Second answer here, revised</p></section></body>`,
        ],
      ]),
    );
    expect(out[0]).toMatchObject({ status: "anchored", anchor: { text: "Second answer here, revised" } });
  });

  it("a rewritten element at the same position is outdated", () => {
    const out = reanchor(
      [{ id: "e", anchor: second.anchor }],
      new Map([["index.html", `<body><section id="faq"><p>First</p><p>Rewritten</p></section></body>`]]),
    );
    expect(out[0]?.status).toBe("outdated");
  });

  it("does not stay on the element that moved into a removed element's position", () => {
    const list = parsePage(`<body><ul><li>Alpha</li><li>Beta</li></ul></body>`);
    const alpha = resolveElementAnchor(list, el("body > ul:nth-of-type(1) > li:nth-of-type(1)"), true);
    if (!alpha.ok) throw new Error("setup failed");
    expect(alpha.anchor).toMatchObject({ tag: "li", text: "Alpha" });
    const out = reanchor(
      [{ id: "a", anchor: alpha.anchor }],
      new Map([["index.html", `<body><ul><li>Beta</li></ul></body>`]]),
    );
    expect(out[0]?.status).toBe("outdated");
    // moved but unique → follows by tag + text
    const moved = reanchor(
      [{ id: "a", anchor: alpha.anchor }],
      new Map([["index.html", `<body><ul><li>Zero</li><li>Alpha</li></ul></body>`]]),
    );
    expect(moved[0]).toMatchObject({
      status: "anchored",
      anchor: { selector: "body > ul:nth-of-type(1) > li:nth-of-type(2)" },
    });
    // ambiguous tag + text → outdated
    const twice = reanchor(
      [{ id: "a", anchor: alpha.anchor }],
      new Map([["index.html", `<body><ul><li>Zero</li><li>Alpha</li><li>Alpha</li></ul></body>`]]),
    );
    expect(twice[0]?.status).toBe("outdated");
  });

  it("trusts an #id selector when the tag still matches, whatever the text", () => {
    const anchor: ElementAnchor = {
      type: "element",
      page: "index.html",
      selector: "#top",
      tag: "h1",
      text: "Pricing overview",
    };
    const out = reanchor(
      [{ id: "h", anchor }],
      new Map([["index.html", `<body><h1 id="top">Completely new</h1></body>`]]),
    );
    expect(out[0]).toMatchObject({
      status: "anchored",
      anchor: { selector: "#top", text: "Completely new" },
    });
    const otherTag = reanchor(
      [{ id: "h", anchor }],
      new Map([["index.html", `<body><h2 id="top">Pricing overview</h2></body>`]]),
    );
    expect(otherTag[0]?.status).toBe("outdated");
  });
});

describe("region and drawing anchors", () => {
  const region = (selector: string, extra: Partial<RegionAnchor> = {}): RegionAnchor => ({
    type: "region",
    page: "index.html",
    selector,
    rect: { x: 1200, y: 4000, w: 3000, h: 2000 },
    box: { w: 640, h: 120 },
    ...extra,
  });
  const drawing = (selector: string, extra: Partial<DrawingAnchor> = {}): DrawingAnchor => ({
    type: "drawing",
    page: "index.html",
    selector,
    box: { w: 640, h: 120 },
    shapes: [
      { kind: "path", color: "red", size: 2, points: [0, 0, 500, 800, 900, 1200], pressure: [10, 50, 90] },
      { kind: "arrow", color: "blue", size: 1, x1: 100, y1: 100, x2: 9000, y2: 9500 },
      { kind: "text", color: "black", size: 3, x: 200, y: 300, text: "fix this" },
    ],
    pen: true,
    ...extra,
  });
  const geometry = (a: RegionAnchor | DrawingAnchor) =>
    a.type === "region" ? { rect: a.rect, box: a.box } : { shapes: a.shapes, box: a.box, pen: a.pen };
  const page = parsePage(html);

  it("are valid anchors of the shared contract", () => {
    expect(anchorSchema.safeParse(region("table")).success).toBe(true);
    expect(anchorSchema.safeParse(drawing("table")).success).toBe(true);
  });

  for (const make of [region, drawing]) {
    const kind = make("x").type;

    it(`${kind}: strict with a selector only fills tag and text and keeps the geometry`, () => {
      const input = make("#faq > p:nth-of-type(2)");
      const res = resolveAnchor(page, input, true);
      expect(res).toMatchObject({
        ok: true,
        changed: true,
        anchor: { type: kind, selector: "#faq > p:nth-of-type(2)", tag: "p", text: "Second answer here" },
      });
      if (!res.ok || res.anchor.type !== kind) throw new Error("unreachable");
      expect(geometry(res.anchor as RegionAnchor | DrawingAnchor)).toEqual(geometry(input));
      // resolving the filled anchor again changes nothing
      const again = resolveAnchor(page, res.anchor, true);
      expect(again).toMatchObject({ ok: true, changed: false });
    });

    it(`${kind}: strict refuses a selector that matches several or no elements`, () => {
      expect(resolveAnchor(page, make("p"), true)).toMatchObject({ ok: false, reason: "ambiguous" });
      expect(resolveAnchor(page, make("#nope"), true)).toMatchObject({ ok: false, reason: "not-found" });
      expect(resolveAnchor(page, make("p:::"), true)).toMatchObject({ ok: false, reason: "not-found" });
      // a viewer pick (tag + text) whose selector matches several elements is ambiguous too
      expect(resolveAnchor(page, make("p", { tag: "p", text: "First" }), true)).toMatchObject({
        ok: false,
        reason: "ambiguous",
      });
    });

    it(`${kind}: strict with the live element's tag + text needs that element in the stored HTML`, () => {
      const ok = resolveAnchor(page, make("#faq > p:nth-of-type(1)", { tag: "p", text: "First" }), true);
      expect(ok).toMatchObject({ ok: true, changed: false });
      const scripted = resolveAnchor(
        page,
        make("#faq > p:nth-of-type(1)", { tag: "p", text: "Inserted by a script" }),
        true,
      );
      expect(scripted).toMatchObject({ ok: false, reason: "not-found" });
    });

    it(`${kind}: <body> is a legitimate base, in both modes, whatever its text`, () => {
      const strict = resolveAnchor(page, make("body"), true);
      expect(strict).toMatchObject({ ok: true, anchor: { selector: "body", tag: "body" } });
      if (!strict.ok) throw new Error("unreachable");
      const out = reanchor(
        [{ id: "b", anchor: strict.anchor }],
        new Map([["index.html", `<body><p>Everything was rewritten.</p></body>`]]),
      );
      expect(out[0]).toMatchObject({
        status: "anchored",
        anchor: { type: kind, selector: "body", tag: "body", text: "Everything was rewritten." },
      });
      expect(geometry(out[0]?.anchor as RegionAnchor | DrawingAnchor)).toEqual(geometry(make("body")));
    });

    it(`${kind}: re-anchors after its base element moved, keeping the geometry`, () => {
      const res = resolveAnchor(page, make("#faq > p:nth-of-type(2)"), true);
      if (!res.ok) throw new Error("setup failed");
      const out = reanchor(
        [{ id: "a", anchor: res.anchor }],
        new Map([
          [
            "index.html",
            `<body><section id="faq"><p>New first</p><p>First</p><p>Second answer here</p></section></body>`,
          ],
        ]),
      );
      expect(out[0]).toMatchObject({
        status: "anchored",
        anchor: { type: kind, selector: "#faq > p:nth-of-type(3)", tag: "p", text: "Second answer here" },
      });
      expect(geometry(out[0]?.anchor as RegionAnchor | DrawingAnchor)).toEqual(geometry(make("x")));
    });

    it(`${kind}: is outdated when its base element is gone (old anchor kept)`, () => {
      const res = resolveAnchor(page, make("#faq > p:nth-of-type(2)"), true);
      if (!res.ok) throw new Error("setup failed");
      const out = reanchor(
        [{ id: "a", anchor: res.anchor }],
        new Map([["index.html", `<body><section id="faq"><p>First</p></section></body>`]]),
      );
      expect(out[0]).toEqual({ id: "a", anchor: res.anchor, status: "outdated", changed: false });
      const pageGone = reanchor([{ id: "a", anchor: res.anchor }], new Map([["other.html", html]]));
      expect(pageGone[0]?.status).toBe("outdated");
    });
  }
});

describe("textSimilarity", () => {
  it("is 1 for equal, 0 for unrelated, high for light edits", () => {
    expect(textSimilarity("Alpha", "Alpha")).toBe(1);
    expect(textSimilarity("", "")).toBe(1);
    expect(textSimilarity("Alpha", "Beta")).toBe(0);
    expect(textSimilarity("Alpha", "")).toBe(0);
    expect(textSimilarity("Ship on Monday", "Ship on Tuesday")).toBeGreaterThanOrEqual(0.6);
    expect(textSimilarity("Second answer here", "Second answer here, revised")).toBeGreaterThanOrEqual(0.6);
    expect(textSimilarity("Second answer here", "Rewritten")).toBeLessThan(0.6);
  });
});

describe("pathological pages", () => {
  it("scores hundreds of thousands of repeated quotes without throwing", () => {
    const big = `<body><p>${"TBD ".repeat(200_000)}</p><p>Launch date: TBD!</p></body>`;
    const page = parsePage(big);
    expect(() => resolveTextAnchor(page, text("TBD"), true)).not.toThrow();
    expect(resolveTextAnchor(page, text("TBD"), true)).toMatchObject({ ok: false, reason: "ambiguous" });
    const withContext = {
      type: "text" as const,
      page: "index.html",
      exact: "TBD",
      prefix: "Launch date: ",
      suffix: "!",
    };
    expect(() => reanchor([{ id: "x", anchor: withContext }], new Map([["index.html", big]]))).not.toThrow();
  });

  it("parses and resolves anchors on deeply nested markup", () => {
    const deep = `<body>${"<div>".repeat(50_000)}deep text${"</div>".repeat(50_000)}</body>`;
    const page = parsePage(deep);
    expect(page.text).toBe("deep text");
    expect(resolveTextAnchor(page, text("deep text"), true).ok).toBe(true);
  });
});

interface FixtureCase {
  name: string;
  html?: string;
  repeat?: { before: string; item: string; count: number; after: string };
  anchor: { exact: string; prefix?: string; suffix?: string; selector?: string };
  expected: null | { occurrence: number } | { start: number; end: number };
}
const fixture = JSON.parse(
  readFileSync(new URL("../../../packages/shared/fixtures/text-anchors.json", import.meta.url), "utf8"),
) as { cases: FixtureCase[] };

/** The same fixture runs against the bridge's matcher (apps/web/src/bridge/text-match.test.ts). */
describe("shared text-anchor fixture (parity with the bridge)", () => {
  for (const c of fixture.cases) {
    it(c.name, () => {
      const body = c.html ?? `${c.repeat!.before}${c.repeat!.item.repeat(c.repeat!.count)}${c.repeat!.after}`;
      const page = parsePage(`<!doctype html><html><head><title>t</title></head><body>${body}</body></html>`);
      const res = resolveTextAnchor(page, { type: "text", page: "index.html", ...c.anchor }, true);
      if (c.expected === null) {
        expect(res.ok).toBe(false);
        return;
      }
      expect(res.ok).toBe(true);
      const exact = normalizeText(c.anchor.exact);
      const m = matchText(page.text, exact, c.anchor.prefix ?? "", c.anchor.suffix ?? "", null);
      expect(m.count).toBeGreaterThan(0);
      const got = res.ok ? res.anchor : null;
      if ("occurrence" in c.expected) {
        let at = -1;
        for (let i = 0; i <= c.expected.occurrence; i++) at = page.text.indexOf(exact, at + 1);
        expect(got?.prefix).toBe(page.text.slice(Math.max(0, at - 32), at));
        expect(got?.exact).toBe(exact);
      } else {
        expect(got?.exact).toBe(page.text.slice(c.expected.start, c.expected.end));
        expect(got?.prefix).toBe(page.text.slice(Math.max(0, c.expected.start - 32), c.expected.start));
      }
    });
  }
});
