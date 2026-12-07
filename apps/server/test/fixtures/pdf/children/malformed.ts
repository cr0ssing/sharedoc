// A converter child that answers with nonsense: an "open", then a page that is not one.
process.on("message", (m: { type?: string }) => {
  if (m?.type === "job") process.send!({ type: "open", pageCount: 1, title: "x" });
  else process.send!({ type: "page", width: 100, height: 100, runs: [{ text: 42 }], links: [], image: null });
});
