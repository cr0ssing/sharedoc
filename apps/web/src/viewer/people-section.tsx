import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { UserAvatar } from "@/components/user-avatar";
import { accountApi, errorMessage } from "@/lib/api";
import { ROLE_LABEL } from "@/lib/permissions";
import { settle, withBusy } from "@/lib/utils";
import {
  LIMITS,
  type DocAccessRequest,
  type DocInvite,
  type DocMember,
  type DocMembersResponse,
  type DocRole,
  type GrantRequest,
  type LinkMode,
  type Me,
} from "@sharedoc/shared";
import { ChevronDownIcon, LoaderCircleIcon, MailIcon, UserPlusIcon } from "lucide-react";
import { useEffect, useEffectEvent, useState } from "react";
import { toast } from "sonner";
import { isForbidden, ROLES, run, type GrantResult } from "./sharing";

/**
 * Who has access. Every load also tells the caller's own resolved role: when it differs from the role
 * the page was built with (they added themselves with a lower role, stepped down, left, or another
 * owner changed their role), `onAccessChange` reloads the doc so its controls match.
 */
function useMembers(docId: string, role: DocRole, onAccessChange: () => void) {
  const [data, setData] = useState<DocMembersResponse | null>(null);
  const [version, setVersion] = useState(0);
  const loaded = useEffectEvent((res: Awaited<ReturnType<typeof settle<DocMembersResponse>>>) => {
    if (res.ok) {
      setData(res.value);
      if (res.value.role !== role) onAccessChange();
    } else if (isForbidden(res.error))
      onAccessChange(); // no longer a member
    else toast.error("Could not load who has access", { description: errorMessage(res.error) });
  });
  useEffect(() => {
    let cancelled = false;
    void settle(accountApi.members(docId)).then((res) => {
      if (!cancelled) loaded(res);
    });
    return () => {
      cancelled = true;
    };
  }, [docId, version]);
  return { data, reload: () => setVersion((v) => v + 1) };
}

export function PeopleSection({
  docId,
  me,
  linkMode,
  role,
  onAccessChange,
}: {
  docId: string;
  me: Me;
  linkMode: LinkMode;
  /** The caller's role as the page knows it. */
  role: DocRole;
  /** The caller's own access changed: reload the doc's metadata. */
  onAccessChange: () => void;
}) {
  const { data, reload } = useMembers(docId, role, onAccessChange);
  const owners = data?.members.filter((m) => m.role === "owner").length ?? 0;
  return (
    <div className="grid grid-cols-1 gap-3" data-testid="people">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          People with access
        </h3>
        {linkMode === "link" && (
          <span className="text-xs text-muted-foreground">Also anyone with the link</span>
        )}
      </div>
      <AddPerson
        grant={(body) => accountApi.grant(docId, body)}
        onAdded={reload}
        inviteHint="No account uses this email yet. Send them the link: the access applies at their first login."
      />
      {data === null ? (
        <div className="grid gap-2">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      ) : (
        <>
          {data.requests.length > 0 && <Requests docId={docId} requests={data.requests} onChange={reload} />}
          <ul className="-mx-2 grid grid-cols-1" data-testid="member-list">
            {data.members.map((m) => (
              <MemberRow
                key={m.user.id}
                docId={docId}
                member={m}
                me={me}
                lastOwner={owners <= 1}
                onChange={reload}
              />
            ))}
            {data.invites.map((i) => (
              <InviteRow
                key={i.email}
                invite={i}
                grant={(body) => accountApi.grant(docId, body)}
                remove={(email) => accountApi.removeInvite(docId, email)}
                onChange={reload}
              />
            ))}
          </ul>
          {linkMode === "restricted" && (
            <p className="text-xs text-pretty text-muted-foreground">
              A restricted document is only as closed as its edit link: whoever holds it can open the document
              with editor rights without being on this list.
            </p>
          )}
        </>
      )}
    </div>
  );
}

/** "Add by email" with a role: grants an account with that verified email, or invites the address. */
export function AddPerson({
  grant,
  onAdded,
  inviteHint,
  grantedMessage,
  placeholder = "Add by email",
}: {
  grant: (body: GrantRequest) => Promise<GrantResult>;
  onAdded: () => void;
  /** The toast description after an invite (no account uses the address yet). */
  inviteHint: string;
  /** The toast after an account was granted `role`. */
  grantedMessage?: (name: string, role: DocRole) => string;
  placeholder?: string;
}) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<DocRole>("viewer");
  const [busy, setBusy] = useState(false);
  const valid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!valid) return;
    const res = await withBusy(setBusy, () => settle(grant({ email: email.trim(), role })));
    if (!res.ok) {
      toast.error(errorMessage(res.error));
      if (isForbidden(res.error)) onAdded();
      return;
    }
    setEmail("");
    if (res.value.status === "granted") {
      const name = res.value.member.user.name;
      toast.success(
        grantedMessage?.(name, role) ?? `${name} can now open it as ${ROLE_LABEL[role].toLowerCase()}`,
      );
    } else
      toast.success(`Invited ${res.value.invite.email}`, {
        description: inviteHint,
        duration: 8000,
      });
    onAdded();
  };
  return (
    <form onSubmit={submit} className="flex gap-2" data-testid="add-person">
      <Input
        type="email"
        placeholder={placeholder}
        aria-label="Email address"
        autoComplete="off"
        maxLength={LIMITS.maxEmailLength}
        value={email}
        onChange={(e) => setEmail(e.target.value)}
        className="min-w-0 flex-1"
      />
      <Select value={role} onValueChange={(v) => setRole(v as DocRole)}>
        <SelectTrigger className="w-24 shrink-0 sm:w-28" aria-label="Role for the new person">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {ROLES.map((r) => (
            <SelectItem key={r.value} value={r.value}>
              {ROLE_LABEL[r.value]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Button type="submit" disabled={!valid || busy} className="shrink-0" aria-label="Add person">
        {busy ? <LoaderCircleIcon className="animate-spin" /> : <UserPlusIcon />}
        <span className="hidden sm:inline">Add</span>
      </Button>
    </form>
  );
}

function Requests({
  docId,
  requests,
  onChange,
}: {
  docId: string;
  requests: DocAccessRequest[];
  onChange: () => void;
}) {
  return (
    <div
      className="grid gap-1.5 rounded-xl border border-primary/30 bg-primary/5 p-2.5"
      data-testid="access-requests"
    >
      <p className="px-0.5 text-xs font-semibold text-primary">
        {requests.length === 1 ? "1 person asks for access" : `${requests.length} people ask for access`}
      </p>
      {requests.map((r) => (
        <RequestRow key={r.user.id} docId={docId} request={r} onChange={onChange} />
      ))}
    </div>
  );
}

function RequestRow({
  docId,
  request,
  onChange,
}: {
  docId: string;
  request: DocAccessRequest;
  onChange: () => void;
}) {
  const [role, setRole] = useState<DocRole>("viewer");
  const [busy, setBusy] = useState(false);
  const u = request.user;
  const decide = (approve: boolean) =>
    withBusy(setBusy, () =>
      run(
        approve ? accountApi.grant(docId, { userId: u.id, role }) : accountApi.declineRequest(docId, u.id),
        onChange,
        approve ? `${u.name} can now open it` : "Request declined",
      ),
    );
  return (
    <div
      className="flex flex-wrap items-center gap-2 rounded-lg bg-background px-2 py-1.5"
      data-testid="access-request"
    >
      {/* A full line of its own: the owner must be able to read the whole address before approving. */}
      <div className="flex min-w-0 basis-full">
        <PersonLabel
          name={u.name}
          id={u.id}
          avatarUrl={u.avatarUrl}
          detail={u.email ?? (u.emailVerified ? null : "no verified email")}
          unverified={!!u.email && !u.emailVerified}
        />
      </div>
      <div className="ml-auto flex items-center gap-1.5">
        <Select value={role} onValueChange={(v) => setRole(v as DocRole)}>
          <SelectTrigger size="sm" className="w-24" aria-label={`Role for ${u.name}`}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {ROLES.map((r) => (
              <SelectItem key={r.value} value={r.value}>
                {ROLE_LABEL[r.value]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void decide(false)}>
          Decline
        </Button>
        <Button size="sm" disabled={busy} onClick={() => void decide(true)} data-testid="approve-request">
          Approve
        </Button>
      </div>
    </div>
  );
}

export function PersonLabel({
  id,
  name,
  avatarUrl,
  detail,
  unverified,
  you,
}: {
  id: string;
  name: string;
  avatarUrl: string | null;
  detail?: string | null;
  /** `detail` is an email address the login provider did not verify: anyone could have typed it. */
  unverified?: boolean;
  you?: boolean;
}) {
  return (
    <span className="flex min-w-0 flex-1 items-center gap-2.5">
      <UserAvatar id={id} name={name} src={avatarUrl} size="sm" className="data-[size=sm]:size-7" />
      <span className="grid min-w-0">
        <span className="truncate text-sm font-medium">
          {name}
          {you && <span className="font-normal text-muted-foreground"> (you)</span>}
        </span>
        {detail && (
          <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
            <span className="truncate" title={detail}>
              {detail}
            </span>
            {unverified && (
              <Badge
                variant="outline"
                className="h-4 shrink-0 border-amber-500/50 px-1.5 text-[10px] text-amber-700 dark:text-amber-400"
                title="The login provider did not verify this address: it may not belong to this person."
                data-testid="email-unverified"
              >
                unverified
              </Badge>
            )}
          </span>
        )}
      </span>
    </span>
  );
}

function MemberRow({
  docId,
  member,
  me,
  lastOwner,
  onChange,
}: {
  docId: string;
  member: DocMember;
  me: Me;
  lastOwner: boolean;
  onChange: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const u = member.user;
  const self = u.id === me.id;
  const isToken = member.role === "token";
  // the last owner can neither step down nor leave
  const locked = member.role === "owner" && lastOwner;
  // (stepping down or leaving changes what this page may offer: the list reload notices it)
  const change = (role: DocRole) =>
    withBusy(setBusy, () =>
      run(
        accountApi.grant(docId, { userId: u.id, role }),
        onChange,
        self
          ? `You are now ${ROLE_LABEL[role].toLowerCase()}`
          : role === "owner"
            ? `${u.name} is now an owner`
            : isToken
              ? `${u.name} is now ${ROLE_LABEL[role].toLowerCase()}`
              : undefined,
      ),
    );
  const remove = () =>
    withBusy(setBusy, () =>
      run(
        accountApi.removeMember(docId, u.id),
        onChange,
        self ? "You left the document" : `${u.name} was removed`,
      ),
    );
  const label = isToken ? "Edit link" : ROLE_LABEL[member.role as DocRole];
  return (
    <li
      className="flex items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-muted/50"
      data-testid="member"
      data-member={u.name}
    >
      <PersonLabel
        id={u.id}
        name={u.name}
        avatarUrl={u.avatarUrl}
        you={self}
        detail={isToken ? "Opened it with the edit link" : (u.email ?? null)}
        unverified={!isToken && !!u.email && emailUnverified(member)}
      />
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="sm"
            className="shrink-0 text-muted-foreground"
            disabled={busy}
            data-testid="member-role"
          >
            {busy && <LoaderCircleIcon className="animate-spin" />}
            {label}
            <ChevronDownIcon className="size-3" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-64">
          {isToken && (
            <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
              Holds the edit link. Give them a role of their own:
            </DropdownMenuLabel>
          )}
          {locked && (
            <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
              The only owner. Make someone else owner to step down.
            </DropdownMenuLabel>
          )}
          <DropdownMenuRadioGroup value={member.role} onValueChange={(v) => void change(v as DocRole)}>
            {ROLES.map((r) => (
              <DropdownMenuRadioItem
                key={r.value}
                value={r.value}
                disabled={locked && r.value !== "owner"}
                className="items-start"
              >
                <span className="grid">
                  <span>
                    {r.value === "owner" && member.role !== "owner" ? "Make owner" : ROLE_LABEL[r.value]}
                  </span>
                  <span className="text-xs text-muted-foreground">{r.hint}</span>
                </span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant="destructive"
            disabled={locked}
            onSelect={() => void remove()}
            data-testid="member-remove"
          >
            {self ? "Leave document" : "Remove access"}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  );
}

/**
 * Whether a member's email is unverified. Granting by email only reaches verified addresses, but an
 * approved access request may be an account whose provider did not verify its email. (Servers that do
 * not send `emailVerified` for members show no label.)
 */
function emailUnverified(member: DocMember): boolean {
  return member.user.emailVerified === false;
}

/** A pending invite (documents and folders alike): change its role or withdraw it. */
export function InviteRow({
  invite,
  grant,
  remove: removeInvite,
  onChange,
}: {
  invite: Pick<DocInvite, "email" | "role">;
  grant: (body: GrantRequest) => Promise<unknown>;
  remove: (email: string) => Promise<unknown>;
  onChange: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const change = (role: DocRole) =>
    withBusy(setBusy, () => run(grant({ email: invite.email, role }), onChange));
  const remove = () => withBusy(setBusy, () => run(removeInvite(invite.email), onChange, "Invite removed"));
  return (
    <li className="flex items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-muted/50" data-testid="invite">
      <span className="flex min-w-0 flex-1 items-center gap-2.5">
        <span className="flex size-7 shrink-0 items-center justify-center rounded-full border border-dashed text-muted-foreground">
          <MailIcon className="size-3.5" />
        </span>
        <span className="grid min-w-0">
          <span className="truncate text-sm font-medium">{invite.email}</span>
          <span className="flex items-center gap-1 text-xs text-muted-foreground">
            <Badge variant="outline" className="h-4 px-1.5 text-[10px]">
              pending
            </Badge>
            applies at their first login
          </span>
        </span>
      </span>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="sm"
            className="shrink-0 text-muted-foreground"
            disabled={busy}
            aria-label={`Role of the invite for ${invite.email}`}
            data-testid="invite-role"
          >
            {busy && <LoaderCircleIcon className="animate-spin" />}
            {ROLE_LABEL[invite.role]}
            <ChevronDownIcon className="size-3" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          <DropdownMenuRadioGroup value={invite.role} onValueChange={(v) => void change(v as DocRole)}>
            {ROLES.map((r) => (
              <DropdownMenuRadioItem key={r.value} value={r.value}>
                {ROLE_LABEL[r.value]}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={() => void remove()} data-testid="invite-remove">
            Remove invite
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  );
}
