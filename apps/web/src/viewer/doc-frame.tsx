import {
  DEFAULT_TOOL_STATE,
  parseBridgeMessage,
  type BridgeAnchor,
  type BridgeMessage,
  type BridgePeer,
  type HighlightFilter,
  type ParentMessage,
} from "@/bridge/protocol";
import { buildFrameHtml, newChannelToken } from "@/bridge/frame-html";
import { BridgeInbox, MAX_MESSAGE_BYTES, messageSize } from "@/bridge/inbox";
import type { Anchor, PageContent, Viewport } from "@sharedoc/shared";
import { useEffect, useEffectEvent, useImperativeHandle, useRef, useState, type Ref } from "react";

export interface DocFrameHandle {
  scrollToThread(id: string, flash?: boolean): void;
  scrollToAnchor(anchor: Anchor, flash?: boolean): void;
  applyViewport(viewport: Viewport, smooth?: boolean): void;
  clearSelection(): void;
  scrollToHash(hash: string): void;
  requestViewport(): void;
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
  pendingAnchor: Anchor | null;
  pickMode: boolean;
  peers: BridgePeer[];
  colorScheme: "light" | "dark";
  onMessage: (msg: BridgeMessage) => void;
}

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
 * The frame loads a `blob:` URL made from the prepared HTML — not `srcdoc`, whose base URL (and thus
 * `document.baseURI`) would be the viewer's URL, i.e. the secret share link. Inside the document,
 * `location`, `baseURI` and `URL` are `blob:<app origin>/<uuid>`; `referrer` is empty (no-referrer).
 */
export function DocFrame(props: DocFrameProps) {
  const {
    ref,
    content,
    page,
    canPick,
    anchors,
    show,
    activeId,
    pendingAnchor,
    pickMode,
    peers,
    colorScheme,
  } = props;
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [token] = useState(newChannelToken);
  const [frameHtml] = useState(() => buildFrameHtml(content, { token, page, canPick, historical: !canPick }));
  const [ready, setReady] = useState(false);
  const queue = useRef<ParentMessage[]>([]);

  // Load the document from a blob: URL (replace: no history entry); revoked when the frame goes away.
  useEffect(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    const url = URL.createObjectURL(new Blob([frameHtml], { type: "text/html;charset=utf-8" }));
    win.location.replace(url);
    return () => URL.revokeObjectURL(url);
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
    if (messageSize(event.data) > MAX_MESSAGE_BYTES) return;
    const msg = parseBridgeMessage(event.data, token);
    if (msg) inbox.push(msg);
  });

  useEffect(() => {
    const inbox = new BridgeInbox((msg) => deliver(msg));
    const listener = (e: MessageEvent) => handleMessage(e, inbox);
    window.addEventListener("message", listener);
    return () => {
      window.removeEventListener("message", listener);
      inbox.close();
    };
  }, []);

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
    if (ready)
      postToFrame(iframeRef.current, token, {
        type: "setTool",
        data: { ...DEFAULT_TOOL_STATE, tool: pickMode ? "select" : "pointer" },
      });
  }, [ready, token, pickMode]);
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
  }));

  return (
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
  );
}
