import { useSyncExternalStore } from "react";

/** A tiny history router: only `/` and `/d/:id` exist. */
export type Route =
  | { name: "landing" }
  | { name: "doc"; id: string; page: string | null; version: number | null }
  | { name: "not-found" };

const listeners = new Set<() => void>();
function notify() {
  for (const l of listeners) l();
}
window.addEventListener("popstate", notify);

function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}

const getHref = () => location.pathname + location.search;

export function useLocationHref() {
  return useSyncExternalStore(subscribe, getHref, getHref);
}

export function parseRoute(href: string): Route {
  const url = new URL(href, location.origin);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (path === "/") return { name: "landing" };
  const m = /^\/d\/([A-Za-z0-9_-]{4,64})$/.exec(path);
  if (m) {
    const v = Number(url.searchParams.get("version"));
    return {
      name: "doc",
      id: m[1]!,
      page: url.searchParams.get("page"),
      version: Number.isInteger(v) && v > 0 ? v : null,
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

export function docHref(id: string, opts: { page?: string | null; version?: number | null } = {}) {
  const q = new URLSearchParams();
  if (opts.page) q.set("page", opts.page);
  if (opts.version) q.set("version", String(opts.version));
  const s = q.toString();
  return `/d/${id}${s ? `?${s}` : ""}`;
}
