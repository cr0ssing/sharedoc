/**
 * The caller's doc list and folders (docs/concept-accounts.md, "Doc list, recent, folders"):
 * `/api/me/docs…` and `/api/me/folders…`. Login-only: every route answers 404 while login is off.
 */
import { Hono } from "hono";
import {
  DOC_ROLE_RANK,
  createFolderSchema,
  docListPatchSchema,
  docListQuerySchema,
  importDocsSchema,
  updateFolderSchema,
  type DeleteFolderResponse,
  type DocListItem,
  type DocListResponse,
  type FolderTreeResponse,
  type ImportDocsResponse,
  type MemberRole,
  type RemoveFromListResponse,
} from "@sharedoc/shared";
import { isOwner } from "../access.ts";
import type { Sql } from "../db.ts";
import {
  createFolder,
  deleteFolder,
  folderNode,
  folderTree,
  getFolder,
  listDocs,
  lockFolders,
  updateFolder,
} from "../doclist.ts";
import { getDoc } from "../docs.ts";
import { fromZod, notFound } from "../errors.ts";
import { readJson, requireAuthEnabled, requirePrincipal, type AppContext, type AppEnv } from "../http.ts";
import { DOC_ID_RE } from "../ids.ts";
import { memberRank, recordTokenGrant } from "../roles.ts";
import { removeMember } from "../sharing.ts";

export function myDocsRoutes() {
  const app = new Hono<AppEnv>();

  for (const path of ["/me/docs", "/me/docs/*", "/me/folders", "/me/folders/*"]) {
    app.use(path, async (c, next) => {
      requireAuthEnabled(c);
      await next();
    });
  }

  const listItem = async (c: AppContext, userId: string, docId: string): Promise<DocListItem | null> => {
    const services = c.get("services");
    const [item] = await listDocs(services.sql, services.config.publicUrl, userId, { list: "mine", docId });
    return item ?? null;
  };

  /** → `DocListResponse` */
  app.get("/me/docs", async (c) => {
    const services = c.get("services");
    const principal = await requirePrincipal(c);
    const parsed = docListQuerySchema.safeParse({ list: c.req.query("list"), folder: c.req.query("folder") });
    if (!parsed.success) throw fromZod(parsed.error);
    const { list, folder } = parsed.data;
    let folderId: string | null | undefined;
    if (list === "mine" && folder !== undefined) {
      if (folder === "root") folderId = null;
      else if (await getFolder(services.sql, principal.user.id, folder)) folderId = folder;
      else throw notFound("Folder");
    }
    const docs = await listDocs(services.sql, services.config.publicUrl, principal.user.id, {
      list,
      folderId,
    });
    const body: DocListResponse = { list, folder: folder ?? null, docs };
    return c.json(body);
  });

  /** → `DocListItem`: file into a folder, pin into My docs, unpin back to Recent. */
  app.patch("/me/docs/:id", async (c) => {
    const services = c.get("services");
    const principal = await requirePrincipal(c);
    const userId = principal.user.id;
    const docId = c.req.param("id");
    const req = await readJson(c, docListPatchSchema);
    const item = DOC_ID_RE.test(docId) ? await listItem(c, userId, docId) : null;
    if (!item) throw notFound();
    if (
      req.folderId !== undefined &&
      req.folderId !== null &&
      !(await getFolder(services.sql, userId, req.folderId))
    )
      throw notFound("Folder");
    const member = item.role !== null;
    if (req.folderId !== undefined) {
      // Filing a Recent doc pins it (a folder only exists in My docs).
      const pin = !member && req.folderId !== null;
      await services.sql`
        INSERT INTO user_docs (user_id, doc_id, folder_id, pinned, listed)
        VALUES (${userId}, ${docId}, ${req.folderId}, ${pin}, ${pin ? "mine" : "recent"})
        ON CONFLICT (user_id, doc_id) DO UPDATE SET folder_id = EXCLUDED.folder_id,
          pinned = user_docs.pinned OR EXCLUDED.pinned,
          listed = CASE WHEN user_docs.pinned OR EXCLUDED.pinned THEN 'mine' ELSE 'recent' END`;
    }
    if (req.pinned === true) {
      await services.sql`
        INSERT INTO user_docs (user_id, doc_id, pinned, listed, last_opened_at)
        VALUES (${userId}, ${docId}, true, 'mine', NULL)
        ON CONFLICT (user_id, doc_id) DO UPDATE SET pinned = true, listed = 'mine'`;
    } else if (req.pinned === false) {
      // Back to Recent; a non-member's folder goes with the pin.
      await services.sql`
        UPDATE user_docs SET pinned = false, listed = 'recent',
          folder_id = CASE WHEN ${member} THEN folder_id ELSE NULL END
        WHERE user_id = ${userId} AND doc_id = ${docId}`;
    }
    const updated = await listItem(c, userId, docId);
    if (!updated) throw notFound();
    return c.json(updated);
  });

  /** → `RemoveFromListResponse`: removes the entry; for a membership that means leaving the doc. */
  app.delete("/me/docs/:id", async (c) => {
    const services = c.get("services");
    const principal = await requirePrincipal(c);
    const userId = principal.user.id;
    const docId = c.req.param("id");
    if (!DOC_ID_RE.test(docId)) throw notFound();
    const left = await removeMember(services, docId, userId);
    const rows =
      await services.sql`DELETE FROM user_docs WHERE user_id = ${userId} AND doc_id = ${docId} RETURNING doc_id`;
    if (!left && rows.length === 0) throw notFound();
    const body: RemoveFromListResponse = { ok: true, id: docId, left };
    return c.json(body);
  });

  /** → `ImportDocsResponse`: a `token` grant for every edit token that belongs to its doc. */
  app.post("/me/docs/import", async (c) => {
    const services = c.get("services");
    const principal = await requirePrincipal(c);
    const req = await readJson(c, importDocsSchema);
    const results: ImportDocsResponse["results"] = [];
    let imported = 0;
    for (const { id, editToken } of req.docs) {
      const doc = DOC_ID_RE.test(id) ? await getDoc(services.sql, id) : null;
      if (!doc) {
        results.push({ id, status: "not-found" });
        continue;
      }
      if (!isOwner(doc, editToken)) {
        results.push({ id, status: "invalid-token" });
        continue;
      }
      const cur = await services.sql<{ role: MemberRole }[]>`
        SELECT role FROM doc_members WHERE doc_id = ${id} AND user_id = ${principal.user.id}`;
      if (memberRank(cur[0]?.role ?? null) >= DOC_ROLE_RANK.editor) {
        results.push({ id, status: "already" });
        continue;
      }
      await recordTokenGrant(services.sql, id, principal.user.id);
      results.push({ id, status: "imported" });
      imported++;
    }
    const body: ImportDocsResponse = { ok: true, results, imported };
    return c.json(body);
  });

  /** → `FolderTreeResponse` */
  app.get("/me/folders", async (c) => {
    const principal = await requirePrincipal(c);
    const body: FolderTreeResponse = { folders: await folderTree(c.get("services").sql, principal.user.id) };
    return c.json(body);
  });

  /** → `FolderNode` (201) */
  app.post("/me/folders", async (c) => {
    const services = c.get("services");
    const principal = await requirePrincipal(c);
    const req = await readJson(c, createFolderSchema);
    const userId = principal.user.id;
    const row = await services.sql.begin(async (tx) => {
      const sql = tx as unknown as Sql;
      await lockFolders(sql, userId);
      return createFolder(sql, userId, req.name, req.parentId ?? null);
    });
    return c.json(await folderNode(services.sql, userId, row.id), 201);
  });

  /** → `FolderNode`: rename and/or move. */
  app.patch("/me/folders/:id", async (c) => {
    const services = c.get("services");
    const principal = await requirePrincipal(c);
    const req = await readJson(c, updateFolderSchema);
    const userId = principal.user.id;
    const id = c.req.param("id");
    await services.sql.begin(async (tx) => {
      const sql = tx as unknown as Sql;
      await lockFolders(sql, userId);
      await updateFolder(sql, userId, id, { name: req.name, parentId: req.parentId });
    });
    return c.json(await folderNode(services.sql, userId, id));
  });

  /** → `DeleteFolderResponse`: subfolders and docs move to the parent. */
  app.delete("/me/folders/:id", async (c) => {
    const services = c.get("services");
    const principal = await requirePrincipal(c);
    const userId = principal.user.id;
    const id = c.req.param("id");
    await services.sql.begin(async (tx) => {
      const sql = tx as unknown as Sql;
      await lockFolders(sql, userId);
      await deleteFolder(sql, userId, id);
    });
    const body: DeleteFolderResponse = { ok: true, id, deleted: true };
    return c.json(body);
  });

  return app;
}
