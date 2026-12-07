/**
 * PDF uploads end to end against the real Postgres + S3 from docker-compose.dev.yaml (skipped when
 * unreachable): create, check, pages, source (JSON and the original file), versions and re-anchoring.
 */
import { readFileSync } from "node:fs";
import { connect as tcpConnect } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  LIMITS,
  type CheckResponse,
  type Comment,
  type CommentListResponse,
  type DocSource,
  type PageContent,
  type UploadReceipt,
} from "@sharedoc/shared";
import { startServer, type RunningServer } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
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
): Promise<{ status: number; body: T; headers: Headers }> {
  const res = await fetch(base + path, {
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
const alice = { name: "Alice", kind: "human" as const, id: "alice-0001" };
const fixture = (name: string) => readFileSync(new URL(`./fixtures/pdf/${name}`, import.meta.url));
const pdf = (name: string, path = "report.pdf") => ({
  path,
  content: fixture(name).toString("base64"),
  encoding: "base64" as const,
});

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

  it("checks, creates and serves a PDF doc; the original file only with access", async () => {
    const check = await api<CheckResponse>("POST", "/api/check", { files: [pdf("report.pdf")] });
    expect(check.body).toMatchObject({
      ok: true,
      issues: [],
      pages: [{ path: "report.pdf", kind: "pdf", title: "Quarterly Field Report" }],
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
    expect(Buffer.from(await file.arrayBuffer()).equals(fixture("report.pdf"))).toBe(true);

    for (const headers of [{}, { "x-sharedoc-password": "wrong" }] as Record<string, string>[]) {
      const denied = await fetch(`${base}/api/docs/${id}/source/file`, { headers });
      expect(denied.status).toBe(401);
      expect(denied.headers.get("content-type")).toMatch(/json/);
    }
    expect((await api("GET", `/api/docs/${id}/source/file?path=nope.pdf`, undefined, pw)).status).toBe(404);
    expect((await api("GET", `/api/docs/aaaaaaaaaaaa/source/file`)).status).toBe(404);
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

  it("a new PDF version re-anchors text and page comments; identical bytes are unchanged", async () => {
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

    const same = await api<UploadReceipt>("PUT", `/api/docs/${id}`, { files: [pdf("report.pdf")] }, et);
    expect(same.body).toMatchObject({ action: "unchanged", version: 1 });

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
});
