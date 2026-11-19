import type { CommentThread } from "@sharedoc/shared";

export type ThreadFilter = "open" | "resolved" | "all";
/** Per-thread anchor resolution reported by the bridge for the current page: found?, and its top offset. */
export type AnchorResults = Map<string, { ok: boolean; top: number }>;
/** Where a thread belongs relative to the page being viewed. */
export type ThreadPlacement = "page" | "general" | "other-page" | "outdated";

export interface ThreadGroup {
  key: ThreadPlacement;
  label: string | null;
  items: CommentThread[];
}

export function placementOf(
  t: CommentThread,
  currentPage: string,
  results: AnchorResults | null,
): ThreadPlacement {
  if (!t.anchor) return "general";
  if (t.anchorStatus === "outdated") return "outdated";
  if (t.anchor.page !== currentPage) return "other-page";
  const r = results?.get(t.id);
  if (r && !r.ok) return "outdated";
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
): ThreadGroup[] {
  const byPlacement: Record<ThreadPlacement, CommentThread[]> = {
    page: [],
    general: [],
    "other-page": [],
    outdated: [],
  };
  for (const t of threads) byPlacement[placementOf(t, currentPage, results)].push(t);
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
    { key: "outdated", label: "Outdated", items: byPlacement.outdated },
  ];
  return groups.filter((g) => g.items.length > 0);
}
