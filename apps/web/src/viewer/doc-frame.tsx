import {
  parseBridgeMessage,
  type BridgeAnchor,
  type BridgeMessage,
  type BridgePeer,
  type ParentMessage,
} from "@/bridge/protocol";
import { buildSrcdoc, newChannelToken } from "@/bridge/srcdoc";
import type { Anchor, Viewport } from "@sharedoc/shared";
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
  html: string;
  page: string;
  title: string;
  canPick: boolean;
  anchors: BridgeAnchor[];
  showResolved: boolean;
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
 */
export function DocFrame(props: DocFrameProps) {
  const {
    ref,
    html,
    page,
    canPick,
    anchors,
    showResolved,
    activeId,
    pendingAnchor,
    pickMode,
    peers,
    colorScheme,
  } = props;
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [token] = useState(newChannelToken);
  const [srcdoc] = useState(() => buildSrcdoc(html, { token, page, canPick }));
  const [ready, setReady] = useState(false);
  const queue = useRef<ParentMessage[]>([]);

  /** Imperative commands: posted now, or queued until the bridge reports ready. */
  const send = (msg: ParentMessage) => {
    if (!ready || !postToFrame(iframeRef.current, token, msg)) queue.current.push(msg);
  };

  const handleMessage = useEffectEvent((event: MessageEvent) => {
    const win = iframeRef.current?.contentWindow;
    if (!win || event.source !== win) return;
    const msg = parseBridgeMessage(event.data, token);
    if (!msg) return;
    if (msg.type === "ready") setReady(true);
    props.onMessage(msg);
  });

  useEffect(() => {
    const listener = (e: MessageEvent) => handleMessage(e);
    window.addEventListener("message", listener);
    return () => window.removeEventListener("message", listener);
  }, []);

  // Flush commands queued before the bridge was ready.
  useEffect(() => {
    if (!ready) return;
    const pending = queue.current;
    queue.current = [];
    for (const msg of pending) postToFrame(iframeRef.current, token, msg);
  }, [ready, token]);

  // Declarative state → bridge (the bridge re-sends nothing; it simply renders the latest state).
  useEffect(() => {
    if (ready) postToFrame(iframeRef.current, token, { type: "setAnchors", data: { anchors, showResolved } });
  }, [ready, token, anchors, showResolved]);
  useEffect(() => {
    if (ready) postToFrame(iframeRef.current, token, { type: "setActive", data: { id: activeId } });
  }, [ready, token, activeId]);
  useEffect(() => {
    if (ready) postToFrame(iframeRef.current, token, { type: "setPending", data: { anchor: pendingAnchor } });
  }, [ready, token, pendingAnchor]);
  useEffect(() => {
    if (ready) postToFrame(iframeRef.current, token, { type: "setPickMode", data: { on: pickMode } });
  }, [ready, token, pickMode]);
  useEffect(() => {
    if (ready) postToFrame(iframeRef.current, token, { type: "setPeers", data: { peers } });
  }, [ready, token, peers]);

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
      srcDoc={srcdoc}
      referrerPolicy="no-referrer"
      className="block size-full border-0 bg-white dark:bg-transparent"
      style={{ colorScheme }}
      data-testid="doc-frame"
    />
  );
}
