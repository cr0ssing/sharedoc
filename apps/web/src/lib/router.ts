import { useSyncExternalStore } from "react";

import { EDIT_TOKEN_RE, editUrlFor } from "@sharedoc/shared";

/**
 * A tiny history router: only `/`, `/d/:id`, `/d/:id/edit`, `/f/:id` (a shared folder, `#<folder link>`),
 * `/imprint`, `/privacy`, and with login
 * `/account`, `/activate` (CLI device approval, `?code=`) and `/authorize` (MCP login consent,
 * `?request=` or `?error=`) exist. The edit
 * route is the viewer reached through an edit link (`/d/:id/edit#<editToken>`); the token stays in the
 * fragment.
 */
export type Route =
  | { name: "landing" }
  | { name: "imprint" }
  | { name: "privacy" }
  | { name: "account" }
  | { name: "activate"; code: string | null }
  | { name: "authorize"; request: string | null; error: string | null }
  | {
      name: "doc";
      id: string;
      page: string | null;
      version: number | null;
      /** Reached through an edit link (`/d/:id/edit`)… */
      edit: boolean;
      /** …and the well-formed edit token from its fragment, if any. */
      editToken: string | null;
    }
  | {
      /** A folder (`/f/:id`), opened through a folder link (`/f/:id#sdf_…`) or by a member. */
      name: "folder";
      id: string;
      /** The folder link token from the fragment, if any. */
      token: string | null;
    }
  | { name: "not-found" };

/** Shape of a folder link token (`sdf_…`) in a folder link's fragment. */
const FOLDER_LINK_TOKEN_RE = /^sdf_[0-9a-z]{12}\.[A-Za-z0-9_-]{43}$/;

const listeners = new Set<() => void>();
function notify() {
  for (const l of listeners) l();
}
window.addEventListener("popstate", notify);
// A fragment-only change (another edit link pasted into the same tab) is part of the route too.
window.addEventListener("hashchange", notify);

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

const getHref = () => location.pathname + location.search + location.hash;

export function useLocationHref() {
  return useSyncExternalStore(subscribe, getHref, getHref);
}

export function parseRoute(href: string): Route {
  const url = new URL(href, location.origin);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (path === "/") return { name: "landing" };
  if (path === "/imprint" || path === "/privacy" || path === "/account")
    return { name: path.slice(1) as "imprint" | "privacy" | "account" };
  if (path === "/activate") return { name: "activate", code: url.searchParams.get("code") };
  if (path === "/authorize")
    return {
      name: "authorize",
      request: url.searchParams.get("request"),
      error: url.searchParams.get("error"),
    };
  const m = /^\/d\/([A-Za-z0-9_-]{4,64})(\/edit)?$/.exec(path);
  if (m) {
    const v = Number(url.searchParams.get("version"));
    return {
      name: "doc",
      id: m[1]!,
      page: url.searchParams.get("page"),
      version: Number.isInteger(v) && v > 0 ? v : null,
      edit: !!m[2],
      editToken: m[2] && EDIT_TOKEN_RE.test(url.hash.slice(1)) ? url.hash.slice(1) : null,
    };
  }
  const f = /^\/f\/([A-Za-z0-9_-]{1,64})$/.exec(path);
  if (f) {
    const hash = url.hash.slice(1);
    return { name: "folder", id: f[1]!, token: FOLDER_LINK_TOKEN_RE.test(hash) ? hash : null };
  }
  return { name: "not-found" };
}

/** In-app href of a folder page. */
export const folderHref = (id: string) => `/f/${encodeURIComponent(id)}`;

export function useRoute(): Route {
  return parseRoute(useLocationHref());
}

export function navigate(href: string, opts: { replace?: boolean } = {}) {
  if (href === getHref()) return;
  if (opts.replace) history.replaceState(null, "", href);
  else history.pushState(null, "", href);
  notify();
}

/**
 * Viewer href for a doc. While the viewer was opened through this doc's edit link, in-app navigation
 * stays on `/d/:id/edit` and keeps the token fragment, so the address bar remains the edit link. In
 * fullscreen (`?fullscreen=1`) navigating within the same doc stays in fullscreen.
 */
export function docHref(id: string, opts: { page?: string | null; version?: number | null } = {}) {
  const q = new URLSearchParams();
  if (opts.page) q.set("page", opts.page);
  if (opts.version) q.set("version", String(opts.version));
  const path = location.pathname.replace(/\/+$/, "");
  const editing = path === `/d/${id}/edit`;
  const sameDoc = editing || path === `/d/${id}`;
  if (sameDoc && isFullscreenSearch(location.search)) q.set(FULLSCREEN_PARAM, "1");
  const s = q.toString();
  return `/d/${id}${editing ? "/edit" : ""}${s ? `?${s}` : ""}${editing ? location.hash : ""}`;
}

/** Query parameter of the viewer's fullscreen mode (`?fullscreen=1`). */
const FULLSCREEN_PARAM = "fullscreen";

function isFullscreenSearch(search: string) {
  return new URLSearchParams(search).get(FULLSCREEN_PARAM) === "1";
}

/** Whether the current URL asks for the viewer's fullscreen mode. */
export function useFullscreenParam(): boolean {
  return isFullscreenSearch(new URL(useLocationHref(), location.origin).search);
}

/** Enter or leave the viewer's fullscreen mode: only the query parameter changes (no history entry). */
export function setFullscreenParam(on: boolean) {
  const url = new URL(location.href);
  if (on) url.searchParams.set(FULLSCREEN_PARAM, "1");
  else url.searchParams.delete(FULLSCREEN_PARAM);
  navigate(url.pathname + url.search + url.hash, { replace: true });
}

/** The edit link for a doc: read-only link + `/edit#<editToken>`. */
export function editLink(id: string, editToken: string): string {
  return editUrlFor(`${location.origin}/d/${id}`, editToken);
}
