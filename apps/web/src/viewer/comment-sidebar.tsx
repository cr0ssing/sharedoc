import { ComposerPicture } from "./composer-picture";
import type { ComposerPictureState } from "./use-composer-picture";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { UserAvatar } from "@/components/user-avatar";
import { altKeyName } from "@/lib/platform";
import { useMe } from "@/lib/session";
import { cn } from "@/lib/utils";
import type { Anchor, CommentThread, PageInfo } from "@sharedoc/shared";
import {
  BadgeCheckIcon,
  MessageSquarePlusIcon,
  MessagesSquareIcon,
  TextSelectIcon,
  XIcon,
} from "lucide-react";
import { use, useState, type ReactNode } from "react";
import { Composer } from "./composer";
import { DraftsContext, hasDraft } from "./composer-state";
import { toast } from "sonner";
import { AnchorQuote, ThreadCard, type CommentActions } from "./thread-card";
import {
  groupThreads,
  matchesFilter,
  type AnchorResults,
  type ThreadFilter,
  type ThreadPlacement,
} from "./thread-groups";

export function CommentSidebar({
  threads,
  currentPage,
  pages,
  anchorResults,
  filter,
  onFilterChange,
  composerAnchor,
  composerPicture,
  composerSketch,
  isLive,
  composerKey,
  onCancelComposer,
  onComposerSent,
  readOnly,
  selfId,
  meId,
  isOwner,
  activeId,
  hoverId,
  actions,
  onActivate,
  onHover,
  onOpenPage,
  onClose,
}: {
  threads: CommentThread[] | null;
  currentPage: string;
  pages: PageInfo[];
  anchorResults: AnchorResults | null;
  filter: ThreadFilter;
  onFilterChange: (f: ThreadFilter) => void;
  composerAnchor: Anchor | null;
  /** The picture that goes with a new region or drawing comment. */
  composerPicture: ComposerPictureState;
  /**
   * The composer sits on the unsent sketch: `empty` when it has no ink right now (the composer stays
   * open with its text but cannot send), `busy` while the sketch is posted or restored.
   */
  composerSketch: { empty: boolean; busy: boolean } | null;
  /** Whether a thread's anchor may be shown as a live page miniature (see `anchorLive`). */
  isLive: (thread: CommentThread) => boolean;
  /**
   * Identity of the new-thread composer: it remounts (refocus, new header) only when this changes —
   * not with every stroke while it sits on the live sketch.
   */
  composerKey: string;
  onCancelComposer: () => void;
  /** The new thread was created (the composer closes; a sketch is cleared). */
  /** The thread was created by the composer with key `key` (it closes if it is still that one). */
  onComposerSent: (key: string) => void;
  readOnly: boolean;
  selfId: string;
  /** The logged-in account: "own" comments with an account are matched by it. */
  meId: string | null;
  isOwner: boolean;
  activeId: string | null;
  hoverId: string | null;
  actions: CommentActions;
  onActivate: (thread: CommentThread, placement: ThreadPlacement) => void;
  onHover: (id: string | null) => void;
  onOpenPage: (page: string, threadId: string) => void;
  onClose?: () => void;
}) {
  const drafts = use(DraftsContext);
  // reopen a general comment whose draft survived the panel closing
  const [generalOpen, setGeneralOpen] = useState(() => hasDraft(drafts, "general"));
  const all = threads ?? [];
  const openCount = all.filter((t) => !t.resolved).length;
  const resolvedCount = all.length - openCount;
  const visible = all.filter((t) => matchesFilter(t, filter));
  // read-only = an old version: the anchors describe the latest version, only found ones count
  const groups = groupThreads(visible, currentPage, anchorResults, readOnly);
  const pageTitle = (path: string) => pages.find((p) => p.path === path)?.title || path;

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="comment-sidebar">
      <div className="flex items-center gap-2 px-4 pt-3 pb-2">
        <h2 className="text-sm font-semibold">Comments</h2>
        {threads && (
          <span className="rounded-full bg-muted px-1.5 py-px text-xs font-medium text-muted-foreground tabular-nums">
            {openCount}
          </span>
        )}
        <div className="ml-auto flex items-center gap-1">
          {!readOnly && !generalOpen && (
            <Button
              variant="ghost"
              size="sm"
              className="text-muted-foreground"
              onClick={() => setGeneralOpen(true)}
              data-testid="general-comment"
            >
              <MessageSquarePlusIcon />
              General
            </Button>
          )}
          {onClose && (
            <Button variant="ghost" size="icon-sm" aria-label="Close comments" onClick={onClose}>
              <XIcon />
            </Button>
          )}
        </div>
      </div>
      <div className="px-4 pb-3">
        <Tabs value={filter} onValueChange={(v) => onFilterChange(v as ThreadFilter)}>
          <TabsList className="w-full">
            <TabsTrigger value="open" className="flex-1 text-xs">
              Open <Count n={openCount} />
            </TabsTrigger>
            <TabsTrigger value="resolved" className="flex-1 text-xs">
              Resolved <Count n={resolvedCount} />
            </TabsTrigger>
            <TabsTrigger value="all" className="flex-1 text-xs">
              All <Count n={all.length} />
            </TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      <div
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain border-t bg-surface/60 px-3 py-3"
        data-testid="thread-list"
      >
        {/* grid-cols-1 = minmax(0, 1fr): an implicit `auto` column would grow to the cards' min-content
            width (a long quote or URL) and push them past the sidebar's edge */}
        <div className="grid grid-cols-1 gap-2.5">
          {(composerAnchor || composerSketch) && !readOnly && (
            <div
              className="animate-pop rounded-xl border border-primary/40 bg-card p-3 shadow-md ring-2 ring-primary/10"
              data-testid="new-thread-composer"
            >
              <div className="mb-2.5">
                {composerAnchor ? (
                  <>
                    {(composerAnchor.type === "drawing" || composerAnchor.type === "region") && (
                      <ComposerPicture anchor={composerAnchor} state={composerPicture} />
                    )}
                    <AnchorQuote anchor={composerAnchor} />
                  </>
                ) : (
                  <p
                    className="rounded-md border border-dashed px-3 py-4 text-center text-xs text-muted-foreground"
                    data-testid="sketch-empty"
                  >
                    Your sketch is empty. Draw on the page to comment on it.
                  </p>
                )}
              </div>
              <CommentingAs />
              <Composer
                key={composerKey}
                draftKey="new"
                placeholder={composerSketch ? "Add a comment (optional)…" : "Add a comment…"}
                allowEmpty={!!composerSketch}
                disabled={!composerAnchor || !!composerSketch?.busy}
                onPasteImage={
                  composerAnchor?.type === "drawing" || composerAnchor?.type === "region"
                    ? (file) =>
                        void composerPicture.attach(file).then((ok) => {
                          if (!ok) toast.error("This image cannot be used", { id: "picture-attach" });
                        })
                    : undefined
                }
                autoFocus
                onCancel={onCancelComposer}
                onSubmit={async (body) => {
                  if (!composerAnchor) return false;
                  const key = composerKey;
                  const ok = await actions.createThread(body, composerAnchor);
                  if (ok) onComposerSent(key);
                  return ok;
                }}
              />
            </div>
          )}
          {generalOpen && !readOnly && (
            <div
              className="animate-pop rounded-xl border bg-card p-3 shadow-sm"
              data-testid="general-composer"
            >
              <p className="mb-2 text-xs font-medium text-muted-foreground">
                General comment on the document
              </p>
              <CommentingAs />
              <Composer
                draftKey="general"
                placeholder="Share feedback on the whole document…"
                autoFocus
                onCancel={() => setGeneralOpen(false)}
                onSubmit={async (body) => {
                  const ok = await actions.createThread(body, null);
                  if (ok) setGeneralOpen(false);
                  return ok;
                }}
              />
            </div>
          )}

          {threads === null ? (
            <>
              <Skeleton className="h-28 w-full rounded-xl" />
              <Skeleton className="h-20 w-full rounded-xl" />
            </>
          ) : groups.length === 0 ? (
            !composerAnchor &&
            !generalOpen && <EmptyState filter={filter} total={all.length} readOnly={readOnly} />
          ) : (
            groups.map((g) => (
              <section key={g.key} className="grid grid-cols-1 gap-2.5" data-group={g.key}>
                {g.label && (
                  <h3 className="mt-2 flex items-center gap-2 px-1 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                    {g.label}
                    <span className="h-px flex-1 bg-border" />
                  </h3>
                )}
                {g.items.map((t) => (
                  <ThreadCard
                    key={t.id}
                    thread={t}
                    tileLive={isLive(t)}
                    placement={g.key}
                    pageTitle={t.anchor ? pageTitle(t.anchor.page) : undefined}
                    selfId={selfId}
                    meId={meId}
                    isOwner={isOwner}
                    readOnly={readOnly}
                    active={activeId === t.id}
                    hovered={hoverId === t.id}
                    actions={actions}
                    onActivate={() => onActivate(t, g.key)}
                    onHover={(h) => onHover(h ? t.id : null)}
                    onOpenPage={() => t.anchor && onOpenPage(t.anchor.page, t.id)}
                  />
                ))}
              </section>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

/** Logged in: whose name and picture the new comment will carry. */
function CommentingAs() {
  const me = useMe();
  if (!me) return null;
  return (
    <p
      className="mb-2 flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
      data-testid="commenting-as"
    >
      <UserAvatar id={me.id} name={me.name} src={me.avatarUrl} size="sm" className="data-[size=sm]:size-5" />
      <span className="truncate">
        Commenting as <span className="font-medium text-foreground">{me.name}</span>
      </span>
      <BadgeCheckIcon className="size-3.5 shrink-0 text-sky-600 dark:text-sky-400" aria-label="Signed in" />
    </p>
  );
}

function Count({ n }: { n: number }) {
  return (
    <span className="ml-1 text-muted-foreground tabular-nums group-data-[state=active]/tabs-trigger:text-foreground/70">
      {n}
    </span>
  );
}

function EmptyState({ filter, total, readOnly }: { filter: ThreadFilter; total: number; readOnly: boolean }) {
  let body: ReactNode;
  if (total > 0 && filter === "open") body = <p>All threads are resolved. Nice work.</p>;
  else if (total > 0 && filter === "resolved") body = <p>No resolved threads yet.</p>;
  else if (readOnly) body = <p>No comments on this version.</p>;
  else
    body = (
      <>
        <p className="font-medium text-foreground">No comments yet</p>
        <p className="mt-1.5">
          <TextSelectIcon className="mr-1 inline size-3.5 align-[-2px]" />
          Select text in the document to comment on it, or hold <Kbd>{altKeyName}</Kbd> and click an element.
          The tools at the bottom mark a region or draw on the page.
        </p>
      </>
    );
  return (
    <div className={cn("flex flex-col items-center px-6 py-12 text-center text-sm text-muted-foreground")}>
      <div className="mb-3 flex size-10 items-center justify-center rounded-full bg-muted">
        <MessagesSquareIcon className="size-4.5" />
      </div>
      {body}
    </div>
  );
}
