import { UserAvatar } from "@/components/user-avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useNow } from "@/hooks/use-now";
import { renderMarkdown } from "@/lib/markdown";
import { absoluteTime, relativeTime } from "@/lib/time";
import { cn } from "@/lib/utils";
import type { Anchor, Comment, CommentThread } from "@sharedoc/shared";
import {
  CheckIcon,
  CopyIcon,
  FileTextIcon,
  MoreHorizontalIcon,
  PencilIcon,
  RotateCcwIcon,
  SquareDashedMousePointerIcon,
  Trash2Icon,
} from "lucide-react";
import { useState } from "react";
import { Composer } from "./composer";
import { AddReaction, Reactions } from "./reactions";

export interface CommentActions {
  createThread(body: string, anchor: Anchor | null): Promise<boolean>;
  reply(threadId: string, body: string): Promise<boolean>;
  edit(commentId: string, body: string): Promise<boolean>;
  remove(comment: Comment): Promise<void>;
  setResolved(threadId: string, resolved: boolean): Promise<void>;
  react(commentId: string, emoji: string): Promise<void>;
}

export type ThreadPlacement = "page" | "general" | "other-page" | "outdated";

export function AnchorQuote({ anchor, outdated, compact }: { anchor: Anchor; outdated?: boolean; compact?: boolean }) {
  if (anchor.type === "text") {
    return (
      <blockquote
        className={cn(
          "border-l-2 pl-2.5 text-[13px] leading-snug text-muted-foreground",
          outdated ? "border-muted-foreground/30 line-through decoration-muted-foreground/50" : "border-highlight",
          compact ? "line-clamp-2" : "line-clamp-3",
        )}
      >
        {anchor.exact}
      </blockquote>
    );
  }
  return (
    <div
      className={cn(
        "flex min-w-0 items-center gap-1.5 text-[13px] text-muted-foreground",
        outdated && "line-through decoration-muted-foreground/50",
      )}
    >
      <SquareDashedMousePointerIcon className="size-3.5 shrink-0" />
      <code className="shrink-0 rounded bg-muted px-1 py-px font-mono text-xs text-foreground/80">&lt;{anchor.tag ?? "element"}&gt;</code>
      {anchor.text && <span className="truncate">“{anchor.text.slice(0, 60)}{anchor.text.length > 60 ? "…" : ""}”</span>}
    </div>
  );
}

export function ThreadCard({
  thread,
  placement,
  pageTitle,
  selfId,
  isOwner,
  readOnly,
  active,
  hovered,
  actions,
  onActivate,
  onHover,
  onOpenPage,
}: {
  thread: CommentThread;
  placement: ThreadPlacement;
  pageTitle?: string;
  selfId: string;
  isOwner: boolean;
  readOnly: boolean;
  active: boolean;
  hovered: boolean;
  actions: CommentActions;
  onActivate: () => void;
  onHover: (hover: boolean) => void;
  onOpenPage?: () => void;
}) {
  const [replying, setReplying] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const resolved = thread.resolved;
  const collapsed = resolved && !active && !expanded;
  const outdated = placement === "outdated";

  return (
    <article
      id={`thread-${thread.id}`}
      data-testid="thread"
      data-thread-id={thread.id}
      data-resolved={resolved || undefined}
      tabIndex={-1}
      onMouseEnter={() => onHover(true)}
      onMouseLeave={() => onHover(false)}
      onFocus={() => onHover(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onHover(false);
      }}
      onClick={(e) => {
        const t = e.target as HTMLElement;
        if (t.closest("button,a,textarea,input,[role=menuitem]")) return;
        onActivate();
      }}
      className={cn(
        "group/thread relative scroll-mt-4 rounded-xl border bg-card text-card-foreground transition-[box-shadow,border-color,background-color] outline-none",
        active ? "border-primary/50 shadow-md ring-2 ring-primary/15" : hovered ? "border-foreground/15 shadow-sm" : "shadow-xs",
        resolved && !active && "bg-muted/40",
        "cursor-default",
      )}
    >
      {(thread.anchor || placement === "general") && (
        <div className="flex items-start gap-2 px-3.5 pt-3">
          <div className="min-w-0 flex-1">
            {thread.anchor ? (
              <AnchorQuote anchor={thread.anchor} outdated={outdated} compact={collapsed} />
            ) : (
              <span className="text-xs font-medium text-muted-foreground">General comment</span>
            )}
            {(placement === "other-page" || outdated) && (
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                {outdated && (
                  <Badge variant="outline" className="h-5 text-[11px] text-muted-foreground">
                    Outdated
                  </Badge>
                )}
                {placement === "other-page" && thread.anchor && (
                  <button
                    type="button"
                    onClick={onOpenPage}
                    className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
                  >
                    <FileTextIcon className="size-3" />
                    {pageTitle ?? thread.anchor.page}
                  </button>
                )}
              </div>
            )}
          </div>
          {!readOnly && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className={cn("-mt-0.5 -mr-1 shrink-0 text-muted-foreground", resolved ? "text-emerald-600 dark:text-emerald-400" : "hover:text-emerald-600")}
                  aria-label={resolved ? "Reopen thread" : "Resolve thread"}
                  data-testid={resolved ? "reopen" : "resolve"}
                  onClick={() => void actions.setResolved(thread.id, !resolved)}
                >
                  {resolved ? <RotateCcwIcon /> : <CheckIcon />}
                </Button>
              </TooltipTrigger>
              <TooltipContent>{resolved ? "Reopen" : "Resolve"}</TooltipContent>
            </Tooltip>
          )}
        </div>
      )}

      {collapsed ? (
        <button
          type="button"
          className="flex w-full items-center gap-2 px-3.5 pt-2 pb-3 text-left text-xs text-muted-foreground hover:text-foreground"
          onClick={() => setExpanded(true)}
        >
          <UserAvatar id={thread.author.id} name={thread.author.name} kind={thread.author.kind} size="sm" />
          <span className="min-w-0 flex-1 truncate">
            <span className="font-medium text-foreground/80">{thread.author.name}</span>
            {thread.replies.length > 0 && <span> +{thread.replies.length}</span>}
            {": "}
            {thread.body.replace(/\s+/g, " ")}
          </span>
          <span className="inline-flex shrink-0 items-center gap-1 text-emerald-700 dark:text-emerald-400">
            <CheckIcon className="size-3" />
            Resolved
          </span>
        </button>
      ) : (
        <div className="pb-1">
          <CommentItem comment={thread} selfId={selfId} isOwner={isOwner} readOnly={readOnly} actions={actions} root />
          {thread.replies.map((r) => (
            <CommentItem key={r.id} comment={r} selfId={selfId} isOwner={isOwner} readOnly={readOnly} actions={actions} />
          ))}
          {resolved && (
            <p className="flex items-center gap-1 px-3.5 pt-1 pb-2 text-xs text-emerald-700 dark:text-emerald-400">
              <CheckIcon className="size-3" />
              Resolved{thread.resolvedBy ? ` by ${thread.resolvedBy}` : ""}
            </p>
          )}
          {!readOnly && !resolved && (
            <div className="px-3.5 pt-1 pb-2.5">
              {replying ? (
                <Composer
                  placeholder="Reply…"
                  submitLabel="Reply"
                  autoFocus
                  compact
                  testId="reply-composer"
                  onCancel={() => setReplying(false)}
                  onSubmit={async (body) => {
                    const ok = await actions.reply(thread.id, body);
                    if (ok) setReplying(false);
                    return ok;
                  }}
                />
              ) : (
                <button
                  type="button"
                  data-testid="reply-button"
                  onClick={() => setReplying(true)}
                  className="h-8 w-full rounded-lg border border-transparent bg-muted/60 px-2.5 text-left text-sm text-muted-foreground transition-colors hover:border-border hover:bg-background"
                >
                  Reply…
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </article>
  );
}

function CommentItem({
  comment,
  selfId,
  isOwner,
  readOnly,
  actions,
  root,
}: {
  comment: Comment;
  selfId: string;
  isOwner: boolean;
  readOnly: boolean;
  actions: CommentActions;
  root?: boolean;
}) {
  const now = useNow();
  const [editing, setEditing] = useState(false);
  const mine = comment.author.id === selfId;
  const canModify = !readOnly && (mine || isOwner);

  return (
    <div className={cn("group/comment px-3.5 pt-3", !root && "border-t border-dashed border-border/70 mt-2")} data-testid="comment">
      <div className="flex items-center gap-2">
        <UserAvatar id={comment.author.id} name={comment.author.name} kind={comment.author.kind} size="sm" />
        <div className="flex min-w-0 flex-1 items-baseline gap-1.5">
          <span className="truncate text-sm font-medium">{comment.author.name}</span>
          {comment.author.kind === "agent" && (
            <Badge variant="secondary" className="h-4 shrink-0 px-1.5 text-[10px] font-semibold tracking-wide uppercase">
              agent
            </Badge>
          )}
          <Tooltip>
            <TooltipTrigger asChild>
              <time dateTime={comment.createdAt} className="shrink-0 text-xs text-muted-foreground">
                {relativeTime(comment.createdAt, now)}
              </time>
            </TooltipTrigger>
            <TooltipContent>{absoluteTime(comment.createdAt)}</TooltipContent>
          </Tooltip>
          {comment.edited && <span className="shrink-0 text-xs text-muted-foreground">· edited</span>}
        </div>
        {!readOnly && (
          <div className="flex shrink-0 items-center">
            {comment.reactions.every((r) => r.authors.length === 0) && (
              <AddReaction subtle onPick={(e) => void actions.react(comment.id, e)} />
            )}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label="Comment actions"
                  className="rounded-full text-muted-foreground opacity-0 group-hover/comment:opacity-100 group-focus-within/comment:opacity-100 aria-expanded:opacity-100 pointer-coarse:opacity-100"
                >
                  <MoreHorizontalIcon />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-40">
                <DropdownMenuItem onSelect={() => void navigator.clipboard?.writeText(comment.body)}>
                  <CopyIcon />
                  Copy text
                </DropdownMenuItem>
                {canModify && (
                  <>
                    <DropdownMenuItem onSelect={() => setEditing(true)}>
                      <PencilIcon />
                      Edit
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem variant="destructive" onSelect={() => void actions.remove(comment)}>
                      <Trash2Icon />
                      {root ? "Delete thread" : "Delete"}
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}
      </div>
      <div className="mt-1.5 pl-8">
        {editing ? (
          <Composer
            placeholder="Edit comment"
            submitLabel="Save"
            initial={comment.body}
            autoFocus
            onCancel={() => setEditing(false)}
            onSubmit={async (body) => {
              const ok = await actions.edit(comment.id, body);
              if (ok) setEditing(false);
              return false;
            }}
          />
        ) : (
          <div className="prose-comment" data-testid="comment-body">
            {renderMarkdown(comment.body)}
          </div>
        )}
        <div className="mt-1.5">
          <Reactions reactions={comment.reactions} selfId={selfId} readOnly={readOnly} onToggle={(e) => void actions.react(comment.id, e)} />
        </div>
      </div>
    </div>
  );
}
