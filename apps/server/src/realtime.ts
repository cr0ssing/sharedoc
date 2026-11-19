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
  type AuthorKind,
  type Peer,
  type PresenceState,
  type ServerMessage,
} from "@sharedoc/shared";
import { newId } from "./ids.ts";

export const MAX_FRAME_BYTES = 64 * 1024;
export const SILENT_TIMEOUT_MS = 60_000;

export type UpgradeDecision = { ok: true; docId: string; version: number } | { ok: false; code: number; reason: string };
export type Authorizer = (docId: string, req: IncomingMessage) => Promise<UpgradeDecision>;

interface Conn {
  ws: WebSocket;
  connId: string;
  docId: string;
  lastSeen: number;
  peer: Peer | null;
}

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

  constructor(opts: { silentTimeoutMs?: number } = {}) {
    this.silentTimeoutMs = opts.silentTimeoutMs ?? SILENT_TIMEOUT_MS;
  }

  setAuthorizer(fn: Authorizer): void {
    this.authorize = fn;
  }

  /** Handles `upgrade` on the node server for `/api/docs/:id/ws`; other paths are left alone. */
  attach(server: Server): void {
    server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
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
    let decision: UpgradeDecision;
    try {
      decision = this.authorize ? await this.authorize(docId, req) : { ok: false, code: 1011, reason: "not ready" };
    } catch {
      decision = { ok: false, code: 1011, reason: "internal error" };
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      if (!decision.ok) {
        ws.close(decision.code, decision.reason);
        return;
      }
      this.join(decision.docId, decision.version, ws);
    });
  }

  private room(docId: string, version: number): Room {
    let room = this.rooms.get(docId);
    if (!room) {
      room = { docId, version, conns: new Map() };
      this.rooms.set(docId, room);
    }
    return room;
  }

  private join(docId: string, version: number, ws: WebSocket) {
    const room = this.room(docId, version);
    room.version = Math.max(room.version, version);
    const conn: Conn = { ws, connId: newId(), docId, lastSeen: Date.now(), peer: null };
    room.conns.set(conn.connId, conn);
    ws.on("message", (data, isBinary) => this.onMessage(room, conn, data, isBinary));
    ws.on("pong", () => (conn.lastSeen = Date.now()));
    ws.on("close", () => this.leave(room, conn));
    ws.on("error", () => ws.terminate());
  }

  private leave(room: Room, conn: Conn) {
    if (!room.conns.delete(conn.connId)) return;
    if (conn.peer) this.sendOthers(room, conn.connId, { type: "peer.leave", connId: conn.connId });
    if (room.conns.size === 0 && this.rooms.get(room.docId) === room) this.rooms.delete(room.docId);
  }

  private onMessage(room: Room, conn: Conn, data: RawData, isBinary: boolean) {
    conn.lastSeen = Date.now();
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
        return send(conn.ws, { type: "pong" });
      case "hello":
        return this.hello(room, conn, msg.clientId, msg.name, msg.kind);
      case "presence": {
        if (!conn.peer) return this.error(conn, "hello-required", "Send hello first");
        conn.peer.state = msg.state;
        return this.sendOthers(room, conn.connId, { type: "peer.update", connId: conn.connId, state: msg.state });
      }
      case "summon": {
        if (!conn.peer) return this.error(conn, "hello-required", "Send hello first");
        return this.sendOthers(room, conn.connId, { type: "summon", by: conn.connId, name: conn.peer.name });
      }
    }
  }

  private hello(room: Room, conn: Conn, clientId: string, name: string, kind: AuthorKind) {
    if (conn.peer) {
      // Rename (or kind change); the connection keeps its id and colour.
      conn.peer.name = name;
      conn.peer.kind = kind;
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
    };
    conn.peer = peer;
    send(conn.ws, { type: "welcome", self: peer, peers: this.peers(room, conn.connId), version: room.version });
    this.sendOthers(room, conn.connId, { type: "peer.join", peer });
  }

  /** Least-used colour in the room; ties broken by palette order. */
  private pickColor(room: Room): string {
    const counts = new Map<string, number>(PEER_COLORS.map((c) => [c, 0]));
    for (const c of room.conns.values()) if (c.peer) counts.set(c.peer.color, (counts.get(c.peer.color) ?? 0) + 1);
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
    send(conn.ws, { type: "error", error, message });
  }

  private sendOthers(room: Room, exceptConnId: string, msg: ServerMessage) {
    const data = JSON.stringify(msg);
    for (const c of room.conns.values()) if (c.connId !== exceptConnId) sendRaw(c.ws, data);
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
    for (const c of room.conns.values()) sendRaw(c.ws, data);
  }

  /** Close every connection in the room (e.g. password changed → re-authenticate). */
  closeRoom(docId: string, code: number, reason: string): void {
    const room = this.rooms.get(docId);
    if (!room) return;
    this.rooms.delete(docId);
    for (const c of room.conns.values()) c.ws.close(code, reason);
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

function sendRaw(ws: WebSocket, data: string) {
  if (ws.readyState === ws.OPEN) ws.send(data);
}

function send(ws: WebSocket, msg: ServerMessage) {
  sendRaw(ws, JSON.stringify(msg));
}

export type { PresenceState };
