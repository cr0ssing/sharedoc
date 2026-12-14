/**
 * Folder links this browser opened (`/f/:id#sdf_…`), kept so the folder stays open across visits and
 * logins: POST /api/folder-links/access exchanges a link for an HttpOnly cookie (one per folder and
 * role) that expires; with the links kept here the app can get fresh cookies by itself, also when a doc
 * of the folder is opened directly. Per browser, in localStorage.
 *
 * Every valid link is kept, one per folder and role: opening a folder's viewer link after its editor
 * link keeps the editor link (the stronger rights stay), and revoking the editor link leaves the viewer
 * one working. A link is forgotten only when the server refuses that very token (revoked, replaced or
 * unknown). Tokens are only ever sent to this origin's POST /api/folder-links/access, in the body.
 */
import type { FolderLinkRole } from "@sharedoc/shared";
import { folderApi } from "./api";
import { settle } from "./utils";

const KEY = "sharedoc.folderLinks";
/** Renew a cookie this long before it expires (clock skew, a request in flight). */
const RENEW_MARGIN_MS = 60_000;
/** A forced renewal (every kept link, expired or not) runs at most this often. */
const FORCE_INTERVAL_MS = 30_000;
/** Links kept per folder: one per role, plus room for a legacy entry of unknown role. */
const MAX_PER_FOLDER = 3;

export interface StoredFolderLink {
  token: string;
  /** Unknown for links kept by older versions (until they are renewed). */
  role: FolderLinkRole | null;
  /** When the cookie made from it expires (ms since epoch); null = unknown. */
  expiresAt: number | null;
}

type Stored = Record<string, StoredFolderLink[]>;

const isRole = (v: unknown): v is FolderLinkRole => v === "viewer" || v === "editor";
const isToken = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 200;

function parseEntry(v: unknown): StoredFolderLink | null {
  // Older versions kept one bare token per folder.
  if (isToken(v)) return { token: v, role: null, expiresAt: null };
  if (!v || typeof v !== "object") return null;
  const { token, role, expiresAt } = v as Partial<Record<keyof StoredFolderLink, unknown>>;
  if (!isToken(token)) return null;
  return {
    token,
    role: isRole(role) ? role : null,
    expiresAt: typeof expiresAt === "number" && Number.isFinite(expiresAt) ? expiresAt : null,
  };
}

function read(): Stored {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "{}") as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    const out: Stored = {};
    for (const [id, raw] of Object.entries(v as Record<string, unknown>)) {
      const entries = (Array.isArray(raw) ? raw : [raw])
        .map(parseEntry)
        .filter((e): e is StoredFolderLink => !!e);
      if (entries.length) out[id] = entries.slice(-MAX_PER_FOLDER);
    }
    return out;
  } catch {
    return {};
  }
}

function write(v: Stored) {
  try {
    const clean = Object.fromEntries(Object.entries(v).filter(([, e]) => e.length > 0));
    if (Object.keys(clean).length === 0) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, JSON.stringify(clean));
  } catch {
    /* private mode: the cookie alone still works until it expires */
  }
}

/**
 * Keeps a working link. A link of the same role for the same folder is replaced (a rotated link: the
 * old token no longer works), links of other roles stay.
 */
export function rememberFolderLink(
  folderId: string,
  token: string,
  role: FolderLinkRole | null = null,
  expiresAt: number | null = null,
) {
  const all = read();
  const kept = (all[folderId] ?? []).filter((e) => e.token !== token && (role === null || e.role !== role));
  all[folderId] = [...kept, { token, role, expiresAt }].slice(-MAX_PER_FOLDER);
  write(all);
}

/** Forgets one link (the server refused it); the folder's other links stay. */
export function forgetFolderLink(folderId: string, token: string) {
  const all = read();
  all[folderId] = (all[folderId] ?? []).filter((e) => e.token !== token);
  write(all);
}

export function storedFolderLinks(): Stored {
  return read();
}

/**
 * Exchanges a folder link for its folder cookie. `false` when the server refuses it (revoked, replaced
 * or unknown): that link is forgotten then. Network and server errors keep it (`"error"`).
 */
export async function openFolderLink(folderId: string, token: string): Promise<boolean | "error"> {
  const res = await settle(folderApi.access(token));
  if (res.ok) {
    const at = Date.parse(res.value.expiresAt);
    // The folder in the response is the link's folder; the id from the address is only a hint.
    rememberFolderLink(res.value.folder.id, token, res.value.role, Number.isFinite(at) ? at : null);
    if (res.value.folder.id !== folderId) forgetFolderLink(folderId, token);
    return true;
  }
  const status = (res.error as { status?: number }).status;
  if (status === 404) {
    forgetFolderLink(folderId, token);
    return false;
  }
  return "error";
}

let renewing: Promise<boolean> | null = null;
/** When this tab last forced a renewal; also in sessionStorage, so reloads do not reset the throttle. */
const FORCED_KEY = "sharedoc.folderLinks.forcedAt";
let lastForced = 0;
function forcedAt(): number {
  try {
    const v = Number(sessionStorage.getItem(FORCED_KEY));
    return Math.max(lastForced, Number.isFinite(v) ? v : 0);
  } catch {
    return lastForced;
  }
}
function setForcedAt(t: number) {
  lastForced = t;
  try {
    if (t) sessionStorage.setItem(FORCED_KEY, String(t));
    else sessionStorage.removeItem(FORCED_KEY);
  } catch {
    /* storage unavailable: the in-memory value still throttles */
  }
}

/**
 * Renews the cookies of the kept folder links; true when any was renewed. By default only links whose
 * cookie expired (or may have: unknown expiry) are sent, so calling it after every failed load cannot
 * loop: once renewed, nothing is due until the cookies expire again. `force` (the cookies may be gone
 * although they have not expired, e.g. cleared by the browser) sends every kept link, at most once per
 * `FORCE_INTERVAL_MS`. Concurrent calls share one run.
 */
export function renewFolderLinks(opts: { force?: boolean } = {}): Promise<boolean> {
  if (renewing) return renewing;
  const now = Date.now();
  const force = !!opts.force && now - forcedAt() >= FORCE_INTERVAL_MS;
  if (force) setForcedAt(now);
  const due = Object.entries(read()).flatMap(([id, entries]) =>
    entries
      .filter((e) => force || e.expiresAt === null || e.expiresAt - RENEW_MARGIN_MS <= now)
      .map((e) => [id, e.token] as const),
  );
  if (due.length === 0) return Promise.resolve(false);
  renewing = Promise.all(due.map(([id, token]) => openFolderLink(id, token)))
    .then((results) => results.some((r) => r === true))
    .finally(() => {
      renewing = null;
    });
  return renewing;
}

/** For tests: forget the throttle of forced renewals. */
export function resetFolderLinkRenewal() {
  renewing = null;
  setForcedAt(0);
}
