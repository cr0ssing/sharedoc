import { useMediaQuery } from "@/hooks/use-media-query";
import { requestRename } from "@/lib/identity";
import { capabilitiesOf, type DocCapabilities } from "@/lib/permissions";
import { useSession } from "@/lib/session";
import { docHref, navigate, setFullscreenParam, useFullscreenParam } from "@/lib/router";
import { useTheme } from "@/lib/theme";
import { dispatchByType, storageGet, storageSet } from "@/lib/utils";
import type {
  BridgeAnchor,
  BridgeMessage,
  BridgePeer,
  HighlightFilter,
  PointerKind,
} from "@/bridge/protocol";
import type { Anchor, CommentThread, Me, Peer, PresenceSelection } from "@sharedoc/shared";
import { useEffect, useRef, useState } from "react";
import { selectionButtonAt, type Size } from "./annotate";
import { MiniatureBudget, MiniatureContext, useMiniaturePages, ViewedVersionContext } from "./miniature-env";
import { isArea, useComposerPicture } from "./use-composer-picture";
import { AnnotateToolbar } from "./annotate-toolbar";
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
import { BottomDock, ExitFullscreenButton, FullscreenBar } from "./fullscreen";
import { switchFullscreen, useBottomDock } from "./use-fullscreen";
import { InputDiagnostics, type InputLogEntry } from "./input-diagnostics";
import { SketchBar } from "./sketch-bar";
import { ThreadPreview } from "./thread-preview";
import { useAnnotate } from "./use-annotate";
import { useSketch } from "./use-sketch";
import { useThreadPreview } from "./use-thread-preview";
import { useCommentsPanel, useShowCursors } from "./use-workspace-ui";
import { OutlinePanel } from "./outline-panel";
import { useOutline } from "./use-outline";
import { CommentsPanel, DocArea, VersionNotices } from "./workspace-parts";

/** The bridge draws at most this many peers. */
const MAX_BRIDGE_PEERS = 32;

/** Live page miniatures running at once (each is a full copy of the document). */
const MINIATURE_CAP = { desktop: 4, phone: 2 };

/** Record the current time in `ref` (from event handlers). */
function stampNow(ref: { current: number }) {
  ref.current = Date.now();
}

/** After the user chose Pointer by hand, a stylus does not switch to Draw for this long. */
const PEN_SWITCH_QUIET_MS = 3_000;

/** Remembered once the hint about pens was shown. */
const PEN_HINT_KEY = "sharedoc:pen-hint";

/** What the new-thread composer is anchored to: an anchor, or the live unsent sketch. */
type ComposerTarget = Anchor | "sketch" | null;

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

/**
 * A request from the document (an element pick — the document's scripts can fake those) never takes
 * over a composer holding a draft.
 */
function composerBusy(from: "app" | "document", composer: ComposerTarget, drafts: Drafts) {
  if (from !== "document" || composer === null || !hasDraft(drafts, "new")) return false;
  toast("Finish or cancel your comment first", { id: "composer-busy" });
  return true;
}

function announceSummon(peers: Peer[]) {
  const n = peers.length;
  toast.success(n === 1 ? `${peers[0]!.name} is now following you` : `${n} people are now following you`, {
    description: "They see your page and scroll position until they move on their own.",
  });
}

/**
 * Identity of the new-thread composer: its anchor, or the sketch of a page (stable across strokes, so
 * the composer is not remounted while the user keeps drawing).
 */
function composerKeyOf(target: ComposerTarget, page: string) {
  return target === "sketch" ? `sketch@${page}` : JSON.stringify(target);
}

/** Someone is writing a comment (or has an unsent sketch): don't swap the document under them. */
function isTyping(drafts: Drafts, composer: ComposerTarget, unsentInk: boolean) {
  return dirtyComposers.get().size > 0 || drafts.get().size > 0 || composer !== null || unsentInk;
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
  const isWide = useMediaQuery("(min-width: 1280px)");
  const docId = meta.id;
  const { viewVersion, readOnly } = resolveVersion(meta, routeVersion);
  // pages + entry of the version being viewed (an old version can have other pages)
  const viewed = useViewedPage(meta, routePage, viewVersion);
  const { currentPage, viewMeta, missing: missingPage } = viewed;

  const page = useDocPage(docId, viewed.pagePath, viewVersion, onGone);
  const miniPages = useMiniaturePages(docId, meta.version, {
    page: currentPage,
    content: readOnly ? null : page.content,
  });
  const { comments, threads, reload: reloadComments } = useComments(docId, meta.version, onGone);
  const { client, room, myName, selfId, me } = useLiveRoom(docId);
  const { loginOn, meId, caps } = useAccess(meta, me);
  /** Fullscreen (`?fullscreen=1`): only the document; comments come as a drawer over it. */
  const fullscreen = useFullscreenParam();
  /** The comments panel is a sidebar (desktop, not fullscreen), else a drawer. */
  const sidebarLayout = isDesktop && !fullscreen;
  const panel = useCommentsPanel(sidebarLayout, fullscreen);
  const [showCursors, setShowCursors] = useShowCursors();

  const frame = useRef<DocFrameHandle>(null);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [docHoverId, setDocHoverId] = useState<string | null>(null);
  const [selection, setSelection] = useState<ReturnType<typeof selectionButtonAt>>(null);
  const [composerTarget, setComposerTarget] = useState<ComposerTarget>(null);
  /** When the user last went back to Pointer by hand (toolbar, Escape, shortcut). */
  const userPointerAt = useRef(0);
  const preview = useThreadPreview();
  const annotate = useAnnotate({
    readOnly,
    onToolChange: (tool) => {
      if (tool !== "pointer") preview.close();
    },
    onEscape: () => preview.close(),
    onUserPointer: () => stampNow(userPointerAt),
    onUndo: () => !!sketch.mirror?.canUndo && sketch.command("undo"),
    onRedo: () => !!sketch.mirror?.canRedo && sketch.command("redo"),
  });
  const [ownerDialog, setOwnerDialog] = useState<OwnerDialog>(null);
  const [shareOpen, setShareOpen] = useState(false);
  const [drafts] = useState(createDrafts);
  /** Input diagnostics (`?debug=input` on the viewer URL). */
  const [debugInput] = useState(() => new URLSearchParams(location.search).get("debug") === "input");
  const [inputLog, setInputLog] = useState<InputLogEntry[]>([]);
  const [areaSize, setAreaSize] = useState<Size>({ w: 0, h: 0 });
  const [budget] = useState(() => new MiniatureBudget(MINIATURE_CAP.desktop));
  useEffect(() => {
    budget.setCap(isPhone ? MINIATURE_CAP.phone : MINIATURE_CAP.desktop);
  }, [budget, isPhone]);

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

  useRoomSync({
    docId,
    client,
    comments,
    follow,
    readOnly,
    displayedVersion: meta.version,
    isTyping: () => isTyping(drafts, composerTarget, sketch.unsent()),
    latestHref: () => docHref(docId),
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

  const outline = useOutline({
    frame,
    frameKey: page.frameKey,
    isWide,
    threads,
    anchorResults: threadFocus.anchorResults,
    loadFailed: (page.error ?? viewed.error) !== null,
    onJump: () => follow.stop(true),
  });

  const actions = useCommentActions({
    docId,
    comments,
    reload: reloadComments,
    version: meta.version,
    onCreated: threadFocus.created,
    onResolved: threadFocus.resolved,
    onStaleVersion: () => {
      // The draft stays in `drafts` and comes back when the user picks the new anchor. A sketch is
      // restored in the reloaded frame (see `ready`), with its composer.
      setComposerTarget((t) => (t === "sketch" ? t : null));
      onReloadMeta();
    },
  });

  const sketch = useSketch({
    frame,
    frameKey: page.frameKey,
    currentPage,
    readOnly,
    createThread: (body, anchor, picture, images) => actions.createThread(body, anchor, picture, images),
    // only where the post started: elsewhere the user's current composer and tool are left alone
    onPosted: (here) => {
      if (!here) return;
      setComposerTarget((t) => (t === "sketch" ? null : t));
      // with "pen draws" in effect the pen keeps drawing: the next note needs no extra contact
      annotate.setTool(annotate.penActive ? "draw" : "pointer");
    },
    // an empty sketch closes an untouched composer on it; one holding text stays (and says so)
    onEmptied: () =>
      setComposerTarget((t) =>
        t === "sketch" && !hasDraft(drafts, "new") && dirtyComposers.get().size === 0 ? null : t,
      ),
  });
  /** The composer's anchor: for the sketch, the live sketch (it follows every stroke). */
  const composerAnchor: Anchor | null = composerTarget === "sketch" ? sketch.ink : composerTarget;
  /**
   * The picture that goes with a new region or drawing comment: of the composer's area, or of the
   * unsent sketch (which the sketch bar can post without the composer).
   */
  const pictureAnchor = isArea(composerAnchor) ? composerAnchor : (sketch.mirror?.anchor ?? null);
  const picture = useComposerPicture(
    frame,
    composerTarget === "sketch" || (composerTarget === null && sketch.mirror)
      ? `sketch:${currentPage}`
      : isArea(composerTarget)
        ? JSON.stringify(composerTarget)
        : null,
    readOnly ? null : pictureAnchor,
  );
  usePresenceSync(
    client,
    currentPage,
    presenceSelectionOf(composerAnchor) ??
      sketch.mirror?.region ??
      selection?.anchor ??
      annotate.hover ??
      null,
  );

  /** While a sketch is posted the document takes no ink (strokes then would be cleared with it). */
  const toolState = sketch.locked
    ? { ...annotate.toolState, tool: "pointer" as const, penDraws: false, locked: true }
    : annotate.toolState;
  /** The sidebar's composer posts a sketch through `sketch.post` (busy state, clearing, kept pages). */
  const sidebarActions = {
    ...actions,
    createThread: async (body: string, anchor: Anchor | null, _picture?: unknown, images: Blob[] = []) => {
      const pic = await picture.forPost(anchor);
      return composerTarget === "sketch" && anchor?.type === "drawing"
        ? sketch.post(body, anchor, pic, images)
        : actions.createThread(body, anchor, pic, images);
    },
  };

  // The document highlights the sidebar's tab; with the comments hidden, open threads only.
  const docShows: HighlightFilter = panel.visible ? threadFocus.filter : "open";
  /** Whether thread `id` is highlighted in the document right now. */
  /**
   * Whether the document shows thread `t`'s anchor right now: on this page, passing the highlight
   * filter, and resolved by the bridge (on old versions too). Decides which hover / focus ids from
   * the frame (untrusted) are accepted.
   */
  const anchorShown = (t: CommentThread) =>
    !!t.anchor &&
    t.anchor.page === currentPage &&
    matchesFilter(t, docShows) &&
    threadFocus.anchorResults?.get(t.id)?.ok === true;
  /** Whether thread `id` is highlighted in the document right now (ids from the frame are untrusted). */
  const shownInDoc = (id: string | null) =>
    id !== null && (threads ?? []).some((t) => t.id === id && anchorShown(t));
  /**
   * Whether a thread's anchor may get a live page miniature: the latest version, not outdated, and on
   * the current page only once the bridge resolved it (other pages resolve in their own miniature).
   */
  const anchorLive = (t: CommentThread) =>
    !readOnly &&
    !!t.anchor &&
    t.anchorStatus !== "outdated" &&
    (t.anchor.page !== currentPage || threadFocus.anchorResults?.get(t.id)?.ok === true);

  /** The threads of the open preview that still exist and are shown (ids from the frame are untrusted). */
  const previewThreads = (preview.state?.ids ?? []).flatMap((id) => {
    const t = shownInDoc(id) ? threads?.find((x) => x.id === id) : undefined;
    return t ? [t] : [];
  });
  const previewThread = previewThreads[Math.min(preview.state?.index ?? 0, previewThreads.length - 1)];

  // ── interactions ───────────────────────────────────────────────────────────
  /**
   * Open the new-thread composer on `anchor`. From the user's own click in the app (the floating
   * Comment button) any draft text moves along to the new anchor. Requests from the document (an
   * element pick — the document's scripts can fake those) never take over a composer holding a draft.
   */
  const startComment = (anchor: Anchor | "sketch", from: "app" | "document") => {
    if (readOnly || composerBusy(from, composerTarget, drafts)) return;
    setComposerTarget(anchor);
    setSelection(null);
    if (anchor !== "sketch") frame.current?.clearSelection();
    panel.open();
  };

  /** A tap on a highlight with a finger or a pen, or a click with the mouse. */
  const onFocusThread = (data: Extract<BridgeMessage, { type: "focusThread" }>["data"]) => {
    // only threads the document actually shows can be clicked (stale or forged ids are ignored)
    if (!shownInDoc(data.id)) return;
    if (data.pointer && data.pointer !== "mouse" && data.rect && annotate.tool === "pointer") {
      preview.tap([data.id], data.rect);
      return;
    }
    preview.close();
    threadFocus.focus(data.id);
  };

  const onHoverThread = (data: Extract<BridgeMessage, { type: "hoverThread" }>["data"]) => {
    setDocHoverId(shownInDoc(data.id) ? data.id : null);
    if (annotate.tool !== "pointer") return;
    const ids = [...new Set([...(data.id ? [data.id] : []), ...(data.ids ?? [])])].filter(shownInDoc);
    preview.hover(ids, data.rect ?? null);
  };

  const onPointerKind = (kind: PointerKind) => {
    annotate.setPointerKind(kind);
    if (kind !== "pen" || readOnly || storageGet(PEN_HINT_KEY)) return;
    storageSet(PEN_HINT_KEY, "shown");
    toast("Your pen writes on the page", {
      id: "pen-hint",
      description:
        "Draw or handwrite a note anywhere — fingers keep scrolling. The pen button in the toolbar turns this off.",
      duration: 12_000,
      action: annotate.settings.penDraws
        ? { label: "Turn off", onClick: () => annotate.setSettings({ penDraws: false }) }
        : { label: "Turn on", onClick: () => annotate.setSettings({ penDraws: true }) },
    });
  };

  const onBridgeMessage = (message: BridgeMessage) =>
    dispatchByType(message, {
      ready: () => {
        // a new frame (page, version): nothing is selected, hovered or sketched in it yet
        setSelection(null);
        annotate.setHover(null);
        preview.close();
        // this page's unsent sketch (kept across reloads and page changes) comes back
        sketch.onFrameReady();
        nav.frameReady(follow.followState);
      },
      selection: (m) => {
        setSelection(selectionButtonAt(m.data, annotate.pointerKind));
        if (m.data) preview.close();
      },
      pick: (m) => {
        annotate.setTool("pointer");
        startComment(m.data.anchor, "document");
      },
      pickHover: (m) => annotate.setHover(m.data?.anchor ?? null),
      altPick: (m) => annotate.bridgeAlt(m.data.on),
      // only while the app's own tool is Region (the document can send this at any time)
      region: (m) => {
        if (readOnly || annotate.toolState.tool !== "region" || m.data.anchor.page !== currentPage) return;
        annotate.setTool("pointer");
        startComment(m.data.anchor, "document");
      },
      draft: (m) => sketch.onDraft(m.data),
      restored: (m) => sketch.onRestored(m.data.ok, m.data.id),
      input: (m) => onPointerKind(m.data.pointer),
      shortcut: (m) => annotate.shortcut(m.data.key),
      // a stylus in the Pointer tool: switch to Draw (freehand), behind the scroll lock
      // The toolbar's pen button lights up with it (no toast).
      // A stylus asks for Draw (frame-authored: never while a sketch is being posted, and not right
      // after the user chose Pointer by hand — a document cannot keep throwing the user into Draw).
      penTool: () => {
        if (readOnly || annotate.tool !== "pointer" || !annotate.settings.penDraws) return;
        if (sketch.locked || Date.now() - userPointerAt.current < PEN_SWITCH_QUIET_MS) return;
        annotate.setPointerKind("pen");
        annotate.shortcut("p");
      },
      inputLog: (m) => {
        if (debugInput) setInputLog(m.data.events);
      },
      anchors: (m) => threadFocus.anchorsResolved(m.data.results),
      outline: (m) => outline.reported(m.data.items),
      activeHeading: (m) => outline.activeReported(m.data.id),
      focusThread: (m) => onFocusThread(m.data),
      hoverThread: (m) => onHoverThread(m.data),
      cursor: (m) => client.updatePresence({ cursor: m.data }),
      viewport: (m) => {
        client.updatePresence({ viewport: m.data });
        preview.close(); // the document scrolled: the preview's rect is stale
      },
      userScroll: () => {
        follow.stop();
        preview.close();
      },
      escape: () => {
        stampNow(userPointerAt);
        annotate.setTool("pointer");
        preview.close();
        // Escape in the document closes an untouched composer
        setComposerTarget((current) => (dirtyComposers.get().size === 0 ? null : current));
      },
      navigate: (m) => nav.followLink(m.data.href, () => follow.stop(true)),
      openExternal: (m) => openExternal(m.data.url),
    });

  const enterFullscreen = () =>
    switchFullscreen(true, () => {
      outline.panel.revealDocument(); // a sheet would come back after fullscreen
      setFullscreenParam(true);
    });
  const exitFullscreen = () => switchFullscreen(false, () => setFullscreenParam(false));
  /** The bottom bars: auto-hidden in fullscreen, kept while a drawing tool is in use. */
  const dock = useBottomDock(fullscreen, annotate.tool !== "pointer");

  const summon = () => {
    follow.stop(true); // the summoner follows nobody (no cycles)
    client.summon();
    announceSummon(room.peers);
  };

  return (
    <DraftsContext value={drafts}>
      <ViewedVersionContext value={viewVersion}>
        <MiniatureContext
          value={
            readOnly
              ? null
              : {
                  viewport: areaSize,
                  colorScheme: theme.resolved,
                  budget,
                  pageContent: miniPages.pageContent,
                  loadPage: miniPages.loadPage,
                }
          }
        >
          <div className="flex h-svh flex-col bg-background" data-fullscreen={fullscreen || undefined}>
            {!fullscreen && (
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
                openCount={(threads ?? []).filter((t) => !t.resolved).length}
                sidebarOpen={panel.visible}
                compact={isPhone}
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
                outline={{
                  open: outline.panel.visible,
                  available: outline.available,
                  onToggle: outline.panel.toggle,
                }}
                showCursors={showCursors}
                onShowCursorsChange={setShowCursors}
                onOwnerDialog={setOwnerDialog}
                caps={caps}
                me={me}
                onShareDialog={loginOn ? () => setShareOpen(true) : null}
                onEnterFullscreen={enterFullscreen}
              />
            )}
            {!fullscreen && (
              <VersionNotices
                viewVersion={viewVersion}
                latestVersion={meta.version}
                missingPage={missingPage}
                onViewLatest={() => navigate(nav.pageHref(currentPage, null))}
              />
            )}
            <div className="flex min-h-0 flex-1">
              {!fullscreen && (
                <OutlinePanel
                  isWide={isWide}
                  sidebarOpen={outline.panel.sidebarOpen}
                  sheetOpen={outline.panel.sheetOpen}
                  onSheetOpenChange={outline.panel.setSheetOpen}
                  onClose={outline.panel.close}
                  animate={outline.loaded}
                  stale={outline.stale}
                  entries={outline.entries}
                  folded={outline.folded}
                  active={outline.active}
                  counts={outline.counts}
                  subtreeCounts={outline.subtreeCounts}
                  onToggleFold={outline.toggleFold}
                  onJump={outline.jump}
                />
              )}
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
                      activeId={
                        [hoverId, docHoverId, previewThread?.id ?? null].find(shownInDoc) ??
                        threadFocus.activeId
                      }
                      pendingAnchor={presenceSelectionOf(composerAnchor)}
                      tool={toolState}
                      peers={bridgePeersOf(room.peers, currentPage, showCursors)}
                      colorScheme={theme.resolved}
                      debugInput={debugInput}
                      onCaptured={picture.onCaptured}
                      onMessage={onBridgeMessage}
                      onRetry={page.reload}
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
                  selection && !readOnly && annotate.tool === "pointer"
                    ? {
                        x: selection.x,
                        y: selection.y,
                        onComment: () => startComment(selection.anchor, "app"),
                      }
                    : null
                }
                coarse={annotate.coarse}
                onAreaSize={setAreaSize}
                overlays={({ area, bottomInset, toolbarRef }) => (
                  <>
                    {debugInput && <InputDiagnostics events={inputLog} />}
                    <BottomDock dock={dock}>
                      {!readOnly && page.content ? (
                        <AnnotateToolbar
                          rootRef={toolbarRef}
                          areaWidth={area.w}
                          tool={annotate.tool}
                          settings={annotate.settings}
                          sketch={{
                            canUndo: !!sketch.mirror?.canUndo && !sketch.posting,
                            canRedo: !!sketch.mirror?.canRedo && !sketch.posting,
                            any: !!sketch.ink && !sketch.posting,
                          }}
                          coarse={annotate.coarse}
                          offerPenSetting={annotate.offerPenSetting}
                          penActive={annotate.penActive}
                          onPenActive={(on) => {
                            annotate.setPenActive(on);
                            if (on) setSelection(null);
                          }}
                          onTool={(t) => {
                            if (t === "pointer") stampNow(userPointerAt);
                            annotate.setTool(t);
                            if (t !== "pointer") setSelection(null);
                          }}
                          onSettings={annotate.setSettings}
                          onCommand={(cmd) => (cmd === "clear" ? sketch.discard() : sketch.command(cmd))}
                          extra={fullscreen ? <ExitFullscreenButton onExit={exitFullscreen} /> : undefined}
                          hidden={!dock.shown}
                        />
                      ) : (
                        fullscreen && (
                          <FullscreenBar onExit={exitFullscreen} hidden={!dock.shown} rootRef={toolbarRef} />
                        )
                      )}
                    </BottomDock>
                    {sketch.mirror && !readOnly && !follow.followedPeer && (
                      <SketchBar
                        anchor={sketch.mirror.anchor}
                        rect={sketch.mirror.rect}
                        area={area}
                        bottomInset={dock.shown ? bottomInset : 0}
                        canUndo={sketch.mirror.canUndo}
                        canRedo={sketch.mirror.canRedo}
                        pen={sketch.mirror.pen && composerTarget !== "sketch"}
                        busy={sketch.posting || sketch.restoring}
                        onComment={() => startComment("sketch", "app")}
                        onPost={async (anchor) => sketch.post("", anchor, await picture.forPost(anchor))}
                        onCommand={(cmd) => sketch.command(cmd)}
                        onDiscard={sketch.discard}
                      />
                    )}
                    {preview.state && previewThreads.length > 0 && annotate.tool === "pointer" && (
                      <ThreadPreview
                        threads={previewThreads}
                        index={preview.state.index}
                        onIndex={preview.setIndex}
                        rect={preview.state.rect}
                        area={area}
                        bottomInset={dock.shown ? bottomInset : 0}
                        pinned={preview.state.pinned}
                        readOnly={readOnly}
                        actions={actions}
                        onOpen={(t) => {
                          preview.close();
                          threadFocus.focus(t.id);
                        }}
                        onPointerEnter={preview.enterCard}
                        onPointerLeave={preview.leaveCard}
                        onInteract={preview.pin}
                      />
                    )}
                  </>
                )}
              />
              <CommentsPanel
                isDesktop={sidebarLayout}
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
                  composerPicture={picture}
                  composerSketch={
                    composerTarget === "sketch"
                      ? { empty: !sketch.ink, busy: sketch.posting || sketch.restoring }
                      : null
                  }
                  composerKey={composerKeyOf(composerTarget, currentPage)}
                  onCancelComposer={() => setComposerTarget(null)}
                  // closes the composer only if it is still the one that sent
                  onComposerSent={(key) =>
                    setComposerTarget((t) => (composerKeyOf(t, currentPage) === key ? null : t))
                  }
                  readOnly={readOnly}
                  selfId={selfId}
                  meId={meId}
                  isOwner={caps.canModerate}
                  activeId={threadFocus.activeId}
                  hoverId={hoverId ?? docHoverId}
                  actions={sidebarActions}
                  isLive={anchorLive}
                  onActivate={threadFocus.activate}
                  onHover={setHoverId}
                  onOpenPage={threadFocus.openPageForThread}
                  onClose={sidebarLayout ? undefined : () => panel.setDrawerOpen(false)}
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
        </MiniatureContext>
      </ViewedVersionContext>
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
