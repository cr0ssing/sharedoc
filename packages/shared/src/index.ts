/**
 * @sharedoc/shared — the single source of truth for the HTTP API, the realtime
 * (WebSocket) protocol and the comment anchor model. Server, web and CLI all
 * import from here. See ARCHITECTURE.md for the prose version.
 */
import { z } from "zod";

// ───────────────────────────── Limits & constants ─────────────────────────────

export const LIMITS = {
  maxTotalBytes: 4 * 1024 * 1024,
  maxPages: 50,
  maxCommentLength: 10_000,
  maxNameLength: 40,
  maxTitleLength: 200,
  maxDescriptionLength: 500,
  minPasswordLength: 4,
  maxPasswordLength: 200,
  maxWebhooksPerDoc: 5,
  maxQuoteLength: 2_000,
} as const;

export const DEFAULT_PORT = 4747;
export const DEFAULT_API_URL = `http://localhost:${DEFAULT_PORT}`;

/** HTTP headers used by API clients (agents / CLI). */
export const HEADERS = {
  /** Secret returned once in the upload receipt. Required for owner actions. Also grants read access. */
  editToken: "x-sharedoc-edit-token",
  /** Plain password for a protected doc (alternative to the access cookie / access token). */
  password: "x-sharedoc-password",
  /** Signed access token returned by POST /unlock (alternative to cookie; also `?access=` on the WebSocket URL). */
  accessToken: "x-sharedoc-access",
  webhookSignature: "x-sharedoc-signature",
  webhookEvent: "x-sharedoc-event",
} as const;

/** Shape of an edit token (`sde_…`), as found in an edit link's fragment. */
export const EDIT_TOKEN_RE = /^sde_[A-Za-z0-9_-]{16,128}$/;

/**
 * Edit link for a doc: its viewer link + `/edit#<editToken>`. The token sits in the fragment, which
 * browsers never send to the server (no access logs, no Referer). Opening it lets a browser take over
 * the owner role; the CLI accepts it wherever it takes a `<doc>`.
 */
export function editUrlFor(docUrl: string, editToken: string): string {
  return `${docUrl.replace(/\/+$/, "")}/edit#${editToken}`;
}

/** Emoji offered by the UI picker. The API accepts any single emoji grapheme (<= 16 UTF-16 units). */
export const QUICK_EMOJIS = ["👍", "❤️", "😂", "🎉", "🤔", "👀", "🚀", "✅"] as const;

/** Presence colours; the server assigns one per connection. */
export const PEER_COLORS = [
  "#e11d48",
  "#ea580c",
  "#ca8a04",
  "#16a34a",
  "#0891b2",
  "#2563eb",
  "#7c3aed",
  "#c026d3",
  "#db2777",
  "#0d9488",
] as const;

// ───────────────────────────────── Documents ──────────────────────────────────

export const pageKindSchema = z.enum(["html", "markdown"]);
export type PageKind = z.infer<typeof pageKindSchema>;

/**
 * A page path is the relative path of the uploaded file, forward slashes, with its
 * extension (`index.html`, `notes/api.md`). No leading slash, no `..` segments.
 * The entry page is `index.html`, else `index.md`, else the only file.
 */
export const pagePathSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9._\-/ ]+\.(html?|md|markdown)$/i, "must be a relative .html or .md path")
  .refine((p) => !p.startsWith("/") && !p.split("/").some((s) => s === ".." || s === "." || s === ""), {
    message: "must be a clean relative path",
  });

export const uploadFileSchema = z.object({
  path: pagePathSchema,
  /** UTF-8 source: HTML or Markdown, decided by the extension. */
  content: z.string(),
});
export type UploadFile = z.infer<typeof uploadFileSchema>;

/** `7d`, `12h`, `30m`, or `never`. */
export const expiresInSchema = z
  .string()
  .regex(/^(never|\d{1,4}[mhdw])$/, "use e.g. 30m, 12h, 7d, 2w or never");

/** POST /api/docs (create) and PUT /api/docs/:id (new version; needs edit token). */
export const uploadRequestSchema = z.object({
  files: z.array(uploadFileSchema).min(1).max(LIMITS.maxPages),
  title: z.string().max(LIMITS.maxTitleLength).optional(),
  description: z.string().max(LIMITS.maxDescriptionLength).optional(),
  /**
   * On create: protect the new doc. On PUT: applied atomically with the new version (same
   * transaction), so new content is never readable unprotected. PATCH also changes it later.
   */
  password: z.string().min(LIMITS.minPasswordLength).max(LIMITS.maxPasswordLength).optional(),
  /** On create (default: never) and, atomically with the new version, on PUT. PATCH also changes it later. */
  expiresIn: expiresInSchema.optional(),
});
export type UploadRequest = z.infer<typeof uploadRequestSchema>;

/** PATCH /api/docs/:id (edit token). `password: null` removes protection. */
export const docSettingsSchema = z.object({
  title: z.string().max(LIMITS.maxTitleLength).optional(),
  description: z.string().max(LIMITS.maxDescriptionLength).optional(),
  password: z.string().min(LIMITS.minPasswordLength).max(LIMITS.maxPasswordLength).nullable().optional(),
  expiresIn: expiresInSchema.optional(),
});
export type DocSettings = z.infer<typeof docSettingsSchema>;

export interface PageInfo {
  path: string;
  kind: PageKind;
  title: string;
  bytes: number;
}

export interface PolicyIssue {
  /** Page path the issue is in. */
  path: string;
  /** Stable machine code, e.g. `external-script`, `form`, `iframe`, `javascript-url`, `meta-refresh`, `missing-index`, `too-large`. */
  code: string;
  message: string;
  /** 1-based source line, when known. */
  line?: number;
}

/** Response of POST /api/check — never publishes. */
export interface CheckResponse {
  ok: boolean;
  issues: PolicyIssue[];
  pages: PageInfo[];
  totalBytes: number;
  limits: { maxTotalBytes: number; maxPages: number };
}

/** Response of POST /api/docs and PUT /api/docs/:id. */
export interface UploadReceipt {
  ok: true;
  action: "created" | "updated" | "unchanged";
  id: string;
  /** Shareable viewer link: `${PUBLIC_URL}/d/${id}`. */
  url: string;
  /** Raw HTML of the entry page: `${PUBLIC_URL}/d/${id}/raw`. */
  rawUrl: string;
  version: number;
  contentHash: string;
  totalBytes: number;
  pages: PageInfo[];
  protected: boolean;
  expiresAt: string | null;
  /** Only present when action === "created". Shown once; store it. */
  editToken?: string;
  /**
   * Edit link (`${url}/edit#${editToken}`): grants owner rights — new versions, settings, delete.
   * Present on every receipt (the caller always holds the edit token: create returns it, update needs it).
   */
  editUrl?: string;
  /** After an update: how existing comment threads fared against the new version. */
  comments?: { anchored: number; outdated: number };
}

/**
 * GET /api/docs/:id[?version=n]. With `version`, `entry` and `pages` describe that version (404
 * `not-found` if it does not exist); everything else still describes the document / latest version.
 * When the doc is protected and the caller has no access, only the locked shape is returned (HTTP 200). */
export type DocMeta =
  | { id: string; locked: true; protected: true }
  | {
      id: string;
      locked: false;
      protected: boolean;
      title: string;
      description: string;
      version: number;
      /** All version numbers that exist, ascending. */
      versions: { version: number; createdAt: string }[];
      entry: string;
      pages: PageInfo[];
      createdAt: string;
      updatedAt: string;
      expiresAt: string | null;
      /** True when the request carried a valid edit token. */
      owner: boolean;
      url: string;
      rawUrl: string;
    };

/** GET /api/docs/:id/pages?path=<path>&version=<n> */
export interface PageContent {
  path: string;
  kind: PageKind;
  title: string;
  version: number;
  /**
   * Rendered, policy-checked HTML document (Markdown is already rendered into a full HTML document).
   * The server injects the document CSP `<meta>` as the first element of `<head>`, immediately
   * followed by `bridgeMarker`.
   */
  html: string;
  /**
   * A per-response random placeholder element (`<script id="sd-bridge-<random>"></script>`) that occurs
   * exactly once in `html`, right after the CSP meta. Viewers replace this exact string with their
   * bridge script; the document cannot forge or move it because it cannot know the random part.
   */
  bridgeMarker: string;
}

/** GET /api/docs/:id/source?version=<n> — original uploaded sources, for `sharedoc download`. */
export interface DocSource {
  id: string;
  version: number;
  title: string;
  files: UploadFile[];
}

export const unlockRequestSchema = z.object({ password: z.string().min(1).max(LIMITS.maxPasswordLength) });
/** POST /api/docs/:id/unlock → sets an HttpOnly cookie and also returns the token for API clients. */
export interface UnlockResponse {
  ok: true;
  accessToken: string;
}

// ────────────────────────────────── Anchors ───────────────────────────────────

/**
 * A comment is anchored to selected text or to a DOM element of one page.
 * Selectors are CSS paths relative to the document, built from ids and
 * `:nth-of-type` steps (e.g. `#pricing > table:nth-of-type(1) > tbody > tr:nth-of-type(3)`).
 */
export const textAnchorSchema = z.object({
  type: z.literal("text"),
  page: pagePathSchema,
  /** The selected text, whitespace-normalised (runs of whitespace → one space, trimmed). */
  exact: z.string().min(1).max(LIMITS.maxQuoteLength),
  /** Up to 32 chars of normalised text before/after — disambiguates repeated quotes. Server fills these if absent. */
  prefix: z.string().max(64).optional(),
  suffix: z.string().max(64).optional(),
  /** Optional hint: closest element containing the whole selection. */
  selector: z.string().max(1000).optional(),
});
export type TextAnchor = z.infer<typeof textAnchorSchema>;

export const elementAnchorSchema = z.object({
  type: z.literal("element"),
  page: pagePathSchema,
  selector: z.string().min(1).max(1000),
  /** Lower-case tag name, filled by the server if absent. */
  tag: z.string().max(40).optional(),
  /** First ~120 chars of the element's normalised text; used to re-find the element after a new version. */
  text: z.string().max(200).optional(),
});
export type ElementAnchor = z.infer<typeof elementAnchorSchema>;

export const anchorSchema = z.discriminatedUnion("type", [textAnchorSchema, elementAnchorSchema]);
export type Anchor = z.infer<typeof anchorSchema>;

/**
 * - `anchored`: resolves in the latest version.
 * - `outdated`: was anchored in an earlier version, the target no longer exists.
 * - `none`: a general comment on the document without an anchor (and all replies).
 */
export type AnchorStatus = "anchored" | "outdated" | "none";

/** Whitespace normalisation shared by server, web bridge and CLI when comparing quotes. */
export function normalizeText(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

// ───────────────────────────────── Comments ───────────────────────────────────

export const authorKindSchema = z.enum(["human", "agent"]);
export type AuthorKind = z.infer<typeof authorKindSchema>;

export const authorSchema = z.object({
  /** Display name. Humans choose it once in the browser (localStorage); agents pass `--name` / config. */
  name: z.string().trim().min(1).max(LIMITS.maxNameLength),
  kind: authorKindSchema.default("human"),
  /**
   * Stable random client id (browser localStorage / CLI config). Identifies "the same commenter"
   * for reaction toggling and editing/deleting one's own comments. Not a security boundary.
   */
  id: z.string().min(8).max(64),
});
export type Author = z.infer<typeof authorSchema>;

export interface Reaction {
  emoji: string;
  authors: { id: string; name: string }[];
}

export interface Comment {
  id: string;
  docId: string;
  /** null for a thread root; replies point at the root (threads are one level deep). */
  parentId: string | null;
  body: string;
  author: Author;
  /** Roots only. null = general comment on the document. */
  anchor: Anchor | null;
  anchorStatus: AnchorStatus;
  /** Roots only; replies are always false. */
  resolved: boolean;
  resolvedBy: string | null;
  resolvedAt: string | null;
  /** Document version the comment was created on. */
  version: number;
  reactions: Reaction[];
  createdAt: string;
  /**
   * Bumped (strictly increasing per comment) by every change: edit, resolve/reopen, reaction,
   * re-anchoring. Clients never replace a comment with one whose `updatedAt` is older.
   */
  updatedAt: string;
  edited: boolean;
}

/** A thread as returned by GET /api/docs/:id/comments. */
export interface CommentThread extends Comment {
  replies: Comment[];
}

/** POST /api/docs/:id/comments */
export const createCommentSchema = z.object({
  body: z.string().trim().min(1).max(LIMITS.maxCommentLength),
  author: authorSchema,
  /** Reply to this root comment (or to a reply — the server re-parents to the root). Excludes `anchor`. */
  parentId: z.string().optional(),
  /**
   * Agents may send a minimal anchor: `{type:"text", page?, exact}` or `{type:"element", page?, selector}`.
   * `page` defaults to the entry page. The server validates the anchor against the latest version
   * (422 `anchor-not-found` / `anchor-ambiguous`) and fills prefix/suffix/tag/text.
   */
  anchor: z
    .union([
      textAnchorSchema.extend({ page: pagePathSchema.optional() }),
      elementAnchorSchema.extend({ page: pagePathSchema.optional() }),
    ])
    .optional(),
  /**
   * The document version the client is looking at (viewers send it for anchored comments). When
   * present and not the latest version → 409 `stale-version`: the anchor was chosen on an older version.
   */
  version: z.number().int().positive().optional(),
});
export type CreateCommentRequest = z.input<typeof createCommentSchema>;

/** PATCH /api/docs/:id/comments/:commentId — edit body (own comment or edit token) and/or resolve/reopen (anyone with access). */
export const updateCommentSchema = z.object({
  body: z.string().trim().min(1).max(LIMITS.maxCommentLength).optional(),
  resolved: z.boolean().optional(),
  /** Who performs the change. */
  author: authorSchema,
});
export type UpdateCommentRequest = z.input<typeof updateCommentSchema>;

/** POST /api/docs/:id/comments/:commentId/reactions — toggles the emoji for this author. */
export const reactionSchema = z.object({
  emoji: z.string().min(1).max(16),
  author: authorSchema,
});
export type ReactionRequest = z.input<typeof reactionSchema>;

/** DELETE /api/docs/:id/comments/:commentId?authorId=<id> (own comment) or with the edit token. Deleting a root deletes its replies. */

export interface CommentListResponse {
  docId: string;
  version: number;
  threads: CommentThread[];
}

// ───────────────────────────────── Webhooks ───────────────────────────────────

export const webhookEventSchema = z.enum([
  "comment.created",
  "comment.updated",
  "comment.resolved",
  "comment.reopened",
  "comment.deleted",
  "reaction.changed",
  "doc.updated",
]);
export type WebhookEvent = z.infer<typeof webhookEventSchema>;

/** POST /api/docs/:id/webhooks (edit token). */
export const createWebhookSchema = z.object({
  url: z.url(),
  /** Defaults to all events. */
  events: z.array(webhookEventSchema).min(1).optional(),
  /** If set, deliveries carry `x-sharedoc-signature: sha256=<hex hmac of the raw body>`. */
  secret: z.string().min(8).max(200).optional(),
});
export type CreateWebhookRequest = z.infer<typeof createWebhookSchema>;

export interface Webhook {
  id: string;
  url: string;
  events: WebhookEvent[];
  hasSecret: boolean;
  createdAt: string;
  lastStatus: number | null;
  lastDeliveryAt: string | null;
}

/** JSON body POSTed to webhook URLs. */
export interface WebhookPayload {
  event: WebhookEvent;
  docId: string;
  docUrl: string;
  version: number;
  timestamp: string;
  /** Present for comment.* and reaction.changed. For replies, `thread` is the root with all replies. */
  comment?: Comment;
  thread?: CommentThread;
}

// ─────────────────────────────────── Errors ───────────────────────────────────

/** Every non-2xx JSON response has this shape. */
export interface ApiError {
  ok: false;
  status: number;
  /** Stable machine code: `not-found`, `locked`, `wrong-password`, `forbidden`, `invalid-request`, `policy-violation`, `too-large`, `anchor-not-found`, `anchor-ambiguous`, `stale-version` (409: comment anchored on an older version), `expired`, `rate-limited`. */
  error: string;
  message: string;
  /** Policy / validation details when applicable. */
  issues?: PolicyIssue[];
}

// ─────────────────────────── Realtime (WebSocket) protocol ───────────────────────────
// URL: ws(s)://host/api/docs/:id/ws  (protected docs: access cookie, or `?access=<token>`)
// All frames are JSON text. The server keeps one in-memory room per document.

/** Where a peer's pointer is, relative to an element so it survives different viewport widths. */
export const cursorSchema = z.object({
  /** CSS path of the element under the pointer. */
  selector: z.string().max(1000),
  /** Pointer position as a fraction (0..1) of that element's bounding box. */
  fx: z.number().min(0).max(1),
  fy: z.number().min(0).max(1),
});
export type Cursor = z.infer<typeof cursorSchema>;

/** Scroll position, element-relative for the same reason. */
export const viewportSchema = z.object({
  /** CSS path of the first block element at the top of the viewport (may be empty → use `ratio`). */
  selector: z.string().max(1000),
  /** How far (fraction of that element's height, 0..1) the viewport top is into the element. */
  offset: z.number().min(0).max(1),
  /** Fallback: scrollTop / (scrollHeight - clientHeight). */
  ratio: z.number().min(0).max(1),
});
export type Viewport = z.infer<typeof viewportSchema>;

export const presenceStateSchema = z.object({
  /** Page path the peer is viewing. */
  page: z.string().max(200),
  cursor: cursorSchema.nullable(),
  /** Current text selection or hovered/selected element (comment mode), shown to others. */
  selection: anchorSchema.nullable(),
  viewport: viewportSchema.nullable(),
  /** connId of the peer this peer is following, if any. */
  following: z.string().nullable(),
});
export type PresenceState = z.infer<typeof presenceStateSchema>;

export interface Peer {
  /** Server-assigned per connection (one per tab). */
  connId: string;
  /** The stable author id of that client. */
  clientId: string;
  name: string;
  kind: AuthorKind;
  color: string;
  state: PresenceState | null;
  joinedAt: string;
}

export const clientMessageSchema = z.discriminatedUnion("type", [
  /** First frame after connecting; may be re-sent to rename. */
  z.object({
    type: z.literal("hello"),
    clientId: z.string().min(8).max(64),
    name: z.string().trim().min(1).max(LIMITS.maxNameLength),
    kind: authorKindSchema.default("human"),
  }),
  /** Throttle to ~20/s on the client. The server relays to everyone else. */
  z.object({ type: z.literal("presence"), state: presenceStateSchema }),
  /** "Bring everyone to me": all other peers start following the sender. */
  z.object({ type: z.literal("summon") }),
  z.object({ type: z.literal("ping") }),
]);
export type ClientMessage = z.infer<typeof clientMessageSchema>;

export type ServerMessage =
  | { type: "welcome"; self: Peer; peers: Peer[]; version: number }
  | { type: "peer.join"; peer: Peer }
  | { type: "peer.update"; connId: string; name?: string; state?: PresenceState | null }
  | { type: "peer.leave"; connId: string }
  | { type: "summon"; by: string; name: string }
  | { type: "comment.created"; comment: Comment }
  | { type: "comment.updated"; comment: Comment }
  | { type: "comment.deleted"; commentId: string; parentId: string | null }
  /** A new version was uploaded; clients refetch meta, page and comments. */
  | { type: "doc.updated"; version: number }
  | { type: "doc.deleted" }
  | { type: "pong" }
  | { type: "error"; error: string; message: string };

/** WebSocket close codes used by the server. */
export const WS_CLOSE = { locked: 4401, notFound: 4404, deleted: 4410 } as const;

// ─────────────────────────── About this instance ───────────────────────────

/** Where the source code of sharedoc lives, unless an instance sets SOURCE_URL (AGPL §13). */
export const DEFAULT_SOURCE_URL = "https://github.com/cr0ssing/sharedoc";

/** Who runs this instance, named in the Impressum and the privacy policy (IMPRESS_* on the server). */
export interface Imprint {
  name: string;
  /** Lines separated by line breaks. */
  address: string;
  email: string;
}

/** GET /api/about */
export interface AboutResponse {
  /** Null until the operator has set all of IMPRESS_NAME, IMPRESS_ADDRESS and IMPRESS_EMAIL. */
  imprint: Imprint | null;
  /** Source code of the running version. */
  sourceUrl: string;
}
