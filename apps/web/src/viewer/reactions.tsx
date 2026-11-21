import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { isOwnReactionAuthor } from "@/lib/permissions";
import { cn } from "@/lib/utils";
import { QUICK_EMOJIS, type Reaction } from "@sharedoc/shared";
import { SmilePlusIcon } from "lucide-react";
import { useState } from "react";

function namesLabel(r: Reaction, selfId: string, meId: string | null) {
  const names = r.authors.map((a) => (isOwnReactionAuthor(a, selfId, meId) ? "You" : a.name));
  if (names.length <= 3) return names.join(", ");
  return `${names.slice(0, 3).join(", ")} and ${names.length - 3} more`;
}

export function Reactions({
  reactions,
  selfId,
  meId = null,
  readOnly,
  onToggle,
}: {
  reactions: Reaction[];
  selfId: string;
  meId?: string | null;
  readOnly?: boolean;
  onToggle: (emoji: string) => void;
}) {
  const visible = reactions.filter((r) => r.authors.length > 0);
  if (visible.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-1" data-testid="reactions">
      {visible.map((r) => {
        const mine = r.authors.some((a) => isOwnReactionAuthor(a, selfId, meId));
        return (
          <Tooltip key={r.emoji}>
            <TooltipTrigger asChild>
              <button
                type="button"
                disabled={readOnly}
                onClick={() => onToggle(r.emoji)}
                aria-pressed={mine}
                data-testid="reaction-chip"
                className={cn(
                  "inline-flex h-6 items-center gap-1 rounded-full border px-2 text-xs tabular-nums transition-colors",
                  mine
                    ? "border-primary/40 bg-primary/10 text-primary hover:bg-primary/15"
                    : "border-border bg-background text-muted-foreground hover:border-foreground/20 hover:bg-muted",
                )}
              >
                <span className="text-[13px] leading-none">{r.emoji}</span>
                <span className="font-medium">{r.authors.length}</span>
              </button>
            </TooltipTrigger>
            <TooltipContent>{namesLabel(r, selfId, meId)}</TooltipContent>
          </Tooltip>
        );
      })}
      {!readOnly && <AddReaction onPick={onToggle} />}
    </div>
  );
}

export function AddReaction({ onPick, subtle }: { onPick: (emoji: string) => void; subtle?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="Add reaction"
          data-testid="add-reaction"
          className={cn(
            "rounded-full text-muted-foreground",
            subtle &&
              "opacity-0 group-hover/comment:opacity-100 group-focus-within/comment:opacity-100 aria-expanded:opacity-100 pointer-coarse:opacity-100",
          )}
        >
          <SmilePlusIcon />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-auto p-1.5" align="start" side="top">
        <div className="flex gap-0.5">
          {QUICK_EMOJIS.map((e) => (
            <button
              key={e}
              type="button"
              className="flex size-8 items-center justify-center rounded-md text-lg transition-transform hover:scale-110 hover:bg-muted"
              onClick={() => {
                setOpen(false);
                onPick(e);
              }}
            >
              {e}
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}
