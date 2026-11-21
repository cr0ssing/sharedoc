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
import { CliError, docPath, resolveDoc, withAccess, type DocTarget, type GlobalOptions } from "./api.ts";
import { accountRequest, requireLogin } from "./account.ts";
import { out, printJson, relativeTime } from "./output.ts";

export const SHARE_ACTIONS = ["list", "add", "remove", "mode", "requests", "approve", "decline"] as const;
export type ShareAction = (typeof SHARE_ACTIONS)[number];

export interface ShareOptions extends GlobalOptions {
  role?: string;
}

const WHO = "<email|user-id>";

const NEEDS_TARGET: Record<ShareAction, string | null> = {
  list: null,
  add: WHO,
  remove: WHO,
  mode: "link|restricted",
  requests: null,
  approve: WHO,
  decline: WHO,
};

function parseRole(role: string | undefined): DocRole {
  const r = docRoleSchema.safeParse(role ?? "viewer");
  if (!r.success) throw new CliError(`--role must be viewer, editor or owner`, "invalid-request");
  return r.data;
}

/** An argument naming a person: an email address (contains `@`), else a user id. */
const isEmail = (who: string): boolean => who.includes("@");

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
  return withAccess(t, (headers) =>
    accountRequest<DocMembersResponse>(t.apiUrl, "GET", docPath(t.id, "/members"), { headers }),
  );
}

function ambiguous(who: string, candidates: string[], docId: string): CliError {
  return new CliError(
    `${who} matches ${candidates.length} people on ${docId}: ${candidates.join(", ")}`,
    "ambiguous",
    `pass the user id instead of the email (shown in brackets by \`sharedoc share ${docId} list\` and \`requests\`)`,
  );
}

/**
 * The pending request `who` names: a user id exactly, or an email that exactly one requester has
 * VERIFIED at their login provider. An unverified address proves nothing (anyone can show it), so it
 * never selects a requester; ambiguity is an error, never "the first one".
 */
function findRequest(res: DocMembersResponse, who: string, docId: string): DocAccessRequest {
  const listHint = `see pending requests and their user ids with \`sharedoc share ${docId} requests\` (owners only)`;
  if (!isEmail(who)) {
    const r = res.requests.find((x) => x.user.id === who);
    if (!r) throw new CliError(`no pending access request from user ${who}`, "not-found", listHint);
    return r;
  }
  const matches = res.requests.filter((x) => sameEmail(x.user.email, who));
  const verified = matches.filter((x) => x.user.emailVerified);
  if (verified.length === 1) return verified[0]!;
  if (verified.length > 1)
    throw ambiguous(
      who,
      verified.map((x) => `${x.user.name} [${x.user.id}]`),
      docId,
    );
  if (matches.length) {
    throw new CliError(
      `no pending access request from a verified ${who}: ${matches.length === 1 ? "the request showing it comes from an account" : `the ${matches.length} requests showing it come from accounts`} whose email is not verified (${matches.map((x) => `${x.user.name} [${x.user.id}]`).join(", ")})`,
      "email-not-verified",
      `an unverified email can be shown by anyone; if you know who it is, pass the user id: sharedoc share ${docId} approve <user-id>`,
    );
  }
  throw new CliError(`no pending access request from ${who}`, "not-found", listHint);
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
      for (const m of res.members) out(`  ${roleText(m.role).padEnd(10)} ${memberLabel(m)}  [${m.user.id}]`);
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
      for (const r of res.requests)
        out(`  ${requestLabel(r)}  [${r.user.id}]  asked ${relativeTime(r.createdAt)}`);
      out(`Approve: sharedoc share ${t.id} approve ${WHO} [--role viewer|editor|owner]`);
      out(`Decline: sharedoc share ${t.id} decline ${WHO}`);
      if (res.requests.some((r) => !r.user.emailVerified))
        out("Unverified emails can be shown by anyone: approve those by user id, if at all.");
      return 0;
    }
    case "add": {
      const role = parseRole(opts.role);
      let body: { email: string; role: DocRole } | { userId: string; role: DocRole };
      if (isEmail(who)) {
        body = { email: who.trim(), role };
        if (!grantSchema.safeParse(body).success)
          throw new CliError(`not an email address: ${who}`, "invalid-request");
      } else {
        // By user id: change the role of an existing member, or grant a pending requester. New people
        // are added by email.
        const res = await members(t);
        const known =
          res.members.some((m) => m.user.id === who) || res.requests.some((r) => r.user.id === who);
        if (!known)
          throw new CliError(
            `not an email address, nor the user id of a member or requester of ${t.id}: ${who}`,
            "invalid-request",
            "add new people by email; user ids (from `share list` / `share requests`) select existing members and requesters",
          );
        body = { userId: who, role };
      }
      const res = await withAccess(t, (headers) =>
        accountRequest<GrantResponse>(t.apiUrl, "PUT", docPath(t.id, "/members"), { body, headers }),
      );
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
      const r = findRequest(res, who, t.id);
      const grant = await withAccess(t, (headers) =>
        accountRequest<GrantResponse>(t.apiUrl, "PUT", docPath(t.id, "/members"), {
          body: { userId: r.user.id, role },
          headers,
        }),
      );
      if (json) printJson({ id: t.id, ...grant });
      else out(`Approved ${requestLabel(r)} as ${role} of ${t.id}.`);
      return 0;
    }
    case "decline": {
      const res = await members(t);
      const r = findRequest(res, who, t.id);
      await withAccess(t, (headers) =>
        accountRequest(
          t.apiUrl,
          "DELETE",
          docPath(t.id, `/access-requests/${encodeURIComponent(r.user.id)}`),
          {
            headers,
          },
        ),
      );
      if (json) printJson({ ok: true, id: t.id, declined: r.user });
      else out(`Declined the access request of ${requestLabel(r)}.`);
      return 0;
    }
    case "remove": {
      const res = await members(t);
      // A user id selects a member exactly; an email must name exactly one member or pending invite.
      const byId = !isEmail(who);
      const memberMatches = res.members.filter((m) =>
        byId ? m.user.id === who : sameEmail(m.user.email, who),
      );
      const invite = byId ? undefined : res.invites.find((i) => sameEmail(i.email, who));
      if (memberMatches.length + (invite ? 1 : 0) > 1)
        throw ambiguous(
          who,
          [
            ...memberMatches.map((m) => `${roleText(m.role)} ${m.user.name} [${m.user.id}]`),
            ...(invite ? [`the pending invite for ${invite.email}`] : []),
          ],
          t.id,
        );
      const member = memberMatches[0];
      if (member) {
        await withAccess(t, (headers) =>
          accountRequest(
            t.apiUrl,
            "DELETE",
            docPath(t.id, `/members/${encodeURIComponent(member.user.id)}`),
            {
              headers,
            },
          ),
        );
        if (json) printJson({ ok: true, id: t.id, removed: "member", user: member.user });
        else out(`Removed ${memberLabel(member)} from ${t.id}.`);
        return 0;
      }
      if (invite) {
        await withAccess(t, (headers) =>
          accountRequest(t.apiUrl, "DELETE", docPath(t.id, `/invites/${encodeURIComponent(invite.email)}`), {
            headers,
          }),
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
      const meta = await withAccess(t, (headers) =>
        accountRequest<DocMeta>(t.apiUrl, "PATCH", docPath(t.id), { body: { linkMode: mode.data }, headers }),
      );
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
