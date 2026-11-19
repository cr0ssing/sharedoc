import { parseBridgeMessage, type BridgeAnchor, type BridgeMessage, type BridgePeer, type ParentMessage } from "@/bridge/protocol";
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

/**
 * The uploaded document, rendered in an opaque-origin sandbox (`allow-scripts` only) with the bridge
 * injected. Remount (key) per page/version: each load gets a fresh channel token.
 */
export function DocFrame(props: DocFrameProps) {
  const { ref, html, page, canPick, anchors, showResolved, activeId, pendingAnchor, pickMode, peers, colorScheme } = props;
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [token] = useState(newChannelToken);
  const [srcdoc] = useState(() => buildSrcdoc(html, { token, page, canPick }));
  const [ready, setReady] = useState(false);
  const queue = useRef<ParentMessage[]>([]);

  const send = (msg: ParentMessage) => {
    const win = iframeRef.current?.contentWindow;
    if (!win || !ready) {
      queue.current.push(msg);
      return;
    }
    // The sandboxed document has an opaque origin, so "*" is the only possible target origin.
    win.postMessage({ __sd: token, type: msg.type, data: msg.data }, "*");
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
    const win = iframeRef.current?.contentWindow;
    const pending = queue.current;
    queue.current = [];
    for (const msg of pending) win?.postMessage({ __sd: token, type: msg.type, data: msg.data }, "*");
  }, [ready, token]);

  // Declarative state → bridge
  useEffect(() => {
    if (ready) send({ type: "setAnchors", data: { anchors, showResolved } });
  }, [ready, anchors, showResolved]);
  useEffect(() => {
    if (ready) send({ type: "setActive", data: { id: activeId } });
  }, [ready, activeId]);
  useEffect(() => {
    if (ready) send({ type: "setPending", data: { anchor: pendingAnchor } });
  }, [ready, pendingAnchor]);
  useEffect(() => {
    if (ready) send({ type: "setPickMode", data: { on: pickMode } });
  }, [ready, pickMode]);
  useEffect(() => {
    if (ready) send({ type: "setPeers", data: { peers } });
  }, [ready, peers]);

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
