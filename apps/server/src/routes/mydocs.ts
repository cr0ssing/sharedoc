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
import { createFolder, deleteFolder, listDocs, lockFolders } from "../doclist.ts";
import { getDoc } from "../docs.ts";
import { HttpError, fromZod, notFound } from "../errors.ts";
import {
  folderNodeFor,
  folderRoleAt,
  folderTreeFor,
  loadFolderStates,
  userFolders,
  type FolderCaller,
} from "../folderContents.ts";
import { folderCredentials } from "../folderLinks.ts";
import {
  atLeast,
  createSubfolder,
  deleteFolderAt,
  placeDoc,
  unplaceDoc,
  updateFolderAt,
} from "../folderOps.ts";
import { loadFolderState } from "../folderSharing.ts";
import {
  accessRequestOf,
  readJson,
  requireAuthEnabled,
  requirePrincipal,
  type AppContext,
  type AppEnv,
} from "../http.ts";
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

  /** The caller as folder operations see them: the account and any folder links the request carries. */
  const folderCaller = async (c: AppContext, userId: string): Promise<FolderCaller & { userId: string }> => {
    const services = c.get("services");
    return {
      userId,
      creds: await folderCredentials(services.sql, services.config.sessionSecret, accessRequestOf(c)),
    };
  };

  /** The doc as the caller's list shows it; `creds`: folder links of the request count for placements. */
  const listItem = async (
    c: AppContext,
    userId: string,
    docId: string,
    creds: FolderCaller["creds"] = [],
  ): Promise<DocListItem | null> => {
    const services = c.get("services");
    const [item] = await listDocs(services.sql, services.config.publicUrl, userId, {
      list: "mine",
      docId,
      creds,
    });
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
    const folders = await userFolders(services.sql, principal.user.id);
    if (list === "mine" && folder !== undefined) {
      if (folder === "root") folderId = null;
      else if (folders.has(folder)) folderId = folder;
      else throw notFound("Folder");
    }
    const docs = await listDocs(services.sql, services.config.publicUrl, principal.user.id, {
      list,
      folderId,
      folders,
    });
    const body: DocListResponse = { list, folder: folder ?? null, docs };
    return c.json(body);
  });

  /**
   * → `DocListItem`: file into a folder (personal or workspace), move between and out of workspace
   * folders (`fromFolderId`), pin into My docs, unpin back to Recent.
   */
  app.patch("/me/docs/:id", async (c) => {
    const services = c.get("services");
    const principal = await requirePrincipal(c);
    const userId = principal.user.id;
    const docId = c.req.param("id");
    const req = await readJson(c, docListPatchSchema);
    if (!DOC_ID_RE.test(docId)) throw notFound();
    // A logged-in folder link holder organises docs filed in the folders their links reach.
    const caller = await folderCaller(c, userId);
    const item = await listItem(c, userId, docId, caller.creds);
    if (!item) throw notFound();
    const member = item.role !== null;
    let personalFiling = req.folderId !== undefined;
    if (req.folderId !== undefined) {
      const folders = await userFolders(services.sql, userId);
      const target = req.folderId;
      // A workspace folder of the caller's tree, or one a (logged-in) folder link reaches.
      const targetState =
        target !== null && !folders.has(target) ? await loadFolderState(services.sql, target) : null;
      const workspaceId =
        target === null ? null : (folders.get(target)?.workspaceId ?? targetState?.workspaceId ?? null);
      if (target !== null && workspaceId !== null) {
        let from = req.fromFolderId;
        if (from === undefined) {
          // Moved within the workspace: from the one folder there that files it and the caller organises
          // (as a member, or through a folder link).
          const states = await loadFolderStates(
            services.sql,
            (item.placements ?? []).map((p) => p.folderId),
          );
          const candidates = (item.placements ?? []).filter((p) => {
            const st = states.get(p.folderId);
            return (
              p.folderId !== target &&
              st?.workspaceId === workspaceId &&
              atLeast(folderRoleAt(st, caller).role, "editor")
            );
          });
          if (candidates.length === 1) from = candidates[0]!.folderId;
        }
        await placeDoc(services, { caller, docId, targetId: target, fromId: from });
        personalFiling = false;
      } else {
        if (target !== null && !folders.has(target)) throw notFound("Folder");
        if (req.fromFolderId !== undefined) {
          const removed = await unplaceDoc(services, {
            caller,
            docId,
            folderId: req.fromFolderId,
            requireOwn: true,
          });
          if (!removed) throw notFound("Document in that folder");
        }
      }
    }
    if (personalFiling && req.folderId !== undefined) {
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
    const updated = await listItem(c, userId, docId, caller.creds);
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
    // Listed only because a workspace folder files it: removing the entry would change nothing there.
    // A personal entry of the caller's (pinned, or filed in one of their folders) can still go.
    const [item] = await listDocs(services.sql, services.config.publicUrl, userId, { list: "mine", docId });
    const personal = await services.sql`
      SELECT 1 FROM user_docs WHERE user_id = ${userId} AND doc_id = ${docId}
        AND (pinned OR folder_id IS NOT NULL)`;
    if (item?.placements?.length && item.role === null && personal.length === 0)
      throw new HttpError(
        409,
        "conflict",
        "This doc is in your list because a shared folder files it: an owner of the folder can remove it from there",
      );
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
    const body: FolderTreeResponse = {
      folders: await folderTreeFor(c.get("services").sql, principal.user.id),
    };
    return c.json(body);
  });

  /** → `FolderNode` (201) */
  app.post("/me/folders", async (c) => {
    const services = c.get("services");
    const principal = await requirePrincipal(c);
    const req = await readJson(c, createFolderSchema);
    const userId = principal.user.id;
    const parentId = req.parentId ?? null;
    const id =
      parentId === null
        ? (
            await services.sql.begin(async (tx) => {
              const sql = tx as unknown as Sql;
              await lockFolders(sql, userId);
              return createFolder(sql, userId, req.name, null);
            })
          ).id
        : await createSubfolder(services, await folderCaller(c, userId), req.name, parentId);
    return c.json(await nodeFor(c, userId, id), 201);
  });

  /** The folder node as the caller sees it (a link holder outside the tree: the node alone). */
  const nodeFor = async (c: AppContext, userId: string, id: string) => {
    const services = c.get("services");
    const node = await folderNodeFor(services.sql, userId, id);
    if (node) return node;
    const state = await loadFolderState(services.sql, id);
    if (!state) throw notFound("Folder");
    const f = state.folder;
    return {
      id: f.id,
      name: f.name,
      parentId: f.parentId,
      docCount: 0,
      shared: f.sharedAt !== null,
      workspaceId: state.workspaceId,
      children: [],
    };
  };

  /** → `FolderNode`: rename and/or move. */
  app.patch("/me/folders/:id", async (c) => {
    const services = c.get("services");
    const principal = await requirePrincipal(c);
    const req = await readJson(c, updateFolderSchema);
    const userId = principal.user.id;
    const id = c.req.param("id");
    await updateFolderAt(services, await folderCaller(c, userId), id, {
      name: req.name,
      parentId: req.parentId,
    });
    return c.json(await nodeFor(c, userId, id));
  });

  /** → `DeleteFolderResponse`: subfolders and docs move to the parent. */
  app.delete("/me/folders/:id", async (c) => {
    const services = c.get("services");
    const principal = await requirePrincipal(c);
    const userId = principal.user.id;
    const id = c.req.param("id");
    await deleteFolderAt(services, await folderCaller(c, userId), id, deleteFolder);
    const body: DeleteFolderResponse = { ok: true, id, deleted: true };
    return c.json(body);
  });

  return app;
}
