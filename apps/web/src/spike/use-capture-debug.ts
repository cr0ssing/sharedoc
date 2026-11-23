/**
 * SPIKE (phase 0 of docs/concept-snapshot-previews.md): the state behind `?debug=capture` on the
 * viewer URL (see capture-diagnostics.tsx).
 */
import { newChannelToken } from "@/bridge/frame-html";
import type { Anchor } from "@sharedoc/shared";
import { useEffect, useRef, useState, type RefObject } from "react";
import type { DocFrameHandle } from "@/viewer/doc-frame";
import type { Captured } from "./run";

const MAX_BYTES = 2 * 1024 * 1024;

export interface Shot {
  key: string;
  url: string | null;
  data: Captured;
  ms: number;
}

export function useCaptureDebug(frame: RefObject<DocFrameHandle | null>, anchor: Anchor | null) {
  const [enabled] = useState(() => new URLSearchParams(location.search).get("debug") === "capture");
  const [shot, setShot] = useState<Shot | null>(null);
  const pending = useRef<{ id: string; key: string; at: number } | null>(null);
  const key =
    enabled && anchor && (anchor.type === "region" || anchor.type === "drawing")
      ? JSON.stringify(anchor)
      : null;

  useEffect(() => {
    if (!key) return;
    // off the gesture: the sketch changes with every stroke
    const timer = setTimeout(() => {
      const id = newChannelToken();
      pending.current = { id, key, at: performance.now() };
      frame.current?.capture(JSON.parse(key) as Anchor, id);
    }, 400);
    return () => clearTimeout(timer);
  }, [key, frame]);

  /** The bridge's answer (untrusted: only the reply to the pending request, a bounded image). */
  const onCaptured = (raw: unknown) => {
    const data = raw as Captured | null;
    const want = pending.current;
    if (!data || typeof data !== "object" || !want || data.id !== want.id) return;
    pending.current = null;
    const usable =
      data.ok === true &&
      data.bytes instanceof ArrayBuffer &&
      data.bytes.byteLength <= MAX_BYTES &&
      /^image\/(jpeg|png)$/.test(String(data.mime));
    setShot((prev) => {
      if (prev?.url) URL.revokeObjectURL(prev.url);
      return {
        key: want.key,
        url: usable ? URL.createObjectURL(new Blob([data.bytes!], { type: String(data.mime) })) : null,
        data,
        ms: Math.round(performance.now() - want.at),
      };
    });
  };

  return { enabled, onCaptured, shot: shot && shot.key === key ? shot : null, anchor: key ? anchor : null };
}
