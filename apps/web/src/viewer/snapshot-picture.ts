import { shapesBounds, toPx } from "@/bridge/draw.js";
import { api } from "@/lib/api";
import type { DrawingAnchor, RegionAnchor, Snapshot } from "@sharedoc/shared";
import { useEffect, useState } from "react";
import type { Rect, Size } from "./annotate";
import { miniatureView } from "./miniature";

type AreaAnchor = DrawingAnchor | RegionAnchor;

/** A picture of the page and how it lines up with the anchor (a stored `Snapshot`, or the composer's). */
export interface PictureView {
  url: string;
  /** Size in CSS px of the page. */
  width: number;
  height: number;
  /** Where the anchor's base element is in it (CSS px); null: an attached image, not aligned. */
  base: Rect | null;
}

/** The anchor's bounds in the picture (CSS px), from its own geometry placed on `base`. */
export function anchorBoundsIn(anchor: AreaAnchor, base: Rect): Rect {
  const box = { w: base.w, h: base.h };
  if (anchor.type === "region") {
    const r = anchor.rect;
    return {
      x: base.x + toPx(r.x, box.w),
      y: base.y + toPx(r.y, box.h),
      w: toPx(r.w, box.w),
      h: toPx(r.h, box.h),
    };
  }
  const b = shapesBounds(anchor.shapes, box, 1) ?? { x: 0, y: 0, w: base.w, h: base.h };
  return { x: base.x + b.x, y: base.y + b.y, w: b.w, h: b.h };
}

/** Object URLs of stored pictures (a stored picture never changes: removal takes it away). */
const loaded = new Map<string, Promise<string>>();
const MAX_CACHED = 200;

/**
 * A stored picture (`Snapshot.url`, `CommentImage.url`) as an object URL: null while loading, "failed"
 * when it cannot be had. `version` tells pictures under the same path apart (its creation time).
 */
export function usePicture(docId: string, path: string | null, version = ""): string | null | "failed" {
  const key = path ? `${path}#${version}` : null;
  const [state, setState] = useState<{ key: string; url: string | "failed" } | null>(null);
  useEffect(() => {
    if (!path || !key) return;
    let alive = true;
    let p = loaded.get(key);
    if (!p) {
      p = api.picture(docId, path).then((blob) => {
        if (!/^image\/(jpeg|png|webp)$/.test(blob.type)) throw new Error("not a picture");
        return URL.createObjectURL(blob);
      });
      loaded.set(key, p);
      // a failed load is tried again next time
      p.catch(() => loaded.delete(key));
      if (loaded.size > MAX_CACHED) {
        const oldest = loaded.keys().next().value;
        if (oldest !== undefined && oldest !== key) {
          void loaded.get(oldest)?.then(
            (u) => URL.revokeObjectURL(u),
            () => {},
          );
          loaded.delete(oldest);
        }
      }
    }
    p.then(
      (url) => alive && setState({ key, url }),
      () => alive && setState({ key, url: "failed" }),
    );
    return () => {
      alive = false;
    };
  }, [docId, path, key]);
  return state && state.key === key ? state.url : null;
}

/** A comment's stored snapshot as an object URL (see `usePicture`). */
export function useStoredPicture(docId: string, snapshot: Snapshot | null): string | null | "failed" {
  return usePicture(docId, snapshot?.url ?? null, snapshot?.createdAt ?? "");
}

/** Who made a stored picture, for its tooltip. */
export function snapshotLabel(snapshot: Snapshot): string {
  if (snapshot.source === "viewer")
    return `Picture of the page made later in ${snapshot.by}'s browser (version ${snapshot.version})`;
  return `Picture of the page made in ${snapshot.by}'s browser when commenting (version ${snapshot.version})`;
}

/** Never more than this: a picture is made at up to 2 image px per CSS px. */
const MAX_ZOOM = 2;

/**
 * Like a live miniature's view (`miniatureView`), but a picture is all there is: where that would
 * show past its edges (a tile wider or taller than the picture), the picture is enlarged to cover the
 * tile instead, up to `MAX_ZOOM`, and the window kept on the anchor.
 */
export function pictureView(bounds: Rect, tile: Size, size: Size) {
  const view = miniatureView(bounds, tile, size);
  const cover = Math.max(tile.w / size.w, tile.h / size.h);
  if (view.scale >= cover) return view;
  const scale = Math.min(cover, MAX_ZOOM);
  const w = tile.w / scale;
  const h = tile.h / scale;
  const fit = (center: number, len: number, extent: number) =>
    len >= extent ? (extent - len) / 2 : Math.max(0, Math.min(extent - len, center - len / 2));
  const left = fit(bounds.x + bounds.w / 2, w, size.w);
  const top = fit(bounds.y + bounds.h / 2, h, size.h);
  return { scale, x: -left * scale, y: -top * scale, window: { x: left, y: top, w, h } };
}
