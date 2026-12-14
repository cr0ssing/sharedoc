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
import { accountApi, errorMessage } from "@/lib/api";
import { docRowTitle, fileCandidates } from "@/lib/doc-list";
import { cn, settle, withBusy } from "@/lib/utils";
import type { DocListItem } from "@sharedoc/shared";
import { CheckIcon, FileTextIcon, LoaderCircleIcon, SearchIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";

/**
 * "Add documents" on a shared folder's page (logged-in editors): file docs of the caller's own lists
 * there. Filing passes the caller's own rights on to the folder's members and link holders.
 */
export function FileDocsDialog({
  open,
  onOpenChange,
  folder,
  filed,
  onFiled,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  folder: { id: string; name: string };
  /** Docs filed in the folder already. */
  filed: ReadonlySet<string>;
  onFiled: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" data-testid="file-docs-dialog">
        {open && (
          <FileDocsForm
            folder={folder}
            filed={filed}
            onDone={() => {
              onOpenChange(false);
              onFiled();
            }}
            onCancel={() => onOpenChange(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

type Lists =
  { state: "loading" } | { state: "ok"; lists: DocListItem[][] } | { state: "error"; message: string };

function FileDocsForm({
  folder,
  filed,
  onDone,
  onCancel,
}: {
  folder: { id: string; name: string };
  filed: ReadonlySet<string>;
  onDone: () => void;
  onCancel: () => void;
}) {
  const [lists, setLists] = useState<Lists>({ state: "loading" });
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void Promise.all([settle(accountApi.docs("mine")), settle(accountApi.docs("recent"))]).then(
      ([mine, recent]) => {
        if (cancelled) return;
        if (!mine.ok) return setLists({ state: "error", message: errorMessage(mine.error) });
        setLists({ state: "ok", lists: [mine.value.docs, ...(recent.ok ? [recent.value.docs] : [])] });
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);
  const candidates =
    lists.state === "ok" ? { state: "ok" as const, docs: fileCandidates(lists.lists, filed) } : lists;

  const q = query.trim().toLowerCase();
  const shown =
    candidates.state === "ok"
      ? candidates.docs.filter((d) => !q || docRowTitle(d).toLowerCase().includes(q))
      : [];
  const toggle = (id: string) =>
    setPicked((p) => {
      const next = new Set(p);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const submit = async () => {
    const ids = [...picked];
    const results = await Promise.all(ids.map((id) => settle(accountApi.fileDoc(folder.id, id))));
    const failed = results.flatMap((r) => (r.ok ? [] : [r.error]));
    const added = results.length - failed.length;
    if (added > 0) toast.success(added === 1 ? "Added 1 document" : `Added ${added} documents`);
    if (failed.length > 0)
      toast.error(
        failed.length === 1
          ? "One document could not be added"
          : `${failed.length} documents could not be added`,
        { description: errorMessage(failed[0]) },
      );
    if (added > 0) onDone();
  };

  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (picked.size > 0) void withBusy(setBusy, submit);
      }}
    >
      <DialogHeader>
        <DialogTitle>Add documents to “{folder.name}”</DialogTitle>
        <DialogDescription>
          Everyone with access to this folder can open them with the rights you have on them, up to their role
          on the folder. Only owners of the folder can take them out again.
        </DialogDescription>
      </DialogHeader>
      {candidates.state === "ok" && candidates.docs.length > 6 && (
        <div className="relative">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            className="pl-8"
            placeholder="Filter by title"
            aria-label="Filter documents by title"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      )}
      <fieldset
        className="grid max-h-80 gap-0.5 overflow-y-auto rounded-lg border p-1"
        data-testid="file-docs-candidates"
      >
        <legend className="sr-only">Documents to add</legend>
        {candidates.state === "loading" && (
          <p className="flex items-center gap-2 px-2 py-2 text-sm text-muted-foreground" role="status">
            <LoaderCircleIcon className="size-4 animate-spin" />
            Loading your documents…
          </p>
        )}
        {candidates.state === "error" && (
          <p className="px-2 py-2 text-sm text-destructive" role="alert">
            Could not load your documents: {candidates.message}
          </p>
        )}
        {candidates.state === "ok" && candidates.docs.length === 0 && (
          <p className="px-2 py-2 text-sm text-muted-foreground" data-testid="file-docs-empty">
            None of your documents can be added: they are all here already, or you only reach them through
            shared folders.
          </p>
        )}
        {candidates.state === "ok" && candidates.docs.length > 0 && shown.length === 0 && (
          <p className="px-2 py-2 text-sm text-muted-foreground">No document matches.</p>
        )}
        {shown.map((d) => {
          const checked = picked.has(d.id);
          return (
            <label
              key={d.id}
              className={cn(
                "flex min-h-11 cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-sm hover:bg-muted has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring",
                checked && "bg-primary/10",
              )}
              data-testid="file-docs-candidate"
            >
              <input type="checkbox" className="sr-only" checked={checked} onChange={() => toggle(d.id)} />
              <span
                aria-hidden
                className={cn(
                  "flex size-4.5 shrink-0 items-center justify-center rounded border",
                  checked ? "border-primary bg-primary text-primary-foreground" : "bg-background",
                )}
              >
                {checked && <CheckIcon className="size-3.5" />}
              </span>
              <FileTextIcon className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">{docRowTitle(d)}</span>
            </label>
          );
        })}
      </fieldset>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" disabled={busy || picked.size === 0} data-testid="file-docs-submit">
          {busy && <LoaderCircleIcon className="animate-spin" />}
          {picked.size > 1 ? `Add ${picked.size} documents` : "Add document"}
        </Button>
      </DialogFooter>
    </form>
  );
}
