import type { PostPicture } from "./use-composer-picture";
import { CommentImages } from "./comment-images";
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
import { actingFor, isOwnComment } from "@/lib/permissions";
import { cn } from "@/lib/utils";
import type { Anchor, Comment, CommentThread } from "@sharedoc/shared";
import {
  BrushIcon,
  CheckIcon,
  CopyIcon,
  FileTextIcon,
  MoreHorizontalIcon,
  ImageOffIcon,
  PencilIcon,
  PenLineIcon,
  RotateCcwIcon,
  ScanIcon,
  SquareDashedMousePointerIcon,
  Trash2Icon,
} from "lucide-react";
import { use, useState, type ReactNode } from "react";
import { bodyExcerpt, describeRegion, drawingKind, hasBody } from "./annotate";
import { Composer } from "./composer";
import { DraftsContext, hasDraft } from "./composer-state";
import { AnchorTile } from "./anchor-tile";
import { AddReaction, Reactions } from "./reactions";
import type { ThreadPlacement } from "./thread-groups";

export interface CommentActions {
  /**
   * With a region or drawing anchor, `picture` is its snapshot (or `declined`, see
   * `useComposerPicture`); `images` are attached images (any comment).
   */
  createThread(body: string, anchor: Anchor | null, picture?: PostPicture, images?: Blob[]): Promise<boolean>;
  reply(threadId: string, body: string, images?: Blob[]): Promise<boolean>;
  edit(commentId: string, body: string): Promise<boolean>;
  remove(comment: Comment): Promise<void>;
  setResolved(threadId: string, resolved: boolean): Promise<void>;
  react(commentId: string, emoji: string): Promise<void>;
  /** Removes a thread's picture for good (its author or an owner). */
  removeSnapshot(threadId: string): Promise<void>;
  /** Removes one image attached to a comment (its author or an owner). */
  removeImage(commentId: string, imageId: string): Promise<void>;
}

function isAreaAnchor(anchor: Anchor | null): boolean {
  return anchor?.type === "drawing" || anchor?.type === "region";
}

/** Element anchors store at most this many characters of the element's text (see the bridge). */
const ELEMENT_TEXT_MAX = 120;

/**
 * The commented text or element. Phrasing elements only, so it can sit inside a button.
 * Long quotes wrap (anywhere, for URLs and hashes) and are clamped to a few lines, so the quote
 * never makes its card wider than the sidebar.
 */
export function AnchorQuote({
  anchor,
  outdated,
  compact,
}: {
  anchor: Anchor;
  outdated?: boolean;
  compact?: boolean;
}) {
  const clamp = compact ? "line-clamp-2" : "line-clamp-3";
  const strike = outdated && "line-through decoration-muted-foreground/50";
  if (anchor.type === "text") {
    return (
      <span
        className={cn(
          "block min-w-0 border-l-2 pl-2.5 text-[13px] leading-snug wrap-anywhere text-muted-foreground",
          outdated ? "border-muted-foreground/30" : "border-highlight",
          strike,
          clamp,
        )}
      >
        {anchor.exact}
      </span>
    );
  }
  if (anchor.type === "drawing") {
    return (
      <span className="block min-w-0">
        <span
          className={cn(
            "block min-w-0 text-[13px] leading-snug wrap-anywhere text-muted-foreground",
            strike,
            "line-clamp-2",
          )}
          data-testid="anchor-caption"
        >
          <span className="mr-1.5 font-medium whitespace-nowrap text-foreground/80">
            {anchor.pen ? (
              <PenLineIcon className="mr-1 inline size-3.5 align-[-2px]" />
            ) : (
              <BrushIcon className="mr-1 inline size-3.5 align-[-2px]" />
            )}
            {drawingKind(anchor)}
          </span>
          <ElementExcerpt anchor={anchor} prefix="on" />
        </span>
      </span>
    );
  }
  return (
    <span
      className={cn(
        "block min-w-0 text-[13px] leading-snug wrap-anywhere text-muted-foreground",
        strike,
        clamp,
      )}
      aria-label={anchor.type === "region" ? describeRegion(anchor) : undefined}
    >
      {anchor.type === "region" ? (
        <ElementExcerpt
          anchor={anchor}
          icon={<ScanIcon className="mr-1.5 inline size-3.5 align-[-2px]" />}
          prefix="Region of"
        />
      ) : (
        <ElementExcerpt
          anchor={anchor}
          icon={<SquareDashedMousePointerIcon className="mr-1.5 inline size-3.5 align-[-2px]" />}
        />
      )}
    </span>
  );
}

/**
 * An element (or the base element of a region or drawing): icon, tag badge and text excerpt.
 * Inline flow: icon and tag badge start the first line, the excerpt follows and wraps beneath them.
 * The nowrap group (and no whitespace before the “) leaves no break opportunity between icon, badge
 * and excerpt, so a long unbroken excerpt (hash, URL) continues on the badge's line. Only the tag
 * text itself may wrap (whitespace-normal + inherited wrap-anywhere), so a very long custom-element
 * tag on a narrow phone breaks inside the badge instead of overflowing the card.
 */
function ElementExcerpt({
  anchor,
  icon,
  prefix,
}: {
  anchor: { tag?: string; text?: string };
  icon?: ReactNode;
  prefix?: string;
}) {
  return (
    <>
      <span className="mr-1.5 whitespace-nowrap">
        {icon}
        {prefix && <span className="mr-1">{prefix}</span>}
        <code className="rounded bg-muted px-1 py-px font-mono text-xs whitespace-normal text-foreground/80 box-decoration-clone">
          &lt;{anchor.tag ?? "element"}&gt;
        </code>
      </span>
      {anchor.text && (
        <>
          “{anchor.text}
          {anchor.text.length >= ELEMENT_TEXT_MAX ? "…" : ""}”
        </>
      )}
    </>
  );
}

interface ThreadCardProps {
  thread: CommentThread;
  /** The anchor may show a live page miniature (see the workspace's `anchorLive`). */
  tileLive: boolean;
  placement: ThreadPlacement;
  pageTitle?: string;
  selfId: string;
  meId: string | null;
  isOwner: boolean;
  readOnly: boolean;
  active: boolean;
  hovered: boolean;
  actions: CommentActions;
  /** Select the thread: highlight it and scroll the document to its anchor (or open its page). */
  onActivate: () => void;
  onHover: (hover: boolean) => void;
  onOpenPage?: () => void;
}

export function ThreadCard(props: ThreadCardProps) {
  const { thread, placement, active, hovered, onHover } = props;
  const [expanded, setExpanded] = useState(false);
  const resolved = thread.resolved;
  const collapsed = resolved && !active && !expanded;

  return (
    <article
      id={`thread-${thread.id}`}
      data-testid="thread"
      data-thread-id={thread.id}
      data-resolved={resolved || undefined}
      data-active={active || undefined}
      aria-label={`Thread by ${thread.author.name}`}
      onMouseEnter={() => onHover(true)}
      onMouseLeave={() => onHover(false)}
      onFocus={() => onHover(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) onHover(false);
      }}
      className={cn(
        "group/thread relative scroll-mt-4 rounded-xl border bg-card text-card-foreground transition-[box-shadow,border-color,background-color]",
        active
          ? "border-primary/50 shadow-md ring-2 ring-primary/15"
          : hovered
            ? "border-foreground/15 shadow-sm"
            : "shadow-xs",
        resolved && !active && "bg-muted/40",
      )}
    >
      {(thread.anchor || placement === "general") && <ThreadHeader {...props} collapsed={collapsed} />}
      {collapsed ? (
        <CollapsedSummary thread={thread} onExpand={() => setExpanded(true)} />
      ) : (
        <ThreadBody {...props} />
      )}
    </article>
  );
}

/** Anchor quote (a button that activates the thread), page/outdated badges and resolve toggle. */
function ThreadHeader({
  thread,
  placement,
  pageTitle,
  readOnly,
  collapsed,
  active,
  tileLive,
  actions,
  onActivate,
  onOpenPage,
  selfId,
  meId,
  isOwner,
}: ThreadCardProps & { collapsed: boolean }) {
  const outdated = placement === "outdated";
  const resolved = thread.resolved;
  const area = thread.anchor?.type === "drawing" || thread.anchor?.type === "region" ? thread.anchor : null;
  return (
    <div className="flex items-start gap-2 px-3.5 pt-3">
      <div className="min-w-0 flex-1">
        {area && (
          // one row: the page behind the sketch / region first (the primary picture; the button below
          // is the keyboard path), then the attached images
          <div className="mb-1.5 flex gap-1.5" data-testid="thread-pictures">
            <div role="presentation" className="min-w-[45%] flex-1 cursor-pointer" onClick={onActivate}>
              <AnchorTile
                anchor={area}
                docId={thread.docId}
                snapshot={thread.snapshot?.state === "present" ? thread.snapshot : null}
                height={collapsed ? 56 : 112}
                live={tileLive}
                priority={active ? 1 : 0}
                className={cn(outdated && "opacity-60")}
              />
            </div>
            {thread.images.length > 0 && (
              <CommentImages
                docId={thread.docId}
                images={thread.images}
                height={collapsed ? 56 : 112}
                canRemove={!readOnly && (isOwnComment(thread, selfId, meId) || isOwner)}
                onRemove={(imageId) => void actions.removeImage(thread.id, imageId)}
                className="min-w-0 overflow-x-auto"
              />
            )}
          </div>
        )}
        <button
          type="button"
          onClick={onActivate}
          className="block w-full rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-label={placement === "page" ? "Show in document" : "Select thread"}
          data-testid="thread-anchor"
        >
          {thread.anchor ? (
            <AnchorQuote anchor={thread.anchor} outdated={outdated} compact={collapsed} />
          ) : (
            <span className="text-xs font-medium text-muted-foreground">General comment</span>
          )}
        </button>
        {outdated && (
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <Badge variant="outline" className="h-5 text-[11px] text-muted-foreground">
              {/* read-only = an old version: anchors describe the latest one */}
              {readOnly ? "Not in this version" : "Outdated"}
            </Badge>
          </div>
        )}
        {placement === "other-page" && thread.anchor && (
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={onOpenPage}
              className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
            >
              <FileTextIcon className="size-3" />
              {pageTitle ?? thread.anchor.page}
            </button>
          </div>
        )}
      </div>
      {!readOnly && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon-xs"
              className={cn(
                "-mt-0.5 -mr-1 shrink-0 text-muted-foreground",
                resolved ? "text-emerald-600 dark:text-emerald-400" : "hover:text-emerald-600",
              )}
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
  );
}

/** One-line summary of a resolved thread; expands on click. */
function CollapsedSummary({ thread, onExpand }: { thread: CommentThread; onExpand: () => void }) {
  return (
    <button
      type="button"
      className="flex w-full items-center gap-2 px-3.5 pt-2 pb-3 text-left text-xs text-muted-foreground hover:text-foreground"
      onClick={onExpand}
    >
      <AuthorAvatar author={thread.author} />
      <span className="min-w-0 flex-1 truncate">
        <span className="font-medium text-foreground/80">{thread.author.name}</span>
        {thread.replies.length > 0 && <span> +{thread.replies.length}</span>}
        {": "}
        <span className={cn(!hasBody(thread) && "italic")}>{bodyExcerpt(thread)}</span>
      </span>
      <span className="inline-flex shrink-0 items-center gap-1 text-emerald-700 dark:text-emerald-400">
        <CheckIcon className="size-3" />
        Resolved
      </span>
    </button>
  );
}

/** Root comment, replies, resolved note and the reply box. */
function ThreadBody({ thread, selfId, meId, isOwner, readOnly, actions }: ThreadCardProps) {
  const resolved = thread.resolved;
  const item = { selfId, meId, isOwner, readOnly, actions };
  return (
    <div className="pb-1">
      <CommentItem comment={thread} {...item} root />
      {thread.replies.map((r) => (
        <CommentItem key={r.id} comment={r} {...item} />
      ))}
      {resolved && (
        <p className="flex items-center gap-1 px-3.5 pt-1 pb-2 text-xs text-emerald-700 dark:text-emerald-400">
          <CheckIcon className="size-3" />
          Resolved{thread.resolvedBy ? ` by ${thread.resolvedBy}` : ""}
        </p>
      )}
      {!readOnly && !resolved && (
        <ReplyBox threadId={thread.id} onReply={(body, images) => actions.reply(thread.id, body, images)} />
      )}
    </div>
  );
}

function ReplyBox({
  threadId,
  onReply,
}: {
  threadId: string;
  onReply: (body: string, images: Blob[]) => Promise<boolean>;
}) {
  const drafts = use(DraftsContext);
  const draftKey = `reply:${threadId}`;
  // a reply draft that survived the panel closing is shown again right away
  const [replying, setReplying] = useState(() => hasDraft(drafts, draftKey));
  return (
    <div className="px-3.5 pt-1 pb-2.5">
      {replying ? (
        <Composer
          placeholder="Reply…"
          submitLabel="Reply"
          draftKey={draftKey}
          autoFocus
          compact
          testId="reply-composer"
          attachments
          onCancel={() => setReplying(false)}
          onSubmit={async (body, images) => {
            const ok = await onReply(body, images);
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
  );
}

interface CommentItemProps {
  comment: Comment;
  selfId: string;
  meId: string | null;
  isOwner: boolean;
  readOnly: boolean;
  actions: CommentActions;
  root?: boolean;
}

function CommentItem({ comment, selfId, meId, isOwner, readOnly, actions, root }: CommentItemProps) {
  const [editing, setEditing] = useState(false);
  const canModify = !readOnly && (isOwnComment(comment, selfId, meId) || isOwner);

  return (
    <div
      className={cn("group/comment px-3.5 pt-3", !root && "mt-2 border-t border-dashed border-border/70")}
      data-testid="comment"
    >
      <div className="flex items-center gap-2">
        <AuthorAvatar author={comment.author} />
        <CommentByline comment={comment} />
        {!readOnly && (
          <div className="flex shrink-0 items-center">
            {comment.reactions.every((r) => r.authors.length === 0) && (
              <AddReaction subtle onPick={(e) => void actions.react(comment.id, e)} />
            )}
            {(hasBody(comment) || canModify) && (
              <CommentMenu
                comment={comment}
                canModify={canModify}
                root={root}
                onEdit={() => setEditing(true)}
                onDelete={() => void actions.remove(comment)}
                onRemovePicture={
                  root && comment.snapshot?.state === "present"
                    ? () => void actions.removeSnapshot(comment.id)
                    : undefined
                }
              />
            )}
          </div>
        )}
      </div>
      <div className="mt-1.5 pl-8">
        {editing ? (
          <Composer
            placeholder={hasBody(comment) ? "Edit comment" : "Add words to your note…"}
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
          hasBody(comment) && (
            <div className="prose-comment" data-testid="comment-body">
              {renderMarkdown(comment.body)}
            </div>
          )
        )}
        {/* a sketch's or region's root shows its images next to the page, in the header */}
        {comment.images.length > 0 && !(root && isAreaAnchor(comment.anchor)) && (
          <CommentImages
            docId={comment.docId}
            images={comment.images}
            canRemove={canModify}
            onRemove={(imageId) => void actions.removeImage(comment.id, imageId)}
            className={cn("flex-wrap", hasBody(comment) && "mt-1.5")}
          />
        )}
        <div className={cn(hasBody(comment) || editing || comment.images.length > 0 ? "mt-1.5" : "-mt-0.5")}>
          <Reactions
            reactions={comment.reactions}
            selfId={selfId}
            meId={meId}
            readOnly={readOnly}
            onToggle={(e) => void actions.react(comment.id, e)}
          />
        </div>
      </div>
    </div>
  );
}

/**
 * Guests: coloured initials (agents: their product's logo, see `agentBrand`, else the bot icon). Accounts: their picture and the signed-in mark;
 * an agent acting for an account gets the account's picture as a small badge on the bot icon.
 */
export function AuthorAvatar({ author }: { author: Comment["author"] }) {
  const forAccount = actingFor(author);
  if (forAccount)
    return (
      <span className="relative shrink-0" data-testid="agent-for-account">
        <UserAvatar id={author.id} name={author.name} kind="agent" size="sm" />
        <UserAvatar
          id={forAccount.id}
          name={forAccount.name}
          src={forAccount.avatarUrl}
          size="xs"
          className="absolute -right-1.5 -bottom-1.5 ring-2 ring-card"
        />
      </span>
    );
  return (
    <UserAvatar
      id={author.account?.id ?? author.id}
      name={author.name}
      kind={author.kind}
      size="sm"
      src={author.account?.avatarUrl}
      signedIn={!!author.account}
    />
  );
}

export function CommentByline({ comment }: { comment: Comment }) {
  const now = useNow();
  const forAccount = actingFor(comment.author);
  return (
    <div className={cn("flex min-w-0 flex-1 items-baseline gap-x-1.5", forAccount && "flex-wrap")}>
      <span
        className={cn("text-sm font-medium", forAccount ? "min-w-0 break-words" : "truncate")}
        data-testid="comment-author"
      >
        {comment.author.name}
        {forAccount && <span className="font-normal text-muted-foreground"> · for {forAccount.name}</span>}
      </span>
      {comment.author.kind === "agent" && (
        <Badge
          variant="secondary"
          className="h-4 shrink-0 px-1.5 text-[10px] font-semibold tracking-wide uppercase"
        >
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
  );
}

function CommentMenu({
  comment,
  canModify,
  root,
  onEdit,
  onDelete,
  onRemovePicture,
}: {
  comment: Comment;
  canModify: boolean;
  root?: boolean;
  onEdit: () => void;
  onDelete: () => void;
  /** The thread has a stored picture (offered to those who may modify it). */
  onRemovePicture?: (() => void) | undefined;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="Comment actions"
          className="rounded-full text-muted-foreground opacity-0 group-focus-within/comment:opacity-100 group-hover/comment:opacity-100 aria-expanded:opacity-100 pointer-coarse:opacity-100"
        >
          <MoreHorizontalIcon />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-40">
        {hasBody(comment) && (
          <DropdownMenuItem onSelect={() => void navigator.clipboard?.writeText(comment.body)}>
            <CopyIcon />
            Copy text
          </DropdownMenuItem>
        )}
        {canModify && (
          <>
            <DropdownMenuItem onSelect={onEdit}>
              <PencilIcon />
              {hasBody(comment) ? "Edit" : "Add text"}
            </DropdownMenuItem>
            {onRemovePicture && (
              <DropdownMenuItem onSelect={onRemovePicture} data-testid="remove-picture">
                <ImageOffIcon />
                Remove picture
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onSelect={onDelete}>
              <Trash2Icon />
              {root ? "Delete thread" : "Delete"}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
