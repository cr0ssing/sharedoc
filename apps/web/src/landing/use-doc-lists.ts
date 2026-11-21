import { accountApi, ApiRequestError, errorMessage } from "@/lib/api";
import { settle } from "@/lib/utils";
import type { DocListItem, FolderNode } from "@sharedoc/shared";
import { useEffect, useState } from "react";
import { toast } from "sonner";

export interface DocLists {
  /** The folder being shown; null = the top level of My docs. */
  folder: string | null;
  openFolder: (id: string | null) => void;
  tree: FolderNode[] | null;
  /** Docs directly in `folder`. */
  docs: DocListItem[] | null;
  recent: DocListItem[] | null;
  reload: () => void;
}

/** My docs (folder tree + the docs of one folder) and Recent of the logged-in user. */
export function useDocLists(): DocLists {
  const [folder, setFolder] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const [tree, setTree] = useState<FolderNode[] | null>(null);
  const [docs, setDocs] = useState<{ folder: string | null; items: DocListItem[] } | null>(null);
  const [recent, setRecent] = useState<DocListItem[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      settle(accountApi.folders()),
      settle(accountApi.docs("mine", folder ?? "root")),
      settle(accountApi.docs("recent")),
    ]).then(([f, d, r]) => {
      if (cancelled) return;
      if (f.ok) setTree(f.value.folders);
      if (d.ok) setDocs({ folder, items: d.value.docs });
      else if (d.error instanceof ApiRequestError && d.error.status === 404) setFolder(null); // folder gone
      if (r.ok) setRecent(r.value.docs);
      const failed = [f, d, r].find(
        (x) => !x.ok && !(x.error instanceof ApiRequestError && x.error.status === 404),
      );
      if (failed && !failed.ok)
        toast.error("Could not load your documents", { description: errorMessage(failed.error) });
    });
    return () => {
      cancelled = true;
    };
  }, [folder, version]);

  return {
    folder,
    openFolder: setFolder,
    tree,
    // while another folder loads, keep showing nothing rather than the previous folder's docs
    docs: docs && docs.folder === folder ? docs.items : null,
    recent,
    reload: () => setVersion((v) => v + 1),
  };
}

/** Runs a list mutation; toasts failures (with the server's wording) and reloads on success. */
export async function mutate(
  promise: Promise<unknown>,
  reload: () => void,
  success?: string,
): Promise<boolean> {
  const res = await settle(promise);
  if (!res.ok) {
    const err = res.error;
    const message =
      err instanceof ApiRequestError && err.code === "last-owner"
        ? "You are the only owner. Make someone else owner first, or delete the document."
        : errorMessage(err);
    toast.error(message);
    return false;
  }
  if (success) toast.success(success);
  reload();
  return true;
}
