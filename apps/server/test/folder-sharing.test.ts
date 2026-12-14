/**
 * Shared folders end to end against the dev Postgres + S3 (skipped when unreachable; `pnpm infra`):
 * folder memberships and invites, inherited roles, the last-owner rule, leaving, what non-owners and
 * strangers see, and that personal folders keep working as before. A server without login answers 404.
 */
import { connect as tcpConnect } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FolderGrantResponse, FolderMembersResponse, FolderNode } from "@sharedoc/shared";
import { startServer, type RunningServer } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { userFolders } from "../src/folderContents.ts";
import { applyPendingFolderInvites } from "../src/folderSharing.ts";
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
if (!infra) console.warn("[folder-sharing] Postgres/S3 not reachable — run `pnpm infra`. Skipping.");

interface Res<T> {
  status: number;
  body: T;
}

describe.skipIf(!infra)("shared folders (integration)", () => {
  let srv: RunningServer;
  let plain: RunningServer;
  let alice: TestUser;
  let bob: TestUser;
  let carol: TestUser;
  let stranger: TestUser;

  const call = async <T = unknown>(
    base: string,
    method: string,
    path: string,
    who: TestUser | null,
    body?: unknown,
  ): Promise<Res<T>> => {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(who ? who.headers : {}),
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
  const api = <T = unknown>(method: string, path: string, who: TestUser | null, body?: unknown) =>
    call<T>(srv.url, method, path, who, body);

  const mkFolder = async (who: TestUser, name: string, parentId: string | null = null) => {
    const res = await api<FolderNode>("POST", "/api/me/folders", who, { name, parentId });
    expect(res.status).toBe(201);
    return res.body.id;
  };
  const members = (folder: string, who: TestUser) =>
    api<FolderMembersResponse>("GET", `/api/folders/${folder}/members`, who);
  const grant = (folder: string, by: TestUser, to: { email?: string; userId?: string }, role: string) =>
    api<FolderGrantResponse>("PUT", `/api/folders/${folder}/members`, by, { ...to, role });
  const remove = (folder: string, by: TestUser, userId: string) =>
    api("DELETE", `/api/folders/${folder}/members/${userId}`, by);
  const roleOf = (res: FolderMembersResponse, user: TestUser) =>
    res.members.find((m) => m.user.id === user.user.id);

  beforeAll(async () => {
    srv = await startServer(
      withAuth({ ...loadConfig(), sessionSecret: "folders-secret", host: "127.0.0.1" }),
      {
        port: 0,
      },
    );
    plain = await startServer({ ...loadConfig(), auth: null, host: "127.0.0.1" }, { port: 0 });
    const sql = srv.services.sql;
    alice = await createTestUser(sql, { name: "Alice" });
    bob = await createTestUser(sql, { name: "Bob" });
    carol = await createTestUser(sql, { name: "Carol" });
    stranger = await createTestUser(sql, { name: "Stan" });
  });
  afterAll(async () => {
    await srv?.close();
    await plain?.close();
  });

  it("keeps folders personal until shared and hides them from everyone else", async () => {
    const f = await mkFolder(alice, `Personal ${Date.now()}`);
    const view = await members(f, alice);
    expect(view.status).toBe(200);
    expect(view.body).toMatchObject({ role: "owner", shared: false, invites: [] });
    expect(view.body.members).toEqual([
      expect.objectContaining({
        user: expect.objectContaining({ id: alice.user.id, email: alice.user.email }),
        role: "owner",
        direct: null,
        inherited: null,
      }),
    ]);
    expect(await srv.services.sql`SELECT 1 FROM folder_members WHERE folder_id = ${f}`).toHaveLength(0);
    // Strangers and unknown ids look the same.
    expect((await members(f, stranger)).status).toBe(404);
    expect((await members("nonexistent0", alice)).status).toBe(404);
    expect((await grant(f, stranger, { email: "x@example.test" }, "viewer")).status).toBe(404);
    expect((await api("GET", `/api/folders/${f}/members`, null)).status).toBe(401);
    // Personal folders keep working as before.
    expect(
      (await api("PATCH", `/api/me/folders/${f}`, alice, { name: `Renamed ${Date.now()}` })).status,
    ).toBe(200);
    // Without login the routes do not exist.
    expect((await call(plain.url, "GET", `/api/folders/${f}/members`, null)).status).toBe(404);
  });

  it("grants by verified email, records the creator as owner and lists without leaking", async () => {
    const f = await mkFolder(alice, `Team ${Date.now()}`);
    const granted = await grant(f, alice, { email: bob.user.email!.toUpperCase() }, "editor");
    expect(granted.status).toBe(200);
    expect(granted.body).toMatchObject({
      status: "granted",
      member: { user: { id: bob.user.id, email: bob.user.email }, role: "editor", direct: "editor" },
    });
    const owner = (await members(f, alice)).body;
    expect(owner).toMatchObject({ role: "owner", shared: true });
    expect(owner.members.map((m) => [m.user.id, m.role, m.direct])).toEqual([
      [alice.user.id, "owner", "owner"],
      [bob.user.id, "editor", "editor"],
    ]);
    expect(roleOf(owner, bob)?.grantedBy?.id).toBe(alice.user.id);

    // A non-owner sees members but no emails and no invites, and cannot share.
    await grant(f, alice, { email: "pending@example.test" }, "viewer");
    const asBob = (await members(f, bob)).body;
    expect(asBob).toMatchObject({ role: "editor", invites: [] });
    expect(asBob.members.every((m) => m.user.email === undefined)).toBe(true);
    expect((await grant(f, bob, { email: carol.user.email! }, "viewer")).status).toBe(403);
    expect((await remove(f, bob, alice.user.id)).status).toBe(403);
    expect((await api("DELETE", `/api/folders/${f}/invites/pending@example.test`, bob)).status).toBe(403);

    // By id only for accounts that already have a role here.
    expect((await grant(f, alice, { userId: stranger.user.id }, "viewer")).status).toBe(404);
    expect((await grant(f, alice, { userId: "no-such-user" }, "viewer")).status).toBe(404);
    expect((await grant(f, alice, { userId: bob.user.id }, "viewer")).body).toMatchObject({
      status: "granted",
      member: { role: "viewer" },
    });

    // The folder is in Bob's folders now, as a workspace shared with him.
    expect((await userFolders(srv.services.sql, bob.user.id)).get(f)).toMatchObject({
      role: "viewer",
      workspaceId: f,
    });
  });

  it("keeps pending invites until a login with that verified email, and withdraws them", async () => {
    const f = await mkFolder(alice, `Invites ${Date.now()}`);
    const email = `Later-${Date.now()}@Example.Test`;
    const invited = await grant(f, alice, { email }, "editor");
    expect(invited.body).toMatchObject({
      status: "invited",
      invite: { email: email.toLowerCase(), role: "editor" },
    });
    expect((await members(f, alice)).body).toMatchObject({
      shared: true,
      invites: [{ email: email.toLowerCase(), role: "editor" }],
    });
    // Unverified accounts never match by email.
    const unverified = await createTestUser(srv.services.sql, {
      email: `u-${Date.now()}@example.test`,
      emailVerified: false,
    });
    expect((await grant(f, alice, { email: unverified.user.email! }, "viewer")).body).toMatchObject({
      status: "invited",
    });
    expect(await applyPendingFolderInvites(srv.services.sql, unverified.user)).toBe(0);
    expect((await members(f, unverified)).status).toBe(404);

    const later = await createTestUser(srv.services.sql, { email: email.toLowerCase(), name: "Lara" });
    expect(await applyPendingFolderInvites(srv.services.sql, later.user)).toBe(1);
    expect((await members(f, later)).body).toMatchObject({ role: "editor" });
    expect((await members(f, alice)).body.invites.map((i) => i.email)).toEqual([unverified.user.email]);

    const path = `/api/folders/${f}/invites/${encodeURIComponent(unverified.user.email!)}`;
    expect((await api("DELETE", path, alice)).status).toBe(200);
    expect((await api("DELETE", path, alice)).status).toBe(404);
    expect((await members(f, alice)).body.invites).toEqual([]);
  });

  it("inherits roles down the tree without lowering them", async () => {
    const parent = await mkFolder(alice, `Parent ${Date.now()}`);
    const child = await mkFolder(alice, "Child", parent);
    await grant(parent, alice, { email: bob.user.email! }, "editor");

    const asBob = (await members(child, bob)).body;
    expect(asBob).toMatchObject({ role: "editor", shared: true });
    expect(roleOf(asBob, bob)).toMatchObject({
      role: "editor",
      direct: null,
      inherited: "editor",
      inheritedFrom: { id: parent, name: expect.stringContaining("Parent") },
    });
    // A lower grant below does not lower the inherited role …
    expect((await grant(child, alice, { userId: bob.user.id }, "viewer")).body).toMatchObject({
      member: { role: "editor", direct: "viewer", inherited: "editor" },
    });
    // … and a higher one raises it there only.
    await grant(child, alice, { userId: bob.user.id }, "owner");
    expect((await members(child, bob)).body.role).toBe("owner");
    expect((await members(parent, bob)).body.role).toBe("editor");
    // The child's owner shares the child with Carol; she does not see the parent or its name.
    await grant(child, bob, { email: carol.user.email! }, "viewer");
    const asCarol = (await members(child, carol)).body;
    expect(asCarol.role).toBe("viewer");
    expect(roleOf(asCarol, bob)).toMatchObject({ inherited: "editor", inheritedFrom: null });
    expect((await members(parent, carol)).status).toBe(404);
    // Emails only of grants on folders the caller owns: Bob owns the child, not the parent.
    const bobView = (await members(child, bob)).body;
    expect(roleOf(bobView, carol)?.user.email).toBe(carol.user.email);
    // Leaving needs a grant on that folder: Carol's access is direct; Bob's parent role is inherited.
    expect((await remove(child, carol, carol.user.id)).status).toBe(200);
    expect((await members(child, carol)).status).toBe(404);
    const grandchild = await mkFolder(alice, "Grandchild", child);
    expect((await remove(grandchild, bob, bob.user.id)).status).toBe(404);
    expect((await members(grandchild, bob)).body.role).toBe("owner");
  });

  it("always keeps an owner, and lets owners step down, leave and be removed", async () => {
    const f = await mkFolder(alice, `Owners ${Date.now()}`);
    await grant(f, alice, { email: bob.user.email! }, "viewer");
    // The only owner can neither step down nor leave.
    const stepDown = await grant(f, alice, { userId: alice.user.id }, "editor");
    expect(stepDown).toMatchObject({ status: 409, body: { error: "last-owner" } });
    expect((await remove(f, alice, alice.user.id)).status).toBe(409);
    // Make Bob owner: now Alice can step down; Bob can then not leave.
    await grant(f, alice, { userId: bob.user.id }, "owner");
    expect((await grant(f, alice, { userId: alice.user.id }, "viewer")).status).toBe(200);
    expect((await remove(f, bob, bob.user.id)).status).toBe(409);
    expect((await grant(f, alice, { userId: alice.user.id }, "owner")).status).toBe(403);

    // A creator who is no longer owner cannot rename, move or delete the shared folder for the others.
    expect((await api("PATCH", `/api/me/folders/${f}`, alice, { name: "Mine now" })).status).toBe(403);
    expect((await api("DELETE", `/api/me/folders/${f}`, alice)).status).toBe(403);

    // Owners remove others; removing a missing grant is 404.
    expect((await remove(f, bob, alice.user.id)).status).toBe(200);
    expect((await members(f, alice)).status).toBe(404);
    expect((await remove(f, bob, alice.user.id)).status).toBe(404);
    expect((await members(f, bob)).body.members.map((m) => [m.user.id, m.role])).toEqual([
      [bob.user.id, "owner"],
    ]);
  });

  it("falls back to the creator when the last owner's account is gone", async () => {
    const f = await mkFolder(alice, `Fallback ${Date.now()}`);
    const temp = await createTestUser(srv.services.sql, { name: "Temp" });
    await grant(f, alice, { email: temp.user.email! }, "owner");
    await grant(f, alice, { email: carol.user.email! }, "viewer");
    await remove(f, temp, alice.user.id);
    expect((await members(f, alice)).status).toBe(404);
    await srv.services.sql`DELETE FROM users WHERE id = ${temp.user.id}`;
    expect((await members(f, alice)).body.role).toBe("owner");
    expect((await members(f, carol)).body.role).toBe("viewer");
  });
});
