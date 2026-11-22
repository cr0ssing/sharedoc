import { useMediaQuery } from "@/hooks/use-media-query";
import { requestRename } from "@/lib/identity";
import { capabilitiesOf, type DocCapabilities } from "@/lib/permissions";
import { useSession } from "@/lib/session";
import { docHref, navigate } from "@/lib/router";
import { useTheme } from "@/lib/theme";
import { dispatchByType } from "@/lib/utils";
import type { BridgeAnchor, BridgeMessage, BridgePeer, HighlightFilter } from "@/bridge/protocol";
import type { Anchor, CommentThread, Me, Peer, PresenceSelection, TextAnchor } from "@sharedoc/shared";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { CommentSidebar } from "./comment-sidebar";
import { createDrafts, dirtyComposers, DraftsContext, hasDraft, type Drafts } from "./composer-state";
import { DocFrame, type DocFrameHandle } from "./doc-frame";
import type { GoneReason, UnlockedMeta } from "./doc-viewer";
import { safeExternalUrl } from "./links";
import { OwnerDialogs, type OwnerDialog } from "./owner-dialogs";
import { ShareDialog } from "./share-dialog";
import { matchesFilter } from "./thread-groups";
import { TopBar } from "./top-bar";
import { useCommentActions, useComments } from "./use-comments";
import { useDocPage } from "./use-doc-page";
import { useFollow } from "./use-follow";
import { resolveVersion, useFrameNavigation } from "./use-frame-navigation";
import { useLiveRoom, usePresenceSync } from "./use-live-room";
import { useRoomSync } from "./use-room-sync";
import { useThreadFocus } from "./use-thread-focus";
import { useViewedPage } from "./use-version-pages";
import { useCommentsPanel, usePicking, useShowCursors } from "./use-workspace-ui";
import { CommentsPanel, DocArea, VersionNotices } from "./workspace-parts";

/** The bridge draws at most this many peers. */
const MAX_BRIDGE_PEERS = 32;

interface SelectionInfo {
  anchor: TextAnchor;
  /** Floating button position in iframe viewport coordinates. */
  x: number;
  y: number;
}

/**
 * Anchors of the threads on this page, as the bridge draws them. On an old version (`historical`)
 * outdated threads are offered too: their anchor may well exist in that version (the bridge only
 * highlights what it actually finds there).
 */
function bridgeAnchorsOf(threads: CommentThread[] | null, page: string, historical: boolean): BridgeAnchor[] {
  return (threads ?? []).flatMap((t) =>
    t.anchor && t.anchor.page === page && (historical || t.anchorStatus !== "outdated")
      ? [{ id: t.id, anchor: t.anchor, resolved: t.resolved }]
      : [],
  );
}

/**
 * Cursors / selections of the peers on this page — only what the bridge draws (the document's scripts
 * share the bridge's realm and can read it): at most MAX_BRIDGE_PEERS peers, name/colour/cursor/selection.
 * With `showCursors` off the selections stay, only the pointers go.
 */
function bridgePeersOf(peers: Peer[], page: string, showCursors: boolean): BridgePeer[] {
  return peers
    .flatMap((p) =>
      p.state && p.state.page === page
        ? [
            {
              connId: p.connId,
              name: p.name,
              color: p.color,
              cursor: showCursors ? p.state.cursor : null,
              selection: p.state.selection?.page === page ? p.state.selection : null,
            },
          ]
        : [],
    )
    .slice(0, MAX_BRIDGE_PEERS);
}

/** What presence relays of an anchor: everything but a drawing (see `presenceSelectionSchema`). */
function presenceSelectionOf(anchor: Anchor | null): PresenceSelection | null {
  return anchor && anchor.type !== "drawing" ? anchor : null;
}

/** Open a link from the document in a new tab — only right after a real click (else ask first). */
function openExternal(url: string) {
  const href = safeExternalUrl(url); // http(s), mailto, tel only
  if (!href) return;
  // A click inside the frame activates the parent too (user activation propagates to ancestors), so a
  // document script cannot open tabs on its own; without a fresh activation the user confirms.
  if (navigator.userActivation?.isActive) {
    window.open(href, "_blank", "noopener,noreferrer");
    return;
  }
  let host = href;
  try {
    host = new URL(href).host || href;
  } catch {
    /* keep href */
  }
  toast(`Open ${host}?`, {
    id: "open-external",
    description: "The document wants to open a link in a new tab.",
    duration: 15_000,
    action: { label: "Open", onClick: () => window.open(href, "_blank", "noopener,noreferrer") },
  });
}

/** Where the floating "Comment" button goes: above the selection, or below its end without room on top. */
function selectionButtonAt(
  data: Extract<BridgeMessage, { type: "selection" }>["data"],
): SelectionInfo | null {
  if (!data || data.anchor.type !== "text") return null;
  const top = data.rect ? data.rect.y - 42 : -1;
  return { anchor: data.anchor, x: data.end.x - 48, y: top >= 6 ? top : data.end.y + 10 };
}

/**
 * A request from the document (an element pick — the document's scripts can fake those) never takes
 * over a composer holding a draft.
 */
function composerBusy(from: "app" | "document", composerAnchor: Anchor | null, drafts: Drafts) {
  if (from !== "document" || !composerAnchor || !hasDraft(drafts, "new")) return false;
  toast("Finish or cancel your comment first", { id: "composer-busy" });
  return true;
}

function announceSummon(peers: Peer[]) {
  const n = peers.length;
  toast.success(n === 1 ? `${peers[0]!.name} is now following you` : `${n} people are now following you`, {
    description: "They see your page and scroll position until they move on their own.",
  });
}

/** Someone is writing a comment: don't swap the document under them. */
function isTyping(drafts: Drafts, composerAnchor: Anchor | null) {
  return dirtyComposers.get().size > 0 || drafts.get().size > 0 || composerAnchor !== null;
}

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
  onGone: (why: GoneReason) => void;
}) {
  const theme = useTheme();
  const isDesktop = useMediaQuery("(min-width: 1024px)");
  const isPhone = useMediaQuery("(max-width: 639px)");
  const docId = meta.id;
  const { viewVersion, readOnly } = resolveVersion(meta, routeVersion);
  // pages + entry of the version being viewed (an old version can have other pages)
  const viewed = useViewedPage(meta, routePage, viewVersion);
  const { currentPage, viewMeta, missing: missingPage } = viewed;

  const page = useDocPage(docId, viewed.pagePath, viewVersion, onGone);
  const { comments, threads, reload: reloadComments } = useComments(docId, meta.version, onGone);
  const { client, room, myName, selfId, me } = useLiveRoom(docId);
  const { loginOn, meId, caps } = useAccess(meta, me);
  const panel = useCommentsPanel(isDesktop);
  const picking = usePicking(readOnly);
  const [showCursors, setShowCursors] = useShowCursors();

  const frame = useRef<DocFrameHandle>(null);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [docHoverId, setDocHoverId] = useState<string | null>(null);
  const [selection, setSelection] = useState<SelectionInfo | null>(null);
  const [composerAnchor, setComposerAnchor] = useState<Anchor | null>(null);
  const [ownerDialog, setOwnerDialog] = useState<OwnerDialog>(null);
  const [shareOpen, setShareOpen] = useState(false);
  const [drafts] = useState(createDrafts);

  const nav = useFrameNavigation({
    docId,
    pages: viewMeta.pages,
    entry: viewMeta.entry,
    frame,
    currentPage,
    viewVersion,
    readOnly,
  });
  const follow = useFollow({ client, peers: room.peers, onMirror: nav.mirror });

  usePresenceSync(
    client,
    currentPage,
    presenceSelectionOf(composerAnchor) ?? selection?.anchor ?? picking.hover ?? null,
  );

  useRoomSync({
    docId,
    client,
    comments,
    follow,
    readOnly,
    displayedVersion: meta.version,
    isTyping: () => isTyping(drafts, composerAnchor),
    latestHref: docHref(docId),
    reloadComments,
    onReloadMeta,
    onMetaChange,
    onGone,
  });

  const threadFocus = useThreadFocus({
    threads,
    frame,
    frameKey: page.frameKey,
    showSidebar: panel.open,
    showDocument: () => {
      follow.stop(true);
      panel.revealDocument();
    },
    openPage: (path) => nav.goToPage(path),
  });

  const actions = useCommentActions({
    docId,
    comments,
    reload: reloadComments,
    version: meta.version,
    onCreated: threadFocus.created,
    onResolved: threadFocus.resolved,
    onStaleVersion: () => {
      // the draft stays in `drafts` and comes back when the user picks the new anchor
      setComposerAnchor(null);
      onReloadMeta();
    },
  });

  // The document highlights the sidebar's tab; with the comments hidden, open threads only.
  const docShows: HighlightFilter = panel.visible ? threadFocus.filter : "open";
  /** Whether thread `id` is highlighted in the document right now. */
  const shownInDoc = (id: string | null) =>
    id !== null &&
    (threads ?? []).some((t) => t.id === id && t.anchor?.page === currentPage && matchesFilter(t, docShows));

  // ── interactions ───────────────────────────────────────────────────────────
  /**
   * Open the new-thread composer on `anchor`. From the user's own click in the app (the floating
   * Comment button) any draft text moves along to the new anchor. Requests from the document (an
   * element pick — the document's scripts can fake those) never take over a composer holding a draft.
   */
  const startComment = (anchor: Anchor, from: "app" | "document") => {
    if (readOnly || composerBusy(from, composerAnchor, drafts)) return;
    setComposerAnchor(anchor);
    setSelection(null);
    frame.current?.clearSelection();
    panel.open();
  };

  const onBridgeMessage = (message: BridgeMessage) =>
    dispatchByType(message, {
      ready: () => {
        // a new frame (page, version): nothing is selected or hovered in it yet
        setSelection(null);
        picking.setHover(null);
        nav.frameReady(follow.followState);
      },
      selection: (m) => setSelection(selectionButtonAt(m.data)),
      pick: (m) => {
        picking.done();
        startComment(m.data.anchor, "document");
      },
      pickHover: (m) => picking.setHover(m.data?.anchor ?? null),
      altPick: (m) => picking.bridgeAlt(m.data.on),
      anchors: (m) => threadFocus.anchorsResolved(m.data.results),
      // only threads the document actually shows can be clicked (stale or forged ids are ignored)
      focusThread: (m) => {
        if (shownInDoc(m.data.id)) threadFocus.focus(m.data.id);
      },
      hoverThread: (m) => setDocHoverId(m.data.id),
      cursor: (m) => client.updatePresence({ cursor: m.data }),
      viewport: (m) => client.updatePresence({ viewport: m.data }),
      userScroll: () => follow.stop(),
      escape: () => {
        picking.setToggled(false);
        // Escape in the document closes an untouched composer
        setComposerAnchor((current) => (dirtyComposers.get().size === 0 ? null : current));
      },
      navigate: (m) => nav.followLink(m.data.href, () => follow.stop(true)),
      openExternal: (m) => openExternal(m.data.url),
    });

  const summon = () => {
    follow.stop(true); // the summoner follows nobody (no cycles)
    client.summon();
    announceSummon(room.peers);
  };

  return (
    <DraftsContext value={drafts}>
      <div className="flex h-svh flex-col bg-background">
        <TopBar
          meta={viewMeta}
          currentPage={currentPage}
          pageResolved={viewed.pagePath !== null}
          viewVersion={viewVersion}
          status={room.status}
          peers={room.peers}
          self={room.self}
          selfName={myName}
          following={follow.followingId}
          pickActive={picking.indicator}
          readOnly={readOnly}
          openCount={(threads ?? []).filter((t) => !t.resolved).length}
          sidebarOpen={panel.visible}
          compact={isPhone}
          onPickToggle={(on) => {
            picking.setToggled(on);
            if (on) setSelection(null);
          }}
          onSummon={summon}
          onFollow={follow.toggle}
          onRename={requestRename}
          onSelectPage={(p) => {
            follow.stop(true);
            nav.goToPage(p);
          }}
          onSelectVersion={(v) => {
            follow.stop(true);
            navigate(nav.pageHref(currentPage, v === meta.version ? null : v));
          }}
          onToggleSidebar={panel.toggle}
          showCursors={showCursors}
          onShowCursorsChange={setShowCursors}
          onOwnerDialog={setOwnerDialog}
          caps={caps}
          me={me}
          onShareDialog={loginOn ? () => setShareOpen(true) : null}
        />
        <VersionNotices
          viewVersion={viewVersion}
          latestVersion={meta.version}
          missingPage={missingPage}
          onViewLatest={() => navigate(nav.pageHref(currentPage, null))}
        />
        <div className="flex min-h-0 flex-1">
          <DocArea
            frame={
              page.content && (
                <DocFrame
                  key={page.frameKey}
                  ref={frame}
                  content={page.content}
                  page={currentPage}
                  title={page.content.title}
                  canPick={!readOnly}
                  anchors={bridgeAnchorsOf(threads, currentPage, readOnly)}
                  show={docShows}
                  activeId={[hoverId, docHoverId].find(shownInDoc) ?? threadFocus.activeId}
                  pendingAnchor={composerAnchor}
                  pickMode={picking.active}
                  peers={bridgePeersOf(room.peers, currentPage, showCursors)}
                  colorScheme={theme.resolved}
                  onMessage={onBridgeMessage}
                />
              )
            }
            error={page.error ?? viewed.error}
            onRetry={() => {
              viewed.reload();
              page.reload();
            }}
            followedPeer={follow.followedPeer}
            onStopFollowing={() => follow.stop(true)}
            selectionButton={
              selection && !readOnly
                ? { x: selection.x, y: selection.y, onComment: () => startComment(selection.anchor, "app") }
                : null
            }
            picking={picking.active}
          />
          <CommentsPanel
            isDesktop={isDesktop}
            isPhone={isPhone}
            sidebarOpen={panel.sidebarOpen}
            drawerOpen={panel.drawerOpen}
            onDrawerOpenChange={panel.setDrawerOpen}
          >
            <CommentSidebar
              threads={threads}
              currentPage={currentPage}
              pages={viewMeta.pages}
              anchorResults={threadFocus.anchorResults}
              filter={threadFocus.filter}
              onFilterChange={threadFocus.setFilter}
              composerAnchor={composerAnchor}
              onCancelComposer={() => setComposerAnchor(null)}
              readOnly={readOnly}
              selfId={selfId}
              meId={meId}
              isOwner={caps.canModerate}
              activeId={threadFocus.activeId}
              hoverId={hoverId ?? docHoverId}
              actions={actions}
              onActivate={threadFocus.activate}
              onHover={setHoverId}
              onOpenPage={threadFocus.openPageForThread}
              onClose={isDesktop ? undefined : () => panel.setDrawerOpen(false)}
            />
          </CommentsPanel>
        </div>
        <WorkspaceDialogs
          meta={meta}
          caps={caps}
          me={me}
          shareOpen={loginOn && shareOpen}
          onShareOpenChange={setShareOpen}
          ownerDialog={ownerDialog}
          onOwnerDialogClose={() => setOwnerDialog(null)}
          onMetaChange={onMetaChange}
          onReloadMeta={onReloadMeta}
        />
      </div>
    </DraftsContext>
  );
}

/** Whether this instance has login, who is logged in, and what the caller's role allows. */
function useAccess(meta: UnlockedMeta, me: Me | null) {
  const session = useSession();
  const meId = me?.id ?? null;
  return {
    loginOn: session.status === "user" || session.status === "anonymous",
    meId,
    caps: capabilitiesOf(meta, meId),
  };
}

/** Share (instances with login) and the owner's password / expiry / delete dialogs. */
function WorkspaceDialogs({
  meta,
  caps,
  me,
  shareOpen,
  onShareOpenChange,
  ownerDialog,
  onOwnerDialogClose,
  onMetaChange,
  onReloadMeta,
}: {
  meta: UnlockedMeta;
  caps: DocCapabilities;
  me: Me | null;
  shareOpen: boolean;
  onShareOpenChange: (open: boolean) => void;
  ownerDialog: OwnerDialog;
  onOwnerDialogClose: () => void;
  onMetaChange: (meta: UnlockedMeta) => void;
  onReloadMeta: () => void;
}) {
  return (
    <>
      <ShareDialog
        open={shareOpen}
        onOpenChange={onShareOpenChange}
        meta={meta}
        caps={caps}
        me={me}
        onMeta={onMetaChange}
        onAccessChange={onReloadMeta}
      />
      {(caps.canEdit || caps.ownerMenu) && (
        <OwnerDialogs
          dialog={ownerDialog}
          onClose={onOwnerDialogClose}
          meta={meta}
          onMeta={onMetaChange}
          onDeleted={() => {
            toast.success("Document deleted");
            navigate("/");
          }}
        />
      )}
    </>
  );
}
