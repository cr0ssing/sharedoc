/**
 * Folder workspaces (shared contract, "Folder workspaces"): a folder's contents for members and folder
 * link holders, folder links (owners), filing docs in workspace folders, and exchanging a folder link for
 * an access token / cookie. Login-only: every route answers 404 while login is off.
 */
import { Hono } from "hono";
import {
  createFolderLinkSchema,
  folderLinkAccessSchema,
  folderLinkRoleSchema,
  placeDocSchema,
  type FolderContentsResponse,
  type FolderLink,
  type FolderLinkAccessResponse,
  type FolderLinksResponse,
  type OkResponse,
} from "@sharedoc/shared";
import { HttpError, notFound } from "../errors.ts";
import { folderRoleAt, type FolderCaller } from "../folderContents.ts";
import {
  deleteFolderLink,
  findLinkByToken,
  folderCookie,
  folderCredentials,
  getFolderLink,
  listFolderLinks,
  signFolderAccessToken,
  upsertFolderLink,
} from "../folderLinks.ts";
import {
  closeFolderConnections,
  docsInSubtree,
  folderContentsView,
  placeDoc,
  unplaceDoc,
} from "../folderOps.ts";
import {
  ensureShared,
  loadFolderState,
  ownerCheck,
  requireFolderRole,
  withLockedFolder,
} from "../folderSharing.ts";
import {
  accessRequestOf,
  clientIp,
  principalFor,
  readJson,
  requireAuthEnabled,
  requirePrincipal,
  type AppContext,
  type AppEnv,
} from "../http.ts";
import { DOC_ID_RE } from "../ids.ts";

export function folderRoutes() {
  const app = new Hono<AppEnv>();

  for (const path of [
    "/folders/:id/contents",
    "/folders/:id/links",
    "/folders/:id/links/*",
    "/folders/:id/docs/*",
    "/folder-links/*",
  ]) {
    app.use(path, async (c, next) => {
      requireAuthEnabled(c);
      await next();
    });
  }

  /** `relevant`: the folders whose cookies count (the chain looked at), when known. */
  const caller = async (c: AppContext, relevant?: ReadonlySet<string>): Promise<FolderCaller> => {
    const services = c.get("services");
    const principal = await principalFor(c);
    return {
      userId: principal?.user.id ?? null,
      creds: await folderCredentials(
        services.sql,
        services.config.sessionSecret,
        accessRequestOf(c),
        relevant,
      ),
    };
  };
  const accountCaller = async (c: AppContext) => {
    const principal = await requirePrincipal(c);
    return { ...(await caller(c)), userId: principal.user.id };
  };

  /** → `FolderContentsResponse`: members and folder link holders; everyone else 404. */
  app.get("/folders/:id/contents", async (c) => {
    const services = c.get("services");
    const state = await loadFolderState(services.sql, c.req.param("id"));
    if (!state) throw notFound("Folder");
    const who = await caller(c, new Set(state.chain.map((f) => f.id)));
    const at = folderRoleAt(state, who);
    if (!at.role) throw notFound("Folder");
    const body: FolderContentsResponse = await folderContentsView(
      services.sql,
      services.config.publicUrl,
      state,
      who,
      at,
    );
    return c.json(body);
  });

  /** → `FolderLinksResponse` (owners). */
  app.get("/folders/:id/links", async (c) => {
    const services = c.get("services");
    const principal = await requirePrincipal(c);
    const state = await requireFolderRole(services.sql, c.req.param("id"), principal.user.id);
    if (!state.isOwner(principal.user.id))
      throw new HttpError(403, "forbidden", "Only an owner can see and manage the folder's links");
    const { sessionSecret, publicUrl } = services.config;
    const body: FolderLinksResponse = {
      links: await listFolderLinks(services.sql, sessionSecret, publicUrl, state.folder.id),
    };
    return c.json(body);
  });

  /** → `FolderLink`: creates or rotates the link of a role (owners); shares a personal folder first. */
  app.put("/folders/:id/links", async (c) => {
    const services = c.get("services");
    const principal = await requirePrincipal(c);
    const me = principal.user.id;
    const folderId = c.req.param("id");
    const state = await requireFolderRole(services.sql, folderId, me);
    if (!state.isOwner(me)) throw new HttpError(403, "forbidden", "Only an owner can create folder links");
    const { role } = await readJson(c, createFolderLinkSchema);
    const rotated = await withLockedFolder(
      services,
      folderId,
      ownerCheck(me, "Creating folder links"),
      async (sql, locked) => {
        await ensureShared(sql, locked, me);
        const existed =
          (await sql`SELECT 1 FROM folder_links WHERE folder_id = ${folderId} AND role = ${role}`).length > 0;
        await upsertFolderLink(sql, folderId, role, me);
        return existed;
      },
    );
    if (rotated) closeFolderConnections(services, await docsInSubtree(services.sql, folderId));
    const { sessionSecret, publicUrl } = services.config;
    const body = (await getFolderLink(services.sql, sessionSecret, publicUrl, folderId, role)) as FolderLink;
    return c.json(body);
  });

  /** → `OkResponse`: revokes the link of a role (owners). */
  app.delete("/folders/:id/links/:role", async (c) => {
    const services = c.get("services");
    const principal = await requirePrincipal(c);
    const me = principal.user.id;
    const folderId = c.req.param("id");
    const state = await requireFolderRole(services.sql, folderId, me);
    if (!state.isOwner(me)) throw new HttpError(403, "forbidden", "Only an owner can revoke folder links");
    const role = folderLinkRoleSchema.safeParse(c.req.param("role"));
    if (!role.success) throw notFound("Link");
    const removed = await withLockedFolder(
      services,
      folderId,
      ownerCheck(me, "Revoking folder links"),
      (sql) => deleteFolderLink(sql, folderId, role.data),
    );
    if (!removed) throw notFound("Link");
    closeFolderConnections(services, await docsInSubtree(services.sql, folderId));
    const body: OkResponse = { ok: true };
    return c.json(body);
  });

  /** → `FolderLinkAccessResponse` + cookie: exchanges a folder link token for an access token. */
  app.post("/folder-links/access", async (c) => {
    const services = c.get("services");
    const key = `${clientIp(c)}|folder-link`;
    if (services.unlockLimiter.blocked(key))
      throw new HttpError(429, "rate-limited", "Too many attempts; try again in a minute");
    const { token } = await readJson(c, folderLinkAccessSchema);
    const link = await findLinkByToken(services.sql, services.config.sessionSecret, token.trim());
    const state = link ? await loadFolderState(services.sql, link.folder_id) : null;
    if (!link || !state) {
      services.unlockLimiter.hit(key);
      throw new HttpError(404, "not-found", "This folder link does not exist or was revoked");
    }
    const { token: accessToken, expiresAt } = signFolderAccessToken(services.config.sessionSecret, link);
    const secure = services.config.publicUrl.startsWith("https:");
    c.header("Set-Cookie", folderCookie(link.folder_id, link.role, accessToken, secure));
    const f = state.folder;
    const body: FolderLinkAccessResponse = {
      ok: true,
      accessToken,
      expiresAt: expiresAt.toISOString(),
      folder: { id: f.id, name: f.name, parentId: f.parentId },
      role: link.role,
    };
    return c.json(body);
  });

  /** → `FolderDocItem`: files a doc in the folder, or moves it there (`from`). */
  app.put("/folders/:id/docs/:docId", async (c) => {
    const services = c.get("services");
    const who = await accountCaller(c);
    const folderId = c.req.param("id");
    const docId = c.req.param("docId");
    if (!DOC_ID_RE.test(docId)) throw notFound();
    const req = await readJson(c, placeDocSchema);
    await placeDoc(services, { caller: who, docId, targetId: folderId, fromId: req.from });
    const state = await loadFolderState(services.sql, folderId);
    const at = state ? folderRoleAt(state, who) : null;
    if (!state || !at?.role) throw notFound("Folder");
    const view = await folderContentsView(services.sql, services.config.publicUrl, state, who, at);
    const item = view.docs.find((d) => d.id === docId);
    if (!item) throw notFound();
    return c.json(item);
  });

  /** → `OkResponse`: removes a doc from the folder (owners only, also for the doc's contributor). */
  app.delete("/folders/:id/docs/:docId", async (c) => {
    const services = c.get("services");
    const who = await accountCaller(c);
    const docId = c.req.param("docId");
    if (!DOC_ID_RE.test(docId)) throw notFound();
    const removed = await unplaceDoc(services, { caller: who, docId, folderId: c.req.param("id") });
    if (!removed) throw notFound("Document in that folder");
    const body: OkResponse = { ok: true };
    return c.json(body);
  });

  return app;
}
