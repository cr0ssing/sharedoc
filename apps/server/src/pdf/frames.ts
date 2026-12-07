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
 * kept: `admit` returns false to stop reading (the caller then kills the writer). Chunks are kept as
 * they arrive until a payload is complete; nothing beyond the admitted length is buffered.
 */
export class FrameReader {
  private chunks: Buffer[] = [];
  private buffered = 0;
  private header: FrameHeader | null = null;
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

  stop(): void {
    this.stopped = true;
    this.chunks = [];
    this.buffered = 0;
  }

  push(chunk: Buffer): void {
    if (this.stopped) return;
    this.chunks.push(chunk);
    this.buffered += chunk.length;
    for (;;) {
      if (this.stopped) return;
      if (!this.header) {
        if (this.buffered < HEADER_BYTES) return;
        const h = readHeader(this.take(HEADER_BYTES));
        if (!this.admit(h)) return this.stop();
        this.header = h;
      }
      const need = this.header.metaLength + this.header.dataLength;
      if (this.buffered < need) return;
      const h = this.header;
      this.header = null;
      const payload = this.take(need);
      this.deliver(h, payload.subarray(0, h.metaLength), payload.subarray(h.metaLength));
    }
  }

  /** The next `n` buffered bytes (n ≤ buffered). */
  private take(n: number): Buffer {
    const all = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks, this.buffered);
    const out = all.subarray(0, n);
    const rest = all.subarray(n);
    this.chunks = rest.length ? [rest] : [];
    this.buffered = rest.length;
    return out;
  }
}
