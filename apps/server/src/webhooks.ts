/**
 * Webhook CRUD helpers, SSRF guard and fire-and-forget signed delivery with retries. The guard and the
 * pinned requests also serve the MCP login's client ID metadata documents (oauth.ts).
 */
import { createHmac } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import {
  HEADERS,
  type Comment,
  type CommentThread,
  type Webhook,
  type WebhookEvent,
  type WebhookPayload,
} from "@sharedoc/shared";
import { avatarUrl } from "./accounts.ts";
import type { Sql } from "./db.ts";
import { safeEqual } from "./ids.ts";

// Separate lists: node's BlockList matches IPv4 queries against IPv6 rules via their mapped form.
const blocked4 = new BlockList();
const blocked6 = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local / cloud metadata
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved + broadcast
] as const) {
  blocked4.addSubnet(net, bits, "ipv4");
}
for (const [net, bits] of [
  ["::", 96], // unspecified, loopback and deprecated IPv4-compatible addresses
  ["::ffff:0:0", 96], // IPv4-mapped (any notation): never a legitimate webhook target
  ["64:ff9b::", 96], // NAT64
  ["64:ff9b:1::", 48],
  ["100::", 64], // discard
  ["2001::", 23], // IETF protocol assignments incl. Teredo
  ["2001:db8::", 32],
  ["2002::", 16], // 6to4 (embeds arbitrary IPv4)
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local (deprecated)
  ["ff00::", 8], // multicast
] as const) {
  blocked6.addSubnet(net, bits, "ipv6");
}

/** True for anything that is not a plain public unicast address (unparseable input included). */
export function isPrivateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return blocked4.check(ip, "ipv4");
  if (v === 6) return blocked6.check(ip, "ipv6");
  return true;
}

export interface ResolvedTarget {
  url: URL;
  /** The validated IP the connection is pinned to. */
  address: string;
  family: 4 | 6;
}

export type HostResolver = (host: string) => Promise<{ address: string; family: number }[]>;
const systemResolver: HostResolver = (host) => dnsLookup(host, { all: true, verbatim: true });

/**
 * Parses and validates a webhook URL, resolves its host ONCE and checks every resolved address.
 * The caller must connect to the returned `address` (see `postPinned`) so a second DNS answer
 * (rebinding) can never redirect the request. Throws an Error with a human-readable message.
 */
export async function resolveWebhookTarget(
  raw: string,
  allowPrivate: boolean,
  resolve: HostResolver = systemResolver,
): Promise<ResolvedTarget> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Invalid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Webhook URL must be http(s)");
  if (url.username || url.password) throw new Error("Webhook URL must not contain credentials");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!allowPrivate && (host === "localhost" || host.endsWith(".localhost"))) {
    throw new Error("Webhook URL points to a private address");
  }
  let addrs: { address: string; family: number }[];
  if (isIP(host)) addrs = [{ address: host, family: isIP(host) }];
  else {
    try {
      addrs = await resolve(host);
    } catch {
      throw new Error("Webhook host does not resolve");
    }
  }
  if (addrs.length === 0) throw new Error("Webhook host does not resolve");
  if (!allowPrivate) {
    for (const a of addrs)
      if (isPrivateAddress(a.address)) throw new Error("Webhook URL points to a private address");
  }
  const first = addrs[0] as { address: string; family: number };
  return { url, address: first.address, family: first.family === 6 ? 6 : 4 };
}

/** Throws a message when the URL is not an allowed webhook target. */
export async function assertWebhookTarget(raw: string, allowPrivate: boolean): Promise<void> {
  await resolveWebhookTarget(raw, allowPrivate);
}

/** The pinned lookup of `target` (see `postPinned`). */
function pinnedLookup(target: ResolvedTarget): LookupFunction {
  return (_hostname, options, callback) => {
    if ((options as { all?: boolean }).all) {
      (callback as unknown as (e: null, a: { address: string; family: number }[]) => void)(null, [
        { address: target.address, family: target.family },
      ]);
    } else callback(null, target.address, target.family);
  };
}

export interface PinnedResponse {
  status: number;
  headers: IncomingMessage["headers"];
  body: Buffer;
}

/**
 * GETs an already-validated target (see `resolveWebhookTarget`) over the pinned address, the way
 * `postPinned` posts: redirects are not followed (a 3xx is returned as it is), the whole exchange must
 * finish within `timeoutMs`, and a body longer than `maxBytes` (announced or received) fails. `ca`
 * replaces the trusted certificate authorities (tests).
 */
export function getPinned(
  target: ResolvedTarget,
  opts: { headers?: Record<string, string>; timeoutMs: number; maxBytes: number; ca?: string },
): Promise<PinnedResponse> {
  const request = target.url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise<PinnedResponse>((resolve, reject) => {
    const req = request(
      target.url,
      {
        method: "GET",
        headers: opts.headers ?? {},
        lookup: pinnedLookup(target),
        signal: AbortSignal.timeout(opts.timeoutMs),
        ...(opts.ca !== undefined ? { ca: opts.ca } : {}),
      },
      (res: IncomingMessage) => {
        const announced = Number(res.headers["content-length"]);
        if (Number.isFinite(announced) && announced > opts.maxBytes) {
          res.destroy();
          reject(new Error(`Response larger than ${opts.maxBytes} bytes`));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > opts.maxBytes) {
            res.destroy();
            reject(new Error(`Response larger than ${opts.maxBytes} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", reject);
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/**
 * POSTs to an already-validated target, connecting to the pinned IP while keeping the URL's
 * hostname for the Host header and TLS SNI/certificate checks. Redirects are not followed.
 * Resolves with the HTTP status.
 */
export function postPinned(
  target: ResolvedTarget,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
): Promise<number> {
  const pinned = pinnedLookup(target);
  const request = target.url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise<number>((resolve, reject) => {
    const req = request(
      target.url,
      {
        method: "POST",
        headers: { ...headers, "content-length": String(Buffer.byteLength(body)) },
        lookup: pinned,
        signal: AbortSignal.timeout(timeoutMs),
      },
      (res: IncomingMessage) => {
        res.on("error", () => {});
        res.resume(); // discard the body
        resolve(res.statusCode ?? 0);
        res.destroy();
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

export function signPayload(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

export interface WebhookRow {
  id: string;
  url: string;
  events: string[];
  secret: string | null;
  created_at: Date;
  last_status: number | null;
  last_delivery_at: Date | null;
  created_by_user_id?: string | null;
  manage_token_hash?: string | null;
  via_edit_token?: boolean;
  password_key?: string | null;
  creator_key?: string | null;
  /** Joined from `users` for `createdBy`. */
  creator_name?: string | null;
  creator_avatar_key?: string | null;
}

/** Who is asking about webhooks: their account, and the hash of the webhook token they sent. */
export interface WebhookCaller {
  userId: string | null;
  manageTokenHash: string | null;
}

export function toWebhook(r: WebhookRow, caller?: WebhookCaller): Webhook {
  const hook: Webhook = {
    id: r.id,
    url: r.url,
    events: r.events as WebhookEvent[],
    hasSecret: r.secret !== null,
    createdAt: r.created_at.toISOString(),
    lastStatus: r.last_status,
    lastDeliveryAt: r.last_delivery_at?.toISOString() ?? null,
  };
  if (r.created_by_user_id) {
    hook.createdBy = {
      kind: "account",
      account: {
        id: r.created_by_user_id,
        name: r.creator_name ?? "",
        avatarUrl: avatarUrl({ id: r.created_by_user_id, avatarKey: r.creator_avatar_key ?? null }),
      },
    };
  } else if (r.manage_token_hash) hook.createdBy = { kind: "anonymous" };
  else if (r.via_edit_token !== false) hook.createdBy = { kind: "edit-token" };
  if (caller) hook.mine = isMine(r, caller);
  return hook;
}

/** The caller created this webhook (same account, or the webhook token it was created with). */
export function isMine(r: WebhookRow, caller: WebhookCaller): boolean {
  if (r.created_by_user_id) return r.created_by_user_id === caller.userId;
  return (
    !!r.manage_token_hash &&
    !!caller.manageTokenHash &&
    safeEqual(r.manage_token_hash, caller.manageTokenHash)
  );
}

/** Webhooks of a doc with their creator's account joined, oldest first. */
export async function webhookRows(sql: Sql, docId: string): Promise<WebhookRow[]> {
  return sql<WebhookRow[]>`
    SELECT w.*, u.name AS creator_name, u.avatar_key AS creator_avatar_key
    FROM webhooks w LEFT JOIN users u ON u.id = w.created_by_user_id
    WHERE w.doc_id = ${docId} ORDER BY w.created_at, w.id`;
}

export async function listWebhooks(sql: Sql, docId: string): Promise<Webhook[]> {
  return (await webhookRows(sql, docId)).map((r) => toWebhook(r));
}

/**
 * Removes the webhooks whose creator's access can no longer be checked: anonymous creators and
 * accounts without a grant (they got in as link visitors). Run when a doc becomes restricted or its
 * password is set or changed. Webhooks of members and of the edit token stay.
 */
export async function removeUnverifiableWebhooks(sql: Sql, docId: string): Promise<number> {
  const rows = await sql`
    DELETE FROM webhooks w WHERE w.doc_id = ${docId} AND NOT w.via_edit_token
      AND (w.created_by_user_id IS NULL OR NOT EXISTS (
        SELECT 1 FROM doc_members m WHERE m.doc_id = w.doc_id AND m.user_id = w.created_by_user_id))
    RETURNING w.id`;
  return rows.length;
}

/**
 * SQL condition over `w` (webhooks) joined with `d` (docs): the webhook's creator could still open the
 * doc. The edit token always can; members can; anyone else only while the doc is open to link visitors
 * under the password the webhook was created with (`password_key`, see doclist.ts `passwordKey`), so a
 * password change invalidates such webhooks even if one was created concurrently with it.
 */
export const DELIVERABLE_SQL = `(w.via_edit_token
  OR EXISTS (SELECT 1 FROM doc_members m WHERE m.doc_id = w.doc_id AND m.user_id = w.created_by_user_id)
  OR (d.link_mode = 'link'
    AND w.password_key IS NOT DISTINCT FROM encode(sha256(convert_to(d.password_hash, 'UTF8')), 'hex')))`;

export interface DispatchInput {
  event: WebhookEvent;
  docId: string;
  docUrl: string;
  version: number;
  comment?: Comment;
  thread?: CommentThread;
}

export interface WebhookDispatcherOptions {
  allowPrivate: boolean;
  timeoutMs?: number;
  retryDelaysMs?: number[];
}

export class WebhookDispatcher {
  private readonly sql: Sql;
  private readonly opts: Required<WebhookDispatcherOptions>;
  private inflight = new Set<Promise<void>>();

  constructor(sql: Sql, opts: WebhookDispatcherOptions) {
    this.sql = sql;
    this.opts = { timeoutMs: 5_000, retryDelaysMs: [1_000, 4_000], ...opts };
  }

  /** Fire-and-forget: never throws, never blocks the request. */
  dispatch(input: DispatchInput): void {
    const p = this.run(input).catch((err: unknown) => {
      console.error("[sharedoc] webhook dispatch failed:", (err as Error).message);
    });
    this.inflight.add(p);
    void p.finally(() => this.inflight.delete(p));
  }

  /** For tests / graceful shutdown. */
  async drain(): Promise<void> {
    while (this.inflight.size) await Promise.allSettled([...this.inflight]);
  }

  private async run(input: DispatchInput): Promise<void> {
    // Delivered only while the creator could still open the doc (DELIVERABLE_SQL; password changes and
    // the switch to restricted also remove such webhooks outright, see removeUnverifiableWebhooks).
    const hooks = await this.sql.unsafe<WebhookRow[]>(
      `SELECT w.* FROM webhooks w JOIN docs d ON d.id = w.doc_id
       WHERE w.doc_id = $1 AND $2 = ANY(w.events) AND ${DELIVERABLE_SQL}`,
      [input.docId, input.event],
    );
    if (hooks.length === 0) return;
    const payload: WebhookPayload = {
      event: input.event,
      docId: input.docId,
      docUrl: input.docUrl,
      version: input.version,
      timestamp: new Date().toISOString(),
    };
    if (input.comment) payload.comment = input.comment;
    if (input.thread) payload.thread = input.thread;
    const body = JSON.stringify(payload);
    await Promise.all(hooks.map((h) => this.deliver(h, input.event, body)));
  }

  private async deliver(hook: WebhookRow, event: WebhookEvent, body: string): Promise<void> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "user-agent": "sharedoc-webhooks/1",
      [HEADERS.webhookEvent]: event,
    };
    if (hook.secret) headers[HEADERS.webhookSignature] = signPayload(hook.secret, body);

    let status = 0;
    for (let attempt = 0; attempt <= this.opts.retryDelaysMs.length; attempt++) {
      if (attempt > 0) await sleep(this.opts.retryDelaysMs[attempt - 1] ?? 1_000);
      let target: ResolvedTarget;
      try {
        // Resolve + validate on every attempt and pin the connection to the validated address.
        target = await resolveWebhookTarget(hook.url, this.opts.allowPrivate);
      } catch {
        status = 0;
        break; // target became private (DNS change) — don't retry
      }
      // Checked again right before every attempt (retries come seconds later): a webhook removed or
      // whose creator lost access meanwhile is not called anymore.
      if (!(await this.stillDeliverable(hook.id))) return;
      try {
        status = await postPinned(target, headers, body, this.opts.timeoutMs);
        if (status < 500 && status !== 429) break;
      } catch {
        status = 0;
      }
    }
    await this
      .sql`UPDATE webhooks SET last_status = ${status}, last_delivery_at = now() WHERE id = ${hook.id}`;
  }

  private async stillDeliverable(hookId: string): Promise<boolean> {
    const rows = await this.sql.unsafe(
      `SELECT 1 FROM webhooks w JOIN docs d ON d.id = w.doc_id
       WHERE w.id = $1 AND (d.expires_at IS NULL OR d.expires_at > now()) AND ${DELIVERABLE_SQL}`,
      [hookId],
    );
    return rows.length > 0;
  }
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}
