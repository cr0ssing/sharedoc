import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { UserAvatar } from "@/components/user-avatar";
import { copyText } from "@/hooks/use-copy";
import {
  activityLabel,
  canDeleteDoc,
  docRowTitle,
  removeAction,
  rowRole,
  totalDocs,
  type DocCaps,
  type FolderCaps,
} from "@/lib/doc-list";
import { ROLE_LABEL } from "@/lib/permissions";
import { docHref, navigate } from "@/lib/router";
import { expiryLabel, relativeTime } from "@/lib/time";
import { cn } from "@/lib/utils";
import type { DocListItem, FolderNode } from "@sharedoc/shared";
import {
  BanIcon,
  ClockIcon,
  FolderMinusIcon,
  FileTextIcon,
  FolderIcon,
  FolderInputIcon,
  GlobeIcon,
  LinkIcon,
  LockIcon,
  LogOutIcon,
  MessageSquareIcon,
  MoreHorizontalIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  Trash2Icon,
  UserPlusIcon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import { toast } from "sonner";
import { dragSourceProps, useDropTarget, type DragItem } from "./dnd";

export interface DocRowActions {
  move: (doc: DocListItem) => void;
  pin: (doc: DocListItem, pinned: boolean) => void;
  remove: (doc: DocListItem) => void;
  /** Only offered when `canDeleteDoc`. */
  delete: (doc: DocListItem) => void;
  /** Take it out of the shared folder it is shown in (owners of that folder). */
  unfile: (doc: DocListItem, folderId: string) => void;
}

/** Without caps (Recent, older servers): everything a personal list allows. */
const PERSONAL_CAPS: DocCaps = { from: null, move: true, moveOut: true, leave: true };

const rowBase =
  "group/row relative flex items-center gap-3 rounded-xl px-2.5 py-2.5 transition-colors hover:bg-muted/60 focus-within:bg-muted/60";

/** One doc of My docs or Recent: title, role, owners, link mode, last activity, unread, threads, expiry. */
export function DocRow({
  doc,
  now,
  selfName,
  actions,
  caps = PERSONAL_CAPS,
}: {
  doc: DocListItem;
  now: number;
  /** The user's own name: their activity reads "You …". */
  selfName: string | null;
  actions: DocRowActions;
  /** What the caller's roles allow on this row (shared folders). */
  caps?: DocCaps;
}) {
  const from = caps.from?.id;
  return (
    <li
      className={cn(rowBase, doc.unavailable && "opacity-80")}
      data-testid="doc-row"
      data-doc-id={doc.id}
      data-unavailable={doc.unavailable ? "" : undefined}
      {...(caps.move && !doc.unavailable
        ? dragSourceProps({ kind: "doc", id: doc.id, list: doc.list, ...(from ? { from } : {}) })
        : {})}
    >
      <span className="relative flex size-9 shrink-0 items-center justify-center rounded-lg border bg-background text-muted-foreground">
        {doc.unavailable ? (
          <BanIcon className="size-4" />
        ) : doc.locked ? (
          <LockIcon className="size-4" />
        ) : (
          <FileTextIcon className="size-4" />
        )}
        {doc.unread && (
          <span
            className="absolute -top-1 -right-1 size-2.5 rounded-full bg-primary ring-2 ring-card"
            role="img"
            aria-label="Changed since you last opened it"
            data-testid="unread"
          />
        )}
      </span>
      <div className="min-w-0 flex-1">
        <RowTitle doc={doc} />
        {doc.unavailable ? (
          <UnavailableMeta canRemove={caps.moveOut} />
        ) : doc.locked ? (
          <LockedMeta doc={doc} now={now} />
        ) : (
          <RowMeta doc={doc} now={now} selfName={selfName} />
        )}
      </div>
      <RowActions doc={doc} actions={actions} caps={caps} />
    </li>
  );
}

/**
 * Filed in a shared folder by someone who no longer has rights there to pass on (and the caller has
 * none of their own): no title, no metadata. Owners of the folder can take it out.
 */
function UnavailableMeta({ canRemove }: { canRemove: boolean }) {
  return (
    <p className="mt-0.5 truncate text-xs text-muted-foreground" data-testid="unavailable-row">
      Whoever filed it here no longer shares it.
      {canRemove ? " Remove it from the folder, or ask its owner for access." : " Ask its owner for access."}
    </p>
  );
}

function RowTitle({ doc }: { doc: DocListItem }) {
  const href = docHref(doc.id);
  const role = rowRole(doc);
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <a
        href={href}
        onClick={(e) => {
          if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
          e.preventDefault();
          navigate(href);
        }}
        className={cn(
          "min-w-0 truncate text-sm outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-2 focus-visible:after:ring-ring",
          doc.unread ? "font-semibold" : "font-medium",
          (doc.locked || doc.unavailable) && "text-muted-foreground italic",
        )}
      >
        {docRowTitle(doc)}
      </a>
      {doc.unavailable ? (
        <Badge variant="outline" className="relative h-5 shrink-0 px-1.5 text-[11px] font-medium">
          Unavailable
        </Badge>
      ) : doc.locked ? (
        <Badge variant="outline" className="relative h-5 shrink-0 px-1.5 text-[11px] font-medium">
          Locked
        </Badge>
      ) : (
        <Badge
          variant="secondary"
          className="relative h-5 shrink-0 gap-1 px-1.5 text-[11px] font-medium"
          title={role.viaFolder ? "Through a shared folder" : undefined}
          data-testid="row-role"
        >
          {role.viaFolder && <UsersIcon className="size-3" aria-label="Through a shared folder" />}
          {role.label}
        </Badge>
      )}
      {doc.pendingRequests ? (
        <Badge className="relative h-5 shrink-0 gap-1 px-1.5 text-[11px]" data-testid="pending-requests">
          <UserPlusIcon className="size-3" />
          {doc.pendingRequests} request{doc.pendingRequests === 1 ? "" : "s"}
        </Badge>
      ) : null}
    </div>
  );
}

function RowMeta({ doc, now, selfName }: { doc: DocListItem; now: number; selfName: string | null }) {
  return (
    <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-muted-foreground">
      <span className="inline-flex min-w-0 items-center gap-1.5">
        <Owners doc={doc} />
        <span aria-hidden="true" className="text-muted-foreground/60">
          ·
        </span>
        <span className="truncate">{activityLabel(doc.lastActivity, now, selfName)}</span>
      </span>
      {doc.openThreads > 0 && (
        <Meta
          icon={<MessageSquareIcon />}
          label={`${doc.openThreads} open thread${doc.openThreads === 1 ? "" : "s"}`}
        >
          {doc.openThreads}
        </Meta>
      )}
      <LinkMode doc={doc} />
      {doc.expiresAt && <Meta icon={<ClockIcon />}>{expiryLabel(doc.expiresAt)}</Meta>}
      <AddedBy doc={doc} selfName={selfName} />
    </div>
  );
}

/** In a shared folder: who filed it there (whose rights it passes on). */
function AddedBy({ doc, selfName }: { doc: DocListItem; selfName: string | null }) {
  const p = doc.placements?.find((x) => x.folderId === doc.folderId) ?? doc.placements?.[0];
  if (!p?.addedBy) return null;
  const who = selfName && p.addedBy.name === selfName ? "you" : p.addedBy.name;
  return (
    <Meta icon={<FolderIcon />} label={`Filed by ${who}`}>
      Filed by {who}
    </Meta>
  );
}

/**
 * A locked row: the doc's password changed (or was set) since the caller opened it, so its title and
 * activity are not theirs to see until they open it with the password again.
 */
function LockedMeta({ doc, now }: { doc: DocListItem; now: number }) {
  return (
    <div
      className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-muted-foreground"
      data-testid="locked-row"
    >
      <span className="truncate">Its password changed. Open it with the password to see it again.</span>
      {doc.lastOpenedAt && (
        <span className="shrink-0">You opened it {relativeTime(doc.lastOpenedAt, now)}</span>
      )}
    </div>
  );
}

function RowActions({ doc, actions, caps }: { doc: DocListItem; actions: DocRowActions; caps: DocCaps }) {
  const removal = removeAction(doc);
  const from = caps.from;
  if (doc.unavailable)
    return caps.moveOut && from ? (
      <div className="relative flex shrink-0 items-center">
        <Button
          variant="ghost"
          size="sm"
          className="text-muted-foreground"
          onClick={() => actions.unfile(doc, from.id)}
          data-testid="unfile-doc"
        >
          <FolderMinusIcon />
          Remove
        </Button>
      </div>
    ) : null;
  return (
    <div className="relative flex shrink-0 items-center gap-0.5">
      {doc.list === "recent" && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              className="text-muted-foreground"
              aria-label={`Pin “${docRowTitle(doc)}” to My docs`}
              onClick={() => actions.pin(doc, true)}
              data-testid="pin"
            >
              <PinIcon />
            </Button>
          </TooltipTrigger>
          <TooltipContent>Pin to My docs</TooltipContent>
        </Tooltip>
      )}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground"
            aria-label={`Actions for “${docRowTitle(doc)}”`}
            data-testid="doc-actions"
          >
            <MoreHorizontalIcon />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          <DropdownMenuItem
            onSelect={() =>
              void copyText(`${location.origin}/d/${doc.id}`).then((ok) =>
                ok ? toast.success("Link copied") : toast.error("Could not copy the link"),
              )
            }
          >
            <LinkIcon />
            Copy link
          </DropdownMenuItem>
          {caps.move && (
            <DropdownMenuItem onSelect={() => actions.move(doc)} data-testid="move-doc">
              <FolderInputIcon />
              {doc.list === "recent" ? "Pin into a folder…" : "Move to folder…"}
            </DropdownMenuItem>
          )}
          {doc.list === "recent" && (
            <DropdownMenuItem onSelect={() => actions.pin(doc, true)}>
              <PinIcon />
              Pin to My docs
            </DropdownMenuItem>
          )}
          {(removal || (from && caps.moveOut) || canDeleteDoc(doc)) && <DropdownMenuSeparator />}
          {from && caps.moveOut && (
            <DropdownMenuItem
              variant="destructive"
              onSelect={() => actions.unfile(doc, from.id)}
              data-testid="unfile-doc"
            >
              <FolderMinusIcon />
              Remove from “{from.name}”
            </DropdownMenuItem>
          )}
          {removal === "unpin" && !from ? (
            <DropdownMenuItem onSelect={() => actions.pin(doc, false)} data-testid="unpin">
              <PinOffIcon />
              Unpin (back to Recent)
            </DropdownMenuItem>
          ) : removal === "leave" || removal === "remove" ? (
            <DropdownMenuItem
              variant="destructive"
              onSelect={() => actions.remove(doc)}
              data-testid="remove-doc"
            >
              {removal === "leave" ? <LogOutIcon /> : <XIcon />}
              {removal === "leave" ? "Leave document" : "Remove from Recent"}
            </DropdownMenuItem>
          ) : null}
          {canDeleteDoc(doc) && (
            <DropdownMenuItem
              variant="destructive"
              onSelect={() => actions.delete(doc)}
              data-testid="delete-doc"
            >
              <Trash2Icon />
              Delete document
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function Meta({
  icon,
  label,
  children,
}: {
  icon?: React.ReactNode;
  label?: string;
  children: React.ReactNode;
}) {
  return (
    <span
      className="inline-flex min-w-0 items-center gap-1 [&_svg]:size-3 [&_svg]:shrink-0"
      aria-label={label}
    >
      {icon}
      <span className="truncate">{children}</span>
    </span>
  );
}

function Owners({ doc }: { doc: DocListItem }) {
  if (doc.owners.length === 0) return <span className="shrink-0">No owner</span>;
  const names = doc.owners.map((o) => o.name);
  return (
    <span className="inline-flex min-w-0 shrink-0 items-center gap-1.5">
      <span className="flex shrink-0 -space-x-1.5">
        {doc.owners.slice(0, 3).map((o) => (
          <UserAvatar
            key={o.id}
            id={o.id}
            name={o.name}
            src={o.avatarUrl}
            size="xs"
            className="ring-1 ring-card"
          />
        ))}
      </span>
      <span className="truncate">
        {names.length > 2 ? `${names[0]} +${names.length - 1}` : names.join(", ")}
      </span>
    </span>
  );
}

function LinkMode({ doc }: { doc: DocListItem }) {
  if (doc.linkMode === "restricted")
    return (
      <Meta icon={<UsersIcon />} label="Only people added">
        Restricted
      </Meta>
    );
  return (
    <Meta
      icon={doc.protected ? <LockIcon /> : <GlobeIcon />}
      label={doc.protected ? "Link and password" : "Anyone with the link"}
    >
      {doc.protected ? "Password" : "Link"}
    </Meta>
  );
}

export interface FolderRowActions {
  open: (id: string) => void;
  rename: (folder: FolderNode) => void;
  move: (folder: FolderNode) => void;
  remove: (folder: FolderNode) => void;
  /** People with access to the folder (instances with login). */
  share: (folder: FolderNode) => void;
  drop: (item: DragItem, folderId: string | null) => void;
}

/** A subfolder inside the folder being shown; docs and folders can be dropped on it. */
export function FolderRow({
  folder,
  actions,
  caps,
}: {
  folder: FolderNode;
  actions: FolderRowActions;
  caps: FolderCaps;
}) {
  const drop = useDropTarget((item) => {
    if (item.kind === "folder" && item.id === folder.id) return;
    actions.drop(item, folder.id);
  });
  const docs = totalDocs(folder);
  const subs = folder.children.length;
  return (
    <li
      className={cn(rowBase, drop.over && "bg-primary/10 ring-2 ring-primary/40")}
      data-testid="folder-row"
      data-folder={folder.name}
      {...(caps.move || caps.moveOut ? dragSourceProps({ kind: "folder", id: folder.id }) : {})}
      {...drop.props}
    >
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-amber-500/10 text-amber-600 dark:text-amber-400">
        <FolderIcon className="size-4 fill-current/20" />
      </span>
      <div className="min-w-0 flex-1">
        <button
          type="button"
          onClick={() => actions.open(folder.id)}
          className="max-w-full truncate text-left text-sm font-medium outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-2 focus-visible:after:ring-ring"
        >
          {folder.name}
        </button>
        <p className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
          <span className="truncate">
            {docs === 0 ? "Empty" : `${docs} doc${docs === 1 ? "" : "s"}`}
            {subs > 0 && ` · ${subs} folder${subs === 1 ? "" : "s"}`}
          </span>
          {(folder.shared || (folder.role && folder.role !== "owner")) && (
            <>
              <span aria-hidden>·</span>
              <Meta icon={<UsersIcon />} label="Shared with others">
                {folder.role && folder.role !== "owner" ? `Shared · ${ROLE_LABEL[folder.role]}` : "Shared"}
              </Meta>
            </>
          )}
        </p>
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            className="relative shrink-0 text-muted-foreground"
            aria-label={`Actions for folder “${folder.name}”`}
            data-testid="folder-actions"
          >
            <MoreHorizontalIcon />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-48">
          <DropdownMenuItem onSelect={() => actions.share(folder)} data-testid="share-folder">
            {caps.manage ? <UserPlusIcon /> : <UsersIcon />}
            {caps.manage ? "Share…" : "People with access…"}
          </DropdownMenuItem>
          {(caps.rename || caps.move || caps.moveOut) && <DropdownMenuSeparator />}
          {caps.rename && (
            <DropdownMenuItem onSelect={() => actions.rename(folder)} data-testid="rename-folder">
              <PencilIcon />
              Rename…
            </DropdownMenuItem>
          )}
          {(caps.move || caps.moveOut) && (
            <DropdownMenuItem onSelect={() => actions.move(folder)} data-testid="move-folder">
              <FolderInputIcon />
              Move to…
            </DropdownMenuItem>
          )}
          {caps.delete && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                onSelect={() => actions.remove(folder)}
                data-testid="delete-folder"
              >
                <Trash2Icon />
                Delete folder
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  );
}
