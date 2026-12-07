// A converter child that starts, then burns CPU without ever returning to its event loop (stuck in
// synchronous code, like MuPDF on a hostile file): only the kernel's CPU limit or a kill ends it.
import { FRAME, onFrame, send } from "./_io.ts";
onFrame(() => {
  for (;;);
});
send(FRAME.ready, 0, {});
