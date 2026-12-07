/**
 * PDF uploads end to end against the real Postgres + S3 from docker-compose.dev.yaml (skipped when
 * unreachable): create, check, delivery of pages with their pictures, source downloads, versions and
 * re-anchoring (also through the CLI), admission (tickets before the body, per-address limits,
 * login), retryable refusals, and access to the originals of restricted docs.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { connect as tcpConnect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  LIMITS,
  type CheckResponse,
  type Comment,
  type CommentListResponse,
  type DocMeta,
  type DocSource,
  type PageContent,
  type UploadReceipt,
} from "@sharedoc/shared";
import { startServer, UPLOAD_BODY_LIMIT, type RunningServer } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { PdfConverter } from "../src/pdf/convert.ts";
import { evictDocFromCache } from "../src/docs.ts";
import { keys } from "../src/storage.ts";
import { sweepExpired } from "../src/sweeper.ts";
import { createTestUser, withAuth } from "./helpers/auth.ts";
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

let srv: RunningServer;
let base: string;

async function api<T = unknown>(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
  at = base,
): Promise<{ status: number; body: T; headers: Headers }> {
  const res = await fetch(at + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, body: parsed as T, headers: res.headers };
}

const ET = "x-sharedoc-edit-token";
const processAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const alice = { name: "Alice", kind: "human" as const, id: "alice-0001" };
const fixture = (name: string) => readFileSync(new URL(`./fixtures/pdf/${name}`, import.meta.url));
const pdf = (name: string, path = "report.pdf") => ({
  path,
  content: fixture(name).toString("base64"),
  encoding: "base64" as const,
});
const childModule = (name: string) => new URL(`./fixtures/pdf/children/${name}.ts`, import.meta.url);
/** The page as delivered, without what the viewer gets on top (CSP meta + bridge marker). */
const withoutViewerBits = (p: PageContent) =>
  p.html
    .replace(/<meta http-equiv="Content-Security-Policy" content="[^"]*">/, "")
    .replace(p.bridgeMarker, "");

/**
 * A raw request that sends only its headers (no body) and reports how the server answered: proof
 * that the answer came before the body was read.
 */
function headersOnly(
  path: string,
  headers: Record<string, string>,
  method = "POST",
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    // its own connection: the server may close it without reading a body, which must not hit a pooled one
    const req = httpRequest(`${base}${path}`, { method, headers, agent: false });
    req.on("response", (res) => {
      let body = "";
      res.on("data", (d: Buffer) => (body += d.toString()));
      res.on("end", () => {
        req.destroy();
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
    req.on("error", reject);
    req.flushHeaders();
  });
}

describe.skipIf(!infra)("PDF uploads (integration)", () => {
  beforeAll(async () => {
    const config = { ...loadConfig(), sessionSecret: "integration-secret", host: "127.0.0.1" };
    srv = await startServer(config, { port: 0 });
    base = srv.url;
    srv.services.config.publicUrl = base;
  });
  afterAll(async () => {
    await srv?.close();
  });
  /** Runs `fn` with another converter in place of the server's. */
  async function withConverter<T>(c: PdfConverter, fn: () => Promise<T>): Promise<T> {
    const prev = srv.services.converter;
    srv.services.converter = c;
    try {
      return await fn();
    } finally {
      srv.services.converter = prev;
    }
  }

  it("checks, creates and serves a PDF doc; the original file only with access", async () => {
    const check = await api<CheckResponse>("POST", "/api/check", { files: [pdf("report.pdf")] });
    expect(check.body).toMatchObject({
      ok: true,
      issues: [],
      pages: [{ path: "report.pdf", kind: "pdf", title: "Quarterly Field Report" }],
      limits: {
        maxTotalBytes: LIMITS.maxTotalBytes,
        maxPages: LIMITS.maxPages,
        maxPdfBytes: LIMITS.maxPdfBytes,
        maxPdfPages: LIMITS.maxPdfPages,
      },
    });
    const bad = await api<CheckResponse>("POST", "/api/check", {
      files: [pdf("encrypted.pdf"), { path: "index.html", content: "<p>x</p>" }],
    });
    expect(bad.body).toMatchObject({ ok: false, issues: [{ code: "pdf-mixed" }] });

    const created = await api<UploadReceipt>("POST", "/api/docs", {
      files: [pdf("report.pdf")],
      password: "open-sesame",
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      action: "created",
      version: 1,
      totalBytes: fixture("report.pdf").length,
      pages: [{ path: "report.pdf", kind: "pdf", title: "Quarterly Field Report" }],
    });
    const id = created.body.id;
    const pw = { "x-sharedoc-password": "open-sesame" };

    const page = await api<PageContent>("GET", `/api/docs/${id}/pages`, undefined, pw);
    expect(page.body).toMatchObject({ path: "report.pdf", kind: "pdf", version: 1 });
    expect(page.body.html).toContain('<section class="pdf-page" id="page-2"');
    expect(page.body.html.split(page.body.bridgeMarker)).toHaveLength(2);

    const source = await api<DocSource>("GET", `/api/docs/${id}/source`, undefined, pw);
    expect(source.body.files).toEqual([
      { path: "report.pdf", content: fixture("report.pdf").toString("base64"), encoding: "base64" },
    ]);

    const file = await fetch(`${base}/api/docs/${id}/source/file`, { headers: pw });
    expect(file.status).toBe(200);
    expect(file.headers.get("content-type")).toBe("application/pdf");
    expect(file.headers.get("content-disposition")).toMatch(/^attachment; filename="report.pdf"/);
    expect(file.headers.get("x-content-type-options")).toBe("nosniff");
    expect(file.headers.get("cache-control")).toBe("no-store");
    expect(file.headers.get("content-length")).toBe(String(fixture("report.pdf").length));
    expect(Buffer.from(await file.arrayBuffer()).equals(fixture("report.pdf"))).toBe(true);
    // HEAD: the same headers from the object's metadata; no object body is opened
    const storage = srv.services.storage;
    let streams = 0;
    const getStream = storage.getStream;
    storage.getStream = (key) => (streams++, getStream.call(storage, key));
    try {
      const head = await fetch(`${base}/api/docs/${id}/source/file`, { method: "HEAD", headers: pw });
      expect(head.status).toBe(200);
      expect(head.headers.get("content-length")).toBe(String(fixture("report.pdf").length));
      expect(head.headers.get("content-disposition")).toMatch(/^attachment; filename="report.pdf"/);
      expect(await head.text()).toBe("");
      expect(streams).toBe(0);
      expect((await fetch(`${base}/api/docs/${id}/source/file`, { method: "HEAD" })).status).toBe(401);
      await (await fetch(`${base}/api/docs/${id}/source/file`, { headers: pw })).arrayBuffer();
      expect(streams).toBe(1);
    } finally {
      storage.getStream = getStream;
    }

    for (const headers of [{}, { "x-sharedoc-password": "wrong" }] as Record<string, string>[]) {
      const denied = await fetch(`${base}/api/docs/${id}/source/file`, { headers });
      expect(denied.status).toBe(401);
      expect(denied.headers.get("content-type")).toMatch(/json/);
    }
    expect((await api("GET", `/api/docs/${id}/source/file?path=nope.pdf`, undefined, pw)).status).toBe(404);
    expect((await api("GET", `/api/docs/aaaaaaaaaaaa/source/file`)).status).toBe(404);
  });

  it("stores the page without its pictures and delivers it complete everywhere; deletion takes both", async () => {
    const created = await api<UploadReceipt>("POST", "/api/docs", { files: [pdf("report.pdf")] });
    const id = created.body.id;
    const et = { [ET]: created.body.editToken ?? "" };
    const storage = srv.services.storage;
    const stored = (await storage.get(keys.page(id, 1, "report.pdf")))!;
    expect(stored).not.toContain("base64");
    expect(stored).toContain('src=""');
    expect(await storage.getBytes(keys.pdfImages(id, 1, "report.pdf"))).not.toBeNull();
    await api("PUT", `/api/docs/${id}`, { files: [pdf("report-v2.pdf")] }, et);

    for (const version of [1, 2]) {
      const page = (await api<PageContent>("GET", `/api/docs/${id}/pages?version=${version}`)).body;
      const raw = await fetch(`${base}/d/${id}/raw?version=${version}`);
      const rawHtml = await raw.text();
      const rawByPath = await (await fetch(`${base}/d/${id}/raw/report.pdf?version=${version}`)).text();
      expect(raw.headers.get("content-security-policy")).toMatch(
        /^sandbox allow-scripts; default-src 'none'/,
      );
      // two pages, two pictures each delivery, where the stored page has empty sources
      for (const html of [page.html, rawHtml, rawByPath]) {
        expect(html.match(/<img [^>]*src="data:image\/webp;base64,[A-Za-z0-9+/=]+"/g)).toHaveLength(2);
        expect(html).not.toContain('src=""');
      }
      expect(withoutViewerBits(page)).toBe(rawHtml);
      expect(rawByPath).toBe(rawHtml);
      // the CSP meta is the first thing in <head>, the marker right after it
      expect(page.html).toMatch(/^<!doctype html>\n<html><head><meta http-equiv="Content-Security-Policy"/);
      expect(page.html.indexOf(page.bridgeMarker)).toBeLessThan(page.html.indexOf("<img"));
    }

    // deletion removes the pages, the pictures and the originals of every version
    expect((await api("DELETE", `/api/docs/${id}`, undefined, et)).status).toBe(200);
    for (const v of [1, 2]) {
      expect(await storage.get(keys.page(id, v, "report.pdf"))).toBeNull();
      expect(await storage.getBytes(keys.pdfImages(id, v, "report.pdf"))).toBeNull();
      expect(await storage.getBytes(keys.source(id, v, "report.pdf"))).toBeNull();
    }

    // so does expiry, and a deletion that failed is queued for the sweeper (one prefix per doc)
    const expiring = await api<UploadReceipt>("POST", "/api/docs", { files: [pdf("scanned.pdf", "s.pdf")] });
    await srv.services
      .sql`UPDATE docs SET expires_at = now() - interval '1 minute' WHERE id = ${expiring.body.id}`;
    expect(await sweepExpired(srv.services)).toBeGreaterThanOrEqual(1);
    expect(await storage.getBytes(keys.pdfImages(expiring.body.id, 1, "s.pdf"))).toBeNull();
  });

  it("refuses to deliver a PDF page whose pictures are missing, foreign or do not match", async () => {
    const storage = srv.services.storage;
    const a = await api<UploadReceipt>("POST", "/api/docs", { files: [pdf("report.pdf")] });
    const b = await api<UploadReceipt>("POST", "/api/docs", { files: [pdf("report-v2.pdf", "report.pdf")] });
    const key = (id: string) => keys.pdfImages(id, 1, "report.pdf");
    const objectOfB = (await storage.getBytes(key(b.body.id)))!.body;
    const expectRefused = async (id: string, what: string) => {
      // a fresh server process has nothing cached: read through storage as it would
      evictDocFromCache(id);
      for (const path of [`/api/docs/${id}/pages`, `/d/${id}/raw`]) {
        const res = await fetch(base + path);
        expect(res.status, `${what} ${path}`).toBe(500);
        expect(await res.json(), `${what} ${path}`).toMatchObject({ error: "pdf-images-unavailable" });
      }
    };
    // missing
    await storage.deletePrefix(key(a.body.id));
    await expectRefused(a.body.id, "missing");
    // foreign: the picture object of another document's page (valid, but made for another HTML)
    await storage.putBytes(key(a.body.id), objectOfB, "application/octet-stream");
    await expectRefused(a.body.id, "foreign");
    // mismatching: the right object, but the stored HTML changed under it by one character
    const own = (await storage.getBytes(key(b.body.id)))!.body;
    const html = (await storage.get(keys.page(b.body.id, 1, "report.pdf")))!;
    await storage.put(
      keys.page(b.body.id, 1, "report.pdf"),
      html.replace("<title>", "<title> "),
      "text/html",
    );
    await expectRefused(b.body.id, "mismatching");
    // and a page whose object was tampered with (a picture that is not WebP)
    await storage.put(keys.page(b.body.id, 1, "report.pdf"), html, "text/html");
    const tampered = Buffer.from(own);
    const firstRiff = tampered.indexOf("RIFF");
    tampered.write("JUNK", firstRiff, "latin1");
    await storage.putBytes(key(b.body.id), tampered, "application/octet-stream");
    await expectRefused(b.body.id, "tampered");
    // restored, it is delivered again
    await storage.putBytes(key(b.body.id), own, "application/octet-stream");
    evictDocFromCache(b.body.id);
    expect((await api<PageContent>("GET", `/api/docs/${b.body.id}/pages`)).status).toBe(200);
  });

  it("answers a failed publish only after every write of it settled; a retry then publishes intact", async () => {
    const storage = srv.services.storage;
    const created = await api<UploadReceipt>("POST", "/api/docs", { files: [pdf("report.pdf")] });
    const id = created.body.id;
    const et = { [ET]: created.body.editToken ?? "" };
    const { put, putBytes } = storage;
    let lateLanded = 0;
    // version 2: the page write fails at once, the original's write is slow and lands late
    storage.put = async (key, body, type) => {
      if (key === keys.page(id, 2, "report.pdf")) throw new Error("injected write failure");
      return put.call(storage, key, body, type);
    };
    storage.putBytes = async (key, body, type) => {
      if (key === keys.source(id, 2, "report.pdf")) {
        await new Promise((r) => setTimeout(r, 700));
        await putBytes.call(storage, key, body, type);
        lateLanded = Date.now();
        return;
      }
      return putBytes.call(storage, key, body, type);
    };
    let failedAt: number;
    try {
      const failed = await api<{ error: string }>(
        "PUT",
        `/api/docs/${id}`,
        { files: [pdf("report-v2.pdf")] },
        et,
      );
      failedAt = Date.now();
      expect(failed.status).toBe(500);
    } finally {
      storage.put = put;
      storage.putBytes = putBytes;
    }
    // the answer came after the slow sibling had landed, and its objects were cleaned up after it
    expect(lateLanded).toBeGreaterThan(0);
    expect(failedAt).toBeGreaterThanOrEqual(lateLanded);
    expect(await storage.getBytes(keys.source(id, 2, "report.pdf"))).toBeNull();
    expect(await storage.getBytes(keys.pdfImages(id, 2, "report.pdf"))).toBeNull();
    // the retry takes the same version number and paths, and nothing of the failed attempt is in its way
    const retry = await api<UploadReceipt>("PUT", `/api/docs/${id}`, { files: [pdf("report-v2.pdf")] }, et);
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ action: "updated", version: 2 });
    await new Promise((r) => setTimeout(r, 300));
    evictDocFromCache(id);
    const page = await api<PageContent>("GET", `/api/docs/${id}/pages?version=2`);
    expect(page.status).toBe(200);
    expect(page.body.html.match(/src="data:image\/webp;base64,/g)).toHaveLength(2);
    const file = await fetch(`${base}/api/docs/${id}/source/file?version=2`);
    expect(Buffer.from(await file.arrayBuffer()).equals(fixture("report-v2.pdf"))).toBe(true);
  });

  it("refuses PDFs it cannot take, with stable codes", async () => {
    const enc = await api<{ error: string; issues: { code: string }[] }>("POST", "/api/docs", {
      files: [pdf("encrypted.pdf")],
    });
    expect(enc.status).toBe(422);
    expect(enc.body).toMatchObject({ error: "pdf-rejected", issues: [{ code: "pdf-encrypted" }] });
    const html = Buffer.from("<p>hello</p>").toString("base64");
    const notPdf = await api<{ issues: { code: string }[] }>("POST", "/api/docs", {
      files: [{ path: "a.pdf", content: html, encoding: "base64" }],
    });
    expect(notPdf.body.issues[0]?.code).toBe("pdf-invalid");
    // larger than the plain JSON limit, still within the upload limit: refused by the PDF limit
    const big = "A".repeat(Math.ceil(LIMITS.maxPdfBytes / 3) * 4 + 1024);
    const large = await api<{ error: string; issues: { code: string }[] }>("POST", "/api/docs", {
      files: [{ path: "a.pdf", content: big, encoding: "base64" }],
    });
    expect(large.status).toBe(413);
    expect(large.body.issues[0]?.code).toBe("pdf-too-large");
    // other routes keep the plain limit
    const comment = await api<{ error: string }>("POST", "/api/docs/aaaaaaaaaaaa/comments", {
      body: "x".repeat(7 * 1024 * 1024),
    });
    expect(comment.status).toBe(413);
  });

  it("answers load and time refusals with retryable statuses, the PDF's own faults with 422", async () => {
    const timeout = await withConverter(new PdfConverter({ timeoutMs: 5 }), () =>
      api<{ error: string; issues: { code: string }[] }>("POST", "/api/docs", { files: [pdf("report.pdf")] }),
    );
    expect(timeout.status).toBe(503);
    expect(timeout.body).toMatchObject({ error: "pdf-timeout", issues: [{ code: "pdf-timeout" }] });
    expect(timeout.headers.get("retry-after")).toBe("10");

    const limited = new PdfConverter({ ratePerWindow: 1 });
    await withConverter(limited, async () => {
      expect((await api("POST", "/api/check", { files: [pdf("scanned.pdf", "s.pdf")] })).status).toBe(200);
      const again = await api<{ error: string }>("POST", "/api/check", {
        files: [pdf("scanned.pdf", "s.pdf")],
      });
      expect(again.status).toBe(429);
      expect(again.body.error).toBe("rate-limited");
      expect(again.headers.get("retry-after")).toBe("10");
      // HTML and Markdown are not conversions
      expect(
        (await api("POST", "/api/check", { files: [{ path: "index.md", content: "# x" }] })).status,
      ).toBe(200);
    });

    const crashed = await withConverter(new PdfConverter({ child: childModule("crash") }), () =>
      api<{ error: string; issues: { code: string }[] }>("POST", "/api/docs", { files: [pdf("report.pdf")] }),
    );
    expect(crashed.status).toBe(422);
    expect(crashed.body).toMatchObject({ error: "pdf-rejected", issues: [{ code: "pdf-crashed" }] });

    // a converter that cannot start, or breaks its protocol, is the service's fault: retry later
    for (const name of ["nostart", "liar-meta"]) {
      const broken = await withConverter(new PdfConverter({ child: childModule(name) }), () =>
        api<{ error: string; issues: { code: string }[] }>("POST", "/api/docs", {
          files: [pdf("report.pdf")],
        }),
      );
      expect(broken.status, name).toBe(503);
      expect(broken.body.error, name).toBe("pdf-unavailable");
      expect(broken.headers.get("retry-after"), name).toBe("10");
    }
  });

  it("charges the rate limit of a small PDF before decoding it", async () => {
    const limited = new PdfConverter({ ratePerWindow: 1 });
    await withConverter(limited, async () => {
      // not base64 at all: decoding would answer 422 invalid-encoding; the rate limit answers first
      const broken = { files: [{ path: "x.pdf", content: "%%% not base64", encoding: "base64" }] };
      const first = await api<{ issues: { code: string }[] }>("POST", "/api/check", broken);
      expect(first.body.issues[0]?.code).toBe("invalid-encoding");
      const second = await api<{ error: string }>("POST", "/api/check", broken);
      expect(second.status).toBe(429);
      expect(second.body.error).toBe("rate-limited");
      expect((await api("POST", "/api/docs", broken)).status).toBe(429);
      expect(limited.load).toEqual({ running: 0, tickets: 0, queued: 0 });
    });
  });

  it("closes the connection of a large body that does not arrive in time, and frees its ticket", async () => {
    const slowBody = new PdfConverter({ bodyDeadlineMs: 500 });
    await withConverter(slowBody, async () => {
      const t0 = Date.now();
      const outcome = await new Promise<string>((resolve) => {
        const req = httpRequest(`${base}/api/check`, {
          method: "POST",
          headers: { "content-type": "application/json", "content-length": String(10 * 1024 * 1024) },
          agent: false,
        });
        req.on("response", (res) => resolve(`answered ${res.statusCode}`));
        req.on("error", (err) => resolve(`closed (${(err as NodeJS.ErrnoException).code})`));
        req.on("close", () => resolve("closed"));
        req.write('{"files":[{"path":"x.pdf","encoding":"base64","content":"');
        // …and nothing more
      });
      expect(outcome).toMatch(/^closed/);
      expect(Date.now() - t0).toBeGreaterThanOrEqual(450);
      expect(Date.now() - t0).toBeLessThan(5_000);
      for (let i = 0; i < 50 && slowBody.load.tickets > 0; i++) await new Promise((r) => setTimeout(r, 20));
      expect(slowBody.load).toEqual({ running: 0, tickets: 0, queued: 0 });
    });
  });

  it("admits a large body only with a conversion ticket, decided before the body is read", async () => {
    const large = { "content-type": "application/json", "content-length": String(10 * 1024 * 1024) };
    const tight = new PdfConverter({ concurrency: 1, maxQueue: 0, maxPerAddress: 1 });
    await withConverter(tight, async () => {
      // all tickets taken (by another address): 503 at once, the body never sent
      const other = tight.reserve("203.0.113.9");
      expect(other.ok).toBe(true);
      const busy = await headersOnly("/api/check", large);
      expect(busy.status).toBe(503);
      expect(JSON.parse(busy.body)).toMatchObject({ error: "busy", issues: [{ code: "pdf-busy" }] });
      if (other.ok) other.ticket.release();
    });
    const perAddress = new PdfConverter({ maxPerAddress: 1 });
    await withConverter(perAddress, async () => {
      const mine = perAddress.reserve("127.0.0.1");
      expect((await headersOnly("/api/docs", large)).status).toBe(503);
      if (mine.ok) mine.ticket.release();
    });
    // too large for any upload, or chunked (no usable length) and over the plain limit
    expect(
      (await headersOnly("/api/check", { ...large, "content-length": String(UPLOAD_BODY_LIMIT + 1) })).status,
    ).toBe(413);
    const chunked = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(`${base}/api/check`, {
        method: "POST",
        headers: { "content-type": "application/json", "transfer-encoding": "chunked" },
        agent: false,
      });
      req.on("response", (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end(" ".repeat(7 * 1024 * 1024));
    });
    expect(chunked).toBe(413);
    // the tickets of finished requests are back
    expect(srv.services.converter.load).toEqual({ running: 0, tickets: 0, queued: 0 });
  });

  it("refuses an anonymous PDF check where uploads need a login, before the body is read", async () => {
    const prev = srv.services.config.auth;
    srv.services.config.auth = withAuth(srv.services.config, { requireLoginForUpload: true }).auth;
    try {
      const small = await api<{ error: string }>("POST", "/api/check", { files: [pdf("report.pdf")] });
      expect(small.status).toBe(401);
      expect(small.body.error).toBe("login-required");
      const large = await headersOnly("/api/check", {
        "content-type": "application/json",
        "content-length": String(10 * 1024 * 1024),
      });
      expect(large.status).toBe(401);
      // checking HTML stays open; a logged-in caller may check a PDF
      expect(
        (await api("POST", "/api/check", { files: [{ path: "index.md", content: "# x" }] })).status,
      ).toBe(200);
      const user = await createTestUser(srv.services.sql);
      expect((await api("POST", "/api/check", { files: [pdf("report.pdf")] }, user.headers)).status).toBe(
        200,
      );
    } finally {
      srv.services.config.auth = prev;
    }
  });

  it("kills the conversion of a request whose client went away", async () => {
    const slow = new PdfConverter({ child: childModule("silent"), timeoutMs: 30_000 });
    await withConverter(slow, async () => {
      const ctrl = new AbortController();
      const req = fetch(`${base}/api/check`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ files: [pdf("report.pdf")] }),
        signal: ctrl.signal,
      }).catch(() => null);
      for (let i = 0; i < 50 && slow.pids.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
      expect(slow.load.running).toBe(1);
      const [pid] = slow.pids;
      expect(processAlive(pid!)).toBe(true);
      ctrl.abort();
      await req;
      for (let i = 0; i < 100 && processAlive(pid!); i++) await new Promise((r) => setTimeout(r, 20));
      // the child process itself is gone, not only the counters
      expect(processAlive(pid!)).toBe(false);
      expect(slow.pids).toEqual([]);
      expect(slow.load).toEqual({ running: 0, tickets: 0, queued: 0 });
    });
  });

  it("a new PDF version re-anchors text and page comments; identical bytes are unchanged without converting", async () => {
    const created = await api<UploadReceipt>("POST", "/api/docs", { files: [pdf("report.pdf")] });
    const id = created.body.id;
    const et = { [ET]: created.body.editToken ?? "" };
    const post = (anchor: unknown) =>
      api<Comment>("POST", `/api/docs/${id}/comments`, {
        body: "see here",
        author: alice,
        anchor,
        version: 1,
      });
    const quote = await post({ type: "text", page: "report.pdf", exact: "taken at fifteen sites across" });
    const region = await post({
      type: "region",
      page: "report.pdf",
      selector: "#page-2",
      rect: { x: 500, y: 600, w: 4000, h: 1500 },
    });
    const drawing = await post({
      type: "drawing",
      page: "report.pdf",
      selector: "#page-1",
      box: { w: 800, h: 1131 },
      shapes: smallSketch,
    });
    const changed = await post({ type: "text", page: "report.pdf", exact: "approved in March" });
    for (const c of [quote, region, drawing, changed]) expect(c.status).toBe(201);
    expect(region.body.anchor).toMatchObject({ selector: "#page-2", tag: "section" });

    // identical bytes: recognised from their hash, the converter is never asked (this one would fail)
    await withConverter(new PdfConverter({ child: childModule("crash") }), async () => {
      const same = await api<UploadReceipt>("PUT", `/api/docs/${id}`, { files: [pdf("report.pdf")] }, et);
      expect(same.status).toBe(200);
      expect(same.body).toMatchObject({ action: "unchanged", version: 1 });
      // ... under another file name too (the page keeps its path)
      const renamed = await api<UploadReceipt>(
        "PUT",
        `/api/docs/${id}`,
        { files: [pdf("report.pdf", "copy.pdf")] },
        et,
      );
      expect(renamed.body).toMatchObject({ action: "unchanged", version: 1 });
      // ... but only for a caller allowed to upload: no hash oracle
      const anon = await api<{ error: string }>("PUT", `/api/docs/${id}`, { files: [pdf("report.pdf")] });
      expect(anon.status).toBe(403);
    });

    const v2 = await api<UploadReceipt>("PUT", `/api/docs/${id}`, { files: [pdf("report-v2.pdf")] }, et);
    expect(v2.body).toMatchObject({ action: "updated", version: 2, comments: { anchored: 3, outdated: 1 } });
    const list = await api<CommentListResponse>("GET", `/api/docs/${id}/comments`);
    const status = new Map(list.body.threads.map((t) => [t.id, t.anchorStatus]));
    expect(status.get(quote.body.id)).toBe("anchored");
    expect(status.get(region.body.id)).toBe("anchored");
    expect(status.get(drawing.body.id)).toBe("anchored");
    expect(status.get(changed.body.id)).toBe("outdated");

    // the old version's original stays downloadable
    const v1file = await fetch(`${base}/api/docs/${id}/source/file?version=1`, { headers: et });
    expect(Buffer.from(await v1file.arrayBuffer()).equals(fixture("report.pdf"))).toBe(true);
    expect(v1file.headers.get("x-sharedoc-version")).toBe("1");
  });

  it("keeps the page of a PDF doc across versions whatever the new file is called", async () => {
    const created = await api<UploadReceipt>("POST", "/api/docs", { files: [pdf("report.pdf")] });
    const id = created.body.id;
    const et = { [ET]: created.body.editToken ?? "" };
    const quote = await api<Comment>("POST", `/api/docs/${id}/comments`, {
      body: "quote",
      author: alice,
      anchor: { type: "text", page: "report.pdf", exact: "taken at fifteen sites across" },
    });
    const region = await api<Comment>("POST", `/api/docs/${id}/comments`, {
      body: "region",
      author: alice,
      anchor: {
        type: "region",
        page: "report.pdf",
        selector: "#page-2",
        rect: { x: 500, y: 600, w: 4000, h: 1500 },
      },
    });
    const v2 = await api<UploadReceipt>(
      "PUT",
      `/api/docs/${id}`,
      { files: [pdf("report-v2.pdf", "Report final v2.pdf")] },
      et,
    );
    expect(v2.body).toMatchObject({
      action: "updated",
      version: 2,
      pages: [{ path: "report.pdf", kind: "pdf", fileName: "Report final v2.pdf" }],
      comments: { anchored: 2, outdated: 0 },
    });
    const threads = (await api<CommentListResponse>("GET", `/api/docs/${id}/comments`)).body.threads;
    expect(threads.find((t) => t.id === quote.body.id)?.anchorStatus).toBe("anchored");
    expect(threads.find((t) => t.id === region.body.id)?.anchorStatus).toBe("anchored");
    // the file keeps its own name for downloads; the page keeps its path
    const meta = (
      await api<DocMeta & { pages: { path: string; fileName?: string }[] }>("GET", `/api/docs/${id}`)
    ).body;
    expect(meta.pages).toEqual([
      expect.objectContaining({ path: "report.pdf", fileName: "Report final v2.pdf" }),
    ]);
    const file = await fetch(`${base}/api/docs/${id}/source/file`);
    expect(file.headers.get("content-disposition")).toBe(
      `attachment; filename="Report final v2.pdf"; filename*=UTF-8''Report%20final%20v2.pdf`,
    );
    const source = (await api<DocSource>("GET", `/api/docs/${id}/source`)).body;
    expect(source.files[0]).toMatchObject({ path: "Report final v2.pdf", encoding: "base64" });
    // a comment on the new version names the same page
    expect(
      (
        await api("POST", `/api/docs/${id}/comments`, {
          body: "v2",
          author: alice,
          anchor: { type: "text", page: "report.pdf", exact: "taken at fifteen sites across" },
          version: 2,
        })
      ).status,
    ).toBe(201);
  });

  it("switching between HTML and PDF: comments go outdated and come back with their page", async () => {
    const html = `<!doctype html><title>Notes</title><p>Measurements were taken at fifteen sites across the region.</p>`;
    const created = await api<UploadReceipt>("POST", "/api/docs", {
      files: [{ path: "index.html", content: html }],
    });
    const id = created.body.id;
    const et = { [ET]: created.body.editToken ?? "" };
    const c = await api<Comment>("POST", `/api/docs/${id}/comments`, {
      body: "x",
      author: alice,
      anchor: { type: "text", page: "index.html", exact: "taken at fifteen sites across" },
    });
    const toPdf = await api<UploadReceipt>("PUT", `/api/docs/${id}`, { files: [pdf("report.pdf")] }, et);
    // the PDF is its own page (report.pdf): the comment on index.html has no page there
    expect(toPdf.body).toMatchObject({
      pages: [{ path: "report.pdf" }],
      comments: { anchored: 0, outdated: 1 },
    });
    const back = await api<UploadReceipt>(
      "PUT",
      `/api/docs/${id}`,
      { files: [{ path: "index.html", content: html }] },
      et,
    );
    expect(back.body).toMatchObject({ comments: { anchored: 1, outdated: 0 } });
    const threads = (await api<CommentListResponse>("GET", `/api/docs/${id}/comments`)).body.threads;
    expect(threads.find((t) => t.id === c.body.id)?.anchorStatus).toBe("anchored");
  });

  it("keeps the page through the CLI too: upload, comment, upload a renamed file with --doc", async () => {
    const home = mkdtempSync(join(tmpdir(), "sharedoc-cli-"));
    // the CLI from its current source, bundled here (the package's own dist may be stale or rebuilt
    // by its tests at the same time)
    const cliDir = fileURLToPath(new URL("../../../packages/cli/", import.meta.url));
    const esbuild = (await import(
      pathToFileURL(createRequire(join(cliDir, "package.json")).resolve("esbuild")).href
    )) as { build(options: Record<string, unknown>): Promise<unknown> };
    const cli = join(home, "cli.mjs");
    await esbuild.build({
      absWorkingDir: cliDir,
      entryPoints: ["src/cli.ts"],
      outfile: cli,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      logLevel: "silent",
      banner: {
        js: "import { createRequire as __r } from 'node:module'; const require = __r(import.meta.url);",
      },
      define: { __SHAREDOC_VERSION__: JSON.stringify("0.0.0-test") },
    });
    const run = (args: string[]) =>
      new Promise<{ code: number; json: Record<string, unknown> }>((resolve, reject) => {
        const p = spawn(process.execPath, [cli, ...args, "--json"], {
          cwd: home,
          env: {
            PATH: process.env.PATH,
            HOME: home,
            SHAREDOC_HOME: home,
            SHAREDOC_API_URL: base,
            NO_COLOR: "1",
          },
        });
        let out = "";
        let err = "";
        p.stdout.on("data", (d: Buffer) => (out += d.toString()));
        p.stderr.on("data", (d: Buffer) => (err += d.toString()));
        p.on("error", reject);
        p.on("close", (code) => {
          try {
            resolve({ code: code ?? 1, json: JSON.parse(out) as Record<string, unknown> });
          } catch {
            reject(new Error(`sharedoc ${args.join(" ")} exited ${code}: ${out}${err}`));
          }
        });
      });
    try {
      writeFileSync(join(home, "report.pdf"), fixture("report.pdf"));
      writeFileSync(join(home, "report-final.pdf"), fixture("report-v2.pdf"));
      const up = await run(["upload", "report.pdf"]);
      expect(up.code).toBe(0);
      const id = up.json.id as string;
      const quote = await run([
        "comments",
        "add",
        id,
        "check this",
        "--quote",
        "taken at fifteen sites across",
      ]);
      expect(quote.code).toBe(0);
      const region = await run([
        "comments",
        "add",
        id,
        "and this area",
        "--selector",
        "#page-2",
        "--region",
        "5,6,40,15",
      ]);
      expect(region.code).toBe(0);
      const v2 = await run(["upload", "report-final.pdf", "--doc", id]);
      expect(v2.json).toMatchObject({
        action: "updated",
        version: 2,
        comments: { anchored: 2, outdated: 0 },
      });
      const list = await run(["comments", "list", id]);
      const threads = (list.json.threads as { body: string; anchorStatus: string }[]) ?? [];
      expect(threads.map((t) => [t.body, t.anchorStatus]).sort()).toEqual([
        ["and this area", "anchored"],
        ["check this", "anchored"],
      ]);
      // download writes the file under the name it was uploaded with
      const dl = await run(["download", id, "--out", join(home, "dl")]);
      expect((dl.json.files as { path: string }[])[0]!.path).toBe("report-final.pdf");
      expect(readFileSync(join(home, "dl", "report-final.pdf")).equals(fixture("report-v2.pdf"))).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 120_000);
});

describe.skipIf(!infra)("PDF originals of restricted docs (integration)", () => {
  let auth: RunningServer;
  let at: string;
  beforeAll(async () => {
    const config = withAuth({ ...loadConfig(), sessionSecret: "pdf-auth-secret", host: "127.0.0.1" });
    auth = await startServer(config, { port: 0 });
    at = auth.url;
    auth.services.config.publicUrl = at;
  });
  afterAll(async () => {
    await auth?.close();
  });

  it("serves both source routes to members only, for every version; a revoked member loses them", async () => {
    const owner = await createTestUser(auth.services.sql, { name: "Owner" });
    const member = await createTestUser(auth.services.sql, { name: "Member" });
    const stranger = await createTestUser(auth.services.sql, { name: "Stranger" });
    const created = await api<UploadReceipt>(
      "POST",
      "/api/docs",
      { files: [pdf("report.pdf")], linkMode: "restricted" },
      owner.headers,
      at,
    );
    expect(created.status).toBe(201);
    const id = created.body.id;
    expect(
      (
        await api(
          "PUT",
          `/api/docs/${id}/members`,
          { email: member.user.email, role: "viewer" },
          owner.headers,
          at,
        )
      ).status,
    ).toBe(200);
    expect(
      (await api("PUT", `/api/docs/${id}`, { files: [pdf("report-v2.pdf")] }, owner.headers, at)).status,
    ).toBe(200);

    const routes = [
      `/api/docs/${id}/source`,
      `/api/docs/${id}/source?version=1`,
      `/api/docs/${id}/source/file`,
      `/api/docs/${id}/source/file?version=1`,
    ];
    for (const path of routes) {
      for (const who of [owner, member]) {
        const res = await fetch(at + path, { headers: who.headers });
        expect(res.status, `${who.user.name} ${path}`).toBe(200);
        await res.arrayBuffer();
      }
      const v1 = await fetch(at + `/api/docs/${id}/source/file?version=1`, { headers: member.headers });
      expect(Buffer.from(await v1.arrayBuffer()).equals(fixture("report.pdf"))).toBe(true);
      for (const headers of [stranger.headers, {}]) {
        const res = await fetch(at + path, { headers });
        expect(res.status, `stranger/anonymous ${path}`).toBe(403);
        expect(await res.json()).toMatchObject({ error: "restricted" });
      }
    }
    expect(
      (await api("DELETE", `/api/docs/${id}/members/${member.user.id}`, undefined, owner.headers, at)).status,
    ).toBe(200);
    for (const path of routes) {
      const res = await fetch(at + path, { headers: member.headers });
      expect(res.status, `revoked ${path}`).toBe(403);
      await res.arrayBuffer();
    }
  });
});
