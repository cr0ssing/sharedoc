// Converter children whose first page header lies (liar-*.ts pick how): more meta or data than any
// page may carry, an unknown frame type, another page than the one asked for. Then a trickle of
// bytes: a parent that waited for the declared payload would wait (and buffer) forever.
import { FRAME, onFrame, send, sendRaw } from "./_io.ts";
export function liar(what: "meta" | "data" | "type" | "order"): void {
  onFrame((h) => {
    if (h.type === FRAME.job) return send(FRAME.open, 0, { pageCount: 2, title: "x" });
    const header = Buffer.alloc(13);
    header.writeUInt8(what === "type" ? 99 : FRAME.page, 0);
    header.writeUInt32BE(what === "order" ? h.index + 1 : h.index, 1);
    header.writeUInt32BE(what === "meta" ? 2_000_000_000 : 2, 5);
    header.writeUInt32BE(what === "data" ? 2_000_000_000 : 0, 9);
    sendRaw(header);
    // the payload would follow; a parent that waited for it would wait forever
    setInterval(() => sendRaw(Buffer.from("{}")), 50);
  });
  send(FRAME.ready, 0, {});
}
