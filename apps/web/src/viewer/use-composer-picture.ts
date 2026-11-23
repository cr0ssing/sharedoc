/**
 * The picture of the page that goes with a new region or drawing comment (its snapshot,
 * docs/concept-snapshot-previews.md, S1): captured by the document frame while the comment is being
 * written. The author sees it in the composer and can remove it; removing it posts the comment as
 * `declined`. (Images of the author's own are attachments of any comment: see `useAttachments`.)
 *
 * The frame's answer is untrusted (the document's scripts share its realm): only the answer to the
 * pending request counts, its size and type are checked, and it must decode as an image before it is
 * shown. The server checks and re-encodes it again. A picture is attached only to the anchor it was
 * made for: a sketch that changed since gets a new one.
 */
import { newChannelToken } from "@/bridge/frame-html";
import {
  LIMITS,
  type Anchor,
  type DrawingAnchor,
  type RegionAnchor,
  type SnapshotMeta,
} from "@sharedoc/shared";
import { useEffect, useEffectEvent, useRef, useState, type RefObject } from "react";
import type { Rect } from "./annotate";
import type { DocFrameHandle } from "./doc-frame";
import type { PictureView } from "./snapshot-picture";

type AreaAnchor = DrawingAnchor | RegionAnchor;

/** After the anchor last changed (a sketch grows stroke by stroke). */
const CAPTURE_DELAY_MS = 400;
/** A frame that has not answered by then is not going to. */
const CAPTURE_TIMEOUT_MS = 8_000;
/** Posting waits this long for a capture in flight before it goes without a picture. */
const POST_WAIT_MS = 1_500;

export interface ComposerPicture extends PictureView {
  /** The anchor (JSON) it was made for. */
  anchorKey: string;
  blob: Blob;
  scale: number;
  scheme: "light" | "dark" | null;
}

/** What goes with a post: the picture, `declined` (removed by the author), or nothing. */
export type PostPicture = { blob: Blob; meta: SnapshotMeta } | "declined" | null;

export interface ComposerPictureState {
  /** The picture for the current anchor (null while capturing, after a refusal, or when removed). */
  picture: ComposerPicture | null;
  capturing: boolean;
  /** The author removed the picture: the comment is posted without one, for good. */
  removed: boolean;
  remove(): void;
  restore(): void;
  /** The frame's `captured` answers. */
  onCaptured(raw: unknown): void;
  /** What to post with `anchor` (waits briefly for a capture of exactly this anchor). */
  forPost(anchor: Anchor | null): Promise<PostPicture>;
}

export function isArea(anchor: Anchor | null | undefined): anchor is AreaAnchor {
  return anchor?.type === "region" || anchor?.type === "drawing";
}

function finite(n: unknown, min: number, max: number): n is number {
  return typeof n === "number" && Number.isFinite(n) && n >= min && n <= max;
}

function rectOf(r: unknown): Rect | null {
  const o = r as Partial<Rect> | null;
  return o &&
    finite(o.x, -100_000, 100_000) &&
    finite(o.y, -100_000, 100_000) &&
    finite(o.w, 0, 100_000) &&
    finite(o.h, 0, 100_000)
    ? { x: o.x, y: o.y, w: o.w, h: o.h }
    : null;
}

/** Decodes `blob` as an image (or fails): what the frame sent must at least be a picture. */
async function decodes(blob: Blob): Promise<{ w: number; h: number } | null> {
  try {
    const bmp = await createImageBitmap(blob);
    const size = { w: bmp.width, h: bmp.height };
    bmp.close();
    return size.w > 0 && size.h > 0 ? size : null;
  } catch {
    return null;
  }
}

/**
 * `session`: what the composer is about (a region's anchor, or `sketch:<page>` for the unsent sketch,
 * whose anchor changes with every stroke); a new session forgets a removal. `anchor`: the
 * area the picture is of right now.
 */
export function useComposerPicture(
  frame: RefObject<DocFrameHandle | null>,
  session: string | null,
  anchor: AreaAnchor | null,
): ComposerPictureState {
  const anchorKey = anchor ? JSON.stringify(anchor) : null;
  const [captured, setCaptured] = useState<ComposerPicture | null>(null);
  const [removedIn, setRemovedIn] = useState<string | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const pending = useRef<{
    id: string;
    key: string;
    waiters: ((picture: ComposerPicture | null) => void)[];
  } | null>(null);

  const release = (p: ComposerPicture | null) => {
    if (p) URL.revokeObjectURL(p.url);
  };

  const request = (key: string) => {
    const id = newChannelToken();
    pending.current?.waiters.forEach((w) => w(null));
    pending.current = { id, key, waiters: [] };
    setPendingKey(key);
    frame.current?.capture(JSON.parse(key) as Anchor, id);
    setTimeout(() => {
      if (pending.current?.id !== id) return;
      pending.current.waiters.forEach((w) => w(null));
      pending.current = null;
      setPendingKey(null);
    }, CAPTURE_TIMEOUT_MS);
  };
  const requestNow = useEffectEvent(request);

  // a picture of the area, once the anchor has stopped changing for a moment
  useEffect(() => {
    if (!anchorKey) return;
    const t = setTimeout(() => requestNow(anchorKey), CAPTURE_DELAY_MS);
    return () => clearTimeout(t);
  }, [anchorKey]);

  // a removal belongs to its session: a new session starts clean (see below)
  useEffect(() => () => release(captured), [captured]);

  const accept = async (raw: unknown) => {
    const want = pending.current;
    const d = raw as Record<string, unknown> | null;
    if (!want || !d || typeof d !== "object" || d.id !== want.id) return;
    pending.current = null;
    setPendingKey(null);
    const done = (picture: ComposerPicture | null = null) => want.waiters.forEach((w) => w(picture));
    const bytes = d.bytes;
    const mime = d.mime;
    const scale = d.scale;
    const base = rectOf(d.base);
    if (
      d.ok !== true ||
      !(bytes instanceof ArrayBuffer) ||
      bytes.byteLength === 0 ||
      bytes.byteLength > LIMITS.maxSnapshotUploadBytes ||
      (mime !== "image/jpeg" && mime !== "image/png") ||
      !finite(scale, 0.25, 4) ||
      !base
    )
      return done();
    const blob = new Blob([bytes], { type: mime });
    const size = await decodes(blob);
    if (!size || size.w > LIMITS.maxSnapshotSide || size.h > LIMITS.maxSnapshotSide) return done();
    // the bridge reports `base` in picture px
    const k = 1 / scale;
    const picture: ComposerPicture = {
      anchorKey: want.key,
      blob,
      url: URL.createObjectURL(blob),
      width: size.w * k,
      height: size.h * k,
      base: { x: base.x * k, y: base.y * k, w: base.w * k, h: base.h * k },
      scale,
      scheme: document.documentElement.classList.contains("dark") ? "dark" : "light",
    };
    setCaptured((prev) => {
      release(prev);
      return picture;
    });
    done(picture);
  };

  const current = captured && captured.anchorKey === anchorKey ? captured : null;
  const removed = session !== null && removedIn === session;

  return {
    picture: removed ? null : current,
    capturing: !removed && pendingKey !== null && pendingKey === anchorKey,
    removed,
    remove: () => session && setRemovedIn(session),
    restore: () => setRemovedIn(null),
    onCaptured: (raw) => void accept(raw),
    async forPost(target: Anchor | null) {
      if (!isArea(target)) return null;
      if (removed) return "declined";
      const meta = (p: ComposerPicture): SnapshotMeta => ({
        source: "author",
        scale: p.scale,
        base: p.base ?? { x: 0, y: 0, w: 0, h: 0 },
        ...(p.scheme ? { scheme: p.scheme } : {}),
      });
      const key = JSON.stringify(target);
      if (captured?.anchorKey === key) return { blob: captured.blob, meta: meta(captured) };
      // not captured yet: ask now (or wait for the request in flight), briefly
      if (pending.current?.key !== key) request(key);
      const inFlight = pending.current;
      if (!inFlight) return null;
      const got = await new Promise<ComposerPicture | null>((resolve) => {
        const t = setTimeout(() => resolve(null), POST_WAIT_MS);
        inFlight.waiters.push((picture) => {
          clearTimeout(t);
          resolve(picture);
        });
      });
      return got && got.anchorKey === key ? { blob: got.blob, meta: meta(got) } : null;
    },
  };
}
