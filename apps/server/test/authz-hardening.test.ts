/**
 * Regression tests for the document authorization hardening (security review of the accounts branch):
 * permissions re-checked under the doc row lock, WebSocket admission vs. invalidation, settings
 * transitions decided on the locked row, webhook creation / delivery / quotas, the personal doc list,
 * id-based grants, comments and reactions of deleted accounts, and the seen state.
 *
 * Races are forced, not hoped for: `setRaceHook` (src/racehooks.ts) pauses the request at the point
 * between its first check and its transaction, and the test makes the concurrent change right there.
 * Runs against the dev Postgres + S3 (skipped when unreachable; `pnpm infra`).
 */
import { createServer, type Server } from "node:http";
import { connect as tcpConnect, type AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  HEADERS,
  LIMITS,
  WS_CLOSE,
  type Comment,
  type CreateWebhookResponse,
  type DocListItem,
  type DocListResponse,
  type GrantResponse,
  type UnlockResponse,
  type UploadReceipt,
} from "@sharedoc/shared";
import { startServer, type RunningServer } from "../src/app.ts";
import { parseTrustedProxies } from "../src/clientip.ts";
import { loadConfig } from "../src/config.ts";
import { clearRaceHooks, setRaceHook } from "../src/racehooks.ts";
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
if (!infra) console.warn("[authz-hardening] Postgres/S3 not reachable — run `pnpm infra`. Skipping.");

const ET = HEADERS.editToken;

interface Res<T> {
  status: number;
  body: T;
}

const HTML = (title: string, extra = "") =>
  `<!doctype html><html><head><title>${title}</title></head><body><p>Hello. ${extra}</p></body></html>`;

/** Resolves with the close code, or "open" when the socket is still in the room after `ms`. */
function closeCodeWithin(url: string, headers: Record<string, string>, ms = 3000) {
  return new Promise<number | "open">((resolve) => {
    const ws = new WebSocket(url, { headers });
    ws.on("error", () => {});
    const timer = setTimeout(() => {
      ws.terminate();
      resolve("open");
    }, ms);
    ws.on("close", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

describe.skipIf(!infra)("document authorization hardening (integration)", () => {
  let srv: RunningServer;
  let base = "";
  let hookServer: Server;
  let hookUrl = "";
  const received: string[] = [];
  /** Called for each webhook request before it is answered; returns the status to answer with. */
  let onHook: (path: string) => Promise<number> = async () => 200;
  let a: TestUser; // owner
  let b: TestUser; // co-owner / editor
  let u: TestUser; // reader

  async function api<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<Res<T>> {
    const res = await fetch(base + path, {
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
  }

  const upload = async (who: TestUser | null, extra: Record<string, unknown> = {}) => {
    const res = await api<UploadReceipt>(
      "POST",
      "/api/docs",
      { files: [{ path: "index.html", content: HTML("Doc") }], ...extra },
      who ? who.headers : {},
    );
    expect(res.status).toBe(201);
    return res.body;
  };
  const grant = async (doc: string, by: TestUser, to: TestUser, role: string) => {
    const res = await api<GrantResponse>(
      "PUT",
      `/api/docs/${doc}/members`,
      { email: to.user.email, role },
      by.headers,
    );
    expect(res.status).toBe(200);
  };
  const removeMember = async (doc: string, by: TestUser, who: TestUser) => {
    const res = await api("DELETE", `/api/docs/${doc}/members/${who.user.id}`, undefined, by.headers);
    expect(res.status).toBe(200);
  };
  const docRow = async (id: string) =>
    (
      await srv.services.sql<
        {
          current_version: number;
          password_hash: string | null;
          link_mode: string;
          expires_at: Date | null;
        }[]
      >`SELECT current_version, password_hash, link_mode, expires_at FROM docs WHERE id = ${id}`
    )[0];
  const listItem = async (who: TestUser, id: string, list = "recent") => {
    const res = await api<DocListResponse>("GET", `/api/me/docs?list=${list}`, undefined, who.headers);
    return res.body.docs.find((d) => d.id === id) as DocListItem | undefined;
  };
  const comment = (doc: string, headers: Record<string, string>, clientId: string, body = "hi") =>
    api<Comment>(
      "POST",
      `/api/docs/${doc}/comments`,
      { body, author: { name: "Someone", id: clientId } },
      headers,
    );
  const wsUrl = (id: string) => `${base.replace("http", "ws")}/api/docs/${id}/ws`;

  beforeAll(async () => {
    const config = withAuth({
      ...loadConfig(),
      allowPrivateWebhooks: true,
      sessionSecret: "hardening-secret",
      host: "127.0.0.1",
      // Lets tests act from several client addresses (x-forwarded-for).
      trustedProxies: parseTrustedProxies("127.0.0.1,::1"),
    });
    srv = await startServer(config, { port: 0, webhookRetryDelaysMs: [20] });
    base = srv.url;
    srv.services.config.publicUrl = base;
    hookServer = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        received.push(req.url ?? "");
        void onHook(req.url ?? "").then((status) => {
          res.statusCode = status;
          res.end("ok");
        });
      });
    });
    await new Promise<void>((r) => hookServer.listen(0, "127.0.0.1", () => r()));
    hookUrl = `http://127.0.0.1:${(hookServer.address() as AddressInfo).port}`;
    const sql = srv.services.sql;
    a = await createTestUser(sql, { name: "Ada Owner" });
    b = await createTestUser(sql, { name: "Bo Coowner" });
    u = await createTestUser(sql, { name: "Uma Reader" });
  });
  afterEach(() => {
    clearRaceHooks();
    onHook = async () => 200;
  });
  afterAll(async () => {
    await srv?.close();
    await new Promise<void>((r) => (hookServer ? hookServer.close(() => r()) : r()));
  });

  // ── 1. Privileged writes re-check the caller's role under the doc row lock ──

  describe("a co-owner removed while the request is in flight", () => {
    const setup = async () => {
      const doc = await upload(a);
      await grant(doc.id, a, b, "owner");
      return doc;
    };

    it("cannot publish a version", async () => {
      const doc = await setup();
      setRaceHook("docs.put.beforeLock", () => removeMember(doc.id, a, b));
      const res = await api(
        "PUT",
        `/api/docs/${doc.id}`,
        { files: [{ path: "index.html", content: HTML("Doc", "v2") }] },
        b.headers,
      );
      expect(res.status).toBe(403);
      expect((await docRow(doc.id))?.current_version).toBe(1);
    });

    it("cannot change settings or expiry", async () => {
      const doc = await setup();
      setRaceHook("docs.patch.beforeLock", () => removeMember(doc.id, a, b));
      const res = await api("PATCH", `/api/docs/${doc.id}`, { expiresIn: "1d" }, b.headers);
      expect(res.status).toBe(403);
      expect((await docRow(doc.id))?.expires_at).toBeNull();
    });

    it("cannot delete the doc", async () => {
      const doc = await setup();
      setRaceHook("docs.delete.beforeLock", () => removeMember(doc.id, a, b));
      const res = await api("DELETE", `/api/docs/${doc.id}`, undefined, b.headers);
      expect(res.status).toBe(403);
      expect(await docRow(doc.id)).toBeDefined();
    });

    it("cannot finish a grant", async () => {
      const doc = await setup();
      setRaceHook("members.grant.beforeLock", () => removeMember(doc.id, a, b));
      const res = await api(
        "PUT",
        `/api/docs/${doc.id}/members`,
        { email: u.user.email, role: "editor" },
        b.headers,
      );
      expect(res.status).toBe(403);
      const rows = await srv.services.sql`
        SELECT 1 FROM doc_members WHERE doc_id = ${doc.id} AND user_id = ${u.user.id}`;
      expect(rows).toHaveLength(0);
    });

    it("cannot moderate comments", async () => {
      const doc = await setup();
      const guest = await comment(doc.id, {}, "guest-client-1");
      setRaceHook("comments.delete.beforeLock", () => removeMember(doc.id, a, b));
      const del = await api("DELETE", `/api/docs/${doc.id}/comments/${guest.body.id}`, undefined, b.headers);
      expect(del.status).toBe(403);
      await grant(doc.id, a, b, "owner");
      setRaceHook("comments.update.beforeLock", () => removeMember(doc.id, a, b));
      const edit = await api(
        "PATCH",
        `/api/docs/${doc.id}/comments/${guest.body.id}`,
        { body: "moderated", author: { name: "Bo", id: "bo-client-01" } },
        b.headers,
      );
      expect(edit.status).toBe(403);
      const [row] = await srv.services.sql<{ body: string }[]>`
        SELECT body FROM comments WHERE id = ${guest.body.id}`;
      expect(row?.body).toBe("hi");
    });
  });

  // ── 2. WebSocket admission is coordinated with invalidation ──

  it("does not admit a WebSocket whose access was revoked during the final check", async () => {
    const doc = await upload(a);
    // The second check is the revalidation right before joining; restrict the doc in the middle of it.
    setRaceHook("wsauth.afterDoc.2", async () => {
      const res = await api("PATCH", `/api/docs/${doc.id}`, { linkMode: "restricted" }, a.headers);
      expect(res.status).toBe(200);
    });
    expect(await closeCodeWithin(wsUrl(doc.id), {})).toBe(WS_CLOSE.restricted);
    expect(srv.services.hub.roomSize(doc.id)).toBe(0);
  });

  it("re-validates the auth token before joining and closes connections by token", async () => {
    const doc = await upload(a, { linkMode: "restricted" });
    const member = await createTestUser(srv.services.sql, { name: "Mo Member" });
    await grant(doc.id, a, member, "viewer");
    // Logout lands while the upgrade is being revalidated: the revoked token must not get in.
    setRaceHook("wsauth.afterDoc.2", async () => {
      await srv.services.sql`DELETE FROM auth_tokens WHERE id = ${member.bearerId}`;
      srv.services.hub.closeTokens([member.bearerId], WS_CLOSE.locked, "logged out");
    });
    expect(await closeCodeWithin(wsUrl(doc.id), member.headers)).toBe(WS_CLOSE.restricted);

    // closeTokens closes exactly the connections authenticated with those tokens.
    const viaSession = new WebSocket(wsUrl(doc.id), { headers: { cookie: member.cookie, origin: base } });
    const viaOwner = new WebSocket(wsUrl(doc.id), { headers: a.headers });
    for (const ws of [viaSession, viaOwner]) ws.on("error", () => {});
    await Promise.all([viaSession, viaOwner].map((ws) => new Promise((r) => ws.once("open", () => r(null)))));
    await expect.poll(() => srv.services.hub.roomSize(doc.id)).toBe(2);
    const closed = new Promise<number>((r) => viaSession.once("close", (code) => r(code)));
    srv.services.hub.closeTokens([member.sessionId], WS_CLOSE.locked, "logged out");
    expect(await closed).toBe(WS_CLOSE.locked);
    expect(viaOwner.readyState).toBe(WebSocket.OPEN);
    viaOwner.close();
  });

  // ── 3. Settings transitions are decided on the locked row ──

  describe("concurrent settings changes", () => {
    it("clear the password when the switch to restricted wins after a password was set", async () => {
      const doc = await upload(a, { linkMode: "restricted" });
      // Read as already restricted; meanwhile it goes back to link with a password.
      setRaceHook("docs.patch.beforeLock", async () => {
        const res = await api(
          "PATCH",
          `/api/docs/${doc.id}`,
          { linkMode: "link", password: "s3cret-pw" },
          a.headers,
        );
        expect(res.status).toBe(200);
      });
      const res = await api("PATCH", `/api/docs/${doc.id}`, { linkMode: "restricted" }, a.headers);
      expect(res.status).toBe(200);
      expect(await docRow(doc.id)).toMatchObject({ link_mode: "restricted", password_hash: null });
    });

    it("refuse a password once the doc became restricted (settings)", async () => {
      const doc = await upload(a);
      setRaceHook("docs.patch.beforeLock", async () => {
        await api("PATCH", `/api/docs/${doc.id}`, { linkMode: "restricted" }, a.headers);
      });
      const res = await api("PATCH", `/api/docs/${doc.id}`, { password: "s3cret-pw" }, a.headers);
      expect(res.status).toBe(400);
      expect(await docRow(doc.id)).toMatchObject({ link_mode: "restricted", password_hash: null });
    });

    it("refuse a password once the doc became restricted (new version)", async () => {
      const doc = await upload(a);
      setRaceHook("docs.put.beforeLock", async () => {
        await api("PATCH", `/api/docs/${doc.id}`, { linkMode: "restricted" }, a.headers);
      });
      const res = await api(
        "PUT",
        `/api/docs/${doc.id}`,
        { files: [{ path: "index.html", content: HTML("Doc", "v2") }], password: "s3cret-pw" },
        a.headers,
      );
      expect(res.status).toBe(400);
      expect(await docRow(doc.id)).toMatchObject({
        link_mode: "restricted",
        password_hash: null,
        current_version: 1,
      });
    });
  });

  // ── 4. Webhook creation vs. a password change ──

  it("re-checks a webhook creator's access under the doc lock", async () => {
    const doc = await upload(a);
    setRaceHook("webhooks.create.beforeLock", async () => {
      const res = await api("PATCH", `/api/docs/${doc.id}`, { password: "s3cret-pw" }, a.headers);
      expect(res.status).toBe(200);
    });
    const res = await api("POST", `/api/docs/${doc.id}/webhooks`, { url: `${hookUrl}/raced` });
    expect(res.status).toBe(401);
    expect(await srv.services.sql`SELECT 1 FROM webhooks WHERE doc_id = ${doc.id}`).toHaveLength(0);
  });

  it("binds link visitors' webhooks to the password they were created under", async () => {
    const doc = await upload(a);
    const res = await api<CreateWebhookResponse>("POST", `/api/docs/${doc.id}/webhooks`, {
      url: `${hookUrl}/bound`,
      events: ["doc.updated"],
    });
    expect(res.status).toBe(201);
    // A password set without the usual cleanup (as if the removal had raced): no longer delivered.
    await srv.services.sql`UPDATE docs SET password_hash = 'scrypt$changed' WHERE id = ${doc.id}`;
    srv.services.webhooks.dispatch({ event: "doc.updated", docId: doc.id, docUrl: doc.url, version: 1 });
    await srv.services.webhooks.drain();
    expect(received.filter((p) => p === "/bound")).toHaveLength(0);
    await srv.services.sql`UPDATE docs SET password_hash = NULL WHERE id = ${doc.id}`;
    srv.services.webhooks.dispatch({ event: "doc.updated", docId: doc.id, docUrl: doc.url, version: 1 });
    await srv.services.webhooks.drain();
    expect(received.filter((p) => p === "/bound")).toHaveLength(1);
  });

  // ── 5. The personal doc list ──

  it("lists a link doc as a locked placeholder once a password was set", async () => {
    const doc = await upload(a, { title: "Secret plans" });
    expect((await api("GET", `/api/docs/${doc.id}`, undefined, u.headers)).status).toBe(200);
    await comment(doc.id, a.headers, "ada-client-01");
    expect(await listItem(u, doc.id)).toMatchObject({ title: "Secret plans", openThreads: 1 });
    expect((await listItem(u, doc.id))?.locked).toBeUndefined();

    await api("PATCH", `/api/docs/${doc.id}`, { password: "s3cret-pw" }, a.headers);
    const locked = await listItem(u, doc.id);
    expect(locked).toMatchObject({
      id: doc.id,
      locked: true,
      title: "",
      version: 0,
      openThreads: 0,
      owners: [],
      unread: false,
      protected: true,
      lastActivity: { kind: "created", by: null },
    });
    // The owner (a member) still sees everything.
    expect(await listItem(a, doc.id, "mine")).toMatchObject({ title: "Secret plans" });
    // Opening it with the password lists it normally again.
    const open = await api("GET", `/api/docs/${doc.id}`, undefined, {
      ...u.headers,
      [HEADERS.password]: "s3cret-pw",
    });
    expect(open.status).toBe(200);
    expect(await listItem(u, doc.id)).toMatchObject({ title: "Secret plans", openThreads: 1 });
  });

  // ── 6. Grants by account id ──

  it("grants by account id only to members and pending requesters", async () => {
    const doc = await upload(a, { linkMode: "restricted" });
    const outsider = await createTestUser(srv.services.sql, { name: "Otto Outsider" });
    const byId = () =>
      api<GrantResponse>(
        "PUT",
        `/api/docs/${doc.id}/members`,
        { userId: outsider.user.id, role: "viewer" },
        a.headers,
      );
    const refused = await byId();
    expect(refused.status).toBe(404);
    expect(JSON.stringify(refused.body)).not.toContain(outsider.user.email ?? "@");
    expect(
      await srv.services
        .sql`SELECT 1 FROM doc_members WHERE doc_id = ${doc.id} AND user_id = ${outsider.user.id}`,
    ).toHaveLength(0);
    // After an access request the id is known to the doc's owners.
    expect(
      (await api("POST", `/api/docs/${doc.id}/access-requests`, undefined, outsider.headers)).status,
    ).toBe(200);
    const granted = await byId();
    expect(granted.status).toBe(200);
    expect(granted.body).toMatchObject({ status: "granted", member: { role: "viewer" } });
  });

  // ── 7. Webhook retries ──

  it("does not retry a webhook whose creator lost access after the first attempt", async () => {
    const doc = await upload(a);
    const created = await api("POST", `/api/docs/${doc.id}/webhooks`, {
      url: `${hookUrl}/flaky`,
      events: ["comment.created"],
    });
    expect(created.status).toBe(201);
    onHook = async (path) => {
      if (path !== "/flaky") return 200;
      // The password changes before the first attempt is answered (with a retryable 500).
      const res = await api("PATCH", `/api/docs/${doc.id}`, { password: "s3cret-pw" }, a.headers);
      expect(res.status).toBe(200);
      return 500;
    };
    await comment(doc.id, a.headers, "ada-client-01");
    await srv.services.webhooks.drain();
    expect(received.filter((p) => p === "/flaky")).toHaveLength(1);
  });

  // ── 8. Comments and reactions of a deleted account ──

  it("keeps a deleted account's comments and reactions out of reach of its client id", async () => {
    const doc = await upload(a);
    const gone = await createTestUser(srv.services.sql, { name: "Gone Soon" });
    const own = await comment(doc.id, gone.headers, "shared-client-1", "mine");
    expect(own.status).toBe(201);
    const react = (headers: Record<string, string>) =>
      api<Comment>(
        "POST",
        `/api/docs/${doc.id}/comments/${own.body.id}/reactions`,
        { emoji: "👍", author: { name: "x", id: "shared-client-1" } },
        headers,
      );
    expect((await react(gone.headers)).status).toBe(200);
    await srv.services.sql`DELETE FROM users WHERE id = ${gone.user.id}`;

    const edit = await api("PATCH", `/api/docs/${doc.id}/comments/${own.body.id}`, {
      body: "hijacked",
      author: { name: "x", id: "shared-client-1" },
    });
    expect(edit.status).toBe(403);
    const del = await api("DELETE", `/api/docs/${doc.id}/comments/${own.body.id}?authorId=shared-client-1`);
    expect(del.status).toBe(403);
    // The guest's toggle adds the guest's own reaction instead of removing the former account's.
    const toggled = await react({});
    expect(toggled.body.reactions[0]?.authors).toHaveLength(2);
    // Owners still moderate.
    expect(
      (await api("DELETE", `/api/docs/${doc.id}/comments/${own.body.id}`, undefined, a.headers)).status,
    ).toBe(200);
  });

  // ── 9. Anonymous webhook quota ──

  it("limits anonymous webhooks per address and for all anonymous creators together", async () => {
    const doc = await upload(a);
    const create = (ip: string, headers: Record<string, string> = {}) =>
      api<CreateWebhookResponse>(
        "POST",
        `/api/docs/${doc.id}/webhooks`,
        { url: `${hookUrl}/quota`, events: ["doc.updated"] },
        { "x-forwarded-for": ip, ...headers },
      );
    // A fresh webhook token per request does not make a fresh creator.
    for (let i = 0; i < LIMITS.maxWebhooksPerCreator; i++)
      expect((await create("203.0.113.1")).status).toBe(201);
    expect((await create("203.0.113.1")).status).toBe(400);
    let n = LIMITS.maxWebhooksPerCreator;
    for (let ip = 2; n < LIMITS.maxAnonymousWebhooksPerDoc; ip++)
      for (let i = 0; i < LIMITS.maxWebhooksPerCreator && n < LIMITS.maxAnonymousWebhooksPerDoc; i++, n++)
        expect((await create(`203.0.113.${ip}`)).status).toBe(201);
    const full = await create("203.0.113.200");
    expect(full.status).toBe(400);
    // Capacity is left for accounts and the edit token.
    expect((await create("203.0.113.200", b.headers)).status).toBe(201);
    expect((await create("203.0.113.200", { [ET]: doc.editToken ?? "" })).status).toBe(201);
  });

  // ── 10. Reactions of two accounts sharing a browser ──

  it("keeps reactions of two accounts with the same client id apart", async () => {
    const doc = await upload(a);
    const c = await comment(doc.id, a.headers, "ada-client-01");
    const react = (who: TestUser) =>
      api<Comment>(
        "POST",
        `/api/docs/${doc.id}/comments/${c.body.id}/reactions`,
        { emoji: "🎉", author: { name: "x", id: "family-laptop" } },
        who.headers,
      );
    await react(a);
    const both = await react(b);
    expect(both.body.reactions[0]?.authors.map((x) => x.account?.id).sort()).toEqual(
      [a.user.id, b.user.id].sort(),
    );
  });

  // ── 11. Seen state ──

  describe("seen state", () => {
    const setup = async () => {
      const doc = await upload(a);
      await grant(doc.id, a, u, "editor");
      expect((await api("GET", `/api/docs/${doc.id}`, undefined, u.headers)).status).toBe(200);
      expect((await listItem(u, doc.id, "mine"))?.unread).toBe(false);
      return doc;
    };

    it("opening the doc does not mark a comment posted meanwhile as seen", async () => {
      const doc = await setup();
      setRaceHook("docs.get.beforeRecordOpen", async () => {
        expect((await comment(doc.id, a.headers, "ada-client-01")).status).toBe(201);
      });
      expect((await api("GET", `/api/docs/${doc.id}`, undefined, u.headers)).status).toBe(200);
      expect((await listItem(u, doc.id, "mine"))?.unread).toBe(true);
    });

    it("an own comment or version does not hide someone else's comment", async () => {
      const doc = await setup();
      await comment(doc.id, a.headers, "ada-client-01");
      await comment(doc.id, u.headers, "uma-client-01");
      expect((await listItem(u, doc.id, "mine"))?.unread).toBe(true);

      const doc2 = await setup();
      await comment(doc2.id, a.headers, "ada-client-01");
      const put = await api(
        "PUT",
        `/api/docs/${doc2.id}`,
        { files: [{ path: "index.html", content: HTML("Doc", "v2") }] },
        u.headers,
      );
      expect(put.status).toBe(200);
      expect((await listItem(u, doc2.id, "mine"))?.unread).toBe(true);

      // With nothing unseen, the own change keeps the doc read.
      const doc3 = await setup();
      await comment(doc3.id, u.headers, "uma-client-01");
      expect((await listItem(u, doc3.id, "mine"))?.unread).toBe(false);
    });
  });

  // ── 12. Webhooks through an edit access token on a restricted doc ──

  it("refuses webhooks registered with an edit access token on a restricted doc", async () => {
    const doc = await upload(a, { linkMode: "restricted" });
    const unlocked = await api<UnlockResponse>("POST", `/api/docs/${doc.id}/unlock`, undefined, {
      [ET]: doc.editToken ?? "",
    });
    expect(unlocked.status).toBe(200);
    const res = await api<{ error: string; message: string }>(
      "POST",
      `/api/docs/${doc.id}/webhooks`,
      { url: `${hookUrl}/v1e` },
      { [HEADERS.accessToken]: unlocked.body.accessToken },
    );
    expect(res.status).toBe(400);
    expect(res.body.message).toContain(ET);
    // The edit token itself works.
    const ok = await api(
      "POST",
      `/api/docs/${doc.id}/webhooks`,
      { url: `${hookUrl}/v1e` },
      {
        [ET]: doc.editToken ?? "",
      },
    );
    expect(ok.status).toBe(201);
  });
});
