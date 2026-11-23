import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { ChevronRightIcon, MessageSquareIcon, PanelLeftCloseIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { hasChildren, visibleEntries, type OutlineEntry } from "./outline";

export interface OutlineListProps {
  entries: OutlineEntry[];
  /** Folded entries (heading ids). */
  folded: ReadonlySet<number>;
  /** The highlighted entry, -1 for none. */
  active: number;
  /** Open comments per entry: own, and with the subtree (shown when folded). */
  counts: number[];
  subtreeCounts: number[];
  onToggleFold: (id: number) => void;
  onJump: (id: number) => void;
  /** The previous page's outline while the next one loads: shown, but not interactive. */
  stale: boolean;
}

/**
 * The outline: an inline left sidebar on wide screens (slides to zero width when collapsed, like the
 * comments sidebar), a sheet from the left otherwise.
 */
export function OutlinePanel({
  isWide,
  sidebarOpen,
  sheetOpen,
  onSheetOpenChange,
  onClose,
  animate,
  ...list
}: OutlineListProps & {
  isWide: boolean;
  sidebarOpen: boolean;
  sheetOpen: boolean;
  onSheetOpenChange: (open: boolean) => void;
  onClose: () => void;
  /** Animate opening / closing (not the very first appearance: that would be a visible layout jump). */
  animate: boolean;
}) {
  const [transitions, setTransitions] = useState(false);
  useEffect(() => {
    if (!animate || transitions) return;
    const t = setTimeout(() => setTransitions(true), 200);
    return () => clearTimeout(t);
  }, [animate, transitions]);

  if (isWide) {
    return (
      <aside
        className={cn(
          "shrink-0 overflow-hidden border-r bg-background",
          transitions && "transition-[width] duration-200",
          sidebarOpen ? "w-64" : "w-0 border-r-0",
        )}
        aria-hidden={!sidebarOpen}
        inert={!sidebarOpen}
        data-testid="outline-panel"
        data-open={sidebarOpen || undefined}
      >
        <div className="h-full w-64">
          <OutlineList {...list} visible={sidebarOpen} onClose={onClose} closeLabel="Hide outline" />
        </div>
      </aside>
    );
  }
  return (
    <Sheet open={sheetOpen} onOpenChange={onSheetOpenChange}>
      <SheetContent
        side="left"
        showCloseButton={false}
        className="w-72 gap-0 p-0 data-[side=left]:sm:max-w-72"
        data-testid="outline-panel"
        data-open
        onCloseAutoFocus={(e) => {
          // the sheet has no Radix trigger: back to the control that opens it, marked with
          // `data-outline-trigger` (the top bar's toggle, or the More menu in the phone layout);
          // the document when that control is gone or disabled (a page without headings)
          e.preventDefault();
          const target =
            document.querySelector<HTMLElement>("[data-outline-trigger]:not(:disabled)") ??
            document.querySelector<HTMLElement>("[data-testid=doc-frame]");
          target?.focus();
        }}
      >
        <SheetTitle className="sr-only">Outline</SheetTitle>
        <SheetDescription className="sr-only">Headings of this page</SheetDescription>
        <OutlineList {...list} visible onClose={onClose} closeLabel="Close outline" />
      </SheetContent>
    </Sheet>
  );
}

function OutlineList({
  entries,
  folded,
  active,
  counts,
  subtreeCounts,
  onToggleFold,
  onJump,
  stale,
  visible,
  onClose,
  closeLabel,
}: OutlineListProps & { visible: boolean; onClose: () => void; closeLabel: string }) {
  const navRef = useRef<HTMLElement>(null);
  // keep the current section in view inside the panel
  useEffect(() => {
    if (!visible || active < 0) return;
    navRef.current?.querySelector("[aria-current]")?.scrollIntoView({ block: "nearest" });
  }, [visible, active]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-2 px-4 pt-3 pb-2">
        <h2 className="text-sm font-semibold">Outline</h2>
        <Button
          variant="ghost"
          size="icon-sm"
          className="ml-auto text-muted-foreground"
          aria-label={closeLabel}
          onClick={onClose}
          data-testid="outline-close"
        >
          {closeLabel === "Hide outline" ? <PanelLeftCloseIcon /> : <XIcon />}
        </Button>
      </div>
      <nav
        ref={navRef}
        aria-label="Outline"
        className={cn(
          "min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-3",
          stale && "opacity-60 transition-opacity",
        )}
        inert={stale}
        data-stale={stale || undefined}
      >
        {entries.length === 0 && (
          <p className="px-2 py-1 text-[13px] text-muted-foreground" data-testid="outline-empty">
            No headings on this page
          </p>
        )}
        <ul className="grid gap-px">
          {visibleEntries(entries, folded).map((e) => {
            const isFolded = folded.has(e.id) && hasChildren(e);
            const count = (isFolded ? subtreeCounts : counts)[e.index] ?? 0;
            return (
              <OutlineRow
                key={e.id}
                entry={e}
                active={e.index === active}
                folded={isFolded}
                count={count}
                onToggleFold={() => onToggleFold(e.id)}
                onJump={() => onJump(e.id)}
              />
            );
          })}
        </ul>
      </nav>
    </div>
  );
}

function OutlineRow({
  entry,
  active,
  folded,
  count,
  onToggleFold,
  onJump,
}: {
  entry: OutlineEntry;
  active: boolean;
  folded: boolean;
  count: number;
  onToggleFold: () => void;
  onJump: () => void;
}) {
  return (
    <li
      className="flex items-center"
      style={{ paddingLeft: entry.depth * 12 }}
      data-testid="outline-item"
      data-depth={entry.depth}
    >
      {hasChildren(entry) ? (
        <button
          type="button"
          className="flex size-6 shrink-0 items-center justify-center rounded-md coarse:size-9 text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          aria-expanded={!folded}
          aria-label={folded ? `Expand ${entry.text}` : `Collapse ${entry.text}`}
          onClick={onToggleFold}
          data-testid="outline-fold"
        >
          <ChevronRightIcon className={cn("size-3.5 transition-transform", !folded && "rotate-90")} />
        </button>
      ) : (
        <span className="w-6 shrink-0 coarse:w-9" />
      )}
      <button
        type="button"
        className={cn(
          "flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1 text-left text-[13px] leading-5 coarse:py-2 coarse:text-sm outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring",
          entry.depth === 0 ? "text-foreground" : "text-muted-foreground hover:text-foreground",
          active && "bg-muted font-medium text-foreground",
        )}
        title={entry.text}
        aria-current={active ? "location" : undefined}
        onClick={onJump}
        data-testid="outline-entry"
        data-heading-id={entry.id}
      >
        <span className="min-w-0 flex-1 truncate">{entry.text}</span>
        {count > 0 && (
          <span
            className="flex shrink-0 items-center gap-0.5 text-[11px] font-normal text-muted-foreground tabular-nums"
            aria-label={count === 1 ? "1 open comment" : `${count} open comments`}
            data-testid="outline-count"
          >
            <MessageSquareIcon className="size-3" />
            {count}
          </span>
        )}
      </button>
    </li>
  );
}
