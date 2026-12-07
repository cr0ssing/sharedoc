// A converter child that sends pages nobody asked for, with more links than allowed.
process.on("message", (m: { type?: string }) => {
  if (m?.type !== "job") return;
  process.send!({ type: "open", pageCount: 1, title: "x" });
  const links = Array.from({ length: 10_000 }, () => ({
    x: 1,
    y: 1,
    w: 1,
    h: 1,
    href: "https://example.com/",
  }));
  process.send!({
    type: "page",
    width: 100,
    height: 100,
    runs: [],
    links,
    image: { data: new Uint8Array(4), width: 1, height: 1 },
  });
});
