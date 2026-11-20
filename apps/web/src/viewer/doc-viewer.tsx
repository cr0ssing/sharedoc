import { api, ApiRequestError, errorMessage, getAccessToken } from "@/lib/api";
import { addOwnedDoc, getEditToken } from "@/lib/owned";
import { settle } from "@/lib/utils";
import type { DocMeta } from "@sharedoc/shared";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { DocWorkspace } from "./doc-workspace";
import { DeletedScreen, ErrorScreen, NotFound, PasswordScreen, ViewerSkeleton } from "./status-screens";

export type UnlockedMeta = Extract<DocMeta, { locked: false }>;
/** Why the workspace had to be left: access was lost, or the document is gone. */
export type GoneReason = "locked" | "not-found" | "deleted";

type MetaState =
  | { status: "loading" }
  | { status: "ok"; meta: UnlockedMeta }
  | { status: "locked" }
  | { status: "not-found" }
  | { status: "expired" }
  | { status: "deleted" }
  | { status: "error"; message: string };

/**
 * Meta for the viewer. When this browser owns a protected document (edit token in localStorage) and
 * has no access token yet, exchange the edit token for one first: the live room's WebSocket cannot
 * send the edit-token header, so the owner would otherwise be locked out of it.
 */
async function loadMeta(id: string): Promise<MetaState> {
  const res = await settle(api.getMeta(id));
  if (!res.ok) {
    const err = res.error;
    if (err instanceof ApiRequestError && (err.status === 404 || err.code === "not-found"))
      return { status: "not-found" };
    if (err instanceof ApiRequestError && (err.status === 410 || err.code === "expired"))
      return { status: "expired" };
    if (err instanceof ApiRequestError && err.code === "locked") return { status: "locked" };
    return { status: "error", message: errorMessage(err) };
  }
  const meta = res.value;
  if (meta.locked) return { status: "locked" };
  if (meta.protected && meta.owner && !getAccessToken(id)) await settle(api.unlockAsOwner(id));
  return { status: "ok", meta };
}

/**
 * Opened through an edit link (`/d/:id/edit#<editToken>`): check the token with the server and, when it
 * is this doc's edit token, remember it like a doc uploaded from this browser (owner features, Share →
 * edit link, "Your documents"). An invalid link only says so; the doc still opens read-only.
 */
function claimEditLink(id: string, token: string | null): Promise<void> {
  // Effect re-runs (StrictMode, reloads) share one check, so its toast shows once.
  const key = `${id}#${token}`;
  let pending = claims.get(key);
  if (!pending) {
    pending = checkEditLink(id, token).finally(() => claims.delete(key));
    claims.set(key, pending);
  }
  return pending;
}
const claims = new Map<string, Promise<void>>();

async function checkEditLink(id: string, token: string | null): Promise<void> {
  if (!token) {
    toast.error("This edit link is incomplete", {
      description: "The edit token after “#” is missing or malformed. The document opens read-only.",
    });
    return;
  }
  if (getEditToken(id) === token) return;
  const res = await settle(api.getMetaWithEditToken(id, token));
  if (!res.ok) return; // not found, expired, offline…: the regular meta load reports it
  const meta = res.value;
  if (meta.locked || !meta.owner) {
    toast.error("This edit link is not valid", {
      description: "Its edit token does not belong to this document. The document opens read-only.",
    });
    return;
  }
  addOwnedDoc({ id, editToken: token, title: meta.title || id, createdAt: meta.createdAt });
  toast.success("Edit link opened", {
    description:
      "This browser is now an owner: it can share the edit link, change the password or expiry and delete the document.",
  });
}

export function DocViewer({
  id,
  page,
  version,
  edit,
  editToken,
}: {
  id: string;
  page: string | null;
  version: number | null;
  /** Reached through an edit link… */
  edit: boolean;
  /** …carrying this (well-formed) edit token. */
  editToken: string | null;
}) {
  const [state, setState] = useState<MetaState>({ status: "loading" });
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void (edit ? claimEditLink(id, editToken) : Promise.resolve())
      .then(() => loadMeta(id))
      .then((next) => {
        if (cancelled) return;
        setState(next);
        if (next.status === "ok") document.title = `${next.meta.title || "Untitled"} · sharedoc`;
      });
    return () => {
      cancelled = true;
    };
  }, [id, reloadKey, edit, editToken]);

  const reload = () => setReloadKey((k) => k + 1);

  switch (state.status) {
    case "loading":
      return <ViewerSkeleton />;
    case "locked":
      return <PasswordScreen id={id} onUnlocked={reload} />;
    case "not-found":
      return <NotFound />;
    case "expired":
      return <NotFound expired />;
    case "deleted":
      return <DeletedScreen />;
    case "error":
      return <ErrorScreen message={state.message} onRetry={reload} />;
    case "ok":
      return (
        <DocWorkspace
          meta={state.meta}
          routePage={page}
          routeVersion={version}
          onMetaChange={(meta) => setState({ status: "ok", meta })}
          onReloadMeta={reload}
          onGone={(why) => setState({ status: why })}
        />
      );
  }
}
