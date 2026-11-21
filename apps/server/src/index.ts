import { startServer } from "./app.ts";
import { loadConfig, loadDotEnv } from "./config.ts";

loadDotEnv();

try {
  const config = loadConfig();
  const running = await startServer(config);
  console.log(`[sharedoc] listening on ${config.host}:${running.port} — public URL ${config.publicUrl}`);
  if (config.auth)
    console.log(`[sharedoc] login providers: ${config.auth.providers.map((p) => p.name).join(", ")}`);
  if (config.trustedProxies)
    console.log(
      `[sharedoc] client addresses from X-Forwarded-For of ${config.trustedProxies.entries.join(", ")}`,
    );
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
