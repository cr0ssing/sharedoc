import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useNow } from "@/hooks/use-now";
import { accountApi, api, ApiRequestError, errorMessage } from "@/lib/api";
import { docRowTitle, findFolder, folderTrail, moveDocPatch, moveTargets } from "@/lib/doc-list";
import { removeOwnedDoc } from "@/lib/owned";
import { useMe } from "@/lib/session";
import { cn, settle } from "@/lib/utils";
import type { DocListItem, FolderNode } from "@sharedoc/shared";
import {
  ChevronRightIcon,
  FolderIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  HistoryIcon,
  HomeIcon,
  InboxIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { toast } from "sonner";
import { useDropTarget, type DragItem } from "./dnd";
import { DocRow, FolderRow, type DocRowActions, type FolderRowActions } from "./doc-row";
import { ConfirmDialog, FolderNameDialog, MoveDialog } from "./folder-dialogs";
import { mutate, type DocLists } from "./use-doc-lists";

type DialogState =
  | null
  | { type: "new-folder" }
  | { type: "rename-folder"; folder: FolderNode }
  | { type: "move-folder"; folder: FolderNode }
  | { type: "delete-folder"; folder: FolderNode }
  | { type: "move-doc"; doc: DocListItem }
  | { type: "remove-doc"; doc: DocListItem }
  | { type: "delete-doc"; doc: DocListItem };

function folderError(err: unknown) {
  if (err instanceof ApiRequestError && err.code === "folder-exists")
    return "A folder with this name already exists here.";
  if (err instanceof ApiRequestError && err.code === "folder-too-deep")
    return "Folders cannot be nested this deep.";
  if (err instanceof ApiRequestError && err.code === "folder-cycle")
    return "A folder cannot be moved into itself.";
  return errorMessage(err);
}

/**
 * "My docs" (folder tree + the docs of one folder) and "Recent" for the logged-in user. Both sections
 * are items of the caller's grid (`display: contents`), so the caller can put things beside My docs.
 */
export function MyDocs({ lists }: { lists: DocLists }) {
  const { tree, folder, docs, recent, reload, openFolder } = lists;
  const now = useNow();
  const selfName = useMe()?.name ?? null;
  const [dialog, setDialog] = useState<DialogState>(null);

  const drop = (item: DragItem, target: string | null) => void moveItem(item, target, reload);
  const docActions: DocRowActions = {
    move: (doc) => setDialog({ type: "move-doc", doc }),
    pin: (doc, pinned) =>
      void mutate(
        accountApi.patchDoc(doc.id, { pinned }),
        reload,
        pinned ? "Pinned to My docs" : "Moved back to Recent",
      ),
    remove: (doc) => setDialog({ type: "remove-doc", doc }),
    delete: (doc) => setDialog({ type: "delete-doc", doc }),
  };
  const folderActions: FolderRowActions = {
    open: openFolder,
    rename: (f) => setDialog({ type: "rename-folder", folder: f }),
    move: (f) => setDialog({ type: "move-folder", folder: f }),
    remove: (f) => setDialog({ type: "delete-folder", folder: f }),
    drop,
  };
  const rows = { now, selfName, actions: docActions };

  return (
    <div className="contents">
      <section
        className="flex min-w-0 flex-col rounded-2xl border bg-card shadow-xs"
        id="my-docs"
        data-testid="account-docs"
        aria-labelledby="my-docs-title"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
          <h2 id="my-docs-title" className="text-sm font-semibold">
            My docs
          </h2>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setDialog({ type: "new-folder" })}
            data-testid="new-folder"
          >
            <FolderPlusIcon />
            New folder
          </Button>
        </div>
        <div className="grid flex-1 grid-cols-1 md:grid-cols-[13rem_minmax(0,1fr)]">
          <nav className="hidden border-r p-2 md:block" aria-label="Folders">
            <FolderTree tree={tree} selected={folder} onSelect={openFolder} onDrop={drop} />
          </nav>
          <div className="min-w-0 p-2">
            <Breadcrumb tree={tree ?? []} folder={folder} onOpen={openFolder} onDrop={drop} />
            <FolderContents
              tree={tree}
              folder={folder}
              docs={docs}
              folderActions={folderActions}
              rows={rows}
            />
          </div>
        </div>
      </section>
      <RecentSection recent={recent} rows={rows} />
      <MyDocsDialog
        dialog={dialog}
        onClose={() => setDialog(null)}
        tree={tree ?? []}
        currentFolder={folder}
        reload={reload}
        openFolder={openFolder}
      />
    </div>
  );
}

type RowProps = { now: number; selfName: string | null; actions: DocRowActions };

/** Drag and drop: a doc is filed into the folder, a folder moves under it. */
async function moveItem(item: DragItem, target: string | null, reload: () => void) {
  if (item.kind === "doc") {
    await mutate(accountApi.patchDoc(item.id, moveDocPatch({ list: item.list ?? "mine" }, target)), reload);
    return;
  }
  const res = await settle(accountApi.updateFolder(item.id, { parentId: target }));
  if (res.ok) reload();
  else toast.error(folderError(res.error));
}

/** The subfolders and docs of the folder being shown. */
function FolderContents({
  tree,
  folder,
  docs,
  folderActions,
  rows,
}: {
  tree: FolderNode[] | null;
  folder: string | null;
  docs: DocListItem[] | null;
  folderActions: FolderRowActions;
  rows: RowProps;
}) {
  if (docs === null || tree === null)
    return (
      <div className="grid gap-2 p-2">
        <Skeleton className="h-12 w-full rounded-xl" />
        <Skeleton className="h-12 w-full rounded-xl" />
      </div>
    );
  const subfolders = folder ? (findFolder(tree, folder)?.children ?? []) : tree;
  if (subfolders.length === 0 && docs.length === 0)
    return folder ? (
      <Empty icon={<FolderOpenIcon />}>
        This folder is empty. Drag documents here, or use “Move to folder…” in a document’s menu.
      </Empty>
    ) : (
      <Empty icon={<InboxIcon />}>
        Documents you upload while logged in, are added to, or open with an edit link show up here.
      </Empty>
    );
  return (
    <ul className="grid grid-cols-1" data-testid="doc-list">
      {subfolders.map((f) => (
        <FolderRow key={f.id} folder={f} actions={folderActions} />
      ))}
      {docs.map((d) => (
        <DocRow key={d.id} doc={d} {...rows} />
      ))}
    </ul>
  );
}

function RecentSection({ recent, rows }: { recent: DocListItem[] | null; rows: RowProps }) {
  return (
    <section
      className="min-w-0 self-start rounded-2xl border bg-card shadow-xs"
      data-testid="recent-docs"
      aria-labelledby="recent-title"
    >
      <div className="flex items-center gap-2 border-b px-4 py-3">
        <HistoryIcon className="size-4 text-muted-foreground" />
        <h2 id="recent-title" className="text-sm font-semibold">
          Recent
        </h2>
        <span className="text-xs text-muted-foreground">Opened by you, not in My docs</span>
      </div>
      <div className="p-2">
        {recent === null && <Skeleton className="m-2 h-12 rounded-xl" />}
        {recent?.length === 0 && (
          <Empty icon={<HistoryIcon />}>Documents you open through a link appear here.</Empty>
        )}
        {!!recent?.length && (
          <ul className="grid grid-cols-1">
            {recent.map((d) => (
              <DocRow key={d.id} doc={d} {...rows} />
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

interface DialogProps {
  onClose: () => void;
  tree: FolderNode[];
  /** The folder My docs shows (new folders go there). */
  currentFolder: string | null;
  reload: () => void;
  openFolder: (id: string | null) => void;
}

/** The one open dialog: new / rename / move / delete folder, move, remove, leave or delete a doc. */
function MyDocsDialog({ dialog, ...props }: DialogProps & { dialog: DialogState }) {
  switch (dialog?.type) {
    case "new-folder":
      return <NewFolderDialog {...props} />;
    case "rename-folder":
      return <RenameFolderDialog folder={dialog.folder} {...props} />;
    case "move-folder":
      return <MoveFolderDialog folder={dialog.folder} {...props} />;
    case "delete-folder":
      return <DeleteFolderDialog folder={dialog.folder} {...props} />;
    case "move-doc":
      return <MoveDocDialog doc={dialog.doc} {...props} />;
    case "remove-doc":
      return <RemoveDocDialog doc={dialog.doc} {...props} />;
    case "delete-doc":
      return <DeleteDocDialog doc={dialog.doc} {...props} />;
    default:
      return null;
  }
}

const closeOn = (onClose: () => void) => (open: boolean) => {
  if (!open) onClose();
};

function NewFolderDialog({ onClose, tree, currentFolder, reload }: DialogProps) {
  const current = currentFolder ? findFolder(tree, currentFolder) : null;
  return (
    <FolderNameDialog
      open
      onOpenChange={closeOn(onClose)}
      title={current ? `New folder in “${current.name}”` : "New folder"}
      submitLabel="Create"
      onSubmit={async (name) => {
        const res = await settle(accountApi.createFolder({ name, parentId: currentFolder }));
        if (!res.ok) return folderError(res.error);
        onClose();
        reload();
        return null;
      }}
    />
  );
}

function RenameFolderDialog({ folder, onClose, reload }: DialogProps & { folder: FolderNode }) {
  return (
    <FolderNameDialog
      open
      onOpenChange={closeOn(onClose)}
      title="Rename folder"
      initial={folder.name}
      submitLabel="Rename"
      onSubmit={async (name) => {
        const res = await settle(accountApi.updateFolder(folder.id, { name }));
        if (!res.ok) return folderError(res.error);
        onClose();
        reload();
        return null;
      }}
    />
  );
}

function MoveFolderDialog({ folder, onClose, tree, reload }: DialogProps & { folder: FolderNode }) {
  return (
    <MoveDialog
      open
      onOpenChange={closeOn(onClose)}
      title={`Move “${folder.name}”`}
      tree={tree}
      targets={moveTargets(tree, folder.id)}
      current={folder.parentId}
      onMove={async (target) => {
        const res = await settle(accountApi.updateFolder(folder.id, { parentId: target }));
        if (!res.ok) {
          toast.error(folderError(res.error));
          return false;
        }
        reload();
        return true;
      }}
    />
  );
}

function DeleteFolderDialog({
  folder,
  onClose,
  tree,
  reload,
  openFolder,
  currentFolder,
}: DialogProps & { folder: FolderNode }) {
  const parent = folder.parentId ? findFolder(tree, folder.parentId) : null;
  return (
    <ConfirmDialog
      open
      onOpenChange={closeOn(onClose)}
      title={`Delete “${folder.name}”?`}
      description={`Its documents and subfolders move to ${parent ? `“${parent.name}”` : "the top level"}. No document is deleted.`}
      confirmLabel="Delete folder"
      destructive
      onConfirm={async () => {
        const ok = await mutate(accountApi.deleteFolder(folder.id), reload, "Folder deleted");
        if (ok && currentFolder === folder.id) openFolder(folder.parentId);
        return ok;
      }}
    />
  );
}

function MoveDocDialog({ doc, onClose, tree, reload }: DialogProps & { doc: DocListItem }) {
  return (
    <MoveDialog
      open
      onOpenChange={closeOn(onClose)}
      title={`Move “${docRowTitle(doc)}”`}
      tree={tree}
      current={doc.list === "mine" ? doc.folderId : undefined}
      onMove={(target) => mutate(accountApi.patchDoc(doc.id, moveDocPatch(doc, target)), reload, "Moved")}
    />
  );
}

function RemoveDocDialog({ doc, onClose, reload }: DialogProps & { doc: DocListItem }) {
  const title = docRowTitle(doc);
  const leave = !!doc.role;
  const description = !leave
    ? "It disappears from this list until you open it again."
    : doc.linkMode === "restricted"
      ? "You give up your access. To open it again, an owner has to add you back."
      : "You give up your role on it. You can still open it with its link, as a viewer.";
  return (
    <ConfirmDialog
      open
      onOpenChange={closeOn(onClose)}
      title={leave ? `Leave “${title}”?` : `Remove “${title}” from Recent?`}
      description={description}
      confirmLabel={leave ? "Leave" : "Remove"}
      destructive={leave}
      onConfirm={() =>
        mutate(accountApi.removeDoc(doc.id), reload, leave ? "You left the document" : "Removed")
      }
    />
  );
}

/** Deletes the doc for everyone (owners only), and drops this browser's edit token for it. */
function DeleteDocDialog({ doc, onClose, reload }: DialogProps & { doc: DocListItem }) {
  return (
    <ConfirmDialog
      open
      onOpenChange={closeOn(onClose)}
      title={`Delete “${docRowTitle(doc)}”?`}
      description="This permanently deletes every version, page and comment, for everyone. Anyone viewing it right now will be told it was deleted. This cannot be undone."
      confirmLabel="Delete document"
      destructive
      onConfirm={() =>
        mutate(
          api.deleteDoc(doc.id).then(() => removeOwnedDoc(doc.id)),
          reload,
          "Document deleted",
        )
      }
    />
  );
}

function Empty({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col items-center px-6 py-10 text-center text-sm text-muted-foreground">
      <span className="mb-3 flex size-10 items-center justify-center rounded-full bg-muted [&_svg]:size-4.5">
        {icon}
      </span>
      <p className="max-w-xs text-pretty">{children}</p>
    </div>
  );
}

/** "My docs / clients / acme": each part opens that folder and takes drops. */
function Breadcrumb({
  tree,
  folder,
  onOpen,
  onDrop,
}: {
  tree: FolderNode[];
  folder: string | null;
  onOpen: (id: string | null) => void;
  onDrop: (item: DragItem, target: string | null) => void;
}) {
  const trail = folderTrail(tree, folder);
  return (
    <nav aria-label="Folder path" className="px-1.5 pt-1 pb-2">
      <ol className="flex min-w-0 flex-wrap items-center gap-0.5 text-sm">
        <Crumb
          id={null}
          label="My docs"
          current={!folder}
          onOpen={onOpen}
          onDrop={onDrop}
          icon={<HomeIcon />}
        />
        {trail.map((f, i) => (
          <li key={f.id} className="flex min-w-0 items-center gap-0.5">
            <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <Crumb
              id={f.id}
              label={f.name}
              current={i === trail.length - 1}
              onOpen={onOpen}
              onDrop={onDrop}
              bare
            />
          </li>
        ))}
      </ol>
    </nav>
  );
}

function Crumb({
  id,
  label,
  current,
  onOpen,
  onDrop,
  icon,
  bare,
}: {
  id: string | null;
  label: string;
  current: boolean;
  onOpen: (id: string | null) => void;
  onDrop: (item: DragItem, target: string | null) => void;
  icon?: ReactNode;
  bare?: boolean;
}) {
  const drop = useDropTarget((item) => onDrop(item, id));
  const button = (
    <button
      type="button"
      onClick={() => onOpen(id)}
      aria-current={current ? "page" : undefined}
      className={cn(
        "inline-flex min-w-0 items-center gap-1 rounded-md px-1.5 py-0.5 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-3.5",
        current ? "font-medium text-foreground" : "text-muted-foreground",
        drop.over && "bg-primary/10 ring-2 ring-primary/40",
      )}
      {...drop.props}
    >
      {icon}
      <span className="truncate">{label}</span>
    </button>
  );
  return bare ? button : <li className="flex min-w-0 items-center">{button}</li>;
}

/** The folder tree beside the list (wide screens). */
function FolderTree({
  tree,
  selected,
  onSelect,
  onDrop,
}: {
  tree: FolderNode[] | null;
  selected: string | null;
  onSelect: (id: string | null) => void;
  onDrop: (item: DragItem, target: string | null) => void;
}) {
  // ancestors of the open folder start expanded; a click on a chevron overrides that
  const ancestors = new Set(folderTrail(tree ?? [], selected).map((f) => f.id));
  const [toggled, setToggled] = useState<Map<string, boolean>>(() => new Map());
  const isOpen = (id: string) => toggled.get(id) ?? (ancestors.has(id) && id !== selected);
  const toggle = (id: string) => setToggled((prev) => new Map(prev).set(id, !isOpen(id)));
  if (!tree)
    return (
      <div className="grid gap-1.5 p-1">
        <Skeleton className="h-6 w-full" />
        <Skeleton className="h-6 w-3/4" />
      </div>
    );
  // Native nested lists with disclosure buttons (no ARIA tree): Tab moves through the folders,
  // each chevron says whether its subfolders are shown, the open folder is marked as current.
  return (
    <ul className="grid gap-px text-sm" data-testid="folder-tree">
      <TreeItem
        id={null}
        label="My docs"
        selected={selected === null}
        onSelect={onSelect}
        onDrop={onDrop}
        icon={<HomeIcon />}
      />
      {tree.map((f) => (
        <TreeBranch
          key={f.id}
          folder={f}
          selected={selected}
          isOpen={isOpen}
          toggle={toggle}
          onSelect={onSelect}
          onDrop={onDrop}
        />
      ))}
    </ul>
  );
}

function TreeBranch({
  folder,
  selected,
  isOpen,
  toggle,
  onSelect,
  onDrop,
}: {
  folder: FolderNode;
  selected: string | null;
  isOpen: (id: string) => boolean;
  toggle: (id: string) => void;
  onSelect: (id: string | null) => void;
  onDrop: (item: DragItem, target: string | null) => void;
}) {
  const open = isOpen(folder.id);
  const childrenId = `folder-tree-${folder.id}`;
  return (
    <TreeItem
      id={folder.id}
      label={folder.name}
      selected={selected === folder.id}
      disclosure={
        folder.children.length > 0 ? { open, controls: childrenId, onToggle: () => toggle(folder.id) } : null
      }
      onSelect={onSelect}
      onDrop={onDrop}
      icon={selected === folder.id ? <FolderOpenIcon /> : <FolderIcon />}
    >
      {open && folder.children.length > 0 && (
        <ul id={childrenId} className="grid gap-px pl-3">
          {folder.children.map((c) => (
            <TreeBranch
              key={c.id}
              folder={c}
              selected={selected}
              isOpen={isOpen}
              toggle={toggle}
              onSelect={onSelect}
              onDrop={onDrop}
            />
          ))}
        </ul>
      )}
    </TreeItem>
  );
}

function TreeItem({
  id,
  label,
  selected,
  disclosure,
  onSelect,
  onDrop,
  icon,
  children,
}: {
  id: string | null;
  label: string;
  selected: boolean;
  /** Folders with subfolders: the chevron that shows or hides them (undefined for the top level). */
  disclosure?: { open: boolean; controls: string; onToggle: () => void } | null;
  onSelect: (id: string | null) => void;
  onDrop: (item: DragItem, target: string | null) => void;
  icon: ReactNode;
  children?: ReactNode;
}) {
  const drop = useDropTarget((item) => {
    if (item.kind === "folder" && item.id === id) return;
    onDrop(item, id);
  });
  return (
    <li className="grid min-w-0 gap-px">
      <div
        className={cn(
          "flex min-w-0 items-center rounded-md",
          selected ? "bg-primary/10 text-primary" : "text-foreground/80 hover:bg-muted",
          drop.over && "bg-primary/10 ring-2 ring-primary/40",
        )}
        {...drop.props}
      >
        {disclosure ? (
          <button
            type="button"
            aria-expanded={disclosure.open}
            aria-controls={disclosure.open ? disclosure.controls : undefined}
            aria-label={`Subfolders of ${label}`}
            onClick={disclosure.onToggle}
            className="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="tree-toggle"
          >
            <ChevronRightIcon
              className={cn("size-3.5 transition-transform", disclosure.open && "rotate-90")}
            />
          </button>
        ) : (
          <span className={id === null ? "w-1" : "w-5 shrink-0"} />
        )}
        <button
          type="button"
          onClick={() => onSelect(id)}
          aria-current={selected ? "page" : undefined}
          className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md py-1 pr-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-3.5 [&_svg]:shrink-0"
          data-testid="tree-item"
        >
          {icon}
          <span className="truncate">{label}</span>
        </button>
      </div>
      {children}
    </li>
  );
}
