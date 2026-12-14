import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { useCopy } from "@/hooks/use-copy";
import { accountApi, errorMessage } from "@/lib/api";
import { settle, withBusy } from "@/lib/utils";
import type { FolderLink, FolderLinkRole } from "@sharedoc/shared";
import {
  CheckIcon,
  CopyIcon,
  EyeIcon,
  LinkIcon,
  LoaderCircleIcon,
  MoreHorizontalIcon,
  PencilIcon,
  RefreshCwIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { ConfirmDialog } from "./folder-dialogs";

const LINK_ROLES: { role: FolderLinkRole; label: string; hint: string }[] = [
  {
    role: "viewer",
    label: "Viewer link",
    hint: "Opens the folder and its documents to read and comment, without logging in.",
  },
  {
    role: "editor",
    label: "Editor link",
    hint: "Also edits its documents. Uploading and organising need a login.",
  },
];

type Loaded =
  { state: "loading" } | { state: "error"; message: string } | { state: "ok"; links: FolderLink[] };

/**
 * A shared folder's links (owners only): one viewer and one editor link, each created, copied, replaced
 * (the old link stops working at once) or revoked here. Links open the folder's whole subtree.
 */
export function FolderLinksSection({ folderId, onChange }: { folderId: string; onChange: () => void }) {
  const [loaded, setLoaded] = useState<Loaded>({ state: "loading" });
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let cancelled = false;
    void settle(accountApi.folderLinks(folderId)).then((res) => {
      if (cancelled) return;
      setLoaded(
        res.ok
          ? { state: "ok", links: res.value.links }
          : { state: "error", message: errorMessage(res.error) },
      );
    });
    return () => {
      cancelled = true;
    };
  }, [folderId, version]);
  /** `shared`: the change may have shared a personal folder (a new link), so My docs reloads too. */
  const reload = (shared: boolean) => {
    setVersion((v) => v + 1);
    if (shared) onChange();
  };
  return (
    <div className="grid gap-2" data-testid="folder-links">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">Links</h3>
        <span className="text-xs text-muted-foreground">Open every subfolder too</span>
      </div>
      {loaded.state === "loading" ? (
        <div className="grid gap-2">
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
        </div>
      ) : loaded.state === "error" ? (
        <p className="text-sm text-destructive">Could not load the links: {loaded.message}</p>
      ) : (
        <ul className="-mx-2 grid grid-cols-1">
          {LINK_ROLES.map((r) => (
            <LinkRow
              key={r.role}
              folderId={folderId}
              meta={r}
              link={loaded.links.find((l) => l.role === r.role) ?? null}
              onChange={reload}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function LinkRow({
  folderId,
  meta,
  link,
  onChange,
}: {
  folderId: string;
  meta: (typeof LINK_ROLES)[number];
  link: FolderLink | null;
  onChange: (shared: boolean) => void;
}) {
  const { copied, copy } = useCopy();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<"rotate" | "revoke" | null>(null);
  const create = async (rotate: boolean) => {
    const res = await withBusy(setBusy, () => settle(accountApi.putFolderLink(folderId, meta.role)));
    if (!res.ok) {
      toast.error(rotate ? "Could not replace the link" : "Could not create the link", {
        description: errorMessage(res.error),
      });
      return false;
    }
    await copy(res.value.url);
    toast.success(rotate ? `New ${meta.label.toLowerCase()} copied` : `${meta.label} created and copied`, {
      description: rotate ? "The old link stopped working." : undefined,
    });
    onChange(!rotate);
    return true;
  };
  const revoke = async () => {
    const res = await withBusy(setBusy, () => settle(accountApi.revokeFolderLink(folderId, meta.role)));
    if (!res.ok) {
      toast.error("Could not revoke the link", { description: errorMessage(res.error) });
      return false;
    }
    toast.success(`${meta.label} revoked`);
    onChange(false);
    return true;
  };
  return (
    <li
      className="flex items-center gap-3 rounded-lg px-2 py-2 hover:bg-muted/50"
      data-testid="folder-link"
      data-role={meta.role}
      data-active={link ? "" : undefined}
    >
      <span className="hidden size-9 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground sm:flex">
        {meta.role === "editor" ? <PencilIcon className="size-4" /> : <EyeIcon className="size-4" />}
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium">
          {meta.label}
          {!link && <span className="font-normal text-muted-foreground"> · off</span>}
        </p>
        <p className="text-xs text-pretty text-muted-foreground">{meta.hint}</p>
      </div>
      {link ? (
        <div className="flex shrink-0 items-center gap-0.5">
          <Button
            variant="outline"
            size="sm"
            aria-label={`Copy ${meta.label.toLowerCase()}`}
            onClick={() => void copy(link.url, "Link copied")}
            data-testid="folder-link-copy"
          >
            {copied ? <CheckIcon /> : <CopyIcon />}
            <span className="hidden sm:inline">Copy</span>
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                className="text-muted-foreground"
                disabled={busy}
                aria-label={`More for the ${meta.label.toLowerCase()}`}
                data-testid="folder-link-menu"
              >
                {busy ? <LoaderCircleIcon className="animate-spin" /> : <MoreHorizontalIcon />}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-60">
              <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
                Created {new Date(link.createdAt).toLocaleDateString()}
                {link.createdBy ? ` by ${link.createdBy.name}` : ""}
              </DropdownMenuLabel>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => setConfirm("rotate")} data-testid="folder-link-rotate">
                <RefreshCwIcon />
                Replace with a new link
              </DropdownMenuItem>
              <DropdownMenuItem
                variant="destructive"
                onSelect={() => setConfirm("revoke")}
                data-testid="folder-link-revoke"
              >
                <Trash2Icon />
                Revoke link
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      ) : (
        <Button
          variant="outline"
          size="sm"
          className="shrink-0"
          disabled={busy}
          onClick={() => void create(false)}
          data-testid="folder-link-create"
        >
          {busy ? <LoaderCircleIcon className="animate-spin" /> : <LinkIcon />}
          Create
        </Button>
      )}
      <ConfirmDialog
        open={confirm !== null}
        onOpenChange={(open) => !open && setConfirm(null)}
        title={
          confirm === "rotate"
            ? `Replace the ${meta.label.toLowerCase()}?`
            : `Revoke the ${meta.label.toLowerCase()}?`
        }
        description={
          confirm === "rotate"
            ? "Everyone who opened the folder through the current link loses that access at once. The new link is copied for you to share again."
            : "Everyone who opened the folder through it loses that access at once. People with a role on the folder keep theirs."
        }
        confirmLabel={confirm === "rotate" ? "Replace link" : "Revoke link"}
        destructive
        onConfirm={() => (confirm === "rotate" ? create(true) : revoke())}
      />
    </li>
  );
}
