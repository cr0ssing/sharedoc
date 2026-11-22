import { hasBridgeMarker } from "@/bridge/frame-html";
import { api } from "@/lib/api";
import { createStore, useStore, type Store } from "@/lib/store";
import type { PageContent } from "@sharedoc/shared";
import { createContext, useEffect, useState } from "react";
import type { Size } from "./annotate";

/**
 * Live miniatures are full copies of the document (scripts included), so only a few may run at once:
 * tiles ask for a slot while they are on screen; the highest priority (the preview card, then the
 * active thread) and then the earliest requests get one. The others show their ink-only fallback.
 */
export class MiniatureBudget {
  readonly granted: Store<ReadonlySet<string>> = createStore<ReadonlySet<string>>(new Set());
  private readonly wishes = new Map<string, { priority: number; at: number }>();
  private seq = 0;
  private cap: number;

  constructor(cap: number) {
    this.cap = cap;
  }

  setCap(cap: number) {
    if (cap === this.cap) return;
    this.cap = cap;
    this.recompute();
  }

  want(key: string, priority: number) {
    const w = this.wishes.get(key);
    if (w && w.priority === priority) return;
    this.wishes.set(key, { priority, at: w?.at ?? this.seq++ });
    this.recompute();
  }

  drop(key: string) {
    if (this.wishes.delete(key)) this.recompute();
  }

  private recompute() {
    const order = [...this.wishes.entries()].sort(
      (a, b) => b[1].priority - a[1].priority || a[1].at - b[1].at,
    );
    const next = new Set(order.slice(0, this.cap).map(([k]) => k));
    const prev = this.granted.get();
    if (next.size === prev.size && [...next].every((k) => prev.has(k))) return;
    this.granted.set(next);
  }
}

/** Whether `key` holds a slot, while `wanted`. */
export function useMiniatureSlot(budget: MiniatureBudget, key: string, wanted: boolean, priority: number) {
  useEffect(() => {
    if (!wanted) return;
    budget.want(key, priority);
    return () => budget.drop(key);
  }, [budget, key, wanted, priority]);
  return useStore(budget.granted).has(key) && wanted;
}

/** Whether `el` is (about to be) on screen, clipping by scrolling ancestors included. */
export function useOnScreen(el: Element | null) {
  const [seen, setSeen] = useState<{ el: Element; on: boolean } | null>(null);
  useEffect(() => {
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        const e = entries.at(-1);
        if (e) setSeen({ el, on: e.isIntersecting });
      },
      { rootMargin: "80px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [el]);
  return seen?.el === el && seen.on;
}

/** What miniatures need from the workspace. */
export interface MiniatureEnv {
  /** Size of the document area: miniatures lay the page out at exactly this viewport. */
  viewport: Size;
  colorScheme: "light" | "dark";
  budget: MiniatureBudget;
  /** The latest version's content of `page` (null until loaded; the current page is at hand). */
  pageContent(page: string): PageContent | null;
  /** Fetch a page that is not the current one (once per page and version). */
  loadPage(page: string): void;
}

/** Null: no live miniatures here (an old version: anchors describe the latest one) → ink only. */
export const MiniatureContext = createContext<MiniatureEnv | null>(null);

/**
 * Page contents for miniatures: the current page from the workspace (no refetch), other pages fetched
 * once for the version being viewed (the cache holds that version only). A failed fetch is not
 * remembered: the next request tries again.
 */
export function useMiniaturePages(
  docId: string,
  version: number,
  current: { page: string; content: PageContent | null },
) {
  const [cache, setCache] = useState<{ version: number; pages: ReadonlyMap<string, PageContent> }>({
    version,
    pages: new Map(),
  });
  const [pending] = useState(() => new Set<string>());
  const pages = cache.version === version ? cache.pages : null;
  return {
    pageContent(page: string) {
      if (page === current.page && current.content) return current.content;
      return pages?.get(page) ?? null;
    },
    loadPage(page: string) {
      const key = `${version}:${page}`;
      if (page === current.page || pages?.has(page) || pending.has(key)) return;
      pending.add(key);
      api.getPage(docId, page, version).then(
        (content) => {
          pending.delete(key);
          if (!hasBridgeMarker(content)) return;
          setCache((c) => ({
            version,
            pages: new Map(c.version === version ? c.pages : []).set(page, content),
          }));
        },
        () => pending.delete(key),
      );
    },
  };
}
