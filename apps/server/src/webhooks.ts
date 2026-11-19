/** Webhook CRUD helpers, SSRF guard and fire-and-forget signed delivery with retries. */
import { createHmac } from "node:crypto";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import {
  HEADERS,
  type Comment,
  type CommentThread,
  type Webhook,
  type WebhookEvent,
  type WebhookPayload,
} from "@sharedoc/shared";
import type { Sql } from "./db.ts";

const blocked = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blocked.addSubnet(net, bits, "ipv4");
}
for (const [net, bits] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
  ["64:ff9b::", 96],
  ["2001:db8::", 32],
] as const) {
  blocked.addSubnet(net, bits, "ipv6");
}

export function isPrivateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return blocked.check(ip, "ipv4");
  if (v === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
    if (mapped?.[1]) return blocked.check(mapped[1], "ipv4");
    return blocked.check(ip, "ipv6");
  }
  return true;
}

/** Throws a message when the URL is not an allowed webhook target. */
export async function assertWebhookTarget(raw: string, allowPrivate: boolean): Promise<void> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Invalid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Webhook URL must be http(s)");
  if (url.username || url.password) throw new Error("Webhook URL must not contain credentials");
  if (allowPrivate) return;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost")) throw new Error("Webhook URL points to a private address");
  const addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true, verbatim: true });
  if (addrs.length === 0) throw new Error("Webhook host does not resolve");
  for (const a of addrs) if (isPrivateAddress(a.address)) throw new Error("Webhook URL points to a private address");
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
      try {
        await assertWebhookTarget(hook.url, this.opts.allowPrivate);
      } catch {
        status = 0;
        break; // target became private (DNS change) — don't retry
      }
      try {
        const res = await fetch(hook.url, {
          method: "POST",
          headers,
          body,
          redirect: "manual",
          signal: AbortSignal.timeout(this.opts.timeoutMs),
        });
        status = res.status;
        await res.body?.cancel().catch(() => {});
        if (status < 500 && status !== 429) break;
      } catch {
        status = 0;
      }
    }
    await this.sql`UPDATE webhooks SET last_status = ${status}, last_delivery_at = now() WHERE id = ${hook.id}`;
  }
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}
