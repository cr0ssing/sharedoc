/**
 * Folder links: a viewer or editor link to a folder's subtree, usable without login (shared contract,
 * "Folder workspaces").
 *
 * Credentials:
 * - The link token `sdf_<linkId>.<mac>`: mac = HMAC(SESSION_SECRET, link id + nonce). It is not stored, so
 *   a database dump alone reveals no link; owners can still copy it again (it is recomputed). A new
 *   nonce rotates it, deleting the row revokes it.
 * - Folder access tokens `fa1.<linkId>.<exp>.<sig>` (from POST /api/folder-links/access): bound to the
 *   link's nonce, so rotating or revoking the link invalidates them too. Safe to put in WebSocket URLs
 *   and raw links (`?access=`), where the long-lived link token should not travel. Also set as the
 *   HttpOnly cookie `sd_folder_<folderId>_<role>` (only honoured under the same Origin rule as the doc
 *   access cookie): one per role, so a browser holding a folder's viewer and editor links keeps both
 *   (the stronger one counts, the other one remains when it is revoked). The earlier single cookie
 *   `sd_folder_<folderId>` is still read.
 *
 * A link never carries the owner role and never makes anyone a member.
 */
import { createHmac } from "node:crypto";
import {
  DOC_ROLE_RANK,
  HEADERS,
  type AccountRef,
  type FolderLink,
  type FolderLinkRole,
} from "@sharedoc/shared";
import { ACCESS_TOKEN_TTL_SECONDS, parseCookies, type AccessRequest } from "./access.ts";
import { avatarUrl } from "./accounts.ts";
import type { Sql } from "./db.ts";
import { newId, safeEqual } from "./ids.ts";

export const FOLDER_COOKIE_PREFIX = "sd_folder_";
/** `sd_folder_<folderId>_<role>`, or the earlier `sd_folder_<folderId>` (still read). */
const COOKIE_NAME_RE = /^sd_folder_([0-9a-z]{12})(?:_(?:viewer|editor))?$/;
const LINK_TOKEN_RE = /^sdf_([0-9a-z]{12})\.([A-Za-z0-9_-]{43})$/;
const ACCESS_TOKEN_RE = /^fa1\.([0-9a-z]{12})\.(\d{1,12})\.([A-Za-z0-9_-]{43})$/;
/**
 * At most this many folder credentials are looked at per request (well-formed ones only, explicit ones
 * first). Verifying is cheap (one HMAC each, one query for all), so a browser holding cookies for many
 * folders is served; the bound only caps the work a single request can cause.
 */
const MAX_CREDENTIALS = 64;

export interface LinkRow {
  id: string;
  folder_id: string;
  role: FolderLinkRole;
  nonce: string;
  created_by: string | null;
  created_at: Date;
}

/** A folder link a request proved it holds. */
export interface FolderCredential {
  linkId: string;
  folderId: string;
  role: FolderLinkRole;
  /** The link's nonce when verified: a rotation or revocation since makes it stale. */
  nonce: string;
}

const mac = (secret: string, input: string) => createHmac("sha256", secret).update(input).digest("base64url");

export function linkToken(secret: string, link: Pick<LinkRow, "id" | "nonce">): string {
  return `sdf_${link.id}.${mac(secret, `sharedoc-folder-link|v1|${link.id}|${link.nonce}`)}`;
}

export function signFolderAccessToken(
  secret: string,
  link: Pick<LinkRow, "id" | "nonce">,
  now = Date.now(),
): { token: string; expiresAt: Date } {
  const exp = Math.floor(now / 1000) + ACCESS_TOKEN_TTL_SECONDS;
  const sig = mac(secret, `sharedoc-folder-access|fa1|${link.id}|${exp}|${link.nonce}`);
  return { token: `fa1.${link.id}.${exp}.${sig}`, expiresAt: new Date(exp * 1000) };
}

export function folderLinkUrl(publicUrl: string, folderId: string, token: string): string {
  return `${publicUrl.replace(/\/+$/, "")}/f/${folderId}#${token}`;
}

export function folderCookie(folderId: string, role: FolderLinkRole, token: string, secure: boolean): string {
  return [
    `${FOLDER_COOKIE_PREFIX}${folderId}_${role}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${ACCESS_TOKEN_TTL_SECONDS}`,
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}

const wellFormed = (t: string) => LINK_TOKEN_RE.test(t) || ACCESS_TOKEN_RE.test(t);

/**
 * Raw credential strings a request carries: header (comma-separated), `?access=`, folder cookies; only
 * well-formed ones, explicit ones first. `relevant`: the folders that matter to the request (chains of
 * the folders looked at): folder cookies of other folders are left out, so they cannot crowd out the
 * ones that count.
 */
export function presentedFolderTokens(req: AccessRequest, relevant?: ReadonlySet<string>): string[] {
  const out = new Set<string>();
  const add = (t: string) => {
    if (out.size < MAX_CREDENTIALS && wellFormed(t)) out.add(t);
  };
  for (const t of (req.header(HEADERS.folderAccess) ?? "").split(",")) add(t.trim());
  if (req.queryAccess?.startsWith("fa1.")) add(req.queryAccess);
  if (req.cookieAllowed !== false) {
    for (const [k, v] of parseCookies(req.header("cookie"))) {
      const folderId = v ? COOKIE_NAME_RE.exec(k)?.[1] : undefined;
      if (!folderId) continue;
      if (relevant && !relevant.has(folderId)) continue;
      add(v);
    }
  }
  return [...out];
}

async function linksById(sql: Sql, ids: string[]): Promise<Map<string, LinkRow>> {
  if (ids.length === 0) return new Map();
  const rows = await sql<LinkRow[]>`SELECT * FROM folder_links WHERE id = ANY(${ids}::text[])`;
  return new Map(rows.map((r) => [r.id, r]));
}

/** Checks one raw token (link token or access token) against the stored links. */
function verify(secret: string, token: string, links: Map<string, LinkRow>, now: number): LinkRow | null {
  const l = LINK_TOKEN_RE.exec(token);
  if (l) {
    const link = links.get(l[1] as string);
    return link && safeEqual(token, linkToken(secret, link)) ? link : null;
  }
  const a = ACCESS_TOKEN_RE.exec(token);
  if (a) {
    const link = links.get(a[1] as string);
    const exp = Number(a[2]);
    if (!link || exp * 1000 < now) return null;
    const sig = mac(secret, `sharedoc-folder-access|fa1|${link.id}|${exp}|${link.nonce}`);
    return safeEqual(a[3] as string, sig) ? link : null;
  }
  return null;
}

const linkIdOf = (t: string) => LINK_TOKEN_RE.exec(t)?.[1] ?? ACCESS_TOKEN_RE.exec(t)?.[1] ?? null;

/** The valid folder links among raw tokens (unknown, revoked, rotated or expired ones are dropped). */
export async function verifyFolderTokens(
  sql: Sql,
  secret: string,
  tokens: string[],
  now = Date.now(),
): Promise<FolderCredential[]> {
  const ids = [...new Set(tokens.map(linkIdOf).filter((x): x is string => x !== null))];
  if (ids.length === 0) return [];
  const links = await linksById(sql, ids);
  const out = new Map<string, FolderCredential>();
  for (const t of tokens) {
    const link = verify(secret, t, links, now);
    if (link)
      out.set(link.id, { linkId: link.id, folderId: link.folder_id, role: link.role, nonce: link.nonce });
  }
  return [...out.values()];
}

/** The credentials whose link still exists unrotated (and with its current folder and role). */
export async function reverifyFolderCredentials(
  sql: Sql,
  creds: readonly FolderCredential[],
): Promise<FolderCredential[]> {
  if (creds.length === 0) return [];
  const links = await linksById(
    sql,
    creds.map((c) => c.linkId),
  );
  return creds.flatMap((c) => {
    const l = links.get(c.linkId);
    return l && l.nonce === c.nonce
      ? [{ linkId: l.id, folderId: l.folder_id, role: l.role, nonce: l.nonce }]
      : [];
  });
}

/** The folder credentials of a request, verified (empty without any). `relevant`: see `presentedFolderTokens`. */
export async function folderCredentials(
  sql: Sql,
  secret: string,
  req: AccessRequest,
  relevant?: ReadonlySet<string>,
): Promise<FolderCredential[]> {
  const tokens = presentedFolderTokens(req, relevant);
  return tokens.length === 0 ? [] : verifyFolderTokens(sql, secret, tokens);
}

/** The highest link role the credentials give on a folder whose chain (root first) is `chainIds`. */
export function linkRoleOn(
  creds: readonly FolderCredential[],
  chainIds: readonly string[],
): FolderLinkRole | null {
  let best: FolderLinkRole | null = null;
  for (const c of creds)
    if (chainIds.includes(c.folderId) && (!best || DOC_ROLE_RANK[c.role] > DOC_ROLE_RANK[best]))
      best = c.role;
  return best;
}

// ───────────────────────────── Management (callers check ownership) ─────────────────────────────

export async function listFolderLinks(sql: Sql, secret: string, publicUrl: string, folderId: string) {
  const rows = await sql<(LinkRow & { u_name: string | null; u_avatar_key: string | null })[]>`
    SELECT l.*, u.name AS u_name, u.avatar_key AS u_avatar_key
    FROM folder_links l LEFT JOIN users u ON u.id = l.created_by
    WHERE l.folder_id = ${folderId} ORDER BY l.role DESC`;
  return rows.map((r) => toLink(r, secret, publicUrl));
}

function toLink(
  r: LinkRow & { u_name: string | null; u_avatar_key: string | null },
  secret: string,
  publicUrl: string,
): FolderLink {
  const token = linkToken(secret, r);
  const createdBy: AccountRef | null =
    r.created_by && r.u_name !== null
      ? {
          id: r.created_by,
          name: r.u_name,
          avatarUrl: avatarUrl({ id: r.created_by, avatarKey: r.u_avatar_key }),
        }
      : null;
  return {
    id: r.id,
    role: r.role,
    token,
    url: folderLinkUrl(publicUrl, r.folder_id, token),
    createdBy,
    createdAt: r.created_at.toISOString(),
  };
}

/** Creates the folder's link of `role`, or rotates it (new nonce: every old token stops working). */
export async function upsertFolderLink(
  sql: Sql,
  folderId: string,
  role: FolderLinkRole,
  userId: string,
): Promise<void> {
  const nonce = newId() + newId();
  await sql`
    INSERT INTO folder_links (id, folder_id, role, nonce, created_by)
    VALUES (${newId()}, ${folderId}, ${role}, ${nonce}, ${userId})
    ON CONFLICT (folder_id, role) DO UPDATE SET nonce = EXCLUDED.nonce, created_by = EXCLUDED.created_by,
      created_at = now()`;
}

export async function getFolderLink(
  sql: Sql,
  secret: string,
  publicUrl: string,
  folderId: string,
  role: FolderLinkRole,
): Promise<FolderLink | null> {
  return (await listFolderLinks(sql, secret, publicUrl, folderId)).find((l) => l.role === role) ?? null;
}

export async function deleteFolderLink(sql: Sql, folderId: string, role: string): Promise<boolean> {
  const rows =
    await sql`DELETE FROM folder_links WHERE folder_id = ${folderId} AND role = ${role} RETURNING id`;
  return rows.length > 0;
}

/** Looks up a raw link token (`sdf_…`): the link row, or null. */
export async function findLinkByToken(sql: Sql, secret: string, token: string): Promise<LinkRow | null> {
  const id = LINK_TOKEN_RE.exec(token)?.[1];
  if (!id) return null;
  const link = (await linksById(sql, [id])).get(id);
  return link && safeEqual(token, linkToken(secret, link)) ? link : null;
}
