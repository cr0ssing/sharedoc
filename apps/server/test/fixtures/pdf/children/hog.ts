// A converter child that starts, then allocates until the kernel refuses (native buffers, then WASM
// memory), the way MuPDF's heap grows on a page that needs too much.
import { FRAME, onFrame, send } from "./_io.ts";
onFrame(() => {
  const keep: unknown[] = [];
  for (;;) keep.push(Buffer.alloc(64 * 1024 * 1024, 1));
});
send(FRAME.ready, 0, {});
