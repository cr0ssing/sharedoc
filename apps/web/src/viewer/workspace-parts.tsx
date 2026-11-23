import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { useElementSize } from "@/hooks/use-element-size";
import { cn } from "@/lib/utils";
import type { Peer } from "@sharedoc/shared";
import { EyeIcon, FileQuestionIcon, HistoryIcon, MessageSquarePlusIcon, XIcon } from "lucide-react";
import { useEffect, useEffectEvent, useState, type ReactNode } from "react";
import type { Size } from "./annotate";
import { DocSkeleton } from "./status-screens";

function OldVersionBanner({
  viewVersion,
  latestVersion,
  onViewLatest,
}: {
  viewVersion: number;
  latestVersion: number;
  onViewLatest: () => void;
}) {
  return (
    <div
      className="flex items-center gap-2 border-b bg-amber-500/10 px-3 py-1.5 text-xs text-amber-900 sm:text-sm dark:text-amber-200"
      data-testid="old-version-banner"
    >
      <HistoryIcon className="size-4 shrink-0" />
      <span className="min-w-0 flex-1">
        You are viewing <strong>version {viewVersion}</strong> of {latestVersion}. Older versions are
        read-only — comments can only be added to the latest version.
      </span>
      <Button size="xs" variant="outline" className="shrink-0 bg-background" onClick={onViewLatest}>
        View latest
      </Button>
    </div>
  );
}

/** Above the document: "old version" banner and/or "page not in this version" notice. */
export function VersionNotices({
  viewVersion,
  latestVersion,
  missingPage,
  onViewLatest,
}: {
  viewVersion: number;
  latestVersion: number;
  missingPage: string | null;
  onViewLatest: () => void;
}) {
  return (
    <>
      {viewVersion !== latestVersion && (
        <OldVersionBanner
          viewVersion={viewVersion}
          latestVersion={latestVersion}
          onViewLatest={onViewLatest}
        />
      )}
      {missingPage && <MissingPageNotice page={missingPage} version={viewVersion} />}
    </>
  );
}

/** The route named a page that the viewed version does not have; its entry page is shown instead. */
function MissingPageNotice({ page, version }: { page: string; version: number }) {
  return (
    <div
      className="flex items-center gap-2 border-b bg-muted/60 px-3 py-1.5 text-xs text-muted-foreground sm:text-sm"
      data-testid="missing-page-notice"
    >
      <FileQuestionIcon className="size-4 shrink-0" />
      <span className="min-w-0 flex-1 truncate">
        <code className="font-mono">{page}</code> does not exist in version {version} — showing its first
        page.
      </span>
    </div>
  );
}

function PageLoadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-sm text-muted-foreground">
      <p>Could not load this page: {message}</p>
      <Button variant="outline" size="sm" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}

/** Coloured frame + "Following X · Stop" pill over the document. */
function FollowBanner({ peer, onStop }: { peer: Peer; onStop: () => void }) {
  return (
    <>
      <div
        className="pointer-events-none absolute inset-0 z-10"
        style={{ boxShadow: `inset 0 0 0 3px ${peer.color}` }}
        data-testid="follow-frame"
      />
      <div className="absolute top-2 left-1/2 z-20 -translate-x-1/2" data-testid="follow-banner">
        <div
          className="animate-pop flex items-center gap-2 rounded-full py-1 pr-1 pl-3 text-xs font-medium text-white shadow-lg"
          style={{ background: peer.color }}
        >
          <EyeIcon className="size-3.5" />
          <span className="max-w-48 truncate">Following {peer.name}</span>
          <button
            type="button"
            onClick={onStop}
            className="flex h-6 items-center gap-1 rounded-full bg-black/20 px-2 hover:bg-black/30"
            data-testid="follow-stop"
          >
            <XIcon className="size-3" />
            Stop
          </button>
        </div>
      </div>
    </>
  );
}

/** Floating "Comment" button next to a text selection (iframe viewport coordinates). */
function SelectionCommentButton({ x, y, onComment }: { x: number; y: number; onComment: () => void }) {
  return (
    <div
      className="absolute z-20"
      style={{ left: `clamp(8px, ${x}px, calc(100% - 128px))`, top: `clamp(6px, ${y}px, calc(100% - 56px))` }}
    >
      <Button
        size="sm"
        className="animate-pop shadow-lg coarse:h-11 coarse:px-3.5 coarse:text-sm"
        onMouseDown={(e) => e.preventDefault()}
        onClick={onComment}
        data-testid="selection-comment"
      >
        <MessageSquarePlusIcon />
        Comment
      </Button>
    </div>
  );
}

/** The comments sidebar on desktop; a sheet (bottom on phones, right on tablets) otherwise. */
export function CommentsPanel({
  isDesktop,
  isPhone,
  sidebarOpen,
  drawerOpen,
  onDrawerOpenChange,
  children,
}: {
  isDesktop: boolean;
  isPhone: boolean;
  sidebarOpen: boolean;
  drawerOpen: boolean;
  onDrawerOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  if (isDesktop) {
    return (
      <aside
        className={cn(
          "shrink-0 overflow-hidden border-l bg-background transition-[width] duration-200",
          sidebarOpen ? "w-[380px] xl:w-[400px]" : "w-0 border-l-0",
        )}
        aria-hidden={!sidebarOpen}
      >
        <div className="h-full w-[380px] xl:w-[400px]">{children}</div>
      </aside>
    );
  }
  return (
    <Sheet open={drawerOpen} onOpenChange={onDrawerOpenChange}>
      <SheetContent
        side={isPhone ? "bottom" : "right"}
        showCloseButton={false}
        // the variant prefix outranks the sheet's own `data-[side=bottom]:h-auto` (a plain h-* would lose
        // and the sheet would grow past the screen with its content)
        className={cn(
          "gap-0 p-0",
          isPhone ? "rounded-t-2xl data-[side=bottom]:h-[82svh]" : "w-full sm:max-w-[420px]",
        )}
      >
        <SheetTitle className="sr-only">Comments</SheetTitle>
        <SheetDescription className="sr-only">Comment threads for this document</SheetDescription>
        {isPhone && <div className="mx-auto mt-2 h-1 w-10 shrink-0 rounded-full bg-muted-foreground/30" />}
        {children}
      </SheetContent>
    </Sheet>
  );
}

/** Layout of the document area for the overlays placed in it (sketch bar, thread preview). */
export interface DocAreaLayout {
  /** Size of the document area (= the frame's viewport). */
  area: Size;
  /** Height of the band at the bottom taken by the annotate toolbar (0 without one). */
  bottomInset: number;
  /** Attach to the annotate toolbar's root so its height is known. */
  toolbarRef: (el: HTMLDivElement | null) => void;
}

/**
 * The document area: the frame (or its loading / error state) plus the follow banner, the
 * selection's Comment button and the annotate overlays (`overlays`: toolbar, sketch bar, preview).
 */
export function DocArea({
  frame,
  error,
  onRetry,
  followedPeer,
  onStopFollowing,
  selectionButton,
  coarse,
  overlays,
  onAreaSize,
}: {
  frame: ReactNode;
  error: string | null;
  onRetry: () => void;
  followedPeer: Peer | null;
  onStopFollowing: () => void;
  /** Where to show the floating "Comment" button for the current text selection, if anywhere. */
  selectionButton: { x: number; y: number; onComment: () => void } | null;
  /** Touch or a pen in use: big targets (`coarse:` variant). */
  coarse: boolean;
  overlays?: (layout: DocAreaLayout) => ReactNode;
  /** The document area's size changed (live miniatures lay the page out at the same size). */
  onAreaSize?: (size: Size) => void;
}) {
  const [areaEl, setAreaEl] = useState<HTMLElement | null>(null);
  const [toolbarEl, toolbarRef] = useState<HTMLDivElement | null>(null);
  const area = useElementSize(areaEl);
  const toolbar = useElementSize(toolbarEl);
  const reportSize = useEffectEvent((size: Size) => onAreaSize?.(size));
  useEffect(() => {
    if (area.w > 0) reportSize({ w: area.w, h: area.h });
  }, [area.w, area.h]);
  let body = frame;
  if (!body) {
    body = error ? (
      <PageLoadError message={error} onRetry={onRetry} />
    ) : (
      <div className="h-full overflow-hidden p-6 sm:p-10">
        <DocSkeleton />
      </div>
    );
  }
  return (
    <main
      ref={setAreaEl}
      className="relative min-w-0 flex-1 overflow-hidden bg-surface"
      data-testid="doc-area"
      data-coarse={coarse || undefined}
    >
      {body}
      {followedPeer && <FollowBanner peer={followedPeer} onStop={onStopFollowing} />}
      {selectionButton && !followedPeer && <SelectionCommentButton {...selectionButton} />}
      {overlays?.({ area, bottomInset: toolbar.h ? toolbar.h + 12 : 0, toolbarRef })}
    </main>
  );
}
