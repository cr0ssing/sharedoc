import { api, ApiRequestError, errorMessage } from "@/lib/api";
import type { DocMeta } from "@sharedoc/shared";
import { useEffect, useState } from "react";
import { DocWorkspace } from "./doc-workspace";
import { DeletedScreen, ErrorScreen, NotFound, PasswordScreen, ViewerSkeleton } from "./status-screens";

export type UnlockedMeta = Extract<DocMeta, { locked: false }>;

type MetaState =
  | { status: "loading" }
  | { status: "ok"; meta: UnlockedMeta }
  | { status: "locked" }
  | { status: "not-found" }
  | { status: "expired" }
  | { status: "deleted" }
  | { status: "error"; message: string };

export function DocViewer({ id, page, version }: { id: string; page: string | null; version: number | null }) {
  const [state, setState] = useState<MetaState>({ status: "loading" });
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    api.getMeta(id).then(
      (meta) => {
        if (cancelled) return;
        if (meta.locked) setState({ status: "locked" });
        else {
          setState({ status: "ok", meta });
          document.title = `${meta.title || "Untitled"} · sharedoc`;
        }
      },
      (err) => {
        if (cancelled) return;
        if (err instanceof ApiRequestError && (err.status === 404 || err.code === "not-found")) setState({ status: "not-found" });
        else if (err instanceof ApiRequestError && (err.status === 410 || err.code === "expired")) setState({ status: "expired" });
        else if (err instanceof ApiRequestError && err.code === "locked") setState({ status: "locked" });
        else setState({ status: "error", message: errorMessage(err) });
      },
    );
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
