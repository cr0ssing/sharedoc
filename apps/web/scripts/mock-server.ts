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
  DOC_ROLE_RANK,
  HEADERS,
  PEER_COLORS,
  WS_CLOSE,
  clientMessageSchema,
  commentHasContent,
  createCommentFieldsSchema,
  docListPatchSchema,
  docSettingsSchema,
  editUrlFor,
  grantSchema,
  importDocsSchema,
  maxRole,
  normalizeText,
  reactionSchema,
  snapshotMetaSchema,
  unlockRequestSchema,
  updateCommentSchema,
  uploadRequestSchema,
  DEFAULT_SOURCE_URL,
  LIMITS,
  type AboutResponse,
  type AccountRef,
  type ActivityKind,
  type Anchor,
  type ApiError,
  type Author,
  type Comment,
  type CommentThread,
  type DocActivity,
  type DocListItem,
  type DocMember,
  type DocMembersResponse,
  type DocMeta,
  type DocRole,
  type LinkMode,
  type MemberRole,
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
import {
  aboutAuth,
  accountRef,
  authConfig,
  authOf,
  folders,
  handleAccountRoute,
  hasInvalidBearer,
  hooks,
  userByVerifiedEmail,
  userDocKey,
  userDocOf,
  userDocs,
  users,
  type AuthContext,
  type MockUser,
} from "./mock-accounts";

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
  /** As uploaded: text, or a PDF's base64. */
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
  /** Access tokens from POST /unlock: by password, or by the edit token (also opens restricted docs). */
  accessTokens: Map<string, "password" | "edit">;
  // ── accounts ──
  linkMode: LinkMode;
  members: Map<string, { role: MemberRole; grantedBy: string | null; createdAt: string }>;
  invites: Map<string, { role: DocRole; grantedBy: string | null; createdAt: string }>;
  requests: Map<string, string>;
  lastActivity: DocActivity;
  /** Bumped by every new comment or reply (unread marks). */
  commentSeq: number;
}

const docs = new Map<string, Doc>();
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const now = () => new Date().toISOString();
const ALPHA = "abcdefghijklmnopqrstuvwxyz0123456789";
const newId = (n = 12) => Array.from(randomBytes(n), (b) => ALPHA[b % ALPHA.length]).join("");

// ───────────────────────────── helpers ─────────────────────────────

/** Retry keys of comment POSTs: `${docId}:${requestId}` → comment id. */
const requestIds = new Map<string, string>();
/** Test-only: how long snapshot pictures take to arrive (`POST /__mock/delay`, `snapshotMs`). */
let snapshotDelayMs = 0;
/** Test-only: how long new comments wait before they are handled (`POST /__mock/delay`). */
let commentDelayMs = 0;
/** Test-only: delayed new comments fail with a 500 (`commentsFail`). */
let commentFail = false;
/** Test-only: how long page contents take (`pagesMs`). */
let pageDelayMs = 0;

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
  res.end(JSON.stringify(body));
}
function fail(res: ServerResponse, status: number, error: string, message: string, issues?: PolicyIssue[]) {
  const body: ApiError = { ok: false, status, error, message, ...(issues ? { issues } : {}) };
  send(res, status, body);
}
/** Snapshot pictures by comment id, stored as uploaded (the real server re-encodes them). */
const snapshotBytes = new Map<string, { bytes: Buffer; type: string }>();
/** Attached images by image id, stored as uploaded. */
const imageBytes = new Map<string, { bytes: Buffer; type: string }>();

/**
 * A comment POST: JSON, or multipart with `comment`, `snapshot` and `snapshotMeta` (see
 * `createCommentSchema`). The picture's pixel size is read from its PNG / JPEG header.
 */
async function readCreateBody(req: IncomingMessage): Promise<{
  body: unknown;
  picture: { bytes: Buffer; type: string; meta: unknown } | null;
  images: { bytes: Buffer; type: string }[];
}> {
  const type = req.headers["content-type"] ?? "";
  if (!/^multipart\/form-data/i.test(type)) return { body: await readBody(req), picture: null, images: [] };
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const form = await new Request("http://mock/", {
    method: "POST",
    headers: { "content-type": type },
    body: Buffer.concat(chunks),
  }).formData();
  const raw = form.get("comment");
  let body: unknown = Symbol.for("invalid");
  try {
    body = typeof raw === "string" ? JSON.parse(raw) : body;
  } catch {
    /* invalid */
  }
  const images: { bytes: Buffer; type: string }[] = [];
  for (const f of form.getAll("image"))
    if (typeof f !== "string")
      images.push({ bytes: Buffer.from(await f.arrayBuffer()), type: f.type || "image/jpeg" });
  const file = form.get("snapshot");
  if (!file || typeof file === "string") return { body, picture: null, images };
  const meta = form.get("snapshotMeta");
  return {
    body,
    picture: {
      bytes: Buffer.from(await file.arrayBuffer()),
      type: file.type || "image/jpeg",
      meta: typeof meta === "string" && meta ? JSON.parse(meta) : {},
    },
    images,
  };
}

/** Width and height of a PNG or JPEG; null for anything else. */
function imageSize(b: Buffer): { w: number; h: number } | null {
  if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47)
    return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
  if (b[0] !== 0xff || b[1] !== 0xd8) return null;
  for (let i = 2; i + 9 < b.length;) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1]!;
    const len = b.readUInt16BE(i + 2);
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
      return { h: b.readUInt16BE(i + 5), w: b.readUInt16BE(i + 7) };
    i += 2 + len;
  }
  return null;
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
function hasEditToken(req: IncomingMessage, doc: Doc) {
  const t = header(req, HEADERS.editToken);
  return !!t && sha(t) === doc.editTokenHash;
}
const ownerIds = (doc: Doc) => [...doc.members].filter(([, m]) => m.role === "owner").map(([id]) => id);
const isOwned = (doc: Doc) => ownerIds(doc).length > 0;
/** Rights of the edit token (and of a `token` grant): owner on ownerless docs, editor on owned ones. */
const tokenRights = (doc: Doc): DocRole => (isOwned(doc) ? "editor" : "owner");

interface Access {
  auth: AuthContext | null;
  /** Membership role (incl. `token`). */
  member: MemberRole | null;
  /** The request carried the valid edit token. */
  editToken: boolean;
  /** Privileges: membership and edit token only (null for link visitors). */
  role: DocRole | null;
  /** May read the doc (members, edit token, link visitors after the password). */
  canOpen: boolean;
  /** Role as reported in DocMeta: link visitors are viewers. */
  shownRole: DocRole | null;
}

/**
 * Role resolution of docs/concept-accounts.md: membership, edit token (owner on ownerless docs, editor
 * on owned ones), then link mode + password. While login is off there are no members and every doc is
 * ownerless, so this is exactly the old edit-token / password check.
 */
function accessOf(req: IncomingMessage, doc: Doc, url?: URL, opts: { cookieAllowed?: boolean } = {}): Access {
  const auth = authOf(req, { cookieAllowed: opts.cookieAllowed });
  const editToken = hasEditToken(req, doc);
  if (auth && editToken && !doc.members.has(auth.user.id))
    doc.members.set(auth.user.id, { role: "token", grantedBy: null, createdAt: now() });
  const member = auth ? (doc.members.get(auth.user.id)?.role ?? null) : null;
  const memberRole = member === "token" ? tokenRights(doc) : member;
  const role = maxRole(memberRole, editToken ? tokenRights(doc) : null);
  let canOpen = role !== null;
  if (!canOpen) {
    const cookie = opts.cookieAllowed === false ? undefined : cookies(req)[`sd_access_${doc.id}`];
    const tok = header(req, HEADERS.accessToken) ?? url?.searchParams.get("access") ?? cookie;
    const kind = tok ? doc.accessTokens.get(tok) : undefined;
    if (doc.linkMode === "restricted") canOpen = kind === "edit";
    else canOpen = !doc.password || header(req, HEADERS.password) === doc.password || kind !== undefined;
  }
  return { auth, member, editToken, role, canOpen, shownRole: role ?? (canOpen ? "viewer" : null) };
}
const atLeast = (role: DocRole | null, min: DocRole) => !!role && DOC_ROLE_RANK[role] >= DOC_ROLE_RANK[min];

function lockedMeta(doc: Doc, a: Access): DocMeta {
  if (doc.linkMode === "restricted")
    return {
      id: doc.id,
      locked: true,
      protected: false,
      reason: "restricted",
      canRequestAccess: !!a.auth,
      ...(a.auth ? { accessRequested: doc.requests.has(a.auth.user.id) } : {}),
    };
  return { id: doc.id, locked: true, protected: true };
}
function denyAccess(res: ServerResponse, doc: Doc) {
  if (doc.linkMode === "restricted")
    return fail(res, 403, "restricted", "This document is restricted to people its owners added");
  return fail(res, 401, "locked", "This document is password protected");
}

function refOf(userId: string | null): AccountRef | null {
  const u = userId ? users.get(userId) : undefined;
  return u ? accountRef(u) : null;
}
function setActivity(doc: Doc, kind: ActivityKind, by: string | null) {
  doc.lastActivity = { at: now(), kind, by };
}
/** The logged-in caller has seen the doc as it is now (doc list: Recent, unread). */
function markSeen(doc: Doc, userId: string) {
  const e = userDocOf(userId, doc.id, true)!;
  e.lastOpenedAt = now();
  e.seenVersion = latest(doc).version;
  e.seenCommentSeq = doc.commentSeq;
  e.passwordKey = passwordKey(doc);
}
/** Like the server's `passwordKey`: a fingerprint of the doc's current password (null = none). */
const passwordKey = (doc: Doc) => (doc.password ? sha(`pw:${doc.password}`) : null);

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

/** `processFiles` of apps/server/src/upload.ts, as far as the mock uses it. */
type ProcessFiles = (
  files: { path: string; content: string; encoding?: "base64" }[],
  converter?: undefined,
  opts?: { pdfPath?: string | undefined },
) => Promise<{
  issues: PolicyIssue[];
  entry: string | null;
  contentHash: string;
  pages: (PageInfo & {
    html: string;
    images?: { head: number; inserts: { at: number; webp: Uint8Array }[] };
    source: string | Uint8Array;
  })[];
}>;
type SpliceString = (html: string, inserts: { at: number; webp: Uint8Array }[]) => string;

/**
 * A PDF upload goes through the server's real converter (apps/server/src/pdf), so the viewer sees
 * exactly the page a real upload makes. Loaded on first use: other uploads do not need the server's
 * dependencies (MuPDF, sharp).
 */
async function buildAnyVersion(
  files: { path: string; content: string; encoding?: "base64" | undefined }[],
  version: number,
  previous?: Version,
): Promise<{ v?: Version; issues: PolicyIssue[] }> {
  if (!files.some((f) => /\.pdf$/i.test(f.path) || f.encoding === "base64"))
    return buildVersion(files, version);
  // a computed specifier: the web project does not typecheck the server's sources
  const serverUpload = new URL("../../server/src/upload.ts", import.meta.url).href;
  const serverImages = new URL("../../server/src/pdf/images.ts", import.meta.url).href;
  const { processFiles } = (await import(serverUpload)) as { processFiles: ProcessFiles };
  const { spliceString } = (await import(serverImages)) as { spliceString: SpliceString };
  // like the server: a new PDF version of a PDF doc keeps its page path, whatever the file is called
  const only = previous?.pages.length === 1 ? previous.pages[0] : undefined;
  const pdfPath = only?.info.kind === "pdf" ? only.info.path : undefined;
  const processed = await processFiles(files, undefined, { pdfPath });
  if (processed.issues.length || !processed.entry) return { issues: processed.issues };
  const pages = processed.pages.map((x) => ({
    info: {
      path: x.path,
      kind: x.kind,
      title: x.title,
      bytes: x.bytes,
      ...(x.fileName ? { fileName: x.fileName } : {}),
    },
    // the server stores the pictures apart and splices them in on delivery; the mock keeps the result
    html: x.images ? spliceString(x.html, x.images.inserts) : x.html,
    source: typeof x.source === "string" ? x.source : Buffer.from(x.source).toString("base64"),
  }));
  return {
    issues: [],
    v: { version, createdAt: now(), hash: processed.contentHash, pages, entry: processed.entry },
  };
}

/**
 * Like the server: load, time and converter faults 503/429 (retryable), too large 413, the PDF's own
 * faults 422.
 */
const TRANSIENT: Record<string, [number, string]> = {
  "pdf-busy": [503, "busy"],
  "pdf-cancelled": [503, "busy"],
  "pdf-timeout": [503, "pdf-timeout"],
  "pdf-unavailable": [503, "pdf-unavailable"],
  "pdf-bad-output": [503, "pdf-unavailable"],
  "pdf-rate-limited": [429, "rate-limited"],
};
const isTransient = (issues: PolicyIssue[]) => issues.some((i) => i.code in TRANSIENT);
function failUpload(res: ServerResponse, issues: PolicyIssue[]) {
  const transient = issues.find((i) => i.code in TRANSIENT);
  if (transient) {
    const [status, error] = TRANSIENT[transient.code]!;
    return fail(res, status, error, transient.message, issues);
  }
  const large = issues.find((i) => /too-large|too-many-pages/.test(i.code));
  if (large) return fail(res, 413, "too-large", large.message, issues);
  const pdf = issues.find((i) => i.code.startsWith("pdf-"));
  if (pdf) return fail(res, 422, "pdf-rejected", `The PDF was not accepted: ${pdf.message}`, issues);
  return fail(
    res,
    422,
    "policy-violation",
    `The upload violates the HTML policy (${issues.length} issue${issues.length === 1 ? "" : "s"}).`,
    issues,
  );
}

// ───────────────────────────── DTOs ─────────────────────────────

const latest = (d: Doc) => d.versions[d.versions.length - 1]!;

function metaOf(doc: Doc, a: Pick<Access, "role" | "shownRole" | "editToken">): DocMeta {
  const v = latest(doc);
  const accounts = authConfig.enabled;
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
    owner: a.role === "owner",
    url: `${PUBLIC_URL}/d/${doc.id}`,
    rawUrl: `${PUBLIC_URL}/d/${doc.id}/raw`,
    ...(accounts
      ? {
          role: a.shownRole ?? "viewer",
          linkMode: doc.linkMode,
          owners: ownerIds(doc).flatMap((id) => refOf(id) ?? []),
          editToken: a.editToken,
          ...(a.role === "owner" && doc.linkMode === "restricted"
            ? { pendingRequests: doc.requests.size }
            : {}),
        }
      : {}),
  };
}

function threadsOf(doc: Doc, status: string, page: string | null): CommentThread[] {
  return doc.comments
    .filter((c) => c.parentId === null)
    .filter((c) => (status === "open" ? !c.resolved : status === "resolved" ? c.resolved : true))
    .filter((c) => !page || c.anchor?.page === page)
    .map((c) => ({ ...c, replies: doc.comments.filter((r) => r.parentId === c.id) }));
}

/** The author as the server stores it: `account` is server-set; browser sessions get the account name. */
function authorFor(author: Author, auth: AuthContext | null): Author {
  if (!auth) return { id: author.id, name: author.name, kind: author.kind };
  if (auth.via === "session")
    return { id: author.id, name: auth.user.name, kind: "human", account: accountRef(auth.user) };
  return { id: author.id, name: author.name, kind: author.kind, account: accountRef(auth.user) };
}
/** "Own comment": by account when the comment has one, else by client id. */
function isOwn(c: Comment, clientId: string | null, auth: AuthContext | null) {
  if (c.author.account) return !!auth && c.author.account.id === auth.user.id;
  return clientId === c.author.id;
}

function memberDto(doc: Doc, userId: string, viewerIsOwner: boolean): DocMember | null {
  const u = users.get(userId);
  const m = doc.members.get(userId);
  if (!u || !m) return null;
  return {
    user: { ...accountRef(u), ...(viewerIsOwner ? { email: u.email } : {}) },
    role: m.role,
    grantedBy: refOf(m.grantedBy),
    createdAt: m.createdAt,
  };
}
const MEMBER_ORDER: Record<MemberRole, number> = { owner: 0, editor: 1, viewer: 2, token: 3 };
function membersOf(doc: Doc, a: Access): DocMembersResponse {
  const owner = a.member === "owner";
  return {
    linkMode: doc.linkMode,
    members: [...doc.members.keys()]
      .flatMap((id) => memberDto(doc, id, owner) ?? [])
      .sort((x, y) => MEMBER_ORDER[x.role] - MEMBER_ORDER[y.role] || x.user.name.localeCompare(y.user.name)),
    invites: owner
      ? [...doc.invites].map(([email, i]) => ({
          email,
          role: i.role,
          grantedBy: refOf(i.grantedBy),
          createdAt: i.createdAt,
        }))
      : [],
    requests: owner
      ? [...doc.requests].flatMap(([id, createdAt]) => {
          const u = users.get(id);
          return u
            ? [{ user: { ...accountRef(u), email: u.email, emailVerified: u.emailVerified }, createdAt }]
            : [];
        })
      : [],
    role: a.shownRole ?? "viewer",
  };
}

function listItem(doc: Doc, userId: string): DocListItem {
  const e = userDocOf(userId, doc.id);
  const member = doc.members.get(userId)?.role ?? null;
  const mine = !!member || !!e?.pinned;
  if (!member && doc.password && e?.passwordKey !== passwordKey(doc)) {
    // like the server: a protected doc whose password changed since the caller opened it is listed
    // without anything that is behind the password
    const at = e?.lastOpenedAt ?? now();
    return {
      id: doc.id,
      url: `${PUBLIC_URL}/d/${doc.id}`,
      title: "",
      locked: true,
      list: mine ? "mine" : "recent",
      role: null,
      owners: [],
      linkMode: "link",
      protected: true,
      version: 0,
      lastActivity: { at, kind: "created", by: null },
      unread: false,
      openThreads: 0,
      expiresAt: null,
      pendingRequests: null,
      folderId: mine ? (e?.folderId ?? null) : null,
      pinned: !!e?.pinned,
      lastOpenedAt: e?.lastOpenedAt ?? null,
      createdAt: at,
    };
  }
  return {
    id: doc.id,
    url: `${PUBLIC_URL}/d/${doc.id}`,
    title: doc.title,
    list: mine ? "mine" : "recent",
    role: member,
    owners: ownerIds(doc).flatMap((id) => refOf(id) ?? []),
    linkMode: doc.linkMode,
    protected: !!doc.password,
    version: latest(doc).version,
    lastActivity: doc.lastActivity,
    unread: !e || latest(doc).version > e.seenVersion || doc.commentSeq > e.seenCommentSeq,
    openThreads: doc.comments.filter((c) => c.parentId === null && !c.resolved).length,
    expiresAt: doc.expiresAt,
    pendingRequests: member === "owner" && doc.linkMode === "restricted" ? doc.requests.size : null,
    folderId: mine ? (e?.folderId ?? null) : null,
    pinned: !member && !!e?.pinned,
    lastOpenedAt: e?.lastOpenedAt ?? null,
    createdAt: doc.createdAt,
  };
}

// ───────────────────────────── realtime ─────────────────────────────

interface Conn {
  ws: WebSocket;
  peer: Peer | null;
  lastSeen: number;
  tokens: number;
  refilledAt: number;
  /** Who connected (session cookie) and with which access token, to re-check access later. */
  userId: string | null;
  accessToken: string | null;
  /** Opened with the edit token (header): the server's `viaEditToken`. */
  viaEditToken: boolean;
  /** Hash of the session / bearer token the connection was opened with (closed when it is revoked). */
  tokenHash: string | null;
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

/**
 * After a grant was removed (like the server's `removeMember`): close the user's connections with 4403,
 * except those opened with the edit token, whether or not they could still read the doc by its link.
 * They reconnect and get whatever access is left.
 */
function closeUserConnections(doc: Doc, userId: string) {
  for (const c of rooms.get(doc.id) ?? []) {
    const kind = c.accessToken ? doc.accessTokens.get(c.accessToken) : undefined;
    if (c.userId === userId && !c.viaEditToken && kind !== "edit")
      c.ws.close(WS_CLOSE.restricted, "access removed");
  }
}

/** After the doc became restricted or a user was deleted: close connections that lost access (4403). */
function recheckConnections(doc: Doc) {
  for (const c of rooms.get(doc.id) ?? []) {
    if (c.userId && doc.members.has(c.userId)) continue;
    const kind = c.accessToken ? doc.accessTokens.get(c.accessToken) : undefined;
    const ok = doc.linkMode === "restricted" ? kind === "edit" : !doc.password || kind !== undefined;
    if (!ok) c.ws.close(WS_CLOSE.restricted, "access removed");
  }
}

const wss = new WebSocketServer({ noServer: true });

// ───────────────────────────── account hooks ─────────────────────────────

hooks.onUserCreated = (u: MockUser) => {
  if (!u.emailVerified || !u.email) return;
  const email = u.email.toLowerCase();
  for (const doc of docs.values()) {
    const invite = doc.invites.get(email);
    if (!invite) continue;
    doc.members.set(u.id, { role: invite.role, grantedBy: invite.grantedBy, createdAt: now() });
    doc.invites.delete(email);
  }
};
hooks.onTokensRevoked = (hashes: string[]) => {
  const revoked = new Set(hashes);
  for (const room of rooms.values())
    for (const c of room)
      if (c.tokenHash && revoked.has(c.tokenHash)) c.ws.close(WS_CLOSE.locked, "logged out");
};
hooks.onUserDeleted = (u: MockUser) => {
  let deleted = 0;
  for (const doc of [...docs.values()]) {
    const owners = ownerIds(doc);
    if (owners.length === 1 && owners[0] === u.id) {
      deleteDoc(doc);
      deleted++;
      continue;
    }
    doc.members.delete(u.id);
    doc.requests.delete(u.id);
    for (const c of doc.comments) {
      if (c.author.account?.id === u.id) delete c.author.account;
      for (const r of c.reactions) for (const x of r.authors) if (x.account?.id === u.id) delete x.account;
    }
    recheckConnections(doc);
  }
  return deleted;
};

function deleteDoc(doc: Doc) {
  docs.delete(doc.id);
  for (const [k, e] of userDocs) if (e.docId === doc.id) userDocs.delete(k);
  broadcast(doc.id, { type: "doc.deleted" });
  for (const c of rooms.get(doc.id) ?? []) c.ws.close(WS_CLOSE.deleted, "deleted");
}

// ───────────────────────────── HTTP ─────────────────────────────

const LLMS = `# sharedoc (mock)\n\nUpload: POST /api/docs {"files":[{"path":"index.md","content":"# Hi"}]}\nComments: GET /api/docs/:id/comments\n`;
const invalid = (res: ServerResponse, issues: { message: string }[]) =>
  fail(res, 400, "invalid-request", issues[0]?.message ?? "Invalid request");

/** `/api/me/docs*`: the doc list, pins, folders of docs, leaving, import. */
async function handleDocList(req: IncomingMessage, res: ServerResponse, url: URL, auth: AuthContext) {
  const p = url.pathname;
  const m = req.method ?? "GET";
  const me = auth.user.id;
  if (p === "/api/me/docs" && m === "GET") {
    const list = url.searchParams.get("list") ?? "mine";
    const folder = url.searchParams.get("folder");
    if (list !== "mine" && list !== "recent")
      return fail(res, 400, "invalid-request", "list must be mine or recent");
    if (folder && folder !== "root" && folders.get(folder)?.userId !== me)
      return fail(res, 404, "not-found", "Folder not found");
    const live = [...docs.values()].filter((d) => !expired(d));
    let items = live
      .filter((d) => d.members.has(me) || userDocs.has(userDocKey(me, d.id)))
      .map((d) => listItem(d, me))
      .filter((i) => i.list === list);
    if (list === "mine") {
      if (folder === "root") items = items.filter((i) => i.folderId === null);
      else if (folder) items = items.filter((i) => i.folderId === folder);
      items.sort((a, b) => b.lastActivity.at.localeCompare(a.lastActivity.at));
    } else {
      items = items
        .filter((i) => i.lastOpenedAt)
        .sort((a, b) => b.lastOpenedAt!.localeCompare(a.lastOpenedAt!))
        .slice(0, LIMITS.maxRecentDocs);
    }
    return send(res, 200, { list, folder: list === "mine" ? folder : null, docs: items });
  }
  if (p === "/api/me/docs/import" && m === "POST") {
    const parsed = importDocsSchema.safeParse(await readBody(req));
    if (!parsed.success) return invalid(res, parsed.error.issues);
    const results = parsed.data.docs.map(({ id, editToken }) => {
      const doc = docs.get(id);
      if (!doc || expired(doc)) return { id, status: "not-found" as const };
      if (sha(editToken) !== doc.editTokenHash) return { id, status: "invalid-token" as const };
      // like the server: a viewer is upgraded to a token grant; editor, token and owner are kept
      const cur = doc.members.get(me);
      if (cur && cur.role !== "viewer") return { id, status: "already" as const };
      doc.members.set(me, { role: "token", grantedBy: null, createdAt: cur?.createdAt ?? now() });
      return { id, status: "imported" as const };
    });
    return send(res, 200, {
      ok: true,
      results,
      imported: results.filter((r) => r.status === "imported").length,
    });
  }
  const dm = /^\/api\/me\/docs\/([a-z0-9]+)$/.exec(p);
  const doc = dm ? docs.get(dm[1]!) : undefined;
  if (!dm || !doc || (!doc.members.has(me) && !userDocs.has(userDocKey(me, doc.id))))
    return fail(res, 404, "not-found", "Not in your list");
  if (m === "PATCH") {
    const parsed = docListPatchSchema.safeParse(await readBody(req));
    if (!parsed.success) return invalid(res, parsed.error.issues);
    const e = userDocOf(me, doc.id, true)!;
    const member = doc.members.has(me);
    if (parsed.data.pinned !== undefined) {
      e.pinned = parsed.data.pinned;
      if (!e.pinned && !member) e.folderId = null;
    }
    if (parsed.data.folderId !== undefined) {
      if (parsed.data.folderId && folders.get(parsed.data.folderId)?.userId !== me)
        return fail(res, 404, "not-found", "Folder not found");
      e.folderId = parsed.data.folderId;
      if (!member) e.pinned = true;
    }
    return send(res, 200, listItem(doc, me));
  }
  if (m === "DELETE") {
    const member = doc.members.get(me);
    if (member?.role === "owner" && ownerIds(doc).length === 1)
      return fail(
        res,
        409,
        "last-owner",
        "You are the only owner. Add another owner first, or delete the doc.",
      );
    doc.members.delete(me);
    userDocs.delete(userDocKey(me, doc.id));
    if (member) closeUserConnections(doc, me);
    return send(res, 200, { ok: true, id: doc.id, left: !!member });
  }
  return fail(res, 404, "not-found", "Not found");
}

/** `/api/docs/:id/members|invites|access-requests` (accounts only). */
async function handleSharing(req: IncomingMessage, res: ServerResponse, doc: Doc, sub: string, a: Access) {
  const m = req.method ?? "GET";
  if (!a.auth) {
    if (hasInvalidBearer(req))
      return fail(res, 401, "invalid-token", "The token is unknown, revoked or expired");
    return fail(res, 401, "login-required", "Log in first");
  }
  const me = a.auth.user;
  const isOwner = a.member === "owner";
  if (sub === "/members" && m === "GET") {
    if (!a.member) return fail(res, 403, "forbidden", "Only members can see who has access");
    return send(res, 200, membersOf(doc, a));
  }
  if (sub === "/members" && m === "PUT") {
    if (!isOwner) return fail(res, 403, "forbidden", "Only owners can share this document");
    const parsed = grantSchema.safeParse(await readBody(req));
    if (!parsed.success) return invalid(res, parsed.error.issues);
    const { email, userId, role } = parsed.data;
    const target = userId ? users.get(userId) : userByVerifiedEmail(email!);
    if (userId && !target) return fail(res, 404, "not-found", "User not found");
    // like the server: by id only for members and requesters; new people are added by email
    if (userId && !doc.members.has(userId) && !doc.requests.has(userId))
      return fail(
        res,
        404,
        "not-found",
        "No member or access request of this account on the doc; add people by email",
      );
    if (!target) {
      const key = email!.toLowerCase();
      const invite = { role, grantedBy: me.id, createdAt: doc.invites.get(key)?.createdAt ?? now() };
      doc.invites.set(key, invite);
      return send(res, 200, {
        ok: true,
        status: "invited",
        invite: { email: key, role, grantedBy: accountRef(me), createdAt: invite.createdAt },
      });
    }
    const current = doc.members.get(target.id);
    if (current?.role === "owner" && role !== "owner" && ownerIds(doc).length === 1)
      return fail(res, 409, "last-owner", "A document with owners always keeps at least one.");
    doc.members.set(target.id, { role, grantedBy: me.id, createdAt: current?.createdAt ?? now() });
    doc.requests.delete(target.id);
    return send(res, 200, { ok: true, status: "granted", member: memberDto(doc, target.id, true) });
  }
  const mm = /^\/members\/([^/]+)$/.exec(sub);
  if (mm && m === "DELETE") {
    const userId = decodeURIComponent(mm[1]!);
    if (!isOwner && userId !== me.id) return fail(res, 403, "forbidden", "Only owners can remove people");
    const member = doc.members.get(userId);
    if (!member) return fail(res, 404, "not-found", "Not a member");
    if (member.role === "owner" && ownerIds(doc).length === 1)
      return fail(res, 409, "last-owner", "A document with owners always keeps at least one.");
    doc.members.delete(userId);
    doc.requests.delete(userId);
    // like the server: a removed member of a restricted doc loses its list entry; otherwise it goes back to Recent
    const entry = userDocOf(userId, doc.id);
    if (entry && doc.linkMode === "restricted") userDocs.delete(userDocKey(userId, doc.id));
    else if (entry) Object.assign(entry, { folderId: null, pinned: false });
    closeUserConnections(doc, userId);
    return send(res, 200, { ok: true });
  }
  const im = /^\/invites\/([^/]+)$/.exec(sub);
  if (im && m === "DELETE") {
    if (!isOwner) return fail(res, 403, "forbidden", "Only owners can remove invites");
    if (!doc.invites.delete(decodeURIComponent(im[1]!).toLowerCase()))
      return fail(res, 404, "not-found", "No such invite");
    return send(res, 200, { ok: true });
  }
  if (sub === "/access-requests" && m === "POST") {
    if (a.canOpen) return send(res, 200, { ok: true, status: "has-access" });
    doc.requests.set(me.id, doc.requests.get(me.id) ?? now());
    return send(res, 200, { ok: true, status: "requested" });
  }
  const rm = /^\/access-requests\/([^/]+)$/.exec(sub);
  if (rm && m === "DELETE") {
    const userId = decodeURIComponent(rm[1]!);
    if (!isOwner && userId !== me.id) return fail(res, 403, "forbidden", "Only owners can decline requests");
    if (!doc.requests.delete(userId)) return fail(res, 404, "not-found", "Access request not found");
    return send(res, 200, { ok: true });
  }
  return fail(res, 404, "not-found", "Not found");
}

function receiptBase(doc: Doc, editToken: string, a: { role: DocRole | null }) {
  return {
    ok: true as const,
    id: doc.id,
    url: `${PUBLIC_URL}/d/${doc.id}`,
    rawUrl: `${PUBLIC_URL}/d/${doc.id}/raw`,
    editUrl: editUrlFor(`${PUBLIC_URL}/d/${doc.id}`, editToken),
    protected: !!doc.password,
    expiresAt: doc.expiresAt,
    ...(authConfig.enabled
      ? { role: a.role ?? tokenRights(doc), owned: isOwned(doc), linkMode: doc.linkMode }
      : {}),
  };
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const p = url.pathname;
  const m = req.method ?? "GET";
  const origin = header(req, "origin");
  const originAllowed = !origin || ALLOWED_ORIGINS.has(origin);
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
      return send(res, 200, {
        imprint,
        sourceUrl: DEFAULT_SOURCE_URL,
        auth: aboutAuth(),
        mcp: {
          url: `${PUBLIC_URL}/mcp`,
          accountUrl: aboutAuth() ? `${PUBLIC_URL}/mcp/account` : null,
        },
      } satisfies AboutResponse);
    }
    if (p === "/llms.txt" || p === "/skill.md") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      return res.end(LLMS);
    }
    const docExists = (id: string) => {
      const d = docs.get(id);
      return !!d && !expired(d);
    };
    // test-only: delay new comments (a slow post, to act while it is in flight)
    if (url.pathname === "/__mock/delay" && req.method === "POST") {
      const body = (await readBody(req)) as {
        commentsMs?: number;
        commentsFail?: boolean;
        pagesMs?: number;
        snapshotMs?: number;
      };
      snapshotDelayMs = typeof body.snapshotMs === "number" ? Math.max(0, body.snapshotMs) : 0;
      commentDelayMs = typeof body.commentsMs === "number" ? Math.max(0, body.commentsMs) : 0;
      commentFail = body.commentsFail === true;
      pageDelayMs = typeof body.pagesMs === "number" ? Math.max(0, body.pagesMs) : 0;
      return send(res, 200, { ok: true, commentDelayMs, commentFail, pageDelayMs });
    }
    if (await handleAccountRoute(req, res, url, { publicUrl: PUBLIC_URL, docExists, originAllowed })) return;
    if (p.startsWith("/api/me/docs")) {
      if (!authConfig.enabled) return fail(res, 404, "not-found", "Not found");
      const auth = authOf(req, { cookieAllowed: originAllowed });
      if (!auth)
        return hasInvalidBearer(req)
          ? fail(res, 401, "invalid-token", "The token is unknown, revoked or expired")
          : fail(res, 401, "login-required", "Log in first");
      return await handleDocList(req, res, url, auth);
    }

    if (p === "/api/check" && m === "POST") {
      const parsed = uploadRequestSchema.safeParse(await readBody(req));
      if (!parsed.success)
        return fail(res, 400, "invalid-request", parsed.error.issues[0]?.message ?? "Invalid request");
      const { v, issues } = await buildAnyVersion(parsed.data.files, 1);
      if (isTransient(issues)) return failUpload(res, issues);
      return send(res, 200, {
        ok: issues.length === 0,
        issues,
        pages: v?.pages.map((x) => x.info) ?? [],
        totalBytes: parsed.data.files.reduce((n, f) => n + Buffer.byteLength(f.content), 0),
        limits: {
          maxTotalBytes: LIMITS.maxTotalBytes,
          maxPages: LIMITS.maxPages,
          maxPdfBytes: LIMITS.maxPdfBytes,
          maxPdfPages: LIMITS.maxPdfPages,
        },
      });
    }

    if (p === "/api/docs" && m === "POST") {
      const auth = authOf(req, { cookieAllowed: originAllowed });
      if (hasInvalidBearer(req))
        return fail(res, 401, "invalid-token", "The token is unknown, revoked or expired");
      if (authConfig.enabled && authConfig.requireLoginForUpload && !auth)
        return fail(res, 401, "login-required", "Log in to upload documents on this instance");
      const parsed = uploadRequestSchema.safeParse(await readBody(req));
      if (!parsed.success)
        return fail(res, 400, "invalid-request", parsed.error.issues[0]?.message ?? "Invalid request");
      const body = parsed.data;
      if ((body.folderId || body.linkMode) && !auth)
        return fail(res, 401, "login-required", "folderId and linkMode need a login");
      if (body.linkMode === "restricted" && body.password)
        return fail(res, 400, "invalid-request", "Restricted documents cannot have a password");
      if (body.folderId && folders.get(body.folderId)?.userId !== auth!.user.id)
        return fail(res, 404, "not-found", "Folder not found");
      const { v, issues } = await buildAnyVersion(body.files, 1);
      if (!v) return failUpload(res, issues);
      const id = newId();
      const editToken = `sde_${randomBytes(24).toString("base64url")}`;
      const doc: Doc = {
        id,
        editTokenHash: sha(editToken),
        title: body.title || v.pages.find((x) => x.info.path === v.entry)!.info.title,
        description: body.description ?? "",
        password: body.password ?? null,
        expiresAt: expiresAt(body.expiresIn),
        createdAt: now(),
        updatedAt: now(),
        versions: [v],
        comments: [],
        accessTokens: new Map(),
        linkMode: body.linkMode ?? "link",
        members: new Map(),
        invites: new Map(),
        requests: new Map(),
        lastActivity: { at: now(), kind: "created", by: auth?.user.name ?? null },
        commentSeq: 0,
      };
      docs.set(id, doc);
      if (auth) {
        doc.members.set(auth.user.id, { role: "owner", grantedBy: null, createdAt: now() });
        markSeen(doc, auth.user.id);
        userDocOf(auth.user.id, id, true)!.folderId = body.folderId ?? null;
      }
      const receipt: UploadReceipt = {
        ...receiptBase(doc, editToken, { role: auth ? "owner" : null }),
        action: "created",
        version: 1,
        contentHash: v.hash,
        totalBytes: v.pages.reduce((n, x) => n + x.info.bytes, 0),
        pages: v.pages.map((x) => x.info),
        editToken,
      };
      return send(res, 201, receipt);
    }

    const raw = /^\/d\/([a-z0-9]+)\/raw(?:\/(.*))?$/.exec(p);
    if (raw) {
      const doc = docs.get(raw[1]!);
      if (!doc || expired(doc)) return fail(res, 404, "not-found", "Document not found");
      if (!accessOf(req, doc, url).canOpen) return denyAccess(res, doc);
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
    if (hasInvalidBearer(req))
      return fail(res, 401, "invalid-token", "The token is unknown, revoked or expired");
    const a = accessOf(req, doc, url, { cookieAllowed: originAllowed });
    const auth = a.auth;

    if (sub === "" && m === "GET") {
      if (!a.canOpen) return send(res, 200, lockedMeta(doc, a));
      if (auth) markSeen(doc, auth.user.id);
      const meta = metaOf(doc, a);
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
      // The edit token unlocks with the header alone (no body); its access token also opens restricted docs.
      if (!a.editToken) {
        if (doc.linkMode === "restricted") return denyAccess(res, doc);
        const parsed = unlockRequestSchema.safeParse(await readBody(req));
        if (!parsed.success) return fail(res, 400, "invalid-request", "password is required");
        if (doc.password && parsed.data.password !== doc.password)
          return fail(res, 401, "wrong-password", "Wrong password");
      }
      const token = `sda_${randomBytes(18).toString("base64url")}`;
      doc.accessTokens.set(token, a.editToken ? "edit" : "password");
      return send(
        res,
        200,
        { ok: true, accessToken: token },
        { "set-cookie": `sd_access_${doc.id}=${token}; Path=/; HttpOnly; SameSite=Lax` },
      );
    }
    if (sub === "" && m === "PUT") {
      if (!atLeast(a.role, "editor")) return fail(res, 403, "forbidden", "Editor rights required");
      const editToken = header(req, HEADERS.editToken);
      const parsed = uploadRequestSchema.safeParse(await readBody(req));
      if (!parsed.success)
        return fail(res, 400, "invalid-request", parsed.error.issues[0]?.message ?? "Invalid request");
      const up = parsed.data;
      // like the server: password and expiry are owner settings, also when sent along with a new version
      if ((up.password !== undefined || up.expiresIn !== undefined) && a.role !== "owner")
        return fail(res, 403, "forbidden", "Setting the password or expiry needs the owner role");
      if (up.password !== undefined && doc.linkMode === "restricted")
        return fail(res, 400, "invalid-request", "A restricted doc cannot have a password");
      const { v, issues } = await buildAnyVersion(up.files, latest(doc).version + 1, latest(doc));
      if (!v) return failUpload(res, issues);
      // settings sent along apply whether or not the content changed
      if (up.title !== undefined && up.title.trim()) doc.title = up.title.trim();
      if (up.description !== undefined) doc.description = up.description;
      if (up.expiresIn !== undefined) doc.expiresAt = expiresAt(up.expiresIn);
      if (up.password !== undefined) {
        doc.password = up.password;
        for (const [t, kind] of doc.accessTokens) if (kind === "password") doc.accessTokens.delete(t);
        // connections were authorised under another password: everyone re-authenticates
        for (const c of rooms.get(doc.id) ?? []) c.ws.close(WS_CLOSE.locked, "password changed");
      }
      const base = editToken
        ? receiptBase(doc, editToken, a)
        : { ...receiptBase(doc, "", a), editUrl: undefined };
      if (v.hash === latest(doc).hash) {
        return send(res, 200, {
          ...base,
          action: "unchanged",
          version: latest(doc).version,
          contentHash: v.hash,
          totalBytes: 0,
          pages: latest(doc).pages.map((x) => x.info),
        } satisfies UploadReceipt);
      }
      doc.versions.push(v);
      doc.updatedAt = now();
      setActivity(doc, "version", auth?.user.name ?? null);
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
        ...base,
        action: "updated",
        version: v.version,
        contentHash: v.hash,
        totalBytes: 0,
        pages: v.pages.map((x) => x.info),
        comments: { anchored, outdated },
      } satisfies UploadReceipt);
    }
    if (sub === "" && m === "PATCH") {
      const parsed = docSettingsSchema.safeParse(await readBody(req));
      if (!parsed.success)
        return fail(res, 400, "invalid-request", parsed.error.issues[0]?.message ?? "Invalid request");
      const s = parsed.data;
      if (!atLeast(a.role, "editor")) return fail(res, 403, "forbidden", "Editor rights required");
      if ((s.password !== undefined || s.expiresIn !== undefined) && a.role !== "owner")
        return fail(res, 403, "forbidden", "Only owners can change the password or expiry");
      if (s.linkMode !== undefined && a.member !== "owner")
        return fail(res, 403, "forbidden", "Only owners can change who can open the document");
      if (s.linkMode === "restricted" && s.password)
        return fail(res, 400, "invalid-request", "Restricted documents cannot have a password");
      if (s.linkMode === "restricted" && !isOwned(doc))
        return fail(res, 409, "no-owner", "Only documents with an owner can be restricted");
      // the real server falls back to the page's own title for an empty one; the mock keeps the last title
      if (s.title?.trim()) doc.title = s.title.trim();
      if (s.description !== undefined) doc.description = s.description;
      if (s.password !== undefined) {
        doc.password = s.password;
        for (const [t, kind] of doc.accessTokens) if (kind === "password") doc.accessTokens.delete(t);
        // like the real server: a new password makes everyone re-check access (removing it does not)
        if (typeof s.password === "string")
          for (const c of rooms.get(doc.id) ?? []) c.ws.close(WS_CLOSE.locked, "password changed");
      }
      if (s.expiresIn !== undefined) doc.expiresAt = expiresAt(s.expiresIn);
      if (s.linkMode !== undefined && s.linkMode !== doc.linkMode) {
        doc.linkMode = s.linkMode;
        if (s.linkMode === "restricted") {
          doc.password = null;
          for (const [t, kind] of doc.accessTokens) if (kind === "password") doc.accessTokens.delete(t);
          // non-members can no longer open it: it leaves their lists (pending requests stay for owners)
          for (const [k, e] of userDocs)
            if (e.docId === doc.id && !doc.members.has(e.userId)) userDocs.delete(k);
          recheckConnections(doc);
        }
      }
      doc.updatedAt = now();
      return send(res, 200, metaOf(doc, a));
    }
    if (sub === "" && m === "DELETE") {
      if (a.role !== "owner") return fail(res, 403, "forbidden", "Only owners can delete the document");
      deleteDoc(doc);
      return send(res, 200, { ok: true });
    }

    if (/^\/(members|invites|access-requests)(\/|$)/.test(sub)) {
      if (!authConfig.enabled) return fail(res, 404, "not-found", "Not found");
      return await handleSharing(req, res, doc, sub, a);
    }

    if (!a.canOpen) return denyAccess(res, doc);

    if (sub === "/pages" && m === "GET") {
      if (pageDelayMs) await new Promise((r) => setTimeout(r, pageDelayMs));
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
        files: v.pages.map((x) =>
          x.info.kind === "pdf"
            ? { path: x.info.fileName ?? x.info.path, content: x.source, encoding: "base64" }
            : { path: x.info.path, content: x.source },
        ),
      });
    }
    if (sub === "/source/file" && m === "GET") {
      const vn = Number(url.searchParams.get("version"));
      const v = vn ? doc.versions.find((x) => x.version === vn) : latest(doc);
      const page = v?.pages.find((x) => x.info.path === (url.searchParams.get("path") || v.entry));
      if (!page) return fail(res, 404, "not-found", "Page not found");
      const name = (page.info.fileName ?? page.info.path).split("/").pop() ?? page.info.path;
      res.writeHead(200, {
        "content-type": page.info.kind === "pdf" ? "application/pdf" : "text/plain; charset=utf-8",
        "content-disposition": `attachment; filename="${name.replace(/[^\w.\- ]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)}`,
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
      });
      res.end(page.info.kind === "pdf" ? Buffer.from(page.source, "base64") : page.source);
      return;
    }
    if (sub === "/comments" && m === "GET") {
      return send(res, 200, {
        docId: doc.id,
        version: latest(doc).version,
        threads: threadsOf(doc, url.searchParams.get("status") ?? "all", url.searchParams.get("page")),
      });
    }
    if (sub === "/comments" && m === "POST") {
      if (commentDelayMs) await new Promise((r) => setTimeout(r, commentDelayMs));
      if (commentFail) return fail(res, 500, "internal", "Test failure (mock)");
      const incoming = await readCreateBody(req);
      const parsed = createCommentFieldsSchema.safeParse(incoming.body);
      if (!parsed.success)
        return fail(res, 400, "invalid-request", parsed.error.issues[0]?.message ?? "Invalid request");
      const body = parsed.data;
      if (incoming.images.length > LIMITS.maxImagesPerComment)
        return fail(res, 400, "invalid-request", "Too many images");
      if (!commentHasContent(body, incoming.images.length))
        return fail(res, 400, "invalid-request", "A comment needs text");
      const sizes = incoming.images.map((i) => imageSize(i.bytes));
      if (sizes.some((sz) => !sz)) return fail(res, 400, "invalid-image", "The picture could not be read");
      const retried = body.requestId ? requestIds.get(`${doc.id}:${body.requestId}`) : undefined;
      const done = retried && doc.comments.find((x) => x.id === retried);
      if (done) return send(res, 200, done);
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
          // element picks, and the base element of regions and drawings (their geometry is kept as is)
          const r = validateElementPick(sp.html, body.anchor);
          if ("error" in r) return fail(res, 422, "anchor-not-found", r.error ?? "Element not found");
          const base = { page, selector: r.selector, tag: r.tag, text: r.text };
          anchor =
            body.anchor.type === "element" ? { type: "element", ...base } : { ...body.anchor, ...base };
        }
      }
      const author = authorFor(body.author, auth);
      const area = !parentId && (anchor?.type === "region" || anchor?.type === "drawing");
      const id = `c_${newId(10)}`;
      let snapshot: Comment["snapshot"] = area && body.snapshot === "declined" ? { state: "declined" } : null;
      let snapshotHeader: string | null = null;
      if (incoming.picture) {
        const meta = snapshotMetaSchema.safeParse(incoming.picture.meta);
        const size = imageSize(incoming.picture.bytes);
        if (!area) snapshotHeader = "dropped; reason=not-applicable";
        else if (!meta.success || !size || incoming.picture.bytes.length > LIMITS.maxSnapshotUploadBytes)
          snapshotHeader = "dropped; reason=invalid-image";
        else {
          const scale = meta.data.scale ?? 1;
          snapshotBytes.set(id, { bytes: incoming.picture.bytes, type: incoming.picture.type });
          snapshot = {
            state: "present",
            source: "author",
            by: author.name,
            version: latest(doc).version,
            page: anchor!.page,
            width: size.w / scale,
            height: size.h / scale,
            pixelWidth: size.w,
            pixelHeight: size.h,
            base: meta.data.base,
            scheme: meta.data.scheme ?? null,
            createdAt: now(),
            url: `/api/docs/${doc.id}/comments/${id}/snapshot`,
          };
          snapshotHeader = "stored";
        }
      }
      if (body.requestId) requestIds.set(`${doc.id}:${body.requestId}`, id);
      const images = incoming.images.map((img, n) => {
        const imageId = `i_${newId(10)}`;
        imageBytes.set(imageId, img);
        const sz = sizes[n]!;
        return {
          id: imageId,
          width: sz.w,
          height: sz.h,
          createdAt: now(),
          url: `/api/docs/${doc.id}/comments/${id}/images/${imageId}`,
        };
      });
      const c: Comment = {
        id,
        docId: doc.id,
        parentId,
        body: body.body,
        author,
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
        snapshot,
        images,
      };
      doc.comments.push(c);
      doc.commentSeq++;
      setActivity(doc, parentId ? "reply" : "comment", author.name);
      if (auth) markSeen(doc, auth.user.id);
      broadcast(doc.id, { type: "comment.created", comment: c });
      return send(res, 201, c, snapshotHeader ? { "x-sharedoc-snapshot": snapshotHeader } : {});
    }
    const sm = /^\/comments\/([^/]+)\/snapshot$/.exec(sub);
    if (sm) {
      const c = doc.comments.find((x) => x.id === sm[1] && x.parentId === null);
      if (!c) return fail(res, 404, "not-found", "Comment not found");
      if (m === "GET") {
        const pic = c.snapshot?.state === "present" ? snapshotBytes.get(c.id) : undefined;
        if (!pic) return fail(res, 404, "not-found", "Snapshot not found");
        if (snapshotDelayMs) await new Promise((r) => setTimeout(r, snapshotDelayMs));
        res.writeHead(200, { "content-type": pic.type, "cache-control": "private, no-cache" });
        return res.end(pic.bytes);
      }
      if (m === "DELETE") {
        if (!isOwn(c, url.searchParams.get("authorId"), auth) && a.role !== "owner")
          return fail(res, 403, "forbidden", "Only the author or an owner can remove a snapshot");
        c.snapshot = { state: "declined" };
        snapshotBytes.delete(c.id);
        bump(c);
        broadcast(doc.id, { type: "comment.updated", comment: c });
        return send(res, 200, c);
      }
    }
    const im = /^\/comments\/([^/]+)\/images\/([^/]+)$/.exec(sub);
    if (im) {
      const c = doc.comments.find((x) => x.id === im[1]);
      const image = c?.images.find((i) => i.id === im[2]);
      if (!c || !image) return fail(res, 404, "not-found", "Image not found");
      if (m === "GET") {
        const pic = imageBytes.get(image.id);
        if (!pic) return fail(res, 404, "not-found", "Image not found");
        res.writeHead(200, { "content-type": pic.type, "cache-control": "private, no-cache" });
        return res.end(pic.bytes);
      }
      if (m === "DELETE") {
        if (!isOwn(c, url.searchParams.get("authorId"), auth) && a.role !== "owner")
          return fail(res, 403, "forbidden", "Only the author or an owner can remove an image");
        c.images = c.images.filter((i) => i.id !== image.id);
        imageBytes.delete(image.id);
        bump(c);
        broadcast(doc.id, { type: "comment.updated", comment: c });
        return send(res, 200, c);
      }
    }
    const cm = /^\/comments\/([^/]+)(\/reactions)?$/.exec(sub);
    if (cm) {
      const c = doc.comments.find((x) => x.id === cm[1]);
      if (!c) return fail(res, 404, "not-found", "Comment not found");
      const moderator = a.role === "owner";
      if (cm[2] && m === "POST") {
        const parsed = reactionSchema.safeParse(await readBody(req));
        if (!parsed.success)
          return fail(res, 400, "invalid-request", parsed.error.issues[0]?.message ?? "Invalid request");
        const { emoji } = parsed.data;
        const author = authorFor(parsed.data.author, auth);
        const same = (x: { id: string; account?: AccountRef }) =>
          author.account ? x.account?.id === author.account.id : !x.account && x.id === author.id;
        let r = c.reactions.find((x) => x.emoji === emoji);
        if (!r) c.reactions.push((r = { emoji, authors: [] }));
        if (r.authors.some(same)) r.authors = r.authors.filter((x) => !same(x));
        else
          r.authors.push({
            id: author.id,
            name: author.name,
            ...(author.account ? { account: author.account } : {}),
          });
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
        const actor = authorFor(u.author, auth);
        if (u.body !== undefined) {
          if (!isOwn(c, u.author.id, auth) && !moderator)
            return fail(res, 403, "forbidden", "You can only edit your own comments");
          c.body = u.body;
          c.edited = true;
        }
        if (u.resolved !== undefined && c.parentId === null && u.resolved !== c.resolved) {
          c.resolved = u.resolved;
          c.resolvedBy = u.resolved ? actor.name : null;
          c.resolvedAt = u.resolved ? now() : null;
          setActivity(doc, u.resolved ? "resolve" : "reopen", actor.name);
        }
        bump(c);
        broadcast(doc.id, { type: "comment.updated", comment: c });
        return send(res, 200, c);
      }
      if (!cm[2] && m === "DELETE") {
        if (!isOwn(c, url.searchParams.get("authorId"), auth) && !moderator)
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
    const a = accessOf(req, doc, url, { cookieAllowed: !origin || ALLOWED_ORIGINS.has(origin) });
    if (!a.canOpen)
      return ws.close(doc.linkMode === "restricted" ? WS_CLOSE.restricted : WS_CLOSE.locked, "locked");
    const docId = doc.id;
    let room = rooms.get(docId);
    if (!room) rooms.set(docId, (room = new Set()));
    if (room.size >= WS_LIMITS.maxConnsPerRoom) return ws.close(1013, "room is full");
    const account = a.auth ? accountRef(a.auth.user) : undefined;
    const fixedName = a.auth?.via === "session" ? a.auth.user.name : null;
    const conn: Conn = {
      ws,
      peer: null,
      lastSeen: Date.now(),
      tokens: WS_LIMITS.msgBurst,
      refilledAt: Date.now(),
      userId: a.auth?.user.id ?? null,
      accessToken: url.searchParams.get("access") ?? cookies(req)[`sd_access_${doc.id}`] ?? null,
      viaEditToken: a.editToken,
      tokenHash: a.auth?.token.hash ?? null,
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
          if (fixedName) return; // browser sessions keep the account name
          conn.peer.name = msg.name;
          broadcast(docId, { type: "peer.update", connId: conn.peer.connId, name: msg.name }, conn);
          return;
        }
        const n = colorCounter.get(docId) ?? 0;
        colorCounter.set(docId, n + 1);
        conn.peer = {
          connId: `p_${newId(8)}`,
          clientId: msg.clientId,
          name: fixedName ?? msg.name,
          kind: fixedName ? "human" : msg.kind,
          color: PEER_COLORS[n % PEER_COLORS.length]!,
          state: null,
          joinedAt: now(),
          ...(account ? { account } : {}),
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
  console.log(
    `[mock] sharedoc mock API on http://localhost:${PORT} (public url ${PUBLIC_URL}, login ${authConfig.enabled ? "on" : "off"})`,
  ),
);
