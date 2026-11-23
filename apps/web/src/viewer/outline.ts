/**
 * The page outline (its headings, reported by the bridge): nesting, folding, comment counts.
 * Pure functions; the items are untrusted data from the frame (validated in the protocol).
 *
 * Headings are addressed by their bridge id (stable while the heading element lives), never by
 * position: the list can change between a report and what refers to it.
 */

export interface OutlineItem {
  /** The bridge's id of the heading (> 0). */
  id: number;
  level: number;
  text: string;
}

export interface OutlineEntry {
  /** Position in the outline (after dropping repeated ids). */
  index: number;
  /** The heading's id: what the bridge's reports and `scrollToHeading` refer to. */
  id: number;
  level: number;
  text: string;
  /**
   * Indentation: the number of open ancestors (earlier headings of a lower level). A page that starts
   * at h2, or skips from h1 to h3, gets no stray indentation.
   */
  depth: number;
  /** The entry (index) this one is nested in, -1 at the top. */
  parent: number;
  /** End of its subtree (exclusive): its sub-sections are the entries `index + 1 … end - 1`. */
  end: number;
}

/**
 * Nest the headings: each entry's parent is the closest earlier heading of a lower level. A forged
 * list can repeat an id: only its first item is kept (ids are keys).
 */
export function buildOutline(items: readonly OutlineItem[]): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  const stack: OutlineEntry[] = [];
  const seen = new Set<number>();
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    const index = entries.length;
    const level = Math.min(6, Math.max(1, Math.round(item.level) || 1));
    while (stack.length > 0 && stack.at(-1)!.level >= level) stack.pop()!.end = index;
    const entry: OutlineEntry = {
      index,
      id: item.id,
      level,
      text: item.text,
      depth: stack.length,
      parent: stack.at(-1)?.index ?? -1,
      end: -1,
    };
    entries.push(entry);
    stack.push(entry);
  }
  for (const e of stack) e.end = entries.length;
  return entries;
}

export function hasChildren(e: OutlineEntry) {
  return e.end > e.index + 1;
}

/** The entries not hidden inside a folded entry (a folded entry itself stays visible). */
export function visibleEntries(
  entries: readonly OutlineEntry[],
  folded: ReadonlySet<number>,
): OutlineEntry[] {
  const out: OutlineEntry[] = [];
  let skipUntil = -1;
  for (const e of entries) {
    if (e.index < skipUntil) continue;
    out.push(e);
    if (folded.has(e.id) && hasChildren(e)) skipUntil = e.end;
  }
  return out;
}

/** `folded` without the ids that are no longer in the outline (the same set when nothing is gone). */
export function pruneFolded(
  folded: ReadonlySet<number>,
  entries: readonly OutlineEntry[],
): ReadonlySet<number> {
  const ids = new Set(entries.map((e) => e.id));
  const kept = [...folded].filter((id) => ids.has(id));
  return kept.length === folded.size ? folded : new Set(kept);
}

/**
 * The entry (index) that stands for section `activeId`: the section itself, or the outermost folded
 * entry it is hidden in. -1 when the id is not in the outline (0: above the first heading).
 */
export function shownActive(
  entries: readonly OutlineEntry[],
  folded: ReadonlySet<number>,
  activeId: number,
): number {
  const active = entries.findIndex((e) => e.id === activeId);
  if (active < 0) return -1;
  let shown = active;
  for (let p = entries[active]!.parent; p >= 0; p = entries[p]!.parent) {
    if (folded.has(entries[p]!.id)) shown = p;
  }
  return shown;
}

/** Per entry: how many of `sections` (heading ids; others ignored) fall into it. */
export function sectionCounts(entries: readonly OutlineEntry[], sections: Iterable<number>): number[] {
  const byId = new Map(entries.map((e) => [e.id, e.index]));
  const counts = entries.map(() => 0);
  for (const s of sections) {
    const i = byId.get(s);
    if (i !== undefined) counts[i]! += 1;
  }
  return counts;
}

/** Per entry: its own count plus those of its whole subtree (what a folded entry shows). */
export function subtreeCounts(entries: readonly OutlineEntry[], counts: readonly number[]): number[] {
  const sums = entries.map((e) => counts[e.index] ?? 0);
  // children come after their parent: add each entry to its parent, from the end
  for (let i = entries.length - 1; i >= 0; i--) {
    const p = entries[i]!.parent;
    if (p >= 0) sums[p]! += sums[i]!;
  }
  return sums;
}
