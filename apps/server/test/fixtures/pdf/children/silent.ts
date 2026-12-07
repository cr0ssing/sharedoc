// A converter child that never answers.
process.on("message", () => {});
setInterval(() => {}, 1000);
