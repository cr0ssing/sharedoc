// A converter child that answers with nonsense: an "open", then a page that is not one.
import { FRAME, onFrame, send, WEBP } from "./_io.ts";
onFrame((h) => {
  if (h.type === FRAME.job) send(FRAME.open, 0, { pageCount: 1, title: "x" });
  else
    send(
      FRAME.page,
      h.index,
      { width: 100, height: 100, runs: [{ text: 42 }], links: [], image: null },
      WEBP,
    );
});
send(FRAME.ready, 0, {});
