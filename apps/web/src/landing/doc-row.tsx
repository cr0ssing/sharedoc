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
  listRoleLabel,
  removeAction,
  totalDocs,
} from "@/lib/doc-list";
import { docHref, navigate } from "@/lib/router";
import { expiryLabel, relativeTime } from "@/lib/time";
import { cn } from "@/lib/utils";
import type { DocListItem, FolderNode } from "@sharedoc/shared";
import {
  ClockIcon,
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
}

const rowBase =
  "group/row relative flex items-center gap-3 rounded-xl px-2.5 py-2.5 transition-colors hover:bg-muted/60 focus-within:bg-muted/60";

/** One doc of My docs or Recent: title, role, owners, link mode, last activity, unread, threads, expiry. */
export function DocRow({
  doc,
  now,
  selfName,
  actions,
}: {
  doc: DocListItem;
  now: number;
  /** The user's own name: their activity reads "You …". */
  selfName: string | null;
  actions: DocRowActions;
}) {
  return (
    <li
      className={rowBase}
      data-testid="doc-row"
      data-doc-id={doc.id}
      {...dragSourceProps({ kind: "doc", id: doc.id, list: doc.list })}
    >
      <span className="relative flex size-9 shrink-0 items-center justify-center rounded-lg border bg-background text-muted-foreground">
        {doc.locked ? <LockIcon className="size-4" /> : <FileTextIcon className="size-4" />}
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
        {doc.locked ? (
          <LockedMeta doc={doc} now={now} />
        ) : (
          <RowMeta doc={doc} now={now} selfName={selfName} />
        )}
      </div>
      <RowActions doc={doc} actions={actions} />
    </li>
  );
}

function RowTitle({ doc }: { doc: DocListItem }) {
  const href = docHref(doc.id);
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
          doc.locked && "text-muted-foreground italic",
        )}
      >
        {docRowTitle(doc)}
      </a>
      {doc.locked ? (
        <Badge variant="outline" className="relative h-5 shrink-0 px-1.5 text-[11px] font-medium">
          Locked
        </Badge>
      ) : (
        <Badge variant="secondary" className="relative h-5 shrink-0 px-1.5 text-[11px] font-medium">
          {listRoleLabel(doc.role, doc.owners.length > 0)}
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
    </div>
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

function RowActions({ doc, actions }: { doc: DocListItem; actions: DocRowActions }) {
  const removal = removeAction(doc);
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
          <DropdownMenuItem onSelect={() => actions.move(doc)} data-testid="move-doc">
            <FolderInputIcon />
            {doc.list === "recent" ? "Pin into a folder…" : "Move to folder…"}
          </DropdownMenuItem>
          {doc.list === "recent" && (
            <DropdownMenuItem onSelect={() => actions.pin(doc, true)}>
              <PinIcon />
              Pin to My docs
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          {removal === "unpin" ? (
            <DropdownMenuItem onSelect={() => actions.pin(doc, false)} data-testid="unpin">
              <PinOffIcon />
              Unpin (back to Recent)
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem
              variant="destructive"
              onSelect={() => actions.remove(doc)}
              data-testid="remove-doc"
            >
              {removal === "leave" ? <LogOutIcon /> : <XIcon />}
              {removal === "leave" ? "Leave document" : "Remove from Recent"}
            </DropdownMenuItem>
          )}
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
  drop: (item: DragItem, folderId: string | null) => void;
}

/** A subfolder inside the folder being shown; docs and folders can be dropped on it. */
export function FolderRow({ folder, actions }: { folder: FolderNode; actions: FolderRowActions }) {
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
      {...dragSourceProps({ kind: "folder", id: folder.id })}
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
        <p className="text-xs text-muted-foreground">
          {docs === 0 ? "Empty" : `${docs} doc${docs === 1 ? "" : "s"}`}
          {subs > 0 && ` · ${subs} folder${subs === 1 ? "" : "s"}`}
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
          <DropdownMenuItem onSelect={() => actions.rename(folder)} data-testid="rename-folder">
            <PencilIcon />
            Rename…
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => actions.move(folder)} data-testid="move-folder">
            <FolderInputIcon />
            Move to…
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            variant="destructive"
            onSelect={() => actions.remove(folder)}
            data-testid="delete-folder"
          >
            <Trash2Icon />
            Delete folder
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  );
}
