// A converter child that dies as soon as it gets the job.
process.on("message", () => process.exit(3));
