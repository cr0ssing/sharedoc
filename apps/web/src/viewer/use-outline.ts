import type { CommentThread } from "@sharedoc/shared";
import { useState, type RefObject } from "react";
import type { DocFrameHandle } from "./doc-frame";
import {
  buildOutline,
  pruneFolded,
  sectionCounts,
  shownActive,
  subtreeCounts,
  type OutlineItem,
} from "./outline";
import type { AnchorResults } from "./thread-groups";
import { useOutlinePanel } from "./use-workspace-ui";

/** An outline needs at least this many headings. */
const MIN_HEADINGS = 2;
const NO_FOLDS: ReadonlySet<number> = new Set();

/** What the current (or, during a switch, the previous) frame reported. */
interface FrameOutline {
  /** The frame (document instance) it belongs to: heading ids are unique only within one. */
  key: string;
  items: OutlineItem[];
  /**
   * Latched: the frame reported at least `MIN_HEADINGS` headings at some point. A layout that shows
   * fewer headings once the panel takes its width would otherwise open and close the panel in a loop.
   */
  available: boolean;
  /** Folded entries (heading ids). */
  folded: ReadonlySet<number>;
}

/**
 * The current page's outline: the headings the bridge reports, the section being read, per-viewer
 * fold state, open-comment counts per section, and jumping to a heading.
 *
 * On a page or version switch the last outline is kept (shown, but inert) until the new frame
 * reports its own, so the panel does not collapse and reopen in between.
 */
export function useOutline({
  frame,
  frameKey,
  isWide,
  threads,
  anchorResults,
  loadFailed,
  onJump,
}: {
  frame: RefObject<DocFrameHandle | null>;
  /** The loaded document instance; the bridge's heading ids refer to its outline only. */
  frameKey: string;
  isWide: boolean;
  threads: CommentThread[] | null;
  /** The current frame's anchor results (null until it reported them). */
  anchorResults: AnchorResults | null;
  /** The current page could not be loaded: no frame will report, so the previous outline goes. */
  loadFailed: boolean;
  /** The user jumps to a heading (their own navigation: stop following). */
  onJump: () => void;
}) {
  const [stored, setOutline] = useState<FrameOutline | null>(null);
  const outline = loadFailed ? null : stored;
  // apart from the outline: a report can arrive before the list it refers to (it resolves then)
  const [active, setActive] = useState<{ key: string; id: number } | null>(null);
  const current = outline?.key === frameKey;
  const entries = buildOutline(outline?.items ?? []);
  const available = outline?.available ?? false;
  const folded = outline?.folded ?? NO_FOLDS;
  const panel = useOutlinePanel(isWide, available);

  // open threads on this page whose anchor was found, by the section (heading id) they are in
  const sections = current
    ? (threads ?? []).flatMap((t) => {
        const r = t.resolved ? undefined : anchorResults?.get(t.id);
        return r?.ok && r.heading ? [r.heading] : [];
      })
    : [];
  const counts = sectionCounts(entries, sections);

  return {
    panel,
    /** The first outline arrived (the panel may animate from now on). */
    loaded: outline !== null,
    /** The outline shown is the previous frame's (a page / version switch is under way): inert. */
    stale: outline !== null && !current,
    /**
     * The frame has an outline (see `FrameOutline.available`); else the panel stays closed and its
     * toggle is disabled.
     */
    available,
    entries,
    folded,
    /** Own count per entry, and with the whole subtree (shown when folded). */
    counts,
    subtreeCounts: subtreeCounts(entries, counts),
    /** The entry to highlight (a folded parent stands for a section hidden in it), -1 for none. */
    active: current && active?.key === frameKey ? shownActive(entries, folded, active.id) : -1,
    toggleFold(id: number) {
      setOutline((prev) => {
        if (prev?.key !== frameKey) return prev;
        const next = new Set(prev.folded);
        if (!next.delete(id)) next.add(id);
        return { ...prev, folded: next };
      });
    },
    jump(id: number) {
      if (!current || !entries.some((e) => e.id === id)) return;
      onJump();
      panel.revealDocument();
      // highlighted at once; the bridge keeps reporting it until the scroll settled
      setActive({ key: frameKey, id });
      frame.current?.scrollToHeading(id);
    },
    /** The bridge reported the headings of the current frame. */
    reported(items: OutlineItem[]) {
      setOutline((prev) => {
        const next = buildOutline(items);
        const same = prev?.key === frameKey;
        return {
          key: frameKey,
          items,
          available: (same && prev.available) || next.length >= MIN_HEADINGS,
          // ids restart in a new frame; in the same one, forget the folds of headings that are gone
          folded: same ? pruneFolded(prev.folded, next) : NO_FOLDS,
        };
      });
    },
    /** The bridge reported the section being read (a heading id, 0 for none). */
    activeReported(id: number) {
      setActive({ key: frameKey, id });
    },
  };
}
