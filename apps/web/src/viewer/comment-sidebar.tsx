import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import type { Anchor, CommentThread, PageInfo } from "@sharedoc/shared";
import { MessageSquarePlusIcon, MessagesSquareIcon, TextSelectIcon, XIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Composer } from "./composer";
import { AnchorQuote, ThreadCard, type CommentActions, type ThreadPlacement } from "./thread-card";

export type ThreadFilter = "open" | "resolved" | "all";
export type AnchorResults = Map<string, { ok: boolean; top: number }>;

interface Group {
  key: ThreadPlacement;
  label: string | null;
  items: CommentThread[];
}

export function placementOf(t: CommentThread, currentPage: string, results: AnchorResults | null): ThreadPlacement {
  if (!t.anchor) return "general";
  if (t.anchorStatus === "outdated") return "outdated";
  if (t.anchor.page !== currentPage) return "other-page";
  const r = results?.get(t.id);
  if (r && !r.ok) return "outdated";
  return "page";
}

function groupThreads(threads: CommentThread[], currentPage: string, results: AnchorResults | null): Group[] {
  const page: CommentThread[] = [];
  const general: CommentThread[] = [];
  const other: CommentThread[] = [];
  const outdated: CommentThread[] = [];
  for (const t of threads) {
    const p = placementOf(t, currentPage, results);
    if (p === "page") page.push(t);
    else if (p === "general") general.push(t);
    else if (p === "other-page") other.push(t);
    else outdated.push(t);
  }
  const top = (t: CommentThread) => results?.get(t.id)?.top ?? Number.POSITIVE_INFINITY;
  page.sort((a, b) => top(a) - top(b) || a.createdAt.localeCompare(b.createdAt));
  general.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  other.sort((a, b) => (a.anchor?.page ?? "").localeCompare(b.anchor?.page ?? "") || a.createdAt.localeCompare(b.createdAt));
  outdated.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return [
    { key: "page" as const, label: null, items: page },
    { key: "general" as const, label: "General", items: general },
    { key: "other-page" as const, label: "Other pages", items: other },
    { key: "outdated" as const, label: "Outdated", items: outdated },
  ].filter((g) => g.items.length > 0);
}

export function CommentSidebar({
  threads,
  currentPage,
  pages,
  anchorResults,
  filter,
  onFilterChange,
  composerAnchor,
  onCancelComposer,
  readOnly,
  selfId,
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
  onCancelComposer: () => void;
  readOnly: boolean;
  selfId: string;
  isOwner: boolean;
  activeId: string | null;
  hoverId: string | null;
  actions: CommentActions;
  onActivate: (thread: CommentThread, placement: ThreadPlacement) => void;
  onHover: (id: string | null) => void;
  onOpenPage: (page: string, threadId: string) => void;
  onClose?: () => void;
}) {
  const [generalOpen, setGeneralOpen] = useState(false);
  const all = threads ?? [];
  const openCount = all.filter((t) => !t.resolved).length;
  const resolvedCount = all.length - openCount;
  const visible = all.filter((t) => (filter === "all" ? true : filter === "open" ? !t.resolved : t.resolved));
  const groups = groupThreads(visible, currentPage, anchorResults);
  const pageTitle = (path: string) => pages.find((p) => p.path === path)?.title || path;

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="comment-sidebar">
      <div className="flex items-center gap-2 px-4 pt-3 pb-2">
        <h2 className="text-sm font-semibold">Comments</h2>
        {threads && (
          <span className="rounded-full bg-muted px-1.5 py-px text-xs font-medium text-muted-foreground tabular-nums">{openCount}</span>
        )}
        <div className="ml-auto flex items-center gap-1">
          {!readOnly && !generalOpen && (
            <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={() => setGeneralOpen(true)} data-testid="general-comment">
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

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain border-t bg-surface/60 px-3 py-3" data-testid="thread-list">
        <div className="grid gap-2.5">
          {composerAnchor && !readOnly && (
            <div className="animate-pop rounded-xl border border-primary/40 bg-card p-3 shadow-md ring-2 ring-primary/10" data-testid="new-thread-composer">
              <div className="mb-2.5">
                <AnchorQuote anchor={composerAnchor} />
              </div>
              <Composer
                key={JSON.stringify(composerAnchor)}
                placeholder="Add a comment…"
                autoFocus
                onCancel={onCancelComposer}
                onSubmit={async (body) => {
                  const ok = await actions.createThread(body, composerAnchor);
                  if (ok) onCancelComposer();
                  return ok;
                }}
              />
            </div>
          )}
          {generalOpen && !readOnly && (
            <div className="animate-pop rounded-xl border bg-card p-3 shadow-sm" data-testid="general-composer">
              <p className="mb-2 text-xs font-medium text-muted-foreground">General comment on the document</p>
              <Composer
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
            !composerAnchor && !generalOpen && <EmptyState filter={filter} total={all.length} readOnly={readOnly} />
          ) : (
            groups.map((g) => (
              <section key={g.key} className="grid gap-2.5" data-group={g.key}>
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
                    placement={g.key}
                    pageTitle={t.anchor ? pageTitle(t.anchor.page) : undefined}
                    selfId={selfId}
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

function Count({ n }: { n: number }) {
  return <span className="ml-1 text-muted-foreground tabular-nums group-data-[state=active]/tabs-trigger:text-foreground/70">{n}</span>;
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
          Select text in the document to comment on it, or hold <Kbd>Alt</Kbd> and click an element.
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
