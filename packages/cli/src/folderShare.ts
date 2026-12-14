/** `sharedoc folders share <folder> list | add | remove | leave`: accounts with a role on a folder. */
import {
  docRoleSchema,
  folderGrantSchema,
  splitFolderPath,
  type FolderGrantResponse,
  type FolderMember,
  type FolderMembersResponse,
  type FolderRole,
  type Me,
} from "@sharedoc/shared";
import { ApiFailure, CliError, resolveApiUrl, type GlobalOptions } from "./api.ts";
import { accountRequest, requireLogin } from "./account.ts";
import { cleanFolderPath, folderPaths, folderTree, lookupFolder } from "./library.ts";
import { out, printJson } from "./output.ts";

export const FOLDER_SHARE_ACTIONS = ["list", "add", "remove", "leave"] as const;
export type FolderShareAction = (typeof FOLDER_SHARE_ACTIONS)[number];

export interface FolderShareOptions extends GlobalOptions {
  role?: string;
}

const WHO = "<email|user-id>";
const NEEDS_TARGET: Record<FolderShareAction, string | null> = {
  list: null,
  add: WHO,
  remove: WHO,
  leave: null,
};

/** A folder id as the server makes them; a path with `/` or other characters never is one. */
const FOLDER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const isEmail = (who: string): boolean => who.includes("@");
const sameEmail = (a: string | null | undefined, b: string): boolean =>
  !!a && a.trim().toLowerCase() === b.trim().toLowerCase();

function parseRole(role: string | undefined): FolderRole {
  const r = docRoleSchema.safeParse(role ?? "viewer");
  if (!r.success) throw new CliError("--role must be viewer, editor or owner", "invalid-usage");
  return r.data;
}

const membersPath = (id: string, rest = "") => `/api/folders/${encodeURIComponent(id)}${rest}`;

function memberLabel(m: FolderMember): string {
  return `${m.user.name}${m.user.email ? ` <${m.user.email}>` : ""}`;
}

/** `editor` / `owner (inherited from clients)` / `viewer, editor inherited from clients`. */
function roleText(m: FolderMember): string {
  if (!m.inherited) return m.role;
  const from = m.inheritedFrom ? ` from ${m.inheritedFrom.name}` : "";
  if (!m.direct) return `${m.role} (inherited${from})`;
  return `${m.role} (here: ${m.direct}; ${m.inherited} inherited${from})`;
}

/**
 * The folder `ref` names: a path of your folder tree (clients/acme), else a folder id (folders shared
 * with you are not in your tree; their id comes from whoever shared them or from `--json` output).
 */
async function resolveTarget(
  apiUrl: string,
  ref: string,
): Promise<{ id: string; label: string; members: FolderMembersResponse }> {
  if (!splitFolderPath(ref).length) throw new CliError("the top level cannot be shared", "invalid-request");
  // The shared resolver: a path naming several folders fails as ambiguous instead of picking one.
  const tree = await folderTree(apiUrl);
  const found = lookupFolder(tree, ref);
  const byId = !!found && found.id === ref.trim() && splitFolderPath(ref).join("/") !== found.name;
  const notFound = () =>
    new CliError(
      `no folder ${cleanFolderPath(ref)} in your doc list, and no folder with that id you have a role on`,
      "not-found",
      "see your folders with `sharedoc folders list`; a folder shared with you is named by its id",
    );
  const id = found?.id ?? (FOLDER_ID_RE.test(ref.trim()) ? ref.trim() : null);
  if (!id) throw notFound();
  try {
    const members = await accountRequest<FolderMembersResponse>(apiUrl, "GET", membersPath(id, "/members"));
    const label = found && !byId ? cleanFolderPath(ref) : (folderPaths(tree).get(id) ?? members.folder.name);
    return { id, label, members };
  } catch (err) {
    if (!found && err instanceof ApiFailure && err.body.status === 404) throw notFound();
    throw err;
  }
}

export async function folderShareCommand(
  ref: string,
  action: FolderShareAction,
  target: string | undefined,
  opts: FolderShareOptions,
): Promise<number> {
  const needed = NEEDS_TARGET[action];
  if (needed && !target) throw new CliError(`folders share ${action} needs ${needed}`, "invalid-usage");
  if (!needed && target)
    throw new CliError(`folders share ${action} takes no further argument`, "invalid-usage");
  if (opts.role !== undefined && action !== "add")
    throw new CliError("--role only applies to folders share add", "invalid-usage");
  const { apiUrl } = resolveApiUrl(opts);
  await requireLogin(apiUrl);
  const json = !!opts.json;
  const who = target?.trim() ?? "";
  const { id, label, members: res } = await resolveTarget(apiUrl, ref);

  switch (action) {
    case "list": {
      if (json) {
        printJson({ ok: true, id, ...res });
        return 0;
      }
      out(
        `${label} [${id}]: ${res.shared ? "shared" : "personal (only you)"} · your role: ${res.role}` +
          " · roles carry over to subfolders",
      );
      for (const m of res.members) out(`  ${roleText(m).padEnd(10)} ${memberLabel(m)}  [${m.user.id}]`);
      for (const i of res.invites)
        out(`  ${i.role.padEnd(10)} ${i.email}  (pending: applies at their first login)`);
      if (res.role !== "owner") out("Only owners see emails and invites, and add or remove people.");
      return 0;
    }
    case "add": {
      const role = parseRole(opts.role);
      let body: { email: string; role: FolderRole } | { userId: string; role: FolderRole };
      if (isEmail(who)) {
        body = { email: who, role };
        if (!folderGrantSchema.safeParse(body).success)
          throw new CliError(`not an email address: ${who}`, "invalid-request");
      } else {
        // By user id: change the role of someone who already has one here. New people by email.
        if (!res.members.some((m) => m.user.id === who))
          throw new CliError(
            `not an email address, nor the user id of a member of ${label}: ${who}`,
            "invalid-request",
            "add new people by email; user ids (from `folders share <folder> list`) select existing members",
          );
        body = { userId: who, role };
      }
      const grant = await accountRequest<FolderGrantResponse>(apiUrl, "PUT", membersPath(id, "/members"), {
        body,
      });
      if (json) printJson({ id, ...grant });
      else if (grant.status === "granted")
        out(`${memberLabel(grant.member)} is now ${roleText(grant.member)} of ${label}.`);
      else
        out(
          `Invited ${grant.invite.email} as ${grant.invite.role} of ${label}: applies when they first log in with that email. sharedoc sends no mail.`,
        );
      return 0;
    }
    case "remove": {
      // A user id selects a member exactly; an email must name exactly one member or pending invite.
      const byId = !isEmail(who);
      const matches = res.members.filter((m) => (byId ? m.user.id === who : sameEmail(m.user.email, who)));
      const invite = byId ? undefined : res.invites.find((i) => sameEmail(i.email, who));
      if (matches.length + (invite ? 1 : 0) > 1)
        throw new CliError(
          `${who} matches several entries of ${label}: ${[
            ...matches.map((m) => `${m.role} ${m.user.name} [${m.user.id}]`),
            ...(invite ? [`the pending invite for ${invite.email}`] : []),
          ].join(", ")}`,
          "ambiguous",
          "pass the user id instead of the email",
        );
      const member = matches[0];
      if (member) {
        if (!member.direct)
          throw new CliError(
            `${memberLabel(member)} has no role stored on ${label}: it is inherited${member.inheritedFrom ? ` from ${member.inheritedFrom.name}` : " from a parent folder"}`,
            "inherited",
            "remove them on the folder the role comes from",
          );
        await accountRequest(
          apiUrl,
          "DELETE",
          membersPath(id, `/members/${encodeURIComponent(member.user.id)}`),
        );
        if (json) printJson({ ok: true, id, removed: "member", user: member.user });
        else
          out(
            `Removed ${memberLabel(member)} from ${label}.${member.inherited ? ` They keep ${member.inherited} inherited${member.inheritedFrom ? ` from ${member.inheritedFrom.name}` : ""}.` : ""}`,
          );
        return 0;
      }
      if (invite) {
        await accountRequest(
          apiUrl,
          "DELETE",
          membersPath(id, `/invites/${encodeURIComponent(invite.email)}`),
        );
        if (json) printJson({ ok: true, id, removed: "invite", email: invite.email });
        else out(`Removed the pending invite for ${invite.email}.`);
        return 0;
      }
      throw new CliError(
        `${who} is neither a member of nor invited to ${label}`,
        "not-found",
        `see who has access with \`sharedoc folders share ${ref} list\` (emails are shown to owners only)`,
      );
    }
    case "leave": {
      const me = await accountRequest<Me>(apiUrl, "GET", "/api/me");
      const mine = res.members.find((m) => m.user.id === me.id);
      if (!mine?.direct)
        throw new CliError(
          `you have no role stored on ${label}${mine?.inherited ? `: yours is inherited${mine.inheritedFrom ? ` from ${mine.inheritedFrom.name}` : " from a parent folder"}` : ""}`,
          "inherited",
          "leave the folder your role comes from",
        );
      await accountRequest(apiUrl, "DELETE", membersPath(id, `/members/${encodeURIComponent(me.id)}`));
      if (json) printJson({ ok: true, id, left: true });
      else out(`You left ${label}.`);
      return 0;
    }
  }
}
