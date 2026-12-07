// A converter child that answers page 1 twice (a duplicate the parent did not ask for).
import { FRAME, onFrame, page, send, WEBP } from "./_io.ts";
onFrame((h) => {
  if (h.type === FRAME.job) return send(FRAME.open, 0, { pageCount: 3, title: "x" });
  send(FRAME.page, h.index, page(), WEBP);
  send(FRAME.page, h.index, page(), WEBP);
});
send(FRAME.ready, 0, {});
