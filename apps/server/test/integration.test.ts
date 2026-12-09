/**
 * End-to-end test against the real Postgres + S3 from docker-compose.dev.yaml (skipped when unreachable).
 * Starts the server in-process on a random port.
 */
import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import { connect as tcpConnect, type AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type {
  CheckResponse,
  Comment,
  CommentListResponse,
  DocMeta,
  PageContent,
  ServerMessage,
  UploadReceipt,
  Webhook,
  WebhookPayload,
} from "@sharedoc/shared";
import { startServer, type RunningServer } from "../src/app.ts";
import { parseTrustedProxies } from "../src/clientip.ts";
import { loadConfig } from "../src/config.ts";
import { createDbProbe } from "../src/db.ts";
import { parsePage } from "../src/anchors.ts";
import { drainPendingDeletions } from "../src/docs.ts";
import { CSP_META, RAW_CSP } from "../src/policy.ts";
import { sweepExpired } from "../src/sweeper.ts";
import { maximalDrawingShapes, smallSketch } from "./helpers/drawing.ts";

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
if (!infra) console.warn("[integration] Postgres/S3 not reachable — run `pnpm infra`. Skipping.");

let srv: RunningServer;
let base: string;

interface Res<T> {
  status: number;
  body: T;
  headers: Headers;
}
async function api<T = unknown>(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Res<T>> {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* raw html */
  }
  return { status: res.status, body: parsed as T, headers: res.headers };
}

const alice = { name: "Alice", kind: "human" as const, id: "alice-0001" };
const bot = { name: "Reviewer bot", kind: "agent" as const, id: "agent-0001" };
const ET = "x-sharedoc-edit-token";

const HTML_V1 = `<!doctype html><html><head><title>Plan v1</title></head><body>
<h1 id="top">Launch plan</h1>
<p>We ship on Monday. Budget is TBD.</p>
<p>Risks: TBD</p>
<ul id="list"><li>Alpha</li><li>Beta</li></ul>
<script>document.title += "";</script>
</body></html>`;

class Client {
  ws: WebSocket;
  all: ServerMessage[] = [];
  messages: ServerMessage[] = [];
  closed: Promise<{ code: number; reason: string }>;
  private waiters: { pred: (m: ServerMessage) => boolean; resolve: (m: ServerMessage) => void }[] = [];
  constructor(url: string, headers: Record<string, string> = {}) {
    this.ws = new WebSocket(url, { headers });
    this.ws.on("error", () => {});
    this.ws.on("message", (d) => {
      const msg = JSON.parse(d.toString()) as ServerMessage;
      this.messages.push(msg);
      this.all.push(msg);
      this.waiters = this.waiters.filter((w) => (w.pred(msg) ? (w.resolve(msg), false) : true));
    });
    this.closed = new Promise((resolve) =>
      this.ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() })),
    );
  }
  open() {
    return new Promise<void>((resolve, reject) => {
      if (this.ws.readyState === WebSocket.OPEN) return resolve();
      this.ws.once("open", () => resolve());
      this.ws.once("error", reject);
    });
  }
  send(m: unknown) {
    this.ws.send(typeof m === "string" ? m : JSON.stringify(m));
  }
  next<T extends ServerMessage["type"]>(
    type: T,
    extra: (m: Extract<ServerMessage, { type: T }>) => boolean = () => true,
    timeout = 5000,
  ) {
    const found = this.messages.find(
      (m) => m.type === type && extra(m as Extract<ServerMessage, { type: T }>),
    );
    if (found) {
      this.messages.splice(this.messages.indexOf(found), 1);
      return Promise.resolve(found as Extract<ServerMessage, { type: T }>);
    }
    return new Promise<Extract<ServerMessage, { type: T }>>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timeout waiting for ${type}`)), timeout);
      this.waiters.push({
        pred: (m) => m.type === type && extra(m as Extract<ServerMessage, { type: T }>),
        resolve: (m) => {
          clearTimeout(t);
          this.messages.splice(this.messages.indexOf(m), 1);
          resolve(m as Extract<ServerMessage, { type: T }>);
        },
      });
    });
  }
}
const wsUrl = (id: string, q = "") => `${base.replace("http", "ws")}/api/docs/${id}/ws${q}`;

describe.skipIf(!infra)("sharedoc server (integration)", () => {
  beforeAll(async () => {
    const config = {
      ...loadConfig(),
      allowPrivateWebhooks: true,
      sessionSecret: "integration-secret",
      host: "127.0.0.1",
    };
    srv = await startServer(config, { port: 0, webhookRetryDelaysMs: [50, 100] });
    base = srv.url;
    srv.services.config.publicUrl = base;
  });
  afterAll(async () => {
    await srv?.close();
  });

  it("health, 404s and malformed JSON are ApiErrors", async () => {
    const health = await api("GET", "/api/health");
    expect(health.status).toBe(200);
    expect(health.body).toMatchObject({ ok: true, checks: { server: "ok", database: "ok", storage: "ok" } });
    expect((await api("GET", "/api/health/live")).body).toEqual({ ok: true });
    // An aborted probe retires its connection; the next ping opens a fresh one.
    const probe = createDbProbe(srv.services.config.databaseUrl);
    await probe.ping(new AbortController().signal);
    const ctrl = new AbortController();
    const aborted = probe.ping(ctrl.signal);
    ctrl.abort();
    await aborted.catch(() => {});
    await probe.ping(new AbortController().signal);
    await probe.close();
    const nf = await api("GET", "/api/docs/aaaaaaaaaaaa");
    expect(nf.status).toBe(404);
    expect(nf.body).toMatchObject({ ok: false, status: 404, error: "not-found" });
    expect((await api("GET", "/api/whatever")).body).toMatchObject({ error: "not-found" });
    const bad = await api("POST", "/api/docs", "{nope");
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ ok: false, error: "invalid-request" });
    const schema = await api("POST", "/api/docs", { files: [] });
    expect(schema.status).toBe(400);
    const cors = await fetch(`${base}/api/health`, {
      method: "OPTIONS",
      headers: { origin: "https://elsewhere.dev", "access-control-request-method": "GET" },
    });
    expect(cors.headers.get("access-control-allow-origin")).toBe("*");
    expect(cors.headers.get("access-control-allow-credentials")).toBeNull();
    expect((await api<string>("GET", "/llms.txt")).body).toContain(`${base}/api/docs`);
    expect((await api<string>("GET", "/skill.md")).body).toContain("name: sharedoc");
  });

  it("creates HTML, Markdown and multi-page docs; serves pages, source and raw", async () => {
    const html = await api<UploadReceipt>("POST", "/api/docs", {
      files: [{ path: "index.html", content: HTML_V1 }],
    });
    expect(html.status).toBe(201);
    expect(html.body).toMatchObject({
      ok: true,
      action: "created",
      version: 1,
      protected: false,
      expiresAt: null,
    });
    expect(html.body.id).toMatch(/^[0-9a-z]{12}$/);
    expect(html.body.editToken).toMatch(/^sde_[A-Za-z0-9]{32,}$/);
    expect(html.body.url).toBe(`${base}/d/${html.body.id}`);
    expect(html.body.editUrl).toBe(`${base}/d/${html.body.id}/edit#${html.body.editToken}`);
    expect(html.body.pages[0]).toMatchObject({ path: "index.html", kind: "html", title: "Plan v1" });

    const md = await api<UploadReceipt>("POST", "/api/docs", {
      files: [{ path: "notes.md", content: "# Notes\n\n- [ ] task\n" }],
      expiresIn: "7d",
    });
    expect(md.body.pages[0]).toMatchObject({ kind: "markdown", title: "Notes" });
    expect(new Date(md.body.expiresAt ?? 0).getTime()).toBeGreaterThan(Date.now() + 6 * 86400_000);
    const mdPage = await api<PageContent>("GET", `/api/docs/${md.body.id}/pages`);
    expect(mdPage.body.html).toContain('<h1 id="notes">Notes</h1>');

    const multi = await api<UploadReceipt>("POST", "/api/docs", {
      title: "Handbook",
      files: [
        { path: "guide/setup.html", content: "<title>Setup</title><p>Install it</p>" },
        { path: "index.md", content: "# Home\n\nSee [setup](guide/setup.html)." },
      ],
    });
    expect(multi.body.pages.map((p) => p.path)).toEqual(["index.md", "guide/setup.html"]);
    const meta = await api<DocMeta>("GET", `/api/docs/${multi.body.id}`);
    expect(meta.body).toMatchObject({
      locked: false,
      title: "Handbook",
      entry: "index.md",
      version: 1,
      owner: false,
    });
    const owned = await api<DocMeta>("GET", `/api/docs/${multi.body.id}`, undefined, {
      [ET]: multi.body.editToken ?? "",
    });
    expect(owned.body).toMatchObject({ owner: true });
    const sub = await api<PageContent>("GET", `/api/docs/${multi.body.id}/pages?path=guide/setup.html`);
    expect(sub.body).toMatchObject({ path: "guide/setup.html", title: "Setup", version: 1 });
    expect((await api("GET", `/api/docs/${multi.body.id}/pages?path=missing.html`)).status).toBe(404);
    const src = await api<{ files: { path: string; content: string }[] }>(
      "GET",
      `/api/docs/${multi.body.id}/source`,
    );
    expect(src.body.files.find((f) => f.path === "index.md")?.content).toContain("# Home");

    const raw = await fetch(`${base}/d/${multi.body.id}/raw/guide/setup.html`);
    expect(raw.status).toBe(200);
    expect(raw.headers.get("content-security-policy")).toBe(RAW_CSP);
    expect(raw.headers.get("cache-control")).toBe("no-store");
    expect(raw.headers.get("x-content-type-options")).toBe("nosniff");
    expect(raw.headers.get("x-sharedoc-version")).toBe("1");
    expect(await raw.text()).toContain("Install it");
    expect((await fetch(`${base}/d/${multi.body.id}/raw/..%2F..%2Fetc%2Fpasswd.html`)).status).toBe(404);

    // a name that cannot be a page path is refused with a message that says why
    const refused = await api<{ error: string; issues: unknown[] }>("POST", "/api/docs", {
      files: [{ path: "Plan #2.html", content: "<p>x</p>" }],
    });
    expect(refused.status).toBe(400);
    expect(refused.body.issues).toEqual([
      {
        path: "files.0.path",
        code: "path-characters",
        message:
          "The file name “Plan #2.html” contains a character that cannot be used: #. Rename the file without it.",
      },
    ]);

    // file names keep their spaces, brackets and letters, in page paths, raw URLs and downloads
    const name = "ADRs (1) – Übersicht's.html";
    const named = await api<UploadReceipt>("POST", "/api/docs", {
      files: [{ path: `notes/${name}`, content: "<title>ADRs</title><p>Decided</p>" }],
    });
    expect(named.status).toBe(201);
    expect(named.body.pages[0]).toMatchObject({ path: `notes/${name}`, title: "ADRs" });
    const namedRaw = await fetch(`${base}/d/${named.body.id}/raw/notes/${encodeURIComponent(name)}`);
    expect(await namedRaw.text()).toContain("Decided");
    const namedFile = await fetch(`${base}/api/docs/${named.body.id}/source/file`);
    expect(namedFile.headers.get("content-disposition")).toBe(
      `attachment; filename="ADRs _1_ _ _bersicht_s.html"; filename*=UTF-8''ADRs%20%281%29%20%E2%80%93%20%C3%9Cbersicht%27s.html`,
    );
    expect((await fetch(`${base}/d/${multi.body.id}/raw?version=9`)).status).toBe(404);
  });

  it("check reports violations; create rejects them with 422", async () => {
    const files = [
      {
        path: "index.html",
        content: '<p>x</p>\n<iframe src="https://x"></iframe>\n<script src="https://cdn/x.js"></script>',
      },
    ];
    const check = await api<CheckResponse>("POST", "/api/check", { files });
    expect(check.status).toBe(200);
    expect(check.body.ok).toBe(false);
    expect(check.body.issues.map((i) => [i.code, i.line])).toEqual([
      ["iframe", 2],
      ["external-script", 3],
    ]);
    const create = await api<{ error: string; issues: unknown[] }>("POST", "/api/docs", { files });
    expect(create.status).toBe(422);
    expect(create.body.error).toBe("policy-violation");
    expect(create.body.issues).toHaveLength(2);
    const noIndex = await api<{ issues: { code: string }[] }>("POST", "/api/docs", {
      files: [
        { path: "a.md", content: "a" },
        { path: "b.md", content: "b" },
      ],
    });
    expect(noIndex.body.issues.map((i) => i.code)).toEqual(["missing-index"]);
  });

  it("password gates everything; unlock, tokens, cookie, rate limit, password change", async () => {
    const created = await api<UploadReceipt>("POST", "/api/docs", {
      files: [{ path: "index.md", content: "# Secret\n\ntext" }],
      password: "open-sesame",
    });
    const { id, editToken } = created.body;
    expect(created.body.protected).toBe(true);
    expect((await api("GET", `/api/docs/${id}`)).body).toEqual({ id, locked: true, protected: true });
    expect((await api("GET", `/api/docs/${id}/pages`)).body).toMatchObject({ status: 401, error: "locked" });
    expect((await api("GET", `/api/docs/${id}/comments`)).status).toBe(401);
    expect((await api("GET", `/d/${id}/raw`)).body).toMatchObject({ error: "locked" });
    expect((await api("POST", `/api/docs/${id}/unlock`, { password: "wrong" })).body).toMatchObject({
      status: 401,
      error: "wrong-password",
    });

    const unlock = await api<{ accessToken: string }>("POST", `/api/docs/${id}/unlock`, {
      password: "open-sesame",
    });
    expect(unlock.status).toBe(200);
    const cookie = unlock.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(new RegExp(`^sd_access_${id}=`));
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    const token = unlock.body.accessToken;
    expect(
      (await api<DocMeta>("GET", `/api/docs/${id}`, undefined, { "x-sharedoc-access": token })).body.locked,
    ).toBe(false);
    expect(
      (await api("GET", `/api/docs/${id}/pages`, undefined, { cookie: `sd_access_${id}=${token}` })).status,
    ).toBe(200);
    expect(
      (await api("GET", `/api/docs/${id}/pages`, undefined, { "x-sharedoc-password": "open-sesame" })).status,
    ).toBe(200);
    expect((await api("GET", `/d/${id}/raw`, undefined, { [ET]: editToken ?? "" })).status).toBe(200);

    // WebSocket: locked without access, ok with ?access=
    const lockedWs = new Client(wsUrl(id));
    expect((await lockedWs.closed).code).toBe(4401);
    const okWs = new Client(wsUrl(id, `?access=${token}`));
    await okWs.open();

    // Changing the password invalidates old tokens and kicks room members
    const patched = await api<DocMeta>(
      "PATCH",
      `/api/docs/${id}`,
      { password: "new-password" },
      { [ET]: editToken ?? "" },
    );
    expect(patched.body).toMatchObject({ locked: false, protected: true, owner: true });
    expect((await okWs.closed).code).toBe(4401);
    expect(
      (await api<DocMeta>("GET", `/api/docs/${id}`, undefined, { "x-sharedoc-access": token })).body.locked,
    ).toBe(true);
    // Removing the password opens it
    await api("PATCH", `/api/docs/${id}`, { password: null }, { [ET]: editToken ?? "" });
    expect((await api<DocMeta>("GET", `/api/docs/${id}`)).body).toMatchObject({
      locked: false,
      protected: false,
    });
    // Settings need the edit token
    expect((await api("PATCH", `/api/docs/${id}`, { title: "x" })).status).toBe(403);
    expect((await api("PATCH", `/api/docs/${id}`, { title: "x" }, { [ET]: "sde_wrong" })).body).toMatchObject(
      { error: "forbidden" },
    );

    // Rate limit on unlock (10/min per ip+doc)
    const rl = await api<UploadReceipt>("POST", "/api/docs", {
      files: [{ path: "index.md", content: "x" }],
      password: "abcd1234",
    });
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++)
      statuses.push((await api("POST", `/api/docs/${rl.body.id}/unlock`, { password: "nope" })).status);
    expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(statuses[10]).toBe(429);

    // Behind a trusted proxy the limit is per forwarded client, not per proxy address
    const unlockFrom = (xff?: string) =>
      api(
        "POST",
        `/api/docs/${rl.body.id}/unlock`,
        { password: "nope" },
        xff ? { "x-forwarded-for": xff } : {},
      ).then((r) => r.status);
    expect(await unlockFrom("198.51.100.1")).toBe(429); // not trusted yet: header ignored, still the loopback key
    srv.services.config.trustedProxies = parseTrustedProxies("loopback");
    try {
      expect(await unlockFrom("198.51.100.1")).toBe(401);
      for (let i = 0; i < 10; i++) await unlockFrom("198.51.100.2");
      // entries left of the proxy-appended one are client-controlled and never used as the key
      expect(await unlockFrom("203.0.113.50, 198.51.100.2")).toBe(429);
      expect(await unlockFrom("198.51.100.1")).toBe(401);
      expect(await unlockFrom()).toBe(429); // no header: the proxy's own address
    } finally {
      srv.services.config.trustedProxies = null;
    }
  });

  describe("comments, realtime, webhooks, versions", () => {
    let id: string;
    let editToken: string;
    let hookServer: Server;
    const deliveries: { headers: Record<string, string | string[] | undefined>; body: string }[] = [];

    beforeAll(async () => {
      const r = await api<UploadReceipt>("POST", "/api/docs", {
        files: [{ path: "index.html", content: HTML_V1 }],
      });
      id = r.body.id;
      editToken = r.body.editToken ?? "";
      hookServer = createServer((req, res) => {
        let body = "";
        req.on("data", (c: Buffer) => (body += c.toString()));
        req.on("end", () => {
          deliveries.push({ headers: req.headers, body });
          res.writeHead(204).end();
        });
      });
      await new Promise<void>((resolve) => hookServer.listen(0, "127.0.0.1", resolve));
    });
    afterAll(() => new Promise<void>((resolve) => hookServer.close(() => resolve())));

    it("validates API anchors", async () => {
      const post = (anchor: unknown) =>
        api<{ error: string }>("POST", `/api/docs/${id}/comments`, { body: "x", author: bot, anchor });
      expect((await post({ type: "text", exact: "not in the doc" })).body).toMatchObject({
        status: 422,
        error: "anchor-not-found",
      });
      expect((await post({ type: "text", exact: "TBD" })).body).toMatchObject({
        status: 422,
        error: "anchor-ambiguous",
      });
      expect((await post({ type: "element", selector: "li" })).body).toMatchObject({
        error: "anchor-ambiguous",
      });
      expect((await post({ type: "element", selector: "ul[[" })).body).toMatchObject({
        error: "anchor-not-found",
      });
      expect((await post({ type: "text", exact: "x", page: "other.html" })).body).toMatchObject({
        error: "anchor-not-found",
      });
      expect((await post({ type: "text", exact: "document.title" })).body).toMatchObject({
        error: "anchor-not-found",
      });
      const reply = await api("POST", `/api/docs/${id}/comments`, {
        body: "x",
        author: bot,
        parentId: "zzzzzzzzzzzz",
      });
      expect(reply.status).toBe(404);
    });

    it("comments + replies + reactions + resolve, broadcast live and delivered to webhooks", async () => {
      const hook = await api<Webhook>(
        "POST",
        `/api/docs/${id}/webhooks`,
        {
          url: `http://127.0.0.1:${(hookServer.address() as AddressInfo).port}/hook`,
          secret: "hook-secret-123",
        },
        { [ET]: editToken },
      );
      expect(hook.status).toBe(201);
      expect(hook.body).toMatchObject({ hasSecret: true, lastStatus: null });
      expect(hook.body.events).toHaveLength(7);
      // Readers list only their own webhooks (none here); the edit token's webhook stays hidden.
      expect((await api("GET", `/api/docs/${id}/webhooks`)).body).toEqual([]);
      expect(
        (await api("POST", `/api/docs/${id}/webhooks`, { url: "ftp://x" }, { [ET]: editToken })).status,
      ).toBe(400);

      // Two browser tabs
      const a = new Client(wsUrl(id));
      const b = new Client(wsUrl(id));
      await Promise.all([a.open(), b.open()]);
      a.send({ type: "hello", clientId: alice.id, name: alice.name, kind: "human" });
      const welcomeA = await a.next("welcome");
      expect(welcomeA).toMatchObject({ self: { name: "Alice", color: "#e11d48" }, peers: [], version: 1 });
      b.send({ type: "hello", clientId: "bob-00000001", name: "Bob" });
      const welcomeB = await b.next("welcome");
      expect(welcomeB.peers.map((p) => p.name)).toEqual(["Alice"]);
      expect(welcomeB.self.color).toBe("#ea580c"); // least-used colour
      expect((await a.next("peer.join")).peer.name).toBe("Bob");

      const state = {
        page: "index.html",
        cursor: { selector: "body > p:nth-of-type(1)", fx: 0.5, fy: 0.2 },
        selection: null,
        viewport: null,
        following: null,
      };
      b.send({ type: "presence", state });
      expect(await a.next("peer.update")).toMatchObject({ connId: welcomeB.self.connId, state });
      b.send({ type: "hello", clientId: "bob-00000001", name: "Robert" });
      expect(await a.next("peer.update", (m) => m.name !== undefined)).toMatchObject({ name: "Robert" });
      b.send({ type: "summon" });
      expect(await a.next("summon")).toMatchObject({ by: welcomeB.self.connId, name: "Robert" });
      a.send({ type: "ping" });
      await a.next("pong");
      a.send("not json");
      expect(await a.next("error")).toMatchObject({ error: "invalid-frame" });
      a.send({ type: "presence", state: { page: 5 } });
      await a.next("error");
      // presence is not echoed to the sender
      expect(b.messages.some((m) => m.type === "peer.update" || m.type === "summon")).toBe(false);

      // Root comment anchored to text (API fills prefix/suffix)
      const root = await api<Comment>("POST", `/api/docs/${id}/comments`, {
        body: "Which Monday?",
        author: alice,
        anchor: { type: "text", exact: "We ship on Monday." },
      });
      expect(root.status).toBe(201);
      expect(root.body).toMatchObject({
        parentId: null,
        anchorStatus: "anchored",
        version: 1,
        resolved: false,
        edited: false,
      });
      expect(root.body.anchor).toMatchObject({
        type: "text",
        page: "index.html",
        exact: "We ship on Monday.",
        prefix: "Launch plan ",
        suffix: " Budget is TBD. Risks: TBD Alpha",
      });
      expect((await a.next("comment.created")).comment.id).toBe(root.body.id);
      expect((await b.next("comment.created")).comment.id).toBe(root.body.id);

      // Element anchor + disambiguated text anchor
      const elc = await api<Comment>("POST", `/api/docs/${id}/comments`, {
        body: "Add Gamma",
        author: bot,
        anchor: { type: "element", selector: "#list > li:nth-of-type(2)" },
      });
      expect(elc.body.anchor).toMatchObject({ tag: "li", text: "Beta" });
      const risk = await api<Comment>("POST", `/api/docs/${id}/comments`, {
        body: "List risks",
        author: bot,
        anchor: { type: "text", exact: "TBD", prefix: "Risks: " },
      });
      expect(risk.status).toBe(201);
      const general = await api<Comment>("POST", `/api/docs/${id}/comments`, {
        body: "Looks good overall",
        author: bot,
      });
      expect(general.body).toMatchObject({ anchor: null, anchorStatus: "none" });

      // Replies, re-parenting
      const reply = await api<Comment>("POST", `/api/docs/${id}/comments`, {
        body: "The 3rd",
        author: bot,
        parentId: root.body.id,
      });
      const nested = await api<Comment>("POST", `/api/docs/${id}/comments`, {
        body: "Thanks",
        author: alice,
        parentId: reply.body.id,
      });
      expect(nested.body.parentId).toBe(root.body.id);
      expect(nested.body.anchorStatus).toBe("none");
      expect(
        (
          await api("POST", `/api/docs/${id}/comments`, {
            body: "x",
            author: alice,
            parentId: root.body.id,
            anchor: { type: "text", exact: "Alpha" },
          })
        ).status,
      ).toBe(400);

      // Reactions toggle per author, first-seen order
      const r1 = await api<Comment>("POST", `/api/docs/${id}/comments/${root.body.id}/reactions`, {
        emoji: "👍",
        author: bot,
      });
      await api("POST", `/api/docs/${id}/comments/${root.body.id}/reactions`, { emoji: "🎉", author: alice });
      const r3 = await api<Comment>("POST", `/api/docs/${id}/comments/${root.body.id}/reactions`, {
        emoji: "👍",
        author: alice,
      });
      expect(r1.body.reactions).toEqual([{ emoji: "👍", authors: [{ id: bot.id, name: bot.name }] }]);
      expect(r3.body.reactions).toEqual([
        {
          emoji: "👍",
          authors: [
            { id: bot.id, name: bot.name },
            { id: alice.id, name: alice.name },
          ],
        },
        { emoji: "🎉", authors: [{ id: alice.id, name: alice.name }] },
      ]);
      const r4 = await api<Comment>("POST", `/api/docs/${id}/comments/${root.body.id}/reactions`, {
        emoji: "👍",
        author: bot,
      });
      expect(r4.body.reactions[0]?.authors).toEqual([{ id: alice.id, name: alice.name }]);
      expect(
        (
          await api("POST", `/api/docs/${id}/comments/${root.body.id}/reactions`, {
            emoji: "abc",
            author: bot,
          })
        ).status,
      ).toBe(400);

      // Edit: own only (or edit token)
      expect(
        (await api("PATCH", `/api/docs/${id}/comments/${root.body.id}`, { body: "hijack", author: bot }))
          .body,
      ).toMatchObject({ status: 403, error: "forbidden" });
      const edited = await api<Comment>("PATCH", `/api/docs/${id}/comments/${root.body.id}`, {
        body: "Which Monday exactly?",
        author: alice,
      });
      expect(edited.body).toMatchObject({ body: "Which Monday exactly?", edited: true });
      const byOwner = await api<Comment>(
        "PATCH",
        `/api/docs/${id}/comments/${general.body.id}`,
        { body: "Looks great", author: alice },
        { [ET]: editToken },
      );
      expect(byOwner.status).toBe(200);

      // Resolve / reopen (roots only)
      const resolved = await api<Comment>("PATCH", `/api/docs/${id}/comments/${root.body.id}`, {
        resolved: true,
        author: bot,
      });
      expect(resolved.body).toMatchObject({ resolved: true, resolvedBy: "Reviewer bot" });
      expect(resolved.body.resolvedAt).not.toBeNull();
      expect(
        (await api("PATCH", `/api/docs/${id}/comments/${reply.body.id}`, { resolved: true, author: bot }))
          .status,
      ).toBe(400);
      expect((await a.next("comment.updated", (m) => m.comment.resolved)).comment.id).toBe(root.body.id);

      // Lists and filters
      const all = await api<CommentListResponse>("GET", `/api/docs/${id}/comments`);
      expect(all.body.threads.map((t) => t.id)).toEqual([
        root.body.id,
        elc.body.id,
        risk.body.id,
        general.body.id,
      ]);
      expect(all.body.threads[0]?.replies.map((r) => r.id)).toEqual([reply.body.id, nested.body.id]);
      expect(
        (await api<CommentListResponse>("GET", `/api/docs/${id}/comments?status=open`)).body.threads,
      ).toHaveLength(3);
      expect(
        (await api<CommentListResponse>("GET", `/api/docs/${id}/comments?status=resolved`)).body.threads.map(
          (t) => t.id,
        ),
      ).toEqual([root.body.id]);
      expect(
        (await api<CommentListResponse>("GET", `/api/docs/${id}/comments?page=nope.html`)).body.threads,
      ).toHaveLength(0);
      const reopened = await api<Comment>("PATCH", `/api/docs/${id}/comments/${root.body.id}`, {
        resolved: false,
        author: alice,
      });
      expect(reopened.body).toMatchObject({ resolved: false, resolvedBy: null, resolvedAt: null });

      // Delete: own (?authorId=) or edit token
      expect((await api("DELETE", `/api/docs/${id}/comments/${nested.body.id}`)).status).toBe(403);
      expect(
        (await api("DELETE", `/api/docs/${id}/comments/${nested.body.id}?authorId=${alice.id}`)).status,
      ).toBe(200);
      expect(await a.next("comment.deleted")).toEqual({
        type: "comment.deleted",
        commentId: nested.body.id,
        parentId: root.body.id,
      });

      // Webhooks: signed deliveries
      await srv.services.webhooks.drain();
      const events = deliveries.map((d) => d.headers["x-sharedoc-event"]);
      expect(events).toEqual(
        expect.arrayContaining([
          "comment.created",
          "reaction.changed",
          "comment.updated",
          "comment.resolved",
          "comment.reopened",
          "comment.deleted",
        ]),
      );
      for (const d of deliveries) {
        const expected = `sha256=${createHmac("sha256", "hook-secret-123").update(d.body).digest("hex")}`;
        expect(d.headers["x-sharedoc-signature"]).toBe(expected);
      }
      const created = deliveries
        .map((d) => JSON.parse(d.body) as WebhookPayload)
        .find((p) => p.event === "comment.created" && p.comment?.id === reply.body.id);
      expect(created).toMatchObject({ docId: id, docUrl: `${base}/d/${id}`, version: 1 });
      expect(created?.thread?.id).toBe(root.body.id);
      const hooks = await api<Webhook[]>("GET", `/api/docs/${id}/webhooks`, undefined, { [ET]: editToken });
      expect(hooks.body[0]).toMatchObject({ lastStatus: 204 });
      expect(hooks.body[0]?.lastDeliveryAt).not.toBeNull();

      // New version: one text anchor survives, one disappears, element follows by tag+text
      const v2 = HTML_V1.replace("Risks: TBD", "Risks: none known")
        .replace("<li>Alpha</li>", "<li>Zero</li><li>Alpha</li>")
        .replace("Plan v1", "Plan v2");
      const put = await api<UploadReceipt>(
        "PUT",
        `/api/docs/${id}`,
        { files: [{ path: "index.html", content: v2 }] },
        { [ET]: editToken },
      );
      expect(put.body).toMatchObject({
        action: "updated",
        version: 2,
        comments: { anchored: 2, outdated: 1 },
        editUrl: `${base}/d/${id}/edit#${editToken}`,
      });
      expect(put.body.editToken).toBeUndefined();
      expect((await a.next("doc.updated")).version).toBe(2);
      const after = await api<CommentListResponse>("GET", `/api/docs/${id}/comments`);
      const status = Object.fromEntries(after.body.threads.map((t) => [t.id, t.anchorStatus]));
      expect(status).toEqual({
        [root.body.id]: "anchored",
        [elc.body.id]: "anchored",
        [risk.body.id]: "outdated",
        [general.body.id]: "none",
      });
      expect(after.body.threads.find((t) => t.id === elc.body.id)?.anchor).toMatchObject({
        selector: "#list > li:nth-of-type(3)",
      });
      expect(after.body.version).toBe(2);
      const same = await api<UploadReceipt>(
        "PUT",
        `/api/docs/${id}`,
        { files: [{ path: "index.html", content: v2 }] },
        { [ET]: editToken },
      );
      expect(same.body).toMatchObject({ action: "unchanged", version: 2 });
      expect(
        (await api("PUT", `/api/docs/${id}`, { files: [{ path: "index.html", content: v2 }] })).status,
      ).toBe(403);
      // Old versions stay readable
      expect((await api<PageContent>("GET", `/api/docs/${id}/pages?version=1`)).body.title).toBe("Plan v1");
      expect((await api<DocMeta>("GET", `/api/docs/${id}`)).body).toMatchObject({
        version: 2,
        title: "Plan v2",
        versions: [{ version: 1 }, { version: 2 }],
      });
      // Going back restores the outdated anchor
      const v3 = await api<UploadReceipt>(
        "PUT",
        `/api/docs/${id}`,
        { files: [{ path: "index.html", content: HTML_V1 }] },
        { [ET]: editToken },
      );
      expect(v3.body.comments).toEqual({ anchored: 3, outdated: 0 });
      await srv.services.webhooks.drain();
      expect(deliveries.some((d) => d.headers["x-sharedoc-event"] === "doc.updated")).toBe(true);

      // Leave
      b.ws.close();
      expect((await a.next("peer.leave")).connId).toBe(welcomeB.self.connId);

      // Delete → doc.deleted + close 4410, then 404
      const del = await api("DELETE", `/api/docs/${id}`, undefined, { [ET]: editToken });
      expect(del.status).toBe(200);
      await a.next("doc.deleted");
      expect((await a.closed).code).toBe(4410);
      expect((await api("GET", `/api/docs/${id}`)).status).toBe(404);
      const gone = new Client(wsUrl(id));
      expect((await gone.closed).code).toBe(4404);
    });
  });

  it("PUT applies password / expiresIn atomically with the new version; announces only after commit", async () => {
    const created = await api<UploadReceipt>("POST", "/api/docs", {
      files: [{ path: "index.html", content: "<p>public v1</p>" }],
    });
    const { id, editToken } = created.body;
    const ws = new Client(wsUrl(id));
    await ws.open();
    ws.send({ type: "hello", clientId: "watcher-0001", name: "Watcher" });
    await ws.next("welcome");
    const put = await api<UploadReceipt>(
      "PUT",
      `/api/docs/${id}`,
      {
        files: [{ path: "index.html", content: "<p>secret v2</p>" }],
        password: "new-secret",
        expiresIn: "2w",
      },
      { [ET]: editToken ?? "" },
    );
    expect(put.body).toMatchObject({ action: "updated", version: 2, protected: true });
    expect(new Date(put.body.expiresAt ?? 0).getTime()).toBeGreaterThan(Date.now() + 13 * 86400_000);
    expect((await ws.closed).code).toBe(4401);
    expect(ws.all.some((m) => m.type === "doc.updated")).toBe(false); // never announced to the public room
    expect((await api("GET", `/api/docs/${id}`)).body).toEqual({ id, locked: true, protected: true });
    expect((await api("GET", `/api/docs/${id}/pages?version=2`)).status).toBe(401);
    // unchanged content: settings still applied, action stays "unchanged"
    const same = await api<UploadReceipt>(
      "PUT",
      `/api/docs/${id}`,
      { files: [{ path: "index.html", content: "<p>secret v2</p>" }], expiresIn: "never" },
      { [ET]: editToken ?? "" },
    );
    expect(same.body).toMatchObject({ action: "unchanged", version: 2, protected: true, expiresAt: null });
  });

  it("PATCH writes only the given columns (a concurrent title change cannot drop a new password)", async () => {
    const { body } = await api<UploadReceipt>("POST", "/api/docs", {
      files: [{ path: "index.md", content: "# x" }],
    });
    const h = { [ET]: body.editToken ?? "" };
    const results = await Promise.all([
      api("PATCH", `/api/docs/${body.id}`, { password: "race-password" }, h),
      ...Array.from({ length: 15 }, (_, i) => api("PATCH", `/api/docs/${body.id}`, { title: `t${i}` }, h)),
    ]);
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect((await api("GET", `/api/docs/${body.id}`)).body).toMatchObject({ locked: true });
    const [row] = await srv.services.sql<
      { password_hash: string | null }[]
    >`SELECT password_hash FROM docs WHERE id = ${body.id}`;
    expect(row?.password_hash).toMatch(/^scrypt\$/);
  });

  it("the access cookie needs an allowed Origin for WebSockets and state-changing requests", async () => {
    const { body } = await api<UploadReceipt>("POST", "/api/docs", {
      files: [{ path: "index.html", content: "<p>Guarded text</p>" }],
      password: "cookie-pass",
    });
    const id = body.id;
    const unlock = await api<{ accessToken: string }>("POST", `/api/docs/${id}/unlock`, {
      password: "cookie-pass",
    });
    const cookie = `sd_access_${id}=${unlock.body.accessToken}`;
    const evil = "https://evil.example";

    expect((await new Client(wsUrl(id), { cookie, origin: evil }).closed).code).toBe(4401);
    expect((await new Client(wsUrl(id), { cookie }).closed).code).toBe(4401); // browsers always send Origin
    const good = new Client(wsUrl(id), { cookie, origin: new URL(base).origin });
    await good.open();
    const dev = new Client(wsUrl(id), { cookie, origin: "http://localhost:5173" });
    await dev.open();
    const token = new Client(wsUrl(id, `?access=${unlock.body.accessToken}`), { origin: evil });
    await token.open(); // explicit token: origin irrelevant
    for (const c of [good, dev, token]) c.ws.close();

    const comment = { body: "hi", author: alice };
    expect((await api("POST", `/api/docs/${id}/comments`, comment, { cookie, origin: evil })).status).toBe(
      401,
    );
    expect(
      (await api("POST", `/api/docs/${id}/comments`, comment, { cookie, origin: new URL(base).origin }))
        .status,
    ).toBe(201);
    expect((await api("POST", `/api/docs/${id}/comments`, comment, { cookie })).status).toBe(201);
    expect((await api("GET", `/api/docs/${id}/pages`, undefined, { cookie, origin: evil })).status).toBe(200);
  });

  it("API responses are no-store; viewer pages carry the CSP meta (not stored)", async () => {
    const { body } = await api<UploadReceipt>("POST", "/api/docs", {
      files: [{ path: "index.html", content: "<!doctype html><title>T</title><p>Body text</p>" }],
    });
    const meta = await api("GET", `/api/docs/${body.id}`);
    expect(meta.headers.get("cache-control")).toBe("no-store");
    expect((await api("GET", "/api/docs/aaaaaaaaaaaa")).headers.get("cache-control")).toBe("no-store");
    const page = await api<PageContent>("GET", `/api/docs/${body.id}/pages`);
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.body.html).toBe(
      `<!doctype html>${CSP_META}${page.body.bridgeMarker}<title>T</title><p>Body text</p>`,
    );
    const src = await api<{ files: { content: string }[] }>("GET", `/api/docs/${body.id}/source`);
    expect(src.body.files[0]?.content).not.toContain("Content-Security-Policy");
    expect(await (await fetch(`${base}/d/${body.id}/raw`)).text()).not.toContain("Content-Security-Policy");
    const anchored = await api<Comment>("POST", `/api/docs/${body.id}/comments`, {
      body: "x",
      author: bot,
      anchor: { type: "element", selector: "body > p:nth-of-type(1)" },
    });
    expect(anchored.body.anchor).toMatchObject({ tag: "p", text: "Body text" });
  });

  it("comment PATCH is validated as a whole and applied atomically; reaction toggles serialise", async () => {
    const { body } = await api<UploadReceipt>("POST", "/api/docs", {
      files: [{ path: "index.md", content: "# Doc" }],
    });
    const id = body.id;
    const root = await api<Comment>("POST", `/api/docs/${id}/comments`, { body: "root", author: alice });
    const reply = await api<Comment>("POST", `/api/docs/${id}/comments`, {
      body: "reply",
      author: alice,
      parentId: root.body.id,
    });
    const bad = await api("PATCH", `/api/docs/${id}/comments/${reply.body.id}`, {
      body: "changed",
      resolved: true,
      author: alice,
    });
    expect(bad.status).toBe(400);
    const list = await api<CommentListResponse>("GET", `/api/docs/${id}/comments`);
    expect(list.body.threads[0]?.replies[0]?.body).toBe("reply"); // nothing written
    const ws = new Client(wsUrl(id));
    await ws.open();
    const both = await api<Comment>("PATCH", `/api/docs/${id}/comments/${root.body.id}`, {
      body: "root v2",
      resolved: true,
      author: alice,
    });
    expect(both.body).toMatchObject({ body: "root v2", edited: true, resolved: true, resolvedBy: "Alice" });
    expect((await ws.next("comment.updated")).comment).toMatchObject({ body: "root v2", resolved: true });
    ws.ws.close();

    for (let i = 0; i < 10; i++) {
      await Promise.all([
        api("POST", `/api/docs/${id}/comments/${root.body.id}/reactions`, { emoji: "👍", author: bot }),
        api("POST", `/api/docs/${id}/comments/${root.body.id}/reactions`, { emoji: "👍", author: bot }),
      ]);
      const after = await api<CommentListResponse>("GET", `/api/docs/${id}/comments`);
      expect(after.body.threads[0]?.reactions).toEqual([]);
    }
  });

  it("viewer pages carry a unique bridge marker right after the CSP meta, also for hostile markup", async () => {
    for (const content of [
      '<!doctype html><html><head data-x="a>b"><title>t</title></head><body><p>x</p></body></html>',
      "<!-- <head> --><!doctype html><html><head><title>t</title></head><body><p>x</p></body></html>",
    ]) {
      const { body } = await api<UploadReceipt>("POST", "/api/docs", {
        files: [{ path: "index.html", content }],
      });
      const page = await api<PageContent>("GET", `/api/docs/${body.id}/pages`);
      expect(page.body.bridgeMarker).toMatch(/^<script id="sd-bridge-[0-9a-f]{32}"><\/script>$/);
      expect(page.body.html.split(page.body.bridgeMarker)).toHaveLength(2);
      expect(page.body.html).toContain(CSP_META + page.body.bridgeMarker);
      const again = await api<PageContent>("GET", `/api/docs/${body.id}/pages`);
      expect(again.body.bridgeMarker).not.toBe(page.body.bridgeMarker);
    }
  });

  it("meta ?version= describes that version's pages; stale anchored comments get 409", async () => {
    const { body } = await api<UploadReceipt>("POST", "/api/docs", {
      files: [
        { path: "index.html", content: "<p>Home v1</p>" },
        { path: "old.html", content: "<p>Only in v1</p>" },
      ],
    });
    const id = body.id;
    const et = { [ET]: body.editToken ?? "" };
    await api("PUT", `/api/docs/${id}`, { files: [{ path: "start.md", content: "# Start v2" }] }, et);
    const latest = await api<DocMeta & { entry: string; pages: { path: string }[] }>(
      "GET",
      `/api/docs/${id}`,
    );
    expect(latest.body).toMatchObject({ version: 2, entry: "start.md" });
    expect(latest.body.pages.map((p) => p.path)).toEqual(["start.md"]);
    const v1 = await api<DocMeta & { entry: string; pages: { path: string }[] }>(
      "GET",
      `/api/docs/${id}?version=1`,
    );
    expect(v1.body).toMatchObject({ version: 2, entry: "index.html" });
    expect(v1.body.pages.map((p) => p.path).sort()).toEqual(["index.html", "old.html"]);
    expect((await api("GET", `/api/docs/${id}?version=7`)).body).toMatchObject({
      status: 404,
      error: "not-found",
    });

    const anchor = { type: "text", exact: "Start v2" };
    const stale = await api("POST", `/api/docs/${id}/comments`, {
      body: "x",
      author: alice,
      anchor,
      version: 1,
    });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ error: "stale-version" });
    const fresh = await api("POST", `/api/docs/${id}/comments`, {
      body: "x",
      author: alice,
      anchor,
      version: 2,
    });
    expect(fresh.status).toBe(201);
    // agents/CLI need not send it
    expect((await api("POST", `/api/docs/${id}/comments`, { body: "x", author: bot, anchor })).status).toBe(
      201,
    );
  });

  it("element picks must match the stored HTML (scripts can rearrange the live page)", async () => {
    const { body } = await api<UploadReceipt>("POST", "/api/docs", {
      files: [{ path: "index.html", content: "<body><p>First</p><p>Second paragraph</p></body>" }],
    });
    const post = (anchor: unknown) =>
      api<Comment & { error?: string; message?: string }>("POST", `/api/docs/${body.id}/comments`, {
        body: "x",
        author: alice,
        anchor,
      });
    // a script inserted an element at the top: the live pick of "Second paragraph" says p:nth-of-type(1)…
    const moved = await post({
      type: "element",
      selector: "body > p:nth-of-type(1)",
      tag: "p",
      text: "Second paragraph",
    });
    expect(moved.status).toBe(201);
    expect(moved.body.anchor).toMatchObject({
      selector: "body > p:nth-of-type(2)",
      text: "Second paragraph",
    });
    const created = await post({
      type: "element",
      selector: "body > p:nth-of-type(1)",
      tag: "div",
      text: "New",
    });
    expect(created.status).toBe(422);
    expect(created.body).toMatchObject({ error: "anchor-not-found" });
    expect(created.body.message).toMatch(/scripts ran/);
  });

  it("every comment change strictly increases updatedAt (edits, resolve, reactions)", async () => {
    const { body } = await api<UploadReceipt>("POST", "/api/docs", {
      files: [{ path: "index.md", content: "# Doc" }],
    });
    const root = await api<Comment>("POST", `/api/docs/${body.id}/comments`, { body: "root", author: alice });
    let last = root.body.updatedAt;
    const changes = [
      () =>
        api<Comment>("POST", `/api/docs/${body.id}/comments/${root.body.id}/reactions`, {
          emoji: "👍",
          author: bot,
        }),
      () =>
        api<Comment>("POST", `/api/docs/${body.id}/comments/${root.body.id}/reactions`, {
          emoji: "🎉",
          author: bot,
        }),
      () =>
        api<Comment>("PATCH", `/api/docs/${body.id}/comments/${root.body.id}`, {
          resolved: true,
          author: alice,
        }),
      () =>
        api<Comment>("PATCH", `/api/docs/${body.id}/comments/${root.body.id}`, { body: "v2", author: alice }),
      () =>
        api<Comment>("POST", `/api/docs/${body.id}/comments/${root.body.id}/reactions`, {
          emoji: "👍",
          author: bot,
        }),
    ];
    for (const change of changes) {
      const res = await change();
      expect(res.status).toBe(200);
      expect(res.body.updatedAt > last).toBe(true);
      last = res.body.updatedAt;
    }
  });

  it("publishing serialises with comment creation: no comment misses re-anchoring", async () => {
    const v1 = "<body><p>Alpha</p><p>Beta</p></body>";
    const v2 = "<body><p>Zero</p><p>Alpha</p><p>Beta</p></body>";
    const { body } = await api<UploadReceipt>("POST", "/api/docs", {
      files: [{ path: "index.html", content: v1 }],
    });
    const id = body.id;
    const anchor = { type: "element", selector: "body > p:nth-of-type(1)" };
    const comments = Array.from({ length: 12 }, () =>
      api<Comment>("POST", `/api/docs/${id}/comments`, { body: "c", author: bot, anchor }),
    );
    const put = api<UploadReceipt>(
      "PUT",
      `/api/docs/${id}`,
      { files: [{ path: "index.html", content: v2 }] },
      { [ET]: body.editToken ?? "" },
    );
    const results = await Promise.all(comments);
    expect((await put).body.action).toBe("updated");
    expect(results.every((r) => r.status === 201)).toBe(true);
    const latest = parsePage(v2);
    const list = await api<CommentListResponse>("GET", `/api/docs/${id}/comments`);
    expect(list.body.threads).toHaveLength(12);
    for (const t of list.body.threads) {
      expect(t.anchorStatus).toBe("anchored");
      const a = t.anchor as { selector: string; text: string };
      const els = latest.document.querySelectorAll(a.selector);
      expect(els.length).toBe(1);
      expect(a.text).toBe(t.version === 2 ? "Zero" : "Alpha");
      expect(els[0]?.localName).toBe("p");
    }
  });

  it("cleans up objects of a failed upload; failed object deletion is retried by the sweeper", async () => {
    const { sql, storage } = srv.services;
    const deleted: string[] = [];
    const origDelete = storage.deletePrefix.bind(storage);
    const origBegin = sql.begin.bind(sql);
    storage.deletePrefix = async (prefix) => {
      deleted.push(prefix);
      return origDelete(prefix);
    };
    (sql as { begin: unknown }).begin = () => Promise.reject(new Error("simulated DB failure"));
    let failed: Res<unknown>;
    try {
      failed = await api("POST", "/api/docs", { files: [{ path: "index.html", content: "<p>orphan?</p>" }] });
    } finally {
      (sql as { begin: unknown }).begin = origBegin;
      storage.deletePrefix = origDelete;
    }
    expect(failed.status).toBe(500);
    expect(deleted).toHaveLength(1);
    expect(await storage.get(`${deleted[0]}v1/pages/index.html`)).toBeNull();
    expect(await storage.get(`${deleted[0]}v1/src/index.html`)).toBeNull();

    const { body } = await api<UploadReceipt>("POST", "/api/docs", {
      files: [{ path: "index.html", content: "<p>to delete</p>" }],
    });
    storage.deletePrefix = () => Promise.reject(new Error("simulated S3 outage"));
    try {
      expect(
        (await api("DELETE", `/api/docs/${body.id}`, undefined, { [ET]: body.editToken ?? "" })).status,
      ).toBe(200);
    } finally {
      storage.deletePrefix = origDelete;
    }
    expect(await sql`SELECT 1 FROM pending_deletions WHERE prefix = ${`docs/${body.id}/`}`).toHaveLength(1);
    expect(await storage.get(`docs/${body.id}/v1/pages/index.html`)).not.toBeNull();
    expect(await drainPendingDeletions(srv.services)).toBeGreaterThanOrEqual(1);
    expect(await sql`SELECT 1 FROM pending_deletions WHERE prefix = ${`docs/${body.id}/`}`).toHaveLength(0);
    expect(await storage.get(`docs/${body.id}/v1/pages/index.html`)).toBeNull();
  });

  describe("region and drawing comments", () => {
    const PAGE = `<!doctype html><html><head><title>Areas</title></head><body>
<h1 id="top">Pricing</h1>
<table><tr><td>Basic</td><td>$5</td></tr></table>
<p>Footnote one</p>
<p>Footnote two</p>
</body></html>`;
    const region = (selector: string, extra: Record<string, unknown> = {}) => ({
      type: "region",
      selector,
      rect: { x: 1200, y: 4000, w: 3000, h: 2000 },
      ...extra,
    });
    const drawing = (selector: string, extra: Record<string, unknown> = {}) => ({
      type: "drawing",
      selector,
      box: { w: 640, h: 120 },
      shapes: smallSketch,
      pen: true,
      ...extra,
    });
    let id: string;
    const post = (body: unknown) =>
      api<Comment & { error?: string; message?: string }>("POST", `/api/docs/${id}/comments`, body);

    beforeAll(async () => {
      const r = await api<UploadReceipt>("POST", "/api/docs", {
        files: [{ path: "index.html", content: PAGE }],
      });
      id = r.body.id;
    });

    it("a drawing may be the whole comment; every other comment needs text", async () => {
      const room = new Client(wsUrl(id));
      await room.open();
      const sketch = await post({ body: "   ", author: alice, anchor: drawing("table"), version: 1 });
      expect(sketch.status).toBe(201);
      expect(sketch.body).toMatchObject({
        body: "",
        anchorStatus: "anchored",
        anchor: {
          type: "drawing",
          page: "index.html",
          selector: "table",
          tag: "table",
          text: "Basic$5",
          pen: true,
        },
      });
      expect(sketch.body.anchor).toMatchObject({ shapes: smallSketch, box: { w: 640, h: 120 } });
      expect((await room.next("comment.created")).comment).toMatchObject({ id: sketch.body.id, body: "" });
      const listed = await api<CommentListResponse>("GET", `/api/docs/${id}/comments`);
      expect(listed.body.threads.find((t) => t.id === sketch.body.id)?.body).toBe("");

      const refused = [
        { body: "", author: alice, anchor: { type: "text", exact: "Pricing" } },
        { body: "", author: alice, anchor: region("table") },
        { body: "", author: alice, anchor: { type: "element", selector: "table" } },
        { body: "", author: alice },
        { body: "", author: alice, parentId: sketch.body.id },
      ];
      for (const body of refused) {
        const res = await post(body);
        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({ error: "invalid-request" });
      }
      // a reply with text is fine; the comment's text can be added later, but not removed again
      expect((await post({ body: "Agreed", author: bot, parentId: sketch.body.id })).status).toBe(201);
      const edited = await api<Comment>("PATCH", `/api/docs/${id}/comments/${sketch.body.id}`, {
        body: "Circle the price",
        author: alice,
      });
      expect(edited.body).toMatchObject({ body: "Circle the price", edited: true });
      expect(
        (await api("PATCH", `/api/docs/${id}/comments/${sketch.body.id}`, { body: "", author: alice }))
          .status,
      ).toBe(400);
      room.ws.close();
    });

    it("validates the base element like an element anchor", async () => {
      expect((await post({ body: "x", author: bot, anchor: region("p") })).body).toMatchObject({
        status: 422,
        error: "anchor-ambiguous",
      });
      expect((await post({ body: "x", author: bot, anchor: drawing("#nope") })).body).toMatchObject({
        status: 422,
        error: "anchor-not-found",
      });
      const scripted = await post({
        body: "x",
        author: alice,
        anchor: region("body > p:nth-of-type(1)", { tag: "div", text: "made by a script" }),
      });
      expect(scripted.body).toMatchObject({ status: 422, error: "anchor-not-found" });
      const onBody = await post({
        body: "Whole page",
        author: alice,
        anchor: region("body", { tag: "body" }),
      });
      expect(onBody.status).toBe(201);
      expect(onBody.body.anchor).toMatchObject({ selector: "body", tag: "body" });
    });

    it("accepts the largest drawing the contract allows (create, broadcast, list)", async () => {
      const shapes = maximalDrawingShapes();
      const body = {
        body: "",
        author: bot,
        anchor: drawing("#top", { shapes, box: { w: 100_000, h: 100_000 } }),
      };
      expect(Buffer.byteLength(JSON.stringify(body))).toBeGreaterThan(200_000);
      const room = new Client(wsUrl(id));
      await room.open();
      const created = await post(body);
      expect(created.status).toBe(201);
      expect(created.body.anchor).toMatchObject({ type: "drawing", shapes });
      const live = await room.next("comment.created", (m) => m.comment.id === created.body.id);
      expect(live.comment.anchor).toEqual(created.body.anchor);
      const listed = await api<CommentListResponse>("GET", `/api/docs/${id}/comments`);
      expect(listed.body.threads.find((t) => t.id === created.body.id)?.anchor).toEqual(created.body.anchor);
      room.ws.close();
    });

    it("region and drawing anchors follow their element to a new version, or become outdated", async () => {
      const r = await api<UploadReceipt>("POST", "/api/docs", {
        files: [{ path: "index.html", content: PAGE }],
      });
      const doc = r.body.id;
      const etDoc = { [ET]: r.body.editToken ?? "" };
      const add = (anchor: unknown, version?: number) =>
        api<Comment & { error?: string }>("POST", `/api/docs/${doc}/comments`, {
          body: "look",
          author: alice,
          anchor,
          ...(version ? { version } : {}),
        });
      const moved = await add(region("body > p:nth-of-type(2)"), 1);
      const gone = await add(drawing("body > p:nth-of-type(1)"), 1);
      const kept = await add(region("#top"), 1);
      expect([moved.status, gone.status, kept.status]).toEqual([201, 201, 201]);
      expect(moved.body.anchor).toMatchObject({ tag: "p", text: "Footnote two" });

      const v2 = PAGE.replace("<p>Footnote one</p>", "<p>Intro</p><p>Something else</p><p>More</p>");
      const put = await api<UploadReceipt>(
        "PUT",
        `/api/docs/${doc}`,
        { files: [{ path: "index.html", content: v2 }] },
        etDoc,
      );
      expect(put.body.comments).toEqual({ anchored: 2, outdated: 1 });

      const list = await api<CommentListResponse>("GET", `/api/docs/${doc}/comments`);
      const byId = new Map(list.body.threads.map((t) => [t.id, t]));
      expect(byId.get(moved.body.id)).toMatchObject({
        anchorStatus: "anchored",
        anchor: {
          type: "region",
          selector: "body > p:nth-of-type(4)",
          text: "Footnote two",
          rect: moved.body.anchor && (moved.body.anchor as { rect: unknown }).rect,
        },
      });
      expect(byId.get(gone.body.id)).toMatchObject({ anchorStatus: "outdated", anchor: gone.body.anchor });
      expect(byId.get(kept.body.id)?.anchorStatus).toBe("anchored");

      // an area chosen on version 1 is refused now that version 2 is the latest
      const stale = await add(region("#top"), 1);
      expect(stale.status).toBe(409);
      expect(stale.body).toMatchObject({ error: "stale-version" });
      expect((await add(region("#top"), 2)).status).toBe(201);
    });

    it("a publish keeps a drawing's ink, whether its base element moved or stayed", async () => {
      const r = await api<UploadReceipt>("POST", "/api/docs", {
        files: [{ path: "index.html", content: PAGE }],
      });
      const doc = r.body.id;
      const add = (anchor: unknown) =>
        api<Comment>("POST", `/api/docs/${doc}/comments`, { body: "", author: alice, anchor });
      // re-anchoring reads drawings without their shapes and merges what changed back in
      const moved = await add(drawing("body > p:nth-of-type(2)"));
      const stayed = await add(drawing("#top", { pen: undefined }));
      expect([moved.status, stayed.status]).toEqual([201, 201]);

      const v2 = PAGE.replace("<p>Footnote one</p>", "<p>Intro</p><p>Something else</p><p>More</p>");
      const put = await api<UploadReceipt>(
        "PUT",
        `/api/docs/${doc}`,
        { files: [{ path: "index.html", content: v2 }] },
        { [ET]: r.body.editToken ?? "" },
      );
      expect(put.body.comments).toEqual({ anchored: 2, outdated: 0 });

      const list = await api<CommentListResponse>("GET", `/api/docs/${doc}/comments`);
      const byId = new Map(list.body.threads.map((t) => [t.id, t]));
      expect(byId.get(moved.body.id)?.anchor).toEqual({
        ...moved.body.anchor,
        selector: "body > p:nth-of-type(4)",
      });
      expect(byId.get(stayed.body.id)?.anchor).toEqual(stayed.body.anchor);
      expect(byId.get(stayed.body.id)?.anchor).toMatchObject({ shapes: smallSketch });
      // every re-anchored comment is a change the clients must see
      for (const c of [moved, stayed])
        expect(Date.parse(byId.get(c.body.id)!.updatedAt)).toBeGreaterThan(Date.parse(c.body.updatedAt));
    });

    it("a region comment created while a version is published is validated against the winner", async () => {
      const r = await api<UploadReceipt>("POST", "/api/docs", {
        files: [{ path: "index.html", content: "<body><p>Alpha</p><p>Beta</p></body>" }],
      });
      const doc = r.body.id;
      const comments = Array.from({ length: 8 }, () =>
        api<Comment>("POST", `/api/docs/${doc}/comments`, {
          body: "c",
          author: bot,
          anchor: region("body > p:nth-of-type(1)"),
        }),
      );
      const put = api<UploadReceipt>(
        "PUT",
        `/api/docs/${doc}`,
        { files: [{ path: "index.html", content: "<body><p>Zero</p><p>Alpha</p><p>Beta</p></body>" }] },
        { [ET]: r.body.editToken ?? "" },
      );
      const results = await Promise.all(comments);
      expect((await put).body.action).toBe("updated");
      expect(results.every((x) => x.status === 201)).toBe(true);
      const list = await api<CommentListResponse>("GET", `/api/docs/${doc}/comments`);
      for (const t of list.body.threads) {
        expect(t.anchorStatus).toBe("anchored");
        expect(t.anchor).toMatchObject({ type: "region", rect: { x: 1200, y: 4000, w: 3000, h: 2000 } });
        expect((t.anchor as { text: string }).text).toBe(t.version === 2 ? "Zero" : "Alpha");
      }
    });
  });

  it("expired docs are 404 and get swept (rows, objects, rooms)", async () => {
    const r = await api<UploadReceipt>("POST", "/api/docs", {
      files: [{ path: "index.md", content: "# Soon gone" }],
      expiresIn: "30m",
    });
    const id = r.body.id;
    const ws = new Client(wsUrl(id));
    await ws.open();
    await srv.services.sql`UPDATE docs SET expires_at = now() - interval '1 second' WHERE id = ${id}`;
    expect((await api("GET", `/api/docs/${id}`)).status).toBe(404);
    expect((await fetch(`${base}/d/${id}/raw`)).status).toBe(404);
    expect(await sweepExpired(srv.services)).toBeGreaterThanOrEqual(1);
    expect((await ws.closed).code).toBe(4410);
    expect(await srv.services.sql`SELECT 1 FROM docs WHERE id = ${id}`).toHaveLength(0);
    expect(await srv.services.storage.get(`docs/${id}/v1/pages/index.md`)).toBeNull();
  });
});
