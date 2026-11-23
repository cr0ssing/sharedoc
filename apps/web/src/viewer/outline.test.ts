import { describe, expect, it } from "vitest";
import {
  buildOutline,
  hasChildren,
  pruneFolded,
  sectionCounts,
  shownActive,
  subtreeCounts,
  visibleEntries,
  type OutlineItem,
} from "./outline";

/** Items with ids 1, 2, 3, … */
const items = (...levels: number[]): OutlineItem[] =>
  levels.map((level, i) => ({ id: i + 1, level, text: `h${i}` }));
const ids = (list: { id: number }[]) => list.map((e) => e.id);

describe("buildOutline", () => {
  it("indents by open ancestors, not by the raw level", () => {
    // starts at h2, skips from h2 to h4
    const o = buildOutline(items(2, 4, 4, 2, 3, 1, 3));
    expect(o.map((e) => e.depth)).toEqual([0, 1, 1, 0, 1, 0, 1]);
    expect(o.map((e) => e.parent)).toEqual([-1, 0, 0, -1, 3, -1, 5]);
    expect(o.map((e) => e.end)).toEqual([3, 2, 3, 5, 5, 7, 7]);
    expect(o.map(hasChildren)).toEqual([true, false, false, true, false, true, false]);
  });

  it("clamps levels", () => {
    const o = buildOutline([
      { id: 1, level: 9, text: "A" },
      { id: 2, level: 0, text: "A" },
      { id: 3, level: 2, text: "B" },
    ]);
    expect(o.map((e) => e.level)).toEqual([6, 1, 2]);
  });

  it("drops repeated ids (a forged list), keeping the first", () => {
    const o = buildOutline([
      { id: 5, level: 1, text: "A" },
      { id: 7, level: 2, text: "B" },
      { id: 5, level: 2, text: "forged" },
      { id: 8, level: 2, text: "C" },
    ]);
    expect(o.map((e) => [e.index, e.id, e.text])).toEqual([
      [0, 5, "A"],
      [1, 7, "B"],
      [2, 8, "C"],
    ]);
    expect(o[0]!.end).toBe(3);
  });
});

describe("folding", () => {
  const o = buildOutline(items(1, 2, 3, 2, 1, 2));
  it("hides the subtree of a folded entry", () => {
    expect(ids(visibleEntries(o, new Set()))).toEqual([1, 2, 3, 4, 5, 6]);
    expect(ids(visibleEntries(o, new Set([2])))).toEqual([1, 2, 4, 5, 6]);
    expect(ids(visibleEntries(o, new Set([1, 2])))).toEqual([1, 5, 6]);
    // folding a leaf changes nothing
    expect(ids(visibleEntries(o, new Set([6])))).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("a fold stays with its heading when one with the same text is inserted before it", () => {
    const before: OutlineItem[] = [
      { id: 1, level: 1, text: "Intro" },
      { id: 2, level: 2, text: "Details" },
      { id: 3, level: 3, text: "a" },
      { id: 4, level: 2, text: "Details" },
      { id: 5, level: 3, text: "b" },
    ];
    const folded = new Set([4]); // the second "Details"
    expect(ids(visibleEntries(buildOutline(before), folded))).toEqual([1, 2, 3, 4]);
    const after = buildOutline([
      { id: 9, level: 2, text: "Details" },
      { id: 10, level: 3, text: "c" },
      ...before,
    ]);
    expect(ids(visibleEntries(after, pruneFolded(folded, after)))).toEqual([9, 10, 1, 2, 3, 4]);
  });

  it("prunes folds of headings that are gone", () => {
    const f = new Set([2, 99]);
    expect([...pruneFolded(f, o)]).toEqual([2]);
    const kept = new Set([1, 2]);
    expect(pruneFolded(kept, o)).toBe(kept);
  });

  it("highlights the outermost folded ancestor of the active section", () => {
    expect(shownActive(o, new Set(), 3)).toBe(2);
    expect(shownActive(o, new Set([2]), 3)).toBe(1);
    expect(shownActive(o, new Set([1, 2]), 3)).toBe(0);
    expect(shownActive(o, new Set([1]), 5)).toBe(4);
  });

  it("no highlight above the first heading or for an id not in the outline", () => {
    expect(shownActive(o, new Set(), 0)).toBe(-1);
    expect(shownActive(o, new Set(), 99)).toBe(-1);
  });
});

describe("comment counts", () => {
  const o = buildOutline(items(1, 2, 3, 2, 1));
  it("counts sections by heading id and ignores ids outside the outline", () => {
    expect(sectionCounts(o, [1, 3, 3, 4, 0, -1, 6, 1.5, Number.NaN])).toEqual([1, 0, 2, 1, 0]);
  });
  it("counts by id, not by position", () => {
    const shuffled = buildOutline([
      { id: 40, level: 1, text: "A" },
      { id: 10, level: 1, text: "B" },
    ]);
    expect(sectionCounts(shuffled, [10, 10, 40])).toEqual([1, 2]);
  });
  it("rolls counts up the subtree", () => {
    expect(subtreeCounts(o, [1, 0, 2, 1, 4])).toEqual([4, 2, 2, 1, 4]);
  });
});
