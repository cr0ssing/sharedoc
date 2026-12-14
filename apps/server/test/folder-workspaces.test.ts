/**
 * Folder workspaces end to end against the dev Postgres + S3 (skipped when unreachable; `pnpm infra`):
 * common contents of shared folders, effective doc roles through placements (capped by the
 * contributor's own rights, revoked with them), folder links without login (browse, view, comment, edit;
 * not upload or organise), rotation and revocation, realtime closes, organising rights of editors and
 * owners, moves in and out of workspaces, and account deletion hand-over.
 */
import { connect as tcpConnect } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  WS_CLOSE,
  type DocListResponse,
  type DocMeta,
  type FolderContentsResponse,
  type FolderLink,
  type FolderLinkAccessResponse,
  type FolderMembersResponse,
  type FolderNode,
  type FolderTreeResponse,
  type UploadReceipt,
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
if (!infra) console.warn("[folder-workspaces] Postgres/S3 not reachable — run `pnpm infra`. Skipping.");

const FA = "x-sharedoc-folder-access";

interface Res<T> {
  status: number;
  body: T;
}

describe.skipIf(!infra)("folder workspaces (integration)", () => {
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
  const upload = async (who: TestUser | null, extra: Record<string, unknown> = {}, headers = {}) => {
    const res = await api<UploadReceipt>(
      "POST",
      "/api/docs",
      who,
      { files: [{ path: "index.md", content: `# Doc ${stamp()}` }], ...extra },
      headers,
    );
    return res;
  };
  const meta = (id: string, who: TestUser | null, headers: Record<string, string> = {}) =>
    api<DocMeta>("GET", `/api/docs/${id}`, who, undefined, headers);
  const roleOf = async (id: string, who: TestUser | null, headers: Record<string, string> = {}) => {
    const m = (await meta(id, who, headers)).body;
    return m.locked ? null : (m.role ?? null);
  };
  const newVersion = (id: string, who: TestUser | null, headers: Record<string, string> = {}) =>
    api("PUT", `/api/docs/${id}`, who, { files: [{ path: "index.md", content: `# v ${stamp()}` }] }, headers);
  const list = (who: TestUser, folder?: string) =>
    api<DocListResponse>("GET", `/api/me/docs${folder ? `?folder=${folder}` : ""}`, who);
  const tree = async (who: TestUser) =>
    (await api<FolderTreeResponse>("GET", "/api/me/folders", who)).body.folders;
  const find = (nodes: FolderNode[], id: string): FolderNode | undefined => {
    for (const n of nodes) {
      if (n.id === id) return n;
      const hit = find(n.children, id);
      if (hit) return hit;
    }
    return undefined;
  };

  beforeAll(async () => {
    srv = await startServer(
      withAuth({ ...loadConfig(), sessionSecret: "workspaces-secret", host: "127.0.0.1" }),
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

  it("shares a folder's contents with its members, with roles capped by the contributor", async () => {
    const w = await mkFolder(alice, `Team ${stamp()}`);
    // Filed before the folder was shared: becomes the workspace's when it is shared.
    const early = (await upload(alice, { folderId: w })).body;
    expect(early.linkMode).toBe("link");
    expect((await list(alice, w)).body.docs.map((d) => d.id)).toEqual([early.id]);
    expect((await grant(w, alice, bob, "editor")).status).toBe(200);
    expect((await grant(w, alice, carol, "viewer")).status).toBe(200);

    // Everyone sees the same folder and the same docs.
    const bobNode = find(await tree(bob), w);
    expect(bobNode).toMatchObject({
      role: "editor",
      workspaceId: w,
      shared: true,
      parentId: null,
      docCount: 1,
    });
    expect(find(await tree(alice), w)).toMatchObject({ role: "owner", workspaceId: w });
    const bobList = (await list(bob, w)).body.docs;
    expect(bobList).toEqual([
      expect.objectContaining({
        id: early.id,
        role: null,
        effectiveRole: "editor",
        folderId: w,
        placements: [
          expect.objectContaining({
            folderId: w,
            role: "editor",
            addedBy: expect.objectContaining({ id: alice.user.id }),
          }),
        ],
      }),
    ]);
    // Not at the top level of the owner's list any more: it lives in the workspace.
    expect((await list(alice, "root")).body.docs.map((d) => d.id)).not.toContain(early.id);

    // A new upload into the workspace: restricted, owned by the uploader, filed for everyone.
    const up = await upload(bob, { folderId: w });
    expect(up.status).toBe(201);
    expect(up.body).toMatchObject({ linkMode: "restricted", role: "owner" });
    const fresh = up.body;
    expect(await roleOf(fresh.id, alice)).toBe("owner");
    expect(await roleOf(fresh.id, carol)).toBe("viewer");
    expect(await roleOf(fresh.id, stranger)).toBeNull();
    expect((await meta(fresh.id, carol)).body).toMatchObject({ role: "viewer", viaFolder: true });

    // Editors edit, viewers comment; folder roles never manage the doc's own sharing.
    expect((await newVersion(early.id, bob)).status).toBe(200);
    expect((await newVersion(fresh.id, carol)).status).toBe(403);
    expect(
      (
        await api("POST", `/api/docs/${fresh.id}/comments`, carol, {
          body: "looks good",
          author: { name: "Carol", id: "carol-client-1" },
        })
      ).status,
    ).toBe(201);
    expect((await api("PATCH", `/api/docs/${fresh.id}`, alice, { linkMode: "link" })).status).toBe(403);
    expect(
      (
        await api("PUT", `/api/docs/${fresh.id}/members`, alice, {
          email: stranger.user.email,
          role: "viewer",
        })
      ).status,
    ).toBe(403);
    // Folder access never registers webhooks (their delivery could not follow the folder).
    expect(
      (await api("POST", `/api/docs/${fresh.id}/webhooks`, carol, { url: "https://example.com/hook" }))
        .status,
    ).toBe(400);

    // The uploader leaves the workspace: still owns the doc; the others keep it through his rights.
    expect((await api("DELETE", `/api/folders/${w}/members/${bob.user.id}`, bob)).status).toBe(200);
    expect(await roleOf(fresh.id, bob)).toBe("owner");
    expect(await roleOf(fresh.id, carol)).toBe("viewer");
    expect(await roleOf(early.id, bob)).toBe("viewer"); // link doc: viewer as a link visitor
  });

  it("passes on only the contributor's own rights, and drops them when those go", async () => {
    const w = await mkFolder(alice, `Caps ${stamp()}`);
    await grant(w, alice, dave, "editor");
    // Eve's restricted doc, shared with Dave as viewer only.
    const x = (await upload(eve, { linkMode: "restricted" })).body;
    await api("PUT", `/api/docs/${x.id}/members`, eve, { email: dave.user.email, role: "viewer" });
    // Alice cannot file a doc she cannot open herself.
    expect((await api("PUT", `/api/folders/${w}/docs/${x.id}`, alice, {})).status).toBe(409);
    const filed = await api("PUT", `/api/folders/${w}/docs/${x.id}`, dave, {});
    expect(filed.status).toBe(200);
    expect(filed.body).toMatchObject({ id: x.id, role: "viewer", addedBy: { id: dave.user.id } });
    // Alice owns the folder, but Dave's rights are viewer: no laundering into more.
    expect(await roleOf(x.id, alice)).toBe("viewer");
    expect((await newVersion(x.id, alice)).status).toBe(403);
    // Folder-only access is not own access: Alice cannot file it into another workspace of hers.
    const other = await mkFolder(alice, `Other ${stamp()}`);
    await grant(other, alice, carol, "viewer");
    expect((await api("PUT", `/api/folders/${other}/docs/${x.id}`, alice, {})).body).toMatchObject({
      error: "no-own-access",
    });
    // Opening it through the folder records nothing that would outlive the folder.
    await meta(x.id, alice);
    // Eve removes Dave's grant: the placement gives nothing any more.
    expect((await api("DELETE", `/api/docs/${x.id}/members/${dave.user.id}`, eve)).status).toBe(200);
    expect(await roleOf(x.id, alice)).toBeNull();
    const row = (await list(alice, w)).body.docs.find((d) => d.id === x.id);
    expect(row).toMatchObject({ unavailable: true, title: "", effectiveRole: null });
    const contents = (await api<FolderContentsResponse>("GET", `/api/folders/${w}/contents`, alice)).body;
    expect(contents.docs.find((d) => d.id === x.id)).toMatchObject({
      unavailable: true,
      role: null,
      title: "",
    });
    // The owner of the folder removes the dead entry.
    expect((await api("DELETE", `/api/folders/${w}/docs/${x.id}`, alice)).status).toBe(200);
    expect((await api("DELETE", `/api/folders/${w}/docs/${x.id}`, alice)).status).toBe(404);
  });

  it("opens a folder through its links without login, and revokes them everywhere", async () => {
    const w = await mkFolder(alice, `Linked ${stamp()}`);
    const sub = await mkFolder(alice, "Sub", w);
    const doc = (await upload(alice, { folderId: sub, linkMode: "restricted" })).body;
    // Only owners create links; creating one shares the folder.
    expect((await api("PUT", `/api/folders/${w}/links`, stranger, { role: "viewer" })).status).toBe(404);
    const view = await api<FolderLink>("PUT", `/api/folders/${w}/links`, alice, { role: "viewer" });
    expect(view.status).toBe(200);
    expect(view.body.token).toMatch(/^sdf_/);
    expect(view.body.url).toBe(`${srv.services.config.publicUrl}/f/${w}#${view.body.token}`);
    expect((await api<FolderMembersResponse>("GET", `/api/folders/${w}/members`, alice)).body.shared).toBe(
      true,
    );
    const edit = (await api<FolderLink>("PUT", `/api/folders/${w}/links`, alice, { role: "editor" })).body;
    expect(
      (await api<{ links: FolderLink[] }>("GET", `/api/folders/${w}/links`, alice)).body.links.map(
        (l) => l.role,
      ),
    ).toEqual(["viewer", "editor"]);
    // The filed doc was absorbed into the workspace when the link shared the folder.
    expect(
      (await api<FolderContentsResponse>("GET", `/api/folders/${sub}/contents`, alice)).body.docs.map(
        (d) => d.id,
      ),
    ).toEqual([doc.id]);

    const asViewer = { [FA]: view.body.token };
    expect((await api("GET", `/api/folders/${w}/contents`, null)).status).toBe(404);
    const browse = await api<FolderContentsResponse>(
      "GET",
      `/api/folders/${w}/contents`,
      null,
      undefined,
      asViewer,
    );
    expect(browse.body).toMatchObject({
      role: "viewer",
      via: "link",
      path: [],
      folders: [{ id: sub, role: "viewer" }],
    });
    const inner = await api<FolderContentsResponse>(
      "GET",
      `/api/folders/${sub}/contents`,
      null,
      undefined,
      asViewer,
    );
    expect(inner.body).toMatchObject({ path: [{ id: w }], docs: [{ id: doc.id, role: "viewer" }] });
    expect(await roleOf(doc.id, null)).toBeNull();
    expect(await roleOf(doc.id, null, asViewer)).toBe("viewer");
    expect(
      (
        await api(
          "POST",
          `/api/docs/${doc.id}/comments`,
          null,
          { body: "hi", author: { name: "Guest", id: "guest-client-1" } },
          asViewer,
        )
      ).status,
    ).toBe(201);
    expect((await newVersion(doc.id, null, asViewer)).status).toBe(403);
    // Editor link: edit without login; upload and organise need a login.
    const asEditor = { [FA]: edit.token };
    expect(await roleOf(doc.id, null, asEditor)).toBe("editor");
    expect((await newVersion(doc.id, null, asEditor)).status).toBe(200);
    expect((await upload(null, { folderId: w }, asEditor)).status).toBe(401);
    expect((await api("POST", "/api/me/folders", null, { name: "x", parentId: w }, asEditor)).status).toBe(
      401,
    );
    // Logged in, the editor link lets a non-member upload and organise (never manage).
    const byLink = await upload(stranger, { folderId: w }, asEditor);
    expect(byLink.status).toBe(201);
    expect(
      (await api("POST", "/api/me/folders", stranger, { name: `By link ${stamp()}`, parentId: w }, asEditor))
        .status,
    ).toBe(201);
    expect(
      (await api("POST", "/api/me/folders", stranger, { name: "No", parentId: w }, asViewer)).status,
    ).toBe(403);
    expect((await api("PUT", `/api/folders/${w}/links`, stranger, { role: "editor" }, asEditor)).status).toBe(
      404,
    );
    expect((await api("GET", `/api/folders/${w}/members`, stranger, undefined, asEditor)).status).toBe(404);

    // Access tokens for raw links and WebSockets; a cookie for browsers.
    const exchanged = await fetch(`${srv.url}/api/folder-links/access`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: view.body.token }),
    });
    const access = (await exchanged.json()) as FolderLinkAccessResponse;
    expect(access).toMatchObject({ ok: true, role: "viewer", folder: { id: w } });
    expect(exchanged.headers.get("set-cookie")).toContain(`sd_folder_${w}_viewer=${access.accessToken}`);
    expect((await fetch(`${srv.url}/d/${doc.id}/raw?access=${access.accessToken}`)).status).toBe(200);
    expect((await fetch(`${srv.url}/d/${doc.id}/raw`)).status).toBe(403);
    expect(
      (
        await fetch(`${srv.url}/d/${doc.id}/raw`, {
          headers: { cookie: `sd_folder_${w}=${access.accessToken}` },
        })
      ).status,
    ).toBe(200);
    expect((await api("POST", "/api/folder-links/access", null, { token: "sdf_nope" })).status).toBe(404);

    const wsBase = `${srv.url.replace("http", "ws")}/api/docs/${doc.id}/ws`;
    const ws = new WebSocket(`${wsBase}?access=${access.accessToken}`);
    ws.on("error", () => {});
    const closed = new Promise<number>((resolve) => ws.on("close", (code) => resolve(code)));
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("close", () => reject(new Error("closed before open")));
    });

    // Rotating the viewer link: the old token, its access tokens and its connections stop working.
    const rotated = (await api<FolderLink>("PUT", `/api/folders/${w}/links`, alice, { role: "viewer" })).body;
    expect(rotated.token).not.toBe(view.body.token);
    expect(await closed).toBe(WS_CLOSE.restricted);
    expect(await roleOf(doc.id, null, asViewer)).toBeNull();
    expect((await fetch(`${srv.url}/d/${doc.id}/raw?access=${access.accessToken}`)).status).toBe(403);
    expect(await roleOf(doc.id, null, { [FA]: rotated.token })).toBe("viewer");
    // Revoking the editor link.
    expect((await api("DELETE", `/api/folders/${w}/links/editor`, alice)).status).toBe(200);
    expect(await roleOf(doc.id, null, asEditor)).toBeNull();
    expect((await api("DELETE", `/api/folders/${w}/links/editor`, alice)).status).toBe(404);
  });

  it("lets editors organise but not own, and owners move things out", async () => {
    const w = await mkFolder(alice, `Org ${stamp()}`);
    await grant(w, alice, bob, "editor");
    // An editor's subfolder: he stays editor there, cannot share or delete it, but can rename it.
    const s = (await api<FolderNode>("POST", "/api/me/folders", bob, { name: "Bob's", parentId: w })).body;
    expect(s).toMatchObject({ role: "editor", workspaceId: w, parentId: w });
    expect((await api<FolderMembersResponse>("GET", `/api/folders/${s.id}/members`, bob)).body.role).toBe(
      "editor",
    );
    expect((await grant(s.id, bob, carol, "viewer")).status).toBe(403);
    expect((await api("PUT", `/api/folders/${s.id}/links`, bob, { role: "viewer" })).status).toBe(403);
    expect((await api("PATCH", `/api/me/folders/${s.id}`, bob, { name: "Renamed" })).status).toBe(200);
    expect((await api("DELETE", `/api/me/folders/${s.id}`, bob)).status).toBe(403);
    // Sharing the subfolder with someone else does not make its creator owner either.
    expect((await grant(s.id, alice, carol, "viewer")).status).toBe(200);
    expect((await api<FolderMembersResponse>("GET", `/api/folders/${s.id}/members`, bob)).body.role).toBe(
      "editor",
    );
    // Editors cannot rename the folder that carries their grant, or move it out.
    expect((await api("PATCH", `/api/me/folders/${w}`, bob, { name: "Mine" })).status).toBe(403);
    const bobs = await mkFolder(bob, `Bob personal ${stamp()}`);
    expect((await api("PATCH", `/api/me/folders/${s.id}`, bob, { parentId: bobs })).status).toBe(403);

    // Moving docs within the workspace (editors) and out of it (owners, with their own access).
    const d = (await upload(alice, { folderId: w })).body;
    const moved = await api<{ folderId: string; placements: { folderId: string }[] }>(
      "PATCH",
      `/api/me/docs/${d.id}`,
      bob,
      { folderId: s.id },
    );
    expect(moved.status).toBe(200);
    expect(moved.body.placements.map((p) => p.folderId)).toEqual([s.id]);
    expect((await list(alice, w)).body.docs.map((x) => x.id)).not.toContain(d.id);
    expect((await list(alice, s.id)).body.docs.map((x) => x.id)).toContain(d.id);
    expect(
      (await api("PATCH", `/api/me/docs/${d.id}`, bob, { folderId: bobs, fromFolderId: s.id })).status,
    ).toBe(403);
    const personal = await mkFolder(alice, `Alice personal ${stamp()}`);
    const out = await api<{ folderId: string; placements?: unknown[] }>(
      "PATCH",
      `/api/me/docs/${d.id}`,
      alice,
      { folderId: personal, fromFolderId: s.id },
    );
    expect(out.status).toBe(200);
    expect(out.body.folderId).toBe(personal);
    expect(out.body.placements).toBeUndefined();
    expect(await roleOf(d.id, bob)).toBeNull(); // restricted (uploaded into the workspace): nothing left for Bob

    // A personal folder moved into the workspace brings its filed docs along.
    const p = await mkFolder(alice, `Moving in ${stamp()}`);
    const pd = (await upload(alice, { folderId: p })).body;
    expect((await api("PATCH", `/api/me/folders/${p}`, alice, { parentId: w })).status).toBe(200);
    expect((await list(bob, p)).body.docs.map((x) => x.id)).toEqual([pd.id]);
    expect(find(await tree(bob), p)).toMatchObject({ workspaceId: w, role: "editor" });
    // The owner moves the subfolder out: it keeps what is stored on it, the others' inherited roles end.
    expect((await api("PATCH", `/api/me/folders/${s.id}`, alice, { parentId: null })).status).toBe(200);
    expect(find(await tree(bob), s.id)).toBeUndefined();
    expect(find(await tree(carol), s.id)).toMatchObject({ role: "viewer", workspaceId: s.id });
    expect(find(await tree(alice), s.id)).toMatchObject({ role: "owner", workspaceId: s.id });
    // Deleting a folder inside the workspace moves its docs to the parent.
    const inner = await mkFolder(alice, "Inner", p);
    const id2 = (await upload(bob, { folderId: inner })).body.id;
    expect((await api("DELETE", `/api/me/folders/${inner}`, bob)).status).toBe(403);
    expect((await api("DELETE", `/api/me/folders/${inner}`, alice)).status).toBe(200);
    expect((await list(bob, p)).body.docs.map((x) => x.id)).toContain(id2);
    // Deleting the workspace root removes the folders, not the docs.
    expect((await api("DELETE", `/api/me/folders/${w}`, alice)).status).toBe(200);
    expect(await roleOf(id2, bob)).toBe("owner");
    expect(find(await tree(bob), p)).toBeUndefined();
  });

  it("lets only folder owners take items out, even what an editor contributed", async () => {
    const w = await mkFolder(alice, `Owners only ${stamp()}`);
    const sub = await mkFolder(alice, "Sub", w);
    await grant(w, alice, bob, "editor");
    // Bob uploads into the workspace: he owns the doc, it is restricted, filed for everyone.
    const d = (await upload(bob, { folderId: w })).body;
    expect(d.linkMode).toBe("restricted");
    expect(await roleOf(d.id, alice)).toBe("owner");
    // He may move it within the workspace…
    expect((await api("PATCH", `/api/me/docs/${d.id}`, bob, { folderId: sub })).status).toBe(200);
    // …but not take it out again: not removing, not moving to his own folder or the top level.
    expect((await api("DELETE", `/api/folders/${sub}/docs/${d.id}`, bob)).status).toBe(403);
    const mine = await mkFolder(bob, `Bob own ${stamp()}`);
    expect(
      (await api("PATCH", `/api/me/docs/${d.id}`, bob, { folderId: mine, fromFolderId: sub })).status,
    ).toBe(403);
    expect(
      (await api("PATCH", `/api/me/docs/${d.id}`, bob, { folderId: null, fromFolderId: sub })).status,
    ).toBe(403);
    expect((await list(alice, sub)).body.docs.map((x) => x.id)).toContain(d.id);
    // Nor can an editor delete folders (also one he created) or move one out.
    const bobs = (await api<FolderNode>("POST", "/api/me/folders", bob, { name: "Bob sub", parentId: w }))
      .body;
    expect((await api("DELETE", `/api/me/folders/${bobs.id}`, bob)).status).toBe(403);
    expect((await api("PATCH", `/api/me/folders/${bobs.id}`, bob, { parentId: null })).status).toBe(403);
    // He keeps his own rights on the doc itself: sharing it, and deleting it.
    expect(
      (await api("PUT", `/api/docs/${d.id}/members`, bob, { email: carol.user.email, role: "viewer" }))
        .status,
    ).toBe(200);
    // The folder owner can remove it (and move things out).
    expect((await api("DELETE", `/api/folders/${sub}/docs/${d.id}`, alice)).status).toBe(200);
    expect(await roleOf(d.id, alice)).toBeNull();
    expect(await roleOf(d.id, bob)).toBe("owner");
    const d2 = (await upload(bob, { folderId: w })).body;
    expect((await api("DELETE", `/api/docs/${d2.id}`, bob)).status).toBe(200);
    expect((await list(alice, w)).body.docs.map((x) => x.id)).not.toContain(d2.id);
  });

  it("keeps workspaces alive when their creator's account goes", async () => {
    const temp = await createTestUser(srv.services.sql, { name: "Temp" });
    const w = await mkFolder(temp, `Legacy ${stamp()}`);
    const sub = await mkFolder(temp, "Sub", w);
    await grant(w, temp, carol, "editor");
    const doc = (await upload(carol, { folderId: sub })).body;
    await deleteAccount(srv.services, temp.user.id);
    expect((await api<FolderMembersResponse>("GET", `/api/folders/${w}/members`, carol)).body.role).toBe(
      "owner",
    );
    expect((await list(carol, sub)).body.docs.map((d) => d.id)).toEqual([doc.id]);
    expect(find(await tree(carol), sub)).toMatchObject({ workspaceId: w });
  });
});
