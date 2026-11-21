import { LOGIN_ERROR_PARAM, loginErrorSchema, loginUrl, type AboutAuth, type Me } from "@sharedoc/shared";
import { useEffect } from "react";
import { toast } from "sonner";
import { aboutStore, loadAbout } from "./about";
import { accountApi, ApiRequestError } from "./api";
import { navigate } from "./router";
import { createStore, useStore } from "./store";
import { settle } from "./utils";

/**
 * Who is using the app:
 * - `loading`: `/api/about` or `/api/me` is still on its way;
 * - `off`: the instance has no login providers (the UI is exactly as without accounts);
 * - `anonymous`: login exists, nobody is logged in;
 * - `user`: logged in as `me`.
 */
export type Session =
  | { status: "loading" }
  | { status: "off" }
  | { status: "anonymous"; auth: AboutAuth }
  | { status: "user"; auth: AboutAuth; me: Me };

export const sessionStore = createStore<Session>({ status: "loading" });
let started = false;

function start() {
  if (started) return;
  started = true;
  loadAbout();
  const settleAuth = async () => {
    const { auth } = aboutStore.get();
    if (auth === undefined) return false;
    if (auth === null) {
      sessionStore.set({ status: "off" });
      return true;
    }
    const res = await settle(accountApi.me());
    if (res.ok) sessionStore.set({ status: "user", auth, me: res.value });
    else if (res.error instanceof ApiRequestError && res.error.status === 401)
      sessionStore.set({ status: "anonymous", auth });
    // Offline or a server error: behave as logged out rather than hiding the app.
    else sessionStore.set({ status: "anonymous", auth });
    return true;
  };
  void settleAuth().then((done) => {
    if (done) return;
    const off = aboutStore.subscribe(() => {
      if (aboutStore.get().auth === undefined) return;
      off();
      void settleAuth();
    });
  });
}

/** The current session; loads `/api/about` and `/api/me` once per page load. */
export function useSession(): Session {
  start();
  return useStore(sessionStore);
}

/** The logged-in account, or null (also while loading and with login off). */
export function getMe(): Me | null {
  const s = sessionStore.get();
  return s.status === "user" ? s.me : null;
}

export function useMe(): Me | null {
  const s = useSession();
  return s.status === "user" ? s.me : null;
}

/** Where a login started here should come back to: the current page without a stale login error. */
export function currentReturnTo(): string {
  const url = new URL(location.href);
  url.searchParams.delete(LOGIN_ERROR_PARAM);
  // The edit token in the fragment never leaves the browser, not even in a returnTo.
  return url.pathname + url.search;
}

export function loginHref(provider: string, returnTo = currentReturnTo()): string {
  return loginUrl(provider, returnTo);
}

/** Ends the session and reloads, so realtime connections and lists are re-authenticated. */
export async function logout() {
  const res = await settle(accountApi.logout());
  if (!res.ok) {
    toast.error("Could not log out", { description: res.error instanceof Error ? res.error.message : "" });
    return;
  }
  location.reload();
}

/** The account is gone (deleted, or its session revoked here): back to a logged-out app. */
export function forgetSession() {
  const s = sessionStore.get();
  if (s.status === "user") sessionStore.set({ status: "anonymous", auth: s.auth });
}

const LOGIN_ERRORS: Record<string, string> = {
  "state-mismatch": "The login expired or was started in another tab. Please try again.",
  "provider-error": "The login provider reported an error, or the login was cancelled.",
  "invalid-response": "The login provider sent an answer sharedoc could not accept.",
  "unknown-provider": "This login provider is not configured on this server.",
};

/** Human wording for a `?loginError=` value. */
export function loginErrorMessage(code: string): string {
  const known = loginErrorSchema.safeParse(code);
  return known.success ? LOGIN_ERRORS[known.data]! : "The login did not work. Please try again.";
}

/** A `?loginError=` the server appended after a failed login, taken once at page load. */
let pendingLoginError: string | null = new URL(location.href).searchParams.get(LOGIN_ERROR_PARAM);

/** Shows `?loginError=` as a toast and drops it from the URL. */
export function useLoginErrorToast() {
  useEffect(() => {
    const code = pendingLoginError;
    if (!code) return;
    const url = new URL(location.href);
    if (url.searchParams.has(LOGIN_ERROR_PARAM)) {
      url.searchParams.delete(LOGIN_ERROR_PARAM);
      navigate(url.pathname + url.search + url.hash, { replace: true });
    }
    // after the Toaster mounted (and only once, also under StrictMode's double effects)
    const t = setTimeout(() => {
      pendingLoginError = null;
      toast.error("Login failed", { id: "login-error", description: loginErrorMessage(code) });
    });
    return () => clearTimeout(t);
  }, []);
}
