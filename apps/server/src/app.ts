/** Wires config + services into the Hono app, the node HTTP server and the WebSocket hub. */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { HEADERS, LIMITS, MCP_PATHS, type AboutResponse, type ApiError } from "@sharedoc/shared";
import { RateLimitedError, RateLimiter } from "./access.ts";
import { llmsTxt, skillMd } from "./agentDocs.ts";
import { requestClientAddress } from "./clientip.ts";
import type { Config } from "./config.ts";
import { connect, createDbProbe, migrate } from "./db.ts";
import { HttpError } from "./errors.ts";
import { createHealth } from "./health.ts";
import { clientIp, internalCall, type AppEnv } from "./http.ts";
import { dataLimitFor, PdfConverter } from "./pdf/convert.ts";
import { RoomHub, type WsLimits } from "./realtime.ts";
import { authRoutes, renewSessionCookie } from "./routes/auth.ts";
import { commentRoutes } from "./routes/comments.ts";
import { meRoutes } from "./routes/me.ts";
import { oauthRoutes } from "./routes/oauth.ts";
import { mcpRoutes } from "./mcp/endpoint.ts";
import { folderMemberRoutes } from "./routes/folderMembers.ts";
import { folderRoutes } from "./routes/folders.ts";
import { memberRoutes } from "./routes/members.ts";
import { myDocsRoutes } from "./routes/mydocs.ts";
import { docRoutes, transientError } from "./routes/docs.ts";
import { rawRoutes } from "./routes/raw.ts";
import { SHELL_HEADERS, staticHandler } from "./routes/static.ts";
import { webhookRoutes } from "./routes/webhooks.ts";
import type { Services } from "./services.ts";
import { createStorage } from "./storage.ts";
import { startSweeper } from "./sweeper.ts";
import { WebhookDispatcher } from "./webhooks.ts";
import { authorizer } from "./wsauth.ts";

export const JSON_BODY_LIMIT = 6 * 1024 * 1024;
/**
 * The routes that take an `UploadRequest` (create, new version, check) carry a PDF base64-encoded:
 * room for the largest PDF (4/3 of `LIMITS.maxPdfBytes`) plus the JSON around it. A body above
 * `JSON_BODY_LIMIT` is admitted only with a `Content-Length` and a conversion ticket reserved before
 * it is read (see `admitUpload`).
 */
export const UPLOAD_BODY_LIMIT = Math.ceil(LIMITS.maxPdfBytes / 3) * 4 + 1024 * 1024;

function isUploadRoute(method: string, path: string): boolean {
  return (
    (method === "POST" && (path === "/api/docs" || path === "/api/check")) ||
    (method === "PUT" && /^\/api\/docs\/[^/]+$/.test(path))
  );
}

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
      allowHeaders: [
        "content-type",
        HEADERS.editToken,
        HEADERS.password,
        HEADERS.accessToken,
        HEADERS.webhookToken,
        HEADERS.authorization,
      ],
      exposeHeaders: ["x-sharedoc-version", "x-sharedoc-snapshot"],
      maxAge: 600,
    }),
  );
  const limitBody = (maxSize: number) =>
    bodyLimit({
      maxSize,
      onError: () => {
        throw new HttpError(413, "too-large", `Request body exceeds ${maxSize} bytes`);
      },
    });
  const jsonLimit = limitBody(JSON_BODY_LIMIT);
  const uploadLimit = limitBody(UPLOAD_BODY_LIMIT);
  /**
   * Upload routes take bodies up to `UPLOAD_BODY_LIMIT`, but only a body that announces its length
   * (`Content-Length`, no chunked encoding) and gets a PDF conversion ticket before a byte of it is
   * read: a body that large can only be a PDF, and holding it costs memory until it is converted.
   * No ticket (too many conversions in flight in all or from this address, or the address's rate
   * limit) → 503 / 429 at once. Any other body keeps the plain JSON limit. The ticket goes with the
   * request to the conversion. A small body that turns out to hold a PDF takes its ticket in the route
   * (`admitPdf`, routes/docs.ts). Either is released here when the request is done.
   */
  app.use("/api/*", async (c, next) => {
    const internal = internalCall(c);
    if (internal) {
      // An MCP tool calling a route in process (mcp/api.ts): the MCP endpoint admitted its body under
      // the same rule (mcp/endpoint.ts) and holds, and releases, the ticket a large one took. A ticket
      // the route takes itself (`admitPdf`, a small body holding a PDF) is released here as usual.
      try {
        if (internal.pdfTicket && isUploadRoute(c.req.method, c.req.path)) {
          c.set("pdfTicket", internal.pdfTicket);
          return await uploadLimit(c, next);
        }
        return await jsonLimit(c, next);
      } finally {
        const ticket = c.get("pdfTicket");
        if (ticket && ticket !== internal.pdfTicket) ticket.release();
      }
    }
    if (!isUploadRoute(c.req.method, c.req.path)) return jsonLimit(c, next);
    try {
      const raw = c.req.header("content-length");
      const length =
        raw !== undefined && /^\d{1,12}$/.test(raw) && !c.req.header("transfer-encoding") ? Number(raw) : NaN;
      if (!(length > JSON_BODY_LIMIT)) return await jsonLimit(c, next);
      if (length > UPLOAD_BODY_LIMIT)
        throw new HttpError(413, "too-large", `Request body exceeds ${UPLOAD_BODY_LIMIT} bytes`);
      const reserved = services.converter.reserve(clientIp(c));
      if (!reserved.ok)
        throw transientError(reserved.issue) ?? new HttpError(503, "busy", reserved.issue.message);
      c.set("pdfTicket", reserved.ticket);
      return await uploadLimit(c, next);
    } finally {
      c.get("pdfTicket")?.release();
    }
  });

  // Access depends on cookies/headers and protection can change at any time: never cache API answers
  // (except where a route sets its own policy, e.g. versioned avatar images).
  app.use("/api/*", async (c, next) => {
    await next();
    if (!c.res.headers.has("Cache-Control")) c.header("Cache-Control", "no-store");
  });
  // Keeps the session cookie's lifetime in step with the sliding server-side session.
  app.use("/api/*", renewSessionCookie());

  // Readiness: Postgres, S3 and the web app; liveness: the process answers (see health.ts).
  app.get("/api/health", async (c) => {
    const report = await services.health.check();
    return c.json(report, report.ok ? 200 : 503);
  });
  app.get("/api/health/live", (c) => c.json({ ok: true as const }));
  // The operator for the Impressum and privacy policy pages, and where the source code is.
  app.get("/api/about", (c) => {
    const { imprint, sourceUrl, auth, mcp, publicUrl } = services.config;
    return c.json({
      imprint,
      sourceUrl,
      auth: auth && {
        providers: auth.providers.map(({ name, label }) => ({ name, label })),
        requireLoginForUpload: auth.requireLoginForUpload,
      },
      mcp: mcp?.enabled
        ? {
            url: `${publicUrl}${MCP_PATHS.open}`,
            accountUrl: auth ? `${publicUrl}${MCP_PATHS.account}` : null,
          }
        : null,
    } satisfies AboutResponse);
  });
  app.route("/api", docRoutes());
  app.route("/api", commentRoutes());
  app.route("/api", webhookRoutes());
  app.route("/api", authRoutes());
  app.route("/api", meRoutes());
  app.route("/api", memberRoutes());
  app.route("/api", myDocsRoutes());
  app.route("/api", folderMemberRoutes());
  app.route("/api", folderRoutes());
  app.route("/", rawRoutes());
  // The remote MCP server and its OAuth login (MCP_ENABLED; the login only while login is on).
  if (services.config.mcp?.enabled) {
    app.route("/", oauthRoutes());
    app.route("/", mcpRoutes(app, { jsonBodyLimit: JSON_BODY_LIMIT, uploadBodyLimit: UPLOAD_BODY_LIMIT }));
  }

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
    if (path === "/" || /^\/(d\/[^/]+|f\/[^/]+|imprint|privacy)\/?$/.test(path)) {
      return c.html(
        `<!doctype html><meta charset="utf-8"><title>sharedoc</title><p>sharedoc API is running. The web app is not built (apps/web/dist missing). See <a href="/llms.txt">/llms.txt</a>.</p>`,
        200,
        SHELL_HEADERS,
      );
    }
    throw new HttpError(404, "not-found", "Not found");
  });

  app.onError((err, c) => {
    if (err instanceof HttpError) {
      // load and time refusals of PDF conversions can be retried
      if ((err.status === 503 || err.status === 429) && err.issues?.some((i) => i.code.startsWith("pdf-")))
        c.header("Retry-After", "10");
      return c.json(err.toJSON(), err.status as 400);
    }
    if (err instanceof RateLimitedError) {
      const body: ApiError = { ok: false, status: 429, error: "rate-limited", message: err.message };
      return c.json(body, 429);
    }
    // Postgres broke a lock cycle (e.g. a doc mutation re-checking folder access while the folder's
    // workspace changed): nothing was applied, the request can simply be retried.
    if ((err as { code?: string }).code === "40P01") {
      const body: ApiError = {
        ok: false,
        status: 409,
        error: "conflict",
        message: "A concurrent change got in the way; try again",
      };
      return c.json(body, 409);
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
  /** Tests: a CA certificate (PEM) trusted when fetching OAuth client metadata documents. */
  oauthFetchCa?: string;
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
    converter: new PdfConverter({
      concurrency: config.pdf.concurrency,
      maxQueue: config.pdf.maxQueue,
      memoryLimitBytes: config.pdf.memoryLimitBytes,
      dataLimitBytes: dataLimitFor(config.pdf.memoryLimitBytes),
      ratePerWindow: config.pdf.ratePerWindow,
    }),
    ...(opts.oauthFetchCa !== undefined ? { oauthFetchCa: opts.oauthFetchCa } : {}),
  };
  hub.setAuthorizer(authorizer(services));
  const limits = services.converter.limits();
  if (limits.applied)
    console.log(
      `[sharedoc] PDF conversions run under kernel limits: ${Math.round(limits.dataKb / 1024)} MB data, ${limits.cpuSeconds} s CPU`,
    );
  else
    console.warn(
      `[sharedoc] PDF conversions run WITHOUT kernel memory and CPU limits: ${limits.reason}. Only the heap cap, ${process.platform === "linux" ? "the sampled memory ceiling and " : ""}the time limit hold.`,
    );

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
      // running conversions are killed (their requests answer 503) and no new ones start
      await services.converter.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await webhooks.drain();
      await Promise.all([sql.end({ timeout: 5 }), dbProbe.close()]);
    },
  };
}
