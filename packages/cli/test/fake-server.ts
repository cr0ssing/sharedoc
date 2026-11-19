/**
 * In-process fake of the sharedoc HTTP API — just enough of the contract in packages/shared
 * to exercise the CLI end to end (no Postgres / S3 needed).
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  HEADERS,
  normalizeText,
  type ApiError,
  type CheckResponse,
  type Comment,
  type CommentThread,
  type DocMeta,
  type PageInfo,
  type PolicyIssue,
  type UploadFile,
  type UploadReceipt,
  type Webhook,
} from "@sharedoc/shared";

interface Version {
  version: number;
  files: UploadFile[];
  hash: string;
  createdAt: string;
}

interface FakeDoc {
  id: string;
  editToken: string;
  password: string | null;
  title: string;
  description: string;
  versions: Version[];
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  comments: Comment[];
  webhooks: Webhook[];
}

export interface RecordedRequest {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: unknown;
}

export interface FakeApi {
  url: string;
  docs: Map<string, FakeDoc>;
  requests: RecordedRequest[];
  close(): Promise<void>;
}

const rid = (n = 12): string => {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  return Array.from(randomBytes(n), (b) => alphabet[b % alphabet.length]).join("");
};

function pageTitle(file: UploadFile): string {
  const t = /<title>([^<]*)<\/title>/i.exec(file.content) ?? /^#\s+(.+)$/m.exec(file.content);
  return t?.[1]?.trim() || file.path;
}

function pageText(file: UploadFile): string {
  return normalizeText(file.content.replace(/<[^>]+>/g, " ").replace(/^#+\s*/gm, ""));
}

function policy(files: UploadFile[]): PolicyIssue[] {
  const issues: PolicyIssue[] = [];
  for (const f of files) {
    f.content.split("\n").forEach((line, i) => {
      if (/<iframe/i.test(line)) issues.push({ path: f.path, line: i + 1, code: "iframe", message: "<iframe> is not allowed" });
      if (/<script[^>]+src=/i.test(line)) issues.push({ path: f.path, line: i + 1, code: "external-script", message: "external scripts are not allowed" });
    });
  }
  return issues;
}

function pages(files: UploadFile[]): PageInfo[] {
  return files.map((f) => ({
    path: f.path,
    kind: /\.(md|markdown)$/i.test(f.path) ? "markdown" : "html",
    title: pageTitle(f),
    bytes: Buffer.byteLength(f.content),
  }));
}

function entryOf(files: UploadFile[]): UploadFile {
  return files.find((f) => /^index\.html?$/i.test(f.path)) ?? files.find((f) => /^index\.(md|markdown)$/i.test(f.path)) ?? files[0]!;
}

function expires(expiresIn: string | undefined): string | null {
  if (!expiresIn || expiresIn === "never") return null;
  const n = Number(expiresIn.slice(0, -1));
  const unit = { m: 60e3, h: 3600e3, d: 86400e3, w: 7 * 86400e3 }[expiresIn.slice(-1) as "m"]!;
  return new Date(Date.now() + n * unit).toISOString();
}

export async function startFakeApi(): Promise<FakeApi> {
  const docs = new Map<string, FakeDoc>();
  const requests: RecordedRequest[] = [];
  let base = "";

  const send = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const fail = (res: ServerResponse, status: number, error: string, message: string, issues?: PolicyIssue[]): void => {
    const body: ApiError = { ok: false, status, error, message, ...(issues ? { issues } : {}) };
    send(res, status, body);
  };

  const latest = (d: FakeDoc): Version => d.versions[d.versions.length - 1]!;
  const meta = (d: FakeDoc, owner: boolean): DocMeta => {
    const v = latest(d);
    return {
      id: d.id,
      locked: false,
      protected: !!d.password,
      title: d.title,
      description: d.description,
      version: v.version,
      versions: d.versions.map((x) => ({ version: x.version, createdAt: x.createdAt })),
      entry: entryOf(v.files).path,
      pages: pages(v.files),
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
      expiresAt: d.expiresAt,
      owner,
      url: `${base}/d/${d.id}`,
      rawUrl: `${base}/d/${d.id}/raw`,
    };
  };
  const receipt = (d: FakeDoc, action: UploadReceipt["action"]): UploadReceipt => {
    const v = latest(d);
    return {
      ok: true,
      action,
      id: d.id,
      url: `${base}/d/${d.id}`,
      rawUrl: `${base}/d/${d.id}/raw`,
      version: v.version,
      contentHash: v.hash,
      totalBytes: v.files.reduce((n, f) => n + Buffer.byteLength(f.content), 0),
      pages: pages(v.files),
      protected: !!d.password,
      expiresAt: d.expiresAt,
    };
  };
  const hash = (files: UploadFile[]): string => createHash("sha256").update(JSON.stringify(files)).digest("hex");

  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw ? (JSON.parse(raw) as Record<string, any>) : undefined;
    const url = new URL(req.url ?? "/", base);
    requests.push({ method: req.method ?? "", path: url.pathname + url.search, headers: req.headers, body });
    const m = req.method;
    const p = url.pathname;

    if (m === "GET" && p === "/api/health") return send(res, 200, { ok: true });
    if (m === "POST" && p === "/api/check") {
      const files = body!.files as UploadFile[];
      const issues = policy(files);
      const r: CheckResponse = {
        ok: issues.length === 0,
        issues,
        pages: pages(files),
        totalBytes: files.reduce((n, f) => n + Buffer.byteLength(f.content), 0),
        limits: { maxTotalBytes: 4 * 1024 * 1024, maxPages: 50 },
      };
      return send(res, 200, r);
    }
    if (m === "POST" && p === "/api/docs") {
      const files = body!.files as UploadFile[];
      const issues = policy(files);
      if (issues.length) return fail(res, 422, "policy-violation", "The upload violates the publishing policy", issues);
      const now = new Date().toISOString();
      const d: FakeDoc = {
        id: rid(),
        editToken: "sde_" + rid(24),
        password: body!.password ?? null,
        title: body!.title ?? pageTitle(entryOf(files)),
        description: body!.description ?? "",
        versions: [{ version: 1, files, hash: hash(files), createdAt: now }],
        expiresAt: expires(body!.expiresIn),
        createdAt: now,
        updatedAt: now,
        comments: [],
        webhooks: [],
      };
      docs.set(d.id, d);
      return send(res, 201, { ...receipt(d, "created"), editToken: d.editToken });
    }

    const dm = /^\/api\/docs\/([^/]+)(\/.*)?$/.exec(p);
    if (!dm) return fail(res, 404, "not-found", "No such route");
    const d = docs.get(dm[1]!);
    if (!d) return fail(res, 404, "not-found", "Document not found");
    const rest = dm[2] ?? "";
    const owner = req.headers[HEADERS.editToken] === d.editToken;
    const access = !d.password || owner || req.headers[HEADERS.password] === d.password;
    const needOwner = (): boolean => {
      if (owner) return true;
      fail(res, 403, "forbidden", "This action needs the edit token");
      return false;
    };
    const needAccess = (): boolean => {
      if (access) return true;
      fail(res, 401, "locked", "This document is password-protected");
      return false;
    };

    if (rest === "") {
      if (m === "GET") {
        if (!access) return send(res, 200, { id: d.id, locked: true, protected: true });
        return send(res, 200, meta(d, owner));
      }
      if (m === "PUT") {
        if (!needOwner()) return;
        const files = body!.files as UploadFile[];
        const issues = policy(files);
        if (issues.length) return fail(res, 422, "policy-violation", "The upload violates the publishing policy", issues);
        if (hash(files) === latest(d).hash) return send(res, 200, receipt(d, "unchanged"));
        const now = new Date().toISOString();
        d.versions.push({ version: latest(d).version + 1, files, hash: hash(files), createdAt: now });
        d.updatedAt = now;
        if (body!.title) d.title = body!.title;
        let anchored = 0;
        let outdated = 0;
        for (const c of d.comments) {
          if (c.parentId || !c.anchor) continue;
          const page = files.find((f) => f.path === c.anchor!.page);
          const ok = !!page && c.anchor.type === "text" && pageText(page).includes(c.anchor.exact);
          c.anchorStatus = ok ? "anchored" : "outdated";
          if (ok) anchored++;
          else outdated++;
        }
        return send(res, 200, { ...receipt(d, "updated"), comments: { anchored, outdated } });
      }
      if (m === "PATCH") {
        if (!needOwner()) return;
        if (body!.password !== undefined) d.password = body!.password;
        if (body!.expiresIn !== undefined) d.expiresAt = expires(body!.expiresIn);
        if (body!.title !== undefined) d.title = body!.title;
        return send(res, 200, meta(d, true));
      }
      if (m === "DELETE") {
        if (!needOwner()) return;
        docs.delete(d.id);
        return send(res, 200, { ok: true });
      }
    }
    if (m === "GET" && rest === "/source") {
      if (!needAccess()) return;
      const n = Number(url.searchParams.get("version") ?? latest(d).version);
      const v = d.versions.find((x) => x.version === n);
      if (!v) return fail(res, 404, "not-found", "No such version");
      return send(res, 200, { id: d.id, version: v.version, title: d.title, files: v.files });
    }
    if (rest === "/comments") {
      if (!needAccess()) return;
      if (m === "GET") {
        const status = url.searchParams.get("status") ?? "all";
        const threads: CommentThread[] = d.comments
          .filter((c) => !c.parentId)
          .filter((c) => status === "all" || (status === "open" ? !c.resolved : c.resolved))
          .map((c) => ({ ...c, replies: d.comments.filter((r) => r.parentId === c.id) }));
        return send(res, 200, { docId: d.id, version: latest(d).version, threads });
      }
      if (m === "POST") {
        const now = new Date().toISOString();
        let parentId: string | null = body!.parentId ?? null;
        if (parentId) {
          const parent = d.comments.find((c) => c.id === parentId);
          if (!parent) return fail(res, 404, "not-found", "Parent comment not found");
          parentId = parent.parentId ?? parent.id;
        }
        let anchor = body!.anchor ?? null;
        if (anchor) {
          const v = latest(d);
          const page = anchor.page ? v.files.find((f) => f.path === anchor.page) : entryOf(v.files);
          if (!page) return fail(res, 422, "anchor-not-found", `Page ${anchor.page} does not exist`);
          anchor = { ...anchor, page: page.path };
          if (anchor.type === "text") {
            const text = pageText(page);
            const count = text.split(anchor.exact).length - 1;
            if (count === 0) return fail(res, 422, "anchor-not-found", `Quote not found on ${page.path}`);
            if (count > 1) return fail(res, 422, "anchor-ambiguous", `Quote occurs ${count} times on ${page.path}`);
          }
        }
        const c: Comment = {
          id: "c_" + rid(10),
          docId: d.id,
          parentId,
          body: body!.body,
          author: body!.author,
          anchor: parentId ? null : anchor,
          anchorStatus: anchor && !parentId ? "anchored" : "none",
          resolved: false,
          resolvedBy: null,
          resolvedAt: null,
          version: latest(d).version,
          reactions: [],
          createdAt: now,
          updatedAt: now,
          edited: false,
        };
        d.comments.push(c);
        return send(res, 201, c);
      }
    }
    const cm = /^\/comments\/([^/]+)(\/reactions)?$/.exec(rest);
    if (cm) {
      if (!needAccess()) return;
      const c = d.comments.find((x) => x.id === cm[1]);
      if (!c) return fail(res, 404, "not-found", "Comment not found");
      if (m === "PATCH" && !cm[2]) {
        if (body!.resolved !== undefined) {
          c.resolved = body!.resolved;
          c.resolvedBy = body!.resolved ? body!.author.name : null;
          c.resolvedAt = body!.resolved ? new Date().toISOString() : null;
        }
        if (body!.body) {
          c.body = body!.body;
          c.edited = true;
        }
        return send(res, 200, c);
      }
      if (m === "POST" && cm[2]) {
        const author = body!.author;
        let r = c.reactions.find((x) => x.emoji === body!.emoji);
        if (!r) c.reactions.push((r = { emoji: body!.emoji, authors: [] }));
        if (r.authors.some((a) => a.id === author.id)) r.authors = r.authors.filter((a) => a.id !== author.id);
        else r.authors.push({ id: author.id, name: author.name });
        c.reactions = c.reactions.filter((x) => x.authors.length);
        return send(res, 200, c);
      }
    }
    if (rest === "/webhooks") {
      if (!needOwner()) return;
      if (m === "GET") return send(res, 200, d.webhooks);
      if (m === "POST") {
        const h: Webhook = {
          id: "wh_" + rid(8),
          url: body!.url,
          events: body!.events ?? ["comment.created"],
          hasSecret: !!body!.secret,
          createdAt: new Date().toISOString(),
          lastStatus: null,
          lastDeliveryAt: null,
        };
        d.webhooks.push(h);
        return send(res, 201, h);
      }
    }
    const wm = /^\/webhooks\/([^/]+)$/.exec(rest);
    if (wm && m === "DELETE") {
      if (!needOwner()) return;
      d.webhooks = d.webhooks.filter((h) => h.id !== wm[1]);
      return send(res, 200, { ok: true });
    }
    return fail(res, 404, "not-found", `No route ${m} ${p}`);
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url: base,
    docs,
    requests,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
