import { Badge } from "@/components/ui/badge";
import { useElementSize } from "@/hooks/use-element-size";
import { renderMarkdown } from "@/lib/markdown";
import { CommentImages } from "./comment-images";
import { cn } from "@/lib/utils";
import type { CommentThread } from "@sharedoc/shared";
import {
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  MessageSquareTextIcon,
  ReplyIcon,
  RotateCcwIcon,
} from "lucide-react";
import { useState, type MouseEvent, type ReactNode } from "react";
import { bodyExcerpt, hasBody, placePreview, type Rect, type Size } from "./annotate";
import { Composer } from "./composer";
import { AuthorAvatar, CommentByline, type CommentActions } from "./thread-card";

function CardButton({
  onClick,
  testId,
  label,
  children,
  className,
}: {
  onClick: () => void;
  testId?: string;
  label?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      data-testid={testId}
      className={cn(
        "inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg px-2 text-[0.8rem] font-medium text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 coarse:h-11 coarse:min-w-11 coarse:px-3 [&_svg]:size-4",
        className,
      )}
    >
      {children}
    </button>
  );
}

/**
 * The thread(s) under a highlight at a glance, shown by the app (never inside the document frame)
 * next to the hovered or tapped part of the highlight: author, time, body (clamped), reactions, replies and the latest one, resolved state, and Open / Reply / Resolve. With several
 * threads under the pointer, a stepper goes through them.
 */
export function ThreadPreview({
  threads,
  index,
  onIndex,
  rect,
  area,
  bottomInset,
  pinned,
  readOnly,
  actions,
  onOpen,
  onPointerEnter,
  onPointerLeave,
  onInteract,
}: {
  threads: CommentThread[];
  index: number;
  onIndex: (i: number) => void;
  rect: Rect;
  area: Size;
  bottomInset: number;
  /** Shown by a tap or held by an interaction: does not close when the pointer leaves. */
  pinned: boolean;
  readOnly: boolean;
  actions: CommentActions;
  onOpen: (thread: CommentThread) => void;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
  /** The user clicked or focused something in the card: keep it open. */
  onInteract: () => void;
}) {
  const [el, ref] = useState<HTMLDivElement | null>(null);
  const size = useElementSize(el);
  const [replyingTo, setReplyingTo] = useState<string | null>(null);
  const i = Math.min(index, threads.length - 1);
  const thread = threads[i]!;
  const at = placePreview(rect, size, area, bottomInset);
  const latest = thread.replies.at(-1);
  const replying = replyingTo === thread.id;

  /** A tap / click on the card itself (not on one of its controls or links) opens the thread. */
  const onCardClick = (e: MouseEvent) => {
    if ((e.target as Element).closest("a,button,textarea,input,[role=button]")) return;
    onOpen(thread);
  };

  return (
    <div
      ref={ref}
      role="group"
      aria-label={`Thread by ${thread.author.name}`}
      data-testid="thread-preview"
      data-thread-preview=""
      data-thread-id={thread.id}
      data-pinned={pinned || undefined}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onPointerDownCapture={onInteract}
      onFocusCapture={onInteract}
      className={cn(
        "absolute top-0 left-0 z-30 w-[min(340px,calc(100%-16px))] overflow-hidden rounded-xl border bg-popover text-popover-foreground shadow-xl",
        size.w === 0 ? "invisible" : "animate-pop",
      )}
      // left / top, not a transform: the pop-in animation animates `transform` and would override a
      // translate for its duration (the card showed at the top-left corner, then jumped into place)
      style={{ left: Math.round(at.x), top: Math.round(at.y) }}
    >
      {/* clicking the card opens the thread; "Open thread" below is the keyboard path */}
      <div
        role="presentation"
        className="cursor-pointer px-3.5 pt-3"
        onClick={onCardClick}
        onKeyDown={(e) => {
          if (e.key === "Enter" && e.target === e.currentTarget) onOpen(thread);
        }}
        data-testid="preview-open-area"
      >
        <div className="flex items-center gap-2">
          <AuthorAvatar author={thread.author} />
          <CommentByline comment={thread} />
          {threads.length > 1 && (
            <div className="-mr-1.5 flex shrink-0 items-center" data-testid="preview-stepper">
              <CardButton
                label="Previous thread"
                testId="preview-prev"
                className="px-1"
                onClick={() => onIndex((i - 1 + threads.length) % threads.length)}
              >
                <ChevronLeftIcon />
              </CardButton>
              <span className="text-xs text-muted-foreground tabular-nums" aria-live="polite">
                {i + 1} of {threads.length}
              </span>
              <CardButton
                label="Next thread"
                testId="preview-next"
                className="px-1"
                onClick={() => onIndex((i + 1) % threads.length)}
              >
                <ChevronRightIcon />
              </CardButton>
            </div>
          )}
        </div>
        {/* no sketch or region tile: the card sits right next to the highlight it describes */}
        {thread.anchor?.type === "drawing" && !hasBody(thread) && (
          <p className="mt-1.5 text-xs text-muted-foreground italic">{bodyExcerpt(thread)}</p>
        )}
        {hasBody(thread) && (
          <div className="mt-1.5 line-clamp-4 prose-comment" data-testid="preview-body">
            {renderMarkdown(thread.body)}
          </div>
        )}
        {thread.images.length > 0 && (
          <CommentImages
            docId={thread.docId}
            images={thread.images}
            height={48}
            canRemove={false}
            onRemove={() => {}}
            className="mt-1.5"
          />
        )}
        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1">
          {thread.reactions.map((r) => (
            <span
              key={r.emoji}
              className="inline-flex h-6 items-center gap-1 rounded-full border bg-background px-2 text-xs text-muted-foreground tabular-nums"
              title={r.authors.map((a) => a.name).join(", ")}
              data-testid="preview-reaction"
            >
              <span className="text-[13px] leading-none">{r.emoji}</span>
              <span className="font-medium">{r.authors.length}</span>
            </span>
          ))}
          {thread.resolved && (
            <Badge
              variant="outline"
              className="h-5 gap-1 border-emerald-600/30 text-[11px] text-emerald-700 dark:text-emerald-400"
            >
              <CheckIcon className="size-3" />
              Resolved
            </Badge>
          )}
        </div>
        {latest && (
          <div
            className="mt-2 flex items-start gap-2 border-t border-dashed pt-2 text-xs"
            data-testid="preview-replies"
          >
            <span className="mt-px shrink-0 font-medium text-muted-foreground">
              {thread.replies.length} {thread.replies.length === 1 ? "reply" : "replies"}
            </span>
            <span className="min-w-0 flex-1 truncate">
              <span className="font-medium">{latest.author.name}</span>
              <span className="text-muted-foreground">: {bodyExcerpt(latest)}</span>
            </span>
          </div>
        )}
      </div>
      {replying ? (
        <div className="px-3.5 pt-2 pb-3">
          <Composer
            placeholder="Reply…"
            submitLabel="Reply"
            draftKey={`reply:${thread.id}`}
            autoFocus
            compact
            testId="preview-reply-composer"
            attachments
            onCancel={() => setReplyingTo(null)}
            onSubmit={async (body, images) => {
              const ok = await actions.reply(thread.id, body, images);
              if (ok) setReplyingTo(null);
              return ok;
            }}
          />
        </div>
      ) : (
        <div className="mt-1 flex items-center gap-0.5 border-t px-1.5 py-1">
          <CardButton onClick={() => onOpen(thread)} testId="preview-open">
            <MessageSquareTextIcon />
            Open thread
          </CardButton>
          {!readOnly && !thread.resolved && (
            <CardButton onClick={() => setReplyingTo(thread.id)} testId="preview-reply">
              <ReplyIcon />
              Reply
            </CardButton>
          )}
          {!readOnly && (
            <CardButton
              className="ml-auto"
              onClick={() => void actions.setResolved(thread.id, !thread.resolved)}
              testId={thread.resolved ? "preview-reopen" : "preview-resolve"}
            >
              {thread.resolved ? <RotateCcwIcon /> : <CheckIcon />}
              {thread.resolved ? "Reopen" : "Resolve"}
            </CardButton>
          )}
        </div>
      )}
    </div>
  );
}
