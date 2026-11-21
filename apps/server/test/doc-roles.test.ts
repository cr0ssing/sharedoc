/**
 * Docs with accounts, end to end against the dev Postgres + S3 (skipped when unreachable; `pnpm infra`):
 * role resolution and the permission matrix, restricted docs, sharing, the doc list and folders,
 * webhook ownership, comment attribution and realtime authentication. A second server without login
 * checks that nothing account-related leaks into instances without providers.
 */
import { createServer, type Server } from "node:http";
import { connect as tcpConnect, type AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  WS_CLOSE,
  type Comment,
  type CreateWebhookResponse,
  type DocListItem,
  type DocListResponse,
  type DocMembersResponse,
  type DocMeta,
  type FolderNode,
  type FolderTreeResponse,
  type GrantResponse,
  type ImportDocsResponse,
  type ServerMessage,
  type UploadReceipt,
  type Webhook,
} from "@sharedoc/shared";
import { applyPendingInvites } from "../src/accounts.ts";
import { startServer, type RunningServer } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { createTestUser, withAuth, type TestUser } from "./helpers/auth.ts";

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
if (!infra) console.warn("[doc-roles] Postgres/S3 not reachable — run `pnpm infra`. Skipping.");

const ET = "x-sharedoc-edit-token";
const WT = "x-sharedoc-webhook-token";

interface Res<T> {
  status: number;
  body: T;
}

function client(base: () => string) {
  return async function api<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<Res<T>> {
    const res = await fetch(base() + path, {
      method,
      headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* not json */
    }
    return { status: res.status, body: parsed as T };
  };
}

class Ws {
  ws: WebSocket;
  messages: ServerMessage[] = [];
  closed: Promise<{ code: number; reason: string }>;
  private waiters: { pred: (m: ServerMessage) => boolean; resolve: (m: ServerMessage) => void }[] = [];
  constructor(url: string, headers: Record<string, string> = {}) {
    this.ws = new WebSocket(url, { headers });
    this.ws.on("error", () => {});
    this.ws.on("message", (d) => {
      const msg = JSON.parse(d.toString()) as ServerMessage;
      const w = this.waiters.find((x) => x.pred(msg));
      if (w) {
        this.waiters.splice(this.waiters.indexOf(w), 1);
        w.resolve(msg);
      } else this.messages.push(msg);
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
      this.ws.once("close", () => reject(new Error("closed before open")));
    });
  }
  send(m: unknown) {
    this.ws.send(JSON.stringify(m));
  }
  next<T extends ServerMessage["type"]>(
    type: T,
    timeout = 5000,
  ): Promise<Extract<ServerMessage, { type: T }>> {
    const i = this.messages.findIndex((m) => m.type === type);
    if (i >= 0) return Promise.resolve(this.messages.splice(i, 1)[0] as Extract<ServerMessage, { type: T }>);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timeout waiting for ${type}`)), timeout);
      this.waiters.push({
        pred: (m) => m.type === type,
        resolve: (m) => {
          clearTimeout(t);
          resolve(m as Extract<ServerMessage, { type: T }>);
        },
      });
    });
  }
}

const HTML = (title: string, extra = "") =>
  `<!doctype html><html><head><title>${title}</title></head><body><p id="p">Hello world. ${extra}</p></body></html>`;

describe.skipIf(!infra)("docs with accounts (integration)", () => {
  let srv: RunningServer;
  let base = "";
  const api = client(() => base);
  let hookServer: Server;
  const received: { path: string; event: string }[] = [];
  let hookUrl = "";

  let owner: TestUser;
  let editor: TestUser;
  let viewer: TestUser;
  let stranger: TestUser;

  /** Upload as `who` (bearer) or anonymously. */
  const upload = async (who: TestUser | null, extra: Record<string, unknown> = {}, title = "Doc") => {
    const res = await api<UploadReceipt>(
      "POST",
      "/api/docs",
      { files: [{ path: "index.html", content: HTML(title) }], ...extra },
      who ? who.headers : {},
    );
    expect(res.status).toBe(201);
    return res.body;
  };
  const grant = (doc: string, by: TestUser, email: string, role: string) =>
    api<GrantResponse>("PUT", `/api/docs/${doc}/members`, { email, role }, by.headers);
  const meta = (doc: string, headers: Record<string, string> = {}) =>
    api<DocMeta & { role?: string }>("GET", `/api/docs/${doc}`, undefined, headers);
  const wsUrl = (id: string, q = "") => `${base.replace("http", "ws")}/api/docs/${id}/ws${q}`;

  beforeAll(async () => {
    const config = withAuth({
      ...loadConfig(),
      allowPrivateWebhooks: true,
      sessionSecret: "roles-secret",
      host: "127.0.0.1",
    });
    srv = await startServer(config, { port: 0, webhookRetryDelaysMs: [20] });
    base = srv.url;
    srv.services.config.publicUrl = base;
    hookServer = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        received.push({ path: req.url ?? "", event: String(req.headers["x-sharedoc-event"]) });
        res.end("ok");
      });
    });
    await new Promise<void>((r) => hookServer.listen(0, "127.0.0.1", () => r()));
    hookUrl = `http://127.0.0.1:${(hookServer.address() as AddressInfo).port}`;
    const sql = srv.services.sql;
    owner = await createTestUser(sql, { name: "Olivia Owner" });
    editor = await createTestUser(sql, { name: "Ed Editor" });
    viewer = await createTestUser(sql, { name: "Vic Viewer", bearerKind: "pat" });
    stranger = await createTestUser(sql, { name: "Stan Stranger" });
  });
  afterAll(async () => {
    await srv?.close();
    await new Promise<void>((r) => (hookServer ? hookServer.close(() => r()) : r()));
  });

  it("records an authenticated uploader as owner; anonymous uploads stay ownerless", async () => {
    const owned = await upload(owner);
    expect(owned).toMatchObject({ role: "owner", owned: true, linkMode: "link" });
    expect(owned.editToken).toMatch(/^sde_/);
    const anon = await upload(null);
    expect(anon).toMatchObject({ role: "owner", owned: false, linkMode: "link" });

    const m = await meta(owned.id, owner.headers);
    expect(m.body).toMatchObject({
      locked: false,
      owner: true,
      role: "owner",
      linkMode: "link",
      editToken: false,
      owners: [{ id: owner.user.id, name: "Olivia Owner", avatarUrl: null }],
    });
    // Anonymous visitors of an auth-enabled instance see role viewer and the owners.
    expect((await meta(owned.id)).body).toMatchObject({
      owner: false,
      role: "viewer",
      owners: [{ id: owner.user.id }],
    });
    expect((await meta(anon.id)).body).toMatchObject({ role: "viewer", owners: [] });
    // An invalid bearer token is an error, not an anonymous upload.
    const bad = await api(
      "POST",
      "/api/docs",
      { files: [{ path: "index.md", content: "x" }] },
      {
        authorization: `Bearer sdu_${"x".repeat(40)}`,
      },
    );
    expect(bad).toMatchObject({ status: 401, body: { error: "invalid-token" } });
    // folderId / linkMode need a login; restricted + password is contradictory.
    expect(
      (await api("POST", "/api/docs", { files: [{ path: "index.md", content: "x" }], linkMode: "link" }))
        .body,
    ).toMatchObject({ error: "login-required" });
    expect(
      (
        await api(
          "POST",
          "/api/docs",
          { files: [{ path: "index.md", content: "x" }], linkMode: "restricted", password: "abcd" },
          owner.headers,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await api(
          "POST",
          "/api/docs",
          { files: [{ path: "index.md", content: "x" }], folderId: "nope00000000" },
          owner.headers,
        )
      ).status,
    ).toBe(404);
  });

  it("requireLoginForUpload: 401 login-required for anonymous uploads only", async () => {
    const auth = srv.services.config.auth;
    if (!auth) throw new Error("auth off");
    auth.requireLoginForUpload = true;
    try {
      const anon = await api("POST", "/api/docs", { files: [{ path: "index.md", content: "x" }] });
      expect(anon).toMatchObject({ status: 401, body: { error: "login-required" } });
      const doc = await upload(owner);
      // Viewing, commenting and updating with the edit token stay open.
      expect((await meta(doc.id)).body.locked).toBe(false);
      const put = await api(
        "PUT",
        `/api/docs/${doc.id}`,
        { files: [{ path: "index.html", content: HTML("v2") }] },
        { [ET]: doc.editToken ?? "" },
      );
      expect(put.status).toBe(200);
    } finally {
      auth.requireLoginForUpload = false;
    }
  });

  it("applies the permission matrix on an owned doc", async () => {
    const doc = await upload(owner);
    const token = { [ET]: doc.editToken ?? "" };
    expect((await grant(doc.id, owner, editor.user.email ?? "", "editor")).body).toMatchObject({
      status: "granted",
      member: { role: "editor", user: { id: editor.user.id, email: editor.user.email } },
    });
    expect((await grant(doc.id, owner, viewer.user.email ?? "", "viewer")).body).toMatchObject({
      status: "granted",
    });

    const actors: [string, Record<string, string>, string][] = [
      ["link visitor", {}, "viewer"],
      ["stranger (logged in)", stranger.headers, "viewer"],
      ["viewer", viewer.headers, "viewer"],
      ["editor", editor.headers, "editor"],
      ["owner", owner.headers, "owner"],
      ["edit token on an owned doc", token, "editor"],
    ];
    for (const [who, headers, role] of actors) {
      const m = await meta(doc.id, headers);
      expect(m.body, who).toMatchObject({ locked: false, role, owner: role === "owner" });
      // Everyone with access reads, downloads and comments.
      expect((await api("GET", `/api/docs/${doc.id}/pages`, undefined, headers)).status, who).toBe(200);
      expect((await api("GET", `/api/docs/${doc.id}/source`, undefined, headers)).status, who).toBe(200);
      expect((await api("GET", `/d/${doc.id}/raw`, undefined, headers)).status, who).toBe(200);
      const comment = await api(
        "POST",
        `/api/docs/${doc.id}/comments`,
        { body: `hi from ${who}`, author: { name: "Someone", id: "client-0001" } },
        headers,
      );
      expect(comment.status, who).toBe(201);
      // New version, title, description: editor and up.
      const canEdit = role !== "viewer";
      const put = await api(
        "PUT",
        `/api/docs/${doc.id}`,
        { files: [{ path: "index.html", content: HTML("Doc", who) }] },
        headers,
      );
      expect(put.status, who).toBe(canEdit ? 200 : 403);
      expect((await api("PATCH", `/api/docs/${doc.id}`, { title: `t ${who}` }, headers)).status, who).toBe(
        canEdit ? 200 : 403,
      );
      // Password, expiry: owner only (the edit token is editor on an owned doc).
      const isOwner = role === "owner";
      expect((await api("PATCH", `/api/docs/${doc.id}`, { expiresIn: "never" }, headers)).status, who).toBe(
        isOwner ? 200 : 403,
      );
      const pw = await api(
        "PUT",
        `/api/docs/${doc.id}`,
        {
          files: [{ path: "index.html", content: HTML("Doc", who) }],
          password: "pw-1234",
        },
        headers,
      );
      expect(pw.status, who).toBe(canEdit ? (isOwner ? 200 : 403) : 403);
      if (isOwner) await api("PATCH", `/api/docs/${doc.id}`, { password: null }, headers);
      // Link mode: owner accounts only.
      expect((await api("PATCH", `/api/docs/${doc.id}`, { linkMode: "link" }, headers)).status, who).toBe(
        who === "owner" ? 200 : 403,
      );
      // Webhooks: everyone may add; list all only for editors, owners and the edit token.
      const hook = await api<CreateWebhookResponse>(
        "POST",
        `/api/docs/${doc.id}/webhooks`,
        { url: `${hookUrl}/${encodeURIComponent(who)}` },
        headers,
      );
      expect(hook.status, who).toBe(201);
      const list = await api<Webhook[]>("GET", `/api/docs/${doc.id}/webhooks`, undefined, {
        ...headers,
        ...(hook.body.manageToken ? { [WT]: hook.body.manageToken } : {}),
      });
      if (canEdit) expect(list.body.length, who).toBeGreaterThan(1);
      else
        expect(
          list.body.map((h) => h.id),
          who,
        ).toEqual([hook.body.id]);
    }
    // Delete: owner only; the edit token is not enough on an owned doc.
    expect((await api("DELETE", `/api/docs/${doc.id}`, undefined, token)).status).toBe(403);
    expect((await api("DELETE", `/api/docs/${doc.id}`, undefined, editor.headers)).status).toBe(403);
    expect((await api("DELETE", `/api/docs/${doc.id}`, undefined, owner.headers)).status).toBe(200);
  });

  it("gives the edit token full powers on an ownerless doc, but never the link mode", async () => {
    const doc = await upload(null);
    const token = { [ET]: doc.editToken ?? "" };
    expect((await meta(doc.id, token)).body).toMatchObject({ role: "owner", owner: true, editToken: true });
    expect(
      (await api("PATCH", `/api/docs/${doc.id}`, { password: "pw-1234", expiresIn: "7d" }, token)).status,
    ).toBe(200);
    expect((await api("PATCH", `/api/docs/${doc.id}`, { linkMode: "restricted" }, token)).body).toMatchObject(
      {
        error: "no-owner",
      },
    );
    expect((await api("PATCH", `/api/docs/${doc.id}`, { linkMode: "link" }, token)).status).toBe(403);
    expect((await api("DELETE", `/api/docs/${doc.id}`, undefined, token)).status).toBe(200);
  });

  it("records a token grant for a logged-in user who presents the edit token", async () => {
    const anon = await upload(null);
    const owned = await upload(owner);
    // Ownerless: the grant carries owner rights, without the token afterwards.
    expect((await meta(anon.id, { ...stranger.headers, [ET]: anon.editToken ?? "" })).body).toMatchObject({
      role: "owner",
    });
    expect((await meta(anon.id, stranger.headers)).body).toMatchObject({ role: "owner", editToken: false });
    // Owned: editor rights.
    expect((await meta(owned.id, { ...stranger.headers, [ET]: owned.editToken ?? "" })).body).toMatchObject({
      role: "editor",
    });
    expect((await meta(owned.id, stranger.headers)).body).toMatchObject({ role: "editor" });
    const members = await api<DocMembersResponse>(
      "GET",
      `/api/docs/${owned.id}/members`,
      undefined,
      owner.headers,
    );
    expect(members.body.members.map((m) => [m.user.id, m.role])).toEqual([
      [owner.user.id, "owner"],
      [stranger.user.id, "token"],
    ]);
    // A token grant never lowers a higher grant.
    await api("DELETE", `/api/docs/${owned.id}/members/${stranger.user.id}`, undefined, owner.headers);
    await grant(owned.id, owner, owner.user.email ?? "", "owner");
    expect((await meta(owned.id, { ...owner.headers, [ET]: owned.editToken ?? "" })).body).toMatchObject({
      role: "owner",
    });
  });

  it("restricts a doc to its members, the edit token, and access requests", async () => {
    const doc = await upload(owner);
    await grant(doc.id, owner, viewer.user.email ?? "", "viewer");
    expect(
      (
        await api(
          "PATCH",
          `/api/docs/${doc.id}`,
          { linkMode: "restricted", password: "abcd1234" },
          owner.headers,
        )
      ).status,
    ).toBe(400);
    // A password set before switching is removed by the switch; peers without a grant are disconnected.
    await api("PATCH", `/api/docs/${doc.id}`, { password: "abcd1234" }, owner.headers);
    const unlock = await api<{ accessToken: string }>("POST", `/api/docs/${doc.id}/unlock`, {
      password: "abcd1234",
    });
    const anonWs = new Ws(wsUrl(doc.id, `?access=${unlock.body.accessToken}`));
    const memberWs = new Ws(wsUrl(doc.id), viewer.headers);
    await Promise.all([anonWs.open(), memberWs.open()]);
    anonWs.send({ type: "hello", clientId: "anon-client-1", name: "Anon" });
    memberWs.send({ type: "hello", clientId: "vic-client-1", name: "Vic bot", kind: "agent" });
    await Promise.all([anonWs.next("welcome"), memberWs.next("welcome")]);
    const anonHook = await api<CreateWebhookResponse>(
      "POST",
      `/api/docs/${doc.id}/webhooks`,
      { url: `${hookUrl}/anon` },
      {
        [ET]: "",
        "x-sharedoc-password": "abcd1234",
      },
    );
    expect(anonHook.status).toBe(201);
    const switched = await api<DocMeta>(
      "PATCH",
      `/api/docs/${doc.id}`,
      { linkMode: "restricted" },
      owner.headers,
    );
    expect(switched.body).toMatchObject({ linkMode: "restricted", protected: false });
    expect((await anonWs.closed).code).toBe(WS_CLOSE.restricted);
    expect(memberWs.ws.readyState).toBe(WebSocket.OPEN);
    memberWs.ws.close();
    // Anonymous creators' webhooks are gone.
    const hooks = await api<Webhook[]>("GET", `/api/docs/${doc.id}/webhooks`, undefined, owner.headers);
    expect(hooks.body.map((h) => h.id)).not.toContain(anonHook.body.id);

    // Locked shapes.
    expect((await meta(doc.id)).body).toEqual({
      id: doc.id,
      locked: true,
      protected: false,
      reason: "restricted",
      canRequestAccess: false,
    });
    expect((await meta(doc.id, stranger.headers)).body).toMatchObject({
      reason: "restricted",
      canRequestAccess: true,
      accessRequested: false,
    });
    for (const path of [`/api/docs/${doc.id}/pages`, `/api/docs/${doc.id}/comments`, `/d/${doc.id}/raw`]) {
      expect((await api("GET", path)).body, path).toMatchObject({ status: 403, error: "restricted" });
    }
    expect((await api("POST", `/api/docs/${doc.id}/unlock`, { password: "abcd1234" })).body).toMatchObject({
      error: "restricted",
    });
    const blocked = new Ws(wsUrl(doc.id));
    expect((await blocked.closed).code).toBe(WS_CLOSE.restricted);
    // The password cannot come back while restricted.
    expect((await api("PATCH", `/api/docs/${doc.id}`, { password: "x1234" }, owner.headers)).status).toBe(
      400,
    );

    // The edit token opens it (editor rights) and can be exchanged for a WebSocket access token.
    expect((await meta(doc.id, { [ET]: doc.editToken ?? "" })).body).toMatchObject({
      locked: false,
      role: "editor",
    });
    const editAccess = await api<{ accessToken: string }>("POST", `/api/docs/${doc.id}/unlock`, undefined, {
      [ET]: doc.editToken ?? "",
    });
    expect(editAccess.body.accessToken).toMatch(/^v1e\./);
    expect((await meta(doc.id, { "x-sharedoc-access": editAccess.body.accessToken })).body).toMatchObject({
      locked: false,
      role: "viewer",
    });
    const tokenWs = new Ws(wsUrl(doc.id, `?access=${editAccess.body.accessToken}`));
    await tokenWs.open();
    tokenWs.ws.close();

    // Access requests.
    const req = await api("POST", `/api/docs/${doc.id}/access-requests`, undefined, stranger.headers);
    expect(req.body).toEqual({ ok: true, status: "requested" });
    expect(
      (await api("POST", `/api/docs/${doc.id}/access-requests`, undefined, viewer.headers)).body,
    ).toEqual({
      ok: true,
      status: "has-access",
    });
    expect((await api("POST", `/api/docs/${doc.id}/access-requests`)).status).toBe(401);
    expect((await meta(doc.id, stranger.headers)).body).toMatchObject({ accessRequested: true });
    expect((await meta(doc.id, owner.headers)).body).toMatchObject({ pendingRequests: 1 });
    const ownerView = await api<DocMembersResponse>(
      "GET",
      `/api/docs/${doc.id}/members`,
      undefined,
      owner.headers,
    );
    expect(ownerView.body.requests.map((r) => r.user.id)).toEqual([stranger.user.id]);
    expect(ownerView.body.requests[0]?.user.email).toBe(stranger.user.email);
    const viewerView = await api<DocMembersResponse>(
      "GET",
      `/api/docs/${doc.id}/members`,
      undefined,
      viewer.headers,
    );
    expect(viewerView.body).toMatchObject({ requests: [], invites: [], role: "viewer" });
    expect(viewerView.body.members.every((m) => m.user.email === undefined)).toBe(true);
    expect((await api("GET", `/api/docs/${doc.id}/members`, undefined, stranger.headers)).status).toBe(403);
    // Decline, request again, approve (a grant by user id).
    expect(
      (
        await api(
          "DELETE",
          `/api/docs/${doc.id}/access-requests/${stranger.user.id}`,
          undefined,
          owner.headers,
        )
      ).status,
    ).toBe(200);
    await api("POST", `/api/docs/${doc.id}/access-requests`, undefined, stranger.headers);
    const approve = await api<GrantResponse>(
      "PUT",
      `/api/docs/${doc.id}/members`,
      { userId: stranger.user.id, role: "viewer" },
      owner.headers,
    );
    expect(approve.body).toMatchObject({ status: "granted", member: { role: "viewer" } });
    expect((await meta(doc.id, stranger.headers)).body).toMatchObject({ locked: false, role: "viewer" });
    expect((await meta(doc.id, owner.headers)).body).toMatchObject({ pendingRequests: 0 });
  });

  it("lets granted users and the edit token skip the password; link visitors need it", async () => {
    const doc = await upload(owner, { password: "secret-pw" });
    await grant(doc.id, owner, viewer.user.email ?? "", "viewer");
    expect((await meta(doc.id)).body).toEqual({
      id: doc.id,
      locked: true,
      protected: true,
      reason: "password",
    });
    expect((await meta(doc.id, stranger.headers)).body).toMatchObject({ locked: true });
    expect((await meta(doc.id, viewer.headers)).body).toMatchObject({ locked: false, role: "viewer" });
    expect((await meta(doc.id, { [ET]: doc.editToken ?? "" })).body).toMatchObject({
      locked: false,
      role: "editor",
    });
    expect((await meta(doc.id, { "x-sharedoc-password": "secret-pw" })).body).toMatchObject({
      locked: false,
      role: "viewer",
    });
    // The edit access token also skips the password, for the WebSocket.
    const tok = await api<{ accessToken: string }>("POST", `/api/docs/${doc.id}/unlock`, undefined, {
      [ET]: doc.editToken ?? "",
    });
    const ws = new Ws(wsUrl(doc.id, `?access=${tok.body.accessToken}`));
    await ws.open();
    ws.ws.close();
  });

  it("grants by email with pending invites applied at login", async () => {
    const doc = await upload(owner);
    const email = `Later-${Date.now()}@Example.Test`;
    const invited = await grant(doc.id, owner, email, "editor");
    expect(invited.body).toMatchObject({
      status: "invited",
      invite: { email: email.toLowerCase(), role: "editor" },
    });
    expect((await grant(doc.id, editor, "x@example.test", "viewer")).status).toBe(403);
    const view = await api<DocMembersResponse>(
      "GET",
      `/api/docs/${doc.id}/members`,
      undefined,
      owner.headers,
    );
    expect(view.body.invites.map((i) => i.email)).toEqual([email.toLowerCase()]);
    // Unverified emails never match an account: the grant stays pending.
    const unverified = await createTestUser(srv.services.sql, {
      email: `u-${Date.now()}@example.test`,
      emailVerified: false,
    });
    expect((await grant(doc.id, owner, unverified.user.email ?? "", "viewer")).body).toMatchObject({
      status: "invited",
    });
    await api(
      "DELETE",
      `/api/docs/${doc.id}/invites/${encodeURIComponent(unverified.user.email ?? "")}`,
      undefined,
      owner.headers,
    );
    const later = await createTestUser(srv.services.sql, { email: email.toLowerCase(), name: "Lara Later" });
    expect(await applyPendingInvites(srv.services.sql, later.user)).toBe(1);
    expect((await meta(doc.id, later.headers)).body).toMatchObject({ role: "editor" });
    const after = await api<DocMembersResponse>(
      "GET",
      `/api/docs/${doc.id}/members`,
      undefined,
      owner.headers,
    );
    expect(after.body.invites).toEqual([]);
    // Invites can be withdrawn.
    await grant(doc.id, owner, "gone@example.test", "viewer");
    expect(
      (await api("DELETE", `/api/docs/${doc.id}/invites/gone@example.test`, undefined, owner.headers)).status,
    ).toBe(200);
    expect(
      (await api("DELETE", `/api/docs/${doc.id}/invites/gone@example.test`, undefined, owner.headers)).status,
    ).toBe(404);
  });

  it("keeps at least one owner: step down, transfer, leave", async () => {
    const doc = await upload(owner);
    const stepDown = await api(
      "PUT",
      `/api/docs/${doc.id}/members`,
      { userId: owner.user.id, role: "editor" },
      owner.headers,
    );
    expect(stepDown).toMatchObject({ status: 409, body: { error: "last-owner" } });
    expect(
      (await api("DELETE", `/api/docs/${doc.id}/members/${owner.user.id}`, undefined, owner.headers)).body,
    ).toMatchObject({
      error: "last-owner",
    });
    expect((await api("DELETE", `/api/me/docs/${doc.id}`, undefined, owner.headers)).status).toBe(409);
    // Make the editor an owner, then step down.
    await grant(doc.id, owner, editor.user.email ?? "", "owner");
    expect(
      (
        await api(
          "PUT",
          `/api/docs/${doc.id}/members`,
          { userId: owner.user.id, role: "viewer" },
          owner.headers,
        )
      ).status,
    ).toBe(200);
    expect((await meta(doc.id, owner.headers)).body).toMatchObject({
      role: "viewer",
      owners: [{ id: editor.user.id }],
    });
    // Members may remove themselves; non-owners cannot remove others.
    expect(
      (await api("DELETE", `/api/docs/${doc.id}/members/${editor.user.id}`, undefined, owner.headers)).status,
    ).toBe(403);
    const leave = await api("DELETE", `/api/me/docs/${doc.id}`, undefined, owner.headers);
    expect(leave.body).toEqual({ ok: true, id: doc.id, left: true });
  });

  it("removing a grant disconnects the user and removes their webhooks", async () => {
    const doc = await upload(owner, { linkMode: "restricted" });
    expect(doc.linkMode).toBe("restricted");
    await grant(doc.id, owner, viewer.user.email ?? "", "viewer");
    const hook = await api<CreateWebhookResponse>(
      "POST",
      `/api/docs/${doc.id}/webhooks`,
      { url: `${hookUrl}/vic` },
      viewer.headers,
    );
    expect(hook.status).toBe(201);
    expect(hook.body).toMatchObject({
      mine: true,
      createdBy: { kind: "account", account: { id: viewer.user.id } },
    });
    expect(hook.body.manageToken).toBeUndefined();
    const ws = new Ws(wsUrl(doc.id), viewer.headers);
    await ws.open();
    ws.send({ type: "hello", clientId: "vic-client-2", name: "Vic bot", kind: "agent" });
    await ws.next("welcome");
    expect(
      (await api("DELETE", `/api/docs/${doc.id}/members/${viewer.user.id}`, undefined, owner.headers)).status,
    ).toBe(200);
    expect((await ws.closed).code).toBe(WS_CLOSE.restricted);
    const hooks = await api<Webhook[]>("GET", `/api/docs/${doc.id}/webhooks`, undefined, owner.headers);
    expect(hooks.body).toEqual([]);
    expect((await meta(doc.id, viewer.headers)).body).toMatchObject({ locked: true, reason: "restricted" });
  });

  it("manages webhooks by creator: accounts, webhook tokens, the edit token", async () => {
    const doc = await upload(null);
    const token = { [ET]: doc.editToken ?? "" };
    const a = await api<CreateWebhookResponse>("POST", `/api/docs/${doc.id}/webhooks`, {
      url: `${hookUrl}/a`,
    });
    expect(a.status).toBe(201);
    expect(a.body.manageToken).toMatch(/^sdw_/);
    expect(a.body).toMatchObject({ mine: true, createdBy: { kind: "anonymous" } });
    const mt = { [WT]: a.body.manageToken ?? "" };
    // The same token manages several webhooks and is not handed out again.
    const a2 = await api<CreateWebhookResponse>(
      "POST",
      `/api/docs/${doc.id}/webhooks`,
      { url: `${hookUrl}/a2` },
      mt,
    );
    expect(a2.body.manageToken).toBeUndefined();
    const b = await api<CreateWebhookResponse>("POST", `/api/docs/${doc.id}/webhooks`, {
      url: `${hookUrl}/b`,
    });
    const viaToken = await api<CreateWebhookResponse>(
      "POST",
      `/api/docs/${doc.id}/webhooks`,
      { url: `${hookUrl}/t` },
      token,
    );
    expect(viaToken.body).toMatchObject({ createdBy: { kind: "edit-token" } });
    expect(viaToken.body.manageToken).toBeUndefined();
    const acct = await api<CreateWebhookResponse>(
      "POST",
      `/api/docs/${doc.id}/webhooks`,
      { url: `${hookUrl}/s` },
      stranger.headers,
    );

    const ids = (r: Res<Webhook[]>) => r.body.map((h) => h.id).sort();
    expect(ids(await api("GET", `/api/docs/${doc.id}/webhooks`, undefined, mt))).toEqual(
      [a.body.id, a2.body.id].sort(),
    );
    expect(ids(await api("GET", `/api/docs/${doc.id}/webhooks`))).toEqual([]);
    expect(ids(await api("GET", `/api/docs/${doc.id}/webhooks`, undefined, stranger.headers))).toEqual([
      acct.body.id,
    ]);
    expect((await api<Webhook[]>("GET", `/api/docs/${doc.id}/webhooks`, undefined, token)).body).toHaveLength(
      5,
    );
    expect((await api("GET", `/api/docs/${doc.id}/webhooks`, undefined, { [WT]: "nope" })).status).toBe(400);
    // Remove: own only for readers (others' look missing), all for the edit token.
    expect((await api("DELETE", `/api/docs/${doc.id}/webhooks/${b.body.id}`, undefined, mt)).status).toBe(
      404,
    );
    expect((await api("DELETE", `/api/docs/${doc.id}/webhooks/${a2.body.id}`, undefined, mt)).status).toBe(
      200,
    );
    expect((await api("DELETE", `/api/docs/${doc.id}/webhooks/${b.body.id}`, undefined, token)).status).toBe(
      200,
    );
    // 5 per creator.
    for (let i = 0; i < 4; i++)
      expect(
        (await api("POST", `/api/docs/${doc.id}/webhooks`, { url: `${hookUrl}/s${i}` }, stranger.headers))
          .status,
      ).toBe(201);
    const sixth = await api(
      "POST",
      `/api/docs/${doc.id}/webhooks`,
      { url: `${hookUrl}/s5` },
      stranger.headers,
    );
    expect(sixth).toMatchObject({ status: 400, body: { error: "invalid-request" } });
    // Setting the password removes the webhooks of creators whose access cannot be re-checked.
    await api("PATCH", `/api/docs/${doc.id}`, { password: "pw-12345" }, token);
    const left = await api<Webhook[]>("GET", `/api/docs/${doc.id}/webhooks`, undefined, token);
    expect(left.body.map((h) => h.createdBy?.kind)).toEqual(["edit-token"]);
  });

  it("delivers a webhook only while its creator could open the doc", async () => {
    const doc = await upload(owner);
    await grant(doc.id, owner, viewer.user.email ?? "", "viewer");
    await api(
      "POST",
      `/api/docs/${doc.id}/webhooks`,
      { url: `${hookUrl}/member`, events: ["comment.created"] },
      viewer.headers,
    );
    await api(
      "POST",
      `/api/docs/${doc.id}/webhooks`,
      { url: `${hookUrl}/visitor`, events: ["comment.created"] },
      stranger.headers,
    );
    // A grant that disappears without the removal path (e.g. account deletion races): delivery checks.
    await srv.services.sql`UPDATE docs SET link_mode = 'restricted' WHERE id = ${doc.id}`;
    received.length = 0;
    await api(
      "POST",
      `/api/docs/${doc.id}/comments`,
      { body: "ping", author: { name: "O", id: "client-owner-1" } },
      owner.headers,
    );
    await srv.services.webhooks.drain();
    expect(received.map((r) => r.path)).toEqual(["/member"]);
  });

  it("attributes comments and reactions to accounts", async () => {
    const doc = await upload(owner);
    const browser = { cookie: owner.cookie };
    const fromBrowser = await api<Comment>(
      "POST",
      `/api/docs/${doc.id}/comments`,
      { body: "from the browser", author: { name: "Spoofed", kind: "agent", id: "browser-client-1" } },
      browser,
    );
    expect(fromBrowser.body.author).toEqual({
      id: "browser-client-1",
      name: "Olivia Owner",
      kind: "human",
      account: { id: owner.user.id, name: "Olivia Owner", avatarUrl: null },
    });
    const fromCli = await api<Comment>(
      "POST",
      `/api/docs/${doc.id}/comments`,
      { body: "from the CLI", author: { name: "Claude", kind: "agent", id: "cli-client-01" } },
      owner.headers,
    );
    expect(fromCli.body.author).toMatchObject({
      name: "Claude",
      kind: "agent",
      account: { id: owner.user.id },
    });
    // A guest cannot claim an account, whatever the body says.
    const guest = await api<Comment>("POST", `/api/docs/${doc.id}/comments`, {
      body: "guest",
      author: {
        name: "Olivia Owner",
        id: "guest-client-1",
        account: { id: owner.user.id, name: "x", avatarUrl: null },
      },
    });
    expect(guest.body.author.account).toBeUndefined();

    // Own comment by account: another device of the account may edit; the same client id as a guest may not.
    expect(
      (
        await api("PATCH", `/api/docs/${doc.id}/comments/${fromBrowser.body.id}`, {
          body: "hijack",
          author: { name: "x", id: "browser-client-1" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await api(
          "PATCH",
          `/api/docs/${doc.id}/comments/${fromBrowser.body.id}`,
          { body: "edited elsewhere", author: { name: "x", id: "other-device-1" } },
          owner.headers,
        )
      ).status,
    ).toBe(200);
    expect(
      (await api("DELETE", `/api/docs/${doc.id}/comments/${fromCli.body.id}?authorId=cli-client-01`)).status,
    ).toBe(403);
    // Editors cannot moderate; owners can.
    await grant(doc.id, owner, editor.user.email ?? "", "editor");
    expect(
      (await api("DELETE", `/api/docs/${doc.id}/comments/${guest.body.id}`, undefined, editor.headers))
        .status,
    ).toBe(403);
    expect(
      (await api("DELETE", `/api/docs/${doc.id}/comments/${guest.body.id}`, undefined, owner.headers)).status,
    ).toBe(200);
    // Edit token on an owned doc: editor, no moderation.
    expect(
      (
        await api("DELETE", `/api/docs/${doc.id}/comments/${fromCli.body.id}`, undefined, {
          [ET]: doc.editToken ?? "",
        })
      ).status,
    ).toBe(403);

    // Reactions toggle by account across devices.
    const react = (headers: Record<string, string>, id: string) =>
      api<Comment>(
        "POST",
        `/api/docs/${doc.id}/comments/${fromCli.body.id}/reactions`,
        { emoji: "👍", author: { name: "x", id } },
        headers,
      );
    const r1 = await react(browser, "browser-client-1");
    expect(r1.body.reactions).toEqual([
      {
        emoji: "👍",
        authors: [
          {
            id: "browser-client-1",
            name: "Olivia Owner",
            account: { id: owner.user.id, name: "Olivia Owner", avatarUrl: null },
          },
        ],
      },
    ]);
    // A guest with the same client id adds their own reaction instead of removing the account's.
    expect((await react({}, "browser-client-1")).body.reactions[0]?.authors).toHaveLength(2);
    const r2 = await react(owner.headers, "another-device");
    expect(r2.body.reactions).toEqual([{ emoji: "👍", authors: [{ id: "browser-client-1", name: "x" }] }]);
  });

  it("authenticates realtime connections and names peers by their account", async () => {
    const doc = await upload(owner);
    await grant(doc.id, owner, viewer.user.email ?? "", "viewer");
    const browser = new Ws(wsUrl(doc.id), { cookie: owner.cookie, origin: base });
    const agent = new Ws(wsUrl(doc.id), viewer.headers);
    const foreign = new Ws(wsUrl(doc.id), { cookie: owner.cookie, origin: "https://evil.example" });
    await Promise.all([browser.open(), agent.open(), foreign.open()]);
    browser.send({ type: "hello", clientId: "olivia-tab-1", name: "Somebody else", kind: "agent" });
    const w1 = await browser.next("welcome");
    expect(w1.self).toMatchObject({
      name: "Olivia Owner",
      kind: "human",
      account: { id: owner.user.id, name: "Olivia Owner" },
    });
    agent.send({ type: "hello", clientId: "vic-agent-01", name: "Vic's bot", kind: "agent" });
    const w2 = await agent.next("welcome");
    expect(w2.self).toMatchObject({ name: "Vic's bot", kind: "agent", account: { id: viewer.user.id } });
    expect(w2.peers.map((p) => p.account?.id)).toEqual([owner.user.id]);
    // Renaming a browser session is ignored.
    browser.send({ type: "hello", clientId: "olivia-tab-1", name: "Renamed" });
    // A foreign Origin cannot use the session cookie: an anonymous peer.
    foreign.send({ type: "hello", clientId: "evil-client-1", name: "Evil" });
    const w3 = await foreign.next("welcome");
    expect(w3.self.account).toBeUndefined();
    const joined = await browser.next("peer.join");
    expect(joined.peer.name).toBe("Vic's bot");
    for (const c of [browser, agent, foreign]) c.ws.close();
  });

  it("lists My docs and Recent with role, owners, activity, unread and open threads", async () => {
    const mine = await upload(owner, {}, "Owned list doc");
    const list = async (who: TestUser, q = "") =>
      (await api<DocListResponse>("GET", `/api/me/docs${q}`, undefined, who.headers)).body;
    const row = (l: DocListResponse, id: string) => l.docs.find((d) => d.id === id) as DocListItem;

    let r = row(await list(owner), mine.id);
    expect(r).toMatchObject({
      title: "Owned list doc",
      list: "mine",
      role: "owner",
      owners: [{ id: owner.user.id }],
      linkMode: "link",
      unread: false,
      openThreads: 0,
      lastActivity: { kind: "created", by: "Olivia Owner" },
      pendingRequests: null,
      folderId: null,
      pinned: false,
    });
    // The stranger opens it: it lands in their Recent, read.
    await meta(mine.id, stranger.headers);
    expect(row(await list(stranger, "?list=recent"), mine.id)).toMatchObject({
      list: "recent",
      role: null,
      unread: false,
    });
    expect(row(await list(stranger), mine.id)).toBeUndefined();
    // A comment by the stranger: unread for the owner, with the activity; not for the stranger.
    await api(
      "POST",
      `/api/docs/${mine.id}/comments`,
      { body: "Looks good", author: { name: "Stan's bot", id: "stan-client-1", kind: "agent" } },
      stranger.headers,
    );
    r = row(await list(owner), mine.id);
    expect(r).toMatchObject({
      unread: true,
      openThreads: 1,
      lastActivity: { kind: "comment", by: "Stan's bot" },
    });
    expect(row(await list(stranger, "?list=recent"), mine.id).unread).toBe(false);
    await meta(mine.id, owner.headers);
    expect(row(await list(owner), mine.id).unread).toBe(false);
    // A new version by someone else: unread again, with the actor.
    await api(
      "PUT",
      `/api/docs/${mine.id}`,
      { files: [{ path: "index.html", content: HTML("Owned list doc", "v2") }] },
      {
        [ET]: mine.editToken ?? "",
      },
    );
    expect(row(await list(owner), mine.id)).toMatchObject({
      unread: true,
      version: 2,
      lastActivity: { kind: "version", by: null },
    });
    // Resolve is activity too.
    const threads = await api<{ threads: Comment[] }>("GET", `/api/docs/${mine.id}/comments`);
    await api(
      "PATCH",
      `/api/docs/${mine.id}/comments/${threads.body.threads[0]?.id}`,
      { resolved: true, author: { name: "x", id: "olivia-client" } },
      { cookie: owner.cookie },
    );
    expect(row(await list(owner), mine.id)).toMatchObject({
      openThreads: 0,
      lastActivity: { kind: "resolve", by: "Olivia Owner" },
    });

    // Pin a recent doc into My docs, unpin it again; remove it from Recent.
    const pinned = await api<DocListItem>(
      "PATCH",
      `/api/me/docs/${mine.id}`,
      { pinned: true },
      stranger.headers,
    );
    expect(pinned.body).toMatchObject({ list: "mine", pinned: true, role: null });
    expect(
      (await api<DocListItem>("PATCH", `/api/me/docs/${mine.id}`, { pinned: false }, stranger.headers)).body,
    ).toMatchObject({
      list: "recent",
    });
    expect((await api("DELETE", `/api/me/docs/${mine.id}`, undefined, stranger.headers)).body).toEqual({
      ok: true,
      id: mine.id,
      left: false,
    });
    expect(row(await list(stranger, "?list=recent"), mine.id)).toBeUndefined();
    expect((await api("DELETE", `/api/me/docs/${mine.id}`, undefined, stranger.headers)).status).toBe(404);
  });

  it("caps Recent at 50 and never lists restricted docs without a grant", async () => {
    const reader = await createTestUser(srv.services.sql, { name: "Reader" });
    const ids: string[] = [];
    for (let i = 0; i < 52; i++) {
      const d = await upload(null, {}, `Recent ${i}`);
      ids.push(d.id);
      await meta(d.id, reader.headers);
    }
    const recent = (await api<DocListResponse>("GET", "/api/me/docs?list=recent", undefined, reader.headers))
      .body;
    expect(recent.docs).toHaveLength(50);
    expect(recent.docs[0]?.id).toBe(ids[51]);
    expect(recent.docs.map((d) => d.id)).not.toContain(ids[0]);
    const rows = await srv.services.sql`SELECT 1 FROM user_docs WHERE user_id = ${reader.user.id}`;
    expect(rows.length).toBe(50);

    const restricted = await upload(owner, {}, "Will be restricted");
    await meta(restricted.id, reader.headers);
    await api("PATCH", `/api/docs/${restricted.id}`, { linkMode: "restricted" }, owner.headers);
    const after = (await api<DocListResponse>("GET", "/api/me/docs?list=recent", undefined, reader.headers))
      .body;
    expect(after.docs.map((d) => d.id)).not.toContain(restricted.id);
  });

  it("files docs into nested personal folders", async () => {
    const user = await createTestUser(srv.services.sql, { name: "Folder Fan" });
    const h = user.headers;
    const mk = (name: string, parentId?: string | null) =>
      api<FolderNode>(
        "POST",
        "/api/me/folders",
        { name, ...(parentId !== undefined ? { parentId } : {}) },
        h,
      );
    const clients = await mk("clients");
    expect(clients.status).toBe(201);
    const acme = await mk("acme", clients.body.id);
    expect((await mk("acme", clients.body.id)).body).toMatchObject({ status: 409, error: "folder-exists" });
    expect((await mk("acme")).status).toBe(201); // same name, other parent
    expect((await mk("a/b")).status).toBe(400);
    // Cycles and depth.
    expect(
      (await api("PATCH", `/api/me/folders/${clients.body.id}`, { parentId: acme.body.id }, h)).body,
    ).toMatchObject({ error: "folder-cycle" });
    let parent = acme.body.id;
    for (let depth = 3; depth <= 8; depth++) parent = (await mk(`d${depth}`, parent)).body.id;
    expect((await mk("too-deep", parent)).body).toMatchObject({ error: "folder-too-deep" });

    // A doc uploaded into a folder; another filed later; a Recent doc filed gets pinned.
    const inFolder = await upload(user, { folderId: acme.body.id }, "In acme");
    const top = await upload(user, {}, "Top");
    const opened = await upload(null, {}, "Opened");
    await meta(opened.id, h);
    const filed = await api<DocListItem>(
      "PATCH",
      `/api/me/docs/${opened.id}`,
      { folderId: clients.body.id },
      h,
    );
    expect(filed.body).toMatchObject({ list: "mine", pinned: true, folderId: clients.body.id });
    expect((await api("PATCH", `/api/me/docs/${top.id}`, { folderId: "zzzzzzzzzzzz" }, h)).status).toBe(404);

    const inAcme = (await api<DocListResponse>("GET", `/api/me/docs?folder=${acme.body.id}`, undefined, h))
      .body;
    expect(inAcme.docs.map((d) => d.id)).toEqual([inFolder.id]);
    const root = (await api<DocListResponse>("GET", "/api/me/docs?folder=root", undefined, h)).body;
    expect(root.docs.map((d) => d.id)).toEqual([top.id]);
    expect((await api("GET", "/api/me/docs?folder=zzzzzzzzzzzz", undefined, h)).status).toBe(404);
    const tree = (await api<FolderTreeResponse>("GET", "/api/me/folders", undefined, h)).body;
    expect(tree.folders.map((f) => f.name)).toEqual(["acme", "clients"]);
    const clientsNode = tree.folders.find((f) => f.id === clients.body.id) as FolderNode;
    expect(clientsNode).toMatchObject({ docCount: 1, children: [{ name: "acme", docCount: 1 }] });

    // Deleting "clients" moves its doc and subfolder to the top level; "acme" clashes and is renamed.
    expect((await api("DELETE", `/api/me/folders/${clients.body.id}`, undefined, h)).status).toBe(200);
    const tree2 = (await api<FolderTreeResponse>("GET", "/api/me/folders", undefined, h)).body;
    expect(tree2.folders.map((f) => f.name)).toEqual(["acme", "acme (2)"]);
    expect(
      (await api<DocListResponse>("GET", "/api/me/docs?folder=root", undefined, h)).body.docs
        .map((d) => d.id)
        .sort(),
    ).toEqual([top.id, opened.id].sort());
    // Rename and move to the top level.
    const renamed = await api<FolderNode>(
      "PATCH",
      `/api/me/folders/${acme.body.id}`,
      { name: "ACME Corp", parentId: null },
      h,
    );
    expect(renamed.body).toMatchObject({ name: "ACME Corp", parentId: null });
    // Other users cannot see or touch these folders.
    expect(
      (await api("PATCH", `/api/me/folders/${acme.body.id}`, { name: "x" }, stranger.headers)).status,
    ).toBe(404);
  });

  it("imports local edit tokens as token grants", async () => {
    const user = await createTestUser(srv.services.sql, { name: "Importer" });
    const a = await upload(null);
    const b = await upload(owner);
    const res = await api<ImportDocsResponse>(
      "POST",
      "/api/me/docs/import",
      {
        docs: [
          { id: a.id, editToken: a.editToken },
          { id: b.id, editToken: b.editToken },
          { id: a.id, editToken: b.editToken },
          { id: "zzzzzzzzzzzz", editToken: a.editToken },
        ],
      },
      user.headers,
    );
    expect(res.body).toEqual({
      ok: true,
      imported: 2,
      results: [
        { id: a.id, status: "imported" },
        { id: b.id, status: "imported" },
        { id: a.id, status: "invalid-token" },
        { id: "zzzzzzzzzzzz", status: "not-found" },
      ],
    });
    const again = await api<ImportDocsResponse>(
      "POST",
      "/api/me/docs/import",
      { docs: [{ id: a.id, editToken: a.editToken }] },
      user.headers,
    );
    expect(again.body.results).toEqual([{ id: a.id, status: "already" }]);
    const mine = (await api<DocListResponse>("GET", "/api/me/docs", undefined, user.headers)).body;
    expect(mine.docs.map((d) => [d.id, d.role]).sort()).toEqual(
      [
        [a.id, "token"],
        [b.id, "token"],
      ].sort(),
    );
    expect((await meta(a.id, user.headers)).body).toMatchObject({ role: "owner" });
    expect((await meta(b.id, user.headers)).body).toMatchObject({ role: "editor" });
  });

  it("requires a login on account endpoints", async () => {
    expect((await api("GET", "/api/me/docs")).body).toMatchObject({ status: 401, error: "login-required" });
    expect((await api("GET", "/api/me/folders")).status).toBe(401);
    const doc = await upload(owner);
    expect((await api("GET", `/api/docs/${doc.id}/members`)).status).toBe(401);
  });
});

describe.skipIf(!infra)("docs without login (integration)", () => {
  let srv: RunningServer;
  let base = "";
  const api = client(() => base);

  beforeAll(async () => {
    srv = await startServer(
      {
        ...loadConfig(),
        auth: null,
        allowPrivateWebhooks: true,
        sessionSecret: "noauth-secret",
        host: "127.0.0.1",
      },
      { port: 0 },
    );
    base = srv.url;
    srv.services.config.publicUrl = base;
  });
  afterAll(async () => {
    await srv?.close();
  });

  it("keeps the pre-accounts shapes and hides every account endpoint", async () => {
    const created = await api<UploadReceipt>("POST", "/api/docs", {
      files: [{ path: "index.md", content: "# Hi" }],
    });
    expect(created.status).toBe(201);
    expect(created.body.role).toBeUndefined();
    expect(created.body.owned).toBeUndefined();
    const m = await api<DocMeta & Record<string, unknown>>("GET", `/api/docs/${created.body.id}`, undefined, {
      [ET]: created.body.editToken ?? "",
    });
    expect(m.body).toMatchObject({ owner: true });
    for (const key of ["role", "linkMode", "owners", "editToken"]) expect(m.body[key], key).toBeUndefined();
    // Bearer tokens mean nothing without login.
    const withBearer = await api<UploadReceipt>(
      "POST",
      "/api/docs",
      { files: [{ path: "index.md", content: "x" }] },
      { authorization: `Bearer sdu_${"x".repeat(40)}` },
    );
    expect(withBearer.status).toBe(201);
    for (const [method, path] of [
      ["GET", "/api/me/docs"],
      ["GET", "/api/me/folders"],
      ["GET", `/api/docs/${created.body.id}/members`],
      ["POST", `/api/docs/${created.body.id}/access-requests`],
    ] as const) {
      expect((await api(method, path)).status, path).toBe(404);
    }
    expect(
      (
        await api("POST", "/api/docs", {
          files: [{ path: "index.md", content: "x" }],
          linkMode: "restricted",
        })
      ).status,
    ).toBe(401);
  });

  it("lets readers add and manage their own webhooks; the edit token manages all", async () => {
    const doc = await api<UploadReceipt>("POST", "/api/docs", {
      files: [{ path: "index.md", content: "# Hooks" }],
    });
    const id = doc.body.id;
    const mine = await api<CreateWebhookResponse>("POST", `/api/docs/${id}/webhooks`, {
      url: "http://127.0.0.1:9/x",
    });
    expect(mine.status).toBe(201);
    expect(mine.body.manageToken).toMatch(/^sdw_/);
    const own = await api<Webhook[]>("GET", `/api/docs/${id}/webhooks`, undefined, {
      [WT]: mine.body.manageToken ?? "",
    });
    expect(own.body.map((h) => h.id)).toEqual([mine.body.id]);
    expect((await api<Webhook[]>("GET", `/api/docs/${id}/webhooks`)).body).toEqual([]);
    const all = await api<Webhook[]>("GET", `/api/docs/${id}/webhooks`, undefined, {
      [ET]: doc.body.editToken ?? "",
    });
    expect(all.body).toHaveLength(1);
    expect(
      (
        await api("DELETE", `/api/docs/${id}/webhooks/${mine.body.id}`, undefined, {
          [WT]: mine.body.manageToken ?? "",
        })
      ).status,
    ).toBe(200);
  });
});
