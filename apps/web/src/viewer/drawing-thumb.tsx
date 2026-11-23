import { shapeNodes, shapesBounds } from "@/bridge/draw.js";
import { cn } from "@/lib/utils";
import type { DrawingAnchor } from "@sharedoc/shared";
import { describeDrawing } from "./annotate";

/** Thumbnails are about this wide in cards and previews (to keep strokes legible when scaled down). */
const TYPICAL_WIDTH = 280;

/**
 * Stroke / label scale for a sketch of `w`×`h` px shown in a `height`-px thumbnail: shrinking makes
 * ink thin, so widths grow to stay roughly 0.9× their original on screen (within 1..4).
 */
function inkScale(w: number, h: number, height: number, width: number) {
  const s = Math.min(width / Math.max(w, 1), height / Math.max(h, 1));
  // tiny thumbnails (the Post button) may thicken more: legibility over fidelity
  return Math.max(1, Math.min(width < 100 ? 8 : 4, 0.9 / Math.max(s, 0.01)));
}

/**
 * A drawing anchor as a small picture, drawn by draw.js exactly as the document draws it. The ink
 * sits on a light "paper" tile in both themes so every palette colour (black included) stays legible.
 */
export function DrawingThumb({
  anchor,
  height = 84,
  width = TYPICAL_WIDTH,
  className,
}: {
  anchor: DrawingAnchor;
  /** Height of the thumbnail in px. */
  height?: number;
  /** About how wide it is shown (px), so small thumbnails get thicker strokes. */
  width?: number;
  className?: string;
}) {
  const box = anchor.box;
  const first = shapesBounds(anchor.shapes, box, 1);
  const scale = first ? inkScale(first.w, first.h, height, width) : 1;
  const bounds = shapesBounds(anchor.shapes, box, scale) ?? { x: 0, y: 0, w: box.w, h: box.h };
  const pad = Math.max(4, Math.max(bounds.w, bounds.h) * 0.06);
  // keep very flat or very thin sketches from turning into a sliver
  const w = Math.max(bounds.w + 2 * pad, (bounds.h + 2 * pad) * 0.6);
  const h = Math.max(bounds.h + 2 * pad, (bounds.w + 2 * pad) / 6);
  const x = bounds.x + bounds.w / 2 - w / 2;
  const y = bounds.y + bounds.h / 2 - h / 2;
  const label = describeDrawing(anchor);
  return (
    <span
      className={cn(
        "block overflow-hidden rounded-md border border-black/10 bg-white shadow-[inset_0_1px_2px_rgb(0_0_0/0.04)] dark:border-white/10 dark:bg-neutral-100",
        className,
      )}
      data-testid="drawing-thumb"
    >
      <svg
        role="img"
        aria-label={label}
        viewBox={`${x} ${y} ${w} ${h}`}
        preserveAspectRatio="xMidYMid meet"
        className="block w-full"
        style={{ height }}
      >
        <title>{label}</title>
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
      </svg>
    </span>
  );
}
