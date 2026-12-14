/**
 * The remote MCP server and its OAuth login end to end: the real server (in-process, random port)
 * against Postgres + S3 from docker-compose.dev.yaml (skipped when unreachable), driven by the MCP
 * SDK's client: anonymous and logged-in tool calls, the 401 challenge of /mcp/account, the browser
 * login for a dynamically registered client and for a client ID metadata document (served over https
 * with a self-signed certificate), and what must be refused.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { connect as tcpConnect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { deflateSync } from "node:zlib";
import {
  Client,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type OAuthClientInformationMixed,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type OAuthTokens,
} from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  LIMITS,
  MCP_TOKEN_RE,
  type AboutResponse,
  type FolderMembersResponse,
  type OAuthConsentInfo,
  type OAuthDecisionResponse,
  type TokenListResponse,
} from "@sharedoc/shared";
import { startServer, type RunningServer } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { createAuthToken } from "../src/accounts.ts";
import { clearMetadataCache } from "../src/oauth.ts";
import { createTestUser, testAuthConfig, type TestUser } from "./helpers/auth.ts";
import { makePdf } from "./helpers/pdf.ts";

async function reachable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = tcpConnect({ host: "127.0.0.1", port }, () => {
      s.destroy();
      resolve(true);
    });
    s.on("error", () => resolve(false));
    s.setTimeout(1000, () => {
      s.destroy();
      resolve(false);
    });
  });
}

const infra = (await reachable(54329)) && (await reachable(9099));
if (!infra) console.warn("[mcp] Postgres/S3 not reachable — run `pnpm infra`. Skipping.");

type ToolResult = { isError?: boolean; structuredContent?: Record<string, unknown>; content: unknown[] };

/** An OAuth client provider that hands the browser step to the test. */
class TestProvider implements OAuthClientProvider {
  private creds = new Map<string, OAuthClientInformationMixed>();
  private stored?: OAuthTokens;
  private verifier?: string;
  private discovery?: unknown;
  lastState?: string;
  authorizationUrl?: URL;
  readonly redirectUrl = "http://127.0.0.1:8765/callback";
  readonly clientMetadata: OAuthClientMetadata;
  readonly clientMetadataUrl?: string;
  constructor(name: string, metadataUrl?: string) {
    this.clientMetadata = {
      client_name: name,
      redirect_uris: [this.redirectUrl],
      token_endpoint_auth_method: "none",
    };
    if (metadataUrl) this.clientMetadataUrl = metadataUrl;
  }
  clientInformation(ctx?: { issuer: string }) {
    return ctx ? this.creds.get(ctx.issuer) : [...this.creds.values()][0];
  }
  saveClientInformation(info: OAuthClientInformationMixed, ctx?: { issuer: string }) {
    this.creds.set(ctx?.issuer ?? "default", info);
  }
  tokens() {
    return this.stored;
  }
  saveTokens(tokens: OAuthTokens) {
    this.stored = tokens;
  }
  state() {
    this.lastState = randomBytes(8).toString("hex");
    return this.lastState;
  }
  saveDiscoveryState(state: unknown) {
    this.discovery = state;
  }
  discoveryState() {
    return this.discovery as never;
  }
  redirectToAuthorization(url: URL) {
    this.authorizationUrl = url;
  }
  saveCodeVerifier(v: string) {
    this.verifier = v;
  }
  codeVerifier() {
    if (!this.verifier) throw new Error("no code verifier");
    return this.verifier;
  }
}

describe.skipIf(!infra)("MCP server", () => {
  let srv: RunningServer;
  let base: string;
  let alice: TestUser;
  let https: HttpsServer;
  let httpsBase: string;
  let tmp: string;
  let ca: string;
  /** The metadata document the https server serves (tests change it). */
  let metadataDoc: Record<string, unknown> = {};

  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), "sharedoc-mcp-"));
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-keyout",
        join(tmp, "key.pem"),
        "-out",
        join(tmp, "cert.pem"),
        "-subj",
        "/CN=127.0.0.1",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
      ],
      { stdio: "ignore" },
    );
    ca = readFileSync(join(tmp, "cert.pem"), "utf8");
    https = createHttpsServer({ key: readFileSync(join(tmp, "key.pem")), cert: ca }, (req, res) => {
      if (req.url === "/oauth/client.json") {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify(metadataDoc));
      } else if (req.url === "/redirect.json") {
        res.writeHead(302, { location: "/oauth/client.json" });
        res.end();
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((r) => https.listen(0, "127.0.0.1", () => r()));
    httpsBase = `https://127.0.0.1:${(https.address() as AddressInfo).port}`;

    const config = { ...loadConfig(), allowPrivateWebhooks: true, host: "127.0.0.1" };
    srv = await startServer(config, { port: 0, sweeperIntervalMs: 3_600_000, oauthFetchCa: ca });
    base = srv.url;
    srv.services.config.publicUrl = base;
    srv.services.config.auth = testAuthConfig(base);
    alice = await createTestUser(srv.services.sql, { name: "Alice" });
  });

  afterAll(async () => {
    await srv?.close();
    await new Promise<void>((r) => (https ? https.close(() => r()) : r()));
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  async function connect(
    path: string,
    opts: { headers?: Record<string, string>; authProvider?: OAuthClientProvider; name?: string } = {},
  ) {
    const client = new Client(
      { name: opts.name ?? "test-agent", version: "1.0.0" },
      { versionNegotiation: { mode: "auto" } },
    );
    await client.connect(
      new StreamableHTTPClientTransport(new URL(base + path), {
        ...(opts.headers ? { requestInit: { headers: opts.headers } } : {}),
        ...(opts.authProvider ? { authProvider: opts.authProvider } : {}),
      }),
    );
    return client;
  }

  async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
    return (await client.callTool({ name, arguments: args })) as ToolResult;
  }

  const rpc = (body: unknown = { jsonrpc: "2.0", id: 1, method: "tools/list" }) => JSON.stringify(body);
  const post = (path: string, headers: Record<string, string> = {}, body = rpc()) =>
    fetch(base + path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body,
    });

  const page = (title: string) => [
    { path: "index.html", content: `<h1>${title}</h1><p>Hello MCP world.</p>` },
  ];

  // ── anonymous ──

  it("serves the tools and prompts anonymously on /mcp: upload, comment, read", async () => {
    const client = await connect("/mcp");
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(tools).toEqual(
      [
        "add_comment",
        "check_doc",
        "delete_doc",
        "download_doc",
        "expire_doc",
        "folder_contents",
        "folder_links",
        "folder_share",
        "folders",
        "get_doc",
        "import_docs",
        "list_comments",
        "list_docs",
        "move_doc",
        "protect_doc",
        "react_comment",
        "reply_comment",
        "resolve_comment",
        "share",
        "unfile_doc",
        "upload_doc",
        "webhooks",
        "whoami",
      ].sort(),
    );
    const listed = (await client.listTools()).tools;
    expect(listed.find((t) => t.name === "get_doc")?.annotations).toMatchObject({ readOnlyHint: true });
    expect(listed.find((t) => t.name === "delete_doc")?.annotations).toMatchObject({ destructiveHint: true });
    const prompts = (await client.listPrompts()).prompts.map((p) => p.name).sort();
    expect(prompts).toEqual(["sharedoc-publish", "sharedoc-review"]);
    expect(client.getInstructions()).toMatch(/upload_doc/);

    const check = await call(client, "check_doc", { files: page("Check") });
    expect(check.structuredContent).toMatchObject({ ok: true });
    const bad = await call(client, "check_doc", {
      files: [{ path: "index.html", content: '<script src="https://x.test/a.js"></script>' }],
    });
    expect(bad.isError).toBeFalsy();
    expect(bad.structuredContent?.ok).toBe(false);

    const up = await call(client, "upload_doc", { files: page("Anon"), title: "Anon doc" });
    expect(up.isError).toBeFalsy();
    const receipt = up.structuredContent as { id: string; url: string; editUrl: string; action: string };
    expect(receipt.action).toBe("created");
    expect(receipt.editUrl).toMatch(/\/edit#sde_/);
    // text content carries the same JSON
    expect(JSON.parse((up.content[0] as { text: string }).text)).toEqual(up.structuredContent);

    const comment = await call(client, "add_comment", {
      doc: receipt.url,
      body: "Nice",
      quote: "Hello MCP world.",
    });
    expect(comment.isError).toBeFalsy();
    const c = comment.structuredContent as { id: string; author: { name: string; kind: string; id: string } };
    // no name given: the MCP client's name
    expect(c.author).toMatchObject({ name: "test-agent", kind: "agent" });
    expect(c.author.id).toMatch(/^mcp-/);
    const named = await call(client, "add_comment", {
      doc: receipt.id,
      body: "General",
      name: "Reviewer",
      authorId: "my-agent-1234",
    });
    expect(named.structuredContent).toMatchObject({ author: { name: "Reviewer", id: "my-agent-1234" } });

    const list = await call(client, "list_comments", { doc: receipt.id });
    expect((list.structuredContent as { threads: unknown[] }).threads).toHaveLength(2);
    const reply = await call(client, "reply_comment", { doc: receipt.id, commentId: c.id, body: "Thanks" });
    expect(reply.structuredContent).toMatchObject({ parentId: c.id });
    const react = await call(client, "react_comment", {
      doc: receipt.id,
      commentId: c.id,
      emoji: "👍",
      authorId: "my-agent-1234",
    });
    expect(react.structuredContent).toMatchObject({ added: true, authorId: "my-agent-1234" });
    const resolved = await call(client, "resolve_comment", { doc: receipt.id, commentId: c.id });
    expect(resolved.structuredContent).toMatchObject({ resolved: true });

    const meta = await call(client, "get_doc", { doc: receipt.id });
    expect(meta.structuredContent).toMatchObject({ id: receipt.id, title: "Anon doc" });
    const dl = await call(client, "download_doc", { doc: receipt.id });
    expect(dl.structuredContent).toMatchObject({ ok: true, version: 1, files: [{ path: "index.html" }] });
    expect((dl.structuredContent as { files: { content?: string }[] }).files[0]?.content).toContain(
      "Hello MCP world.",
    );

    // new version with the edit link; owner settings with it
    const v2 = await call(client, "upload_doc", { files: page("Anon v2"), doc: receipt.editUrl });
    expect(v2.structuredContent).toMatchObject({ action: "updated", version: 2, editUrl: receipt.editUrl });
    const noToken = await call(client, "expire_doc", { doc: receipt.id, expiresIn: "7d" });
    expect(noToken.isError).toBe(true);
    expect(noToken.structuredContent).toMatchObject({ error: "no-edit-token" });
    const protect = await call(client, "protect_doc", { doc: receipt.editUrl, password: "secret-pw" });
    expect(protect.structuredContent).toMatchObject({ protected: true });
    const locked = await call(client, "get_doc", { doc: receipt.id });
    expect(locked.structuredContent).toMatchObject({ error: "locked" });
    const unlocked = await call(client, "list_comments", {
      doc: receipt.id,
      password: "secret-pw",
      status: "all",
    });
    expect(unlocked.isError).toBeFalsy();
    const wrong = await call(client, "get_doc", { doc: receipt.id, password: "wrong-pw" });
    expect(wrong.structuredContent).toMatchObject({ error: "wrong-password" });

    // delete needs confirm
    const dry = await call(client, "delete_doc", { doc: receipt.editUrl });
    expect(dry.structuredContent).toMatchObject({
      deleted: false,
      confirmationRequired: true,
      wouldDelete: { id: receipt.id },
    });
    expect((await call(client, "get_doc", { doc: receipt.editUrl })).isError).toBeFalsy();
    const del = await call(client, "delete_doc", { doc: receipt.editUrl, confirm: true });
    expect(del.structuredContent).toEqual({ ok: true, id: receipt.id, deleted: true });

    // a doc URL of another server is refused (its edit token would go here)
    const foreign = await call(client, "get_doc", {
      doc: "https://other.example/d/abcdef/edit#sde_aaaaaaaaaaaaaaaaaaaa",
    });
    expect(foreign.structuredContent).toMatchObject({ error: "foreign-server" });
    expect(JSON.stringify(foreign)).not.toContain("sde_aaaa");

    // account-only tools on an anonymous connection
    const mine = await call(client, "list_docs");
    expect(mine.isError).toBe(true);
    expect(mine.structuredContent).toMatchObject({ error: "login-required" });
    expect(String(mine.structuredContent?.hint)).toContain(`${base}/mcp/account`);
    expect((await call(client, "whoami")).structuredContent).toMatchObject({
      loggedIn: false,
      loginEnabled: true,
    });
    await client.close();
  });

  it("takes PDFs, large ones only as uploads with a conversion ticket", async () => {
    const client = await connect("/mcp");
    const small = makePdf([{ w: 300, h: 200, text: [{ x: 20, y: 50, s: "Hello PDF" }] }]);
    const up = await call(client, "upload_doc", {
      files: [{ path: "report.pdf", content: small.toString("base64"), encoding: "base64" }],
    });
    expect(up.isError).toBeFalsy();
    expect(up.structuredContent).toMatchObject({ action: "created" });

    // above the JSON limit (6 MB of body): admitted for upload_doc / check_doc only
    const side = 1400;
    const image = {
      width: side,
      height: side,
      data: deflateSync(randomBytes(side * side * 3), { level: 0 }),
    };
    const large = makePdf([{ w: 300, h: 300, image }]);
    expect((large.length * 4) / 3).toBeGreaterThan(6 * 1024 * 1024);
    const check = await call(client, "check_doc", {
      files: [{ path: "big.pdf", content: large.toString("base64"), encoding: "base64" }],
    });
    expect(check.isError).toBeFalsy();
    expect(check.structuredContent).toMatchObject({ ok: true });
    await client.close();

    const big = "x".repeat(7 * 1024 * 1024);
    const comment = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "add_comment", arguments: { doc: "abcdef", body: big } },
    };
    expect((await post("/mcp", { "mcp-name": "add_comment" }, rpc(comment))).status).toBe(413);
    // without Mcp-Name (2025 clients) the body itself decides
    expect((await post("/mcp", {}, rpc(comment))).status).toBe(413);
  }, 120_000);

  it("acts for the account of a bearer token on /mcp; a bad token is refused", async () => {
    const client = await connect("/mcp", { headers: alice.headers });
    expect((await call(client, "whoami")).structuredContent).toMatchObject({
      loggedIn: true,
      via: "cli",
      user: { id: alice.user.id },
    });
    const up = await call(client, "upload_doc", { files: page("Owned"), folder: "/" });
    expect(up.structuredContent).toMatchObject({ owned: true, role: "owner", folder: "/" });
    const id = (up.structuredContent as { id: string }).id;
    const folders = await call(client, "folders", { action: "create", path: "mcp/tests" });
    expect(folders.structuredContent).toMatchObject({
      ok: true,
      path: "mcp/tests",
      created: ["mcp", "mcp/tests"],
    });
    const moved = await call(client, "move_doc", { doc: id, folder: "mcp/tests" });
    expect(moved.structuredContent).toMatchObject({ ok: true, folder: "mcp/tests" });
    const listed = await call(client, "list_docs", { folder: "mcp/tests" });
    expect(listed.structuredContent).toMatchObject({
      ok: true,
      list: "mine",
      docs: [{ id, folderPath: "mcp/tests" }],
    });
    // the login carries the owner role: no edit token needed
    expect((await call(client, "expire_doc", { doc: id, expiresIn: "7d" })).isError).toBeFalsy();
    const share = await call(client, "share", {
      action: "add",
      doc: id,
      who: "bob@example.test",
      role: "editor",
    });
    expect(share.structuredContent).toMatchObject({ id, status: "invited" });
    const comment = await call(client, "add_comment", { doc: id, body: "As Alice's agent", name: "Claude" });
    expect(comment.structuredContent).toMatchObject({
      author: { name: "Claude", account: { id: alice.user.id } },
    });
    await client.close();

    const res = await post("/mcp", { authorization: `Bearer sdu_${"x".repeat(40)}` });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain('error="invalid_token"');
    expect(res.headers.get("www-authenticate")).toContain(
      `resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
    );
    const malformed = await post("/mcp", { authorization: "Basic Zm9vOmJhcg==" });
    expect(malformed.status).toBe(401);
  });

  it("never takes the session cookie, and refuses foreign origins", async () => {
    const anon = await connect("/mcp", { headers: { cookie: alice.cookie } });
    expect((await call(anon, "whoami")).structuredContent).toMatchObject({ loggedIn: false });
    await anon.close();
    const res = await post("/mcp/account", { cookie: alice.cookie, origin: base });
    expect(res.status).toBe(401);
    expect((await post("/mcp", { origin: "https://evil.example" })).status).toBe(403);
    expect((await post("/mcp", { origin: base })).status).toBe(200);
  });

  it("/mcp/account answers 401 with the challenge; metadata documents describe the login", async () => {
    const res = await post("/mcp/account");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp/account"`,
    );
    const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp/account`)).json();
    expect(prm).toMatchObject({ resource: `${base}/mcp/account`, authorization_servers: [base] });
    const as = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
    expect(as).toMatchObject({
      issuer: base,
      code_challenge_methods_supported: ["S256"],
      grant_types_supported: ["authorization_code"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
    const about = (await (await fetch(`${base}/api/about`)).json()) as AboutResponse;
    expect(about.mcp).toEqual({ url: `${base}/mcp`, accountUrl: `${base}/mcp/account` });
  });

  /** The browser part of a login: authorize → consent page API → approve. Returns the callback query. */
  async function browserLogin(
    authorizationUrl: URL,
    user: TestUser,
    decision: "approve" | "deny" = "approve",
  ) {
    const start = await fetch(authorizationUrl, { redirect: "manual" });
    expect(start.status).toBe(302);
    const location = start.headers.get("location") ?? "";
    expect(location).toMatch(/^\/authorize\?request=/);
    const requestId = new URL(location, base).searchParams.get("request") ?? "";
    const binding = (start.headers.getSetCookie()[0] ?? "").split(";")[0] ?? "";
    const cookie = `${user.cookie}; ${binding}`;
    const info = await fetch(`${base}/api/oauth/requests/${requestId}`, { headers: { cookie } });
    expect(info.status).toBe(200);
    const consent = (await info.json()) as OAuthConsentInfo;
    // another browser (no binding cookie) cannot see or decide it
    expect(
      (await fetch(`${base}/api/oauth/requests/${requestId}`, { headers: { cookie: user.cookie } })).status,
    ).toBe(404);
    // a cross-site page cannot decide it
    const csrf = await fetch(`${base}/api/oauth/requests/${requestId}/approve`, {
      method: "POST",
      headers: { cookie, origin: "https://evil.example" },
    });
    expect(csrf.status).toBe(401);
    // a bearer token cannot approve: only a browser session
    const byBearer = await fetch(`${base}/api/oauth/requests/${requestId}/approve`, {
      method: "POST",
      headers: { ...user.headers, cookie: binding },
    });
    expect(byBearer.status).toBe(401);
    const done = await fetch(`${base}/api/oauth/requests/${requestId}/${decision}`, {
      method: "POST",
      headers: { cookie, origin: base },
    });
    expect(done.status).toBe(200);
    const decided = (await done.json()) as OAuthDecisionResponse;
    return { consent, redirect: new URL(decided.redirectTo) };
  }

  async function oauthLogin(provider: TestProvider) {
    await expect(connect("/mcp/account", { authProvider: provider })).rejects.toBeInstanceOf(
      UnauthorizedError,
    );
    expect(provider.authorizationUrl).toBeDefined();
    const { consent, redirect } = await browserLogin(provider.authorizationUrl!, alice);
    expect(redirect.searchParams.get("state")).toBe(provider.lastState);
    expect(redirect.searchParams.get("iss")).toBe(base);
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp/account`), {
      authProvider: provider,
    });
    await transport.finishAuth(redirect.searchParams);
    const token = provider.tokens()?.access_token ?? "";
    expect(token).toMatch(MCP_TOKEN_RE);
    const client = await connect("/mcp/account", { authProvider: provider });
    return { client, token, consent };
  }

  it("logs in a dynamically registered client: PKCE, code, an MCP login listed and revocable", async () => {
    const provider = new TestProvider("Test DCR Client");
    const { client, token, consent } = await oauthLogin(provider);
    expect(consent.client).toMatchObject({ name: "Test DCR Client", kind: "registered" });
    expect(consent.redirect).toMatchObject({ host: "127.0.0.1:8765", loopback: true });
    expect((await call(client, "whoami")).structuredContent).toMatchObject({
      loggedIn: true,
      via: "mcp",
      user: { id: alice.user.id },
    });
    // the login is bound to the endpoint it was authorized for: /mcp does not take it
    const other = await post("/mcp", { authorization: `Bearer ${token}` });
    expect(other.status).toBe(401);
    expect(other.headers.get("www-authenticate")).toContain('error="invalid_token"');
    expect(other.headers.get("www-authenticate")).toContain('/.well-known/oauth-protected-resource/mcp"');
    expect((await post("/mcp/account", { authorization: `Bearer ${token}` })).status).toBe(200);
    // tokens are not exposed as tools, and the REST API does not take an MCP login
    expect((await client.listTools()).tools.some((t) => /token/.test(t.name))).toBe(false);
    expect(
      (await fetch(`${base}/api/me/tokens`, { headers: { authorization: `Bearer ${token}` } })).status,
    ).toBe(401);

    const list = (await (
      await fetch(`${base}/api/me/tokens`, { headers: alice.headers })
    ).json()) as TokenListResponse;
    const login = list.tokens.find((t) => t.kind === "mcp" && t.name === "Test DCR Client");
    expect(login).toBeDefined();
    const revoke = await fetch(`${base}/api/me/tokens/${login!.id}`, {
      method: "DELETE",
      headers: alice.headers,
    });
    expect(revoke.status).toBe(200);
    const after = await post("/mcp/account", { authorization: `Bearer ${token}` });
    expect(after.status).toBe(401);
    await client.close();
  });

  it("logs in a client ID metadata document client", async () => {
    clearMetadataCache();
    const clientId = `${httpsBase}/oauth/client.json`;
    metadataDoc = {
      client_id: clientId,
      client_name: "Metadata Client",
      redirect_uris: ["http://127.0.0.1:8765/callback"],
      token_endpoint_auth_method: "none",
    };
    const provider = new TestProvider("Metadata Client", clientId);
    const { client, consent } = await oauthLogin(provider);
    expect(consent.client).toMatchObject({
      id: clientId,
      name: "Metadata Client",
      kind: "metadata-document",
      metadataHost: new URL(httpsBase).host,
    });
    expect((await call(client, "whoami")).structuredContent).toMatchObject({ loggedIn: true, via: "mcp" });
    await client.close();

    // a document that names another client_id, or a redirect, is refused
    clearMetadataCache();
    metadataDoc = { ...metadataDoc, client_id: `${httpsBase}/other.json` };
    const refused = await fetch(authorizeUrl({ client_id: clientId }), { redirect: "manual" });
    expect(refused.headers.get("location")).toBe("/authorize?error=invalid-client");
    const redirected = await fetch(authorizeUrl({ client_id: `${httpsBase}/redirect.json` }), {
      redirect: "manual",
    });
    expect(redirected.headers.get("location")).toBe("/authorize?error=invalid-client");
  });

  // ── manual flow for the negative cases ──

  const pkce = () => {
    const verifier = randomBytes(32).toString("base64url");
    return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
  };
  const REDIRECT = "http://127.0.0.1:9876/cb";

  function authorizeUrl(params: Record<string, string>): string {
    const u = new URL(`${base}/api/oauth/authorize`);
    for (const [k, v] of Object.entries({
      response_type: "code",
      redirect_uri: REDIRECT,
      code_challenge: pkce().challenge,
      code_challenge_method: "S256",
      state: "st",
      resource: `${base}/mcp/account`,
      ...params,
    }))
      u.searchParams.set(k, v);
    return u.href;
  }

  async function register(name = "Manual Client"): Promise<string> {
    const res = await fetch(`${base}/api/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: name, redirect_uris: [REDIRECT] }),
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { client_id: string }).client_id;
  }

  async function codeFor(clientId: string, challenge: string) {
    const { redirect } = await browserLogin(
      new URL(authorizeUrl({ client_id: clientId, code_challenge: challenge })),
      alice,
    );
    return redirect.searchParams.get("code") ?? "";
  }

  const token = (params: Record<string, string>) =>
    fetch(`${base}/api/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params).toString(),
    });

  it("refuses wrong verifiers, reused codes, other redirect URIs and resources", async () => {
    const clientId = await register();
    const base_ = (code: string, verifier: string) => ({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_verifier: verifier,
      resource: `${base}/mcp/account`,
    });

    let p = pkce();
    let code = await codeFor(clientId, p.challenge);
    let res = await token(base_(code, pkce().verifier));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_grant" });
    // the failed attempt burned the code
    expect((await token(base_(code, p.verifier))).status).toBe(400);

    p = pkce();
    code = await codeFor(clientId, p.challenge);
    expect(
      (await token({ ...base_(code, p.verifier), redirect_uri: "http://127.0.0.1:9876/other" })).status,
    ).toBe(400);

    p = pkce();
    code = await codeFor(clientId, p.challenge);
    res = await token({ ...base_(code, p.verifier), resource: "https://elsewhere.example/mcp" });
    expect(await res.json()).toMatchObject({ error: "invalid_target" });

    p = pkce();
    code = await codeFor(clientId, p.challenge);
    res = await token(base_(code, p.verifier));
    expect(res.status).toBe(200);
    const issued = ((await res.json()) as { access_token: string }).access_token;
    expect((await post("/mcp/account", { authorization: `Bearer ${issued}` })).status).toBe(200);
    // replaying the code fails and revokes the login it issued
    res = await token(base_(code, p.verifier));
    expect(res.status).toBe(400);
    expect((await post("/mcp/account", { authorization: `Bearer ${issued}` })).status).toBe(401);

    // a login authorized for /mcp works there and not on /mcp/account
    p = pkce();
    const forOpen = await browserLogin(
      new URL(authorizeUrl({ client_id: clientId, code_challenge: p.challenge, resource: `${base}/mcp` })),
      alice,
    );
    res = await token({
      ...base_(forOpen.redirect.searchParams.get("code") ?? "", p.verifier),
      resource: `${base}/mcp`,
    });
    expect(res.status).toBe(200);
    const openLogin = ((await res.json()) as { access_token: string }).access_token;
    expect((await post("/mcp", { authorization: `Bearer ${openLogin}` })).status).toBe(200);
    expect((await post("/mcp/account", { authorization: `Bearer ${openLogin}` })).status).toBe(401);

    // authorize: unknown client, unregistered redirect URI, no PKCE, wrong resource
    expect(
      (await fetch(authorizeUrl({ client_id: "mcpc_unknown" }), { redirect: "manual" })).headers.get(
        "location",
      ),
    ).toBe("/authorize?error=invalid-client");
    expect(
      (
        await fetch(authorizeUrl({ client_id: clientId, redirect_uri: "http://127.0.0.1:9876/evil" }), {
          redirect: "manual",
        })
      ).headers.get("location"),
    ).toBe("/authorize?error=invalid-redirect-uri");
    const plain = new URL(
      (
        await fetch(authorizeUrl({ client_id: clientId, code_challenge_method: "plain" }), {
          redirect: "manual",
        })
      ).headers.get("location") ?? "",
    );
    expect(plain.searchParams.get("error")).toBe("invalid_request");
    expect(plain.searchParams.get("state")).toBe("st");
    const target = new URL(
      (
        await fetch(authorizeUrl({ client_id: clientId, resource: "https://elsewhere.example/mcp" }), {
          redirect: "manual",
        })
      ).headers.get("location") ?? "",
    );
    expect(target.searchParams.get("error")).toBe("invalid_target");

    // deny goes back with access_denied
    const { redirect } = await browserLogin(new URL(authorizeUrl({ client_id: clientId })), alice, "deny");
    expect(redirect.searchParams.get("error")).toBe("access_denied");

    // registration: only https or loopback redirect URIs
    const badReg = await fetch(`${base}/api/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "x", redirect_uris: ["http://evil.example/cb"] }),
    });
    expect(badReg.status).toBe(400);
    expect(await badReg.json()).toMatchObject({ error: "invalid_redirect_uri" });
  });

  it("folder_share: list, add by email (granted / invited), change a role, inherited, remove, leave", async () => {
    const bob = await createTestUser(srv.services.sql, { name: "Bob" });
    const client = await connect("/mcp", { headers: alice.headers });
    await call(client, "folders", { action: "create", path: "shared/sub" });
    const personal = await call(client, "folder_share", { action: "list", path: "shared" });
    expect(personal.structuredContent).toMatchObject({ ok: true, role: "owner", shared: false, invites: [] });
    const folderId = (personal.structuredContent as { id: string }).id;
    const add = await call(client, "folder_share", {
      action: "add",
      path: "shared",
      who: bob.user.email,
      role: "editor",
    });
    expect(add.structuredContent).toMatchObject({ status: "granted", member: { role: "editor" } });
    const invite = await call(client, "folder_share", {
      action: "add",
      path: "shared",
      who: "Pat@Example.test",
    });
    expect(invite.structuredContent).toMatchObject({
      status: "invited",
      invite: { email: "pat@example.test" },
    });
    const change = await call(client, "folder_share", {
      action: "add",
      path: "shared",
      who: bob.user.id,
      role: "owner",
    });
    expect(change.structuredContent).toMatchObject({ status: "granted", member: { role: "owner" } });
    expect(
      (await call(client, "folder_share", { action: "add", path: "shared", who: "u_nobody" }))
        .structuredContent,
    ).toMatchObject({ error: "invalid-request" });
    // the subfolder inherits; an inherited role is not removed there
    const sub = await call(client, "folder_share", { action: "list", path: "shared/sub" });
    expect(sub.structuredContent).toMatchObject({ shared: true });
    const bobSub = (sub.structuredContent as unknown as FolderMembersResponse).members.find(
      (m) => m.user.id === bob.user.id,
    );
    expect(bobSub).toMatchObject({ role: "owner", direct: null, inheritedFrom: { name: "shared" } });
    expect(
      (await call(client, "folder_share", { action: "remove", path: "shared/sub", who: bob.user.id }))
        .structuredContent,
    ).toMatchObject({ error: "inherited" });
    expect(
      (await call(client, "folder_share", { action: "remove", path: "shared", who: "pat@example.test" }))
        .structuredContent,
    ).toMatchObject({ ok: true, removed: "invite" });
    expect(
      (await call(client, "folder_share", { action: "list", path: "shared", folderId })).structuredContent,
    ).toMatchObject({ error: "invalid-request" });
    await client.close();

    // Bob reaches it by id (it is not in his tree) and leaves
    const asBob = await connect("/mcp", { headers: bob.headers });
    expect((await call(asBob, "folder_share", { action: "list", folderId })).structuredContent).toMatchObject(
      { role: "owner" },
    );
    expect(
      (await call(asBob, "folder_share", { action: "leave", folderId })).structuredContent,
    ).toMatchObject({
      ok: true,
      left: true,
    });
    expect((await call(asBob, "folder_share", { action: "list", folderId })).structuredContent).toMatchObject(
      {
        error: "not-found",
      },
    );
    await asBob.close();
    // Alice is the last owner now
    const again = await connect("/mcp", { headers: alice.headers });
    expect(
      (await call(again, "folder_share", { action: "leave", path: "shared" })).structuredContent,
    ).toMatchObject({ error: "last-owner" });
    await again.close();
  });

  it("shared folders: links, contents through a link, upload by id, moving and unfiling as owner", async () => {
    const bob = await createTestUser(srv.services.sql, { name: "Bob" });
    const client = await connect("/mcp", { headers: alice.headers });
    await call(client, "folders", { action: "create", path: "team" });
    await call(client, "folder_share", { action: "add", path: "team", who: bob.user.email, role: "editor" });
    const created = (await call(client, "folder_links", { action: "create", path: "team", role: "viewer" }))
      .structuredContent as { id: string; created: boolean; link: { url: string; token: string } };
    expect(created).toMatchObject({
      created: true,
      link: { url: expect.stringMatching(/\/f\/[0-9a-z]{12}#sdf_/) },
    });
    const again = (await call(client, "folder_links", { action: "create", path: "team", role: "viewer" }))
      .structuredContent as { created: boolean; link: { token: string } };
    expect(again).toMatchObject({ created: false, link: { token: created.link.token } });
    await client.close();

    // Bob uploads into the shared folder by id (restricted by default) and cannot take it out again.
    const asBob = await connect("/mcp", { headers: bob.headers });
    const up = (
      await call(asBob, "upload_doc", {
        files: [{ path: "index.md", content: "# Team doc" }],
        folder: created.id,
      })
    ).structuredContent as { id: string; linkMode: string };
    expect(up.linkMode).toBe("restricted");
    // Not an owner of the folder: a personal place only files it in his own list; it stays in team.
    expect((await call(asBob, "move_doc", { doc: up.id, folder: "/" })).structuredContent).toMatchObject({
      ok: true,
      movedOut: false,
      stillIn: [created.id],
    });
    // Moving out explicitly (from) stays an owner right.
    expect(
      (await call(asBob, "move_doc", { doc: up.id, folder: "/", from: created.id })).structuredContent,
    ).toMatchObject({ error: "forbidden" });
    expect(
      (await call(asBob, "unfile_doc", { doc: up.id, folderId: created.id })).structuredContent,
    ).toMatchObject({ error: "forbidden" });
    const still = (await call(asBob, "folder_contents", { folderId: created.id })).structuredContent as {
      docs: { id: string }[];
    };
    expect(still.docs.map((d) => d.id)).toContain(up.id);
    await asBob.close();

    // Anyone with the link sees the contents (no login).
    const anon = await connect("/mcp");
    const contents = (await call(anon, "folder_contents", { link: created.link.url })).structuredContent as {
      role: string;
      via: string;
      docs: { id: string; role: string }[];
    };
    expect(contents).toMatchObject({ role: "viewer", via: "link" });
    expect(contents.docs.map((d) => d.id)).toContain(up.id);
    await anon.close();

    const owner = await connect("/mcp", { headers: alice.headers });
    const rotated = (
      await call(owner, "folder_links", { action: "rotate", folderId: created.id, role: "viewer" })
    ).structuredContent as { link: { token: string } };
    expect(rotated.link.token).not.toBe(created.link.token);
    const stale = await connect("/mcp");
    expect(
      (await call(stale, "folder_contents", { link: created.link.url })).structuredContent,
    ).toMatchObject({
      error: "not-found",
    });
    await stale.close();
    expect((await call(owner, "unfile_doc", { doc: up.id, path: "team" })).structuredContent).toMatchObject({
      ok: true,
      removed: true,
    });
    expect(
      (await call(owner, "folder_links", { action: "revoke", path: "team", role: "viewer" }))
        .structuredContent,
    ).toMatchObject({ ok: true, revoked: "viewer" });
    expect(
      (
        (await call(owner, "folder_links", { action: "list", path: "team" })).structuredContent as {
          links: unknown[];
        }
      ).links,
    ).toEqual([]);
    await owner.close();
  });

  it("folder links: doc tools without login, organising for logged-in link holders, no leaks", async () => {
    const carol = await createTestUser(srv.services.sql, { name: "Carol" });
    const owner = await connect("/mcp", { headers: alice.headers });
    await call(owner, "folders", { action: "create", path: "lab/sub" });
    const editor = (await call(owner, "folder_links", { action: "create", path: "lab", role: "editor" }))
      .structuredContent as { id: string; link: { url: string; token: string } };
    const viewer = (await call(owner, "folder_links", { action: "create", path: "lab", role: "viewer" }))
      .structuredContent as { link: { url: string; token: string } };
    const filed = (await call(owner, "upload_doc", { files: page("Lab doc"), folder: "lab/sub" }))
      .structuredContent as { id: string; linkMode: string };
    expect(filed.linkMode).toBe("restricted");
    await owner.close();
    const secrets = [editor.link.token, viewer.link.token];
    const leaks = (r: ToolResult) => secrets.some((t) => JSON.stringify(r).includes(t));

    // Anonymous: the folder link opens the restricted doc for reading, commenting and (editor) editing.
    const anon = await connect("/mcp");
    expect((await call(anon, "get_doc", { doc: filed.id })).structuredContent).toMatchObject({
      error: "restricted",
    });
    const meta = await call(anon, "get_doc", { doc: filed.id, folderLink: viewer.link.url });
    expect(meta.structuredContent).toMatchObject({ id: filed.id, title: "Lab doc" });
    const comment = await call(anon, "add_comment", {
      doc: filed.id,
      folderLink: viewer.link.url,
      body: "Seen through the folder",
    });
    expect(comment.isError).toBeFalsy();
    const threads = await call(anon, "list_comments", { doc: filed.id, folderLink: viewer.link.token });
    expect(JSON.stringify(threads.structuredContent)).toContain("Seen through the folder");
    expect(
      (await call(anon, "download_doc", { doc: filed.id, folderLink: viewer.link.url })).isError,
    ).toBeFalsy();
    const viewerEdit = await call(anon, "upload_doc", {
      files: page("Lab v2"),
      doc: filed.id,
      folderLink: viewer.link.url,
    });
    expect(viewerEdit.structuredContent).toMatchObject({ error: "forbidden" });
    const edited = await call(anon, "upload_doc", {
      files: page("Lab v2"),
      doc: filed.id,
      folderLink: editor.link.url,
    });
    expect(edited.structuredContent).toMatchObject({ action: "updated", version: 2 });
    // ...but never owner settings, and uploading into the folder needs a login.
    expect(
      (await call(anon, "upload_doc", { files: page("Anon into lab"), folder: editor.link.url }))
        .structuredContent,
    ).toMatchObject({ error: "login-required" });
    // A sub path through the link, without login.
    const sub = await call(anon, "folder_contents", { link: editor.link.url, path: "lab/sub" });
    expect(sub.structuredContent).toMatchObject({ folder: { name: "sub" }, via: "link", role: "editor" });
    // Another server's link is refused (its token is never presented here); a broken one is not echoed.
    const foreignToken = editor.link.token;
    const foreign = await call(anon, "get_doc", {
      doc: filed.id,
      folderLink: `https://other.example/f/${editor.id}#${foreignToken}`,
    });
    expect(foreign.structuredContent).toMatchObject({ error: "foreign-server" });
    const broken = await call(anon, "folder_contents", { link: `${base}/f/${editor.id}#sdf_broken` });
    expect(broken.structuredContent).toMatchObject({ error: "invalid-request" });
    expect(JSON.stringify(broken)).not.toContain("sdf_broken");
    for (const r of [meta, comment, threads, edited, sub, foreign]) expect(leaks(r)).toBe(false);
    await anon.close();

    // Carol is logged in but no member: the editor link lets her upload and organise inside lab.
    const asCarol = await connect("/mcp", { headers: carol.headers });
    expect(
      (await call(asCarol, "upload_doc", { files: page("Carol"), folder: "lab/sub" })).structuredContent,
    ).toMatchObject({ error: "not-found" });
    const results: ToolResult[] = [];
    const up = await call(asCarol, "upload_doc", {
      files: page("Carol"),
      folder: "lab/sub",
      folderLink: editor.link.url,
    });
    results.push(up);
    expect(up.structuredContent).toMatchObject({
      role: "owner",
      linkMode: "restricted",
      folder: "lab/sub",
    });
    const carolDoc = (up.structuredContent as { id: string }).id;
    const byLink = await call(asCarol, "upload_doc", { files: page("Carol 2"), folder: editor.link.url });
    results.push(byLink);
    expect(byLink.structuredContent).toMatchObject({ role: "owner", folder: "lab" });
    const made = await call(asCarol, "folders", {
      action: "create",
      path: "lab/sub/new",
      folderLink: editor.link.url,
    });
    results.push(made);
    expect(made.structuredContent).toMatchObject({ ok: true, path: "lab/sub/new", created: ["lab/sub/new"] });
    const renamed = await call(asCarol, "folders", {
      action: "rename",
      path: "lab/sub/new",
      name: "renamed",
      folderLink: editor.link.url,
    });
    results.push(renamed);
    expect(renamed.structuredContent).toMatchObject({ ok: true, path: "lab/sub/renamed" });
    const within = await call(asCarol, "move_doc", {
      doc: carolDoc,
      folder: "lab/sub/renamed",
      folderLink: editor.link.url,
    });
    results.push(within);
    expect(within.structuredContent).toMatchObject({ ok: true, folder: "lab/sub/renamed" });
    // Out of the workspace: owners only, also with the link; personal filing keeps it in the folder.
    expect(
      (
        await call(asCarol, "move_doc", {
          doc: carolDoc,
          folder: "/",
          from: "lab/sub/renamed",
          folderLink: editor.link.url,
        })
      ).structuredContent,
    ).toMatchObject({ error: "forbidden" });
    const personal = await call(asCarol, "move_doc", {
      doc: carolDoc,
      folder: "/",
      folderLink: editor.link.url,
    });
    results.push(personal);
    expect(personal.structuredContent).toMatchObject({ ok: true, movedOut: false });
    const kept = (await call(asCarol, "folder_contents", { link: editor.link.url, path: "lab/sub/renamed" }))
      .structuredContent as { docs: { id: string }[] };
    expect(kept.docs.map((d) => d.id)).toContain(carolDoc);
    expect(
      (
        await call(asCarol, "folders", {
          action: "delete",
          path: "lab/sub/renamed",
          folderLink: editor.link.url,
        })
      ).structuredContent,
    ).toMatchObject({ error: "forbidden" });
    // A viewer link does not let her upload.
    expect(
      (await call(asCarol, "upload_doc", { files: page("No"), folder: "lab", folderLink: viewer.link.url }))
        .structuredContent,
    ).toMatchObject({ error: "forbidden" });
    for (const r of results) expect(leaks(r)).toBe(false);
    await asCarol.close();
  });

  it("holds the account's token limit when codes approved side by side are redeemed", async () => {
    const bob = await createTestUser(srv.services.sql, { name: "Bob" });
    // Bob's CLI login counts; fill up to one below the limit
    for (let i = 0; i < LIMITS.maxTokensPerUser - 2; i++)
      await createAuthToken(srv.services.sql, { userId: bob.user.id, kind: "pat", name: `t${i}` });
    const clientId = await register("Limit Client");
    const approved = [];
    for (let i = 0; i < 2; i++) {
      const p = pkce();
      const { redirect } = await browserLogin(
        new URL(authorizeUrl({ client_id: clientId, code_challenge: p.challenge })),
        bob,
      );
      approved.push({ code: redirect.searchParams.get("code") ?? "", verifier: p.verifier });
    }
    const redeem = (a: { code: string; verifier: string }) =>
      token({
        grant_type: "authorization_code",
        code: a.code,
        client_id: clientId,
        redirect_uri: REDIRECT,
        code_verifier: a.verifier,
        resource: `${base}/mcp/account`,
      });
    expect((await redeem(approved[0]!)).status).toBe(200);
    const second = await redeem(approved[1]!);
    expect(second.status).toBe(400);
    expect(await second.json()).toMatchObject({ error: "invalid_grant" });
    const [{ n } = { n: 0 }] = await srv.services.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM auth_tokens
      WHERE user_id = ${bob.user.id} AND kind IN ('pat', 'cli', 'mcp')`;
    expect(n).toBe(LIMITS.maxTokensPerUser);
  });

  it("with login off: /mcp refuses bearer tokens, account tools say login-disabled, no OAuth", async () => {
    const auth = srv.services.config.auth;
    srv.services.config.auth = null;
    try {
      // credentials cannot authenticate: refused, not served anonymously
      const withToken = await post("/mcp", alice.headers);
      expect(withToken.status).toBe(401);
      expect(withToken.headers.get("www-authenticate")).toContain('error="invalid_token"');
      expect((await post("/mcp", { authorization: "Bearer invalid" })).status).toBe(401);
      const client = await connect("/mcp");
      expect((await call(client, "whoami")).structuredContent).toMatchObject({
        loggedIn: false,
        loginEnabled: false,
      });
      expect((await call(client, "list_docs")).structuredContent).toMatchObject({ error: "login-disabled" });
      await client.close();
      expect((await post("/mcp/account")).status).toBe(404);
      expect((await fetch(`${base}/.well-known/oauth-authorization-server`)).status).toBe(404);
      expect((await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).status).toBe(404);
      expect((await fetch(`${base}/api/oauth/register`, { method: "POST", body: "{}" })).status).toBe(404);
    } finally {
      srv.services.config.auth = auth;
    }
  });

  it("MCP_ENABLED=false turns off the MCP and OAuth endpoints", async () => {
    const off = await startServer(
      { ...loadConfig({ ...process.env, MCP_ENABLED: "false" }), host: "127.0.0.1" },
      { port: 0, sweeperIntervalMs: 3_600_000 },
    );
    try {
      off.services.config.publicUrl = off.url;
      off.services.config.auth = testAuthConfig(off.url);
      expect((await fetch(`${off.url}/mcp`, { method: "POST", body: rpc() })).status).toBe(404);
      expect((await fetch(`${off.url}/mcp/account`, { method: "POST", body: rpc() })).status).toBe(404);
      expect((await fetch(`${off.url}/.well-known/oauth-authorization-server`)).status).toBe(404);
      expect((await fetch(`${off.url}/api/oauth/authorize`)).status).toBe(404);
      expect(((await (await fetch(`${off.url}/api/about`)).json()) as AboutResponse).mcp).toBeNull();
    } finally {
      await off.close();
    }
  });
});
