import { startServer } from "./app.ts";
import { loadConfig, loadDotEnv } from "./config.ts";

loadDotEnv();
const config = loadConfig();

try {
  const running = await startServer(config);
  console.log(`[sharedoc] listening on ${config.host}:${running.port} — public URL ${config.publicUrl}`);
  let closing = false;
  const shutdown = (signal: string) => {
    if (closing) return;
    closing = true;
    console.log(`[sharedoc] ${signal} received, shutting down`);
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    void running.close().then(() => process.exit(0));
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
} catch (err) {
  console.error("[sharedoc] failed to start:", (err as Error).message);
  process.exit(1);
}
