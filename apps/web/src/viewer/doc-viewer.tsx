import { api, ApiRequestError, errorMessage, getAccessToken } from "@/lib/api";
import { settle } from "@/lib/utils";
import type { DocMeta } from "@sharedoc/shared";
import { useEffect, useState } from "react";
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

export function DocViewer({
  id,
  page,
  version,
}: {
  id: string;
  page: string | null;
  version: number | null;
}) {
  const [state, setState] = useState<MetaState>({ status: "loading" });
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void loadMeta(id).then((next) => {
      if (cancelled) return;
      setState(next);
      if (next.status === "ok") document.title = `${next.meta.title || "Untitled"} · sharedoc`;
    });
    return () => {
      cancelled = true;
    };
  }, [id, reloadKey]);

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
