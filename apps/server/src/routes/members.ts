/**
 * Sharing a doc with accounts (docs/concept-accounts.md, "Sharing"): members, pending invites by email,
 * access requests. Login-only: every route answers 404 while login is off.
 */
import { Hono } from "hono";
import {
  grantSchema,
  type AccessRequestResponse,
  type DocMembersResponse,
  type GrantResponse,
  type OkResponse,
} from "@sharedoc/shared";
import { getUser, getUserByVerifiedEmail } from "../accounts.ts";
import type { DocRow } from "../docs.ts";
import { forbidden, notFound } from "../errors.ts";
import { accessFor, loadDoc, readJson, requireAuthEnabled, requirePrincipal, type AppEnv } from "../http.ts";
import { raceHook } from "../racehooks.ts";
import { isOwnerAccount, requireLockedRole, type DocAccess } from "../roles.ts";
import {
  assertKnownToDoc,
  grantRole,
  invite,
  listInvites,
  listMembers,
  listRequests,
  removeMember,
  withLockedDoc,
  type LockedCheck,
} from "../sharing.ts";

/** The owner-account check again, with the doc row locked (sharing.ts, `LockedCheck`). */
const stillOwner =
  (doc: DocRow, access: DocAccess, what: string): LockedCheck =>
  async (sql, current) => {
    await requireLockedRole(sql, current, doc, access, "ownerAccount", what);
  };

export function memberRoutes() {
  const app = new Hono<AppEnv>();

  app.use("/docs/:id/members", async (c, next) => {
    requireAuthEnabled(c);
    await next();
  });
  app.use("/docs/:id/members/*", async (c, next) => {
    requireAuthEnabled(c);
    await next();
  });
  app.use("/docs/:id/invites/*", async (c, next) => {
    requireAuthEnabled(c);
    await next();
  });
  app.use("/docs/:id/access-requests", async (c, next) => {
    requireAuthEnabled(c);
    await next();
  });
  app.use("/docs/:id/access-requests/*", async (c, next) => {
    requireAuthEnabled(c);
    await next();
  });

  /** Loads the doc and the caller's access; the caller must be logged in. */
  const load = async (c: Parameters<typeof requirePrincipal>[0]) => {
    const principal = await requirePrincipal(c);
    const doc = await loadDoc(c, c.req.param("id") ?? "");
    const access = await accessFor(c, doc);
    return { principal, doc, access };
  };

  /** → `DocMembersResponse`: any member; emails, invites and requests only for owner accounts. */
  app.get("/docs/:id/members", async (c) => {
    const services = c.get("services");
    const { doc, access } = await load(c);
    if (!access.memberRole || !access.role)
      throw forbidden("Only members of the doc can see who it is shared with");
    const owner = isOwnerAccount(access);
    const body: DocMembersResponse = {
      linkMode: doc.linkMode,
      members: await listMembers(services.sql, doc.id, owner),
      invites: owner ? await listInvites(services.sql, doc.id) : [],
      requests: owner ? await listRequests(services.sql, doc.id) : [],
      role: access.role,
    };
    return c.json(body);
  });

  /** → `GrantResponse`: owner accounts grant, change roles, make owner, step down, invite by email. */
  app.put("/docs/:id/members", async (c) => {
    const services = c.get("services");
    const { principal, doc, access } = await load(c);
    if (!isOwnerAccount(access)) throw forbidden("Only an owner can share the doc");
    const req = await readJson(c, grantSchema);
    const owner = stillOwner(doc, access, "Sharing the doc");
    let userId: string;
    let check: LockedCheck = owner;
    if (req.userId !== undefined) {
      const user = await getUser(services.sql, req.userId);
      if (!user) throw notFound("User");
      userId = user.id;
      // By id only for members and requesters (the response carries the account's email).
      check = async (sql, current) => {
        await owner(sql, current);
        await assertKnownToDoc(sql, doc.id, user.id);
      };
    } else {
      // Only a verified email identifies an account; anything else waits as an invite for a login
      // with that verified email.
      const user = await getUserByVerifiedEmail(services.sql, req.email as string);
      if (!user) {
        const pending = await invite(
          services,
          doc.id,
          req.email as string,
          req.role,
          principal.user.id,
          owner,
        );
        const body: GrantResponse = { ok: true, status: "invited", invite: pending };
        return c.json(body);
      }
      userId = user.id;
    }
    await raceHook("members.grant.beforeLock");
    const member = await grantRole(services, doc.id, userId, req.role, principal.user.id, check);
    const body: GrantResponse = { ok: true, status: "granted", member };
    return c.json(body);
  });

  /** Owner accounts remove anyone; every member may remove themself (leave). */
  app.delete("/docs/:id/members/:userId", async (c) => {
    const services = c.get("services");
    const { principal, doc, access } = await load(c);
    const target = c.req.param("userId");
    const self = target === principal.user.id;
    if (!self && !isOwnerAccount(access)) throw forbidden("Only an owner can remove other members");
    const check = self ? undefined : stillOwner(doc, access, "Removing other members");
    if (!(await removeMember(services, doc.id, target, check))) throw notFound("Member");
    const body: OkResponse = { ok: true };
    return c.json(body);
  });

  app.delete("/docs/:id/invites/:email", async (c) => {
    const services = c.get("services");
    const { doc, access } = await load(c);
    if (!isOwnerAccount(access)) throw forbidden("Only an owner can manage invites");
    const email = c.req.param("email").trim().toLowerCase();
    const rows = await withLockedDoc(
      services,
      doc.id,
      stillOwner(doc, access, "Managing invites"),
      (sql) => sql`DELETE FROM doc_invites WHERE doc_id = ${doc.id} AND email = ${email} RETURNING email`,
    );
    if (rows.length === 0) throw notFound("Invite");
    const body: OkResponse = { ok: true };
    return c.json(body);
  });

  /** → `AccessRequestResponse`: a logged-in caller without access asks the owners of a restricted doc. */
  app.post("/docs/:id/access-requests", async (c) => {
    const services = c.get("services");
    const { principal, doc, access } = await load(c);
    if (access.role) {
      const body: AccessRequestResponse = { ok: true, status: "has-access" };
      return c.json(body);
    }
    if (doc.linkMode !== "restricted")
      throw forbidden("Access requests are for restricted docs; this one needs its password");
    await services.sql`
      INSERT INTO access_requests (doc_id, user_id) VALUES (${doc.id}, ${principal.user.id})
      ON CONFLICT DO NOTHING`;
    const body: AccessRequestResponse = { ok: true, status: "requested" };
    return c.json(body);
  });

  /** Owner accounts decline; the requester withdraws. */
  app.delete("/docs/:id/access-requests/:userId", async (c) => {
    const services = c.get("services");
    const { principal, doc, access } = await load(c);
    const target = c.req.param("userId");
    const self = target === principal.user.id;
    if (!self && !isOwnerAccount(access)) throw forbidden("Only an owner can decline access requests");
    const rows = await withLockedDoc(
      services,
      doc.id,
      self ? undefined : stillOwner(doc, access, "Declining access requests"),
      (sql) =>
        sql`DELETE FROM access_requests WHERE doc_id = ${doc.id} AND user_id = ${target} RETURNING user_id`,
    );
    if (rows.length === 0) throw notFound("Access request");
    const body: OkResponse = { ok: true };
    return c.json(body);
  });

  return app;
}
