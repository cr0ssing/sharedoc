import { cn } from "@/lib/utils";
import type { DrawingAnchor, RegionAnchor } from "@sharedoc/shared";
import type { Size } from "./annotate";
import { AppInk } from "./app-ink";
import { DrawingThumb } from "./drawing-thumb";
import { anchorBoundsIn, pictureView, type PictureView } from "./snapshot-picture";

type AreaAnchor = DrawingAnchor | RegionAnchor;

/**
 * The picture inside a tile of `tile` px: scaled and cropped around the anchor like a live miniature
 * (`miniatureView`), with the app's own ink on top. An image without `base` is shown whole, with the
 * ink-only thumbnail beside it in a corner (no alignment is guessed).
 */
export function PictureLayer({
  picture,
  anchor,
  tile,
}: {
  picture: PictureView;
  anchor: AreaAnchor;
  tile: Size;
}) {
  const size = { w: picture.width, h: picture.height };
  if (!picture.base) {
    return (
      <span className="absolute inset-0 block bg-white" data-testid="snapshot-picture" data-aligned="false">
        <img alt="" src={picture.url} className="block size-full object-contain" draggable={false} />
        {anchor.type === "drawing" && (
          <span className="absolute right-1 bottom-1 block w-14 rounded border border-black/10 bg-white/90">
            <DrawingThumb anchor={anchor} height={32} className="rounded-none border-0 shadow-none" />
          </span>
        )}
      </span>
    );
  }
  const view = pictureView(anchorBoundsIn(anchor, picture.base), tile, size);
  return (
    <span
      className="absolute inset-0 block overflow-hidden bg-white"
      data-testid="snapshot-picture"
      data-aligned="true"
    >
      <span
        className="absolute top-0 left-0 block origin-top-left"
        style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
      >
        <img
          alt=""
          src={picture.url}
          className="block max-w-none"
          style={{ width: size.w, height: size.h }}
          draggable={false}
        />
        <AppInk anchor={anchor} base={picture.base} viewport={size} />
      </span>
    </span>
  );
}

/** "from v3": the picture shows another version than the one being viewed. */
export function VersionBadge({ version, className }: { version: number; className?: string }) {
  return (
    <span
      className={cn(
        "pointer-events-none absolute top-1 left-1 rounded bg-black/60 px-1 py-px text-[10px] leading-tight font-medium text-white",
        className,
      )}
      data-testid="snapshot-version"
    >
      from v{version}
    </span>
  );
}
