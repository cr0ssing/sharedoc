// Frame I/O for the misbehaving test children (the protocol of src/pdf/frames.ts, without checks).
import { Socket } from "node:net";
import { encodeFrame, FRAME, FrameReader, type FrameHeader } from "../../../../src/pdf/frames.ts";

export { FRAME };
export const out = new Socket({ fd: 3, readable: false, writable: true });
out.on("error", () => process.exit(0));
export function send(type: number, index: number, meta: unknown, data?: Uint8Array): void {
  for (const b of encodeFrame(type, index, meta, data)) out.write(b);
}
/** Raw bytes on the result pipe (headers that lie). */
export function sendRaw(buf: Buffer): void {
  out.write(buf);
}
export function onFrame(fn: (h: FrameHeader, meta: unknown) => void): void {
  const reader = new FrameReader(
    () => true,
    (h, meta) => fn(h, JSON.parse(meta.toString("utf8"))),
  );
  process.stdin.on("data", (c: Buffer) => reader.push(c));
  process.stdin.on("end", () => process.exit(0));
}
/** A small valid WebP (1 × 1 px). */
export const WEBP = Buffer.from("UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAQAcJaQAA3AA/v3AgAA=", "base64");
export const page = (links: unknown[] = []) => ({
  width: 100,
  height: 100,
  runs: [],
  links,
  image: { width: 1, height: 1 },
});
