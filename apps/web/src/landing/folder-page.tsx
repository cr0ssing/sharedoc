import { AppShell } from "@/components/app-shell";
import { ProviderButtons } from "@/components/account-menu";
import { LoginCard } from "@/components/login-card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { UserAvatar } from "@/components/user-avatar";
import { useNow } from "@/hooks/use-now";
import { accountApi, ApiRequestError, errorMessage, folderApi } from "@/lib/api";
import { activityLabel, atLeast, folderPageCaps, type FlatFolder } from "@/lib/doc-list";
import { openFolderLink, renewFolderLinks } from "@/lib/folder-access";
import { ROLE_LABEL } from "@/lib/permissions";
import { docHref, folderHref, navigate } from "@/lib/router";
import { useSession, useSessionEpoch } from "@/lib/session";
import { cn, settle } from "@/lib/utils";
import { docTargetsInWorkspace, folderTargetsInWorkspace, workspaceFolders } from "@/lib/workspace-folders";
import type { FolderContentsResponse, FolderDocItem, FolderNode } from "@sharedoc/shared";
import {
  BanIcon,
  ChevronRightIcon,
  FilePlusIcon,
  FileTextIcon,
  FolderIcon,
  FolderInputIcon,
  FolderLockIcon,
  FolderMinusIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  GlobeIcon,
  LinkIcon,
  MessageSquareIcon,
  MoreHorizontalIcon,
  PencilIcon,
  Trash2Icon,
  UploadIcon,
  UserPlusIcon,
  UsersIcon,
} from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { useDropTarget, type DragItem, dragSourceProps } from "./dnd";
import { FileDocsDialog } from "./file-docs-dialog";
import { ConfirmDialog, FolderNameDialog, MoveDialog } from "./folder-dialogs";
import { FolderShareDialog } from "./folder-share-dialog";
import { UploadPanel } from "./upload-panel";

type Loaded =
  | { state: "loading" }
  | { state: "ok"; data: FolderContentsResponse }
  /** No access: never had it, or the link was revoked / replaced (`revoked`). */
  | { state: "gone"; revoked: boolean }
  | { state: "error"; message: string };

/** Folders whose link was just refused, for the load that follows dropping the token from the URL. */
const refusedLinks = new Set<string>();

/**
 * A folder's contents, `/f/:id`: for people who open a folder link (no login needed: the link is
 * exchanged for a cookie, so its documents open too) and for members. Logged-in editors upload and
 * organise here; anonymous visitors are offered a login that brings them back.
 */
function useFolder(id: string, token: string | null) {
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const [version, setVersion] = useState(0);
  const epoch = useSessionEpoch();
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      if (token) {
        const ok = await openFolderLink(id, token);
        if (cancelled) return;
        // A refused (revoked) link: other links kept here, or a membership, may still open the folder.
        if (ok === false) refusedLinks.add(id);
        // Keep the token out of the address bar (and so out of a login's return address); the effect
        // runs again without it and loads the contents.
        return navigate(folderHref(id), { replace: true });
      }
      const refused = refusedLinks.has(id);
      let res = await settle(folderApi.contents(id));
      if (!res.ok && res.error instanceof ApiRequestError && res.error.status === 404) {
        // The cookies may have expired or be gone: renew them from the links kept in this browser.
        if (await renewFolderLinks({ force: true })) res = await settle(folderApi.contents(id));
      }
      if (cancelled) return;
      refusedLinks.delete(id);
      if (res.ok) {
        if (refused)
          toast.warning("This folder link no longer works", {
            id: "folder-link-refused",
            description: `You still have ${ROLE_LABEL[res.value.role].toLowerCase()} access${res.value.via === "member" ? " as a member" : " through another link"}.`,
          });
        setLoaded({ state: "ok", data: res.value });
      } else if (res.error instanceof ApiRequestError && res.error.status === 404)
        setLoaded({ state: "gone", revoked: refused });
      else setLoaded({ state: "error", message: errorMessage(res.error) });
    })();
    return () => {
      cancelled = true;
    };
  }, [id, token, version, epoch]);
  return { loaded, reload: () => setVersion((v) => v + 1) };
}

export function FolderPage({ id, token }: { id: string; token: string | null }) {
  const { loaded, reload } = useFolder(id, token);
  const data = loaded.state === "ok" ? loaded.data : null;
  return (
    <AppShell title={data?.folder.name ?? "Shared folder"} width="max-w-4xl">
      {loaded.state === "loading" && <FolderSkeleton />}
      {loaded.state === "gone" && <NoAccess revoked={loaded.revoked} />}
      {loaded.state === "error" && (
        <p className="text-sm text-destructive" role="alert">
          Could not open the folder: {loaded.message}
        </p>
      )}
      {data && <FolderView data={data} reload={reload} />}
    </AppShell>
  );
}

function FolderSkeleton() {
  return (
    <div className="grid gap-3">
      <Skeleton className="h-8 w-56" />
      <Skeleton className="h-4 w-80" />
      <Skeleton className="mt-4 h-14 w-full rounded-xl" />
      <Skeleton className="h-14 w-full rounded-xl" />
    </div>
  );
}

function NoAccess({ revoked }: { revoked: boolean }) {
  const session = useSession();
  const title = revoked ? "This folder link no longer works" : "You can’t open this folder";
  const text = revoked
    ? "An owner revoked or replaced it. Ask them for the current link, or to add you to the folder."
    : "It does not exist, or you have no access to it.";
  if (session.status === "anonymous")
    return (
      <div className="flex justify-center pt-6">
        <LoginCard
          auth={session.auth}
          icon={<FolderLockIcon className="size-5" />}
          title={title}
          returnTo={location.pathname}
          testId="folder-gone"
        >
          {text} If it was shared with you, log in to open it.
        </LoginCard>
      </div>
    );
  return (
    <div
      className="mx-auto flex max-w-sm flex-col items-center gap-3 pt-10 text-center"
      data-testid="folder-gone"
    >
      <span className="flex size-11 items-center justify-center rounded-xl bg-muted text-muted-foreground">
        <FolderLockIcon className="size-5" />
      </span>
      <h1 className="text-lg font-semibold tracking-tight">{title}</h1>
      <p className="text-sm text-pretty text-muted-foreground">{text}</p>
      <Button variant="outline" onClick={() => navigate("/")}>
        Go to my docs
      </Button>
    </div>
  );
}

type Dialog =
  | null
  | { type: "share" }
  | { type: "new-folder" }
  | { type: "file-docs" }
  | { type: "rename"; folder: FolderNode }
  | { type: "move-folder"; folder: FolderNode }
  | { type: "delete-folder"; folder: FolderNode }
  | { type: "move-doc"; doc: FolderDocItem }
  | { type: "unfile"; doc: FolderDocItem };

function FolderView({ data, reload }: { data: FolderContentsResponse; reload: () => void }) {
  const session = useSession();
  const now = useNow();
  const me = session.status === "user" ? session.me : null;
  const [dialog, setDialog] = useState<Dialog>(null);
  const [uploading, setUploading] = useState(false);
  const { folder, role, via } = data;
  const caps = folderPageCaps(data, !!me);
  const canOrganise = caps.organise;

  const drop = async (item: DragItem, target: string) => {
    if (item.id === target) return;
    if (item.kind === "folder") {
      const res = await settle(accountApi.updateFolder(item.id, { parentId: target }));
      if (!res.ok) return void toast.error(errorMessage(res.error));
    } else {
      if (!item.from || item.from === target) return;
      const res = await settle(accountApi.fileDoc(target, item.id, item.from));
      if (!res.ok) return void toast.error(errorMessage(res.error));
    }
    toast.success("Moved");
    reload();
  };

  return (
    <div className="grid gap-5" data-testid="folder-page" data-role={role} data-via={via}>
      <header className="grid gap-2">
        <FolderCrumbs data={data} onDrop={canOrganise ? drop : null} />
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <h1 className="flex min-w-0 items-center gap-2 text-2xl font-semibold tracking-tight">
            <FolderOpenIcon className="size-6 shrink-0 text-amber-600 dark:text-amber-400" />
            <span className="truncate" data-testid="folder-title">
              {folder.name}
            </span>
          </h1>
          <Badge variant="secondary" className="gap-1" data-testid="folder-role">
            {via === "link" ? <LinkIcon className="size-3" /> : <UsersIcon className="size-3" />}
            {ROLE_LABEL[role]}
            {via === "link" ? " · via link" : ""}
          </Badge>
          <div className="ml-auto flex flex-wrap items-center gap-1.5">
            {caps.share && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => setDialog({ type: "share" })}
                data-testid="folder-page-share"
              >
                <UserPlusIcon />
                Share
              </Button>
            )}
            {canOrganise && (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setDialog({ type: "new-folder" })}
                  data-testid="folder-page-new-folder"
                >
                  <FolderPlusIcon />
                  New folder
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setDialog({ type: "file-docs" })}
                  data-testid="folder-page-file-docs"
                >
                  <FilePlusIcon />
                  Add documents
                </Button>
                <Button
                  size="sm"
                  onClick={() => setUploading((u) => !u)}
                  aria-expanded={uploading}
                  data-testid="folder-page-upload"
                >
                  <UploadIcon />
                  Upload
                </Button>
              </>
            )}
          </div>
        </div>
        <AccessNote data={data} loggedIn={!!me} />
      </header>

      {uploading && canOrganise && (
        <UploadPanel
          account={{
            folders: [
              {
                id: folder.id,
                name: folder.name,
                parentId: folder.parentId,
                depth: 0,
                path: [folder.name],
                docCount: data.docs.length,
                role,
                workspaceId: folder.workspaceId,
              },
            ],
            currentFolder: folder.id,
            fixedFolder: true,
            onPublished: reload,
          }}
        />
      )}

      <section className="rounded-2xl border bg-card p-2 shadow-xs" aria-label="Contents">
        {data.folders.length === 0 && data.docs.length === 0 ? (
          <div className="flex flex-col items-center px-6 py-10 text-center text-sm text-muted-foreground">
            <span className="mb-3 flex size-10 items-center justify-center rounded-full bg-muted">
              <FolderOpenIcon className="size-4.5" />
            </span>
            <p className="max-w-xs text-pretty">
              {canOrganise
                ? "Nothing here yet. Upload the first document."
                : "Nothing has been shared here yet."}
            </p>
          </div>
        ) : (
          <ul className="grid grid-cols-1" data-testid="folder-contents">
            {data.folders.map((f) => (
              <SubfolderRow
                key={f.id}
                folder={f}
                parentId={folder.id}
                canOrganise={canOrganise}
                canDelete={caps.deleteFolder(f)}
                onAction={(type) => setDialog({ type, folder: f })}
                onDrop={canOrganise ? (item) => void drop(item, f.id) : null}
              />
            ))}
            {data.docs.map((d) => (
              <FolderDocRow
                key={d.id}
                doc={d}
                now={now}
                selfName={me?.name ?? null}
                folderId={folder.id}
                canMove={canOrganise && !d.unavailable}
                canRemove={caps.unfile}
                onAction={(type) => setDialog({ type, doc: d })}
              />
            ))}
          </ul>
        )}
      </section>

      <FolderPageDialog dialog={dialog} data={data} onClose={() => setDialog(null)} reload={reload} />
    </div>
  );
}

function FolderPageDialog({
  dialog,
  data,
  onClose,
  reload,
}: {
  dialog: Dialog;
  data: FolderContentsResponse;
  onClose: () => void;
  reload: () => void;
}) {
  const close = (open: boolean) => !open && onClose();
  const done = () => {
    onClose();
    reload();
  };
  switch (dialog?.type) {
    case "share":
      return <FolderShareDialog folder={data.folder} open onOpenChange={close} onAccessChange={reload} />;
    case "new-folder":
      return (
        <FolderNameDialog
          open
          onOpenChange={close}
          title={`New folder in “${data.folder.name}”`}
          description="Everyone with access to this folder sees it."
          submitLabel="Create"
          onSubmit={async (name) => {
            const res = await settle(accountApi.createFolder({ name, parentId: data.folder.id }));
            if (!res.ok) return errorMessage(res.error);
            done();
            return null;
          }}
        />
      );
    case "file-docs":
      return (
        <FileDocsDialog
          open
          onOpenChange={close}
          folder={data.folder}
          filed={new Set(data.docs.map((d) => d.id))}
          onFiled={reload}
        />
      );
    case "move-doc":
      return (
        <WorkspaceMoveDialog
          data={data}
          title={`Move “${dialog.doc.title || "this document"}” to…`}
          targets={(all) => docTargetsInWorkspace(all, data.folder.id)}
          onClose={onClose}
          onMove={async (target) => {
            const res = await settle(accountApi.fileDoc(target, dialog.doc.id, data.folder.id));
            if (!res.ok) {
              toast.error(errorMessage(res.error));
              return false;
            }
            toast.success("Moved");
            reload();
            return true;
          }}
        />
      );
    case "move-folder":
      return (
        <WorkspaceMoveDialog
          data={data}
          title={`Move “${dialog.folder.name}” to…`}
          targets={(all) => folderTargetsInWorkspace(all, dialog.folder.id, data.folder.id)}
          onClose={onClose}
          onMove={async (target) => {
            const res = await settle(accountApi.updateFolder(dialog.folder.id, { parentId: target }));
            if (!res.ok) {
              toast.error(errorMessage(res.error));
              return false;
            }
            toast.success("Moved");
            reload();
            return true;
          }}
        />
      );
    case "delete-folder":
      return (
        <ConfirmDialog
          open
          onOpenChange={close}
          title={`Delete the folder “${dialog.folder.name}”?`}
          description={`Its documents and subfolders move to “${data.folder.name}”. No document is deleted.`}
          confirmLabel="Delete folder"
          destructive
          onConfirm={async () => {
            const res = await settle(accountApi.deleteFolder(dialog.folder.id));
            if (!res.ok) {
              toast.error(errorMessage(res.error));
              return false;
            }
            toast.success("Folder deleted");
            reload();
            return true;
          }}
        />
      );
    case "rename":
      return (
        <FolderNameDialog
          open
          onOpenChange={close}
          title="Rename folder"
          initial={dialog.folder.name}
          submitLabel="Rename"
          onSubmit={async (name) => {
            const res = await settle(accountApi.updateFolder(dialog.folder.id, { name }));
            if (!res.ok) return errorMessage(res.error);
            done();
            return null;
          }}
        />
      );
    case "unfile":
      return (
        <ConfirmDialog
          open
          onOpenChange={close}
          title={`Remove “${dialog.doc.title || "this document"}” from “${data.folder.name}”?`}
          description="People who reach it only through this shared folder lose access. The document itself is not deleted."
          confirmLabel="Remove from folder"
          destructive
          onConfirm={async () => {
            const res = await settle(accountApi.unfileDoc(data.folder.id, dialog.doc.id));
            if (!res.ok) {
              toast.error(errorMessage(res.error));
              return false;
            }
            toast.success("Removed from the folder");
            reload();
            return true;
          }}
        />
      );
    default:
      return null;
  }
}

/**
 * "Move to…" within the workspace: the folders the caller reaches there are loaded when it opens (a
 * folder link holder has no tree of their own). Moving out of the workspace is an owner right, in My docs.
 */
function WorkspaceMoveDialog({
  data,
  title,
  targets,
  onClose,
  onMove,
}: {
  data: FolderContentsResponse;
  title: string;
  targets: (all: FlatFolder[]) => FlatFolder[];
  onClose: () => void;
  onMove: (target: string) => Promise<boolean>;
}) {
  const [all, setAll] = useState<FlatFolder[] | null>(null);
  useEffect(() => {
    let cancelled = false;
    void workspaceFolders(data, async (id) => {
      const res = await settle(folderApi.contents(id));
      return res.ok ? res.value : null;
    }).then((list) => {
      if (!cancelled) setAll(list);
    });
    return () => {
      cancelled = true;
    };
  }, [data]);
  return (
    <MoveDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={title}
      description="Within this shared folder. Everyone with access to it sees the change."
      tree={[]}
      targets={all ? targets(all) : []}
      loading={!all}
      current={data.folder.id}
      root={false}
      pathPrefix={null}
      emptyNote="There is no other folder here you can move it to."
      onMove={async (t) => (t ? onMove(t) : false)}
    />
  );
}

/** What the visitor can do here, and how to get more (log in, ask to be added). */
function AccessNote({ data, loggedIn }: { data: FolderContentsResponse; loggedIn: boolean }) {
  const session = useSession();
  const editor = atLeast(data.role, "editor");
  const can = editor ? "read, comment on and edit its documents" : "read and comment on its documents";
  let text: ReactNode;
  if (data.via === "member")
    text = (
      <>
        Shared with you: you can {can}
        {editor ? ", upload and organise folders here" : ""}. It is also in{" "}
        <a
          href="/"
          className="underline underline-offset-2 hover:text-foreground"
          onClick={(e) => {
            e.preventDefault();
            navigate("/");
          }}
        >
          My docs
        </a>
        .
      </>
    );
  else if (loggedIn)
    text = `You opened this folder with a link: you can ${can}${editor ? ", upload and organise folders here" : ""}. The link does not make you a member, so it is not in your docs. Ask an owner to add you for that.`;
  else
    text = `You opened this folder with a link: you can ${can} without an account${editor ? ". Log in to upload documents or organise folders" : ""}.`;
  return (
    <div className="grid gap-3">
      <p className="max-w-2xl text-sm text-pretty text-muted-foreground" data-testid="folder-access-note">
        {text}
      </p>
      {!loggedIn && session.status === "anonymous" && editor && (
        <div className="w-full max-w-xs" data-testid="folder-login">
          <ProviderButtons auth={session.auth} returnTo={location.pathname} />
        </div>
      )}
    </div>
  );
}

/** "Clients / Acme": ancestors the visitor can open; each takes dropped docs (organisers). */
function FolderCrumbs({
  data,
  onDrop,
}: {
  data: FolderContentsResponse;
  onDrop: ((item: DragItem, target: string) => void) | null;
}) {
  if (data.path.length === 0) return null;
  return (
    <nav aria-label="Folder path">
      <ol className="flex min-w-0 flex-wrap items-center gap-0.5 text-sm text-muted-foreground">
        {data.path.map((f) => (
          <li key={f.id} className="flex min-w-0 items-center gap-0.5">
            <Crumb id={f.id} label={f.name} onDrop={onDrop} />
            <ChevronRightIcon className="size-3.5 shrink-0" />
          </li>
        ))}
        <li aria-current="page" className="truncate font-medium text-foreground">
          {data.folder.name}
        </li>
      </ol>
    </nav>
  );
}

function Crumb({
  id,
  label,
  onDrop,
}: {
  id: string;
  label: string;
  onDrop: ((item: DragItem, target: string) => void) | null;
}) {
  const drop = useDropTarget((item) => onDrop?.(item, id));
  const href = folderHref(id);
  return (
    <a
      href={href}
      onClick={(e) => {
        e.preventDefault();
        navigate(href);
      }}
      className={cn(
        "truncate rounded-md px-1.5 py-0.5 hover:bg-muted hover:text-foreground",
        drop.over && "bg-primary/10 ring-2 ring-primary/40",
      )}
      {...(onDrop ? drop.props : {})}
    >
      {label}
    </a>
  );
}

const rowBase =
  "group/row relative flex items-center gap-3 rounded-xl px-2.5 py-2.5 transition-colors hover:bg-muted/60 focus-within:bg-muted/60";

function SubfolderRow({
  folder,
  parentId,
  canOrganise,
  canDelete,
  onAction,
  onDrop,
}: {
  folder: FolderNode;
  parentId: string;
  canOrganise: boolean;
  canDelete: boolean;
  onAction: (type: "rename" | "move-folder" | "delete-folder") => void;
  onDrop: ((item: DragItem) => void) | null;
}) {
  const drop = useDropTarget((item) => onDrop?.(item));
  const href = folderHref(folder.id);
  return (
    <li
      className={cn(rowBase, drop.over && "bg-primary/10 ring-2 ring-primary/40")}
      data-testid="folder-page-subfolder"
      data-folder-id={folder.id}
      {...(onDrop ? drop.props : {})}
      {...(canOrganise ? dragSourceProps({ kind: "folder", id: folder.id, from: parentId }) : {})}
    >
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-amber-500/10 text-amber-600 dark:text-amber-400">
        <FolderIcon className="size-4 fill-current/20" />
      </span>
      <div className="min-w-0 flex-1">
        <a
          href={href}
          onClick={(e) => {
            e.preventDefault();
            navigate(href);
          }}
          className="block truncate text-sm font-medium outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-2 focus-visible:after:ring-ring"
        >
          {folder.name}
        </a>
        <p className="text-xs text-muted-foreground">
          {folder.docCount === 0
            ? "No documents"
            : `${folder.docCount} doc${folder.docCount === 1 ? "" : "s"}`}
          {folder.children.length > 0 &&
            ` · ${folder.children.length} folder${folder.children.length === 1 ? "" : "s"}`}
        </p>
      </div>
      {canOrganise && (
        <RowMenu label={`Actions for folder “${folder.name}”`} testId="folder-page-subfolder-actions">
          <DropdownMenuItem onSelect={() => onAction("rename")} data-testid="folder-page-rename">
            <PencilIcon />
            Rename…
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => onAction("move-folder")} data-testid="folder-page-move-folder">
            <FolderInputIcon />
            Move to…
          </DropdownMenuItem>
          {canDelete && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                onSelect={() => onAction("delete-folder")}
                data-testid="folder-page-delete-folder"
              >
                <Trash2Icon />
                Delete folder
              </DropdownMenuItem>
            </>
          )}
        </RowMenu>
      )}
    </li>
  );
}

/** A row's "…" menu: the touch and keyboard way to every action (drag and drop is a shortcut). */
function RowMenu({ label, testId, children }: { label: string; testId: string; children: ReactNode }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="relative shrink-0 text-muted-foreground sm:size-8"
          aria-label={label}
          data-testid={testId}
        >
          <MoreHorizontalIcon />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function FolderDocRow({
  doc,
  now,
  selfName,
  folderId,
  canMove,
  canRemove,
  onAction,
}: {
  doc: FolderDocItem;
  now: number;
  selfName: string | null;
  folderId: string;
  canMove: boolean;
  canRemove: boolean;
  onAction: (type: "move-doc" | "unfile") => void;
}) {
  const href = docHref(doc.id);
  const addedBy = doc.addedBy ? (selfName && doc.addedBy.name === selfName ? "you" : doc.addedBy.name) : null;
  return (
    <li
      className={cn(rowBase, doc.unavailable && "opacity-80")}
      data-testid="folder-page-doc"
      data-doc-id={doc.id}
      data-unavailable={doc.unavailable ? "" : undefined}
      {...(canMove ? dragSourceProps({ kind: "doc", id: doc.id, from: folderId }) : {})}
    >
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border bg-background text-muted-foreground">
        {doc.unavailable ? <BanIcon className="size-4" /> : <FileTextIcon className="size-4" />}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5">
          {doc.unavailable ? (
            <span className="truncate text-sm text-muted-foreground italic">Unavailable document</span>
          ) : (
            <a
              href={href}
              onClick={(e) => {
                if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                e.preventDefault();
                navigate(href);
              }}
              className="min-w-0 truncate text-sm font-medium outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-2 focus-visible:after:ring-ring"
            >
              {doc.title || "Untitled"}
            </a>
          )}
          {doc.role && (
            <Badge variant="secondary" className="relative h-5 shrink-0 px-1.5 text-[11px] font-medium">
              {ROLE_LABEL[doc.role]}
            </Badge>
          )}
        </div>
        {doc.unavailable ? (
          <p className="mt-0.5 truncate text-xs text-muted-foreground">
            {addedBy ? `Filed by ${addedBy}, who` : "Whoever filed it"} no longer shares it.
          </p>
        ) : (
          <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-muted-foreground">
            <span className="truncate">{activityLabel(doc.lastActivity, now, selfName)}</span>
            {doc.openThreads > 0 && (
              <span className="inline-flex items-center gap-1" aria-label={`${doc.openThreads} open threads`}>
                <MessageSquareIcon className="size-3" />
                {doc.openThreads}
              </span>
            )}
            <span className="inline-flex items-center gap-1">
              {doc.linkMode === "restricted" ? (
                <UsersIcon className="size-3" />
              ) : (
                <GlobeIcon className="size-3" />
              )}
              {doc.linkMode === "restricted" ? "Restricted" : "Link"}
            </span>
            {doc.addedBy && (
              <span className="inline-flex min-w-0 items-center gap-1">
                <UserAvatar
                  id={doc.addedBy.id}
                  name={doc.addedBy.name}
                  src={doc.addedBy.avatarUrl}
                  size="xs"
                />
                <span className="truncate">Filed by {addedBy}</span>
              </span>
            )}
          </div>
        )}
      </div>
      {(canMove || canRemove) && (
        <RowMenu
          label={`Actions for “${doc.unavailable ? "unavailable document" : doc.title || "Untitled"}”`}
          testId="folder-page-doc-actions"
        >
          {canMove && (
            <DropdownMenuItem onSelect={() => onAction("move-doc")} data-testid="folder-page-move-doc">
              <FolderInputIcon />
              Move to…
            </DropdownMenuItem>
          )}
          {canMove && canRemove && <DropdownMenuSeparator />}
          {canRemove && (
            <DropdownMenuItem
              variant="destructive"
              onSelect={() => onAction("unfile")}
              data-testid="folder-page-unfile"
            >
              <FolderMinusIcon />
              Remove from folder
            </DropdownMenuItem>
          )}
        </RowMenu>
      )}
    </li>
  );
}
