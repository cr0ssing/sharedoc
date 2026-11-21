import {
  WS_CLOSE,
  type ClientMessage,
  type Peer,
  type PresenceState,
  type ServerMessage,
} from "@sharedoc/shared";
import { wsUrl } from "@/lib/api";
import { createStore, type Store } from "@/lib/store";

export type RealtimeStatus = "connecting" | "open" | "reconnecting" | "closed";

export interface RealtimeState {
  status: RealtimeStatus;
  self: Peer | null;
  peers: Peer[];
}

export type RealtimeEvent =
  | Extract<
      ServerMessage,
      {
        type:
          | "comment.created"
          | "comment.updated"
          | "comment.deleted"
          | "summon"
          | "doc.updated"
          | "doc.deleted";
      }
    >
  | { type: "closed"; code: number }
  /** Emitted before the peer is removed from the store. */
  | { type: "peer.left"; peer: Peer }
  /** Every (re)join: the document's latest version according to the server. */
  | { type: "joined"; version: number }
  | { type: "reconnected" };

interface Hello {
  clientId: string;
  name: string;
}

const PING_MS = 25_000;
/**
 * Minimum gap between presence messages: at most ~13/s, well below the server's per-connection
 * limit (60 msg/s, excess dropped) — leaves headroom for pings, summons and renames.
 */
const PRESENCE_MS = 75;

/** One WebSocket per open document: presence, comment events, summon. Auto-reconnects with backoff. */
export class RealtimeClient {
  readonly store: Store<RealtimeState> = createStore<RealtimeState>({
    status: "connecting",
    self: null,
    peers: [],
  });
  private ws: WebSocket | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private presenceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPresenceSent = 0;
  private attempt = 0;
  private stopped = false;
  private everConnected = false;
  private presence: PresenceState = {
    page: "",
    cursor: null,
    selection: null,
    viewport: null,
    following: null,
  };
  private presenceDirty = false;
  private listeners = new Set<(e: RealtimeEvent) => void>();
  private docId: string;
  private hello: Hello;

  constructor(docId: string, hello: Hello) {
    this.docId = docId;
    this.hello = hello;
  }

  on(listener: (e: RealtimeEvent) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(e: RealtimeEvent) {
    for (const l of this.listeners) l(e);
  }

  /** Connects (again); a no-op while a connection is open or being made. */
  start() {
    if (!this.stopped && (this.ws || this.retryTimer)) return;
    this.stopped = false;
    this.connect();
  }

  /** Drops the connection and opens a new one (e.g. after the account behind this tab changed). */
  restart() {
    this.stop();
    this.attempt = 0;
    this.start();
  }

  stop() {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.presenceTimer) clearTimeout(this.presenceTimer);
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try {
        ws.close(1000);
      } catch {
        /* ignore */
      }
    }
  }

  private connect() {
    if (this.stopped) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl(this.docId));
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    this.store.set((s) => ({ ...s, status: this.everConnected ? "reconnecting" : "connecting" }));
    ws.onopen = () => {
      this.send({ type: "hello", clientId: this.hello.clientId, name: this.hello.name, kind: "human" });
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => this.send({ type: "ping" }), PING_MS);
    };
    ws.onmessage = (ev) => {
      let msg: ServerMessage;
      try {
        msg = JSON.parse(String(ev.data)) as ServerMessage;
      } catch {
        return;
      }
      if (msg && typeof msg === "object" && typeof msg.type === "string") this.handle(msg);
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.pingTimer) clearInterval(this.pingTimer);
      const fatal =
        ev.code === WS_CLOSE.locked ||
        ev.code === WS_CLOSE.restricted ||
        ev.code === WS_CLOSE.notFound ||
        ev.code === WS_CLOSE.deleted;
      if (fatal) {
        this.stopped = true;
        this.store.set((s) => ({ ...s, status: "closed", peers: [] }));
        this.emit({ type: "closed", code: ev.code });
        return;
      }
      this.store.set((s) => ({ ...s, status: "reconnecting", peers: [] }));
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect() {
    if (this.stopped) return;
    const delay = Math.min(15_000, 500 * 2 ** this.attempt) * (0.75 + Math.random() * 0.5);
    this.attempt++;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, delay);
  }

  private handle(msg: ServerMessage) {
    switch (msg.type) {
      case "welcome": {
        const wasConnected = this.everConnected;
        this.attempt = 0;
        this.everConnected = true;
        this.store.set({
          status: "open",
          self: msg.self,
          peers: msg.peers.filter((p) => p.connId !== msg.self.connId),
        });
        this.presenceDirty = true;
        this.flushPresence();
        this.emit({ type: "joined", version: msg.version });
        if (wasConnected) this.emit({ type: "reconnected" });
        break;
      }
      case "peer.join":
        this.store.set((s) =>
          s.self?.connId === msg.peer.connId
            ? s
            : { ...s, peers: [...s.peers.filter((p) => p.connId !== msg.peer.connId), msg.peer] },
        );
        break;
      case "peer.update":
        this.store.set((s) => {
          if (s.self?.connId === msg.connId)
            return { ...s, self: { ...s.self, ...(msg.name ? { name: msg.name } : {}) } };
          return {
            ...s,
            peers: s.peers.map((p) =>
              p.connId === msg.connId
                ? {
                    ...p,
                    ...(msg.name !== undefined ? { name: msg.name } : {}),
                    ...(msg.state !== undefined ? { state: msg.state } : {}),
                  }
                : p,
            ),
          };
        });
        break;
      case "peer.leave": {
        const peer = this.store.get().peers.find((p) => p.connId === msg.connId);
        if (!peer) break;
        this.emit({ type: "peer.left", peer });
        this.store.set((s) => ({ ...s, peers: s.peers.filter((p) => p.connId !== msg.connId) }));
        break;
      }
      case "summon":
      case "comment.created":
      case "comment.updated":
      case "comment.deleted":
      case "doc.updated":
      case "doc.deleted":
        this.emit(msg);
        break;
      case "error":
        console.warn("[sharedoc] realtime error:", msg.error, msg.message);
        break;
      case "pong":
        break;
    }
  }

  private send(msg: ClientMessage) {
    const ws = this.ws;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  rename(name: string) {
    this.hello = { ...this.hello, name };
    this.send({ type: "hello", clientId: this.hello.clientId, name, kind: "human" });
  }

  summon() {
    this.send({ type: "summon" });
  }

  /** Merge into our presence; sent throttled (see PRESENCE_MS). */
  updatePresence(patch: Partial<PresenceState>) {
    let changed = false;
    for (const k of Object.keys(patch) as (keyof PresenceState)[]) {
      if (JSON.stringify(this.presence[k]) !== JSON.stringify(patch[k])) changed = true;
    }
    if (!changed) return;
    this.presence = { ...this.presence, ...patch };
    this.presenceDirty = true;
    this.flushPresence();
  }

  private flushPresence() {
    if (!this.presenceDirty || this.presenceTimer) return;
    const wait = PRESENCE_MS - (Date.now() - this.lastPresenceSent);
    if (wait > 0) {
      this.presenceTimer = setTimeout(() => {
        this.presenceTimer = null;
        this.flushPresence();
      }, wait);
      return;
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || this.store.get().status !== "open") return;
    this.presenceDirty = false;
    this.lastPresenceSent = Date.now();
    this.send({ type: "presence", state: this.presence });
  }
}
