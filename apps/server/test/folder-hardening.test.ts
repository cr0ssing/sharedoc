/**
 * Folder workspaces: authorisation edge cases against the dev Postgres + S3 (skipped when unreachable;
 * `pnpm infra`): nested workspace roots are not adopted by someone who does not own them, subtrees leave
 * a workspace only with its owners' consent, account deletion keeps what survives (placements, shared
 * subfolders) without promoting or escalating anyone, own access stands next to folder access (public
 * links, passwords, webhooks), many folder cookies, placement collisions, link holders organising, the
 * Recent cap, the creator of last resort sharing, and folder editors and other people's webhooks.
 */
import { connect as tcpConnect } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  WS_CLOSE,
  type DocListItem,
  type DocMeta,
  type FolderContentsResponse,
  type FolderLink,
  type FolderLinkAccessResponse,
  type FolderMembersResponse,
  type FolderNode,
  type UploadReceipt,
  type Webhook,
} from "@sharedoc/shared";
import { startServer, type RunningServer } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { deleteAccount } from "../src/routes/me.ts";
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
if (!infra) console.warn("[folder-hardening] Postgres/S3 not reachable — run `pnpm infra`. Skipping.");

const FA = "x-sharedoc-folder-access";
const HOOK = "http://127.0.0.1:9/hook";

interface Res<T> {
  status: number;
  body: T;
}

describe.skipIf(!infra)("folder workspaces hardening (integration)", () => {
  let srv: RunningServer;
  let alice: TestUser;
  let bob: TestUser;
  let carol: TestUser;
  let dave: TestUser;
  let eve: TestUser;
  let stranger: TestUser;

  const api = async <T = unknown>(
    method: string,
    path: string,
    who: TestUser | null,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<Res<T>> => {
    const res = await fetch(srv.url + path, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(who ? who.headers : {}),
        ...headers,
      },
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
  const stamp = () => `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const mkFolder = async (who: TestUser, name: string, parentId: string | null = null) => {
    const res = await api<FolderNode>("POST", "/api/me/folders", who, { name, parentId });
    expect(res.status).toBe(201);
    return res.body.id;
  };
  const grant = (folder: string, by: TestUser, to: TestUser, role: string) =>
    api("PUT", `/api/folders/${folder}/members`, by, { email: to.user.email, role });
  const members = (folder: string, who: TestUser) =>
    api<FolderMembersResponse>("GET", `/api/folders/${folder}/members`, who);
  const upload = async (who: TestUser | null, extra: Record<string, unknown> = {}) => {
    const res = await api<UploadReceipt>("POST", "/api/docs", who, {
      files: [{ path: "index.md", content: `# Doc ${stamp()}` }],
      ...extra,
    });
    expect(res.status).toBe(201);
    return res.body;
  };
  const meta = (id: string, who: TestUser | null, headers: Record<string, string> = {}) =>
    api<DocMeta>("GET", `/api/docs/${id}`, who, undefined, headers);
  const roleOf = async (id: string, who: TestUser | null, headers: Record<string, string> = {}) => {
    const m = (await meta(id, who, headers)).body;
    return m.locked ? null : (m.role ?? null);
  };
  const contents = (folder: string, who: TestUser) =>
    api<FolderContentsResponse>("GET", `/api/folders/${folder}/contents`, who);
  const share = (doc: string, by: TestUser, to: TestUser, role: string) =>
    api("PUT", `/api/docs/${doc}/members`, by, { email: to.user.email, role });
  const file = (folder: string, doc: string, who: TestUser) =>
    api("PUT", `/api/folders/${folder}/docs/${doc}`, who, {});
  const openWs = async (url: string, headers: Record<string, string> = {}) => {
    const ws = new WebSocket(url, { headers });
    ws.on("error", () => {});
    const closed = new Promise<number>((resolve) => ws.on("close", (code) => resolve(code)));
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("close", (code) => reject(new Error(`closed before open (${code})`)));
    });
    return { ws, closed };
  };
  const exchange = async (token: string) => {
    const res = await api<FolderLinkAccessResponse>("POST", "/api/folder-links/access", null, { token });
    expect(res.status).toBe(200);
    return res.body.accessToken;
  };

  beforeAll(async () => {
    srv = await startServer(
      withAuth({
        ...loadConfig(),
        sessionSecret: "hardening-secret",
        host: "127.0.0.1",
        allowPrivateWebhooks: true,
      }),
      { port: 0 },
    );
    const sql = srv.services.sql;
    alice = await createTestUser(sql, { name: "Alice" });
    bob = await createTestUser(sql, { name: "Bob" });
    carol = await createTestUser(sql, { name: "Carol" });
    dave = await createTestUser(sql, { name: "Dave" });
    eve = await createTestUser(sql, { name: "Eve" });
    stranger = await createTestUser(sql, { name: "Stan" });
  });
  afterAll(async () => {
    await srv?.close();
  });

  /** A workspace root inside `owner`'s personal folder, where `owner` was demoted to viewer by Bob. */
  const demotedRoot = async (owner: TestUser) => {
    const personal = await mkFolder(owner, `Personal ${stamp()}`);
    const root = await mkFolder(owner, "Team", personal);
    expect((await grant(root, owner, bob, "owner")).status).toBe(200);
    expect((await grant(root, bob, owner, "viewer")).status).toBe(200);
    expect((await members(root, owner)).body.role).toBe("viewer");
    return { personal, root };
  };

  it("does not let a demoted owner take a workspace back through a personal folder above it", async () => {
    // Sharing the personal folder above: the root moves out instead of coming under her ownership.
    const a = await demotedRoot(alice);
    expect((await grant(a.personal, alice, carol, "viewer")).status).toBe(200);
    expect((await members(a.root, alice)).body.role).toBe("viewer");
    expect((await members(a.root, bob)).body.folder.parentId).toBeNull();
    expect((await members(a.root, carol)).status).toBe(404);
    expect((await grant(a.root, alice, dave, "editor")).status).toBe(403);

    // A folder link on the personal folder above.
    const b = await demotedRoot(alice);
    expect((await api("PUT", `/api/folders/${b.personal}/links`, alice, { role: "editor" })).status).toBe(
      200,
    );
    expect((await members(b.root, alice)).body.role).toBe("viewer");
    expect((await members(b.root, bob)).body.folder.parentId).toBeNull();

    // Moving the personal folder above into a workspace she owns.
    const c = await demotedRoot(alice);
    const x = await mkFolder(alice, `Own workspace ${stamp()}`);
    await grant(x, alice, dave, "editor");
    expect((await api("PATCH", `/api/me/folders/${c.personal}`, alice, { parentId: x })).status).toBe(200);
    expect((await members(c.root, alice)).body.role).toBe("viewer");
    expect((await members(c.root, dave)).status).toBe(404);
    expect((await members(c.root, bob)).body).toMatchObject({ role: "owner", folder: { parentId: null } });

    // A root she still owns joins: she could have shared it that way herself.
    const mine = await mkFolder(alice, `Mine ${stamp()}`);
    const kept = await mkFolder(alice, "Kept", mine);
    await grant(kept, alice, bob, "editor");
    expect((await grant(mine, alice, carol, "viewer")).status).toBe(200);
    expect((await members(kept, bob)).body).toMatchObject({ role: "editor", folder: { parentId: mine } });
    expect((await members(kept, carol)).body.role).toBe("viewer");
  });

  it("lets a subtree leave a workspace only with the owners of its root", async () => {
    const w = await mkFolder(alice, `Leave ${stamp()}`);
    await grant(w, alice, bob, "editor");
    const s = await mkFolder(alice, "Sub", w);
    expect((await grant(s, alice, bob, "owner")).status).toBe(200);
    const own = await mkFolder(bob, `Bob's ${stamp()}`);
    expect((await api("PATCH", `/api/me/folders/${s}`, bob, { parentId: own })).status).toBe(403);
    expect((await api("PATCH", `/api/me/folders/${s}`, bob, { parentId: null })).status).toBe(403);
    expect((await members(s, alice)).body.folder.parentId).toBe(w);
    // Within his authority: renaming it, sharing it.
    expect((await api("PATCH", `/api/me/folders/${s}`, bob, { name: "Renamed" })).status).toBe(200);
    expect((await grant(s, bob, carol, "viewer")).status).toBe(200);
    // The workspace's owner can move it out.
    expect((await api("PATCH", `/api/me/folders/${s}`, alice, { parentId: null })).status).toBe(200);
  });

  it("does not let an owner of a subfolder take the workspace's docs out through a new subfolder", async () => {
    // Bob: editor on W, granted owner of W/Sub. Alice's restricted doc is filed in W.
    const w = await mkFolder(alice, `Root owned ${stamp()}`);
    await grant(w, alice, bob, "editor");
    const sub = await mkFolder(alice, "Sub", w);
    expect((await grant(sub, alice, bob, "owner")).status).toBe(200);
    const doc = await upload(alice, { linkMode: "restricted" });
    expect((await file(w, doc.id, alice)).status).toBe(200);
    expect(await roleOf(doc.id, bob)).toBe("editor");
    // He may organise: a subfolder X of Sub, the doc moved from W into it (an editor move).
    const x = await mkFolder(bob, "X", sub);
    expect((await api("PUT", `/api/folders/${x}/docs/${doc.id}`, bob, { from: w })).status).toBe(200);
    // X (with the doc) and Sub itself stay in W: not to the top level, his personal folder or his own
    // workspace, although he owns X and its parent.
    const personal = await mkFolder(bob, `Bob personal ${stamp()}`);
    const other = await mkFolder(bob, `Bob workspace ${stamp()}`);
    expect((await grant(other, bob, dave, "viewer")).status).toBe(200);
    for (const target of [null, personal, other]) {
      const res = await api<{ message: string }>("PATCH", `/api/me/folders/${x}`, bob, { parentId: target });
      expect(res.status).toBe(403);
      expect(res.body.message).toMatch(/owner role on the top shared folder/);
      expect((await api("PATCH", `/api/me/folders/${sub}`, bob, { parentId: target })).status).toBe(403);
    }
    expect((await members(x, alice)).body.folder.parentId).toBe(sub);
    // Within the workspace he still moves it (editor on its parent and the target).
    expect((await api("PATCH", `/api/me/folders/${x}`, bob, { parentId: w })).status).toBe(200);
    expect((await api("PATCH", `/api/me/folders/${x}`, bob, { parentId: sub })).status).toBe(200);
    // Losing W and Sub ends his access to the doc: nothing was carried out.
    expect((await api("DELETE", `/api/folders/${w}/members/${bob.user.id}`, alice)).status).toBe(200);
    expect((await api("DELETE", `/api/folders/${sub}/members/${bob.user.id}`, alice)).status).toBe(200);
    expect(await roleOf(doc.id, bob)).toBeNull();
    expect((await members(x, bob)).status).toBe(404);
    expect((await contents(other, bob)).body.folders).toEqual([]);

    // A granted owner of the root may take X out, here into another workspace of hers.
    expect((await grant(w, alice, carol, "owner")).status).toBe(200);
    const carols = await mkFolder(carol, `Carol workspace ${stamp()}`);
    expect((await grant(carols, carol, eve, "viewer")).status).toBe(200);
    expect((await api("PATCH", `/api/me/folders/${x}`, carol, { parentId: carols })).status).toBe(200);
    expect((await members(x, carol)).body).toMatchObject({ role: "owner", folder: { parentId: carols } });
    expect(await roleOf(doc.id, eve)).toBe("viewer");
    expect(await roleOf(doc.id, bob)).toBeNull();
    // And the root's creator moves a subfolder to the top level.
    expect((await api("PATCH", `/api/me/folders/${sub}`, alice, { parentId: null })).status).toBe(200);
  });

  it("keeps surviving placements at deletion, through a successor that gains nothing", async () => {
    const temp = await createTestUser(srv.services.sql, { name: "Temp" });
    const w = await mkFolder(alice, `Placements ${stamp()}`);
    await grant(w, alice, temp, "editor");
    await grant(w, alice, carol, "editor");
    await grant(w, alice, dave, "viewer");
    // Eve's docs: X shared with Temp (editor) and Carol (viewer); Y with Temp only.
    const xDoc = await upload(eve, { linkMode: "restricted" });
    const yDoc = await upload(eve, { linkMode: "restricted" });
    await share(xDoc.id, eve, temp, "editor");
    await share(xDoc.id, eve, carol, "viewer");
    await share(yDoc.id, eve, temp, "editor");
    expect((await file(w, xDoc.id, temp)).status).toBe(200);
    expect((await file(w, yDoc.id, temp)).status).toBe(200);
    expect(await roleOf(xDoc.id, alice)).toBe("editor");

    const wsUrl = `${srv.url.replace("http", "ws")}/api/docs/${xDoc.id}/ws`;
    const conn = await openWs(wsUrl, dave.headers);
    await deleteAccount(srv.services, temp.user.id);
    expect(await conn.closed).toBe(WS_CLOSE.restricted);

    const docs = (await contents(w, alice)).body.docs;
    // X passes to Carol, who could have filed it herself: her viewer rights, not Temp's editor rights.
    expect(docs.find((d) => d.id === xDoc.id)).toMatchObject({
      role: "viewer",
      addedBy: expect.objectContaining({ id: carol.user.id }),
    });
    expect(await roleOf(xDoc.id, alice)).toBe("viewer");
    expect(await roleOf(xDoc.id, dave)).toBe("viewer");
    // Y has nobody to pass it on: it stays, unavailable, for an owner to clear up.
    expect(docs.find((d) => d.id === yDoc.id)).toMatchObject({ unavailable: true, addedBy: null });
    expect(await roleOf(yDoc.id, alice)).toBeNull();
    expect((await api("DELETE", `/api/folders/${w}/docs/${yDoc.id}`, alice)).status).toBe(200);
  });

  it("keeps subfolders shared with others when a deleted account's workspace goes", async () => {
    const temp = await createTestUser(srv.services.sql, { name: "Temp" });
    const root = await mkFolder(temp, `Gone ${stamp()}`);
    const sub = await mkFolder(temp, "Shared sub", root);
    await mkFolder(temp, "Plain sub", root);
    expect((await grant(sub, temp, carol, "editor")).status).toBe(200);
    const doc = await upload(carol, { folderId: sub });
    await deleteAccount(srv.services, temp.user.id);
    expect((await members(root, carol)).status).toBe(404);
    expect((await members(sub, carol)).body).toMatchObject({
      role: "owner",
      folder: { parentId: null },
    });
    expect((await contents(sub, carol)).body.docs.map((d) => d.id)).toEqual([doc.id]);

    // A workspace that keeps someone: its member is promoted, not a subfolder's.
    const t2 = await createTestUser(srv.services.sql, { name: "Temp 2" });
    const r2 = await mkFolder(t2, `Kept ${stamp()}`);
    const s2 = await mkFolder(t2, "Sub", r2);
    await grant(r2, t2, alice, "editor");
    await grant(s2, t2, bob, "editor");
    await deleteAccount(srv.services, t2.user.id);
    expect((await members(r2, alice)).body.role).toBe("owner");
    expect((await members(s2, bob)).body.role).toBe("editor");
  });

  it("counts own access next to folder access: public links, passwords, webhooks", async () => {
    const w = await mkFolder(alice, `Own ${stamp()}`);
    await grant(w, alice, carol, "viewer");
    const open = await upload(alice, { folderId: w, linkMode: "link" });
    const m = (await meta(open.id, carol)).body;
    expect(m).toMatchObject({ role: "viewer" });
    expect(m).not.toHaveProperty("viaFolder");
    expect((await api("POST", `/api/docs/${open.id}/webhooks`, carol, { url: HOOK })).status).toBe(201);

    const locked = await upload(alice, { folderId: w, linkMode: "link", password: "pw-hardening" });
    expect((await meta(locked.id, carol)).body).toMatchObject({ role: "viewer", viaFolder: true });
    expect((await api("POST", `/api/docs/${locked.id}/webhooks`, carol, { url: HOOK })).status).toBe(400);
    const withPw = { "x-sharedoc-password": "pw-hardening" };
    expect((await meta(locked.id, carol, withPw)).body).not.toHaveProperty("viaFolder");
    expect((await api("POST", `/api/docs/${locked.id}/webhooks`, carol, { url: HOOK }, withPw)).status).toBe(
      201,
    );
    // A wrong password does not cost the folder access.
    expect(await roleOf(locked.id, carol, { "x-sharedoc-password": "wrong-one" })).toBe("viewer");
  });

  it("only lets editors by their own rights manage other people's webhooks", async () => {
    const w = await mkFolder(alice, `Hooks ${stamp()}`);
    await grant(w, alice, bob, "editor");
    const doc = await upload(alice, { folderId: w, linkMode: "link" });
    expect(await roleOf(doc.id, bob)).toBe("editor");
    const hook = await api<Webhook>("POST", `/api/docs/${doc.id}/webhooks`, stranger, { url: HOOK });
    expect(hook.status).toBe(201);
    const bobs = await api<Webhook[]>("GET", `/api/docs/${doc.id}/webhooks`, bob);
    expect(bobs.body.map((h) => h.id)).not.toContain(hook.body.id);
    expect((await api("DELETE", `/api/docs/${doc.id}/webhooks/${hook.body.id}`, bob)).status).toBe(404);
    const alices = await api<Webhook[]>("GET", `/api/docs/${doc.id}/webhooks`, alice);
    expect(alices.body.map((h) => h.id)).toContain(hook.body.id);
  });

  it("serves any number of folder cookies, and anonymous editors by ?access", async () => {
    const w = await mkFolder(alice, `Cookies ${stamp()}`);
    const doc = await upload(alice, { folderId: w, linkMode: "restricted" });
    const edit = (await api<FolderLink>("PUT", `/api/folders/${w}/links`, alice, { role: "editor" })).body;
    const editAccess = await exchange(edit.token);
    const others: string[] = [];
    for (let i = 0; i < 10; i++) {
      const f = await mkFolder(alice, `Other ${i} ${stamp()}`);
      const l = (await api<FolderLink>("PUT", `/api/folders/${f}/links`, alice, { role: "viewer" })).body;
      others.push(`sd_folder_${f}=${await exchange(l.token)}`);
    }
    const cookie = [...others, `sd_folder_${w}=${editAccess}`].join("; ");
    expect((await fetch(`${srv.url}/d/${doc.id}/raw`, { headers: { cookie } })).status).toBe(200);
    expect(await roleOf(doc.id, null, { cookie })).toBe("editor");
    const wsUrl = `${srv.url.replace("http", "ws")}/api/docs/${doc.id}/ws`;
    const viaCookie = await openWs(wsUrl, { cookie, origin: srv.services.config.publicUrl });
    viaCookie.ws.close();
    // Many explicit credentials in the header: the valid one need not come first.
    const header = [...others.map((c) => c.split("=")[1] as string), editAccess].join(",");
    expect(await roleOf(doc.id, null, { [FA]: header })).toBe("editor");

    // Without login, by ?access=: raw and realtime.
    expect((await fetch(`${srv.url}/d/${doc.id}/raw?access=${editAccess}`)).status).toBe(200);
    const viaQuery = await openWs(`${wsUrl}?access=${editAccess}`);
    expect((await api("DELETE", `/api/folders/${w}/links/editor`, alice)).status).toBe(200);
    expect(await viaQuery.closed).toBe(WS_CLOSE.restricted);
    expect((await fetch(`${srv.url}/d/${doc.id}/raw?access=${editAccess}`)).status).toBe(403);
  });

  it("keeps the stronger contributor when placements meet on a move or a folder deletion", async () => {
    const w = await mkFolder(alice, `Collide ${stamp()}`);
    const a = await mkFolder(alice, "A", w);
    const b = await mkFolder(alice, "B", w);
    await grant(w, alice, bob, "editor");
    await grant(w, alice, carol, "editor");
    await grant(w, alice, dave, "editor");
    const x = await upload(eve, { linkMode: "restricted" });
    await share(x.id, eve, bob, "editor");
    await share(x.id, eve, carol, "viewer");
    expect((await file(a, x.id, bob)).status).toBe(200);
    expect((await file(b, x.id, carol)).status).toBe(200);
    // Carol moves Bob's placement onto her own: Bob's editor rights stay.
    expect((await api("PATCH", `/api/me/docs/${x.id}`, carol, { folderId: b, fromFolderId: a })).status).toBe(
      200,
    );
    const inB = (await contents(b, alice)).body.docs.find((d) => d.id === x.id);
    expect(inB).toMatchObject({ role: "editor", addedBy: expect.objectContaining({ id: bob.user.id }) });
    expect(await roleOf(x.id, dave)).toBe("editor");

    // A folder deleted onto its parent's placement of the same doc.
    expect((await file(w, x.id, carol)).status).toBe(200);
    expect((await contents(w, alice)).body.docs.find((d) => d.id === x.id)?.addedBy?.id).toBe(carol.user.id);
    expect((await api("DELETE", `/api/me/folders/${b}`, alice)).status).toBe(200);
    const inW = (await contents(w, alice)).body.docs.find((d) => d.id === x.id);
    expect(inW).toMatchObject({ role: "editor", addedBy: expect.objectContaining({ id: bob.user.id }) });
  });

  it("lets logged-in link holders organise, and does not pretend to remove workspace entries", async () => {
    const w = await mkFolder(alice, `Organise ${stamp()}`);
    const a = await mkFolder(alice, "A", w);
    const b = await mkFolder(alice, "B", w);
    await grant(w, alice, carol, "viewer");
    const doc = await upload(alice, { folderId: a });
    const edit = (await api<FolderLink>("PUT", `/api/folders/${w}/links`, alice, { role: "editor" })).body;
    const moved = await api<DocListItem>(
      "PATCH",
      `/api/me/docs/${doc.id}`,
      stranger,
      { folderId: b },
      { [FA]: edit.token },
    );
    expect(moved.status).toBe(200);
    expect(moved.body.placements?.map((p) => p.folderId)).toEqual([b]);
    expect((await api("PATCH", `/api/me/docs/${doc.id}`, stranger, { folderId: a })).status).toBe(404);

    // Carol has it only through the workspace (and opened it): removing her entry is refused.
    expect(await roleOf(doc.id, carol)).toBe("viewer");
    expect((await api("DELETE", `/api/me/docs/${doc.id}`, carol)).status).toBe(409);
    const list = await api<{ docs: DocListItem[] }>("GET", `/api/me/docs?folder=${b}`, carol);
    expect(list.body.docs.map((d) => d.id)).toContain(doc.id);
  });

  it("trims Recent past docs filed in workspaces the user is not part of", async () => {
    const u = await createTestUser(srv.services.sql, { name: "Reader" });
    const w = await mkFolder(alice, `Elsewhere ${stamp()}`);
    await grant(w, alice, bob, "viewer");
    const z = await upload(alice, { folderId: w, linkMode: "link" });
    expect(await roleOf(z.id, u)).toBe("viewer");
    for (let i = 0; i < 51; i++) await meta((await upload(null)).id, u);
    const rows = await srv.services.sql`
      SELECT 1 FROM user_docs WHERE user_id = ${u.user.id} AND doc_id = ${z.id}`;
    expect(rows.length).toBe(0);
  });

  it("lets the creator of last resort share and manage an ownerless workspace", async () => {
    const t = await createTestUser(srv.services.sql, { name: "Founder" });
    const f = await mkFolder(t, `Fallback ${stamp()}`);
    await grant(f, t, bob, "viewer");
    await srv.services.sql`DELETE FROM folder_members WHERE folder_id = ${f} AND user_id = ${t.user.id}`;
    expect((await members(f, t)).body.role).toBe("owner");
    expect((await grant(f, t, carol, "editor")).status).toBe(200);
    expect((await api("DELETE", `/api/folders/${f}/members/${bob.user.id}`, t)).status).toBe(200);
    // Once someone holds the owner role, the last-owner rule applies again.
    expect((await grant(f, t, carol, "owner")).status).toBe(200);
    expect((await grant(f, carol, carol, "editor")).status).toBe(409);
  });
});
