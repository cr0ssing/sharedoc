/** RoomHub in isolation (no database): upgrade error handling, revalidation, limits, hello semantics. */
import { createServer, type Server } from "node:http";
import { connect as tcpConnect, type AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { ServerMessage } from "@sharedoc/shared";
import { MAX_FRAME_BYTES, RoomHub, type Authorizer, type WsLimits } from "../src/realtime.ts";
import { maximalDrawingShapes, smallSketch } from "./helpers/drawing.ts";

const DOC = "abcdefghijkl";

let server: Server | null = null;
let hub: RoomHub | null = null;

async function start(authorize: Authorizer, limits: Partial<WsLimits> = {}): Promise<string> {
  hub = new RoomHub({ limits });
  hub.setAuthorizer(authorize);
  server = createServer((_req, res) => res.writeHead(200).end("ok"));
  hub.attach(server);
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  return `ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/docs/${DOC}/ws`;
}

afterEach(async () => {
  hub?.close();
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  }
  hub = null;
  server = null;
});

const allow: Authorizer = async () => ({ ok: true, docId: DOC, version: 1 });
const deny: Authorizer = async () => ({ ok: false, code: 4401, reason: "locked" });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function closed(ws: WebSocket) {
  return new Promise<number>((resolve) => ws.on("close", (code) => resolve(code)));
}
function opened(ws: WebSocket) {
  return new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
}
function nextMessage(ws: WebSocket, type: ServerMessage["type"]) {
  return new Promise<ServerMessage>((resolve) => {
    const on = (d: WebSocket.RawData) => {
      const m = JSON.parse(d.toString()) as ServerMessage;
      if (m.type === type) {
        ws.off("message", on);
        resolve(m);
      }
    };
    ws.on("message", on);
  });
}

/** Raw upgrade request followed by `extra` bytes; returns the socket. */
function rawUpgrade(url: string, extra?: Buffer) {
  const u = new URL(url);
  const s = tcpConnect({ host: u.hostname, port: Number(u.port) });
  s.on("error", () => {});
  s.write(
    `GET ${u.pathname} HTTP/1.1\r\nHost: ${u.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
      `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
  );
  if (extra) s.write(extra);
  return s;
}

describe("RoomHub upgrade robustness", () => {
  it("a rejected upgrade followed by a malformed frame does not raise an unhandled error", async () => {
    const errors: unknown[] = [];
    const onErr = (e: unknown) => errors.push(e);
    process.on("uncaughtException", onErr);
    try {
      const url = await start(deny);
      // unmasked frame with reserved bits set: the ws receiver rejects it with an 'error' event
      const s = rawUpgrade(url, Buffer.from([0xff, 0x05, 1, 2, 3, 4, 5]));
      await sleep(300);
      s.destroy();
      await sleep(100);
      expect(errors).toEqual([]);
    } finally {
      process.off("uncaughtException", onErr);
    }
  });

  it("a client reset while the access check is pending does not crash", async () => {
    const errors: unknown[] = [];
    const onErr = (e: unknown) => errors.push(e);
    process.on("uncaughtException", onErr);
    try {
      const url = await start(async () => {
        await sleep(200);
        return { ok: true, docId: DOC, version: 1 };
      });
      const s = rawUpgrade(url);
      await sleep(50);
      s.resetAndDestroy();
      await sleep(400);
      expect(errors).toEqual([]);
      expect(hub?.roomSize(DOC)).toBe(0);
    } finally {
      process.off("uncaughtException", onErr);
    }
  });

  it("revalidates right before joining (password changed during the access check → 4401)", async () => {
    const url = await start(async () => ({
      ok: true,
      docId: DOC,
      version: 1,
      revalidate: async () => ({ ok: false, code: 4401, reason: "password changed" }),
    }));
    expect(await closed(new WebSocket(url))).toBe(4401);
    expect(hub?.roomSize(DOC)).toBe(0);
  });
});

describe("RoomHub limits", () => {
  it("caps connections per room", async () => {
    const url = await start(allow, { maxConnsPerRoom: 2 });
    const a = new WebSocket(url);
    const b = new WebSocket(url);
    await Promise.all([opened(a), opened(b)]);
    const c = new WebSocket(url);
    const err = nextMessage(c, "error");
    expect(await closed(c)).toBe(1013);
    expect(await err).toMatchObject({ error: "room-full" });
    expect(hub?.roomSize(DOC)).toBe(2);
    a.close();
    b.close();
  });

  it("caps connections per ip", async () => {
    const url = await start(allow, { maxConnsPerIp: 1 });
    const a = new WebSocket(url);
    await opened(a);
    expect(await closed(new WebSocket(url))).toBe(1013);
    a.close();
    await closed(a);
    await sleep(20);
    const again = new WebSocket(url);
    await opened(again); // the slot was released
    again.close();
  });

  it("drops frames over the rate and closes sustained floods with 1008", async () => {
    const url = await start(allow, { msgRate: 5, msgBurst: 10 });
    const ws = new WebSocket(url);
    await opened(ws);
    let pongs = 0;
    ws.on("message", (d) => {
      if ((JSON.parse(d.toString()) as ServerMessage).type === "pong") pongs++;
    });
    const done = closed(ws);
    for (let i = 0; i < 100; i++) ws.send(JSON.stringify({ type: "ping" }));
    expect(await done).toBe(1008);
    expect(pongs).toBeLessThanOrEqual(11);
    expect(pongs).toBeGreaterThanOrEqual(10);
  });
});

describe("hello", () => {
  it("keeps the initial kind when a peer re-sends hello to rename", async () => {
    const url = await start(allow);
    const a = new WebSocket(url);
    const b = new WebSocket(url);
    await Promise.all([opened(a), opened(b)]);
    a.send(JSON.stringify({ type: "hello", clientId: "client-aaaa", name: "Ann", kind: "human" }));
    await nextMessage(a, "welcome");
    a.send(JSON.stringify({ type: "hello", clientId: "client-aaaa", name: "Bot?", kind: "agent" }));
    await sleep(50);
    b.send(JSON.stringify({ type: "hello", clientId: "client-bbbb", name: "Ben" }));
    const welcome = await nextMessage(b, "welcome");
    expect(welcome.type === "welcome" && welcome.peers).toEqual([
      expect.objectContaining({ name: "Bot?", kind: "human" }),
    ]);
    a.close();
    b.close();
  });
});

describe("presence selections", () => {
  const base = { selector: "body > table:nth-of-type(1)", tag: "table", text: "Pricing" };
  const state = (selection: unknown) => ({
    page: "index.html",
    cursor: null,
    selection,
    viewport: null,
    following: null,
  });

  it("relays a region, refuses a drawing like any other invalid frame", async () => {
    const url = await start(allow);
    const a = new WebSocket(url);
    const b = new WebSocket(url);
    await Promise.all([opened(a), opened(b)]);
    a.send(JSON.stringify({ type: "hello", clientId: "client-aaaa", name: "Ann" }));
    await nextMessage(a, "welcome");
    b.send(JSON.stringify({ type: "hello", clientId: "client-bbbb", name: "Ben" }));
    await nextMessage(b, "welcome");

    const region = { type: "region", page: "index.html", ...base, rect: { x: 0, y: 2500, w: 5000, h: 2500 } };
    const relayed = nextMessage(b, "peer.update");
    a.send(JSON.stringify({ type: "presence", state: state(region) }));
    expect(await relayed).toMatchObject({ type: "peer.update", state: { selection: region } });

    const drawing = {
      type: "drawing",
      page: "index.html",
      ...base,
      box: { w: 800, h: 200 },
      shapes: smallSketch,
    };
    let leaked = false;
    b.on("message", (d) => {
      if ((JSON.parse(d.toString()) as ServerMessage).type === "peer.update") leaked = true;
    });
    const error = nextMessage(a, "error");
    a.send(JSON.stringify({ type: "presence", state: state(drawing) }));
    expect(await error).toMatchObject({ error: "invalid-frame" });
    await sleep(50);
    expect(leaked).toBe(false);
    expect(a.readyState).toBe(WebSocket.OPEN);
    a.close();
    b.close();
  });

  it("a presence frame carrying a maximal drawing exceeds the frame limit and closes the socket", async () => {
    const url = await start(allow);
    const ws = new WebSocket(url);
    ws.on("error", () => {});
    await opened(ws);
    const frame = JSON.stringify({
      type: "presence",
      state: state({
        type: "drawing",
        page: "index.html",
        ...base,
        box: { w: 800, h: 200 },
        shapes: maximalDrawingShapes(),
      }),
    });
    expect(Buffer.byteLength(frame)).toBeGreaterThan(MAX_FRAME_BYTES);
    const done = closed(ws);
    ws.send(frame);
    expect(await done).toBe(1009);
  });
});

describe("admission after an invalidation", () => {
  it("refuses an upgrade whose room was invalidated right after its last revalidation", async () => {
    // The invalidation lands in the microtask gap between the revalidation resolving and the join.
    const url = await start(async () => ({
      ok: true,
      docId: DOC,
      version: 1,
      revalidate: async () => {
        queueMicrotask(() => queueMicrotask(() => hub?.closeRoom(DOC, 4403, "restricted")));
        return { ok: true, docId: DOC, version: 1 };
      },
    }));
    const ws = new WebSocket(url);
    ws.on("error", () => {});
    expect(await closed(ws)).toBe(1013);
    expect(hub?.roomSize(DOC)).toBe(0);
  });
});
