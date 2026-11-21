/** `sharedoc share <doc> list | add | remove | mode | requests | approve | decline`. */
import {
  docRoleSchema,
  grantSchema,
  linkModeSchema,
  type DocAccessRequest,
  type DocMember,
  type DocMembersResponse,
  type DocMeta,
  type DocRole,
  type GrantResponse,
} from "@sharedoc/shared";
import { accessHeaders, CliError, docPath, resolveDoc, type DocTarget, type GlobalOptions } from "./api.ts";
import { accountRequest, requireLogin } from "./account.ts";
import { out, printJson, relativeTime } from "./output.ts";

export const SHARE_ACTIONS = ["list", "add", "remove", "mode", "requests", "approve", "decline"] as const;
export type ShareAction = (typeof SHARE_ACTIONS)[number];

export interface ShareOptions extends GlobalOptions {
  role?: string;
}

const NEEDS_TARGET: Record<ShareAction, string | null> = {
  list: null,
  add: "<email>",
  remove: "<email>",
  mode: "link|restricted",
  requests: null,
  approve: "<email>",
  decline: "<email>",
};

function parseRole(role: string | undefined): DocRole {
  const r = docRoleSchema.safeParse(role ?? "viewer");
  if (!r.success) throw new CliError(`--role must be viewer, editor or owner`, "invalid-request");
  return r.data;
}

const sameEmail = (a: string | null | undefined, b: string): boolean =>
  !!a && a.trim().toLowerCase() === b.trim().toLowerCase();

function memberLabel(m: DocMember): string {
  return `${m.user.name}${m.user.email ? ` <${m.user.email}>` : ""}`;
}

function requestLabel(r: DocAccessRequest): string {
  return `${r.user.name}${r.user.email ? ` <${r.user.email}>` : ""}${r.user.email && !r.user.emailVerified ? " (email not verified)" : ""}`;
}

function roleText(role: DocMember["role"]): string {
  return role === "token" ? "edit token" : role;
}

async function members(t: DocTarget): Promise<DocMembersResponse> {
  return accountRequest<DocMembersResponse>(t.apiUrl, "GET", docPath(t.id, "/members"), {
    headers: await accessHeaders(t),
  });
}

function findRequest(res: DocMembersResponse, who: string): DocAccessRequest {
  const r = res.requests.find((x) => sameEmail(x.user.email, who) || x.user.id === who);
  if (!r) {
    throw new CliError(
      `no pending access request from ${who}`,
      "not-found",
      "see pending requests with `sharedoc share <doc> requests` (owners only)",
    );
  }
  return r;
}

export async function shareCommand(
  ref: string,
  action: ShareAction,
  target: string | undefined,
  opts: ShareOptions,
): Promise<number> {
  const needed = NEEDS_TARGET[action];
  if (needed && !target) throw new CliError(`share ${action} needs ${needed}`, "invalid-usage");
  if (!needed && target) throw new CliError(`share ${action} takes no further argument`, "invalid-usage");
  if (opts.role !== undefined && action !== "add" && action !== "approve")
    throw new CliError("--role only applies to share add and share approve", "invalid-usage");
  const t = resolveDoc(ref, opts);
  await requireLogin(t.apiUrl);
  const json = !!opts.json;
  const who = target ?? "";

  switch (action) {
    case "list": {
      const res = await members(t);
      if (json) {
        printJson({ ok: true, id: t.id, ...res });
        return 0;
      }
      out(
        `${t.id}: ${res.linkMode === "restricted" ? "restricted (only people below, and the edit link)" : "anyone with the link"} · your role: ${res.role}`,
      );
      for (const m of res.members) out(`  ${roleText(m.role).padEnd(10)} ${memberLabel(m)}`);
      for (const i of res.invites)
        out(`  ${i.role.padEnd(10)} ${i.email}  (pending: applies at their first login)`);
      if (res.requests.length)
        out(
          `${res.requests.length} pending access request${res.requests.length === 1 ? "" : "s"}: sharedoc share ${t.id} requests`,
        );
      return 0;
    }
    case "requests": {
      const res = await members(t);
      if (json) {
        printJson({ ok: true, id: t.id, requests: res.requests });
        return 0;
      }
      if (!res.requests.length) {
        out(`No pending access requests on ${t.id}.`);
        return 0;
      }
      for (const r of res.requests) out(`  ${requestLabel(r)}  asked ${relativeTime(r.createdAt)}`);
      out(`Approve: sharedoc share ${t.id} approve <email> [--role viewer|editor|owner]`);
      out(`Decline: sharedoc share ${t.id} decline <email>`);
      return 0;
    }
    case "add": {
      const role = parseRole(opts.role);
      const body = { email: who.trim(), role };
      if (!grantSchema.safeParse(body).success)
        throw new CliError(`not an email address: ${who}`, "invalid-request");
      const res = await accountRequest<GrantResponse>(t.apiUrl, "PUT", docPath(t.id, "/members"), {
        body,
        headers: await accessHeaders(t),
      });
      if (json) printJson({ id: t.id, ...res });
      else if (res.status === "granted")
        out(`${memberLabel(res.member)} is now ${res.member.role} of ${t.id}.`);
      else
        out(
          `Invited ${res.invite.email} as ${res.invite.role}: applies when they first log in with that email. sharedoc sends no mail; pass them the link.`,
        );
      return 0;
    }
    case "approve": {
      const role = parseRole(opts.role);
      const res = await members(t);
      const r = findRequest(res, who);
      const grant = await accountRequest<GrantResponse>(t.apiUrl, "PUT", docPath(t.id, "/members"), {
        body: { userId: r.user.id, role },
        headers: await accessHeaders(t),
      });
      if (json) printJson({ id: t.id, ...grant });
      else out(`Approved ${requestLabel(r)} as ${role} of ${t.id}.`);
      return 0;
    }
    case "decline": {
      const res = await members(t);
      const r = findRequest(res, who);
      await accountRequest(
        t.apiUrl,
        "DELETE",
        docPath(t.id, `/access-requests/${encodeURIComponent(r.user.id)}`),
        {
          headers: await accessHeaders(t),
        },
      );
      if (json) printJson({ ok: true, id: t.id, declined: r.user });
      else out(`Declined the access request of ${requestLabel(r)}.`);
      return 0;
    }
    case "remove": {
      const res = await members(t);
      const member = res.members.find((m) => sameEmail(m.user.email, who) || m.user.id === who);
      if (member) {
        await accountRequest(
          t.apiUrl,
          "DELETE",
          docPath(t.id, `/members/${encodeURIComponent(member.user.id)}`),
          {
            headers: await accessHeaders(t),
          },
        );
        if (json) printJson({ ok: true, id: t.id, removed: "member", user: member.user });
        else out(`Removed ${memberLabel(member)} from ${t.id}.`);
        return 0;
      }
      const invite = res.invites.find((i) => sameEmail(i.email, who));
      if (invite) {
        await accountRequest(
          t.apiUrl,
          "DELETE",
          docPath(t.id, `/invites/${encodeURIComponent(invite.email)}`),
          {
            headers: await accessHeaders(t),
          },
        );
        if (json) printJson({ ok: true, id: t.id, removed: "invite", email: invite.email });
        else out(`Removed the pending invite for ${invite.email}.`);
        return 0;
      }
      throw new CliError(
        `${who} is neither a member nor invited to ${t.id}`,
        "not-found",
        `see who has access with \`sharedoc share ${t.id} list\` (emails are shown to owners only)`,
      );
    }
    case "mode": {
      const mode = linkModeSchema.safeParse(who);
      if (!mode.success) throw new CliError("share mode takes link or restricted", "invalid-usage");
      const meta = await accountRequest<DocMeta>(t.apiUrl, "PATCH", docPath(t.id), {
        body: { linkMode: mode.data },
        headers: await accessHeaders(t),
      });
      if (json) {
        printJson({ ok: true, id: t.id, linkMode: mode.data, doc: meta });
        return 0;
      }
      if (mode.data === "restricted") {
        out(
          `${t.id} is now restricted: only people you add (sharedoc share ${t.id} add <email>) can open it.`,
        );
        out(
          "Any password was removed. The edit link still opens it (with editor rights): share that only with editors.",
        );
      } else out(`${t.id} is now open to anyone with the link.`);
      return 0;
    }
  }
}
