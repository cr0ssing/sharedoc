import { parseHTML } from "linkedom";
import { parse, serialize } from "parse5";
import { describe, expect, it } from "vitest";
import { buildIndex, normalize, resolveText } from "./text-match.js";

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
