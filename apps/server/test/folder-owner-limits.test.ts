/**
 * Owner rights that come only from a workspace folder (docs/concept-accounts.md): a folder owner who is
 * owner of a filed doc only through the folder never deletes it nor sets, changes or removes its
 * password or expiry, on every route (PATCH, PUT with settings, DELETE) and also when their own owner
 * grant goes while the request is in flight. Independent owners (owner accounts, the edit token on an
 * ownerless doc) keep all of it. Also: placements stay when their contributor leaves or is removed from
 * the folder (the uploader keeps the doc), and only folder owners take a doc out of a folder.
 *
 * Against the dev Postgres + S3 (skipped when unreachable; `pnpm infra`).
 */
import { connect as tcpConnect } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { HEADERS, type DocMeta, type FolderNode, type UploadReceipt } from "@sharedoc/shared";
import { startServer, type RunningServer } from "../src/app.ts";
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
if (!infra) console.warn("[folder-owner-limits] Postgres/S3 not reachable — run `pnpm infra`. Skipping.");

interface Res<T> {
  status: number;
  body: T;
}

describe.skipIf(!infra)("owner rights through folders (integration)", () => {
  let srv: RunningServer;
  let alice: TestUser;
  let bob: TestUser;
  let carol: TestUser;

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
  const mkFolder = async (who: TestUser, name: string) => {
    const res = await api<FolderNode>("POST", "/api/me/folders", who, { name, parentId: null });
    expect(res.status).toBe(201);
    return res.body.id;
  };
  const grantFolder = (folder: string, by: TestUser, to: TestUser, role: string) =>
    api("PUT", `/api/folders/${folder}/members`, by, { email: to.user.email, role });
  const upload = async (who: TestUser | null, extra: Record<string, unknown> = {}) => {
    const res = await api<UploadReceipt>("POST", "/api/docs", who, {
      files: [{ path: "index.md", content: `# Doc ${stamp()}` }],
      ...extra,
    });
    expect(res.status).toBe(201);
    return res.body;
  };
  const meta = async (id: string, who: TestUser | null, headers: Record<string, string> = {}) =>
    (await api<DocMeta>("GET", `/api/docs/${id}`, who, undefined, headers)).body as Extract<
      DocMeta,
      { locked: false }
    >;
  const version = (id: string, who: TestUser | null, extra: Record<string, unknown> = {}) =>
    api("PUT", `/api/docs/${id}`, who, {
      files: [{ path: "index.md", content: `# v ${stamp()}` }],
      ...extra,
    });
  const docRow = async (id: string) =>
    (
      await srv.services.sql<{ password_hash: string | null; expires_at: Date | null }[]>`
        SELECT password_hash, expires_at FROM docs WHERE id = ${id}`
    )[0];

  /** Workspace of Alice (owner) with Bob as `bobRole`; Bob uploads a link-mode doc into it. */
  const workspaceDoc = async (bobRole = "editor") => {
    const w = await mkFolder(alice, `Limits ${stamp()}`);
    expect((await grantFolder(w, alice, bob, bobRole)).status).toBe(200);
    const doc = await upload(bob, { folderId: w, linkMode: "link" });
    return { w, doc };
  };

  beforeAll(async () => {
    srv = await startServer(
      withAuth({ ...loadConfig(), sessionSecret: "folder-owner-limits", host: "127.0.0.1" }),
      { port: 0 },
    );
    const sql = srv.services.sql;
    alice = await createTestUser(sql, { name: "Alice" });
    bob = await createTestUser(sql, { name: "Bob" });
    carol = await createTestUser(sql, { name: "Carol" });
  });
  afterEach(() => clearRaceHooks());
  afterAll(async () => {
    await srv?.close();
  });

  it("never lets a folder-derived owner delete, protect or expire the doc", async () => {
    const { doc } = await workspaceDoc();
    expect(await meta(doc.id, alice)).toMatchObject({ role: "owner", viaFolder: true, owner: true });

    const refused = async (res: Promise<Res<unknown>>) => {
      const r = (await res) as Res<{ message?: string }>;
      expect(r.status).toBe(403);
      expect(r.body.message).toMatch(/own owner role/);
    };
    await refused(api("DELETE", `/api/docs/${doc.id}`, alice));
    await refused(api("PATCH", `/api/docs/${doc.id}`, alice, { password: "secret-pass" }));
    await refused(api("PATCH", `/api/docs/${doc.id}`, alice, { expiresIn: "7d" }));
    await refused(api("PATCH", `/api/docs/${doc.id}`, alice, { expiresIn: "never" }));
    await refused(api("PATCH", `/api/docs/${doc.id}`, alice, { title: "T", expiresIn: "1d" }));
    await refused(version(doc.id, alice, { password: "secret-pass" }));
    await refused(version(doc.id, alice, { expiresIn: "7d" }));
    expect(await docRow(doc.id)).toMatchObject({ password_hash: null, expires_at: null });
    expect((await meta(doc.id, bob)).version).toBe(1);

    // Bob, the independent owner, sets both; Alice can then neither change nor remove them.
    expect(
      (await api("PATCH", `/api/docs/${doc.id}`, bob, { password: "bob-secret", expiresIn: "7d" })).status,
    ).toBe(200);
    const set = await docRow(doc.id);
    expect(set?.password_hash).not.toBeNull();
    expect(set?.expires_at).not.toBeNull();
    await refused(api("PATCH", `/api/docs/${doc.id}`, alice, { password: null }));
    await refused(api("PATCH", `/api/docs/${doc.id}`, alice, { password: "other-secret" }));
    await refused(api("PATCH", `/api/docs/${doc.id}`, alice, { expiresIn: "never" }));
    expect(await docRow(doc.id)).toEqual(set);

    // Everything else follows the effective role: Alice still edits and renames as owner.
    expect((await version(doc.id, alice)).status).toBe(200);
    expect((await api("PATCH", `/api/docs/${doc.id}`, alice, { title: "Renamed" })).status).toBe(200);
    // The doc's own sharing stays with owner accounts (unchanged).
    expect((await api("PATCH", `/api/docs/${doc.id}`, alice, { linkMode: "restricted" })).status).toBe(403);

    // Bob removes the password and expiry, and deletes it.
    expect(
      (await api("PATCH", `/api/docs/${doc.id}`, bob, { password: null, expiresIn: "never" })).status,
    ).toBe(200);
    expect((await api("DELETE", `/api/docs/${doc.id}`, alice)).status).toBe(403);
    expect((await api("DELETE", `/api/docs/${doc.id}`, bob)).status).toBe(200);
    expect(await docRow(doc.id)).toBeUndefined();
  });

  it("keeps the edit token's owner rights on an ownerless doc filed in a workspace", async () => {
    const w = await mkFolder(alice, `Ownerless ${stamp()}`);
    await grantFolder(w, alice, carol, "editor");
    const doc = await upload(null);
    const token = { [HEADERS.editToken]: doc.editToken! };
    // Carol proves the edit token (a `token` grant: owner rights on an ownerless doc) and files it.
    expect(await meta(doc.id, carol, token)).toMatchObject({ role: "owner" });
    expect((await api("PUT", `/api/folders/${w}/docs/${doc.id}`, carol, {})).status).toBe(200);
    // Alice owns the folder: owner through it, but no delete, password or expiry.
    expect(await meta(doc.id, alice)).toMatchObject({ role: "owner", viaFolder: true });
    expect((await api("PATCH", `/api/docs/${doc.id}`, alice, { expiresIn: "7d" })).status).toBe(403);
    expect((await api("DELETE", `/api/docs/${doc.id}`, alice)).status).toBe(403);
    // Carol's grant (without the token) and the bare edit token keep them.
    expect((await api("PATCH", `/api/docs/${doc.id}`, carol, { expiresIn: "7d" })).status).toBe(200);
    expect(
      (await api("PATCH", `/api/docs/${doc.id}`, null, { password: "token-secret" }, token)).status,
    ).toBe(200);
    expect((await api("DELETE", `/api/docs/${doc.id}`, null, undefined, token)).status).toBe(200);
  });

  describe("an own owner grant removed while the request is in flight", () => {
    // Alice and Bob own the workspace; Bob's doc in it is shared with Alice as owner. Bob lowers Alice
    // to editor before the lock: under it, Alice is owner only through the folder (min(owner, Bob's owner)).
    const setup = async () => {
      const { w, doc } = await workspaceDoc("owner");
      expect(
        (await api("PUT", `/api/docs/${doc.id}/members`, bob, { email: alice.user.email, role: "owner" }))
          .status,
      ).toBe(200);
      expect(await meta(doc.id, alice)).toMatchObject({ role: "owner" });
      expect((await meta(doc.id, alice)).viaFolder).toBeUndefined();
      const demote = async () => {
        const r = await api("PUT", `/api/docs/${doc.id}/members`, bob, {
          email: alice.user.email,
          role: "editor",
        });
        expect(r.status).toBe(200);
      };
      return { w, doc, demote };
    };

    it("cannot delete the doc", async () => {
      const { doc, demote } = await setup();
      setRaceHook("docs.delete.beforeLock", demote);
      const res = await api<{ message: string }>("DELETE", `/api/docs/${doc.id}`, alice);
      expect(res.status).toBe(403);
      expect(res.body.message).toMatch(/own owner role/);
      expect(await docRow(doc.id)).toBeDefined();
      expect(await meta(doc.id, alice)).toMatchObject({ role: "owner", viaFolder: true });
    });

    it("cannot set the password or expiry", async () => {
      const { doc, demote } = await setup();
      setRaceHook("docs.patch.beforeLock", demote);
      const res = await api("PATCH", `/api/docs/${doc.id}`, alice, {
        password: "late-secret",
        expiresIn: "1d",
      });
      expect(res.status).toBe(403);
      expect(await docRow(doc.id)).toMatchObject({ password_hash: null, expires_at: null });
    });

    it("cannot set them along with a new version", async () => {
      const { doc, demote } = await setup();
      setRaceHook("docs.put.beforeLock", demote);
      const res = await version(doc.id, alice, { expiresIn: "1d" });
      expect(res.status).toBe(403);
      expect(await docRow(doc.id)).toMatchObject({ expires_at: null });
      expect((await meta(doc.id, bob)).version).toBe(1);
    });
  });

  it("keeps placements when their contributor leaves or is removed; only folder owners unfile", async () => {
    const { w, doc } = await workspaceDoc();
    await grantFolder(w, alice, carol, "editor");
    const other = await upload(carol, { folderId: w });
    // Editors (also the doc's own uploader) cannot take a doc out of the folder.
    expect((await api("DELETE", `/api/folders/${w}/docs/${doc.id}`, bob)).status).toBe(403);
    expect((await api("DELETE", `/api/folders/${w}/docs/${other.id}`, bob)).status).toBe(403);

    // Bob is removed by the owner, Carol leaves: both keep their docs, which stay filed for everyone.
    expect((await api("DELETE", `/api/folders/${w}/members/${bob.user.id}`, alice)).status).toBe(200);
    expect((await api("DELETE", `/api/folders/${w}/members/${carol.user.id}`, carol)).status).toBe(200);
    expect(await meta(doc.id, bob)).toMatchObject({ role: "owner" });
    expect((await meta(doc.id, bob)).viaFolder).toBeUndefined();
    expect(await meta(other.id, carol)).toMatchObject({ role: "owner" });
    expect(await meta(doc.id, alice)).toMatchObject({ role: "owner", viaFolder: true });
    expect(await meta(other.id, alice)).toMatchObject({ role: "owner", viaFolder: true });
    // Former members cannot unfile; the folder owner can.
    expect((await api("DELETE", `/api/folders/${w}/docs/${doc.id}`, bob)).status).toBe(404);
    expect((await api("DELETE", `/api/folders/${w}/docs/${doc.id}`, alice)).status).toBe(200);
    expect(await meta(doc.id, bob)).toMatchObject({ role: "owner" });
    // Still not deletable by the folder owner while it is filed.
    expect((await api("DELETE", `/api/docs/${other.id}`, alice)).status).toBe(403);
  });
});
