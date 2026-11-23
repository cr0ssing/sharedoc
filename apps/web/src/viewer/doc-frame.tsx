import {
  parseBridgeMessage,
  type BridgeAnchor,
  type BridgeMessage,
  type BridgePeer,
  type HighlightFilter,
  type ParentMessage,
  type ToolState,
} from "@/bridge/protocol";
import { buildFrameHtml, newChannelToken } from "@/bridge/frame-html";
import { frameUrl } from "@/bridge/frame-url";
import { BridgeInbox, MAX_MESSAGE_BYTES, messageSize } from "@/bridge/inbox";
import type { Anchor, DrawingAnchor, PageContent, Viewport } from "@sharedoc/shared";
import { Button } from "@/components/ui/button";
import { useEffect, useEffectEvent, useImperativeHandle, useRef, useState, type Ref } from "react";

export interface DocFrameHandle {
  scrollToThread(id: string, flash?: boolean): void;
  scrollToAnchor(anchor: Anchor, flash?: boolean): void;
  applyViewport(viewport: Viewport, smooth?: boolean): void;
  clearSelection(): void;
  scrollToHash(hash: string): void;
  requestViewport(): void;
  /** Act on the unsent sketch (the bridge owns it). */
  drawCommand(cmd: "undo" | "redo" | "clear"): void;
  /** Load `anchor` as the unsent sketch (after the frame was reloaded under one). */
  setDraft(anchor: DrawingAnchor, id?: string): void;
  /** Ask the bridge for a picture of the area around a region or drawing anchor (answered via `onCaptured`). */
  capture(anchor: Anchor, id: string): void;
  /** Scroll heading `id` of the reported outline to the top. */
  scrollToHeading(id: number): void;
}

interface DocFrameProps {
  ref?: Ref<DocFrameHandle>;
  content: Pick<PageContent, "html" | "bridgeMarker">;
  page: string;
  title: string;
  canPick: boolean;
  anchors: BridgeAnchor[];
  /** Which threads get highlights (all anchors are still resolved and reported). */
  show: HighlightFilter;
  activeId: string | null;
  /** The open composer's anchor (null for none, and for the unsent sketch: the bridge draws that). */
  pendingAnchor: Anchor | null;
  /** The active annotate tool and the draw settings. */
  tool: ToolState;
  peers: BridgePeer[];
  colorScheme: "light" | "dark";
  /** Input diagnostics (`?debug=input`): the bridge posts `inputLog`. */
  debugInput?: boolean;
  /**
   * The bridge's `captured` answers (pictures for the composer, see `useComposerPicture`): raw and
   * untrusted, outside the inbox (they carry an ArrayBuffer). Only frames that can be commented on
   * (`canPick`) carry the capture code.
   */
  onCaptured?: (data: unknown) => void;
  onMessage: (msg: BridgeMessage) => void;
  /** Load the page again (shown when the document does not report ready, see `STALL_MS`). */
  onRetry: () => void;
}

/**
 * The bridge reports ready when the document is parsed. A frame still silent after this long either
 * waits for a slow resource of the document, or its navigation was refused or swallowed (a browser
 * that downloads instead of displaying the frame's URL): say so and offer to load it again, without
 * taking the frame away (it may still arrive).
 */
export const STALL_MS = 15_000;

/** Post a command to the bridge; false when the frame has no window (yet). */
function postToFrame(iframe: HTMLIFrameElement | null, token: string, msg: ParentMessage): boolean {
  const win = iframe?.contentWindow;
  if (!win) return false;
  // The sandboxed document has an opaque origin, so "*" is the only possible target origin.
  win.postMessage({ __sd: token, type: msg.type, data: msg.data }, "*");
  return true;
}

/**
 * The uploaded document, rendered in an opaque-origin sandbox (`allow-scripts` only) with the bridge
 * injected. Remount (key) per page/version: each load gets a fresh channel token.
 *
 * The frame loads a `blob:` URL made from the prepared HTML (a `data:` URL on iOS, see `frameUrl`) —
 * not `srcdoc`, whose base URL (and thus `document.baseURI`) would be the viewer's URL, i.e. the
 * secret share link. Inside the document, `location`, `baseURI` and `URL` are that URL; `referrer`
 * is empty (no-referrer).
 */
export function DocFrame(props: DocFrameProps) {
  const { ref, content, page, canPick, anchors, show, activeId, pendingAnchor, tool, peers, colorScheme } =
    props;
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [token] = useState(newChannelToken);
  const [frameHtml] = useState(() =>
    buildFrameHtml(content, {
      token,
      page,
      canPick,
      historical: !canPick,
      debugInput: props.debugInput === true,
      capture: canPick,
    }),
  );
  const [ready, setReady] = useState(false);
  const [stalled, setStalled] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setStalled(true), STALL_MS);
    return () => clearTimeout(t);
  }, []);
  const queue = useRef<ParentMessage[]>([]);

  // Load the document (replace: no history entry); its URL is freed when the frame goes away.
  useEffect(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    const doc = frameUrl(frameHtml);
    win.location.replace(doc.url);
    return () => doc.release();
  }, [frameHtml]);

  /** Imperative commands: posted now, or queued until the bridge reports ready. */
  const send = (msg: ParentMessage) => {
    if (!ready || !postToFrame(iframeRef.current, token, msg)) queue.current.push(msg);
  };

  /** Validated, rate-limited messages from the bridge (see BridgeInbox). */
  const deliver = useEffectEvent((msg: BridgeMessage) => {
    if (msg.type === "ready") setReady(true);
    props.onMessage(msg);
  });
  const handleMessage = useEffectEvent((event: MessageEvent, inbox: BridgeInbox) => {
    const win = iframeRef.current?.contentWindow;
    if (!win || event.source !== win) return;
    // cheap checks only: measuring and parsing happen in the inbox, after it throttled the kind
    const raw = event.data as { __sd?: unknown } | null;
    if (!raw || typeof raw !== "object" || raw.__sd !== token) return;
    // diagnostics only when asked for (a document could post them anyway)
    if ((raw as { type?: unknown }).type === "inputLog" && !props.debugInput) return;
    // a picture comes as an ArrayBuffer, outside the JSON-sized inbox (see `useComposerPicture`)
    if ((raw as { type?: unknown }).type === "captured") {
      if (canPick) props.onCaptured?.((raw as { data?: unknown }).data);
      return;
    }
    inbox.push(raw);
  });

  useEffect(() => {
    const parse = (raw: unknown) =>
      messageSize(raw) > MAX_MESSAGE_BYTES ? null : parseBridgeMessage(raw, token);
    const inbox = new BridgeInbox((msg) => deliver(msg), parse);
    const listener = (e: MessageEvent) => handleMessage(e, inbox);
    window.addEventListener("message", listener);
    return () => {
      window.removeEventListener("message", listener);
      inbox.close();
    };
  }, [token]);

  // Flush commands queued before the bridge was ready.
  useEffect(() => {
    if (!ready) return;
    const pending = queue.current;
    queue.current = [];
    for (const msg of pending) postToFrame(iframeRef.current, token, msg);
  }, [ready, token]);

  // Declarative state → bridge (the bridge re-sends nothing; it simply renders the latest state).
  // Keyed by content, not identity: re-posting identical anchors would make the bridge re-resolve
  // and report back, i.e. re-render us — a loop whenever a parent recreates the arrays.
  const anchorsJson = JSON.stringify({ anchors, show });
  const pendingJson = JSON.stringify({ anchor: pendingAnchor });
  const peersJson = JSON.stringify({ peers });
  const toolJson = JSON.stringify(tool);
  useEffect(() => {
    if (ready) postToFrame(iframeRef.current, token, { type: "setAnchors", data: JSON.parse(anchorsJson) });
  }, [ready, token, anchorsJson]);
  useEffect(() => {
    if (ready) postToFrame(iframeRef.current, token, { type: "setActive", data: { id: activeId } });
  }, [ready, token, activeId]);
  useEffect(() => {
    if (ready) postToFrame(iframeRef.current, token, { type: "setPending", data: JSON.parse(pendingJson) });
  }, [ready, token, pendingJson]);
  useEffect(() => {
    if (ready) postToFrame(iframeRef.current, token, { type: "setTool", data: JSON.parse(toolJson) });
  }, [ready, token, toolJson]);
  useEffect(() => {
    if (ready) postToFrame(iframeRef.current, token, { type: "setPeers", data: JSON.parse(peersJson) });
  }, [ready, token, peersJson]);

  useImperativeHandle(ref, () => ({
    scrollToThread: (id, flash = true) => send({ type: "scrollTo", data: { id, flash } }),
    scrollToAnchor: (anchor, flash = true) => send({ type: "scrollTo", data: { anchor, flash } }),
    applyViewport: (viewport, smooth) => send({ type: "applyViewport", data: { viewport, smooth } }),
    clearSelection: () => send({ type: "clearSelection", data: null }),
    scrollToHash: (hash) => send({ type: "scrollToHash", data: { hash } }),
    requestViewport: () => send({ type: "requestViewport", data: null }),
    drawCommand: (cmd) => send({ type: "drawCommand", data: { cmd } }),
    setDraft: (anchor, id) => send({ type: "setDraft", data: { anchor, id } }),
    capture: (anchor, id) => send({ type: "capture", data: { id, anchor } }),
    scrollToHeading: (id) => send({ type: "scrollToHeading", data: { id } }),
  }));

  return (
    <>
      <iframe
        ref={iframeRef}
        title={props.title || "Document"}
        // No allow-same-origin: the document runs in an opaque origin and cannot reach the app.
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        className="block size-full border-0 bg-white dark:bg-transparent"
        style={{ colorScheme }}
        data-testid="doc-frame"
      />
      {stalled && !ready && <FrameStalled onRetry={props.onRetry} />}
    </>
  );
}

function FrameStalled({ onRetry }: { onRetry: () => void }) {
  return (
    <div
      role="status"
      className="absolute inset-x-0 top-3 z-20 mx-auto flex w-fit max-w-[calc(100%-24px)] items-center gap-3 rounded-xl border bg-popover px-3.5 py-2 text-sm text-popover-foreground shadow-lg"
      data-testid="frame-stalled"
    >
      <span>The document is taking long to show.</span>
      <Button size="sm" variant="outline" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}
