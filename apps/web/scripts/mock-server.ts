/**
 * Contract-faithful in-memory mock of the sharedoc API (see ARCHITECTURE.md + packages/shared),
 * used to develop and e2e-test the web app without Postgres/S3. Not for production.
 *
 *   pnpm --filter @sharedoc/web mock            # http://localhost:4848
 *   MOCK_PORT=4747 pnpm --filter @sharedoc/web mock
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  DEFAULT_PORT,
  HEADERS,
  PEER_COLORS,
  WS_CLOSE,
  clientMessageSchema,
  createCommentSchema,
  docSettingsSchema,
  editUrlFor,
  normalizeText,
  reactionSchema,
  unlockRequestSchema,
  updateCommentSchema,
  uploadRequestSchema,
  DEFAULT_SOURCE_URL,
  type AboutResponse,
  type Anchor,
  type ApiError,
  type Comment,
  type CommentThread,
  type DocMeta,
  type PageContent,
  type PageInfo,
  type Peer,
  type PolicyIssue,
  type ServerMessage,
  type UploadReceipt,
} from "@sharedoc/shared";
import { parseHTML } from "linkedom";
import { parse, serialize, type DefaultTreeAdapterTypes } from "parse5";
import { WebSocketServer, type WebSocket } from "ws";

const PORT = Number(process.env.MOCK_PORT ?? 4848);
const PUBLIC_URL = process.env.PUBLIC_URL ?? `http://localhost:${process.env.PUBLIC_PORT ?? 5173}`;
/** Like the server: browser origins whose WebSocket upgrades may use the access cookie. */
const ALLOWED_ORIGINS = new Set([
  new URL(PUBLIC_URL).origin,
  ...(process.env.ALLOWED_ORIGINS ?? "http://localhost:5173,http://127.0.0.1:5173")
    .split(",")
    .map((o) => o.trim()),
]);
void DEFAULT_PORT;

/** Copy of `DOC_CSP` in apps/server/src/policy.ts — keep in sync. */
const DOC_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval'",
  "style-src 'unsafe-inline' https:",
  "img-src https: data: blob:",
  "font-src https: data:",
  "media-src https: data: blob:",
  "connect-src 'none'",
  "worker-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");
const RAW_CSP = `sandbox allow-scripts; ${DOC_CSP}`;
const CSP_META = `<meta http-equiv="Content-Security-Policy" content="${DOC_CSP}">`;

/** Realtime limits of the server (apps/server/src/realtime.ts WS_LIMITS). */
const WS_LIMITS = { maxConnsPerRoom: 100, msgRate: 60, msgBurst: 120 };

// ───────────────────────────── model ─────────────────────────────

interface StoredPage {
  info: PageInfo;
  html: string;
  source: string;
}
interface Version {
  version: number;
  createdAt: string;
  hash: string;
  pages: StoredPage[];
  entry: string;
}
interface Doc {
  id: string;
  editTokenHash: string;
  title: string;
  description: string;
  password: string | null;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  versions: Version[];
  comments: Comment[];
  accessTokens: Set<string>;
}

const docs = new Map<string, Doc>();
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const now = () => new Date().toISOString();
const ALPHA = "abcdefghijklmnopqrstuvwxyz0123456789";
const newId = (n = 12) => Array.from(randomBytes(n), (b) => ALPHA[b % ALPHA.length]).join("");

// ───────────────────────────── helpers ─────────────────────────────

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
  res.end(JSON.stringify(body));
}
function fail(res: ServerResponse, status: number, error: string, message: string, issues?: PolicyIssue[]) {
  const body: ApiError = { ok: false, status, error, message, ...(issues ? { issues } : {}) };
  send(res, status, body);
}
async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return Symbol.for("invalid");
  }
}
function cookies(req: IncomingMessage) {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function header(req: IncomingMessage, name: string) {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}
function isOwner(req: IncomingMessage, doc: Doc) {
  const t = header(req, HEADERS.editToken);
  return !!t && sha(t) === doc.editTokenHash;
}
function hasAccess(req: IncomingMessage, doc: Doc, url?: URL, opts: { cookieAllowed?: boolean } = {}) {
  if (!doc.password) return true;
  if (isOwner(req, doc)) return true;
  if (header(req, HEADERS.password) === doc.password) return true;
  const cookie = opts.cookieAllowed === false ? undefined : cookies(req)[`sd_access_${doc.id}`];
  const tok = header(req, HEADERS.accessToken) ?? url?.searchParams.get("access") ?? cookie;
  return !!tok && doc.accessTokens.has(tok);
}

type P5Element = DefaultTreeAdapterTypes.Element;
const isP5Element = (n: DefaultTreeAdapterTypes.Node): n is P5Element => "tagName" in n;

/**
 * Copy of the server's `injectCspMeta` + `prepareViewerHtml` (apps/server/src/policy.ts, parse5): the
 * document CSP becomes the first child of <head> (explicit or implied), immediately followed by a
 * per-response random bridge marker that occurs exactly once.
 */
function prepareViewerHtml(html: string) {
  const doc = parse(html, { sourceCodeLocationInfo: true });
  const htmlEl = doc.childNodes.find((n): n is P5Element => isP5Element(n) && n.tagName === "html");
  const head = htmlEl?.childNodes.find((n): n is P5Element => isP5Element(n) && n.tagName === "head");
  const body = htmlEl?.childNodes.find((n): n is P5Element => isP5Element(n) && n.tagName === "body");
  let at: number | undefined = head?.sourceCodeLocation?.startTag?.endOffset;
  if (at === undefined) {
    const first = [
      head?.childNodes[0]?.sourceCodeLocation,
      body?.sourceCodeLocation?.startTag,
      body?.childNodes[0]?.sourceCodeLocation,
    ].flatMap((loc) => (loc ? [loc.startOffset] : []));
    at = first.length ? Math.min(...first) : (htmlEl?.sourceCodeLocation?.startTag?.endOffset ?? html.length);
  }
  let token = randomBytes(16).toString("hex");
  while (html.includes(token)) token = randomBytes(16).toString("hex");
  const bridgeMarker = `<script id="sd-bridge-${token}"></script>`;
  return { html: html.slice(0, at) + CSP_META + bridgeMarker + html.slice(at), bridgeMarker };
}

/**
 * Element picks (with tag/text of the live element) are checked against the stored HTML like the server
 * does (apps/server/src/anchors.ts `resolveElementAnchor`, strict): the selector's element must have the
 * tag and similar text, else the unique element with that tag + text is used, else 422.
 */
function validateElementPick(html: string, anchor: { selector: string; tag?: string; text?: string }) {
  const { document } = parseHTML(serialize(parse(html)));
  const textOfEl = (el: Element) => {
    const clone = el.cloneNode(true) as Element;
    for (const s of clone.querySelectorAll("script,style,noscript,template")) s.remove();
    return normalizeText(clone.textContent ?? "").slice(0, 120);
  };
  let matches: Element[];
  try {
    matches = [...document.querySelectorAll(anchor.selector)] as Element[];
  } catch {
    return { error: "Invalid selector" };
  }
  if (anchor.tag === undefined && anchor.text === undefined) {
    if (matches.length !== 1) return { error: `Selector matches ${matches.length} elements` };
    return { selector: anchor.selector, tag: matches[0]!.localName, text: textOfEl(matches[0]!) };
  }
  if (matches.length > 1) return { error: `Selector matches ${matches.length} elements` };
  const snippet = normalizeText(anchor.text ?? "");
  const direct = matches[0];
  if (direct && (!anchor.tag || direct.localName === anchor.tag)) {
    const byId = /#[A-Za-z][\w-]*$/.test(anchor.selector.trim());
    if (byId || anchor.text === undefined || similarity(textOfEl(direct), snippet) >= 0.6)
      return { selector: anchor.selector, tag: direct.localName, text: textOfEl(direct) };
  }
  if (anchor.tag && snippet) {
    const hits = ([...document.getElementsByTagName(anchor.tag)] as Element[]).filter(
      (el) => textOfEl(el) === snippet,
    );
    if (hits.length === 1) return { selector: cssPath(hits[0]!), tag: anchor.tag, text: snippet };
  }
  return {
    error:
      "The picked element is not part of the uploaded page — it only exists (there) after the document's scripts ran. Comment on text or on another element instead.",
  };
}
function similarity(a: string, b: string) {
  if (a === b) return 1;
  if (!a || !b) return 0;
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  const words = (s: string) =>
    new Set(
      s
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter(Boolean),
    );
  const wa = words(a);
  const wb = words(b);
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared++;
  const dice = wa.size + wb.size ? (2 * shared) / (wa.size + wb.size) : 0;
  return Math.max(n / Math.max(a.length, b.length), dice);
}
function cssPath(el: Element) {
  const steps: string[] = [];
  for (let cur: Element | null = el; cur && cur.localName !== "html"; cur = cur.parentElement) {
    if (cur.localName === "body") {
      steps.unshift("body");
      break;
    }
    let n = 1;
    for (let s = cur.previousElementSibling; s; s = s.previousElementSibling)
      if (s.localName === cur.localName) n++;
    steps.unshift(`${cur.localName}:nth-of-type(${n})`);
  }
  return steps.join(" > ");
}
/** Like the server: every change makes `updatedAt` strictly later (ms resolution). */
function bump(c: Comment) {
  const t = Math.max(Date.now(), Date.parse(c.updatedAt) + 1);
  c.updatedAt = new Date(t).toISOString();
}
function expired(doc: Doc) {
  return !!doc.expiresAt && Date.parse(doc.expiresAt) < Date.now();
}
function expiresAt(expiresIn: string | undefined): string | null {
  if (!expiresIn || expiresIn === "never") return null;
  const m = /^(\d+)([mhdw])$/.exec(expiresIn)!;
  const unit = { m: 60e3, h: 3600e3, d: 86400e3, w: 7 * 86400e3 }[m[2] as "m" | "h" | "d" | "w"];
  return new Date(Date.now() + Number(m[1]) * unit).toISOString();
}

// ───────────────────────────── rendering & policy ─────────────────────────────

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\w]+/g, "-")
    .replace(/^-|-$/g, "");

function inlineMd(s: string) {
  return esc(s)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*]+)\*/g, "<em>$1</em>")
    .replace(
      /\[([^\]]+)\]\(([^)\s]+)\)/g,
      (_m, t: string, h: string) => `<a href="${h.replace(/"/g, "%22")}">${t}</a>`,
    );
}

/** A deliberately small Markdown renderer (the real server uses marked + GFM). */
function renderMarkdown(src: string, title: string) {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let para: string[] = [];
  let list: string[] = [];
  const flush = () => {
    if (para.length) out.push(`<p>${inlineMd(para.join(" "))}</p>`);
    if (list.length) out.push(`<ul>${list.map((l) => `<li>${inlineMd(l)}</li>`).join("")}</ul>`);
    para = [];
    list = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (/^```/.test(l)) {
      flush();
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i]!)) code.push(lines[i++]!);
      out.push(`<pre><code>${esc(code.join("\n"))}</code></pre>`);
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(l);
    if (h) {
      flush();
      out.push(`<h${h[1]!.length} id="${slug(h[2]!)}">${inlineMd(h[2]!)}</h${h[1]!.length}>`);
      continue;
    }
    const li = /^\s*[-*]\s+(.*)$/.exec(l);
    if (li) {
      if (para.length) flush();
      list.push(li[1]!);
      continue;
    }
    if (!l.trim()) {
      flush();
      continue;
    }
    if (list.length) flush();
    para.push(l.trim());
  }
  flush();
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>:root{color-scheme:light dark}body{font:16px/1.65 ui-sans-serif,system-ui,sans-serif;max-width:46rem;margin:0 auto;padding:2.5rem 1.25rem;color:#1f2328;background:#fff}
h1,h2,h3{line-height:1.25}code{font:0.9em ui-monospace,monospace;background:#f2f3f5;padding:.1em .3em;border-radius:4px}pre{background:#f6f8fa;padding:1rem;border-radius:8px;overflow:auto}
a{color:#4f46e5}@media (prefers-color-scheme:dark){body{background:#16161a;color:#e6e6ea}code,pre{background:#24242a}a{color:#a5b4fc}}</style></head><body>${out.join("\n")}</body></html>`;
}

function policyIssues(path: string, html: string): PolicyIssue[] {
  const issues: PolicyIssue[] = [];
  const lineOf = (i: number) => html.slice(0, i).split("\n").length;
  const rules: [RegExp, string, string][] = [
    [
      /<script\b[^>]*\bsrc\s*=/gi,
      "external-script",
      "External scripts are not allowed; inline the script instead.",
    ],
    [/<form\b/gi, "form", "Forms are not allowed."],
    [/<(iframe|embed|object)\b/gi, "iframe", "Embedded frames/objects are not allowed."],
    [/\bhref\s*=\s*["']?\s*javascript:/gi, "javascript-url", "javascript: URLs are not allowed."],
    [/<meta\b[^>]*http-equiv\s*=\s*["']?refresh/gi, "meta-refresh", "Meta refresh is not allowed."],
    [/<base\b/gi, "base", "<base> is not allowed."],
  ];
  for (const [re, code, message] of rules)
    for (const m of html.matchAll(re)) issues.push({ path, code, message, line: lineOf(m.index ?? 0) });
  return issues;
}

function titleOf(html: string, fallback: string) {
  const t =
    /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1] ??
    /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html)?.[1]?.replace(/<[^>]+>/g, "");
  return normalizeText(t ?? "") || fallback;
}

/** Approximates `body.textContent` (scripts/styles removed), normalised. */
function textOf(html: string) {
  const body = /<body[^>]*>([\s\S]*)<\/body>/i.exec(html)?.[1] ?? html;
  return normalizeText(
    body
      .replace(/<(script|style|template|noscript)\b[\s\S]*?<\/\1>/gi, "")
      .replace(/<[^>]+>/g, "")
      .replace(/&nbsp;/g, " ")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, "&"),
  );
}

function buildVersion(
  files: { path: string; content: string }[],
  version: number,
): { v?: Version; issues: PolicyIssue[] } {
  const issues: PolicyIssue[] = [];
  const total = files.reduce((n, f) => n + Buffer.byteLength(f.content), 0);
  if (total > 4 * 1024 * 1024)
    issues.push({ path: files[0]!.path, code: "too-large", message: "Upload exceeds 4 MB" });
  const paths = files.map((f) => f.path);
  const entry =
    paths.find((p) => p === "index.html") ??
    paths.find((p) => p === "index.md") ??
    (paths.length === 1 ? paths[0] : undefined);
  if (!entry)
    issues.push({
      path: paths[0]!,
      code: "missing-index",
      message: "Multi-file uploads need an index.html or index.md",
    });
  const pages: StoredPage[] = files.map((f) => {
    const md = /\.(md|markdown)$/i.test(f.path);
    const fallback = f.path.replace(/\.[^.]+$/, "");
    const mdTitle = md ? (/^#\s+(.*)$/m.exec(f.content)?.[1] ?? fallback) : "";
    const html = md ? renderMarkdown(f.content, mdTitle) : f.content;
    if (!md) issues.push(...policyIssues(f.path, html));
    return {
      info: {
        path: f.path,
        kind: md ? "markdown" : "html",
        title: md ? mdTitle : titleOf(html, fallback),
        bytes: Buffer.byteLength(f.content),
      },
      html,
      source: f.content,
    };
  });
  if (issues.length || !entry) return { issues };
  return { issues, v: { version, createdAt: now(), hash: sha(JSON.stringify(files)), pages, entry } };
}

// ───────────────────────────── DTOs ─────────────────────────────

const latest = (d: Doc) => d.versions[d.versions.length - 1]!;

function metaOf(doc: Doc, owner: boolean): DocMeta {
  const v = latest(doc);
  return {
    id: doc.id,
    locked: false,
    protected: !!doc.password,
    title: doc.title,
    description: doc.description,
    version: v.version,
    versions: doc.versions.map((x) => ({ version: x.version, createdAt: x.createdAt })),
    entry: v.entry,
    pages: v.pages.map((p) => p.info),
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    expiresAt: doc.expiresAt,
    owner,
    url: `${PUBLIC_URL}/d/${doc.id}`,
    rawUrl: `${PUBLIC_URL}/d/${doc.id}/raw`,
  };
}

function threadsOf(doc: Doc, status: string, page: string | null): CommentThread[] {
  return doc.comments
    .filter((c) => c.parentId === null)
    .filter((c) => (status === "open" ? !c.resolved : status === "resolved" ? c.resolved : true))
    .filter((c) => !page || c.anchor?.page === page)
    .map((c) => ({ ...c, replies: doc.comments.filter((r) => r.parentId === c.id) }));
}

// ───────────────────────────── realtime ─────────────────────────────

interface Conn {
  ws: WebSocket;
  peer: Peer | null;
  lastSeen: number;
  tokens: number;
  refilledAt: number;
}

let droppedMessages = 0;
/** Token bucket per connection like the server: excess messages are dropped, sustained abuse closes 1008. */
function takeToken(conn: Conn) {
  const now = Date.now();
  conn.tokens = Math.min(
    WS_LIMITS.msgBurst,
    conn.tokens + ((now - conn.refilledAt) / 1000) * WS_LIMITS.msgRate,
  );
  conn.refilledAt = now;
  conn.tokens -= 1;
  if (conn.tokens >= 0) return true;
  droppedMessages++;
  console.warn(
    `[mock] rate limit: dropped a message from ${conn.peer?.name ?? "a connection"} (${droppedMessages} total)`,
  );
  if (conn.tokens <= -WS_LIMITS.msgBurst) conn.ws.close(1008, "rate limit exceeded");
  return false;
}
const rooms = new Map<string, Set<Conn>>();
const colorCounter = new Map<string, number>();

function broadcast(docId: string, msg: ServerMessage, except?: Conn) {
  const data = JSON.stringify(msg);
  for (const c of rooms.get(docId) ?? [])
    if (c !== except && c.peer && c.ws.readyState === 1) c.ws.send(data);
}

const wss = new WebSocketServer({ noServer: true });

// ───────────────────────────── HTTP ─────────────────────────────

const LLMS = `# sharedoc (mock)\n\nUpload: POST /api/docs {"files":[{"path":"index.md","content":"# Hi"}]}\nComments: GET /api/docs/:id/comments\n`;

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const p = url.pathname;
  const m = req.method ?? "GET";
  try {
    if (p === "/api/health") return send(res, 200, { ok: true, mock: true, droppedMessages });
    if (p === "/api/about") {
      // Set MOCK_IMPRINT=0 to see the pages of an instance without IMPRESS_* configured.
      const imprint =
        process.env.MOCK_IMPRINT === "0"
          ? null
          : {
              name: "Erika Mustermann",
              address: "Musterstraße 1\n12345 Musterstadt",
              email: "erika@example.org",
            };
      return send(res, 200, { imprint, sourceUrl: DEFAULT_SOURCE_URL } satisfies AboutResponse);
    }
    if (p === "/llms.txt" || p === "/skill.md") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      return res.end(LLMS);
    }

    if (p === "/api/check" && m === "POST") {
      const parsed = uploadRequestSchema.safeParse(await readBody(req));
      if (!parsed.success)
        return fail(res, 400, "invalid-request", parsed.error.issues[0]?.message ?? "Invalid request");
      const { v, issues } = buildVersion(parsed.data.files, 1);
      return send(res, 200, {
        ok: issues.length === 0,
        issues,
        pages: v?.pages.map((x) => x.info) ?? [],
        totalBytes: parsed.data.files.reduce((n, f) => n + Buffer.byteLength(f.content), 0),
        limits: { maxTotalBytes: 4 * 1024 * 1024, maxPages: 50 },
      });
    }

    if (p === "/api/docs" && m === "POST") {
      const parsed = uploadRequestSchema.safeParse(await readBody(req));
      if (!parsed.success)
        return fail(res, 400, "invalid-request", parsed.error.issues[0]?.message ?? "Invalid request");
      const { v, issues } = buildVersion(parsed.data.files, 1);
      if (!v)
        return fail(
          res,
          422,
          "policy-violation",
          `The upload violates the HTML policy (${issues.length} issue${issues.length === 1 ? "" : "s"}).`,
          issues,
        );
      const id = newId();
      const editToken = `sde_${randomBytes(24).toString("base64url")}`;
      const doc: Doc = {
        id,
        editTokenHash: sha(editToken),
        title: parsed.data.title || v.pages.find((x) => x.info.path === v.entry)!.info.title,
        description: parsed.data.description ?? "",
        password: parsed.data.password ?? null,
        expiresAt: expiresAt(parsed.data.expiresIn),
        createdAt: now(),
        updatedAt: now(),
        versions: [v],
        comments: [],
        accessTokens: new Set(),
      };
      docs.set(id, doc);
      const receipt: UploadReceipt = {
        ok: true,
        action: "created",
        id,
        url: `${PUBLIC_URL}/d/${id}`,
        rawUrl: `${PUBLIC_URL}/d/${id}/raw`,
        version: 1,
        contentHash: v.hash,
        totalBytes: v.pages.reduce((n, x) => n + x.info.bytes, 0),
        pages: v.pages.map((x) => x.info),
        protected: !!doc.password,
        expiresAt: doc.expiresAt,
        editToken,
        editUrl: editUrlFor(`${PUBLIC_URL}/d/${id}`, editToken),
      };
      return send(res, 201, receipt);
    }

    const raw = /^\/d\/([a-z0-9]+)\/raw(?:\/(.*))?$/.exec(p);
    if (raw) {
      const doc = docs.get(raw[1]!);
      if (!doc || expired(doc)) return fail(res, 404, "not-found", "Document not found");
      if (!hasAccess(req, doc, url)) return fail(res, 401, "locked", "This document is password protected");
      const v =
        doc.versions.find((x) => x.version === Number(url.searchParams.get("version"))) ?? latest(doc);
      const page = v.pages.find((x) => x.info.path === (raw[2] ? decodeURIComponent(raw[2]) : v.entry));
      if (!page) return fail(res, 404, "not-found", "Page not found");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": RAW_CSP });
      return res.end(page.html);
    }

    const dm = /^\/api\/docs\/([a-z0-9]+)(\/.*)?$/.exec(p);
    if (!dm) return fail(res, 404, "not-found", "Not found");
    const doc = docs.get(dm[1]!);
    const sub = dm[2] ?? "";
    if (!doc) return fail(res, 404, "not-found", "Document not found");
    if (expired(doc)) return fail(res, 410, "expired", "This document has expired");
    const owner = isOwner(req, doc);

    if (sub === "" && m === "GET") {
      if (!hasAccess(req, doc, url))
        return send(res, 200, { id: doc.id, locked: true, protected: true } satisfies DocMeta);
      const meta = metaOf(doc, owner);
      const vq = url.searchParams.get("version");
      if (vq && !meta.locked) {
        // like the server: entry + pages of that version, everything else unchanged
        const v = doc.versions.find((x) => x.version === Number(vq));
        if (!v) return fail(res, 404, "not-found", `Version ${vq} not found`);
        return send(res, 200, { ...meta, entry: v.entry, pages: v.pages.map((p) => p.info) });
      }
      return send(res, 200, meta);
    }
    if (sub === "/unlock" && m === "POST") {
      // The owner may unlock with the edit-token header alone (no body).
      if (!owner) {
        const parsed = unlockRequestSchema.safeParse(await readBody(req));
        if (!parsed.success) return fail(res, 400, "invalid-request", "password is required");
        if (doc.password && parsed.data.password !== doc.password)
          return fail(res, 401, "wrong-password", "Wrong password");
      }
      const token = `sda_${randomBytes(18).toString("base64url")}`;
      doc.accessTokens.add(token);
      return send(
        res,
        200,
        { ok: true, accessToken: token },
        { "set-cookie": `sd_access_${doc.id}=${token}; Path=/; HttpOnly; SameSite=Lax` },
      );
    }
    if (sub === "" && m === "PUT") {
      if (!owner) return fail(res, 403, "forbidden", "Edit token required");
      const parsed = uploadRequestSchema.safeParse(await readBody(req));
      if (!parsed.success)
        return fail(res, 400, "invalid-request", parsed.error.issues[0]?.message ?? "Invalid request");
      const { v, issues } = buildVersion(parsed.data.files, latest(doc).version + 1);
      if (!v) return fail(res, 422, "policy-violation", "The upload violates the HTML policy.", issues);
      if (v.hash === latest(doc).hash) {
        return send(res, 200, {
          ok: true,
          action: "unchanged",
          id: doc.id,
          url: `${PUBLIC_URL}/d/${doc.id}`,
          rawUrl: `${PUBLIC_URL}/d/${doc.id}/raw`,
          editUrl: editUrlFor(`${PUBLIC_URL}/d/${doc.id}`, header(req, HEADERS.editToken)!),
          version: latest(doc).version,
          contentHash: v.hash,
          totalBytes: 0,
          pages: latest(doc).pages.map((x) => x.info),
          protected: !!doc.password,
          expiresAt: doc.expiresAt,
        } satisfies UploadReceipt);
      }
      doc.versions.push(v);
      if (parsed.data.title) doc.title = parsed.data.title;
      doc.updatedAt = now();
      let anchored = 0;
      let outdated = 0;
      const textByPage = new Map(v.pages.map((x) => [x.info.path, textOf(x.html)]));
      for (const c of doc.comments) {
        if (!c.anchor) continue;
        const text = textByPage.get(c.anchor.page);
        const ok =
          text !== undefined &&
          (c.anchor.type === "text" ? text.includes(normalizeText(c.anchor.exact)) : true);
        c.anchorStatus = ok ? "anchored" : "outdated";
        bump(c); // the server bumps updated_at when it re-anchors
        if (ok) anchored++;
        else outdated++;
      }
      broadcast(doc.id, { type: "doc.updated", version: v.version });
      return send(res, 200, {
        ok: true,
        action: "updated",
        id: doc.id,
        url: `${PUBLIC_URL}/d/${doc.id}`,
        rawUrl: `${PUBLIC_URL}/d/${doc.id}/raw`,
        editUrl: editUrlFor(`${PUBLIC_URL}/d/${doc.id}`, header(req, HEADERS.editToken)!),
        version: v.version,
        contentHash: v.hash,
        totalBytes: 0,
        pages: v.pages.map((x) => x.info),
        protected: !!doc.password,
        expiresAt: doc.expiresAt,
        comments: { anchored, outdated },
      } satisfies UploadReceipt);
    }
    if (sub === "" && m === "PATCH") {
      if (!owner) return fail(res, 403, "forbidden", "Edit token required");
      const parsed = docSettingsSchema.safeParse(await readBody(req));
      if (!parsed.success)
        return fail(res, 400, "invalid-request", parsed.error.issues[0]?.message ?? "Invalid request");
      const s = parsed.data;
      if (s.title !== undefined) doc.title = s.title;
      if (s.description !== undefined) doc.description = s.description;
      if (s.password !== undefined) {
        doc.password = s.password;
        doc.accessTokens.clear();
        // like the real server: everyone must re-check access
        if (s.password)
          for (const c of rooms.get(doc.id) ?? []) c.ws.close(WS_CLOSE.locked, "password changed");
      }
      if (s.expiresIn !== undefined) doc.expiresAt = expiresAt(s.expiresIn);
      doc.updatedAt = now();
      return send(res, 200, metaOf(doc, true));
    }
    if (sub === "" && m === "DELETE") {
      if (!owner) return fail(res, 403, "forbidden", "Edit token required");
      docs.delete(doc.id);
      broadcast(doc.id, { type: "doc.deleted" });
      for (const c of rooms.get(doc.id) ?? []) c.ws.close(WS_CLOSE.deleted, "deleted");
      return send(res, 200, { ok: true });
    }

    if (!hasAccess(req, doc, url)) return fail(res, 401, "locked", "This document is password protected");

    if (sub === "/pages" && m === "GET") {
      const vn = Number(url.searchParams.get("version"));
      const v = vn ? doc.versions.find((x) => x.version === vn) : latest(doc);
      if (!v) return fail(res, 404, "not-found", "Version not found");
      const path = url.searchParams.get("path") || v.entry;
      const page = v.pages.find((x) => x.info.path === path);
      if (!page) return fail(res, 404, "not-found", "Page not found");
      return send(res, 200, {
        path: page.info.path,
        kind: page.info.kind,
        title: page.info.title,
        version: v.version,
        ...prepareViewerHtml(page.html),
      } satisfies PageContent);
    }
    if (sub === "/source" && m === "GET") {
      const v = latest(doc);
      return send(res, 200, {
        id: doc.id,
        version: v.version,
        title: doc.title,
        files: v.pages.map((x) => ({ path: x.info.path, content: x.source })),
      });
    }
    if (sub === "/comments" && m === "GET") {
      return send(res, 200, {
        docId: doc.id,
        version: latest(doc).version,
        threads: threadsOf(doc, url.searchParams.get("status") ?? "all", url.searchParams.get("page")),
      });
    }
    if (sub === "/comments" && m === "POST") {
      const parsed = createCommentSchema.safeParse(await readBody(req));
      if (!parsed.success)
        return fail(res, 400, "invalid-request", parsed.error.issues[0]?.message ?? "Invalid request");
      const body = parsed.data;
      if (body.version !== undefined && body.version !== latest(doc).version)
        return fail(
          res,
          409,
          "stale-version",
          `You are viewing version ${body.version}, but version ${latest(doc).version} is the latest. Reload and select the text or element again.`,
        );
      let parentId: string | null = null;
      if (body.parentId) {
        const parent = doc.comments.find((c) => c.id === body.parentId);
        if (!parent) return fail(res, 404, "not-found", "Parent comment not found");
        parentId = parent.parentId ?? parent.id;
      }
      let anchor: Anchor | null = null;
      if (!parentId && body.anchor) {
        const v = latest(doc);
        const page = body.anchor.page ?? v.entry;
        const sp = v.pages.find((x) => x.info.path === page);
        if (!sp) return fail(res, 422, "anchor-not-found", `Page ${page} does not exist`);
        if (body.anchor.type === "text") {
          const text = textOf(sp.html);
          const exact = normalizeText(body.anchor.exact);
          const at = text.indexOf(exact);
          if (at < 0)
            return fail(res, 422, "anchor-not-found", "The quoted text was not found in the document");
          anchor = {
            ...body.anchor,
            page,
            exact,
            prefix: body.anchor.prefix ?? text.slice(Math.max(0, at - 32), at),
            suffix: body.anchor.suffix ?? text.slice(at + exact.length, at + exact.length + 32),
          };
        } else {
          const r = validateElementPick(sp.html, body.anchor);
          if ("error" in r) return fail(res, 422, "anchor-not-found", r.error ?? "Element not found");
          anchor = { type: "element", page, selector: r.selector, tag: r.tag, text: r.text };
        }
      }
      const c: Comment = {
        id: `c_${newId(10)}`,
        docId: doc.id,
        parentId,
        body: body.body,
        author: body.author,
        anchor,
        anchorStatus: anchor ? "anchored" : "none",
        resolved: false,
        resolvedBy: null,
        resolvedAt: null,
        version: latest(doc).version,
        reactions: [],
        createdAt: now(),
        updatedAt: now(),
        edited: false,
      };
      doc.comments.push(c);
      broadcast(doc.id, { type: "comment.created", comment: c });
      return send(res, 201, c);
    }
    const cm = /^\/comments\/([^/]+)(\/reactions)?$/.exec(sub);
    if (cm) {
      const c = doc.comments.find((x) => x.id === cm[1]);
      if (!c) return fail(res, 404, "not-found", "Comment not found");
      if (cm[2] && m === "POST") {
        const parsed = reactionSchema.safeParse(await readBody(req));
        if (!parsed.success)
          return fail(res, 400, "invalid-request", parsed.error.issues[0]?.message ?? "Invalid request");
        const { emoji, author } = parsed.data;
        let r = c.reactions.find((x) => x.emoji === emoji);
        if (!r) c.reactions.push((r = { emoji, authors: [] }));
        if (r.authors.some((a) => a.id === author.id))
          r.authors = r.authors.filter((a) => a.id !== author.id);
        else r.authors.push({ id: author.id, name: author.name });
        c.reactions = c.reactions.filter((x) => x.authors.length > 0);
        bump(c);
        broadcast(doc.id, { type: "comment.updated", comment: c });
        return send(res, 200, c);
      }
      if (!cm[2] && m === "PATCH") {
        const parsed = updateCommentSchema.safeParse(await readBody(req));
        if (!parsed.success)
          return fail(res, 400, "invalid-request", parsed.error.issues[0]?.message ?? "Invalid request");
        const u = parsed.data;
        if (u.body !== undefined) {
          if (u.author.id !== c.author.id && !owner)
            return fail(res, 403, "forbidden", "You can only edit your own comments");
          c.body = u.body;
          c.edited = true;
        }
        if (u.resolved !== undefined && c.parentId === null) {
          c.resolved = u.resolved;
          c.resolvedBy = u.resolved ? u.author.name : null;
          c.resolvedAt = u.resolved ? now() : null;
        }
        bump(c);
        broadcast(doc.id, { type: "comment.updated", comment: c });
        return send(res, 200, c);
      }
      if (!cm[2] && m === "DELETE") {
        if (url.searchParams.get("authorId") !== c.author.id && !owner)
          return fail(res, 403, "forbidden", "You can only delete your own comments");
        doc.comments = doc.comments.filter((x) => x.id !== c.id && x.parentId !== c.id);
        broadcast(doc.id, { type: "comment.deleted", commentId: c.id, parentId: c.parentId });
        return send(res, 200, { ok: true });
      }
    }
    return fail(res, 404, "not-found", "Not found");
  } catch (err) {
    console.error(err);
    return fail(res, 500, "internal", "Internal error");
  }
});

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const m = /^\/api\/docs\/([a-z0-9]+)\/ws$/.exec(url.pathname);
  if (!m) return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => {
    const doc = docs.get(m[1]!);
    if (!doc || expired(doc)) return ws.close(WS_CLOSE.notFound, "not found");
    const origin = header(req, "origin");
    if (!hasAccess(req, doc, url, { cookieAllowed: !origin || ALLOWED_ORIGINS.has(origin) })) {
      return ws.close(WS_CLOSE.locked, "locked");
    }
    const docId = doc.id;
    let room = rooms.get(docId);
    if (!room) rooms.set(docId, (room = new Set()));
    if (room.size >= WS_LIMITS.maxConnsPerRoom) return ws.close(1013, "room is full");
    const conn: Conn = {
      ws,
      peer: null,
      lastSeen: Date.now(),
      tokens: WS_LIMITS.msgBurst,
      refilledAt: Date.now(),
    };
    room.add(conn);
    const out = (msg: ServerMessage) => ws.readyState === 1 && ws.send(JSON.stringify(msg));
    ws.on("message", (data) => {
      conn.lastSeen = Date.now();
      if (!takeToken(conn)) return;
      let json: unknown;
      try {
        json = JSON.parse(String(data));
      } catch {
        return out({ type: "error", error: "invalid-message", message: "Invalid JSON" });
      }
      const parsed = clientMessageSchema.safeParse(json);
      if (!parsed.success)
        return out({
          type: "error",
          error: "invalid-message",
          message: parsed.error.issues[0]?.message ?? "Invalid message",
        });
      const msg = parsed.data;
      if (msg.type === "hello") {
        if (conn.peer) {
          conn.peer.name = msg.name;
          broadcast(docId, { type: "peer.update", connId: conn.peer.connId, name: msg.name }, conn);
          return;
        }
        const n = colorCounter.get(docId) ?? 0;
        colorCounter.set(docId, n + 1);
        conn.peer = {
          connId: `p_${newId(8)}`,
          clientId: msg.clientId,
          name: msg.name,
          kind: msg.kind,
          color: PEER_COLORS[n % PEER_COLORS.length]!,
          state: null,
          joinedAt: now(),
        };
        const others = [...room!].filter((c) => c !== conn && c.peer).map((c) => c.peer!);
        out({
          type: "welcome",
          self: conn.peer,
          peers: others,
          version: latest(docs.get(docId) ?? doc).version,
        });
        broadcast(docId, { type: "peer.join", peer: conn.peer }, conn);
        return;
      }
      if (!conn.peer) return out({ type: "error", error: "hello-required", message: "Send hello first" });
      if (msg.type === "presence") {
        conn.peer.state = msg.state;
        broadcast(docId, { type: "peer.update", connId: conn.peer.connId, state: msg.state }, conn);
      } else if (msg.type === "summon") {
        broadcast(docId, { type: "summon", by: conn.peer.connId, name: conn.peer.name }, conn);
      } else if (msg.type === "ping") {
        out({ type: "pong" });
      }
    });
    ws.on("close", () => {
      room!.delete(conn);
      if (conn.peer) broadcast(docId, { type: "peer.leave", connId: conn.peer.connId });
    });
  });
});

setInterval(() => {
  for (const room of rooms.values())
    for (const c of room) if (Date.now() - c.lastSeen > 60_000) c.ws.terminate();
}, 10_000).unref();

server.listen(PORT, () =>
  console.log(`[mock] sharedoc mock API on http://localhost:${PORT} (public url ${PUBLIC_URL})`),
);
