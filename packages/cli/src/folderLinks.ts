/**
 * Shared folders beyond membership: `folders links` (owners: viewer / editor links), `folders open`
 * (a folder's contents, for members and folder link holders, also without login) and `folders unfile`
 * (owners: take a doc out of a shared folder).
 */
import {
  HEADERS,
  type FolderContentsResponse,
  type FolderLink,
  type FolderLinkRole,
  type FolderLinksResponse,
} from "@sharedoc/shared";
import {
  ApiFailure,
  bearerFor,
  CliError,
  folderAccessFor,
  normalizeApiUrl,
  parseFolderLink,
  redactFolderLink,
  request,
  resolveApiUrl,
  resolveDoc,
  type GlobalOptions,
} from "./api.ts";
import { accountRequest, requireLogin } from "./account.ts";
import { locateFolder } from "./library.ts";
import { out, printJson, relativeTime } from "./output.ts";

export const FOLDER_LINK_ACTIONS = ["list", "create", "rotate", "revoke"] as const;
export type FolderLinkAction = (typeof FOLDER_LINK_ACTIONS)[number];

const folderPath = (id: string, rest = "") => `/api/folders/${encodeURIComponent(id)}${rest}`;

function parseLinkRole(role: string | undefined, action: FolderLinkAction): FolderLinkRole | null {
  if (role === undefined) {
    if (action === "list") return null;
    throw new CliError(`folders links ${action} needs --role viewer|editor`, "invalid-usage");
  }
  if (role !== "viewer" && role !== "editor")
    throw new CliError("--role must be viewer or editor (links never carry the owner role)", "invalid-usage");
  if (action === "list") throw new CliError("--role does not apply to folders links list", "invalid-usage");
  return role;
}

/** A folder by path or id (the shared resolver: never picks one of several same-named folders). */
async function resolveOwnFolder(apiUrl: string, ref: string): Promise<{ id: string; label: string }> {
  const folder = await locateFolder(apiUrl, ref);
  if (!folder) throw new CliError("the top level is not a folder", "invalid-request");
  return { id: folder.node.id, label: folder.label };
}

function printLink(l: FolderLink): void {
  out(`  ${l.role.padEnd(7)} ${l.url}`);
  out(`          created ${relativeTime(l.createdAt)}${l.createdBy ? ` by ${l.createdBy.name}` : ""}`);
}

/** `sharedoc folders links <folder> [list|create|rotate|revoke] [--role viewer|editor]` (owners). */
export async function folderLinksCommand(
  ref: string,
  action: FolderLinkAction,
  opts: GlobalOptions & { role?: string },
): Promise<number> {
  const role = parseLinkRole(opts.role, action);
  const { apiUrl } = resolveApiUrl(opts);
  await requireLogin(apiUrl);
  const { id, label } = await resolveOwnFolder(apiUrl, ref);
  const json = !!opts.json;
  switch (action) {
    case "list": {
      const res = await accountRequest<FolderLinksResponse>(apiUrl, "GET", folderPath(id, "/links"));
      if (json) {
        printJson({ ok: true, id, ...res });
        return 0;
      }
      if (!res.links.length) {
        out(`${label} has no links. Create one with: sharedoc folders links ${ref} create --role viewer`);
        return 0;
      }
      out(`Links of ${label} (open it and every subfolder; anyone holding one has its role):`);
      for (const l of res.links) printLink(l);
      return 0;
    }
    case "create":
    case "rotate": {
      if (action === "create") {
        const existing = await accountRequest<FolderLinksResponse>(apiUrl, "GET", folderPath(id, "/links"));
        const cur = existing.links.find((l) => l.role === role);
        if (cur) {
          if (json) printJson({ ok: true, id, created: false, link: cur });
          else {
            out(`${label} already has a ${role} link (rotate replaces it):`);
            printLink(cur);
          }
          return 0;
        }
      }
      const link = await accountRequest<FolderLink>(apiUrl, "PUT", folderPath(id, "/links"), {
        body: { role },
      });
      if (json) printJson({ ok: true, id, created: action === "create", rotated: action === "rotate", link });
      else {
        out(
          action === "rotate"
            ? `New ${role} link for ${label} (the old one stopped working):`
            : `Created a ${role} link for ${label}:`,
        );
        printLink(link);
        out(
          role === "editor"
            ? "Holders can read, comment on and edit its docs without login; uploading and organising need a login."
            : "Holders can read and comment on its docs without login.",
        );
      }
      return 0;
    }
    case "revoke": {
      await accountRequest(apiUrl, "DELETE", folderPath(id, `/links/${role}`));
      if (json) printJson({ ok: true, id, revoked: role });
      else out(`Revoked the ${role} link of ${label}: it stopped working everywhere.`);
      return 0;
    }
  }
}

/**
 * `sharedoc folders open <folder|folder-link>`: the folder's subfolders and docs. A folder link URL works
 * without login (its token goes only to its own server); a path or id of your tree needs a login, a bare
 * id also works with --folder-link.
 */
export async function folderOpenCommand(ref: string, opts: GlobalOptions): Promise<number> {
  const link = parseFolderLink(ref);
  let apiUrl: string;
  let id: string;
  const headers: Record<string, string> = {};
  if (link?.folderId) {
    apiUrl = opts.apiUrl ? normalizeApiUrl(opts.apiUrl) : link.base!;
    if (link.base && apiUrl !== link.base)
      throw new CliError(
        `the folder link is for ${link.base}, but the API URL is ${apiUrl}`,
        "invalid-usage",
        "drop --api-url to use the link's server",
      );
    id = link.folderId;
    headers[HEADERS.folderAccess] = link.token;
  } else if (link) {
    throw new CliError(
      "a bare folder link token does not say which folder: pass the whole link (…/f/<id>#sdf_…)",
      "invalid-usage",
    );
  } else {
    ({ apiUrl } = resolveApiUrl(opts));
    // With --folder-link, its folder and subfolders (by id or by a path starting with its name) open
    // without login; your own folders need one.
    if (!folderAccessFor(apiUrl) || bearerFor(apiUrl)) await requireLogin(apiUrl);
    ({ id } = await resolveOwnFolder(apiUrl, ref));
  }
  let res: FolderContentsResponse;
  try {
    res = await request<FolderContentsResponse>(apiUrl, "GET", folderPath(id, "/contents"), { headers });
  } catch (err) {
    if (err instanceof ApiFailure && err.body.status === 404)
      throw new CliError(
        link
          ? `the folder link ${redactFolderLink(ref)} does not work (revoked, replaced or unknown)`
          : `no access to folder ${ref}`,
        "not-found",
        link ? "ask an owner of the folder for the current link" : undefined,
      );
    throw err;
  }
  if (opts.json) {
    printJson({ ok: true, apiUrl, ...res });
    return 0;
  }
  const trail = [...res.path.map((p) => p.name), res.folder.name].join(" / ");
  out(
    `${trail}  [${res.folder.id}] · your role: ${res.role}${res.via === "link" ? " (through a link)" : ""}`,
  );
  if (res.via === "link")
    out(
      res.role === "editor"
        ? "With the link: read, comment on and update these docs (pass --folder-link to other commands). Uploading and organising need a login."
        : "With the link: read and comment on these docs (pass --folder-link to other commands).",
    );
  out("");
  for (const f of res.folders)
    out(`${f.name}/  (${f.docCount} doc${f.docCount === 1 ? "" : "s"})  [${f.id}]`);
  for (const d of res.docs) {
    if (d.unavailable) {
      out(
        `${d.id}  (unavailable: ${d.addedBy ? `${d.addedBy.name}, who filed it,` : "whoever filed it"} no longer shares it)`,
      );
      continue;
    }
    out(`${d.id}  ${d.title || "(untitled)"}`);
    out(`  ${d.url}`);
    out(
      `  ${[
        d.role,
        d.linkMode === "restricted" ? "restricted" : "anyone with the link",
        `v${d.version}`,
        `${d.openThreads} open thread${d.openThreads === 1 ? "" : "s"}`,
        d.addedBy ? `filed by ${d.addedBy.name}` : null,
      ]
        .filter(Boolean)
        .join(" · ")}`,
    );
  }
  if (!res.folders.length && !res.docs.length) out("(empty)");
  return 0;
}

/** `sharedoc folders unfile <folder> <doc>`: take a doc out of a shared folder (owners of the folder). */
export async function folderUnfileCommand(ref: string, docRef: string, opts: GlobalOptions): Promise<number> {
  const t = resolveDoc(docRef, opts);
  await requireLogin(t.apiUrl);
  const { id, label } = await resolveOwnFolder(t.apiUrl, ref);
  await accountRequest(t.apiUrl, "DELETE", folderPath(id, `/docs/${encodeURIComponent(t.id)}`));
  if (opts.json) printJson({ ok: true, id: t.id, folderId: id, removed: true });
  else out(`Removed ${t.id} from ${label}. The doc itself stays with its owners.`);
  return 0;
}
