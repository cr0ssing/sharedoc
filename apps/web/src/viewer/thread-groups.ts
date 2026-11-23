import type { CommentThread } from "@sharedoc/shared";

export type ThreadFilter = "open" | "resolved" | "all";
/**
 * Per-thread anchor resolution reported by the bridge for the current page: found?, its top offset,
 * and the outline section it is in (a heading id; 0: none).
 */
export type AnchorResults = Map<string, { ok: boolean; top: number; heading?: number }>;
/** Where a thread belongs relative to the page being viewed. */
export type ThreadPlacement = "page" | "general" | "other-page" | "outdated";

export interface ThreadGroup {
  key: ThreadPlacement;
  label: string | null;
  items: CommentThread[];
}

/**
 * On the latest version a thread's `anchorStatus` (kept up to date by the server) decides whether it
 * is outdated. Anchors always describe the latest version, so on an old version (`historical`) only
 * what the bridge actually finds in that version counts — anything it cannot find is not shown on the
 * page (it is listed as "not in this version").
 */
export function placementOf(
  t: CommentThread,
  currentPage: string,
  results: AnchorResults | null,
  historical = false,
): ThreadPlacement {
  if (!t.anchor) return "general";
  if (!historical && t.anchorStatus === "outdated") return "outdated";
  if (t.anchor.page !== currentPage) return "other-page";
  const r = results?.get(t.id);
  if (r ? !r.ok : historical) return "outdated";
  return "page";
}

export function matchesFilter(t: CommentThread, filter: ThreadFilter) {
  return filter === "all" ? true : filter === "open" ? !t.resolved : t.resolved;
}

/** Threads on this page (in document order), general, other pages, outdated — empty groups dropped. */
export function groupThreads(
  threads: CommentThread[],
  currentPage: string,
  results: AnchorResults | null,
  historical = false,
): ThreadGroup[] {
  const byPlacement: Record<ThreadPlacement, CommentThread[]> = {
    page: [],
    general: [],
    "other-page": [],
    outdated: [],
  };
  for (const t of threads) byPlacement[placementOf(t, currentPage, results, historical)].push(t);
  const created = (a: CommentThread, b: CommentThread) => a.createdAt.localeCompare(b.createdAt);
  const top = (t: CommentThread) => results?.get(t.id)?.top ?? Number.POSITIVE_INFINITY;
  byPlacement.page.sort((a, b) => top(a) - top(b) || created(a, b));
  byPlacement.general.sort(created);
  byPlacement["other-page"].sort(
    (a, b) => (a.anchor?.page ?? "").localeCompare(b.anchor?.page ?? "") || created(a, b),
  );
  byPlacement.outdated.sort(created);
  const groups: ThreadGroup[] = [
    { key: "page", label: null, items: byPlacement.page },
    { key: "general", label: "General", items: byPlacement.general },
    { key: "other-page", label: "Other pages", items: byPlacement["other-page"] },
    { key: "outdated", label: historical ? "Not in this version" : "Outdated", items: byPlacement.outdated },
  ];
  return groups.filter((g) => g.items.length > 0);
}
