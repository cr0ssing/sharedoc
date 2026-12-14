/**
 * In-memory realtime rooms (one per doc) over `ws`. Implements the shared protocol:
 * hello → welcome, peer.join/update/leave, presence relay, summon, ping/pong, server pushes.
 */
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import {
  PEER_COLORS,
  WS_CLOSE,
  clientMessageSchema,
  type AccountRef,
  type AuthorKind,
  type Peer,
  type PresenceState,
  type ServerMessage,
} from "@sharedoc/shared";
import { newId } from "./ids.ts";

export const MAX_FRAME_BYTES = 64 * 1024;
export const SILENT_TIMEOUT_MS = 60_000;

/** Resource limits; overridable for tests. */
export const WS_LIMITS = {
  maxConnsPerRoom: 100,
  maxConnsPerIp: 50,
  /** Token bucket per connection: sustained messages/second and burst size. */
  msgRate: 60,
  msgBurst: 120,
  /** Lossy presence relays are skipped while a socket's send buffer is above this. */
  softBufferBytes: 256 * 1024,
  /** Sockets whose send buffer exceeds this are terminated (slow / non-reading client). */
  hardBufferBytes: 4 * 1024 * 1024,
};
export type WsLimits = typeof WS_LIMITS;

/** Close code for "try again later" (room or per-ip connection cap reached). */
const CLOSE_TRY_AGAIN = 1013;
const CLOSE_POLICY = 1008;

/** The account behind a connection (from the upgrade's session cookie or bearer token). */
export interface ConnIdentity {
  userId: string;
  account: AccountRef;
  /**
   * A browser session: the peer's name is the account name and its kind `human` (the name in `hello`
   * is ignored). Bearer tokens (CLI, API tokens) keep the agent's own name and kind.
   */
  session: boolean;
  /** Id of the auth token (session, CLI login, API token) that authenticated the upgrade. */
  tokenId: string;
}

export type UpgradeDecision =
  | {
      ok: true;
      docId: string;
      version: number;
      identity?: ConnIdentity | null;
      /**
       * Access came from the edit token (header or edit access token) rather than from a grant or the
       * link; such connections survive the doc becoming restricted.
       */
      viaEditToken?: boolean;
      /**
       * Access came from a workspace folder (a folder grant or link through a placement), higher than
       * the caller's own: such connections are closed when folder access changes (they reconnect).
       */
      viaFolder?: boolean;
      /**
       * Re-checked immediately before joining the room (after any slow access check), and again for as
       * long as an invalidation of the room (`closeRoom`, `closeWhere`, `closeUser`, `closeTokens`)
       * lands while it runs: a password change, a switch to restricted, a removed grant, a revoked token
       * or a deletion can never let a stale authorisation in.
       */
      revalidate?: () => Promise<UpgradeDecision>;
    }
  | { ok: false; code: number; reason: string };
export type Authorizer = (docId: string, req: IncomingMessage) => Promise<UpgradeDecision>;

interface Conn {
  ws: WebSocket;
  connId: string;
  docId: string;
  ip: string;
  lastSeen: number;
  peer: Peer | null;
  tokens: number;
  refilledAt: number;
  identity: ConnIdentity | null;
  viaEditToken: boolean;
  viaFolder: boolean;
}

/** What `closeWhere` may decide on. */
export interface ConnInfo {
  userId: string | null;
  /** The auth token that authenticated the connection (null for guests). */
  tokenId: string | null;
  viaEditToken: boolean;
  viaFolder: boolean;
}

/** Upgrades of one doc that are being authorised, and the room's authorisation generation. */
interface PendingAuth {
  count: number;
  /** Bumped by every invalidation of the room while upgrades are in flight. */
  gen: number;
}

/** Revalidations in a row before an upgrade gives up (the client retries). */
const MAX_REVALIDATIONS = 5;

interface Room {
  docId: string;
  version: number;
  conns: Map<string, Conn>;
}

const WS_PATH = /^\/api\/docs\/([0-9a-z]{12})\/ws\/?$/;

export class RoomHub {
  private rooms = new Map<string, Room>();
  private wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  private sweepTimer: NodeJS.Timeout | null = null;
  private authorize: Authorizer | null = null;
  private readonly silentTimeoutMs: number;
  private readonly limits: WsLimits;
  private connsPerIp = new Map<string, number>();
  /** Only docs with an upgrade in flight have an entry (no growth with the number of docs). */
  private pendingAuth = new Map<string, PendingAuth>();

  private readonly clientIp: (req: IncomingMessage) => string;

  constructor(
    opts: {
      silentTimeoutMs?: number;
      limits?: Partial<WsLimits>;
      /** Client address for the per-address limit; default: the socket peer. */
      clientIp?: (req: IncomingMessage) => string;
    } = {},
  ) {
    this.silentTimeoutMs = opts.silentTimeoutMs ?? SILENT_TIMEOUT_MS;
    this.limits = { ...WS_LIMITS, ...opts.limits };
    this.clientIp = opts.clientIp ?? ((req) => req.socket.remoteAddress ?? "unknown");
    // Never let an 'error' event go unhandled (an unhandled 'error' crashes the process).
    this.wss.on("error", () => {});
  }

  setAuthorizer(fn: Authorizer): void {
    this.authorize = fn;
  }

  /** Handles `upgrade` on the node server for `/api/docs/:id/ws`; other paths are left alone. */
  attach(server: Server): void {
    server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      // node removes its own socket error handler for upgrades; a reset during the (async)
      // access check or after a rejection must not become an unhandled 'error'.
      socket.on("error", () => socket.destroy());
      const path = (req.url ?? "").split("?")[0] ?? "";
      const m = WS_PATH.exec(path);
      if (!m) {
        // Only one upgrade handler in this process; anything else is not ours.
        socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      void this.handleUpgrade(m[1] as string, req, socket, head);
    });
    this.sweepTimer = setInterval(() => this.dropSilent(), Math.min(15_000, this.silentTimeoutMs / 2));
    this.sweepTimer.unref();
  }

  private async handleUpgrade(docId: string, req: IncomingMessage, socket: Duplex, head: Buffer) {
    const ip = this.clientIp(req);
    const pending = this.beginAuth(docId);
    try {
      // `gen` is the generation the decision was validated against. Comparing it below (rather than
      // reading the generation again here) also catches an invalidation that lands in the microtask
      // gap between the last revalidation and this continuation. The entry stays registered until the
      // connection is in the room, so no invalidation can be missed.
      const { decision, gen } = await this.authorizeUpgrade(docId, req, ip, pending);
      // From here on everything is synchronous until the connection is in the room.
      if (socket.destroyed) return;
      this.completeUpgrade(req, socket, head, ip, decision, pending, gen);
    } finally {
      this.endAuth(docId, pending);
    }
  }

  private completeUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    ip: string,
    decision: UpgradeDecision,
    pending: PendingAuth,
    gen: number,
  ) {
    let done = false;
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      done = true;
      ws.on("error", () => ws.terminate());
      if (!decision.ok) {
        ws.close(decision.code, decision.reason);
        return;
      }
      if (pending.gen !== gen) {
        // Invalidated between the decision and this callback: let the client authorise again.
        ws.close(CLOSE_TRY_AGAIN, "access changed");
        return;
      }
      const room = this.rooms.get(decision.docId);
      if ((room?.conns.size ?? 0) >= this.limits.maxConnsPerRoom) {
        send(ws, {
          type: "error",
          error: "room-full",
          message: `At most ${this.limits.maxConnsPerRoom} connections per document`,
        });
        ws.close(CLOSE_TRY_AGAIN, "room full");
        return;
      }
      if ((this.connsPerIp.get(ip) ?? 0) >= this.limits.maxConnsPerIp) {
        send(ws, {
          type: "error",
          error: "too-many-connections",
          message: "Too many connections from this address",
        });
        ws.close(CLOSE_TRY_AGAIN, "too many connections");
        return;
      }
      this.join(
        decision.docId,
        decision.version,
        ws,
        ip,
        decision.identity ?? null,
        !!decision.viaEditToken,
        !!decision.viaFolder,
      );
    });
    // ws completes the handshake synchronously; if that ever changes, the generation check above would
    // run after the pending entry is gone, so refuse instead of admitting unchecked.
    if (!done && !socket.destroyed) pending.gen++;
  }

  /**
   * The access decision, revalidated right before joining (`revalidate`) and repeated while an
   * invalidation of the room lands during it: the generation is read before the revalidation starts
   * and compared after it, so every invalidation either happened before the revalidation (which then
   * sees the change) or after the join (and then closes the joined connection).
   */
  private async authorizeUpgrade(
    docId: string,
    req: IncomingMessage,
    ip: string,
    pending: PendingAuth,
  ): Promise<{ decision: UpgradeDecision; gen: number }> {
    const refuse = (code: number, reason: string) => ({
      decision: { ok: false as const, code, reason },
      gen: pending.gen,
    });
    if ((this.connsPerIp.get(ip) ?? 0) >= this.limits.maxConnsPerIp)
      return refuse(CLOSE_TRY_AGAIN, "too many connections");
    if (!this.authorize) return refuse(1011, "not ready");
    try {
      let gen = pending.gen;
      let decision = await this.authorize(docId, req);
      const revalidate = decision.ok ? decision.revalidate : undefined;
      if (!revalidate) return { decision, gen };
      for (let i = 0; decision.ok; i++) {
        if (i >= MAX_REVALIDATIONS) return refuse(CLOSE_TRY_AGAIN, "access changing");
        gen = pending.gen;
        decision = await revalidate();
        if (pending.gen === gen) break;
      }
      return { decision, gen };
    } catch {
      return refuse(1011, "internal error");
    }
  }

  private beginAuth(docId: string): PendingAuth {
    let p = this.pendingAuth.get(docId);
    if (!p) this.pendingAuth.set(docId, (p = { count: 0, gen: 0 }));
    p.count++;
    return p;
  }

  private endAuth(docId: string, p: PendingAuth): void {
    if (--p.count === 0 && this.pendingAuth.get(docId) === p) this.pendingAuth.delete(docId);
  }

  /** Marks in-flight authorisations of the doc (or of every doc) as stale. */
  private invalidate(docId: string | null): void {
    if (docId === null) for (const p of this.pendingAuth.values()) p.gen++;
    else {
      const p = this.pendingAuth.get(docId);
      if (p) p.gen++;
    }
  }

  private room(docId: string, version: number): Room {
    let room = this.rooms.get(docId);
    if (!room) {
      room = { docId, version, conns: new Map() };
      this.rooms.set(docId, room);
    }
    return room;
  }

  private join(
    docId: string,
    version: number,
    ws: WebSocket,
    ip: string,
    identity: ConnIdentity | null,
    viaEditToken: boolean,
    viaFolder: boolean,
  ) {
    const room = this.room(docId, version);
    room.version = Math.max(room.version, version);
    const now = Date.now();
    const conn: Conn = {
      ws,
      connId: newId(),
      docId,
      ip,
      lastSeen: now,
      peer: null,
      tokens: this.limits.msgBurst,
      refilledAt: now,
      identity,
      viaEditToken,
      viaFolder,
    };
    room.conns.set(conn.connId, conn);
    this.connsPerIp.set(ip, (this.connsPerIp.get(ip) ?? 0) + 1);
    ws.on("message", (data, isBinary) => this.onMessage(room, conn, data, isBinary));
    ws.on("pong", () => (conn.lastSeen = Date.now()));
    ws.on("close", () => this.leave(room, conn));
  }

  private leave(room: Room, conn: Conn) {
    if (!room.conns.delete(conn.connId)) return;
    const n = (this.connsPerIp.get(conn.ip) ?? 1) - 1;
    if (n > 0) this.connsPerIp.set(conn.ip, n);
    else this.connsPerIp.delete(conn.ip);
    if (conn.peer) this.sendOthers(room, conn.connId, { type: "peer.leave", connId: conn.connId });
    if (room.conns.size === 0 && this.rooms.get(room.docId) === room) this.rooms.delete(room.docId);
  }

  /** Token bucket: false → drop the frame. Sustained abuse closes the connection. */
  private allow(conn: Conn): boolean {
    const now = Date.now();
    const { msgRate, msgBurst } = this.limits;
    conn.tokens = Math.min(msgBurst, conn.tokens + ((now - conn.refilledAt) / 1000) * msgRate);
    conn.refilledAt = now;
    conn.tokens -= 1;
    if (conn.tokens >= 0) return true;
    if (conn.tokens <= -msgBurst) {
      conn.ws.close(CLOSE_POLICY, "rate limit exceeded");
      conn.ws.removeAllListeners("message");
    }
    return false;
  }

  private onMessage(room: Room, conn: Conn, data: RawData, isBinary: boolean) {
    conn.lastSeen = Date.now();
    if (!this.allow(conn)) return;
    if (isBinary) return this.error(conn, "invalid-frame", "Frames must be JSON text");
    let json: unknown;
    try {
      json = JSON.parse(rawToString(data));
    } catch {
      return this.error(conn, "invalid-frame", "Frame is not valid JSON");
    }
    const parsed = clientMessageSchema.safeParse(json);
    if (!parsed.success) {
      return this.error(conn, "invalid-frame", parsed.error.issues[0]?.message ?? "Invalid message");
    }
    const msg = parsed.data;
    switch (msg.type) {
      case "ping":
        return this.send(conn.ws, { type: "pong" });
      case "hello":
        return this.hello(room, conn, msg.clientId, msg.name, msg.kind);
      case "presence": {
        if (!conn.peer) return this.error(conn, "hello-required", "Send hello first");
        conn.peer.state = msg.state;
        return this.sendOthers(
          room,
          conn.connId,
          { type: "peer.update", connId: conn.connId, state: msg.state },
          true,
        );
      }
      case "summon": {
        if (!conn.peer) return this.error(conn, "hello-required", "Send hello first");
        return this.sendOthers(room, conn.connId, { type: "summon", by: conn.connId, name: conn.peer.name });
      }
    }
  }

  private hello(room: Room, conn: Conn, clientId: string, helloName: string, helloKind: AuthorKind) {
    // Browser sessions appear under their account name; the client cannot choose another one.
    const forced = conn.identity?.session ? conn.identity.account : null;
    const name = forced ? forced.name : helloName;
    const kind: AuthorKind = forced ? "human" : helloKind;
    if (conn.peer) {
      if (forced) return; // nothing to rename
      // Rename only: the connection keeps its id, colour and the kind it announced first.
      conn.peer.name = name;
      this.sendOthers(room, conn.connId, { type: "peer.update", connId: conn.connId, name });
      return;
    }
    const peer: Peer = {
      connId: conn.connId,
      clientId,
      name,
      kind,
      color: this.pickColor(room),
      state: null,
      joinedAt: new Date().toISOString(),
      ...(conn.identity ? { account: conn.identity.account } : {}),
    };
    conn.peer = peer;
    this.send(conn.ws, {
      type: "welcome",
      self: peer,
      peers: this.peers(room, conn.connId),
      version: room.version,
    });
    this.sendOthers(room, conn.connId, { type: "peer.join", peer });
  }

  /** Least-used colour in the room; ties broken by palette order. */
  private pickColor(room: Room): string {
    const counts = new Map<string, number>(PEER_COLORS.map((c) => [c, 0]));
    for (const c of room.conns.values())
      if (c.peer) counts.set(c.peer.color, (counts.get(c.peer.color) ?? 0) + 1);
    let best: string = PEER_COLORS[0];
    let bestCount = Infinity;
    for (const color of PEER_COLORS) {
      const n = counts.get(color) ?? 0;
      if (n < bestCount) {
        best = color;
        bestCount = n;
      }
    }
    return best;
  }

  private peers(room: Room, exceptConnId: string): Peer[] {
    const out: Peer[] = [];
    for (const c of room.conns.values()) if (c.peer && c.connId !== exceptConnId) out.push(c.peer);
    return out;
  }

  private error(conn: Conn, error: string, message: string) {
    this.send(conn.ws, { type: "error", error, message });
  }

  /** `lossy`: presence relays, skipped for sockets that are not keeping up. */
  private sendOthers(room: Room, exceptConnId: string, msg: ServerMessage, lossy = false) {
    const data = JSON.stringify(msg);
    for (const c of room.conns.values()) if (c.connId !== exceptConnId) this.sendRaw(c.ws, data, lossy);
  }

  private send(ws: WebSocket, msg: ServerMessage) {
    this.sendRaw(ws, JSON.stringify(msg));
  }

  private sendRaw(ws: WebSocket, data: string, lossy = false) {
    if (ws.readyState !== ws.OPEN) return;
    if (ws.bufferedAmount > this.limits.hardBufferBytes) {
      ws.terminate();
      return;
    }
    if (lossy && ws.bufferedAmount > this.limits.softBufferBytes) return;
    ws.send(data);
  }

  private dropSilent() {
    const cutoff = Date.now() - this.silentTimeoutMs;
    for (const room of this.rooms.values()) {
      for (const c of room.conns.values()) {
        if (c.lastSeen < cutoff) {
          c.ws.terminate();
          this.leave(room, c);
        } else if (c.lastSeen < Date.now() - this.silentTimeoutMs / 2) {
          // protocol-level ping as a courtesy; the client is still expected to send `ping`
          try {
            c.ws.ping();
          } catch {
            /* ignore */
          }
        }
      }
    }
  }

  // ───────────── server → room pushes (called by REST handlers) ─────────────

  broadcast(docId: string, msg: ServerMessage): void {
    const room = this.rooms.get(docId);
    if (!room) return;
    if (msg.type === "doc.updated") room.version = msg.version;
    const data = JSON.stringify(msg);
    for (const c of room.conns.values()) this.sendRaw(c.ws, data);
  }

  /** Close every connection in the room (e.g. password changed → re-authenticate). */
  closeRoom(docId: string, code: number, reason: string): void {
    this.invalidate(docId);
    const room = this.rooms.get(docId);
    if (!room) return;
    this.rooms.delete(docId);
    for (const c of room.conns.values()) c.ws.close(code, reason);
  }

  /**
   * Closes the connections of a room that `pred` selects (a removed grant, a doc that became
   * restricted). The clients reconnect and are authorised again from scratch.
   */
  closeWhere(docId: string, pred: (c: ConnInfo) => boolean, code: number, reason: string): number {
    this.invalidate(docId);
    return this.closeMatching(docId, pred, code, reason);
  }

  private closeMatching(docId: string, pred: (c: ConnInfo) => boolean, code: number, reason: string): number {
    const room = this.rooms.get(docId);
    if (!room) return 0;
    let n = 0;
    for (const c of [...room.conns.values()]) {
      const info: ConnInfo = {
        userId: c.identity?.userId ?? null,
        tokenId: c.identity?.tokenId ?? null,
        viaEditToken: c.viaEditToken,
        viaFolder: c.viaFolder,
      };
      if (!pred(info)) continue;
      c.ws.close(code, reason);
      this.leave(room, c);
      n++;
    }
    return n;
  }

  /** Closes every connection of an account in all rooms (the account was deleted); they rejoin as guests. */
  closeUser(userId: string, code: number, reason: string): void {
    this.invalidate(null);
    for (const docId of [...this.rooms.keys()])
      this.closeMatching(docId, (c) => c.userId === userId, code, reason);
  }

  /**
   * Closes every connection authenticated with one of these auth tokens, in all rooms (logout, token
   * revocation). Upgrades being authorised meanwhile resolve their token again before joining.
   */
  closeTokens(tokenIds: string[], code: number, reason: string): void {
    this.invalidate(null);
    if (tokenIds.length === 0) return;
    const ids = new Set(tokenIds);
    for (const docId of [...this.rooms.keys()])
      this.closeMatching(docId, (c) => c.tokenId !== null && ids.has(c.tokenId), code, reason);
  }

  docDeleted(docId: string): void {
    this.broadcast(docId, { type: "doc.deleted" });
    this.closeRoom(docId, WS_CLOSE.deleted, "document deleted");
  }

  roomSize(docId: string): number {
    return this.rooms.get(docId)?.conns.size ?? 0;
  }

  close(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    for (const id of [...this.rooms.keys()]) this.closeRoom(id, 1001, "server shutting down");
    this.wss.close();
  }
}

function rawToString(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return data.toString("utf8");
}

/** For handshake-time rejections only (before the connection is in a room). */
function send(ws: WebSocket, msg: ServerMessage) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

export type { PresenceState };
