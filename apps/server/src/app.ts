/** Wires config + services into the Hono app, the node HTTP server and the WebSocket hub. */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { HEADERS, WS_CLOSE, type AboutResponse, type ApiError } from "@sharedoc/shared";
import { RateLimitedError, RateLimiter, checkAccess, isAllowedOrigin } from "./access.ts";
import { llmsTxt, skillMd } from "./agentDocs.ts";
import { requestClientAddress } from "./clientip.ts";
import type { Config } from "./config.ts";
import { connect, createDbProbe, migrate } from "./db.ts";
import { getDoc } from "./docs.ts";
import { HttpError } from "./errors.ts";
import { createHealth } from "./health.ts";
import type { AppEnv } from "./http.ts";
import { DOC_ID_RE } from "./ids.ts";
import { RoomHub, type UpgradeDecision, type WsLimits } from "./realtime.ts";
import { commentRoutes } from "./routes/comments.ts";
import { docRoutes } from "./routes/docs.ts";
import { rawRoutes } from "./routes/raw.ts";
import { SHELL_HEADERS, staticHandler } from "./routes/static.ts";
import { webhookRoutes } from "./routes/webhooks.ts";
import type { Services } from "./services.ts";
import { createStorage } from "./storage.ts";
import { startSweeper } from "./sweeper.ts";
import { WebhookDispatcher } from "./webhooks.ts";

export const JSON_BODY_LIMIT = 6 * 1024 * 1024;

export function buildApp(services: Services): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use("*", async (c, next) => {
    c.set("services", services);
    await next();
  });

  app.use(
    "/api/*",
    cors({
      origin: "*",
      credentials: false,
      allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowHeaders: ["content-type", HEADERS.editToken, HEADERS.password, HEADERS.accessToken],
      exposeHeaders: ["x-sharedoc-version"],
      maxAge: 600,
    }),
  );
  app.use(
    "/api/*",
    bodyLimit({
      maxSize: JSON_BODY_LIMIT,
      onError: () => {
        throw new HttpError(413, "too-large", `Request body exceeds ${JSON_BODY_LIMIT} bytes`);
      },
    }),
  );

  // Access depends on cookies/headers and protection can change at any time: never cache API answers.
  app.use("/api/*", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
  });

  // Readiness: Postgres, S3 and the web app; liveness: the process answers (see health.ts).
  app.get("/api/health", async (c) => {
    const report = await services.health.check();
    return c.json(report, report.ok ? 200 : 503);
  });
  app.get("/api/health/live", (c) => c.json({ ok: true as const }));
  // The operator for the Impressum and privacy policy pages, and where the source code is.
  app.get("/api/about", (c) => {
    const { imprint, sourceUrl, auth } = services.config;
    return c.json({
      imprint,
      sourceUrl,
      auth: auth && {
        providers: auth.providers.map(({ name, label }) => ({ name, label })),
        requireLoginForUpload: auth.requireLoginForUpload,
      },
    } satisfies AboutResponse);
  });
  app.route("/api", docRoutes());
  app.route("/api", commentRoutes());
  app.route("/api", webhookRoutes());
  app.route("/", rawRoutes());

  app.get("/llms.txt", (c) =>
    c.body(llmsTxt(services.config.publicUrl), 200, { "Content-Type": "text/plain; charset=utf-8" }),
  );
  app.get("/skill.md", (c) =>
    c.body(skillMd(services.config.publicUrl), 200, { "Content-Type": "text/markdown; charset=utf-8" }),
  );

  const serveStatic = staticHandler(services.config.webDist);
  app.all("*", async (c) => {
    const path = c.req.path;
    if (path === "/api" || path.startsWith("/api/"))
      throw new HttpError(404, "not-found", `No route ${c.req.method} ${path}`);
    const res = await serveStatic(c);
    if (res) return res;
    if (path === "/" || /^\/(d\/[^/]+|imprint|privacy)\/?$/.test(path)) {
      return c.html(
        `<!doctype html><meta charset="utf-8"><title>sharedoc</title><p>sharedoc API is running. The web app is not built (apps/web/dist missing). See <a href="/llms.txt">/llms.txt</a>.</p>`,
        200,
        SHELL_HEADERS,
      );
    }
    throw new HttpError(404, "not-found", "Not found");
  });

  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json(err.toJSON(), err.status as 400);
    if (err instanceof RateLimitedError) {
      const body: ApiError = { ok: false, status: 429, error: "rate-limited", message: err.message };
      return c.json(body, 429);
    }
    const status = (err as { status?: number }).status;
    if (typeof status === "number" && status >= 400 && status < 500) {
      const body: ApiError = {
        ok: false,
        status,
        error: "invalid-request",
        message: err.message || "Bad request",
      };
      return c.json(body, status as 400);
    }
    console.error("[sharedoc] unhandled error:", err);
    const body: ApiError = { ok: false, status: 500, error: "internal", message: "Internal server error" };
    return c.json(body, 500);
  });

  return app;
}

/**
 * WebSocket upgrade authorisation: same rules as HTTP (cookie, `?access=`, edit-token/password headers),
 * except that the cookie only counts when the browser's `Origin` is allowed (no cross-site WebSocket
 * hijacking). The decision carries a `revalidate` step run right before joining: the doc must still
 * exist with the same password hash (auth revision) the access decision was made against.
 */
function authorizer(services: Services) {
  return async (docId: string, req: IncomingMessage): Promise<UpgradeDecision> => {
    if (!DOC_ID_RE.test(docId)) return { ok: false, code: WS_CLOSE.notFound, reason: "not found" };
    const doc = await getDoc(services.sql, docId);
    if (!doc) return { ok: false, code: WS_CLOSE.notFound, reason: "not found" };
    const url = new URL(req.url ?? "/", "http://localhost");
    const origin = req.headers.origin;
    const { config } = services;
    try {
      const { access } = await checkAccess(
        doc,
        {
          header: (name) => {
            const v = req.headers[name.toLowerCase()];
            return Array.isArray(v) ? v[0] : v;
          },
          queryAccess: url.searchParams.get("access") ?? undefined,
          clientKey: requestClientAddress(req, config.trustedProxies),
          cookieAllowed:
            origin !== undefined && isAllowedOrigin(origin, config.publicUrl, config.allowedOrigins),
        },
        config.sessionSecret,
        services.unlockLimiter,
      );
      if (!access) return { ok: false, code: WS_CLOSE.locked, reason: "locked" };
    } catch (err) {
      if (err instanceof RateLimitedError)
        return { ok: false, code: WS_CLOSE.locked, reason: "rate limited" };
      throw err;
    }
    const revision = doc.passwordHash;
    return {
      ok: true,
      docId: doc.id,
      version: doc.currentVersion,
      revalidate: async () => {
        const now = await getDoc(services.sql, docId);
        if (!now) return { ok: false, code: WS_CLOSE.notFound, reason: "not found" };
        if (now.passwordHash !== revision)
          return { ok: false, code: WS_CLOSE.locked, reason: "password changed" };
        return { ok: true, docId: now.id, version: now.currentVersion };
      },
    };
  };
}

export interface RunningServer {
  services: Services;
  server: Server;
  port: number;
  url: string;
  close(): Promise<void>;
}

export interface StartOptions {
  /** Override listen port (0 = random, for tests). */
  port?: number;
  sweeperIntervalMs?: number;
  webhookRetryDelaysMs?: number[];
  wsLimits?: Partial<WsLimits>;
}

export async function startServer(config: Config, opts: StartOptions = {}): Promise<RunningServer> {
  const sql = connect(config.databaseUrl);
  await migrate(sql);
  const storage = createStorage(config.s3);
  await storage.ensureBucket();
  const dbProbe = createDbProbe(config.databaseUrl);

  const hub = new RoomHub({
    ...(opts.wsLimits ? { limits: opts.wsLimits } : {}),
    clientIp: (req) => requestClientAddress(req, config.trustedProxies),
  });
  const webhooks = new WebhookDispatcher(sql, {
    allowPrivate: config.allowPrivateWebhooks,
    ...(opts.webhookRetryDelaysMs ? { retryDelaysMs: opts.webhookRetryDelaysMs } : {}),
  });
  const services: Services = {
    config,
    sql,
    storage,
    hub,
    webhooks,
    health: createHealth({
      database: dbProbe,
      storage,
      webDist: config.webDist,
      requireWeb: config.production,
    }),
    unlockLimiter: new RateLimiter(10, 60_000),
  };
  hub.setAuthorizer(authorizer(services));

  const app = buildApp(services);
  const server = createServer(getRequestListener(app.fetch));
  hub.attach(server);
  const stopSweeper = startSweeper(services, opts.sweeperIntervalMs);

  const port = opts.port ?? config.port;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, config.host, () => resolve());
  });
  const actualPort = (server.address() as AddressInfo).port;

  return {
    services,
    server,
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}`,
    async close() {
      services.health.markShuttingDown();
      stopSweeper();
      hub.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await webhooks.drain();
      await Promise.all([sql.end({ timeout: 5 }), dbProbe.close()]);
    },
  };
}
