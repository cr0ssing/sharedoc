import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { useMediaQuery } from "@/hooks/use-media-query";
import { api, ApiRequestError, errorMessage, getAccessToken } from "@/lib/api";
import { authorOf, displayName, ensureName, identityStore, requestRename, useIdentity } from "@/lib/identity";
import { docHref, navigate } from "@/lib/router";
import { useStore } from "@/lib/store";
import { useTheme } from "@/lib/theme";
import { cn, settle, storageGet, storageSet } from "@/lib/utils";
import type { BridgeAnchor, BridgeMessage, BridgePeer } from "@/bridge/protocol";
import { WS_CLOSE, type Anchor, type Comment, type CommentThread, type PageContent, type TextAnchor } from "@sharedoc/shared";
import { EyeIcon, HistoryIcon, MessageSquarePlusIcon, XIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { toast } from "sonner";
import { CommentSidebar, type AnchorResults, type ThreadFilter } from "./comment-sidebar";
import { dirtyComposers } from "./composer-state";
import { DocFrame, type DocFrameHandle } from "./doc-frame";
import type { UnlockedMeta } from "./doc-viewer";
import { OwnerDialogs, type OwnerDialog } from "./owner-dialogs";
import { RealtimeClient, type RealtimeEvent } from "./realtime";
import { DocSkeleton } from "./status-screens";
import type { CommentActions, ThreadPlacement } from "./thread-card";
import { findPage, resolveDocLink, safeExternalUrl } from "./links";
import { removeComment, toggleReactionLocally, upsertComment } from "./threads";
import { TopBar } from "./top-bar";

interface PageState {
  key: string;
  content: PageContent | null;
  error: string | null;
  seq: number;
}

interface SelectionInfo {
  anchor: TextAnchor;
  /** Floating button position in iframe viewport coordinates. */
  x: number;
  y: number;
}

const SIDEBAR_KEY = "sharedoc:sidebar";

export function DocWorkspace({
  meta,
  routePage,
  routeVersion,
  onMetaChange,
  onReloadMeta,
  onGone,
}: {
  meta: UnlockedMeta;
  routePage: string | null;
  routeVersion: number | null;
  onMetaChange: (meta: UnlockedMeta) => void;
  onReloadMeta: () => void;
  onGone: (why: "locked" | "not-found" | "deleted") => void;
}) {
  const identity = useIdentity();
  const theme = useTheme();
  const isDesktop = useMediaQuery("(min-width: 1024px)");
  const isPhone = useMediaQuery("(max-width: 639px)");
  const docId = meta.id;
  const currentPage = routePage && meta.pages.some((p) => p.path === routePage) ? routePage : meta.entry;
  const viewVersion = routeVersion && meta.versions.some((v) => v.version === routeVersion) ? routeVersion : meta.version;
  const readOnly = viewVersion !== meta.version;
  const pageTitle = (path: string) => meta.pages.find((p) => p.path === path)?.title || path;

  // ── page content ────────────────────────────────────────────────────────────
  const pageKey = `${viewVersion}:${currentPage}`;
  const [page, setPage] = useState<PageState>({ key: "", content: null, error: null, seq: 0 });
  const [pageReload, setPageReload] = useState(0);
  useEffect(() => {
    let cancelled = false;
    api.getPage(docId, currentPage, viewVersion).then(
      (content) => {
        if (!cancelled) setPage((p) => ({ key: pageKey, content, error: null, seq: p.seq + 1 }));
      },
      (err) => {
        if (cancelled) return;
        if (err instanceof ApiRequestError && err.code === "locked") onGone("locked");
        else if (err instanceof ApiRequestError && err.status === 404 && err.code !== "page-not-found") onGone("not-found");
        else setPage((p) => ({ key: pageKey, content: null, error: errorMessage(err), seq: p.seq }));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [docId, currentPage, viewVersion, meta.version, pageKey, pageReload]);
  const content = page.key === pageKey ? page.content : null;
  const frameKey = `${pageKey}:${page.seq}`;

  // ── comments ────────────────────────────────────────────────────────────────
  const [threads, setThreads] = useState<CommentThread[] | null>(null);
  const loadComments = async () => {
    const res = await settle(api.listComments(docId));
    if (res.ok) setThreads(res.value.threads);
    else if (res.error instanceof ApiRequestError && res.error.code === "locked") onGone("locked");
    else toast.error(`Could not load comments: ${errorMessage(res.error)}`);
  };
  const loadCommentsEvent = useEffectEvent(loadComments);
  useEffect(() => {
    void loadCommentsEvent();
  }, [docId, meta.version]);

  // ── realtime ────────────────────────────────────────────────────────────────
  const [client] = useState(() => new RealtimeClient(docId, { clientId: identity.id, name: displayName(identity) }));
  useEffect(() => {
    client.start();
    return () => client.stop();
  }, [client]);
  const rt = useStore(client.store);
  const myName = displayName(identity);
  useEffect(() => {
    client.rename(myName);
  }, [client, myName]);

  // ── UI state ────────────────────────────────────────────────────────────────
  const frame = useRef<DocFrameHandle>(null);
  const [filter, setFilter] = useState<ThreadFilter>("open");
  const [sidebarOpen, setSidebarOpen] = useState(() => storageGet(SIDEBAR_KEY) !== "closed");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [docHoverId, setDocHoverId] = useState<string | null>(null);
  const [selection, setSelection] = useState<SelectionInfo | null>(null);
  const [pickHover, setPickHover] = useState<Anchor | null>(null);
  const [composerAnchor, setComposerAnchor] = useState<Anchor | null>(null);
  const [pickMode, setPickMode] = useState(false);
  const [bridgeAlt, setBridgeAlt] = useState(false);
  const [parentAlt, setParentAlt] = useState(false);
  const [anchorState, setAnchorState] = useState<{ key: string; results: AnchorResults } | null>(null);
  const [following, setFollowing] = useState<string | null>(null);
  const [ownerDialog, setOwnerDialog] = useState<OwnerDialog>(null);
  const pendingScrollThread = useRef<string | null>(null);
  const pendingHash = useRef<string | null>(null);
  const followedName = useRef<string>("");

  const anchorResults = anchorState?.key === frameKey ? anchorState.results : null;
  const panelOpen = isDesktop ? sidebarOpen : drawerOpen;
  const effectivePick = !readOnly && (pickMode || parentAlt);
  const followedPeer = following ? (rt.peers.find((p) => p.connId === following) ?? null) : null;

  const openSidebar = () => {
    if (isDesktop) {
      setSidebarOpen(true);
      storageSet(SIDEBAR_KEY, "open");
    } else setDrawerOpen(true);
  };
  const toggleSidebar = () => {
    if (isDesktop) {
      const next = !sidebarOpen;
      setSidebarOpen(next);
      storageSet(SIDEBAR_KEY, next ? "open" : "closed");
    } else setDrawerOpen((o) => !o);
  };

  // ── follow ─────────────────────────────────────────────────────────────────
  const stopFollowing = (quiet?: boolean) => {
    if (!following) return;
    setFollowing(null);
    if (!quiet) toast(`Stopped following ${followedName.current}`, { duration: 2000 });
  };
  const startFollowing = (connId: string) => {
    const peer = rt.peers.find((p) => p.connId === connId);
    followedName.current = peer?.name ?? "them";
    setFollowing(connId);
  };

  const goToPage = (path: string, opts: { replace?: boolean } = {}) => {
    navigate(docHref(docId, { page: path === meta.entry ? null : path, version: readOnly ? viewVersion : null }), opts);
  };

  // mirror the followed peer's page + viewport
  const followState = followedPeer?.state ?? null;
  useEffect(() => {
    if (!following) return;
    if (!followedPeer) {
      if (rt.status === "open") {
        setFollowing(null);
        toast(`${followedName.current} left — stopped following`);
      }
      return;
    }
    followedName.current = followedPeer.name;
    const st = followState;
    if (!st) return;
    if (st.page && st.page !== currentPage && meta.pages.some((p) => p.path === st.page)) {
      navigate(docHref(docId, { page: st.page === meta.entry ? null : st.page, version: readOnly ? viewVersion : null }), { replace: true });
      return;
    }
    if (st.viewport) frame.current?.applyViewport(st.viewport);
  }, [following, followedPeer, followState, rt.status, currentPage, docId, meta.pages, meta.entry, readOnly, viewVersion]);

  // ── presence ───────────────────────────────────────────────────────────────
  useEffect(() => {
    client.updatePresence({ page: currentPage, cursor: null, viewport: null });
  }, [client, currentPage]);
  const presenceSelection = composerAnchor ?? selection?.anchor ?? pickHover ?? null;
  useEffect(() => {
    client.updatePresence({ selection: presenceSelection });
  }, [client, presenceSelection]);
  useEffect(() => {
    client.updatePresence({ following });
  }, [client, following]);

  // Hold Alt while the app (not the iframe) has focus → temporary element picking
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) setPickMode(false);
      if (e.key !== "Alt" || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.closest("input,textarea,[contenteditable=true]") || t.isContentEditable)) return;
      setParentAlt(true);
    };
    const up = (e: KeyboardEvent) => {
      if (e.key === "Alt") setParentAlt(false);
    };
    const blur = () => setParentAlt(false);
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", blur);
    };
  }, []);

  // 4401: the password was set/changed (or our access expired). Re-check access before giving up.
  const lockedRetries = useRef<number[]>([]);
  const handleLockedSocket = async () => {
    await new Promise((r) => setTimeout(r, 400));
    const res = await settle(api.getMeta(docId));
    if (!res.ok || res.value.locked) {
      onGone("locked");
      return;
    }
    const now = Date.now();
    lockedRetries.current = [...lockedRetries.current.filter((t) => now - t < 60_000), now];
    if (getAccessToken(docId) && lockedRetries.current.length <= 3) client.start();
    else toast.warning("Live updates need the password", { description: "Reload and unlock the document with its password to see others live." });
  };

  // ── realtime events ────────────────────────────────────────────────────────
  const onRealtimeEvent = useEffectEvent((e: RealtimeEvent) => {
    switch (e.type) {
      case "comment.created":
      case "comment.updated":
        setThreads((t) => (t ? upsertComment(t, e.comment) : t));
        break;
      case "comment.deleted":
        setThreads((t) => (t ? removeComment(t, e.commentId, e.parentId) : t));
        break;
      case "summon": {
        if (rt.self && e.by === rt.self.connId) break;
        followedName.current = e.name;
        setFollowing(e.by);
        toast(`${e.name} brought you to their view`, {
          id: "summon",
          description: "You are following them until you scroll or navigate.",
          action: { label: "Stop following", onClick: () => setFollowing(null) },
        });
        break;
      }
      case "doc.updated": {
        if (readOnly) {
          toast.info(`Version ${e.version} was published`, {
            action: { label: "View latest", onClick: () => navigate(docHref(docId)) },
          });
          break;
        }
        const busy = dirtyComposers.get().size > 0 || composerAnchor !== null;
        if (busy) {
          toast(`New version v${e.version}`, {
            id: "doc-updated",
            description: "The document was updated. Reload when you're done typing.",
            duration: Number.POSITIVE_INFINITY,
            action: { label: "Reload", onClick: () => onReloadMeta() },
          });
        } else {
          onReloadMeta();
          toast.success(`Updated to version ${e.version}`, { id: "doc-updated" });
        }
        break;
      }
      case "doc.deleted":
        onGone("deleted");
        break;
      case "closed":
        if (e.code === WS_CLOSE.deleted) onGone("deleted");
        else if (e.code === WS_CLOSE.notFound) onGone("not-found");
        else if (e.code === WS_CLOSE.locked) void handleLockedSocket();
        break;
      case "reconnected":
        void loadComments();
        break;
    }
  });
  useEffect(() => {
    const off = client.on((e) => onRealtimeEvent(e));
    return () => {
      off();
    };
  }, [client]);

  // ── comment actions ────────────────────────────────────────────────────────
  const author = () => authorOf(identityStore.get());
  const applyComment = (c: Comment) => setThreads((t) => (t ? upsertComment(t, c) : t));
  const fail = (err: unknown): false => {
    toast.error(errorMessage(err));
    return false;
  };
  const actions: CommentActions = {
    async createThread(body, anchor) {
      if (!(await ensureName())) return false;
      const request = anchor ? { body, author: author(), anchor } : { body, author: author() };
      const res = await settle(api.createComment(docId, request));
      if (!res.ok) {
        const err = res.error;
        if (err instanceof ApiRequestError && err.code.startsWith("anchor-")) toast.error("Could not anchor the comment", { description: err.message });
        else toast.error(errorMessage(err));
        return false;
      }
      applyComment(res.value);
      setActiveId(res.value.id);
      setFilter((f) => (f === "resolved" ? "open" : f));
      return true;
    },
    async reply(threadId, body) {
      if (!(await ensureName())) return false;
      const res = await settle(api.createComment(docId, { body, author: author(), parentId: threadId }));
      if (!res.ok) return fail(res.error);
      applyComment(res.value);
      return true;
    },
    async edit(commentId, body) {
      const res = await settle(api.updateComment(docId, commentId, { body, author: author() }));
      if (!res.ok) return fail(res.error);
      applyComment(res.value);
      return true;
    },
    async remove(comment) {
      const res = await settle(api.deleteComment(docId, comment.id, identityStore.get().id));
      if (!res.ok) {
        fail(res.error);
        return;
      }
      setThreads((t) => (t ? removeComment(t, comment.id, comment.parentId) : t));
      toast.success(comment.parentId ? "Reply deleted" : "Thread deleted");
    },
    async setResolved(threadId, resolved) {
      const res = await settle(api.updateComment(docId, threadId, { resolved, author: author() }));
      if (!res.ok) {
        fail(res.error);
        return;
      }
      applyComment(res.value);
      if (resolved && activeId === threadId) setActiveId(null);
    },
    async react(commentId, emoji) {
      if (!(await ensureName())) return;
      // optimistic toggle; the server response / WebSocket event is authoritative
      const me = identityStore.get();
      setThreads((t) => (t ? toggleReactionLocally(t, commentId, emoji, me.id, displayName(me)) : t));
      const res = await settle(api.react(docId, commentId, emoji, author()));
      if (res.ok) applyComment(res.value);
      else {
        fail(res.error);
        void loadComments();
      }
    },
  };

  // ── derived data for the bridge ────────────────────────────────────────────
  const bridgeAnchors: BridgeAnchor[] = (threads ?? [])
    .filter((t) => t.anchor && t.anchor.page === currentPage && t.anchorStatus !== "outdated")
    .map((t) => ({ id: t.id, anchor: t.anchor!, resolved: t.resolved }));
  const bridgePeers: BridgePeer[] = rt.peers
    .filter((p) => p.state && p.state.page === currentPage)
    .map((p) => ({
      connId: p.connId,
      name: p.name,
      color: p.color,
      cursor: p.state!.cursor,
      selection: p.state!.selection && p.state!.selection.page === currentPage ? p.state!.selection : null,
    }));
  const bridgeActive = hoverId ?? docHoverId ?? activeId;

  // ── interactions ───────────────────────────────────────────────────────────
  const focusThread = (id: string) => {
    const t = threads?.find((x) => x.id === id);
    if (!t) return;
    setActiveId(id);
    if (t.resolved && filter === "open") setFilter("all");
    openSidebar();
    requestAnimationFrame(() => {
      setTimeout(() => document.getElementById(`thread-${id}`)?.scrollIntoView({ block: "nearest", behavior: "smooth" }), 60);
    });
  };

  const activateThread = (t: CommentThread, placement: ThreadPlacement) => {
    setActiveId(t.id);
    if (placement === "page") {
      stopFollowing(true);
      if (!isDesktop) setDrawerOpen(false);
      frame.current?.scrollToThread(t.id);
    } else if (placement === "other-page" && t.anchor) {
      openPageForThread(t.anchor.page, t.id);
    }
  };

  const openPageForThread = (path: string, threadId: string) => {
    stopFollowing(true);
    setActiveId(threadId);
    pendingScrollThread.current = threadId;
    if (!isDesktop) setDrawerOpen(false);
    goToPage(path);
  };

  const startComment = (anchor: Anchor) => {
    if (readOnly) return;
    setComposerAnchor(anchor);
    setSelection(null);
    frame.current?.clearSelection();
    openSidebar();
  };

  const handleNavigate = (href: string) => {
    const link = resolveDocLink(href, currentPage);
    if (!link) return;
    if (!link.path || link.path === currentPage) {
      if (link.hash) frame.current?.scrollToHash(link.hash);
      return;
    }
    const target = findPage(meta.pages, link.path);
    if (!target) {
      toast.error("This link points to a file that is not part of the document", { description: link.path });
      return;
    }
    stopFollowing(true);
    pendingHash.current = link.hash || null;
    goToPage(target.path);
  };

  const onBridgeMessage = (msg: BridgeMessage) => {
    switch (msg.type) {
      case "ready":
        if (followState?.viewport && followState.page === currentPage) frame.current?.applyViewport(followState.viewport);
        if (pendingHash.current) {
          frame.current?.scrollToHash(pendingHash.current);
          pendingHash.current = null;
        }
        frame.current?.requestViewport();
        break;
      case "selection":
        if (msg.data && msg.data.anchor.type === "text") {
          const { rect, end } = msg.data;
          // above the selection (like a toolbar); below its end when there is no room on top
          const top = rect ? rect.y - 42 : -1;
          setSelection({ anchor: msg.data.anchor, x: end.x - 48, y: top >= 6 ? top : end.y + 10 });
        } else setSelection(null);
        break;
      case "pick":
        if (readOnly) return;
        setPickMode(false);
        setParentAlt(false);
        setPickHover(null);
        startComment(msg.data.anchor);
        break;
      case "pickHover":
        setPickHover(msg.data?.anchor ?? null);
        break;
      case "altPick":
        setBridgeAlt(msg.data.on);
        if (!msg.data.on) setPickHover(null);
        break;
      case "anchors": {
        const results: AnchorResults = new Map();
        for (const r of msg.data.results) results.set(r.id, { ok: r.ok, top: r.top });
        setAnchorState({ key: frameKey, results });
        const pending = pendingScrollThread.current;
        if (pending && results.get(pending)?.ok) {
          pendingScrollThread.current = null;
          frame.current?.scrollToThread(pending);
        }
        break;
      }
      case "focusThread":
        focusThread(msg.data.id);
        break;
      case "hoverThread":
        setDocHoverId(msg.data.id);
        break;
      case "cursor":
        client.updatePresence({ cursor: msg.data });
        break;
      case "viewport":
        client.updatePresence({ viewport: msg.data });
        break;
      case "userScroll":
        stopFollowing();
        break;
      case "escape":
        setPickMode(false);
        if (composerAnchor && dirtyComposers.get().size === 0) setComposerAnchor(null);
        break;
      case "navigate":
        handleNavigate(msg.data.href);
        break;
      case "openExternal": {
        const href = safeExternalUrl(msg.data.url);
        if (href) window.open(href, "_blank", "noopener,noreferrer");
        break;
      }
      case "height":
        break;
    }
  };

  const summon = () => {
    client.summon();
    stopFollowing(true);
    const n = rt.peers.length;
    toast.success(n === 1 ? `${rt.peers[0]!.name} is now following you` : `${n} people are now following you`, {
      description: "They see your page and scroll position until they move on their own.",
    });
  };

  const openCount = (threads ?? []).filter((t) => !t.resolved).length;
  const sidebar = (
    <CommentSidebar
      threads={threads}
      currentPage={currentPage}
      pages={meta.pages}
      anchorResults={anchorResults}
      filter={filter}
      onFilterChange={setFilter}
      composerAnchor={composerAnchor}
      onCancelComposer={() => setComposerAnchor(null)}
      readOnly={readOnly}
      selfId={identity.id}
      isOwner={meta.owner}
      activeId={activeId}
      hoverId={hoverId ?? docHoverId}
      actions={actions}
      onActivate={activateThread}
      onHover={setHoverId}
      onOpenPage={openPageForThread}
      onClose={isDesktop ? undefined : () => setDrawerOpen(false)}
    />
  );

  return (
    <div className="flex h-svh flex-col bg-background">
      <TopBar
        meta={meta}
        currentPage={currentPage}
        viewVersion={viewVersion}
        status={rt.status}
        peers={rt.peers}
        self={rt.self}
        selfName={myName}
        following={following}
        pickActive={effectivePick || (bridgeAlt && !readOnly)}
        readOnly={readOnly}
        openCount={openCount}
        sidebarOpen={panelOpen}
        compact={isPhone}
        onPickToggle={(on) => {
          setPickMode(on);
          if (on) setSelection(null);
        }}
        onSummon={summon}
        onFollow={(id) => (id ? startFollowing(id) : stopFollowing(true))}
        onRename={requestRename}
        onSelectPage={(p) => {
          stopFollowing(true);
          goToPage(p);
        }}
        onSelectVersion={(v) => {
          stopFollowing(true);
          navigate(docHref(docId, { page: currentPage === meta.entry ? null : currentPage, version: v === meta.version ? null : v }));
        }}
        onToggleSidebar={toggleSidebar}
        onOwnerDialog={setOwnerDialog}
      />
      {readOnly && (
        <div className="flex items-center gap-2 border-b bg-amber-500/10 px-3 py-1.5 text-xs text-amber-900 sm:text-sm dark:text-amber-200" data-testid="old-version-banner">
          <HistoryIcon className="size-4 shrink-0" />
          <span className="min-w-0 flex-1">
            You are viewing <strong>version {viewVersion}</strong> of {meta.version}. Older versions are read-only — comments can only be added
            to the latest version.
          </span>
          <Button size="xs" variant="outline" className="shrink-0 bg-background" onClick={() => navigate(docHref(docId, { page: currentPage === meta.entry ? null : currentPage }))}>
            View latest
          </Button>
        </div>
      )}
      <div className="flex min-h-0 flex-1">
        <main className="relative min-w-0 flex-1 bg-surface" data-testid="doc-area">
          {content ? (
            <DocFrame
              key={frameKey}
              ref={frame}
              html={content.html}
              page={currentPage}
              title={content.title}
              canPick={!readOnly}
              anchors={bridgeAnchors}
              showResolved={filter !== "open"}
              activeId={bridgeActive}
              pendingAnchor={composerAnchor}
              pickMode={effectivePick}
              peers={bridgePeers}
              colorScheme={theme.resolved}
              onMessage={onBridgeMessage}
            />
          ) : page.key === pageKey && page.error ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-sm text-muted-foreground">
              <p>Could not load this page: {page.error}</p>
              <Button variant="outline" size="sm" onClick={() => setPageReload((n) => n + 1)}>
                Try again
              </Button>
            </div>
          ) : (
            <div className="h-full overflow-hidden p-6 sm:p-10">
              <DocSkeleton />
            </div>
          )}

          {followedPeer && (
            <>
              <div
                className="pointer-events-none absolute inset-0 z-10"
                style={{ boxShadow: `inset 0 0 0 3px ${followedPeer.color}` }}
                data-testid="follow-frame"
              />
              <div className="absolute top-2 left-1/2 z-20 -translate-x-1/2" data-testid="follow-banner">
                <div
                  className="animate-pop flex items-center gap-2 rounded-full py-1 pr-1 pl-3 text-xs font-medium text-white shadow-lg"
                  style={{ background: followedPeer.color }}
                >
                  <EyeIcon className="size-3.5" />
                  <span className="max-w-48 truncate">Following {followedPeer.name}</span>
                  <button
                    type="button"
                    onClick={() => stopFollowing(true)}
                    className="flex h-6 items-center gap-1 rounded-full bg-black/20 px-2 hover:bg-black/30"
                    data-testid="follow-stop"
                  >
                    <XIcon className="size-3" />
                    Stop
                  </button>
                </div>
              </div>
            </>
          )}

          {selection && !readOnly && !effectivePick && !followedPeer && (
            <div
              className="absolute z-20"
              style={{
                left: `clamp(8px, ${selection.x}px, calc(100% - 128px))`,
                top: `clamp(6px, ${selection.y}px, calc(100% - 44px))`,
              }}
            >
              <Button
                size="sm"
                className="animate-pop shadow-lg"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => startComment(selection.anchor)}
                data-testid="selection-comment"
              >
                <MessageSquarePlusIcon />
                Comment
              </Button>
            </div>
          )}

          {effectivePick && (
            <div className="pointer-events-none absolute bottom-4 left-1/2 z-20 -translate-x-1/2">
              <div className="animate-pop rounded-full bg-foreground px-3 py-1.5 text-xs font-medium text-background shadow-lg">
                Click an element to comment on it · Esc to cancel
              </div>
            </div>
          )}
        </main>

        {isDesktop && (
          <aside
            className={cn(
              "shrink-0 overflow-hidden border-l bg-background transition-[width] duration-200",
              sidebarOpen ? "w-[380px] xl:w-[400px]" : "w-0 border-l-0",
            )}
            aria-hidden={!sidebarOpen}
          >
            <div className="h-full w-[380px] xl:w-[400px]">{sidebar}</div>
          </aside>
        )}
      </div>

      {!isDesktop && (
        <Sheet open={drawerOpen} onOpenChange={setDrawerOpen}>
          <SheetContent
            side={isPhone ? "bottom" : "right"}
            showCloseButton={false}
            className={cn("gap-0 p-0", isPhone ? "h-[82svh] rounded-t-2xl" : "w-full sm:max-w-[420px]")}
          >
            <SheetTitle className="sr-only">Comments</SheetTitle>
            <SheetDescription className="sr-only">Comment threads for this document</SheetDescription>
            {isPhone && <div className="mx-auto mt-2 h-1 w-10 shrink-0 rounded-full bg-muted-foreground/30" />}
            {sidebar}
          </SheetContent>
        </Sheet>
      )}

      {meta.owner && (
        <OwnerDialogs
          dialog={ownerDialog}
          onClose={() => setOwnerDialog(null)}
          meta={meta}
          onMeta={onMetaChange}
          onDeleted={() => {
            toast.success("Document deleted");
            navigate("/");
          }}
        />
      )}
    </div>
  );
}
