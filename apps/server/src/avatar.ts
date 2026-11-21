/**
 * Account avatars: fetched once per login from the provider's `picture` claim and stored in S3, so
 * viewers' browsers never contact the provider's host. The fetch goes through the webhook SSRF guard
 * (resolved once, every address checked, the connection pinned to the checked address; private addresses
 * only with ALLOW_PRIVATE_AVATARS, never because of ALLOW_PRIVATE_WEBHOOKS), is size capped
 * and only keeps real raster images (sniffed, not trusted from Content-Type; no SVG, which can carry
 * script). Any failure keeps the previous avatar and never fails the login.
 */
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { LIMITS } from "@sharedoc/shared";
import { setAvatarKey, type UserRow } from "./accounts.ts";
import { sha256Hex } from "./ids.ts";
import type { Services } from "./services.ts";
import { keys } from "./storage.ts";
import { resolveWebhookTarget, type ResolvedTarget } from "./webhooks.ts";

/** For the whole download including redirects: the login waits for it. */
const FETCH_TIMEOUT_MS = 5_000;
const MAX_REDIRECTS = 3;

/** Content type from the first bytes; null for anything that is not PNG, JPEG, GIF or WebP. */
export function sniffImageType(b: Uint8Array): string | null {
  const at = (i: number, ...bytes: number[]) => bytes.every((v, j) => b[i + j] === v);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  return null;
}

const ALLOWED_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

type FetchResult =
  { kind: "ok"; body: Uint8Array; contentType: string } | { kind: "redirect"; location: string };

/** One GET to a validated target, connecting to the pinned address only. */
function getPinned(target: ResolvedTarget, signal: AbortSignal): Promise<FetchResult> {
  const pinned: LookupFunction = (_hostname, options, callback) => {
    if ((options as { all?: boolean }).all) {
      (callback as unknown as (e: null, a: { address: string; family: number }[]) => void)(null, [
        { address: target.address, family: target.family },
      ]);
    } else callback(null, target.address, target.family);
  };
  const request = target.url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = request(
      target.url,
      {
        method: "GET",
        headers: { accept: "image/png,image/jpeg,image/gif,image/webp", "user-agent": "sharedoc-avatar/1" },
        lookup: pinned,
        signal,
      },
      (res: IncomingMessage) => {
        res.on("error", reject);
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.destroy();
          return resolve({ kind: "redirect", location: res.headers.location });
        }
        if (status !== 200) {
          res.destroy();
          return reject(new Error(`avatar answered ${status}`));
        }
        const type = (res.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
        if (!ALLOWED_TYPES.has(type)) {
          res.destroy();
          return reject(new Error(`avatar has content type ${type || "(none)"}`));
        }
        const declared = Number(res.headers["content-length"] ?? 0);
        if (declared > LIMITS.maxAvatarBytes) {
          res.destroy();
          return reject(new Error("avatar too large"));
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > LIMITS.maxAvatarBytes) {
            res.destroy();
            reject(new Error("avatar too large"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => resolve({ kind: "ok", body: Buffer.concat(chunks), contentType: type }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/** Downloads an avatar image (following at most 3 redirects, each re-checked by the SSRF guard). */
export async function fetchAvatar(
  url: string,
  allowPrivate: boolean,
): Promise<{ body: Uint8Array; contentType: string }> {
  let current = url;
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const target = await resolveWebhookTarget(current, allowPrivate);
    const res = await getPinned(target, signal);
    if (res.kind === "redirect") {
      current = new URL(res.location, target.url).href;
      continue;
    }
    const sniffed = sniffImageType(res.body);
    if (!sniffed) throw new Error("avatar is not a PNG, JPEG, GIF or WebP image");
    return { body: res.body, contentType: sniffed };
  }
  throw new Error("avatar redirects too often");
}

/**
 * Refreshes the stored avatar from the login's picture claim. No picture: the avatar is removed
 * (clients show initials). A failed fetch keeps the previous avatar. Returns the (possibly updated)
 * user; never throws.
 */
export async function refreshAvatar(
  services: Pick<Services, "sql" | "storage" | "config">,
  user: UserRow,
  picture: string | null,
): Promise<UserRow> {
  try {
    if (!picture) {
      if (user.avatarKey) {
        await setAvatarKey(services.sql, user.id, null);
        await services.storage.deletePrefix(user.avatarKey).catch(() => {});
      }
      return { ...user, avatarKey: null };
    }
    const img = await fetchAvatar(picture, services.config.allowPrivateAvatars);
    // Content-addressed: an unchanged picture keeps its key, and so its cache-busting URL.
    const key = keys.avatar(user.id, sha256Hex(Buffer.from(img.body)).slice(0, 32));
    if (key === user.avatarKey) return user;
    await services.storage.putBytes(key, img.body, img.contentType);
    await setAvatarKey(services.sql, user.id, key);
    if (user.avatarKey) await services.storage.deletePrefix(user.avatarKey).catch(() => {});
    return { ...user, avatarKey: key };
  } catch (err) {
    console.warn(`[sharedoc] avatar of user ${user.id} not updated:`, (err as Error).message);
    return user;
  }
}
