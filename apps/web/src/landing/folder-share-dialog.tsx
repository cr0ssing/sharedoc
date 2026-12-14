import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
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
import { Skeleton } from "@/components/ui/skeleton";
import { accountApi, ApiRequestError, errorMessage } from "@/lib/api";
import { ROLE_LABEL } from "@/lib/permissions";
import { useMe } from "@/lib/session";
import { settle, withBusy } from "@/lib/utils";
import { AddPerson, InviteRow, PersonLabel } from "@/viewer/people-section";
import { FolderLinksSection } from "./folder-links";
import { run } from "@/viewer/sharing";
import {
  DOC_ROLE_RANK,
  type FolderMember,
  type FolderMembersResponse,
  type FolderRole,
} from "@sharedoc/shared";
import { ChevronDownIcon, FolderLockIcon, LoaderCircleIcon } from "lucide-react";
import { useEffect, useState } from "react";

const FOLDER_ROLES: { value: FolderRole; hint?: string }[] = [
  { value: "viewer", hint: "Opens and comments on its documents" },
  { value: "editor", hint: "Also edits, uploads and organises inside it" },
  { value: "owner", hint: "Also shares it, moves things out, deletes folders" },
];

const LAST_OWNER = "A shared folder always keeps at least one owner. Make someone else owner first.";

type Loaded = { state: "loading" } | { state: "gone" } | { state: "ok"; data: FolderMembersResponse };

/** The folder's members. A 404 means the caller has no role on it (any more): `gone`. */
function useFolderMembers(folderId: string) {
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const [version, setVersion] = useState(0);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    void settle(accountApi.folderMembers(folderId)).then((res) => {
      if (cancelled) return;
      if (res.ok) {
        setError(null);
        setLoaded({ state: "ok", data: res.value });
      } else if (res.error instanceof ApiRequestError && res.error.status === 404)
        setLoaded({ state: "gone" });
      else setError(errorMessage(res.error));
    });
    return () => {
      cancelled = true;
    };
  }, [folderId, version]);
  return { loaded, error, reload: () => setVersion((v) => v + 1) };
}

/**
 * Share a folder (instances with login): the accounts with a role on it (direct or inherited from a
 * parent folder) and pending invites. Owners add people by email, change roles and remove; every
 * member may leave. Roles carry over to subfolders.
 */
export function FolderShareDialog({
  folder,
  open,
  onOpenChange,
  onAccessChange,
}: {
  folder: { id: string; name: string };
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The folder's sharing changed (shared marker, the caller's own role): reload My docs. */
  onAccessChange: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[calc(100svh-2rem)] gap-0 overflow-y-auto p-0 sm:max-w-lg"
        data-testid="folder-share-dialog"
      >
        {open && <FolderShareBody folder={folder} onAccessChange={onAccessChange} />}
      </DialogContent>
    </Dialog>
  );
}

function FolderShareBody({
  folder,
  onAccessChange,
}: {
  folder: { id: string; name: string };
  onAccessChange: () => void;
}) {
  const me = useMe();
  const { loaded, error, reload } = useFolderMembers(folder.id);
  const changed = () => {
    reload();
    onAccessChange();
  };
  const data = loaded.state === "ok" ? loaded.data : null;
  const owner = data?.role === "owner";
  return (
    <>
      <DialogHeader className="border-b px-5 pt-5 pb-4">
        <DialogTitle className="truncate pr-6">Share folder “{data?.folder.name ?? folder.name}”</DialogTitle>
        <DialogDescription>
          {!data
            ? "People with a role on this folder."
            : owner
              ? "Everyone with access sees the same documents and subfolders. Roles carry over to every subfolder."
              : `Your role: ${ROLE_LABEL[data.role]}. Only owners can add people, links or change roles.`}
        </DialogDescription>
      </DialogHeader>
      <div className="grid grid-cols-1 gap-4 px-5 pt-4 pb-5" data-testid="folder-people">
        {loaded.state === "gone" ? (
          <div className="flex flex-col items-center gap-2 py-6 text-center text-sm text-muted-foreground">
            <span className="flex size-10 items-center justify-center rounded-full bg-muted">
              <FolderLockIcon className="size-4.5" />
            </span>
            <p className="max-w-xs text-pretty" data-testid="folder-share-gone">
              You have no role on this folder any more. An owner has to add you again.
            </p>
          </div>
        ) : (
          <>
            {owner && (
              <AddPerson
                grant={(body) => accountApi.grantFolder(folder.id, body)}
                onAdded={changed}
                grantedMessage={(name, role) =>
                  `${name} is now ${ROLE_LABEL[role].toLowerCase()} of the folder`
                }
                inviteHint="No account uses this email yet: the access applies when they first log in with it. sharedoc sends no mail."
              />
            )}
            {owner && <FolderLinksSection folderId={folder.id} onChange={onAccessChange} />}
            <div className="flex items-baseline justify-between gap-2">
              <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                People with access
              </h3>
              {data && !data.shared && (
                <span className="text-xs text-muted-foreground" data-testid="folder-personal">
                  Only you so far
                </span>
              )}
            </div>
            {!data ? (
              error ? (
                <p className="text-sm text-destructive">Could not load who has access: {error}</p>
              ) : (
                <div className="grid gap-2">
                  <Skeleton className="h-10 w-full" />
                  <Skeleton className="h-10 w-full" />
                </div>
              )
            ) : (
              <ul className="-mx-2 grid grid-cols-1" data-testid="folder-member-list">
                {data.members.map((m) => (
                  <FolderMemberRow
                    key={m.user.id}
                    folderId={folder.id}
                    member={m}
                    meId={me?.id ?? null}
                    canManage={owner}
                    soleOwner={data.members.filter((x) => x.role === "owner").length <= 1}
                    onChange={changed}
                  />
                ))}
                {data.invites.map((i) => (
                  <InviteRow
                    key={i.email}
                    invite={i}
                    grant={(body) => accountApi.grantFolder(folder.id, body)}
                    remove={(email) => accountApi.removeFolderInvite(folder.id, email)}
                    onChange={changed}
                  />
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </>
  );
}

const rank = (r: FolderRole | null) => (r ? DOC_ROLE_RANK[r] : 0);

function FolderMemberRow({
  folderId,
  member,
  meId,
  canManage,
  soleOwner,
  onChange,
}: {
  folderId: string;
  member: FolderMember;
  meId: string | null;
  /** The caller owns the folder. */
  canManage: boolean;
  /** At most one owner is listed. */
  soleOwner: boolean;
  onChange: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const u = member.user;
  const self = u.id === meId;
  const from = member.inheritedFrom ? `“${member.inheritedFrom.name}”` : "a parent folder";
  // The last owner can neither step down nor leave (an owner role from a parent folder stays anyway).
  const locked = member.role === "owner" && soleOwner && member.inherited !== "owner";
  const change = (role: FolderRole) =>
    withBusy(setBusy, () =>
      run(
        accountApi.grantFolder(folderId, { userId: u.id, role }),
        onChange,
        self
          ? `You are now ${ROLE_LABEL[role].toLowerCase()}`
          : `${u.name} is now ${role === "owner" ? "an owner" : ROLE_LABEL[role].toLowerCase()}`,
        LAST_OWNER,
      ),
    );
  const remove = () =>
    withBusy(setBusy, () =>
      run(
        accountApi.removeFolderMember(folderId, u.id),
        onChange,
        self ? "You left the folder" : `${u.name} was removed`,
        LAST_OWNER,
      ),
    );
  const inheritedNote =
    member.inherited && member.direct
      ? `Also ${ROLE_LABEL[member.inherited].toLowerCase()} through ${from}`
      : member.inherited
        ? `Through ${from}`
        : null;
  const detail = [u.email, !member.direct ? inheritedNote : null].filter(Boolean).join(" · ") || null;
  const canLeave = self && !!member.direct;
  const menu = canManage || canLeave;
  return (
    <li
      className="flex items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-muted/50"
      data-testid="folder-member"
      data-member={u.name}
    >
      <PersonLabel
        id={u.id}
        name={u.name}
        avatarUrl={u.avatarUrl}
        you={self}
        detail={detail}
        unverified={!!u.email && u.emailVerified === false}
      />
      {member.inherited && !member.direct && (
        <Badge
          variant="outline"
          className="hidden h-5 shrink-0 px-1.5 text-[10px] text-muted-foreground sm:inline-flex"
          title={`Role from ${from}`}
          data-testid="member-inherited"
        >
          inherited
        </Badge>
      )}
      {!menu ? (
        <span className="shrink-0 px-3 text-sm text-muted-foreground" data-testid="folder-member-role">
          {ROLE_LABEL[member.role]}
        </span>
      ) : (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="sm"
              className="shrink-0 text-muted-foreground"
              disabled={busy}
              aria-label={`Role of ${u.name}: ${ROLE_LABEL[member.role]}`}
              data-testid="folder-member-role"
            >
              {busy && <LoaderCircleIcon className="animate-spin" />}
              {ROLE_LABEL[member.role]}
              <ChevronDownIcon className="size-3" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-64">
            {inheritedNote && (
              <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
                {member.direct
                  ? `${inheritedNote}: removing the role here keeps that.`
                  : `${ROLE_LABEL[member.inherited!]} through ${from}. A role here can only raise it.`}
              </DropdownMenuLabel>
            )}
            {locked && (
              <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
                The only owner. Make someone else owner to step down or leave.
              </DropdownMenuLabel>
            )}
            {canManage && (
              <DropdownMenuRadioGroup value={member.role} onValueChange={(v) => void change(v as FolderRole)}>
                {FOLDER_ROLES.map((r) => (
                  <DropdownMenuRadioItem
                    key={r.value}
                    value={r.value}
                    disabled={(locked && r.value !== "owner") || rank(r.value) < rank(member.inherited)}
                    className="items-start"
                    data-testid={`folder-role-${r.value}`}
                  >
                    <span className="grid">
                      <span>
                        {r.value === "owner" && member.role !== "owner" ? "Make owner" : ROLE_LABEL[r.value]}
                      </span>
                      {r.hint && <span className="text-xs text-muted-foreground">{r.hint}</span>}
                    </span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            )}
            {(canManage ? !!member.direct : canLeave) && (
              <>
                {canManage && <DropdownMenuSeparator />}
                <DropdownMenuItem
                  variant="destructive"
                  disabled={locked}
                  onSelect={() => void remove()}
                  data-testid="folder-member-remove"
                >
                  {self ? "Leave folder" : member.inherited ? "Remove role here" : "Remove access"}
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </li>
  );
}
