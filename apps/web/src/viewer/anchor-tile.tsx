import { buildFrameHtml, newChannelToken } from "@/bridge/frame-html";
import { BridgeInbox, MAX_MESSAGE_BYTES, messageSize } from "@/bridge/inbox";
import { parseBridgeMessage, type BridgeMessage, type ParentMessage } from "@/bridge/protocol";
import { useElementSize } from "@/hooks/use-element-size";
import { cn } from "@/lib/utils";
import type { DrawingAnchor, PageContent, RegionAnchor } from "@sharedoc/shared";
import { use, useEffect, useEffectEvent, useId, useRef, useState } from "react";
import { describeDrawing, describeRegion, type Rect, type Size } from "./annotate";
import { DrawingThumb } from "./drawing-thumb";
import { drawScale, shapeNodes, toPx } from "@/bridge/draw.js";
import { inkRegion, miniatureView } from "./miniature";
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

/** Where the miniature frame says the anchor (`rect`) and its base element (`base`) are. */
interface Placement {
  rect: Rect;
  base: Rect;
}

/** A miniature that has neither said `ready` nor placed its anchor this long after it should: give up. */
export const MINIATURE_GIVE_UP_MS = 6_000;

/**
 * The page in a sandboxed frame in thumbnail mode (see `BridgeConfig.thumb`): as isolated as the
 * document frame (opaque origin, `allow-scripts` only, the same CSP, its own channel token). It only
 * lays out the page: it is told a region (never shapes) and reports where it and its base element
 * are; it draws nothing of ours.
 *
 * Every `load` of the iframe is a new document instance (a frame that React moves in the DOM
 * reloads; a document can navigate its own frame away): nothing is sent to an instance before it
 * said `ready`, and its placement is reset.
 */
function MiniFrame({
  content,
  region,
  viewport,
  colorScheme,
  onPlace,
  onGiveUp,
}: {
  content: Pick<PageContent, "html" | "bridgeMarker">;
  region: RegionAnchor;
  viewport: Size;
  colorScheme: "light" | "dark";
  onPlace: (p: Placement | null) => void;
  onGiveUp: () => void;
}) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [token] = useState(newChannelToken);
  /** The current document instance said `ready` (bumped per handshake: the region is sent again). */
  const [handshakes, setHandshakes] = useState(0);
  const confirmed = useRef(false);
  const placed = useRef(false);
  const giveUpTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  /**
   * Give up unless placed by an absolute deadline: started when the miniature gets its slot (mount)
   * or loses its placement; nothing the frame sends can extend it.
   */
  const startDeadline = useEffectEvent(() => {
    if (giveUpTimer.current !== undefined) return;
    giveUpTimer.current = setTimeout(() => {
      giveUpTimer.current = undefined;
      if (!placed.current) onGiveUp();
    }, MINIATURE_GIVE_UP_MS);
  });
  const place = useEffectEvent((p: Placement | null) => {
    const was = placed.current;
    placed.current = !!p;
    if (p) {
      clearTimeout(giveUpTimer.current);
      giveUpTimer.current = undefined;
    } else if (was) startDeadline();
    onPlace(p);
  });

  const handle = useEffectEvent((msg: BridgeMessage) => {
    if (msg.type === "ready") {
      confirmed.current = true;
      setHandshakes((n) => n + 1);
    } else if (msg.type === "thumb" && confirmed.current) {
      // Only the base element's box and what is visible are taken from the frame: the anchor's
      // bounds follow from the app's own region on that base, clipped to the visible part reported.
      const base = msg.data.rect ? msg.data.base : null;
      const seen = msg.data.rect;
      if (!base || !seen || !(base.w > 0) || !(base.h > 0)) return place(null);
      const own = {
        x: base.x + toPx(region.rect.x, base.w),
        y: base.y + toPx(region.rect.y, base.h),
        w: toPx(region.rect.w, base.w),
        h: toPx(region.rect.h, base.h),
      };
      const x0 = Math.max(own.x, seen.x);
      const y0 = Math.max(own.y, seen.y);
      const x1 = Math.min(own.x + own.w, seen.x + seen.w);
      const y1 = Math.min(own.y + own.h, seen.y + seen.h);
      place(x1 > x0 && y1 > y0 ? { base, rect: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } } : null);
    }
  });

  // The document: a blob: URL allocated and revoked with the mounted frame, loaded through `src` (a
  // moved frame reloads it, so it stays valid while mounted). Every load is a new document instance:
  // unconfirmed until it says `ready`, its placement unknown, and nothing queued from the previous
  // instance is delivered (a fresh inbox).
  const page = region.page;
  useEffect(() => {
    const iframe = ref.current;
    if (!iframe) return;
    const html = buildFrameHtml(content, { token, page, canPick: false, historical: false, thumb: true });
    const url = URL.createObjectURL(new Blob([html], { type: "text/html;charset=utf-8" }));
    const parse = (raw: unknown) =>
      messageSize(raw) > MAX_MESSAGE_BYTES ? null : parseBridgeMessage(raw, token);
    const newInbox = () => new BridgeInbox((m) => handle(m), parse, undefined, true);
    let inbox = newInbox();
    const listener = (e: MessageEvent) => {
      if (e.source !== iframe.contentWindow) return;
      const raw = e.data as { __sd?: unknown; type?: unknown } | null;
      if (!raw || typeof raw !== "object" || raw.__sd !== token) return;
      // a miniature can only legitimately send these two
      if (raw.type !== "ready" && raw.type !== "thumb") return;
      inbox.push(raw);
    };
    const onLoad = () => {
      inbox.close();
      inbox = newInbox();
      confirmed.current = false;
      place(null);
    };
    window.addEventListener("message", listener);
    iframe.addEventListener("load", onLoad);
    iframe.src = url;
    startDeadline();
    return () => {
      window.removeEventListener("message", listener);
      iframe.removeEventListener("load", onLoad);
      inbox.close();
      clearTimeout(giveUpTimer.current);
      giveUpTimer.current = undefined;
      URL.revokeObjectURL(url);
    };
  }, [content, token, page]);

  const regionJson = JSON.stringify(region);
  useEffect(() => {
    const win = ref.current?.contentWindow;
    if (handshakes === 0 || !confirmed.current || !win) return;
    const msg: ParentMessage = {
      type: "setAnchors",
      data: {
        anchors: [{ id: "mini", anchor: JSON.parse(regionJson) as RegionAnchor, resolved: false }],
        show: "all",
      },
    };
    win.postMessage({ __sd: token, type: msg.type, data: msg.data }, "*");
  }, [handshakes, token, regionJson]);

  return (
    <iframe
      ref={ref}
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

/**
 * The app's own rendering of the anchor over the miniature, in the frame's viewport coordinates:
 * the ink with draw.js on a box of the base element's size (exactly as the document draws it), or a
 * region's box. Nothing of it comes from the frame but the base element's position.
 */
function AppInk({ anchor, base, viewport }: { anchor: AreaAnchor; base: Rect; viewport: Size }) {
  const box = { w: base.w, h: base.h };
  if (anchor.type === "region") {
    const r = anchor.rect;
    return (
      <svg
        aria-hidden
        className="absolute top-0 left-0"
        width={viewport.w}
        height={viewport.h}
        data-testid="miniature-ink"
      >
        <rect
          x={base.x + toPx(r.x, box.w)}
          y={base.y + toPx(r.y, box.h)}
          width={toPx(r.w, box.w)}
          height={toPx(r.h, box.h)}
          rx={5}
          fill="rgb(250 204 21 / 0.12)"
          stroke="rgb(234 179 8 / 0.9)"
          strokeWidth={1.5}
        />
      </svg>
    );
  }
  const scale = drawScale(anchor.box, box);
  return (
    <svg
      aria-hidden
      className="absolute top-0 left-0 overflow-visible"
      width={viewport.w}
      height={viewport.h}
      data-testid="miniature-ink"
    >
      <g transform={`translate(${base.x} ${base.y})`}>
        {anchor.shapes.flatMap((shape, i) =>
          shapeNodes(shape, box, scale).map((n, j) =>
            n.type === "path" ? (
              <path
                // shapes have no ids; their order is their identity within one drawing
                key={`${i}.${j}`}
                d={n.d}
                stroke={n.stroke}
                strokeWidth={n.strokeWidth}
                fill={n.fill}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            ) : (
              <text
                key={`${i}.${j}`}
                x={n.x}
                y={n.y}
                fill={n.fill}
                fontSize={n.fontSize}
                fontWeight={600}
                fontFamily="ui-sans-serif, system-ui, sans-serif"
              >
                {n.text}
              </text>
            ),
          ),
        )}
      </g>
    </svg>
  );
}

/** The live miniature over a tile, once placed (mounted only while it has a slot). */
function LiveLayer({
  content,
  anchor,
  tile,
  viewport,
  colorScheme,
  onGiveUp,
}: {
  content: Pick<PageContent, "html" | "bridgeMarker">;
  anchor: AreaAnchor;
  tile: Size;
  viewport: Size;
  colorScheme: "light" | "dark";
  onGiveUp: () => void;
}) {
  const [placement, setPlacement] = useState<Placement | null>(null);
  const view = placement ? miniatureView(placement.rect, tile, viewport) : null;
  const region = inkRegion(anchor);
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
          region={region}
          viewport={viewport}
          colorScheme={colorScheme}
          onPlace={setPlacement}
          onGiveUp={onGiveUp}
        />
        {placement && <AppInk anchor={anchor} base={placement.base} viewport={viewport} />}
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
  /** The miniature for this anchor gave up (no `ready` or no bounds in time): the fallback stays. */
  const [gaveUpOn, setGaveUpOn] = useState<string | null>(null);
  const regionKey = JSON.stringify(inkRegion(anchor));
  const gaveUp = gaveUpOn === regionKey;
  const granted = useMiniatureSlot(env?.budget ?? NO_BUDGET, key, wanted && !!content && !gaveUp, priority);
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
      data-state={
        !env || !live
          ? "ink-only"
          : gaveUp
            ? "gave-up"
            : granted
              ? "granted"
              : wanted
                ? content
                  ? "waiting-slot"
                  : "loading-page"
                : "off-screen"
      }
    >
      {anchor.type === "drawing" ? (
        <DrawingThumb anchor={anchor} height={height - 2} className="rounded-none border-0 shadow-none" />
      ) : (
        <RegionThumb anchor={anchor} height={height - 2} />
      )}
      {granted && content && env && (
        <LiveLayer
          key={anchor.page}
          content={content}
          onGiveUp={() => setGaveUpOn(regionKey)}
          anchor={anchor}
          tile={{ w: size.w - 2, h: height - 2 }}
          viewport={env.viewport}
          colorScheme={env.colorScheme}
        />
      )}
    </span>
  );
}
