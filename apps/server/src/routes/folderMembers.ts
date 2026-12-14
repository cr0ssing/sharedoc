/**
 * Sharing a folder with accounts (folderSharing.ts): members with inherited roles and pending invites by
 * email. Login-only: every route answers 404 while login is off. Callers without a role on the folder
 * get 404 (the folder's existence is not revealed); management needs the owner role (direct or
 * inherited), checked again with the folder chain locked.
 */
import { Hono } from "hono";
import {
  folderGrantSchema,
  type FolderGrantResponse,
  type FolderMembersResponse,
  type OkResponse,
} from "@sharedoc/shared";
import { getUser, getUserByVerifiedEmail } from "../accounts.ts";
import { HttpError, notFound } from "../errors.ts";
import {
  assertKnownToFolder,
  folderMembersView,
  grantFolderRole,
  inviteToFolder,
  ownerCheck,
  removeFolderInvite,
  removeFolderMember,
  requireFolderRole,
  type FolderLockedCheck,
} from "../folderSharing.ts";
import { readJson, requireAuthEnabled, requirePrincipal, type AppEnv } from "../http.ts";
import { closeFolderConnections, docsInSubtree } from "../folderOps.ts";

const forbiddenUnlessOwner = (isOwner: boolean, message: string) => {
  if (!isOwner) throw new HttpError(403, "forbidden", message);
};

export function folderMemberRoutes() {
  const app = new Hono<AppEnv>();

  for (const path of ["/folders/:id/members", "/folders/:id/members/*", "/folders/:id/invites/*"]) {
    app.use(path, async (c, next) => {
      requireAuthEnabled(c);
      await next();
    });
  }

  /** → `FolderMembersResponse`: anyone with a role; invites and member emails for owners. */
  app.get("/folders/:id/members", async (c) => {
    const { sql } = c.get("services");
    const principal = await requirePrincipal(c);
    const state = await requireFolderRole(sql, c.req.param("id"), principal.user.id);
    const body: FolderMembersResponse = await folderMembersView(sql, state, principal.user.id);
    return c.json(body);
  });

  /** → `FolderGrantResponse`: owners grant, change roles, make owner, step down, invite by email. */
  app.put("/folders/:id/members", async (c) => {
    const services = c.get("services");
    const principal = await requirePrincipal(c);
    const me = principal.user.id;
    const folderId = c.req.param("id");
    const state = await requireFolderRole(services.sql, folderId, me);
    forbiddenUnlessOwner(state.isOwner(me), "Only an owner can share the folder");
    const req = await readJson(c, folderGrantSchema);
    const owner = ownerCheck(me);
    let userId: string;
    let check: FolderLockedCheck = owner;
    if (req.userId !== undefined) {
      const user = await getUser(services.sql, req.userId);
      if (!user) throw notFound("User");
      userId = user.id;
      check = async (sql, locked) => {
        await owner(sql, locked);
        assertKnownToFolder(locked, user.id);
      };
    } else {
      // Only a verified email identifies an account; anything else waits as an invite.
      const user = await getUserByVerifiedEmail(services.sql, req.email as string);
      if (!user) {
        const invite = await inviteToFolder(services, folderId, req.email as string, req.role, me, owner);
        const body: FolderGrantResponse = { ok: true, status: "invited", invite };
        return c.json(body);
      }
      userId = user.id;
    }
    const member = await grantFolderRole(services, folderId, userId, req.role, me, check);
    // A changed role may be lower than before: connections through the folder are authorised again.
    closeFolderConnections(services, await docsInSubtree(services.sql, folderId));
    const body: FolderGrantResponse = { ok: true, status: "granted", member };
    return c.json(body);
  });

  /** Owners remove anyone's grant here; every member may remove their own (leave). */
  app.delete("/folders/:id/members/:userId", async (c) => {
    const services = c.get("services");
    const principal = await requirePrincipal(c);
    const me = principal.user.id;
    const folderId = c.req.param("id");
    const target = c.req.param("userId");
    const self = target === me;
    const state = await requireFolderRole(services.sql, folderId, me);
    if (!self) forbiddenUnlessOwner(state.isOwner(me), "Only an owner can remove other members");
    const check: FolderLockedCheck = self
      ? (_sql, locked) => {
          if (!locked.roleOf(me)) throw notFound("Folder");
        }
      : ownerCheck(me, "Removing other members");
    if (!(await removeFolderMember(services, folderId, target, check))) throw notFound("Member");
    closeFolderConnections(services, await docsInSubtree(services.sql, folderId));
    const body: OkResponse = { ok: true };
    return c.json(body);
  });

  app.delete("/folders/:id/invites/:email", async (c) => {
    const services = c.get("services");
    const principal = await requirePrincipal(c);
    const me = principal.user.id;
    const folderId = c.req.param("id");
    const state = await requireFolderRole(services.sql, folderId, me);
    forbiddenUnlessOwner(state.isOwner(me), "Only an owner can manage invites");
    const removed = await removeFolderInvite(
      services,
      folderId,
      c.req.param("email"),
      ownerCheck(me, "Managing invites"),
    );
    if (!removed) throw notFound("Invite");
    const body: OkResponse = { ok: true };
    return c.json(body);
  });

  return app;
}
