import { useSyncExternalStore } from "react";

import { EDIT_TOKEN_RE, editUrlFor } from "@sharedoc/shared";

/**
 * A tiny history router: only `/`, `/d/:id`, `/d/:id/edit`, `/imprint`, `/privacy`, and with login
 * `/account` and `/activate` (CLI device approval, `?code=`) exist. The edit
 * route is the viewer reached through an edit link (`/d/:id/edit#<editToken>`); the token stays in the
 * fragment.
 */
export type Route =
  | { name: "landing" }
  | { name: "imprint" }
  | { name: "privacy" }
  | { name: "account" }
  | { name: "activate"; code: string | null }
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
  /** Spike (docs/concept-snapshot-previews.md, phase 0): the capture corpus page, `/spike/capture`. */
  | { name: "spike-capture" }
  | { name: "not-found" };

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
  if (path === "/spike/capture") return { name: "spike-capture" };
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
  return { name: "not-found" };
}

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
 * stays on `/d/:id/edit` and keeps the token fragment, so the address bar remains the edit link.
 */
export function docHref(id: string, opts: { page?: string | null; version?: number | null } = {}) {
  const q = new URLSearchParams();
  if (opts.page) q.set("page", opts.page);
  if (opts.version) q.set("version", String(opts.version));
  const s = q.toString();
  const editing = location.pathname.replace(/\/+$/, "") === `/d/${id}/edit`;
  return `/d/${id}${editing ? "/edit" : ""}${s ? `?${s}` : ""}${editing ? location.hash : ""}`;
}

/** The edit link for a doc: read-only link + `/edit#<editToken>`. */
export function editLink(id: string, editToken: string): string {
  return editUrlFor(`${location.origin}/d/${id}`, editToken);
}
