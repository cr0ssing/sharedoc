/** Webhook CRUD helpers, SSRF guard and fire-and-forget signed delivery with retries. */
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
import type { Sql } from "./db.ts";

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
  const pinned: LookupFunction = (_hostname, options, callback) => {
    if ((options as { all?: boolean }).all) {
      (callback as unknown as (e: null, a: { address: string; family: number }[]) => void)(null, [
        { address: target.address, family: target.family },
      ]);
    } else callback(null, target.address, target.family);
  };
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

interface WebhookRow {
  id: string;
  url: string;
  events: string[];
  secret: string | null;
  created_at: Date;
  last_status: number | null;
  last_delivery_at: Date | null;
}

export function toWebhook(r: WebhookRow): Webhook {
  return {
    id: r.id,
    url: r.url,
    events: r.events as WebhookEvent[],
    hasSecret: r.secret !== null,
    createdAt: r.created_at.toISOString(),
    lastStatus: r.last_status,
    lastDeliveryAt: r.last_delivery_at?.toISOString() ?? null,
  };
}

export async function listWebhooks(sql: Sql, docId: string): Promise<Webhook[]> {
  const rows = await sql<WebhookRow[]>`SELECT * FROM webhooks WHERE doc_id = ${docId} ORDER BY created_at`;
  return rows.map(toWebhook);
}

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
    const hooks = await this.sql<WebhookRow[]>`
      SELECT * FROM webhooks WHERE doc_id = ${input.docId} AND ${input.event} = ANY(events)`;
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
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}
