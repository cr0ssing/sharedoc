import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useElementSize } from "@/hooks/use-element-size";
import { cn } from "@/lib/utils";
import {
  LoaderCircleIcon,
  MessageSquarePlusIcon,
  Redo2Icon,
  SendIcon,
  Trash2Icon,
  Undo2Icon,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import type { DrawingAnchor } from "@sharedoc/shared";
import { placeSketchBar, type Rect, type Size } from "./annotate";
import { DrawingThumb } from "./drawing-thumb";

function BarIcon({
  label,
  disabled,
  onClick,
  testId,
  children,
}: {
  label: string;
  disabled?: boolean;
  onClick: () => void;
  testId: string;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          disabled={disabled}
          onClick={onClick}
          data-testid={testId}
          className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-40 coarse:size-11 [&_svg]:size-4 coarse:[&_svg]:size-5"
        >
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" sideOffset={6}>
        {label}
      </TooltipContent>
    </Tooltip>
  );
}

/** Below this document-area width a pen bar shows Comment as an icon (the Post thumbnail needs room). */
const NARROW = 420;

/**
 * The unsent sketch's actions, next to its ink (never on it) and inside the document area: Comment,
 * a one-tap Post for a handwritten note (pen) that shows what it posts, undo, redo and discard.
 * Without ink but with history (everything undone or erased) only undo / redo remain.
 */
export function SketchBar({
  anchor,
  rect,
  area,
  bottomInset,
  canUndo,
  canRedo,
  pen,
  busy,
  onComment,
  onPost,
  onCommand,
  onDiscard,
}: {
  /** The sketch as the app shows it (null: no ink right now). One-tap Post sends exactly this. */
  anchor: DrawingAnchor | null;
  /** The sketch's bounding box in document-area coordinates (null: unknown, dock at the top). */
  rect: Rect | null;
  area: Size;
  /** Height of the band at the bottom that the toolbar takes. */
  bottomInset: number;
  canUndo: boolean;
  canRedo: boolean;
  /** Made with a stylus: offer posting the ink as it is. */
  pen: boolean;
  /** Being posted or restored: nothing can be done with it for the moment. */
  busy: boolean;
  onComment: () => void;
  /** Post `anchor` without words. */
  onPost: (anchor: DrawingAnchor) => Promise<unknown>;
  onCommand: (cmd: "undo" | "redo") => void;
  onDiscard: () => void;
}) {
  const [el, ref] = useState<HTMLDivElement | null>(null);
  const size = useElementSize(el);
  const measured = size.w > 0;
  const at = placeSketchBar(rect ?? { x: 0, y: -1e6, w: 0, h: 0 }, size, area, bottomInset);
  const iconComment = pen && area.w < NARROW;

  return (
    <div
      ref={ref}
      role="toolbar"
      aria-label="Your sketch"
      aria-busy={busy || undefined}
      data-testid="sketch-bar"
      data-empty={!anchor || undefined}
      className={cn(
        "absolute top-0 left-0 z-20 flex items-center gap-0.5 rounded-xl border bg-background/95 p-1 shadow-lg backdrop-blur supports-backdrop-filter:bg-background/85",
        "motion-safe:transition-transform motion-safe:duration-150",
        !measured && "invisible",
      )}
      style={{ transform: `translate(${Math.round(at.x)}px, ${Math.round(at.y)}px)` }}
    >
      {anchor && (
        <>
          <button
            type="button"
            onClick={onComment}
            disabled={busy}
            aria-label={iconComment ? "Comment on the sketch" : undefined}
            data-testid="sketch-comment"
            className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary px-2.5 text-[0.8rem] font-medium text-primary-foreground outline-none hover:bg-primary/85 focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-60 coarse:h-11 coarse:min-w-11 coarse:justify-center coarse:px-2.5 coarse:text-sm [&_svg]:size-4"
          >
            <MessageSquarePlusIcon />
            {!iconComment && "Comment"}
          </button>
          {pen && (
            <button
              type="button"
              onClick={() => void onPost(anchor)}
              disabled={busy}
              data-testid="sketch-post"
              aria-label="Post this sketch as a handwritten note"
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border bg-background pr-2.5 pl-1 text-[0.8rem] font-medium outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-60 coarse:h-11 coarse:pl-1 coarse:text-sm [&_svg]:size-4"
            >
              {/* exactly what Post sends, drawn by the app (not by the document) */}
              <DrawingThumb anchor={anchor} height={26} width={44} className="w-11 shrink-0 coarse:w-12" />
              {busy ? <LoaderCircleIcon className="animate-spin" /> : <SendIcon />}
              Post
            </button>
          )}
          <span aria-hidden className="mx-0.5 h-5 w-px bg-border coarse:h-7" />
        </>
      )}
      <BarIcon
        label="Undo"
        disabled={!canUndo || busy}
        onClick={() => onCommand("undo")}
        testId="sketch-undo"
      >
        <Undo2Icon />
      </BarIcon>
      <BarIcon
        label="Redo"
        disabled={!canRedo || busy}
        onClick={() => onCommand("redo")}
        testId="sketch-redo"
      >
        <Redo2Icon />
      </BarIcon>
      {anchor && (
        <BarIcon label="Discard sketch" disabled={busy} onClick={onDiscard} testId="sketch-discard">
          <Trash2Icon />
        </BarIcon>
      )}
    </div>
  );
}
