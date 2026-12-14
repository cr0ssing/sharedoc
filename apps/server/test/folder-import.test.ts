/**
 * Folder workspaces: what joins a workspace from outside it, against the dev Postgres + S3 (skipped
 * when unreachable; `pnpm infra`). Editors (members or logged-in folder link holders) organise inside
 * the workspace and bring plain personal folders in, but shared folders (with grants, invites or links,
 * also nested in a personal one) only come in with the target's owners; personal entries of workspace
 * docs can be removed; a browser keeps a folder's viewer and editor cookies side by side.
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
} from "@sharedoc/shared";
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
if (!infra) console.warn("[folder-import] Postgres/S3 not reachable — run `pnpm infra`. Skipping.");

const FA = "x-sharedoc-folder-access";

interface Res<T> {
  status: number;
  body: T;
}

describe.skipIf(!infra)("folder imports and cookies (integration)", () => {
  let srv: RunningServer;
  let alice: TestUser;
  let bob: TestUser;
  let carol: TestUser;
  let dave: TestUser;
  let eve: TestUser;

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

  beforeAll(async () => {
    srv = await startServer(
      withAuth({
        ...loadConfig(),
        sessionSecret: "import-secret",
        host: "127.0.0.1",
      }),
      { port: 0 },
    );
    const sql = srv.services.sql;
    alice = await createTestUser(sql, { name: "Alice" });
    bob = await createTestUser(sql, { name: "Bob" });
    carol = await createTestUser(sql, { name: "Carol" });
    dave = await createTestUser(sql, { name: "Dave" });
    eve = await createTestUser(sql, { name: "Eve" });
  });
  afterAll(async () => {
    await srv?.close();
  });

  const move = (
    folder: string,
    who: TestUser,
    parentId: string | null,
    headers: Record<string, string> = {},
  ) => api("PATCH", `/api/me/folders/${folder}`, who, { parentId }, headers);
  const parentOf = async (folder: string, owner: TestUser) =>
    (await members(folder, owner)).body.folder.parentId;
  const link = async (folder: string, by: TestUser, role: "viewer" | "editor") => {
    const res = await api<FolderLink>("PUT", `/api/folders/${folder}/links`, by, { role });
    expect(res.status).toBe(200);
    return res.body;
  };
  /** Alice's workspace with a restricted doc of hers. */
  const workspace = async () => {
    const w = await mkFolder(alice, `W ${stamp()}`);
    const doc = await upload(alice, { folderId: w, linkMode: "restricted" });
    return { w, doc };
  };
  /** Shared roots `who` owns: one with a link, one with a grant, one with only an invite. */
  const ownRoots = async (who: TestUser) => {
    const linked = await mkFolder(who, `Linked ${stamp()}`);
    const l = await link(linked, who, "editor");
    const granted = await mkFolder(who, `Granted ${stamp()}`);
    expect((await grant(granted, who, dave, "viewer")).status).toBe(200);
    const invited = await mkFolder(who, `Invited ${stamp()}`);
    expect(
      (
        await api("PUT", `/api/folders/${invited}/members`, who, {
          email: `x-${stamp()}@example.test`,
          role: "viewer",
        })
      ).status,
    ).toBe(200);
    return { linked, granted, invited, linkToken: l.token };
  };

  /**
   * `who` (an editor of `w` through `access`) cannot bring their own shared folders in, directly or in a
   * personal folder, and so cannot pull Alice's restricted doc under their own sharing.
   */
  const refusesImports = async (who: TestUser, w: string, docId: string, access: Record<string, string>) => {
    const roots = await ownRoots(who);
    for (const root of [roots.linked, roots.granted, roots.invited]) {
      expect((await move(root, who, w, access)).status).toBe(403);
      expect(await parentOf(root, who)).toBeNull();
    }
    // Nested in a personal folder (the probe's second route, through `detachForeignRoots`).
    const personal = await mkFolder(who, `Carrier ${stamp()}`);
    const inner = await mkFolder(who, "Inner", personal);
    expect((await move(roots.linked, who, inner)).status).toBe(200);
    expect((await move(personal, who, w, access)).status).toBe(403);
    expect(await parentOf(roots.linked, who)).toBe(inner);
    const mine = await api<{ folders: FolderNode[] }>("GET", "/api/me/folders", who);
    expect(mine.body.folders.find((f) => f.id === personal)?.parentId ?? null).toBeNull();
    // Alice's doc cannot be moved under their folder: it is not in the workspace.
    const pulled = await api(
      "PATCH",
      `/api/me/docs/${docId}`,
      who,
      { folderId: roots.linked, fromFolderId: w },
      access,
    );
    expect(pulled.status).not.toBe(200);
    expect(await roleOf(docId, null, { [FA]: roots.linkToken })).toBeNull();
    expect(await roleOf(docId, alice)).toBe("owner");
    const list = await api<FolderContentsResponse>("GET", `/api/folders/${w}/contents`, alice);
    expect(list.body.docs.map((d) => d.id)).toContain(docId);

    // Plain personal folders still come in (and their personal filings become the workspace's).
    const plain = await mkFolder(who, `Plain ${stamp()}`);
    await mkFolder(who, "Child", plain);
    const own = await upload(who);
    expect((await api("PATCH", `/api/me/docs/${own.id}`, who, { folderId: plain })).status).toBe(200);
    expect((await move(plain, who, w, access)).status).toBe(200);
    const inside = await api<FolderContentsResponse>("GET", `/api/folders/${plain}/contents`, alice);
    expect(inside.status).toBe(200);
    expect(inside.body.docs.map((d) => d.id)).toEqual([own.id]);
    expect(inside.body.role).toBe("owner");
    // And they organise inside the workspace: subfolders and docs move between its folders.
    const a = await mkFolder(alice, `A ${stamp()}`, w);
    expect((await move(plain, who, a, access)).status).toBe(200);
    expect(
      (await api("PATCH", `/api/me/docs/${docId}`, who, { folderId: a, fromFolderId: w }, access)).status,
    ).toBe(200);
    expect(
      (await api("PATCH", `/api/me/docs/${docId}`, who, { folderId: w, fromFolderId: a }, access)).status,
    ).toBe(200);
    // Bringing the plain folder in gave them no role beyond the workspace's.
    expect(
      (await api("PUT", `/api/folders/${plain}/links`, who, { role: "viewer" }, access)).status,
    ).not.toBe(200);
  };

  it("keeps a member editor's own shared folders out of the workspace", async () => {
    const { w, doc } = await workspace();
    expect((await grant(w, alice, bob, "editor")).status).toBe(200);
    await refusesImports(bob, w, doc.id, {});
    // A subfolder of another workspace of his (shared there) cannot come in either, even as its owner.
    const x = await mkFolder(bob, `X ${stamp()}`);
    const s = await mkFolder(bob, "S", x);
    expect((await grant(x, bob, eve, "viewer")).status).toBe(200);
    expect((await move(s, bob, w)).status).toBe(403);
    expect(await parentOf(s, bob)).toBe(x);
    // Revoked, he keeps nothing in the workspace.
    expect((await api("DELETE", `/api/folders/${w}/members/${bob.user.id}`, alice)).status).toBe(200);
    expect(await roleOf(doc.id, bob)).toBeNull();
  });

  it("keeps a logged-in link-only editor's own shared folders out of the workspace", async () => {
    const { w, doc } = await workspace();
    const edit = await link(w, alice, "editor");
    await refusesImports(carol, w, doc.id, { [FA]: edit.token });
    expect((await api("DELETE", `/api/folders/${w}/links/editor`, alice)).status).toBe(200);
    expect(await roleOf(doc.id, carol)).toBeNull();
    expect((await api("DELETE", `/api/folders/${w}/docs/${doc.id}`, carol)).status).toBe(404);
  });

  it("lets the workspace's owner bring shared folders in, with what is stored on them", async () => {
    const { w } = await workspace();
    expect((await grant(w, alice, bob, "editor")).status).toBe(200);
    const roots = await ownRoots(alice);
    expect((await move(roots.granted, alice, w)).status).toBe(200);
    expect((await members(roots.granted, dave)).body.role).toBe("viewer");
    expect((await members(roots.granted, bob)).body.role).toBe("editor");
    expect((await move(roots.linked, alice, w)).status).toBe(200);
    // Nested in a personal folder of hers.
    const personal = await mkFolder(alice, `Carrier ${stamp()}`);
    expect((await move(roots.invited, alice, personal)).status).toBe(200);
    expect((await move(personal, alice, w)).status).toBe(200);
    expect(await parentOf(roots.invited, alice)).toBe(personal);
    expect((await members(personal, bob)).body.role).toBe("editor");
    // An owner by grant of a subfolder brings their own shared folder there (they could share it anyway).
    const sub = await mkFolder(alice, `Sub ${stamp()}`, w);
    expect((await grant(sub, alice, bob, "owner")).status).toBe(200);
    const bobs = await mkFolder(bob, `Bob's ${stamp()}`);
    await link(bobs, bob, "viewer");
    expect((await move(bobs, bob, w)).status).toBe(403);
    expect((await move(bobs, bob, sub)).status).toBe(200);
    expect((await members(bobs, alice)).body.role).toBe("owner");
  });

  it("removes a personal entry of a workspace doc, and refuses only a workspace-only one", async () => {
    const { w, doc } = await workspace();
    expect((await grant(w, alice, carol, "viewer")).status).toBe(200);
    expect(await roleOf(doc.id, carol)).toBe("viewer");
    expect((await api("DELETE", `/api/me/docs/${doc.id}`, carol)).status).toBe(409);
    // Pinned.
    expect((await api("PATCH", `/api/me/docs/${doc.id}`, carol, { pinned: true })).status).toBe(200);
    const pinned = await api("DELETE", `/api/me/docs/${doc.id}`, carol);
    expect(pinned.status).toBe(200);
    expect(pinned.body).toMatchObject({ ok: true, left: false });
    expect((await api("DELETE", `/api/me/docs/${doc.id}`, carol)).status).toBe(409);
    // Filed in a personal folder of hers.
    const mine = await mkFolder(carol, `Mine ${stamp()}`);
    expect((await api("PATCH", `/api/me/docs/${doc.id}`, carol, { folderId: mine })).status).toBe(200);
    expect((await api("DELETE", `/api/me/docs/${doc.id}`, carol)).status).toBe(200);
    const inMine = await api<{ docs: DocListItem[] }>("GET", `/api/me/docs?folder=${mine}`, carol);
    expect(inMine.body.docs.map((d) => d.id)).not.toContain(doc.id);
    // Still in the workspace, and still hers to open through it.
    expect(await roleOf(doc.id, carol)).toBe("viewer");
    expect((await api("DELETE", `/api/me/docs/${doc.id}`, carol)).status).toBe(409);
  });

  it("keeps a folder's viewer and editor cookies side by side", async () => {
    const { w, doc } = await workspace();
    const edit = await link(w, alice, "editor");
    const view = await link(w, alice, "viewer");
    /** A browser's cookie jar: name → value, as Set-Cookie leaves it. */
    const jar = new Map<string, string>();
    const open = async (token: string) => {
      const res = await fetch(`${srv.url}/api/folder-links/access`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as FolderLinkAccessResponse;
      const [pair] = (res.headers.get("set-cookie") ?? "").split(";");
      const i = (pair as string).indexOf("=");
      jar.set((pair as string).slice(0, i), (pair as string).slice(i + 1));
      return body;
    };
    const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const editor = await open(edit.token);
    const viewer = await open(view.token);
    expect([...jar.keys()].sort()).toEqual([`sd_folder_${w}_editor`, `sd_folder_${w}_viewer`]);
    expect(jar.get(`sd_folder_${w}_viewer`)).toBe(viewer.accessToken);
    // Opening the viewer link after the editor link keeps the stronger access.
    expect(await roleOf(doc.id, null, { cookie: cookie() })).toBe("editor");
    expect((await fetch(`${srv.url}/d/${doc.id}/raw`, { headers: { cookie: cookie() } })).status).toBe(200);
    const wsUrl = `${srv.url.replace("http", "ws")}/api/docs/${doc.id}/ws`;
    const live = await openWs(wsUrl, { cookie: cookie(), origin: srv.services.config.publicUrl });
    // The editor link revoked: the live connection is closed, the viewer cookie still counts.
    expect((await api("DELETE", `/api/folders/${w}/links/editor`, alice)).status).toBe(200);
    expect(await live.closed).toBe(WS_CLOSE.restricted);
    const again = await openWs(wsUrl, { cookie: cookie(), origin: srv.services.config.publicUrl });
    again.ws.close();
    expect(await roleOf(doc.id, null, { cookie: cookie() })).toBe("viewer");
    expect((await fetch(`${srv.url}/d/${doc.id}/raw`, { headers: { cookie: cookie() } })).status).toBe(200);
    // The earlier single cookie is still read, next to the new ones.
    const legacy = `sd_folder_${w}=${editor.accessToken}; sd_folder_${w}_viewer=${viewer.accessToken}`;
    expect(await roleOf(doc.id, null, { cookie: legacy })).toBe("viewer");
    const edit2 = await link(w, alice, "editor");
    const fresh = await open(edit2.token);
    expect(await roleOf(doc.id, null, { cookie: `sd_folder_${w}=${fresh.accessToken}` })).toBe("editor");
    // Names that are not folder cookies are ignored.
    expect(await roleOf(doc.id, null, { cookie: `sd_folder_${w}_owner=${fresh.accessToken}` })).toBeNull();
    // Without Origin on a state change the cookie still counts; with a foreign Origin it does not.
    const foreign = await api(
      "POST",
      `/api/docs/${doc.id}/comments`,
      null,
      { body: "hi", author: { name: "Guest", id: "guest-client-1" } },
      { cookie: cookie(), origin: "https://evil.example" },
    );
    expect(foreign.status).not.toBe(201);
  });
});
