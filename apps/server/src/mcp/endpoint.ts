/**
 * The remote MCP server (Streamable HTTP, stateless; MCP SDK `createMcpHandler`), at two URLs:
 *
 * - `/mcp` never asks for a login. Without `Authorization` it is anonymous; with a valid login token
 *   (`sdu_` CLI login, `sdp_` API token, `sdm_` MCP login) it acts for that account. A bearer token that
 *   is sent but does not authenticate is refused (401), never served anonymously: also while login is
 *   off, when no token can.
 * - `/mcp/account` (only while login is on) always needs one: without a valid token it answers 401 with
 *   the `WWW-Authenticate` challenge that starts the MCP client's OAuth login (routes/oauth.ts).
 *
 * An MCP login (`sdm_`) is taken only by the endpoint it was authorized for (its `resource`); CLI logins
 * and API tokens by both.
 *
 * Both serve the same tools (mcp/tools.ts). The session cookie never authenticates an MCP request, and
 * a request with a foreign `Origin` (a web page) is refused. A body larger than the JSON limit is
 * admitted only as an upload (`upload_doc` / `check_doc`) with a `Content-Length` and a PDF conversion
 * ticket, as on the REST upload routes (app.ts).
 */
import { Hono, type Context } from "hono";
import { createMcpHandler, McpServer, type AuthInfo } from "@modelcontextprotocol/server";
import { MCP_PATHS } from "@sharedoc/shared";
import { mcpResources } from "../oauth.ts";
import { isAllowedOrigin } from "../access.ts";
import { HttpError } from "../errors.ts";
import { resolveMcpPrincipal, type Principal } from "../accounts.ts";
import { clientIp, type AppEnv } from "../http.ts";
import type { Ticket } from "../pdf/convert.ts";
import { transientError } from "../routes/docs.ts";
import { oauthPaths } from "../routes/oauth.ts";
import type { Caller } from "./api.ts";
import { INSTRUCTIONS, registerPrompts } from "./prompts.ts";
import { registerTools } from "./tools.ts";

export interface McpLimits {
  /** Bodies above this need an upload ticket (app.ts `JSON_BODY_LIMIT`). */
  jsonBodyLimit: number;
  /** The largest upload body (app.ts `UPLOAD_BODY_LIMIT`). */
  uploadBodyLimit: number;
}

/** Tools whose arguments may be large: they carry an `UploadRequest`. */
const UPLOAD_TOOLS = new Set(["upload_doc", "check_doc"]);

/** The server version MCP clients see. */
const SERVER_VERSION = "1.0.0";

function jsonRpcError(status: number, code: number, message: string): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code, message } }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export function mcpRoutes(app: Hono<AppEnv>, limits: McpLimits): Hono<AppEnv> {
  const handler = createMcpHandler(
    ({ authInfo }) => {
      const server = new McpServer(
        { name: "sharedoc", version: SERVER_VERSION },
        { instructions: INSTRUCTIONS },
      );
      // The endpoint below authenticated the request and put the caller here (`authInfo` is
      // pass-through: it never comes from the client).
      const caller = authInfo?.extra?.sharedoc as Caller | undefined;
      if (!caller) throw new Error("MCP request without caller");
      registerTools(server, caller);
      registerPrompts(server);
      return server;
    },
    {
      // The tools emit no progress or log notifications: every answer is a single message.
      maxRequestBodySize: limits.uploadBodyLimit,
      onerror: (err) => console.warn(`[sharedoc] MCP request refused: ${err.message}`),
    },
  );

  const routes = new Hono<AppEnv>();

  const serve = async (c: Context<AppEnv>, account: boolean): Promise<Response> => {
    const services = c.get("services");
    const { config, converter } = services;
    const publicUrl = config.publicUrl;
    const paths = oauthPaths(publicUrl);
    const origin = new URL(publicUrl).origin;
    const metadataUrl = origin + (account ? paths.protectedResource.account : paths.protectedResource.open);

    // A browser page must not drive the MCP endpoint (DNS rebinding, cross-site requests): only this
    // server's own origin and ALLOWED_ORIGINS. MCP clients outside a browser send no Origin.
    const requestOrigin = c.req.header("origin");
    if (requestOrigin !== undefined && !isAllowedOrigin(requestOrigin, publicUrl, config.allowedOrigins))
      return jsonRpcError(403, -32600, "Forbidden: Origin not allowed");

    // Authentication: bearer token only, never the session cookie.
    let principal: Principal | null = null;
    if (!config.auth) {
      // Login is off: nothing can authenticate. A caller that sent credentials expects to act for an
      // account, so it is told, not served anonymously.
      if (c.req.header("authorization") !== undefined)
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32001,
              message:
                "Login is not enabled on this sharedoc server; connect without an Authorization header",
            },
          }),
          {
            status: 401,
            headers: {
              "Content-Type": "application/json",
              "WWW-Authenticate":
                'Bearer error="invalid_token", error_description="Login is not enabled on this server"',
            },
          },
        );
    } else {
      const resources = mcpResources(publicUrl);
      const found = await resolveMcpPrincipal(
        services,
        c.req.header("authorization"),
        account ? resources.account : resources.open,
      );
      if (found === null || (found === undefined && account)) {
        const challenge =
          found === null
            ? `Bearer error="invalid_token", error_description="The token is unknown, revoked, expired or for another endpoint", resource_metadata="${metadataUrl}"`
            : `Bearer resource_metadata="${metadataUrl}"`;
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32001,
              message:
                found === null
                  ? "The bearer token is unknown, revoked, expired or was issued for the other MCP endpoint; log in again"
                  : "This MCP endpoint needs a sharedoc login",
            },
          }),
          { status: 401, headers: { "Content-Type": "application/json", "WWW-Authenticate": challenge } },
        );
      }
      principal = found ?? null;
    }

    let ticket: Ticket | undefined;
    try {
      let parsedBody: unknown;
      if (c.req.method === "POST") {
        const raw = c.req.header("content-length");
        const length =
          raw !== undefined && /^\d{1,12}$/.test(raw) && !c.req.header("transfer-encoding")
            ? Number(raw)
            : NaN;
        let max = limits.jsonBodyLimit;
        if (length > limits.jsonBodyLimit) {
          // The same admission as the REST upload routes: announced length, an upload tool, a ticket.
          if (length > limits.uploadBodyLimit)
            return jsonRpcError(413, -32600, `Request body exceeds ${limits.uploadBodyLimit} bytes`);
          const tool = c.req.header("mcp-name");
          if (tool !== undefined && !UPLOAD_TOOLS.has(tool))
            return jsonRpcError(413, -32600, `Request body exceeds ${limits.jsonBodyLimit} bytes`);
          const reserved = converter.reserve(clientIp(c));
          if (!reserved.ok) {
            const err = transientError(reserved.issue);
            const status = err?.status ?? 503;
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: null,
                error: { code: -32000, message: reserved.issue.message },
              }),
              {
                status,
                headers: {
                  "Content-Type": "application/json",
                  ...(status === 503 || status === 429 ? { "Retry-After": "10" } : {}),
                },
              },
            );
          }
          ticket = reserved.ticket;
          max = limits.uploadBodyLimit;
        }
        const text = await readBody(c.req.raw, max, ticket ? converter.options.bodyDeadlineMs : undefined);
        if (text === "too-large") return jsonRpcError(413, -32600, `Request body exceeds ${max} bytes`);
        if (text === "timeout") return jsonRpcError(408, -32600, "The request body did not arrive in time");
        if (ticket && !isUploadCall(text)) {
          // only uploads may be large; anything else gives its ticket back at once
          return jsonRpcError(413, -32600, `Request body exceeds ${limits.jsonBodyLimit} bytes`);
        }
        try {
          parsedBody = JSON.parse(text);
        } catch {
          return jsonRpcError(400, -32700, "Parse error: the body is not valid JSON");
        }
      }
      const info: Caller = {
        app,
        publicUrl,
        principal,
        clientIp: clientIp(c),
        loginEnabled: !!config.auth,
        accountUrl: config.auth ? `${publicUrl}${MCP_PATHS.account}` : null,
        ...(ticket ? { pdfTicket: ticket } : {}),
        // aborted when the client goes away: the internal calls stop with it
        signal: c.req.raw.signal,
      };
      const authInfo: AuthInfo = {
        token: "",
        clientId: principal ? `user:${principal.user.id}` : "anonymous",
        scopes: [],
        resource: new URL(`${publicUrl}${account ? MCP_PATHS.account : MCP_PATHS.open}`),
        extra: { sharedoc: info },
      };
      const res = await handler.fetch(c.req.raw, {
        authInfo,
        ...(parsedBody !== undefined ? { parsedBody } : {}),
      });
      // Responses carry per-caller data: never cached.
      const headers = new Headers(res.headers);
      headers.set("Cache-Control", "no-store");
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
    } finally {
      ticket?.release();
    }
  };

  routes.all(MCP_PATHS.open, (c) => serve(c, false));
  routes.all(MCP_PATHS.account, (c) => {
    // the account endpoint exists only while login is on
    if (!c.get("services").config.auth) throw new HttpError(404, "not-found", "Not found");
    return serve(c, true);
  });

  // Stateless and answered in one JSON body: nothing outlives a request, so nothing to close.
  return routes;
}

/** A large body must be a `tools/call` of an upload tool (legacy clients send no `Mcp-Name`). */
function isUploadCall(text: string): boolean {
  try {
    const msg = JSON.parse(text) as { method?: unknown; params?: { name?: unknown } };
    return (
      msg?.method === "tools/call" &&
      typeof msg.params?.name === "string" &&
      UPLOAD_TOOLS.has(msg.params.name)
    );
  } catch {
    return false;
  }
}

/** Reads the body up to `max` bytes, within `deadlineMs` when given. */
async function readBody(
  req: Request,
  max: number,
  deadlineMs?: number,
): Promise<string | "too-large" | "timeout"> {
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timer: NodeJS.Timeout | undefined;
  const timeout =
    deadlineMs === undefined
      ? null
      : new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), deadlineMs);
        });
  try {
    for (;;) {
      const next = timeout ? await Promise.race([reader.read(), timeout]) : await reader.read();
      if (next === "timeout") {
        void reader.cancel().catch(() => {});
        return "timeout";
      }
      if (next.done) break;
      size += next.value.byteLength;
      if (size > max) {
        void reader.cancel().catch(() => {});
        return "too-large";
      }
      chunks.push(next.value);
    }
  } finally {
    clearTimeout(timer);
  }
  return Buffer.concat(chunks).toString("utf8");
}
