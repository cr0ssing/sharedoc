/**
 * Wire format between the converter (convert.ts, the parent) and its child (child.ts): length-prefixed
 * frames on plain pipes, parent → child on the child's stdin, child → parent on its fd 3. Not Node's IPC
 * channel: there the parent deserialises a whole message before it can look at its size, here it reads
 * a fixed header first and decides (type, page index, declared lengths against its caps) before it
 * buffers a byte of the payload.
 *
 * A frame: a 13-byte header — type (u8), index (u32 BE), meta length (u32 BE), data length (u32 BE) —
 * then `meta` (UTF-8 JSON) and `data` (raw bytes).
 *
 *   child → parent: READY once loaded; OPEN {pageCount, title} after JOB; PAGE (index i, meta: size,
 *                   runs, links, picture size; data: the picture's WebP bytes) after each NEXT;
 *                   ERROR {code, message} instead of either.
 *   parent → child: JOB (meta: options; data: the PDF), NEXT (index i, meta: {budget}).
 */
export const FRAME = {
  ready: 1,
  open: 2,
  page: 3,
  error: 4,
  job: 16,
  next: 17,
} as const;

export const HEADER_BYTES = 13;

/** Exit status of a child that ran out of memory and could not say so. */
export const OUT_OF_MEMORY_EXIT = 86;

/**
 * What a refused allocation looks like from MuPDF (WASM `malloc`), V8, glib (a thread whose stack
 * cannot be mapped) and libvips. Seen while calibrating the data limit (ARCHITECTURE.md).
 */
export const OUT_OF_MEMORY =
  /malloc \(\d+ bytes\) failed|out of memory|allocation failed|failed to allocate|cannot allocate|bad_alloc|unable to allocate|wbuffer_write: write failed|Error creating thread/i;

/** One frame as buffers (header + meta + data), ready to write. */
export function encodeFrame(type: number, index: number, meta: unknown, data?: Uint8Array): Buffer[] {
  const json = Buffer.from(JSON.stringify(meta ?? null), "utf8");
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt8(type, 0);
  header.writeUInt32BE(index, 1);
  header.writeUInt32BE(json.length, 5);
  header.writeUInt32BE(data?.byteLength ?? 0, 9);
  return data?.byteLength
    ? [header, json, Buffer.from(data.buffer, data.byteOffset, data.byteLength)]
    : [header, json];
}

const EMPTY = Buffer.alloc(0);

export interface FrameHeader {
  type: number;
  index: number;
  metaLength: number;
  dataLength: number;
}

export function readHeader(buf: Buffer): FrameHeader {
  return {
    type: buf.readUInt8(0),
    index: buf.readUInt32BE(1),
    metaLength: buf.readUInt32BE(5),
    dataLength: buf.readUInt32BE(9),
  };
}

/**
 * Splits a byte stream into frames, asking `admit` about each header before any of its payload is
 * kept: `admit` returns false to stop reading (the caller then kills the writer). An admitted frame's
 * `meta` and `data` are copied into two buffers of exactly the declared lengths, so the reader never
 * holds more than one header and one admitted payload, however the stream is cut into chunks, and
 * whoever keeps `data` (a page's picture) keeps those bytes only, not the frame's `meta` or a
 * neighbour's bytes.
 */
export class FrameReader {
  private readonly head = Buffer.alloc(HEADER_BYTES);
  private headFilled = 0;
  private header: FrameHeader | null = null;
  private meta = EMPTY;
  private data = EMPTY;
  /** Payload bytes of the current frame copied so far (`meta` first, then `data`). */
  private filled = 0;
  private stopped = false;
  private readonly admit: (h: FrameHeader) => boolean;
  private readonly deliver: (h: FrameHeader, meta: Buffer, data: Buffer) => void;

  constructor(
    admit: (h: FrameHeader) => boolean,
    deliver: (h: FrameHeader, meta: Buffer, data: Buffer) => void,
  ) {
    this.admit = admit;
    this.deliver = deliver;
  }

  /** Bytes held of a frame that is not complete yet. */
  get buffered(): number {
    return this.headFilled + this.filled;
  }

  stop(): void {
    this.stopped = true;
    this.header = null;
    this.meta = this.data = EMPTY;
    this.headFilled = this.filled = 0;
  }

  push(chunk: Buffer): void {
    let at = 0;
    while (!this.stopped) {
      if (!this.header) {
        if (at === chunk.length) return;
        const n = Math.min(HEADER_BYTES - this.headFilled, chunk.length - at);
        chunk.copy(this.head, this.headFilled, at, at + n);
        this.headFilled += n;
        at += n;
        if (this.headFilled < HEADER_BYTES) return;
        this.headFilled = 0;
        const h = readHeader(this.head);
        if (!this.admit(h)) return this.stop();
        // unpooled: a kept picture must not pin a shared slab either
        this.meta = Buffer.allocUnsafeSlow(h.metaLength);
        this.data = Buffer.allocUnsafeSlow(h.dataLength);
        this.filled = 0;
        this.header = h;
      }
      const h = this.header;
      const need = h.metaLength + h.dataLength;
      while (this.filled < need && at < chunk.length) {
        const inMeta = this.filled < h.metaLength;
        const target = inMeta ? this.meta : this.data;
        const offset = inMeta ? this.filled : this.filled - h.metaLength;
        const n = Math.min(target.length - offset, chunk.length - at);
        chunk.copy(target, offset, at, at + n);
        this.filled += n;
        at += n;
      }
      if (this.filled < need) return;
      const { meta, data } = this;
      this.header = null;
      this.meta = this.data = EMPTY;
      this.filled = 0;
      this.deliver(h, meta, data);
    }
  }
}
