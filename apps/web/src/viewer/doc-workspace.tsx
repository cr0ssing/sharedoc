import { useMediaQuery } from "@/hooks/use-media-query";
import { requestRename } from "@/lib/identity";
import { docHref, navigate } from "@/lib/router";
import { useTheme } from "@/lib/theme";
import { dispatchByType } from "@/lib/utils";
import type { BridgeAnchor, BridgeMessage, BridgePeer } from "@/bridge/protocol";
import type { Anchor, CommentThread, Peer, TextAnchor } from "@sharedoc/shared";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { CommentSidebar } from "./comment-sidebar";
import { dirtyComposers } from "./composer-state";
import { DocFrame, type DocFrameHandle } from "./doc-frame";
import type { GoneReason, UnlockedMeta } from "./doc-viewer";
import { safeExternalUrl } from "./links";
import { OwnerDialogs, type OwnerDialog } from "./owner-dialogs";
import { TopBar } from "./top-bar";
import { useCommentActions, useComments } from "./use-comments";
import { useDocPage } from "./use-doc-page";
import { useFollow } from "./use-follow";
import { resolveView, useFrameNavigation } from "./use-frame-navigation";
import { useLiveRoom, usePresenceSync } from "./use-live-room";
import { useRoomSync } from "./use-room-sync";
import { useThreadFocus } from "./use-thread-focus";
import { useCommentsPanel, usePicking } from "./use-workspace-ui";
import { CommentsPanel, DocArea, OldVersionBanner } from "./workspace-parts";

interface SelectionInfo {
  anchor: TextAnchor;
  /** Floating button position in iframe viewport coordinates. */
  x: number;
  y: number;
}

/** Anchors of the threads on this page, as the bridge draws them. */
function bridgeAnchorsOf(threads: CommentThread[] | null, page: string): BridgeAnchor[] {
  return (threads ?? []).flatMap((t) =>
    t.anchor && t.anchor.page === page && t.anchorStatus !== "outdated"
      ? [{ id: t.id, anchor: t.anchor, resolved: t.resolved }]
      : [],
  );
}

/** Cursors / selections of the peers on this page. */
function bridgePeersOf(peers: Peer[], page: string): BridgePeer[] {
  return peers.flatMap((p) =>
    p.state && p.state.page === page
      ? [
          {
            connId: p.connId,
            name: p.name,
            color: p.color,
            cursor: p.state.cursor,
            selection: p.state.selection?.page === page ? p.state.selection : null,
          },
        ]
      : [],
  );
}

/** Where the floating "Comment" button goes: above the selection, or below its end without room on top. */
function selectionButtonAt(
  data: Extract<BridgeMessage, { type: "selection" }>["data"],
): SelectionInfo | null {
  if (!data || data.anchor.type !== "text") return null;
  const top = data.rect ? data.rect.y - 42 : -1;
  return { anchor: data.anchor, x: data.end.x - 48, y: top >= 6 ? top : data.end.y + 10 };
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
  const { currentPage, viewVersion, readOnly } = resolveView(meta, routePage, routeVersion);

  const page = useDocPage(docId, currentPage, viewVersion, onGone);
  const { comments, threads, reload: reloadComments } = useComments(docId, meta.version, onGone);
  const { client, room, myName, selfId } = useLiveRoom(docId);
  const panel = useCommentsPanel(isDesktop);
  const picking = usePicking(readOnly);

  const frame = useRef<DocFrameHandle>(null);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [docHoverId, setDocHoverId] = useState<string | null>(null);
  const [selection, setSelection] = useState<SelectionInfo | null>(null);
  const [composerAnchor, setComposerAnchor] = useState<Anchor | null>(null);
  const [ownerDialog, setOwnerDialog] = useState<OwnerDialog>(null);

  const nav = useFrameNavigation({ meta, frame, currentPage, viewVersion, readOnly });
  const follow = useFollow({ client, peers: room.peers, onMirror: nav.mirror });

  usePresenceSync(client, currentPage, composerAnchor ?? selection?.anchor ?? picking.hover ?? null);

  useRoomSync({
    docId,
    client,
    comments,
    follow,
    readOnly,
    isTyping: () => dirtyComposers.get().size > 0 || composerAnchor !== null,
    latestHref: docHref(docId),
    reloadComments,
    onReloadMeta,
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
    onCreated: threadFocus.created,
    onResolved: threadFocus.resolved,
  });

  // ── interactions ───────────────────────────────────────────────────────────
  const startComment = (anchor: Anchor) => {
    if (readOnly) return;
    setComposerAnchor(anchor);
    setSelection(null);
    frame.current?.clearSelection();
    panel.open();
  };

  const onBridgeMessage = (message: BridgeMessage) =>
    dispatchByType(message, {
      ready: () => nav.frameReady(follow.followState),
      selection: (m) => setSelection(selectionButtonAt(m.data)),
      pick: (m) => {
        picking.done();
        startComment(m.data.anchor);
      },
      pickHover: (m) => picking.setHover(m.data?.anchor ?? null),
      altPick: (m) => picking.bridgeAlt(m.data.on),
      anchors: (m) => threadFocus.anchorsResolved(m.data.results),
      focusThread: (m) => threadFocus.focus(m.data.id),
      hoverThread: (m) => setDocHoverId(m.data.id),
      cursor: (m) => client.updatePresence({ cursor: m.data }),
      viewport: (m) => client.updatePresence({ viewport: m.data }),
      userScroll: () => follow.stop(),
      escape: () => {
        picking.setToggled(false);
        if (composerAnchor && dirtyComposers.get().size === 0) setComposerAnchor(null);
      },
      navigate: (m) => nav.followLink(m.data.href, () => follow.stop(true)),
      openExternal: (m) => {
        const href = safeExternalUrl(m.data.url);
        if (href) window.open(href, "_blank", "noopener,noreferrer");
      },
    });

  const summon = () => {
    client.summon();
    follow.stop(true);
    const n = room.peers.length;
    toast.success(
      n === 1 ? `${room.peers[0]!.name} is now following you` : `${n} people are now following you`,
      {
        description: "They see your page and scroll position until they move on their own.",
      },
    );
  };

  return (
    <div className="flex h-svh flex-col bg-background">
      <TopBar
        meta={meta}
        currentPage={currentPage}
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
        onFollow={(id) => (id ? follow.start(id) : follow.stop(true))}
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
        onOwnerDialog={setOwnerDialog}
      />
      {readOnly && (
        <OldVersionBanner
          viewVersion={viewVersion}
          latestVersion={meta.version}
          onViewLatest={() => navigate(nav.pageHref(currentPage, null))}
        />
      )}
      <div className="flex min-h-0 flex-1">
        <DocArea
          frame={
            page.content && (
              <DocFrame
                key={page.frameKey}
                ref={frame}
                html={page.content.html}
                page={currentPage}
                title={page.content.title}
                canPick={!readOnly}
                anchors={bridgeAnchorsOf(threads, currentPage)}
                showResolved={threadFocus.filter !== "open"}
                activeId={hoverId ?? docHoverId ?? threadFocus.activeId}
                pendingAnchor={composerAnchor}
                pickMode={picking.active}
                peers={bridgePeersOf(room.peers, currentPage)}
                colorScheme={theme.resolved}
                onMessage={onBridgeMessage}
              />
            )
          }
          error={page.error}
          onRetry={page.reload}
          followedPeer={follow.followedPeer}
          onStopFollowing={() => follow.stop(true)}
          selectionButton={
            selection && !readOnly
              ? { x: selection.x, y: selection.y, onComment: () => startComment(selection.anchor) }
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
            pages={meta.pages}
            anchorResults={threadFocus.anchorResults}
            filter={threadFocus.filter}
            onFilterChange={threadFocus.setFilter}
            composerAnchor={composerAnchor}
            onCancelComposer={() => setComposerAnchor(null)}
            readOnly={readOnly}
            selfId={selfId}
            isOwner={meta.owner}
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
