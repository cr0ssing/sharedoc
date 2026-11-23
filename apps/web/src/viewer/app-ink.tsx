import { drawScale, shapeNodes, toPx } from "@/bridge/draw.js";
import type { DrawingAnchor, RegionAnchor } from "@sharedoc/shared";
import type { Rect, Size } from "./annotate";

type AreaAnchor = DrawingAnchor | RegionAnchor;

/**
 * The app's own rendering of the anchor over the miniature, in the frame's viewport coordinates:
 * the ink with draw.js on a box of the base element's size (exactly as the document draws it), or a
 * region's box. Nothing of it comes from the frame but the base element's position.
 */
export function AppInk({ anchor, base, viewport }: { anchor: AreaAnchor; base: Rect; viewport: Size }) {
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
