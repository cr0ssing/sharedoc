import { parseHTML } from "linkedom";
import { parse, serialize } from "parse5";
import { describe, expect, it } from "vitest";
import { approxText, buildIndex, elementRange, normalize, resolveText } from "./text-match.js";

interface FixtureCase {
  name: string;
  html?: string;
  repeat?: { before: string; item: string; count: number; after: string };
  anchor: { exact: string; prefix?: string; suffix?: string; selector?: string };
  expected: null | { occurrence: number } | { start: number; end: number };
}

// The same cases run against the server's matcher (apps/server/test/anchors.test.ts).
const fixture = Object.values(
  import.meta.glob<{ cases: FixtureCase[] }>("../../../../packages/shared/fixtures/text-anchors.json", {
    eager: true,
    import: "default",
  }),
)[0]!;

/** The page as a browser builds it (parse5 is spec-compliant), queried through linkedom. */
function load(c: FixtureCase) {
  const body = c.html ?? `${c.repeat!.before}${c.repeat!.item.repeat(c.repeat!.count)}${c.repeat!.after}`;
  const html = serialize(
    parse(`<!doctype html><html><head><title>t</title></head><body>${body}</body></html>`),
  );
  return parseHTML(html).document;
}

describe("bridge text matching = server text matching (shared fixture)", () => {
  it("has cases", () => expect(fixture.cases.length).toBeGreaterThan(5));
  for (const c of fixture.cases) {
    it(c.name, () => {
      const doc = load(c);
      const idx = buildIndex(doc.body as unknown as Node);
      // the bridge only uses a selector that matches exactly one element
      const matches = c.anchor.selector ? doc.querySelectorAll(c.anchor.selector) : [];
      const selectorEl = matches.length === 1 ? (matches[0] as unknown as Node) : null;
      const got = resolveText(idx, c.anchor, selectorEl);
      // the bridge's index carries nodeIdx (fast element ranges): same answer
      const withNodeIdx = { ...idx, nodeIdx: new Map(idx.nodes.map((n, i) => [n, i])) };
      expect(resolveText(withNodeIdx, c.anchor, selectorEl)).toEqual(got);
      if (c.expected === null) {
        expect(got).toBeNull();
      } else if ("occurrence" in c.expected) {
        const exact = normalize(c.anchor.exact);
        let at = -1;
        for (let i = 0; i <= c.expected.occurrence; i++) at = idx.text.indexOf(exact, at + 1);
        expect(got).toEqual([at, at + exact.length]);
      } else {
        expect(got).toEqual([c.expected.start, c.expected.end]);
      }
    });
  }
});

describe("approxText (peers' selections whose text changed)", () => {
  function setup(body: string) {
    const doc = parseHTML(`<!doctype html><html><head></head><body>${body}</body></html>`).document;
    const idx = buildIndex(doc.body as unknown as Node);
    const approx = (anchor: { exact: string; prefix?: string; suffix?: string }, selector?: string) => {
      const el = selector ? (doc.querySelector(selector) as unknown as Node) : null;
      const r = approxText(idx, anchor, el);
      return r ? idx.text.slice(r[0], r[1]) : null;
    };
    return { approx };
  }

  it("brackets a selection spanning a counter that changed", () => {
    const { approx } = setup(
      '<h1>Edge</h1><p id="c">Server time is <span>24</span> seconds and counting.</p>',
    );
    const anchor = { exact: "time is 17 seconds", prefix: "Edge Server ", suffix: " and counting." };
    expect(approx(anchor, "#c")).toBe("time is 24 seconds");
  });

  it("finds a word that was replaced entirely, from its context and element", () => {
    const { approx } = setup('<p id="l">Live list: <span id="w">gamma</span> follows here.</p>');
    expect(approx({ exact: "alpha", prefix: "Live list: ", suffix: " follows here." }, "#w")).toBe("gamma");
  });

  it("uses the context inside a larger element", () => {
    const { approx } = setup('<p id="l">Live list: <span>gamma</span> follows here.</p>');
    expect(approx({ exact: "alpha", prefix: "Live list:", suffix: "follows here." }, "#l")).toBe("gamma");
  });

  it("prefers the head occurrence whose prefix matches", () => {
    const { approx } = setup('<p id="p">one: total 5 items. two: total 9 items.</p>');
    expect(approx({ exact: "total 7 items", prefix: "two:", suffix: "." }, "#p")).toBe("total 9 items");
  });

  it("never extends past the selection's element via a distant suffix", () => {
    const { approx } = setup('<p>Live list: <span id="w">gamma</span> --- unrelated --- follows here.</p>');
    expect(approx({ exact: "alpha", prefix: "Live list: ", suffix: " follows here." }, "#w")).toBe("gamma");
  });

  it("lets the prefix context beat a longer partial match elsewhere", () => {
    const { approx } = setup('<p id="p">Total 70 widgets. Selected: Total 9 items left.</p>');
    const anchor = { exact: "Total 7 items", prefix: "Total 70 widgets. Selected: ", suffix: " left." };
    expect(approx(anchor, "#p")).toBe("Total 9 items");
  });

  it("finds the element's text range like elementRange does (fast path via nodeIdx)", () => {
    const doc = parseHTML(
      "<!doctype html><html><head></head><body><p>a <b>bb</b></p> <div id=d> <i>c</i> d <script>x</script><span id=e></span> </div><p>e f</p></body></html>",
    ).document;
    const idx = buildIndex(doc.body as unknown as Node);
    const fast = Object.assign({}, idx, { nodeIdx: new Map(idx.nodes.map((n, i) => [n, i])) });
    const el = (sel: string) => doc.querySelector(sel) as unknown as Node;
    // a quote that no longer exists: approxText falls back to the selection's whole element
    for (const sel of ["#d", "p", "b", "i"]) {
      expect(approxText(fast, { exact: "zz" }, el(sel))).toEqual(elementRange(idx, el(sel)));
      expect(approxText(idx, { exact: "zz" }, el(sel))).toEqual(elementRange(idx, el(sel)));
    }
    expect(approxText(fast, { exact: "zz" }, el("#e"))).toBeNull();
  });

  it("gives up rather than highlighting something unrelated or far too long", () => {
    const { approx } = setup(`<p id="p">Nothing alike here.</p><p>${"filler ".repeat(100)}</p><p>end</p>`);
    expect(approx({ exact: "completely different words" })).toBeNull();
    expect(approx({ exact: "Nothing XYZ end" })).toBeNull();
  });
});
