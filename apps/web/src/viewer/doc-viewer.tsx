import { api, ApiRequestError, errorMessage } from "@/lib/api";
import { renewFolderLinks } from "@/lib/folder-access";
import { addOwnedDoc, getEditToken } from "@/lib/owned";
import { editTokenAccepted } from "@/lib/permissions";
import { useSessionEpoch } from "@/lib/session";
import { settle } from "@/lib/utils";
import type { DocMeta } from "@sharedoc/shared";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { DocWorkspace } from "./doc-workspace";
import {
  DeletedScreen,
  ErrorScreen,
  NotFound,
  PasswordScreen,
  RestrictedScreen,
  ViewerSkeleton,
} from "./status-screens";
import { ensureSocketAccess } from "./use-live-room";

export type UnlockedMeta = Extract<DocMeta, { locked: false }>;
/** Why the workspace had to be left: access was lost, or the document is gone. */
export type GoneReason = "locked" | "restricted" | "not-found" | "deleted";
type RestrictedMeta = Extract<DocMeta, { reason: "restricted" }>;

type MetaState =
  | { status: "loading" }
  | { status: "ok"; meta: UnlockedMeta }
  | { status: "locked" }
  | { status: "restricted"; meta: RestrictedMeta | null }
  | { status: "not-found" }
  | { status: "expired" }
  | { status: "deleted" }
  | { status: "error"; message: string };

/**
 * Meta for the viewer. When this browser holds the edit token of a protected or restricted document,
 * exchange it for an edit access token first (unless it has one): the live room's WebSocket cannot
 * send the edit-token header, so the holder would otherwise be locked out of it.
 */
async function loadMeta(id: string): Promise<MetaState> {
  const first = await loadMetaOnce(id);
  // No access (or none any more): the doc may be in a shared folder whose cookie expired. Renew the
  // folder links kept in this browser (throttled, sent only to this origin) and look once more.
  if (needsAccess(first) && (await renewFolderLinks({ force: true }))) return loadMetaOnce(id);
  return first;
}

function needsAccess(s: MetaState) {
  return s.status === "restricted" || s.status === "not-found";
}

async function loadMetaOnce(id: string): Promise<MetaState> {
  const res = await settle(api.getMeta(id));
  if (!res.ok) {
    const err = res.error;
    if (err instanceof ApiRequestError && (err.status === 404 || err.code === "not-found"))
      return { status: "not-found" };
    if (err instanceof ApiRequestError && (err.status === 410 || err.code === "expired"))
      return { status: "expired" };
    if (err instanceof ApiRequestError && err.code === "locked") return { status: "locked" };
    if (err instanceof ApiRequestError && err.code === "restricted")
      return { status: "restricted", meta: null };
    return { status: "error", message: errorMessage(err) };
  }
  const meta = res.value;
  if (meta.locked && meta.reason === "restricted") return { status: "restricted", meta };
  if (meta.locked) return { status: "locked" };
  await ensureSocketAccess(meta);
  return { status: "ok", meta };
}

/**
 * Opened through an edit link (`/d/:id/edit#<editToken>`): check the token with the server and, when it
 * is this doc's edit token, remember it like a doc uploaded from this browser (owner features, Share →
 * edit link, "Your documents"). An invalid link only says so; the doc still opens read-only.
 */
function claimEditLink(id: string, token: string | null): Promise<void> {
  // Effect re-runs (StrictMode, meta reloads, a login in another tab) share one check per page load,
  // so its toast shows once.
  const key = `${id}#${token}`;
  let pending = claims.get(key);
  if (!pending) {
    pending = checkEditLink(id, token);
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
  // Servers with accounts say in `editToken` whether the token was accepted (`owner` is also true for
  // an owner account presenting a wrong token); servers without accounts only send `owner`.
  if (meta.locked || !editTokenAccepted(meta)) {
    toast.error("This edit link is not valid", {
      description: "Its edit token does not belong to this document. The document opens read-only.",
    });
    return;
  }
  addOwnedDoc({ id, editToken: token, title: meta.title || id, createdAt: meta.createdAt });
  toast.success("Edit link opened", {
    description:
      meta.owner && !meta.viaFolder
        ? "This browser is now an owner: it can share the edit link, change the password or expiry and delete the document."
        : "This browser now has editor rights: it can share the edit link and publish new versions. The document's owners keep sharing, password, expiry and deletion.",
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
  // A login or logout (also in another tab): re-check what the caller may do now.
  const epoch = useSessionEpoch();
  const [seenEpoch, setSeenEpoch] = useState(epoch);
  if (epoch !== seenEpoch) {
    setSeenEpoch(epoch);
    setReloadKey((k) => k + 1);
  }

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
    case "restricted":
      // null: the access was lost while viewing (realtime close); load what the caller may do now
      return state.meta ? <RestrictedScreen meta={state.meta} /> : <ViewerSkeleton />;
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
          onGone={(why) => {
            if (why === "restricted") {
              toast.error("You no longer have access to this document", { id: "access-removed" });
              reload();
            } else setState({ status: why });
          }}
        />
      );
  }
}
