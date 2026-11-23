/**
 * Snapshot pictures of region and drawing comments, against the real Postgres + S3 from
 * docker-compose.dev.yaml (skipped when unreachable). Starts the server in-process on a random port.
 */
import { connect as tcpConnect } from "node:net";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Comment, Snapshot, UploadReceipt } from "@sharedoc/shared";
import { startServer, type RunningServer } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { drainPendingDeletions } from "../src/docs.ts";
import { recordUpload, sweepPendingUploads } from "../src/pictures.ts";
import { smallSketch } from "./helpers/drawing.ts";

async function reachable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = tcpConnect({ host: "127.0.0.1", port }, () => {
      s.destroy();
      resolve(true);
    });
    s.on("error", () => resolve(false));
    s.setTimeout(1000, () => {
      s.destroy();
      resolve(false);
    });
  });
}
const infra = (await reachable(54329)) && (await reachable(9099));
if (!infra) console.warn("[pictures] Postgres/S3 not reachable — run `pnpm infra`. Skipping.");

let srv: RunningServer;
let base: string;

const alice = { name: "Alice", kind: "human" as const, id: "alice-snap-0001" };
const bob = { name: "Bob", kind: "human" as const, id: "bob-snap-0001" };
const ET = "x-sharedoc-edit-token";
const PAGE = `<!doctype html><html><head><title>Snap</title></head><body>
<h1 id="top">Pricing</h1>
<table><tr><td>Basic</td><td>$5</td></tr></table>
<p>Footnote</p>
</body></html>`;

const region = { type: "region", selector: "table", rect: { x: 1000, y: 1000, w: 5000, h: 5000 } };
const drawing = { type: "drawing", selector: "#top", box: { w: 640, h: 40 }, shapes: smallSketch };

async function png(w: number, h: number, colour = "#3366cc"): Promise<Buffer> {
  return sharp({ create: { width: w, height: h, channels: 3, background: colour } })
    .png()
    .toBuffer();
}

interface Res<T> {
  status: number;
  body: T;
  headers: Headers;
}
async function json<T = Comment>(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Res<T>> {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T, headers: res.headers };
}
const META = { source: "author", base: { x: 10, y: 10, w: 100, h: 40 } };

async function multipart(
  docId: string,
  comment: unknown,
  picture: Uint8Array | string | null,
  meta: unknown = META,
  images: (Uint8Array | string)[] = [],
): Promise<Res<Comment & { error?: string }>> {
  const form = new FormData();
  form.set("comment", JSON.stringify(comment));
  if (picture !== null)
    form.set("snapshot", new Blob([picture as BlobPart], { type: "image/png" }), "snapshot.png");
  if (picture !== null && meta !== undefined) form.set("snapshotMeta", JSON.stringify(meta));
  for (const image of images)
    form.append("image", new Blob([image as BlobPart], { type: "image/png" }), "image.png");
  const res = await fetch(`${base}/api/docs/${docId}/comments`, { method: "POST", body: form });
  const text = await res.text();
  return { status: res.status, body: JSON.parse(text) as Comment & { error?: string }, headers: res.headers };
}

async function newDoc(content = PAGE): Promise<UploadReceipt> {
  return (await json<UploadReceipt>("POST", "/api/docs", { files: [{ path: "index.html", content }] })).body;
}

async function keyOf(commentId: string): Promise<string | null> {
  const rows = await srv.services.sql<{ key: string | null }[]>`
    SELECT snapshot->>'key' AS key FROM comments WHERE id = ${commentId}`;
  return rows[0]?.key ?? null;
}

describe.skipIf(!infra)("snapshot pictures (integration)", () => {
  beforeAll(async () => {
    const config = { ...loadConfig(), sessionSecret: "integration-secret", host: "127.0.0.1" };
    srv = await startServer(config, { port: 0 });
    base = srv.url;
    srv.services.config.publicUrl = base;
  });
  afterAll(async () => {
    await srv?.close();
  });

  it("stores a re-encoded picture with its metadata and serves it with the document's access", async () => {
    const doc = await newDoc();
    const meta = { source: "author", scale: 2, base: { x: 24.5, y: 30, w: 300, h: 60 }, scheme: "light" };
    const res = await multipart(
      doc.id,
      { body: "Look here", author: alice, anchor: region },
      await png(640, 240),
      meta,
    );
    expect(res.status).toBe(201);
    expect(res.headers.get("x-sharedoc-snapshot")).toBe("stored");
    const snap = res.body.snapshot as Snapshot;
    expect(snap).toMatchObject({
      state: "present",
      source: "author",
      by: "Alice",
      version: 1,
      page: "index.html",
      width: 320,
      height: 120,
      pixelWidth: 640,
      pixelHeight: 240,
      base: { x: 24.5, y: 30, w: 300, h: 60 },
      scheme: "light",
      url: `/api/docs/${doc.id}/comments/${res.body.id}/snapshot`,
    });
    expect(JSON.stringify(res.body)).not.toContain("snapshots/"); // the object key stays internal

    const img = await fetch(base + snap.url);
    expect(img.status).toBe(200);
    expect(img.headers.get("content-type")).toBe("image/jpeg");
    expect(img.headers.get("cache-control")).toBe("private, no-cache");
    expect(img.headers.get("x-content-type-options")).toBe("nosniff");
    expect(img.headers.get("content-security-policy")).toContain("sandbox");
    const bytes = new Uint8Array(await img.arrayBuffer());
    expect([...bytes.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
    const etag = img.headers.get("etag");
    expect(etag).toMatch(/^"[a-z0-9]+"$/);
    const again = await fetch(base + snap.url, { headers: { "if-none-match": etag ?? "" } });
    expect(again.status).toBe(304);

    // the list carries it too; replies and plain comments have none
    const list = await json<{ threads: Comment[] }>("GET", `/api/docs/${doc.id}/comments`);
    expect(list.body.threads[0]?.snapshot).toMatchObject({ state: "present" });
    const plain = await json("POST", `/api/docs/${doc.id}/comments`, { body: "General", author: alice });
    expect(plain.body.snapshot).toBeNull();
  });

  it("a picture that cannot be stored never costs the comment", async () => {
    const doc = await newDoc();
    const cases: [Uint8Array | string, string][] = [
      ["not an image at all", "invalid-image"],
      [await png(2000, 100), "invalid-image"], // longer than the side limit
    ];
    for (const [picture, reason] of cases) {
      const res = await multipart(doc.id, { body: "x", author: alice, anchor: region }, picture);
      expect(res.status).toBe(201);
      expect(res.headers.get("x-sharedoc-snapshot")).toBe(`dropped; reason=${reason}`);
      expect(res.body.snapshot).toBeNull();
    }
    // only region and drawing roots carry a picture
    const text = await multipart(
      doc.id,
      { body: "x", author: alice, anchor: { type: "text", exact: "Pricing" } },
      await png(100, 100),
    );
    expect(text.status).toBe(201);
    expect(text.headers.get("x-sharedoc-snapshot")).toBe("dropped; reason=not-applicable");
    expect(text.body.snapshot).toBeNull();
    // nothing of the refused uploads is left
    const left = await srv.services.sql`SELECT 1 FROM pending_uploads WHERE doc_id = ${doc.id}`;
    expect(left).toHaveLength(0);
  });

  it("declined is final; only region and drawing roots can decline", async () => {
    const doc = await newDoc();
    const res = await json("POST", `/api/docs/${doc.id}/comments`, {
      body: "",
      author: alice,
      anchor: drawing,
      snapshot: "declined",
    });
    expect(res.status).toBe(201);
    expect(res.body.snapshot).toEqual({ state: "declined" });
    const bad = await json<{ error: string }>("POST", `/api/docs/${doc.id}/comments`, {
      body: "x",
      author: alice,
      snapshot: "declined",
    });
    expect(bad.status).toBe(400);
    const both = await multipart(
      doc.id,
      { body: "x", author: alice, anchor: region, snapshot: "declined" },
      await png(10, 10),
    );
    expect(both.status).toBe(400);
  });

  it("a retried request returns the comment the first one created", async () => {
    const doc = await newDoc();
    const req = { body: "Once", author: alice, anchor: region, requestId: "retry-key-0123456789ab" };
    const first = await multipart(doc.id, req, await png(200, 100));
    const second = await multipart(doc.id, req, await png(200, 100));
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body.id).toBe(first.body.id);
    // concurrent retries: one comment, one picture
    const req2 = { ...req, requestId: "retry-key-concurrent-01" };
    const racing = await Promise.all([1, 2, 3].map(async () => multipart(doc.id, req2, await png(200, 100))));
    expect(new Set(racing.map((r) => r.body.id)).size).toBe(1);
    const rows = await srv.services.sql`SELECT 1 FROM comments WHERE doc_id = ${doc.id}`;
    expect(rows).toHaveLength(2);
    await drainPendingDeletions(srv.services);
    expect(await srv.services.sql`SELECT 1 FROM pending_uploads WHERE doc_id = ${doc.id}`).toHaveLength(0);
  });

  it("the author or an owner removes a picture for good; deleting the comment deletes it", async () => {
    const doc = await newDoc();
    const made = await multipart(doc.id, { body: "x", author: alice, anchor: region }, await png(100, 100));
    const cid = made.body.id;
    const key = await keyOf(cid);
    expect(key).toBeTruthy();
    // someone else may not
    const other = await json("DELETE", `/api/docs/${doc.id}/comments/${cid}/snapshot?authorId=${bob.id}`);
    expect(other.status).toBe(403);
    const mine = await json("DELETE", `/api/docs/${doc.id}/comments/${cid}/snapshot?authorId=${alice.id}`);
    expect(mine.status).toBe(200);
    expect(mine.body.snapshot).toEqual({ state: "declined" });
    expect(await srv.services.storage.getBytes(key as string)).toBeNull();
    expect((await fetch(`${base}/api/docs/${doc.id}/comments/${cid}/snapshot`)).status).toBe(404);

    // an owner (edit token) may moderate; deleting the comment takes the picture along
    const two = await multipart(doc.id, { body: "y", author: alice, anchor: region }, await png(100, 100));
    const key2 = await keyOf(two.body.id);
    const del = await json("DELETE", `/api/docs/${doc.id}/comments/${two.body.id}`, undefined, {
      [ET]: doc.editToken ?? "",
    });
    expect(del.status).toBe(200);
    expect(await srv.services.storage.getBytes(key2 as string)).toBeNull();
  });

  it("over the document's limit a comment comes without its picture", async () => {
    const doc = await newDoc();
    const limits = srv.services.config.pictures;
    const saved = { ...limits };
    limits.maxPerDoc = 1;
    try {
      const first = await multipart(doc.id, { body: "1", author: alice, anchor: region }, await png(50, 50));
      const second = await multipart(doc.id, { body: "2", author: alice, anchor: region }, await png(50, 50));
      expect(first.headers.get("x-sharedoc-snapshot")).toBe("stored");
      expect(second.status).toBe(201);
      expect(second.headers.get("x-sharedoc-snapshot")).toBe("dropped; reason=doc-limit");
      expect(second.body.snapshot).toBeNull();
    } finally {
      Object.assign(limits, saved);
    }
  });

  it("the sweeper removes abandoned uploads, never one in flight", async () => {
    const doc = await newDoc();
    const { sql, storage } = srv.services;
    const stale = `docs/${doc.id}/snapshots/c1/stale1.jpg`;
    const fresh = `docs/${doc.id}/snapshots/c2/fresh1.jpg`;
    await recordUpload(sql, stale, doc.id);
    await recordUpload(sql, fresh, doc.id);
    await sql`UPDATE pending_uploads SET expires_at = now() - interval '1 second' WHERE key = ${stale}`;
    await storage.putBytes(stale, new Uint8Array([1]), "image/jpeg");
    await storage.putBytes(fresh, new Uint8Array([2]), "image/jpeg");
    expect(await sweepPendingUploads(srv.services)).toBeGreaterThanOrEqual(1);
    await drainPendingDeletions(srv.services);
    expect(await storage.getBytes(stale)).toBeNull();
    expect(await storage.getBytes(fresh)).not.toBeNull();
    await sql`DELETE FROM pending_uploads WHERE key = ${fresh}`;
  });

  it("a protected document's picture needs its access", async () => {
    const doc = (
      await json<UploadReceipt>("POST", "/api/docs", {
        files: [{ path: "index.html", content: PAGE }],
        password: "s3cret",
      })
    ).body;
    const form = new FormData();
    form.set("comment", JSON.stringify({ body: "x", author: alice, anchor: region }));
    form.set("snapshot", new Blob([(await png(80, 80)) as BlobPart]), "s.png");
    form.set("snapshotMeta", JSON.stringify(META));
    const made = await fetch(`${base}/api/docs/${doc.id}/comments`, {
      method: "POST",
      body: form,
      headers: { "x-sharedoc-password": "s3cret" },
    });
    expect(made.status).toBe(201);
    const c = (await made.json()) as Comment;
    const url = base + (c.snapshot as Snapshot).url;
    expect((await fetch(url)).status).toBe(401);
    expect((await fetch(url, { headers: { "x-sharedoc-password": "s3cret" } })).status).toBe(200);
  });

  it("images attach to any comment or reply, next to a sketch's snapshot, and are served with access", async () => {
    const doc = await newDoc();
    // a sketch with its snapshot and two images of the author's own
    const sketch = await multipart(
      doc.id,
      { body: "", author: alice, anchor: drawing },
      await png(300, 120),
      META,
      [await png(400, 300, "#ff0000"), await png(3000, 600, "#00ff00")],
    );
    expect(sketch.status).toBe(201);
    expect(sketch.headers.get("x-sharedoc-snapshot")).toBe("stored");
    expect(sketch.body.snapshot).toMatchObject({ state: "present", source: "author" });
    expect(sketch.body.images).toHaveLength(2);
    expect(sketch.body.images[0]).toMatchObject({ width: 400, height: 300 });
    // larger than the stored side: scaled down
    expect(sketch.body.images[1]).toMatchObject({ width: 2048, height: 410 });
    const img = await fetch(base + sketch.body.images[0]!.url);
    expect(img.status).toBe(200);
    expect(img.headers.get("content-type")).toBe("image/jpeg");
    expect(img.headers.get("cache-control")).toBe("private, no-cache");

    // a reply with an image and no text; a general comment with an image only
    const reply = await multipart(
      doc.id,
      { body: "", author: bob, parentId: sketch.body.id },
      null,
      undefined,
      [await png(120, 80)],
    );
    expect(reply.status).toBe(201);
    expect(reply.body.images).toHaveLength(1);
    const general = await multipart(doc.id, { body: "", author: bob }, null, undefined, [await png(64, 64)]);
    expect(general.status).toBe(201);
    expect(general.body.snapshot).toBeNull();
    // without text and without an image a reply is still refused
    const empty = await multipart(doc.id, { body: "", author: bob, parentId: sketch.body.id }, null);
    expect(empty.status).toBe(400);
  });

  it("an image that cannot be stored fails the request, and nothing is left behind", async () => {
    const doc = await newDoc();
    const good = await png(50, 50);
    const bad = await multipart(doc.id, { body: "x", author: alice }, null, undefined, [
      good,
      "not an image",
    ]);
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe("invalid-image");
    const five = await multipart(doc.id, { body: "x", author: alice }, null, undefined, [
      good,
      good,
      good,
      good,
      good,
    ]);
    expect(five.status).toBe(400);
    expect(
      (await json<{ threads: Comment[] }>("GET", `/api/docs/${doc.id}/comments`)).body.threads,
    ).toHaveLength(0);
    await drainPendingDeletions(srv.services);
    expect(await srv.services.sql`SELECT 1 FROM pending_uploads WHERE doc_id = ${doc.id}`).toHaveLength(0);

    // over the document's limit: refused (the snapshot alone would only be left out)
    const limits = srv.services.config.pictures;
    const saved = { ...limits };
    limits.maxPerDoc = 1;
    try {
      const over = await multipart(doc.id, { body: "x", author: alice }, null, undefined, [good, good]);
      expect(over.status).toBe(413);
      expect(over.body.error).toBe("image-limit");
    } finally {
      Object.assign(limits, saved);
    }
  });

  it("the author or an owner removes an image; deleting a thread deletes its replies' images", async () => {
    const doc = await newDoc();
    const root = await multipart(doc.id, { body: "root", author: alice }, null, undefined, [
      await png(40, 40),
    ]);
    const reply = await multipart(
      doc.id,
      { body: "reply", author: bob, parentId: root.body.id },
      null,
      undefined,
      [await png(40, 40), await png(30, 30)],
    );
    const imageKeys = async (cid: string) =>
      (
        await srv.services.sql<{ key: string }[]>`
          SELECT i->>'key' AS key FROM comments c, jsonb_array_elements(c.images) i WHERE c.id = ${cid}`
      ).map((r) => r.key);
    const [first, second] = await imageKeys(reply.body.id);
    const imageId = reply.body.images[0]!.id;
    const path = `/api/docs/${doc.id}/comments/${reply.body.id}/images/${imageId}`;
    expect((await json("DELETE", `${path}?authorId=${alice.id}`)).status).toBe(403);
    const removed = await json("DELETE", `${path}?authorId=${bob.id}`);
    expect(removed.status).toBe(200);
    expect(removed.body.images.map((i) => i.id)).not.toContain(imageId);
    expect(await srv.services.storage.getBytes(first as string)).toBeNull();
    expect((await fetch(base + path)).status).toBe(404);

    const [rootKey] = await imageKeys(root.body.id);
    const del = await json("DELETE", `/api/docs/${doc.id}/comments/${root.body.id}`, undefined, {
      [ET]: doc.editToken ?? "",
    });
    expect(del.status).toBe(200);
    expect(await srv.services.storage.getBytes(rootKey as string)).toBeNull();
    expect(await srv.services.storage.getBytes(second as string)).toBeNull();
  });
});
