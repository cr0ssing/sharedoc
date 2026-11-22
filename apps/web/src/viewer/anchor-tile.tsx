import { buildFrameHtml, newChannelToken } from "@/bridge/frame-html";
import { BridgeInbox, MAX_MESSAGE_BYTES, messageSize } from "@/bridge/inbox";
import { parseBridgeMessage, type BridgeMessage, type ParentMessage } from "@/bridge/protocol";
import { useElementSize } from "@/hooks/use-element-size";
import { cn } from "@/lib/utils";
import type { DrawingAnchor, PageContent, RegionAnchor } from "@sharedoc/shared";
import { use, useEffect, useEffectEvent, useId, useRef, useState } from "react";
import { describeDrawing, describeRegion, type Rect, type Size } from "./annotate";
import { DrawingThumb } from "./drawing-thumb";
import { miniatureView } from "./miniature";
import { MiniatureBudget, MiniatureContext, useMiniatureSlot, useOnScreen } from "./miniature-env";

type AreaAnchor = DrawingAnchor | RegionAnchor;

/** Ink-only stand-in for a region: its box, in proportion to its element. */
function RegionThumb({ anchor, height }: { anchor: RegionAnchor; height: number }) {
  const box = anchor.box ?? { w: 600, h: 200 };
  const r = anchor.rect;
  const x = (r.x / 10_000) * box.w;
  const y = (r.y / 10_000) * box.h;
  const w = Math.max(2, (r.w / 10_000) * box.w);
  const h = Math.max(2, (r.h / 10_000) * box.h);
  const pad = Math.max(w, h) * 0.25 + 8;
  return (
    <svg
      aria-hidden
      viewBox={`${x - pad} ${y - pad} ${w + 2 * pad} ${h + 2 * pad}`}
      preserveAspectRatio="xMidYMid meet"
      className="block w-full"
      style={{ height }}
      data-testid="region-thumb"
    >
      <rect
        x={x}
        y={y}
        width={w}
        height={h}
        rx={4}
        fill="rgb(250 204 21 / 0.14)"
        stroke="rgb(234 179 8)"
        strokeWidth={Math.max(w, h) / 120 + 1}
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

/**
 * The page itself in a sandboxed frame in thumbnail mode (see `BridgeConfig.thumb`): as isolated as
 * the document frame (opaque origin, `allow-scripts` only, the same CSP, its own channel token). It
 * only ever receives the one anchor; it reports where that anchor is (`thumb`).
 */
function MiniFrame({
  content,
  anchor,
  viewport,
  colorScheme,
  onBounds,
}: {
  content: Pick<PageContent, "html" | "bridgeMarker">;
  anchor: AreaAnchor;
  viewport: Size;
  colorScheme: "light" | "dark";
  onBounds: (rect: Rect | null) => void;
}) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [token] = useState(newChannelToken);
  // Loaded through `src` (no history entry for a freshly created frame), from a `blob:` URL like the
  // document frame's. It stays valid while the frame is mounted: an iframe that React moves in the
  // DOM (the thread list re-sorts) reloads its `src`.
  const [url] = useState(() =>
    URL.createObjectURL(
      new Blob(
        [
          buildFrameHtml(content, {
            token,
            page: anchor.page,
            canPick: false,
            historical: false,
            thumb: true,
          }),
        ],
        { type: "text/html;charset=utf-8" },
      ),
    ),
  );
  const revokeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    // (re)mounted: a revoke scheduled by a previous cleanup (StrictMode) is off
    clearTimeout(revokeTimer.current);
    return () => {
      revokeTimer.current = setTimeout(() => URL.revokeObjectURL(url), 5_000);
    };
  }, [url]);
  /** `load` events of the iframe so far (see the `ready` gate below). */
  const frameLoads = useRef(0);
  /** Bumped by every load of the document (a moved frame reloads): the anchor is sent again. */
  const [loads, setLoads] = useState(0);

  const deliver = useEffectEvent((msg: BridgeMessage) => {
    if (msg.type === "thumb") onBounds(msg.data.rect);
  });
  useEffect(() => {
    const parse = (raw: unknown) =>
      messageSize(raw) > MAX_MESSAGE_BYTES ? null : parseBridgeMessage(raw, token);
    const inbox = new BridgeInbox((m) => deliver(m), parse);
    let readies = 0;
    const listener = (e: MessageEvent) => {
      if (e.source !== ref.current?.contentWindow) return;
      const raw = e.data as { __sd?: unknown; type?: unknown } | null;
      if (!raw || typeof raw !== "object" || raw.__sd !== token) return;
      if (raw.type === "ready") {
        // one per load of the frame (the document can post this too): the initial about:blank and
        // every document load fire `load`, and a document's `ready` comes before its own `load`
        if (readies > frameLoads.current || parse(raw)?.type !== "ready") return;
        readies = readies + 1;
        setLoads((n) => n + 1);
        return;
      }
      inbox.push(raw);
    };
    window.addEventListener("message", listener);
    return () => {
      window.removeEventListener("message", listener);
      inbox.close();
    };
  }, [token]);

  const anchorJson = JSON.stringify(anchor);
  useEffect(() => {
    const win = ref.current?.contentWindow;
    if (loads === 0 || !win) return;
    const msg: ParentMessage = {
      type: "setAnchors",
      data: {
        anchors: [{ id: "mini", anchor: JSON.parse(anchorJson) as AreaAnchor, resolved: false }],
        show: "all",
      },
    };
    win.postMessage({ __sd: token, type: msg.type, data: msg.data }, "*");
  }, [loads, token, anchorJson]);

  return (
    <iframe
      ref={ref}
      src={url}
      onLoad={() => {
        frameLoads.current = frameLoads.current + 1;
      }}
      title=""
      aria-hidden
      tabIndex={-1}
      // no allow-same-origin: an opaque origin, exactly like the document frame
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      className="pointer-events-none block border-0 bg-white dark:bg-transparent"
      style={{ width: viewport.w, height: viewport.h, colorScheme }}
      data-testid="miniature-frame"
    />
  );
}

/** The live miniature over a tile, once it has placed the anchor (mounted only while it has a slot). */
function LiveLayer({
  content,
  anchor,
  tile,
  viewport,
  colorScheme,
}: {
  content: Pick<PageContent, "html" | "bridgeMarker">;
  anchor: AreaAnchor;
  tile: Size;
  viewport: Size;
  colorScheme: "light" | "dark";
}) {
  const [bounds, setBounds] = useState<Rect | null>(null);
  const view = bounds ? miniatureView(bounds, tile, viewport) : null;
  return (
    <span
      inert
      aria-hidden
      className={cn(
        "pointer-events-none absolute inset-0 overflow-hidden bg-white transition-opacity motion-reduce:transition-none dark:bg-surface",
        !view && "opacity-0",
      )}
      data-testid="miniature"
      data-live={view ? "" : undefined}
      data-window={view ? JSON.stringify(view.window) : undefined}
    >
      <span
        className="absolute top-0 left-0 block origin-top-left"
        style={view ? { transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` } : undefined}
      >
        <MiniFrame
          content={content}
          anchor={anchor}
          viewport={viewport}
          colorScheme={colorScheme}
          onBounds={setBounds}
        />
      </span>
    </span>
  );
}

/** Without a workspace (no live miniatures): never grants a slot. */
const NO_BUDGET = new MiniatureBudget(0);

/**
 * A region or drawing with the page behind it: a live miniature of the document scrolled to the
 * anchor, scaled down and cropped to it with some context (see `miniatureView`), mounted only while
 * on screen and within the workspace's budget. Until it has placed the anchor — and when it cannot
 * (old version, outdated thread, no slot) — the ink-only thumbnail shows. The tile's size never
 * changes, so nothing jumps when the miniature takes over.
 */
export function AnchorTile({
  anchor,
  height,
  live = true,
  priority = 0,
  className,
}: {
  anchor: AreaAnchor;
  height: number;
  /** False: never a live miniature (an outdated thread). */
  live?: boolean;
  /** Who gets a slot first: 2 the preview card, 1 the active thread or the composer, 0 the rest. */
  priority?: number;
  className?: string;
}) {
  const env = use(MiniatureContext);
  const key = useId();
  const [el, setEl] = useState<HTMLSpanElement | null>(null);
  const size = useElementSize(el);
  const onScreen = useOnScreen(el);
  const content = env && live ? env.pageContent(anchor.page) : null;
  const wanted = !!env && live && onScreen && size.w > 0 && env.viewport.w > 0;
  const loadPage = env?.loadPage;
  useEffect(() => {
    if (wanted && !content) loadPage?.(anchor.page);
  }, [wanted, content, loadPage, anchor.page]);
  const granted = useMiniatureSlot(env?.budget ?? NO_BUDGET, key, wanted && !!content, priority);
  const label = anchor.type === "drawing" ? describeDrawing(anchor) : describeRegion(anchor);

  return (
    <span
      ref={setEl}
      role="img"
      aria-label={label}
      className={cn(
        "relative block overflow-hidden rounded-md border border-black/10 bg-white shadow-[inset_0_1px_2px_rgb(0_0_0/0.04)] dark:border-white/10 dark:bg-neutral-100",
        className,
      )}
      style={{ height }}
      data-testid="anchor-tile"
    >
      {anchor.type === "drawing" ? (
        <DrawingThumb anchor={anchor} height={height - 2} className="rounded-none border-0 shadow-none" />
      ) : (
        <RegionThumb anchor={anchor} height={height - 2} />
      )}
      {granted && content && env && (
        <LiveLayer
          content={content}
          anchor={anchor}
          tile={{ w: size.w - 2, h: height - 2 }}
          viewport={env.viewport}
          colorScheme={env.colorScheme}
        />
      )}
    </span>
  );
}
