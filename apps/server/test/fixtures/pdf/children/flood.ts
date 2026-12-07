// A converter child that sends pages nobody asked for, with more links than allowed.
import { FRAME, onFrame, page, send, WEBP } from "./_io.ts";
onFrame((h) => {
  if (h.type !== FRAME.job) return;
  send(FRAME.open, 0, { pageCount: 1, title: "x" });
  const links = Array.from({ length: 10_000 }, () => ({
    x: 1,
    y: 1,
    w: 1,
    h: 1,
    href: "https://example.com/",
  }));
  send(FRAME.page, 0, page(links), WEBP);
});
send(FRAME.ready, 0, {});
