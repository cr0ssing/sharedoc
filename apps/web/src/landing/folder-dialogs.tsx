import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { flattenFolders, type FlatFolder } from "@/lib/doc-list";
import { cn, withBusy } from "@/lib/utils";
import { LIMITS, type FolderNode } from "@sharedoc/shared";
import { FolderIcon, HomeIcon, LoaderCircleIcon, UsersIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

/** New folder / rename: one name. `onSubmit` resolves to an error message, or null when done. */
export function FolderNameDialog({
  open,
  onOpenChange,
  title,
  description,
  initial = "",
  submitLabel,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  initial?: string;
  submitLabel: string;
  onSubmit: (name: string) => Promise<string | null>;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-sm">
        {open && (
          <NameForm
            title={title}
            description={description}
            initial={initial}
            submitLabel={submitLabel}
            onSubmit={onSubmit}
            onCancel={() => onOpenChange(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function NameForm({
  title,
  description,
  initial,
  submitLabel,
  onSubmit,
  onCancel,
}: {
  title: string;
  description?: string;
  initial: string;
  submitLabel: string;
  onSubmit: (name: string) => Promise<string | null>;
  onCancel: () => void;
}) {
  const [name, setName] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const clean = name.trim();
  const invalid = clean.includes("/") || clean === "." || clean === "..";
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!clean || invalid) return;
    setError(await withBusy(setBusy, () => onSubmit(clean)));
  };
  return (
    <form className="grid gap-4" onSubmit={(e) => void submit(e)}>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        {description && <DialogDescription>{description}</DialogDescription>}
      </DialogHeader>
      <div className="grid gap-2">
        <Label htmlFor="folder-name">Name</Label>
        <Input
          id="folder-name"
          autoFocus
          autoComplete="off"
          maxLength={LIMITS.maxFolderNameLength}
          value={name}
          aria-invalid={error || invalid ? true : undefined}
          onChange={(e) => {
            setName(e.target.value);
            setError(null);
          }}
        />
        {(error || invalid) && (
          <p className="text-sm text-destructive">
            {error ?? "Folder names cannot contain “/” or be “.” or “..”."}
          </p>
        )}
      </div>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          type="submit"
          disabled={!clean || invalid || busy || clean === initial}
          data-testid="folder-name-submit"
        >
          {busy && <LoaderCircleIcon className="animate-spin" />}
          {submitLabel}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** Pick a folder (or the top level) to move a doc or a folder into. */
export function MoveDialog({
  open,
  onOpenChange,
  title,
  targets,
  tree,
  current,
  onMove,
  root = true,
  description = "Filing it in a folder changes nothing for other people.",
  pathPrefix = "My docs",
  loading = false,
  emptyNote,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  /** Allowed targets; defaults to every folder of `tree`. */
  targets?: FlatFolder[];
  tree: FolderNode[];
  /** Where the item is now (null = top level, undefined = nowhere yet, e.g. a Recent doc). */
  current?: string | null;
  onMove: (target: string | null) => Promise<boolean>;
  /** The top level of My docs is a target (moving out of a shared folder needs its owner role). */
  root?: boolean;
  /** First segment of each target's accessible name (null: the target's path alone). */
  pathPrefix?: string | null;
  /** The targets are still being loaded. */
  loading?: boolean;
  /** Shown under the targets when there is no other place to move to. */
  emptyNote?: string;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-sm">
        {open && (
          <MoveForm
            title={title}
            description={description}
            targets={targets ?? flattenFolders(tree)}
            root={root}
            current={current}
            pathPrefix={pathPrefix}
            loading={loading}
            emptyNote={emptyNote}
            onMove={async (t) => {
              if (await onMove(t)) onOpenChange(false);
            }}
            onCancel={() => onOpenChange(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function MoveForm({
  title,
  description,
  targets,
  root,
  current,
  pathPrefix,
  loading,
  emptyNote,
  onMove,
  onCancel,
}: {
  title: string;
  description: string;
  pathPrefix: string | null;
  loading: boolean;
  emptyNote?: string;
  root: boolean;
  targets: FlatFolder[];
  current: string | null | undefined;
  onMove: (target: string | null) => Promise<void>;
  onCancel: () => void;
}) {
  const [target, setTarget] = useState<string | null | undefined>(
    current !== undefined && (current !== null || root) ? current : root ? null : undefined,
  );
  const [busy, setBusy] = useState(false);
  /** `fullName`: the whole path, so folders of the same name under different parents stay distinct. */
  const option = (
    id: string | null,
    depth: number,
    icon: ReactNode,
    label: string,
    fullName: string,
    shared = false,
  ) => (
    <label
      key={id ?? "root"}
      className={cn(
        "flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-muted has-[:checked]:bg-primary/10 has-[:checked]:text-primary has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
      )}
      style={{ paddingLeft: `${0.5 + depth * 1}rem` }}
    >
      <input
        type="radio"
        name="move-target"
        className="sr-only"
        checked={target === id}
        onChange={() => setTarget(id)}
        aria-label={id === current ? `${fullName} (current)` : fullName}
      />
      {icon}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {shared && <UsersIcon className="size-3.5 shrink-0 text-muted-foreground" aria-label="Shared" />}
      {id === current && <span className="text-xs text-muted-foreground">current</span>}
    </label>
  );
  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (target !== undefined) void withBusy(setBusy, () => onMove(target));
      }}
    >
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </DialogHeader>
      <fieldset
        className="grid max-h-72 gap-0.5 overflow-y-auto rounded-lg border p-1"
        data-testid="move-targets"
      >
        <legend className="sr-only">Destination</legend>
        {root &&
          option(
            null,
            0,
            <HomeIcon className="size-4 shrink-0 text-muted-foreground" />,
            "My docs (top level)",
            "My docs (top level)",
          )}
        {targets.map((f) =>
          option(
            f.id,
            f.depth + 1,
            <FolderIcon className="size-4 shrink-0 text-muted-foreground" />,
            f.name,
            [...(pathPrefix ? [pathPrefix] : []), ...f.path].join(" / "),
            !!f.workspaceId,
          ),
        )}
        {loading && (
          <p className="flex items-center gap-2 px-2 py-1.5 text-xs text-muted-foreground" role="status">
            <LoaderCircleIcon className="size-3.5 animate-spin" />
            Loading folders…
          </p>
        )}
        {!loading && !root && targets.length <= 1 && (
          <p className="px-2 py-1.5 text-xs text-muted-foreground" data-testid="move-empty">
            {emptyNote ?? "Only owners of the shared folder can move things out of it."}
          </p>
        )}
      </fieldset>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          type="submit"
          disabled={busy || loading || target === current || target === undefined}
          data-testid="move-submit"
        >
          {busy && <LoaderCircleIcon className="animate-spin" />}
          Move here
        </Button>
      </DialogFooter>
    </form>
  );
}

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  destructive,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: ReactNode;
  confirmLabel: string;
  destructive?: boolean;
  onConfirm: () => Promise<boolean>;
}) {
  const [busy, setBusy] = useState(false);
  const confirm = async () => {
    if (await withBusy(setBusy, onConfirm)) onOpenChange(false);
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            type="button"
            variant={destructive ? "destructive" : "default"}
            disabled={busy}
            data-testid="confirm"
            onClick={() => void confirm()}
          >
            {busy && <LoaderCircleIcon className="animate-spin" />}
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
