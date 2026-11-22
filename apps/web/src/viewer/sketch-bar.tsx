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
import { placeSketchBar, type Rect, type Size } from "./annotate";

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

/**
 * The unsent sketch's actions, next to its ink (never on it) and inside the document area: Comment,
 * a one-tap Post for a handwritten note (pen), undo, redo and discard.
 */
export function SketchBar({
  rect,
  area,
  bottomInset,
  canUndo,
  canRedo,
  pen,
  onComment,
  onPost,
  onCommand,
  onDiscard,
}: {
  /** The sketch's bounding box in document-area coordinates (null: unknown, dock at the top). */
  rect: Rect | null;
  area: Size;
  /** Height of the band at the bottom that the toolbar takes. */
  bottomInset: number;
  canUndo: boolean;
  canRedo: boolean;
  /** Made with a stylus: offer posting the ink as it is. */
  pen: boolean;
  onComment: () => void;
  /** Post the sketch without words; resolves when done. */
  onPost: () => Promise<unknown>;
  onCommand: (cmd: "undo" | "redo") => void;
  onDiscard: () => void;
}) {
  const [el, ref] = useState<HTMLDivElement | null>(null);
  const size = useElementSize(el);
  const [posting, setPosting] = useState(false);
  const measured = size.w > 0;
  const at = placeSketchBar(rect ?? { x: 0, y: -1e6, w: 0, h: 0 }, size, area, bottomInset);
  const post = () => {
    if (posting) return;
    setPosting(true);
    void onPost().finally(() => setPosting(false));
  };

  return (
    <div
      ref={ref}
      role="toolbar"
      aria-label="Your sketch"
      data-testid="sketch-bar"
      className={cn(
        "absolute top-0 left-0 z-20 flex items-center gap-0.5 rounded-xl border bg-background/95 p-1 shadow-lg backdrop-blur supports-backdrop-filter:bg-background/85",
        "motion-safe:transition-transform motion-safe:duration-150",
        !measured && "invisible",
      )}
      style={{ transform: `translate(${Math.round(at.x)}px, ${Math.round(at.y)}px)` }}
    >
      <button
        type="button"
        onClick={onComment}
        data-testid="sketch-comment"
        className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary px-2.5 text-[0.8rem] font-medium text-primary-foreground outline-none hover:bg-primary/85 focus-visible:ring-3 focus-visible:ring-ring/50 coarse:h-11 coarse:px-2.5 coarse:text-sm [&_svg]:size-4"
      >
        <MessageSquarePlusIcon />
        Comment
      </button>
      {pen && (
        <button
          type="button"
          onClick={post}
          disabled={posting}
          data-testid="sketch-post"
          aria-label="Post as a handwritten note"
          className="inline-flex h-8 items-center gap-1.5 rounded-lg border bg-background px-2.5 text-[0.8rem] font-medium outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-60 coarse:h-11 coarse:px-2.5 coarse:text-sm [&_svg]:size-4"
        >
          {posting ? <LoaderCircleIcon className="animate-spin" /> : <SendIcon />}
          Post
        </button>
      )}
      <span aria-hidden className="mx-0.5 h-5 w-px bg-border coarse:h-7" />
      <BarIcon label="Undo" disabled={!canUndo} onClick={() => onCommand("undo")} testId="sketch-undo">
        <Undo2Icon />
      </BarIcon>
      <BarIcon label="Redo" disabled={!canRedo} onClick={() => onCommand("redo")} testId="sketch-redo">
        <Redo2Icon />
      </BarIcon>
      <BarIcon label="Discard sketch" onClick={onDiscard} testId="sketch-discard">
        <Trash2Icon />
      </BarIcon>
    </div>
  );
}
