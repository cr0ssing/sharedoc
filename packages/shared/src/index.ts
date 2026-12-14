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
  /** Webhooks per doc before accounts (edit token only). Superseded by the two caps below. */
  maxWebhooksPerDoc: 5,
  /**
   * Webhooks one creator (account, webhook token, or the edit token) may register on one doc. Anonymous
   * creators are also limited to this many per client address, whatever webhook token they send.
   */
  maxWebhooksPerCreator: 5,
  /** Webhooks of all anonymous creators together on one doc (the rest of the total stays for others). */
  maxAnonymousWebhooksPerDoc: 25,
  /** Hard cap of webhooks on one doc, across all creators. */
  maxWebhooksPerDocTotal: 50,
  maxQuoteLength: 2_000,
  /** Shapes (strokes, lines, boxes, labels) in one drawing anchor. */
  maxDrawingShapes: 100,
  /** Points of one freehand stroke (the viewer simplifies strokes before sending). */
  maxStrokePoints: 1_000,
  /** Points of all freehand strokes of one drawing together. */
  maxDrawingPoints: 5_000,
  /** Characters of one text label inside a drawing. */
  maxDrawingTextLength: 200,
  /** Folder names (one path segment). */
  maxFolderNameLength: 100,
  /** Nesting depth of personal folders (a top-level folder has depth 1). */
  maxFolderDepth: 8,
  /** Folders per user. */
  maxFoldersPerUser: 500,
  /** "Recent" keeps the newest N opened docs that are not in "My docs". */
  maxRecentDocs: 50,
  /** Names of API tokens, CLI logins (device name) and sessions. */
  maxTokenNameLength: 100,
  /** Personal access tokens + CLI logins + MCP logins per user. */
  maxTokensPerUser: 100,
  maxEmailLength: 254,
  /** Docs per `POST /api/me/docs/import` request. */
  maxImportDocs: 500,
  /** Avatar images fetched from the provider's `picture` claim. */
  maxAvatarBytes: 1024 * 1024,
  /** Device-flow codes (`POST /api/auth/device`) live this long. */
  deviceCodeTtlSeconds: 600,
  /** Minimum seconds between two `POST /api/auth/device/token` polls of one device code. */
  devicePollIntervalSeconds: 5,
  /** A snapshot image as uploaded (`POST …/comments`, multipart field `snapshot`); larger is refused. */
  maxSnapshotUploadBytes: 1024 * 1024,
  /** A snapshot as stored, after the server re-encoded it. */
  maxSnapshotBytes: 300 * 1024,
  /** Longest side of a snapshot in pixels, as uploaded and as stored. */
  maxSnapshotSide: 1600,
  /** Images attached to one comment or reply (multipart field `image`, repeated). */
  maxImagesPerComment: 4,
  /** One attached image as uploaded; larger is refused (clients scale images down before sending). */
  maxImageUploadBytes: 1024 * 1024,
  /** Longest side of an attached image in pixels as stored; larger uploads are scaled down. */
  maxImageSide: 2048,
  /** Longest side an attached image may have as uploaded (it is scaled down to `maxImageSide`). */
  maxImageUploadSide: 4096,
  /** One attached image as stored, after the server re-encoded it. */
  maxImageBytes: 600 * 1024,
  /** A PDF as uploaded (decoded bytes; the JSON body carries it base64, about 4/3 of this). */
  maxPdfBytes: 20 * 1024 * 1024,
  /** Pages of one PDF. */
  maxPdfPages: 100,
  /**
   * The page pictures of one converted PDF together (WebP bytes; they reach the viewer base64-encoded,
   * about 4/3 of this). Pictures are rendered smaller and coarser until they fit; a PDF whose pictures
   * do not fit even then is refused. The rest of the converted page (markup and text layer, which the
   * server parses) has the plain upload limit, `maxTotalBytes`.
   */
  maxPdfImageBytes: 6 * 1024 * 1024,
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
  /**
   * Webhook manage token (`sdw_…`) handed once to an anonymous webhook creator; lets them list and
   * remove the webhooks they created (GET / DELETE /api/docs/:id/webhooks…).
   */
  webhookToken: "x-sharedoc-webhook-token",
  /** Standard header; carries `Bearer sdu_…` (CLI login) or `Bearer sdp_…` (personal access token). */
  authorization: "authorization",
  /**
   * Folder link credentials (see "Folder workspaces"): a folder link token (`sdf_…`) or a folder access
   * token (`fa1.…`, from POST /api/folder-links/access); several separated by commas. Opens the folder
   * and the docs filed in it within the link's role, without login.
   */
  folderAccess: "x-sharedoc-folder-access",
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

export const pageKindSchema = z.enum(["html", "markdown", "pdf"]);
export type PageKind = z.infer<typeof pageKindSchema>;

export const MAX_PAGE_PATH_LENGTH = 200;

/** Characters a file name cannot have here, besides invisible (control and format) characters. */
const PATH_FORBIDDEN = /[\p{Cc}\p{Cf}\\:*?"<>|#%]/gu;
const INVISIBLE = /[\p{Cc}\p{Cf}]/gu;
const PAGE_EXTENSION = /\.(html?|md|markdown|pdf)$/i;

/** A forbidden character as people can read it: itself, or its code point when it is invisible. */
const showChar = (ch: string) =>
  ch.match(INVISIBLE) ? `U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}` : ch;

/**
 * What is wrong with a page path, as a message that names the file (null: nothing). `code` is a
 * stable machine code: `path-characters`, `path-extension`, `path-length`, `path-not-relative`.
 */
export function pagePathProblem(path: string): { code: string; message: string } | null {
  const visible = path.replace(INVISIBLE, "�");
  const shown = visible.length > 80 ? `${visible.slice(0, 77)}…` : visible;
  const bad = [...new Set(path.match(PATH_FORBIDDEN) ?? [])];
  if (bad.length)
    return {
      code: "path-characters",
      message: `The file name “${shown}” contains ${bad.length === 1 ? "a character" : "characters"} that cannot be used: ${bad.map(showChar).join(" ")}. Rename the file without ${bad.length === 1 ? "it" : "them"}.`,
    };
  if (!PAGE_EXTENSION.test(path) || path.split("/").pop()!.replace(PAGE_EXTENSION, "") === "")
    return {
      code: "path-extension",
      message: `“${shown}” is not a .html, .md or .pdf file.`,
    };
  if (path.length > MAX_PAGE_PATH_LENGTH)
    return {
      code: "path-length",
      message: `The file name “${shown}” is too long: at most ${MAX_PAGE_PATH_LENGTH} characters, including its folders.`,
    };
  if (path.startsWith("/") || path.split("/").some((s) => s === ".." || s === "." || s === ""))
    return {
      code: "path-not-relative",
      message: `“${shown}” must be a relative path, without a leading /, empty folders, . or ..`,
    };
  return null;
}

/**
 * A page path is the relative path of the uploaded file, forward slashes, with its
 * extension (`index.html`, `notes/api.md`, `ADRs (1).html`, `Übersicht.md`). No leading slash, no
 * `..` segments, at most 200 characters. File names may hold any letters, digits, spaces and
 * punctuation except control characters and `\ : * ? " < > | # %` (not allowed in Windows file
 * names, or ambiguous in links); `pagePathProblem` says which of these rules a path breaks.
 * The entry page is `index.html`, else `index.md`, else the only file. A `.pdf` is always the only
 * file of its upload (converted to one HTML page on upload).
 */
export const pagePathSchema = z.string().superRefine((path, ctx) => {
  const problem = pagePathProblem(path);
  if (problem) ctx.addIssue({ code: "custom", message: problem.message, params: { code: problem.code } });
});

export const uploadFileSchema = z.object({
  path: pagePathSchema,
  /**
   * HTML or Markdown as UTF-8 text, decided by the extension; a `.pdf` as base64 (with
   * `encoding: "base64"`, which only PDFs take).
   */
  content: z.string(),
  encoding: z.literal("base64").optional(),
});
export type UploadFile = z.infer<typeof uploadFileSchema>;

/** `7d`, `12h`, `30m`, or `never`. */
export const expiresInSchema = z
  .string()
  .regex(/^(never|\d{1,4}[mhdw])$/, "use e.g. 30m, 12h, 7d, 2w or never");

/**
 * A caller's role on a doc (see the permission matrix in docs/concept-accounts.md):
 * - `viewer`: read, comment, react, add webhooks (link visitors get this too).
 * - `editor`: plus new versions, title, description, list/remove all webhooks.
 * - `owner`: plus password, expiry, link mode, members, transfer, delete, moderate comments.
 */
export const docRoleSchema = z.enum(["owner", "editor", "viewer"]);
export type DocRole = z.infer<typeof docRoleSchema>;

/**
 * `link`: anyone with the URL (after the password, if set). Default, today's behaviour.
 * `restricted`: only members (logged in) and the edit token. Only docs with an owner can be restricted.
 */
export const linkModeSchema = z.enum(["link", "restricted"]);
export type LinkMode = z.infer<typeof linkModeSchema>;

/** Ordering of roles: a higher rank includes every right of a lower one. */
export const DOC_ROLE_RANK: Record<DocRole, number> = { viewer: 1, editor: 2, owner: 3 };

/** The higher of two roles (either may be null = no role). */
export function maxRole(a: DocRole | null, b: DocRole | null): DocRole | null {
  if (!a) return b;
  if (!b) return a;
  return DOC_ROLE_RANK[a] >= DOC_ROLE_RANK[b] ? a : b;
}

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
  /**
   * Create only, logged-in callers only (401 `login-required` otherwise; ignored on PUT): file the new
   * doc in this folder of the caller's doc list (`FolderNode.id`; 404 `not-found` if it is not theirs).
   * The CLI resolves `--folder <path>` to an id via GET /api/me/folders.
   * A workspace folder (see "Folder workspaces") needs the editor role there (a logged-in caller's
   * editor folder link counts); the doc is filed for every member, is owned by the uploader (who keeps
   * it and its edit link after leaving the workspace) and defaults to `linkMode: "restricted"` (`link`
   * when a password is set).
   */
  folderId: z.string().min(1).max(64).optional(),
  /**
   * Create only, logged-in callers only (401 `login-required` otherwise; ignored on PUT). `restricted`
   * (CLI `--restricted`) cannot be combined with `password` (400 `invalid-request`).
   */
  linkMode: linkModeSchema.optional(),
});
export type UploadRequest = z.infer<typeof uploadRequestSchema>;

/**
 * PATCH /api/docs/:id. `password: null` removes protection. Title and description need the editor role
 * (or the edit token); password and expiry the owner role (or the edit token on an ownerless doc);
 * `linkMode` the owner role (never the edit token). Switching to `restricted` removes the password
 * (sending both is 400 `invalid-request`) and needs a doc with an owner (409 `no-owner`).
 */
export const docSettingsSchema = z.object({
  title: z.string().max(LIMITS.maxTitleLength).optional(),
  description: z.string().max(LIMITS.maxDescriptionLength).optional(),
  password: z.string().min(LIMITS.minPasswordLength).max(LIMITS.maxPasswordLength).nullable().optional(),
  expiresIn: expiresInSchema.optional(),
  linkMode: linkModeSchema.optional(),
});
export type DocSettings = z.infer<typeof docSettingsSchema>;

export interface PageInfo {
  path: string;
  kind: PageKind;
  title: string;
  bytes: number;
  /**
   * The uploaded file's name when it differs from `path`: a new version of a PDF keeps the doc's page
   * path (so comments stay on it) whatever the file was called; downloads use this name.
   */
  fileName?: string;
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
  limits: { maxTotalBytes: number; maxPages: number; maxPdfBytes: number; maxPdfPages: number };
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
   * The caller's role after the upload: `owner` when a logged-in caller created the doc, else the role
   * the edit token carries (`owner` on ownerless docs, `editor` on owned ones). Absent on servers
   * without accounts.
   */
  role?: DocRole;
  /** Whether the doc has at least one owner account (the edit token then has editor rights only). */
  owned?: boolean;
  linkMode?: LinkMode;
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
  /** Password-protected doc without access (the viewer shows the password form). */
  | { id: string; locked: true; protected: true; reason?: "password" }
  /**
   * Restricted doc without a grant (the viewer shows "log in" or "request access"). Restricted docs
   * never have a password.
   */
  | {
      id: string;
      locked: true;
      protected: false;
      reason: "restricted";
      /** True when the caller is logged in and may ask the owners for access. */
      canRequestAccess: boolean;
      /** True when the logged-in caller already has a pending access request. */
      accessRequested?: boolean;
    }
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
      /** True when the caller's role is `owner` (before accounts: the request carried a valid edit token). */
      owner: boolean;
      url: string;
      rawUrl: string;
      /** The caller's resolved role (link visitors: `viewer`). Absent on servers without accounts. */
      role?: DocRole;
      /** Absent on servers without accounts (= `link`). */
      linkMode?: LinkMode;
      /** Owner accounts; empty for ownerless (anonymously uploaded) docs. Absent on servers without accounts. */
      owners?: AccountRef[];
      /** True when the request carried a valid edit token (also on owned docs, where it means editor rights). */
      editToken?: boolean;
      /** Owners only, restricted docs: number of pending access requests. */
      pendingRequests?: number;
      /**
       * Folder workspaces: true when `role` comes from a shared folder the doc is filed in (a folder grant
       * or a folder link) and is higher than what the caller has on the doc itself. Absent otherwise.
       */
      viaFolder?: boolean;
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
 * A comment is anchored to selected text, to a DOM element, to a rectangular region or to a drawing
 * on one page.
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

// Region and drawing anchors ("area anchors") sit on a **base element**, named like an element anchor
// (`selector`, `tag`, `text`), and carry geometry in that element's own coordinate space: integer
// units of 1/`DRAW_UNITS` of its border box, x along the width and y along the height (0 = left / top
// edge, DRAW_UNITS = right / bottom edge). Like cursors, they therefore follow the element across
// viewport widths. The viewer picks as base the smallest element that contains the whole area
// (`body` as a last resort), so coordinates normally stay within 0..DRAW_UNITS; the schema leaves room
// for areas that reach past the box. On a new version the base element is re-found exactly like an
// element anchor; the geometry is kept as is.

/** Coordinate resolution of area anchors: this many units span the base element's width / height. */
export const DRAW_UNITS = 10_000;

const drawCoordSchema = z
  .number()
  .int()
  .min(-DRAW_UNITS)
  .max(2 * DRAW_UNITS);
const drawExtentSchema = z
  .number()
  .int()
  .min(0)
  .max(3 * DRAW_UNITS);

/** Size in CSS px of the base element when the area was made (aspect ratio and scale reference). */
export const drawBoxSchema = z.object({
  w: z.number().int().min(1).max(100_000),
  h: z.number().int().min(1).max(100_000),
});
export type DrawBox = z.infer<typeof drawBoxSchema>;

/** A fixed palette: renderers map the names to colours (never free-form CSS from a client). */
export const DRAW_COLORS = ["red", "orange", "green", "blue", "purple", "black"] as const;
export const drawColorSchema = z.enum(DRAW_COLORS);
export type DrawColor = z.infer<typeof drawColorSchema>;

/** Stroke weight / label size: 1 = fine, 2 = medium, 3 = bold. */
export const drawSizeSchema = z.union([z.literal(1), z.literal(2), z.literal(3)]);
export type DrawSize = z.infer<typeof drawSizeSchema>;

const drawStyle = { color: drawColorSchema, size: drawSizeSchema };

/** Freehand stroke. A single point is a dot. */
export const pathShapeSchema = z.object({
  kind: z.literal("path"),
  ...drawStyle,
  /** Flat `[x0, y0, x1, y1, …]`. */
  points: z
    .array(drawCoordSchema)
    .min(2)
    .max(2 * LIMITS.maxStrokePoints)
    .refine((p) => p.length % 2 === 0, "points must be x,y pairs"),
  /**
   * Pen pressure per point, 0..100 (strokes drawn with a stylus; rendered with a varying width).
   * When present it must have one entry per point.
   */
  pressure: z.array(z.number().int().min(0).max(100)).max(LIMITS.maxStrokePoints).optional(),
});
export type PathShape = z.infer<typeof pathShapeSchema>;

/** Straight line or arrow from (x1,y1) to (x2,y2); an arrow's head is at (x2,y2). */
export const lineShapeSchema = z.object({
  kind: z.enum(["line", "arrow"]),
  ...drawStyle,
  x1: drawCoordSchema,
  y1: drawCoordSchema,
  x2: drawCoordSchema,
  y2: drawCoordSchema,
});
export type LineShape = z.infer<typeof lineShapeSchema>;

/** Rectangle, or the ellipse inscribed in it. (x,y) is the top-left corner. */
export const boxShapeSchema = z.object({
  kind: z.enum(["rect", "ellipse"]),
  ...drawStyle,
  x: drawCoordSchema,
  y: drawCoordSchema,
  w: drawExtentSchema,
  h: drawExtentSchema,
});
export type BoxShape = z.infer<typeof boxShapeSchema>;

/** One-line text label; (x,y) is the top-left corner of the text. */
export const textShapeSchema = z.object({
  kind: z.literal("text"),
  ...drawStyle,
  x: drawCoordSchema,
  y: drawCoordSchema,
  text: z.string().min(1).max(LIMITS.maxDrawingTextLength),
});
export type TextShape = z.infer<typeof textShapeSchema>;

export const drawShapeSchema = z.union([pathShapeSchema, lineShapeSchema, boxShapeSchema, textShapeSchema]);
export type DrawShape = z.infer<typeof drawShapeSchema>;
export type DrawShapeKind = DrawShape["kind"];

/** Number of freehand points in `shapes` (bounded by `LIMITS.maxDrawingPoints`). */
export function drawingPointCount(shapes: readonly DrawShape[]): number {
  let n = 0;
  for (const s of shapes) if (s.kind === "path") n += s.points.length / 2;
  return n;
}

/** The base element of an area anchor: same fields and meaning as in `elementAnchorSchema`. */
const areaBase = {
  page: pagePathSchema,
  selector: z.string().min(1).max(1000),
  tag: z.string().max(40).optional(),
  text: z.string().max(200).optional(),
};

/** A rectangular area of the page (the "Region" tool). */
export const regionAnchorSchema = z.object({
  type: z.literal("region"),
  ...areaBase,
  rect: z.object({
    x: drawCoordSchema,
    y: drawCoordSchema,
    w: drawExtentSchema.min(1),
    h: drawExtentSchema.min(1),
  }),
  box: drawBoxSchema.optional(),
});
export type RegionAnchor = z.infer<typeof regionAnchorSchema>;

/** A sketch on the page (the "Draw" tool, or handwriting with a pen): the ink itself is the anchor. */
export const drawingAnchorSchema = z.object({
  type: z.literal("drawing"),
  ...areaBase,
  box: drawBoxSchema,
  shapes: z
    .array(drawShapeSchema)
    .min(1)
    .max(LIMITS.maxDrawingShapes)
    .refine(
      (shapes) => drawingPointCount(shapes) <= LIMITS.maxDrawingPoints,
      `a drawing has at most ${LIMITS.maxDrawingPoints} freehand points`,
    )
    .refine(
      (shapes) =>
        shapes.every(
          (s) => s.kind !== "path" || s.pressure === undefined || s.pressure.length === s.points.length / 2,
        ),
      "pressure needs one entry per point",
    ),
  /** Drawn with a stylus (e.g. Apple Pencil): shown as a handwritten note. */
  pen: z.boolean().optional(),
});
export type DrawingAnchor = z.infer<typeof drawingAnchorSchema>;

export const anchorSchema = z.discriminatedUnion("type", [
  textAnchorSchema,
  elementAnchorSchema,
  regionAnchorSchema,
  drawingAnchorSchema,
]);
export type Anchor = z.infer<typeof anchorSchema>;
/** Anchors that sit on a base element with geometry: regions and drawings. */
export type AreaAnchor = RegionAnchor | DrawingAnchor;

/**
 * What presence relays as a peer's selection. Never a drawing: while someone draws, the viewer sends
 * the drawing's bounding box as a region (a whole sketch ~20 times a second would flood the room).
 */
export const presenceSelectionSchema = z.discriminatedUnion("type", [
  textAnchorSchema,
  elementAnchorSchema,
  regionAnchorSchema,
]);
export type PresenceSelection = z.infer<typeof presenceSelectionSchema>;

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
/**
 * Author as the server returns it. Request bodies use `authorSchema`, which strips `account`: only the
 * server sets it, from the session or bearer token of the request.
 * - Browser, logged in: `name` is the account name, `kind: human`, `account` set.
 * - CLI / API token: `name` and `kind: agent` are the agent's own; `account` names who it acts for.
 * - Guest: no `account`.
 */
export type Author = z.infer<typeof authorSchema> & { account?: AccountRef };

export interface Reaction {
  emoji: string;
  /** `id` is the client id; `account` is server-set like `Author.account`. */
  authors: { id: string; name: string; account?: AccountRef }[];
}

// ───────────────────────────────── Snapshots ──────────────────────────────────
//
// A snapshot is a stored picture of the area a region or drawing comment was made on, shown in thread
// cards instead of a live miniature of the page (docs/concept-snapshot-previews.md). It is an optional,
// immutable attachment of a root comment. The ink is never part of the picture: clients draw the
// anchor's own shapes on top, placed by the snapshot's frozen coordinate system (`base`).

/**
 * Who made the picture, shown to viewers: `author` = reconstructed in the author's browser from the
 * page as they saw it; `viewer` = reconstructed later in another member's browser. Neither proves what
 * the author saw: the page's own scripts take part in a reconstruction. (Images of the author's own
 * are not snapshots: see `CommentImage`.)
 */
export const snapshotSourceSchema = z.enum(["author", "viewer"]);
export type SnapshotSource = z.infer<typeof snapshotSourceSchema>;

const snapshotRectSchema = z.object({
  x: z.number().finite().min(-100_000).max(100_000),
  y: z.number().finite().min(-100_000).max(100_000),
  w: z.number().finite().min(0).max(100_000),
  h: z.number().finite().min(0).max(100_000),
});

/**
 * What the uploader says about the picture (multipart field `snapshotMeta`, JSON). Sizes are CSS px
 * of the page the picture was made of: the picture shows `width` × `height` CSS px at `scale` image px
 * per CSS px. `base` is where the anchor's base element was in it; the ink is drawn on that box.
 */
export const snapshotMetaSchema = z.object({
  source: z.literal("author").default("author"),
  /** Image px per CSS px (the device pixel ratio the picture was made at; default 1). */
  scale: z.number().finite().min(0.25).max(4).optional(),
  base: snapshotRectSchema,
  /** Light or dark: the colour scheme the page was shown in. */
  scheme: z.enum(["light", "dark"]).optional(),
});
export type SnapshotMeta = z.input<typeof snapshotMetaSchema>;

/** A stored snapshot, as part of a root comment. */
export interface Snapshot {
  state: "present";
  source: SnapshotSource;
  /** Who uploaded it (the comment's author for `author`). */
  by: string;
  /** The document version and page the picture shows. */
  version: number;
  page: string;
  /** Size in CSS px of the page (see `snapshotMetaSchema`) and in image px. */
  width: number;
  height: number;
  pixelWidth: number;
  pixelHeight: number;
  base: { x: number; y: number; w: number; h: number };
  scheme: "light" | "dark" | null;
  createdAt: string;
  /** GET this (with the same access as the document) for the image: `/api/docs/:id/comments/:cid/snapshot`. */
  url: string;
}

/**
 * An image attached to a comment or reply by its author (a screenshot, a photo, a mock-up), shown
 * next to the comment, never on the page. Up to `LIMITS.maxImagesPerComment` per comment, in the
 * order they were attached; stored re-encoded as JPEG.
 */
export interface CommentImage {
  id: string;
  /** Size in pixels as stored. */
  width: number;
  height: number;
  createdAt: string;
  /** GET this (with the same access as the document): `/api/docs/:id/comments/:cid/images/:imageId`. */
  url: string;
}

/**
 * A root comment's snapshot: `null` = none (never made, or making it failed: a later backfill may
 * still add one); `declined` = removed on purpose (by the author before posting, or by the author or an
 * owner later); final, no picture is ever attached afterwards.
 */
export type CommentSnapshot = Snapshot | { state: "declined" } | null;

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
  /** Roots with a region or drawing anchor only; null otherwise. */
  snapshot: CommentSnapshot;
  /** Images the author attached (any comment or reply). */
  images: CommentImage[];
}

/** A thread as returned by GET /api/docs/:id/comments. */
export interface CommentThread extends Comment {
  replies: Comment[];
}

/**
 * POST /api/docs/:id/comments — the fields (`createCommentSchema` adds the rule that a comment needs
 * text, a drawing or an image).
 */
export const createCommentFieldsSchema = z.object({
  /**
   * May be empty on a drawing anchor (the ink can be the whole comment, a handwritten note) and when
   * images are attached.
   */
  body: z.string().trim().max(LIMITS.maxCommentLength),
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
      regionAnchorSchema.extend({ page: pagePathSchema.optional() }),
      drawingAnchorSchema.extend({ page: pagePathSchema.optional() }),
    ])
    .optional(),
  /**
   * The document version the client is looking at (viewers send it for anchored comments). When
   * present and not the latest version → 409 `stale-version`: the anchor was chosen on an older version.
   */
  version: z.number().int().positive().optional(),
  /**
   * A client-chosen key that makes the request safe to retry: a second request with the same key on
   * the same document returns the comment the first one created (200) instead of creating another.
   */
  requestId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{16,64}$/)
    .optional(),
  /**
   * `declined`: the author removed the picture on purpose (no snapshot is ever attached afterwards).
   * To attach one, send the request as multipart/form-data instead: field `comment` = this JSON,
   * `snapshot` = the image (JPEG, PNG or WebP, at most `LIMITS.maxSnapshotUploadBytes` and
   * `LIMITS.maxSnapshotSide` px), `snapshotMeta` = `snapshotMetaSchema` as JSON. Region and drawing
   * roots only. A picture that cannot be stored (invalid, over a limit) never costs the comment: it is
   * created without one, and the response says why in the `x-sharedoc-snapshot` header.
   *
   * Images of the author's own go in the same multipart request: field `image`, once per image (up to
   * `LIMITS.maxImagesPerComment`; JPEG, PNG or WebP, at most `LIMITS.maxImageUploadBytes` and
   * `LIMITS.maxImageUploadSide` px). Any comment or reply may carry them. Unlike the snapshot, they
   * were attached on purpose: an image that cannot be stored fails the request (400
   * `invalid-image`, 413 `image-limit`, 429 `rate-limited`) and nothing is created.
   */
  snapshot: z.literal("declined").optional(),
});

/** Whether a comment with these fields and `images` attached images has content (see `createCommentFieldsSchema`). */
export function commentHasContent(
  c: Pick<z.output<typeof createCommentFieldsSchema>, "body" | "anchor" | "parentId">,
  images = 0,
): boolean {
  return c.body !== "" || images > 0 || (c.anchor?.type === "drawing" && !c.parentId);
}

/** POST /api/docs/:id/comments as JSON (no images). */
export const createCommentSchema = createCommentFieldsSchema.refine((c) => commentHasContent(c), {
  path: ["body"],
  message: "A comment needs text (only a drawing or attached images can stand on their own)",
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

/**
 * POST /api/docs/:id/webhooks — anyone who can open the doc (link visitors after the password, every
 * role, the edit token). Response: `CreateWebhookResponse` (201). At most `LIMITS.maxWebhooksPerCreator`
 * per creator (anonymous creators: also per client address), `LIMITS.maxAnonymousWebhooksPerDoc` for all
 * anonymous creators together and `LIMITS.maxWebhooksPerDocTotal` per doc (400 `invalid-request`). On a
 * restricted doc an edit access token is not enough (400): send the edit token itself.
 */
export const createWebhookSchema = z.object({
  url: z.url(),
  /** Defaults to all events. */
  events: z.array(webhookEventSchema).min(1).optional(),
  /** If set, deliveries carry `x-sharedoc-signature: sha256=<hex hmac of the raw body>`. */
  secret: z.string().min(8).max(200).optional(),
});
export type CreateWebhookRequest = z.infer<typeof createWebhookSchema>;

/**
 * GET /api/docs/:id/webhooks → `Webhook[]`: the caller's own webhooks (by account, by
 * `x-sharedoc-webhook-token`), or all of them for editors, owners and the edit token.
 * DELETE /api/docs/:id/webhooks/:wid follows the same rule → `{ ok: true, id, deleted: true }`.
 */
export interface Webhook {
  id: string;
  url: string;
  events: WebhookEvent[];
  hasSecret: boolean;
  createdAt: string;
  lastStatus: number | null;
  lastDeliveryAt: string | null;
  /** Who created it: an account, the edit token, or an anonymous visitor (webhook token). */
  createdBy?: { kind: "account"; account: AccountRef } | { kind: "edit-token" } | { kind: "anonymous" };
  /** True when the caller created it (account or webhook token match). */
  mine?: boolean;
}

/** Response of POST /api/docs/:id/webhooks. */
export interface CreateWebhookResponse extends Webhook {
  /**
   * Only for creators without an account and without the edit token: the webhook manage token
   * (`sdw_…`), shown once. Send it as `x-sharedoc-webhook-token` to list and remove own webhooks.
   */
  manageToken?: string;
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
  /**
   * Stable machine code: `not-found`, `locked`, `wrong-password`, `forbidden`, `invalid-request`,
   * `policy-violation`, `too-large`, `anchor-not-found`, `anchor-ambiguous`, `stale-version` (409: comment
   * anchored on an older version), `expired`, `rate-limited`, and with accounts the codes in
   * `ACCOUNT_ERROR_CODES`.
   */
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
  /** Current text selection, hovered/selected element or region being drawn on, shown to others. */
  selection: presenceSelectionSchema.nullable(),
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
  /**
   * Server-set from the upgrade's session cookie or bearer token. For a browser session `name` is the
   * account name (the name in `hello` is ignored); for an agent token `name` stays the agent's own.
   */
  account?: AccountRef;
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
export const WS_CLOSE = {
  locked: 4401,
  /** The caller's grant was removed or the doc became restricted. */
  restricted: 4403,
  notFound: 4404,
  deleted: 4410,
} as const;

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
  /** Null while login is off (no `AUTH_PROVIDERS`): the clients then show nothing account-related. */
  auth: AboutAuth | null;
  /** The MCP endpoints; null when the operator turned them off (`MCP_ENABLED=false`). */
  mcp: AboutMcp | null;
}

export interface AboutMcp {
  /** `<PUBLIC_URL>/mcp`: anonymous, or the account of a bearer token sent with the request. */
  url: string;
  /** `<PUBLIC_URL>/mcp/account`: always an account (browser login); null while login is off. */
  accountUrl: string | null;
}

export interface AboutAuth {
  /** One login button per provider, in `AUTH_PROVIDERS` order. Start with `loginUrl(name, returnTo)`. */
  providers: { name: string; label: string }[];
  /** `POST /api/docs` answers 401 `login-required` to anonymous callers. */
  requireLoginForUpload: boolean;
}

// ─────────────────────────────── Accounts (optional login) ───────────────────────────────
// Everything below exists only while the operator configured AUTH_PROVIDERS (`AboutResponse.auth`
// non-null). With login off, every endpoint named here answers 404 `not-found`.
// Spec: docs/concept-accounts.md.

/** Stable error codes added by accounts (in `ApiError.error`). */
export const ACCOUNT_ERROR_CODES = {
  /** 401: the endpoint or option needs a logged-in caller (session cookie or bearer token). */
  loginRequired: "login-required",
  /** 401: a bearer token was sent but is unknown, revoked or expired. The CLI should ask to log in again. */
  invalidToken: "invalid-token",
  /** 403: restricted doc and the caller has no grant (GET /api/docs/:id answers the locked shape instead). */
  restricted: "restricted",
  /** 409: the action would leave an owned doc without an owner (leave, step down, remove). */
  lastOwner: "last-owner",
  /** 409: only docs with an owner can be restricted. */
  noOwner: "no-owner",
  /** 409: a folder with this name already exists in the target parent. */
  folderExists: "folder-exists",
  /** 400: moving a folder into itself or one of its descendants, or nesting beyond `LIMITS.maxFolderDepth`. */
  folderCycle: "folder-cycle",
  folderTooDeep: "folder-too-deep",
  /** 409: the account has no verified email (cannot receive grants by email). */
  emailNotVerified: "email-not-verified",
  /** 404 on device-flow approval: unknown, used or expired user code. */
  deviceCodeInvalid: "device-code-invalid",
} as const;
export type AccountErrorCode = (typeof ACCOUNT_ERROR_CODES)[keyof typeof ACCOUNT_ERROR_CODES];

// ── Identity ──

/** Public view of an account, shown next to comments, in presence, owner and member lists. */
export interface AccountRef {
  id: string;
  /** From the provider, refreshed at every login; not editable in sharedoc. */
  name: string;
  /** `/api/users/<id>/avatar?v=<version>` (same origin), or null (clients show coloured initials). */
  avatarUrl: string | null;
}

/** An account as its owner sees it. */
export interface User extends AccountRef {
  /** Null when the provider sent no email. */
  email: string | null;
  /** Unverified accounts work, but never merge and cannot receive grants by email. */
  emailVerified: boolean;
}

/** GET /api/me (account) → `Me`. */
export interface Me extends User {
  createdAt: string;
  lastLoginAt: string | null;
  /** Providers this account has logged in with (`AboutAuth.providers[].name`). */
  identities: { provider: string }[];
}

/** DELETE /api/me (account): deletes the account, its tokens and folders, and the docs it solely owns. */
export interface DeleteMeResponse {
  ok: true;
  /** Docs deleted because this account was their only owner. */
  deletedDocs: number;
}

/** Path of an account's avatar; `version` busts caches when the avatar changes. */
export function avatarUrlFor(userId: string, version: string): string {
  return `/api/users/${encodeURIComponent(userId)}/avatar?v=${encodeURIComponent(version)}`;
}

// ── Web login ──

/** HttpOnly cookie holding the web session token (`sds_…`) on plain-http instances (local development). */
export const SESSION_COOKIE = "sd_session";
/**
 * The session cookie on https instances: the `__Host-` prefix makes browsers accept it only with
 * `Secure`, `Path=/` and no `Domain`, so a sibling subdomain cannot plant a session of its own.
 */
export const SECURE_SESSION_COOKIE = "__Host-sd_session";

/** Query parameter appended to `returnTo` when a login fails, with one of `loginErrorSchema`. */
export const LOGIN_ERROR_PARAM = "loginError";
export const loginErrorSchema = z.enum([
  /** state / PKCE cookie missing, expired or not matching (e.g. login started in another tab). */
  "state-mismatch",
  /** The provider answered with an error (user cancelled, misconfiguration). */
  "provider-error",
  /** ID token or userinfo response failed validation, or required claims (`sub`) were missing. */
  "invalid-response",
  "unknown-provider",
]);
export type LoginError = z.infer<typeof loginErrorSchema>;

/**
 * `returnTo` must be a same-origin path: starts with one `/`, no `//` or `/\` (protocol-relative),
 * no control characters. Anything else falls back to `/`.
 */
export function isSafeReturnTo(path: string | null | undefined): path is string {
  if (!path || path.length > 2000) return false;
  if (!path.startsWith("/") || path.startsWith("//") || path.startsWith("/\\")) return false;
  // eslint-disable-next-line no-control-regex
  return !/[\u0000-\u001f\u007f\\]/.test(path);
}

/** GET /api/auth/login/:provider?returnTo=<path> → 302 to the provider. */
export function loginUrl(provider: string, returnTo?: string): string {
  const q = isSafeReturnTo(returnTo) ? `?returnTo=${encodeURIComponent(returnTo)}` : "";
  return `/api/auth/login/${encodeURIComponent(provider)}${q}`;
}

/*
 * GET /api/auth/callback/:provider — finishes the login, sets `sd_session` (`__Host-sd_session` on https), 302 to `returnTo`
 *   (on failure: 302 to `returnTo?loginError=<LoginError>`).
 * POST /api/auth/logout (session) → `{ ok: true }`; ends the session of the request and clears the cookie.
 */
export interface LogoutResponse {
  ok: true;
}

// ── Tokens ──

/**
 * - `session`: web login, cookie `sd_session` / `__Host-sd_session`, lifetime `AUTH_SESSION_TTL` (sliding).
 * - `cli`: `sharedoc login` (device flow), bearer, lifetime `AUTH_SESSION_TTL` (sliding).
 * - `pat`: personal access token, bearer, expiry chosen at creation or none.
 * - `mcp`: MCP login (the browser login of an MCP client, OAuth), bearer on the MCP endpoints only,
 *   lifetime `AUTH_SESSION_TTL` (sliding).
 */
export const tokenKindSchema = z.enum(["session", "cli", "pat", "mcp"]);
export type TokenKind = z.infer<typeof tokenKindSchema>;

/** Prefix of each opaque token; `sdw_` is the webhook manage token (not an account token). */
export const TOKEN_PREFIX = {
  session: "sds_",
  cli: "sdu_",
  pat: "sdp_",
  mcp: "sdm_",
  webhook: "sdw_",
} as const;

export const SESSION_TOKEN_RE = /^sds_[A-Za-z0-9]{32,128}$/;
export const CLI_TOKEN_RE = /^sdu_[A-Za-z0-9]{32,128}$/;
export const PAT_TOKEN_RE = /^sdp_[A-Za-z0-9]{32,128}$/;
export const MCP_TOKEN_RE = /^sdm_[A-Za-z0-9]{32,128}$/;
/**
 * Tokens the REST API accepts in `Authorization: Bearer …` (CLI logins and personal access tokens).
 * MCP logins (`sdm_`) are bound to the MCP endpoints and refused here.
 */
export const BEARER_TOKEN_RE = /^sd[up]_[A-Za-z0-9]{32,128}$/;
/** Tokens the MCP endpoints accept as bearer: CLI logins, personal access tokens and MCP logins. */
export const MCP_BEARER_TOKEN_RE = /^sd[upm]_[A-Za-z0-9]{32,128}$/;
export const WEBHOOK_TOKEN_RE = /^sdw_[A-Za-z0-9]{32,128}$/;

/** One entry of GET /api/me/tokens. The token value itself is never returned again. */
export interface AuthTokenInfo {
  id: string;
  kind: TokenKind;
  /**
   * PAT: name given at creation; CLI: the device name; session: the browser's user agent summary;
   * MCP: the client's name as it registered (unverified for dynamically registered clients).
   */
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  /** True for the token that authenticated this request. */
  current: boolean;
}

/** GET /api/me/tokens (account) → sessions, CLI logins and personal access tokens, newest first. */
export interface TokenListResponse {
  tokens: AuthTokenInfo[];
}

/** POST /api/me/tokens (account): creates a personal access token. → `CreateTokenResponse` (201). */
export const createTokenSchema = z.object({
  name: z.string().trim().min(1).max(LIMITS.maxTokenNameLength),
  /** `90d` etc.; omitted or `never`: no expiry. */
  expiresIn: expiresInSchema.optional(),
});
export type CreateTokenRequest = z.infer<typeof createTokenSchema>;

export interface CreateTokenResponse {
  /** `sdp_…`, shown once. */
  token: string;
  info: AuthTokenInfo;
}

/**
 * DELETE /api/me/tokens/:id (account) → `RevokeTokenResponse`. Revoking the current session logs out.
 * DELETE /api/me/tokens?kind=<TokenKind> (account): revokes all of the caller's tokens (of that kind)
 * except the one used for this request → `RevokeTokensResponse`.
 */
export interface RevokeTokenResponse {
  ok: true;
  id: string;
  revoked: true;
}
export interface RevokeTokensResponse {
  ok: true;
  revoked: number;
}

// ── CLI device flow ──

/** Letters for user codes (no vowels, no look-alikes; RFC 8628 §6.1). Format `XXXX-XXXX`. */
export const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";
export const USER_CODE_RE = /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/;

/** Normalises what a user typed (`wdjbmjht`, `WDJB MJHT`) to `WDJB-MJHT`; null if it cannot be a code. */
export function normalizeUserCode(input: string): string | null {
  const letters = input.toUpperCase().replace(/[^A-Z]/g, "");
  if (letters.length !== 8) return null;
  const code = `${letters.slice(0, 4)}-${letters.slice(4)}`;
  return USER_CODE_RE.test(code) ? code : null;
}

/** POST /api/auth/device (no auth; rate limited per address) → `DeviceStartResponse`. */
export const deviceStartSchema = z.object({
  /** Shown on the approval page and as the CLI login's name in the account page (default: hostname). */
  deviceName: z.string().trim().min(1).max(LIMITS.maxTokenNameLength),
});
export type DeviceStartRequest = z.infer<typeof deviceStartSchema>;

export interface DeviceStartResponse {
  /** Secret the CLI polls with; never shown to the user. */
  deviceCode: string;
  /** `WDJB-MJHT`, typed by the user at `verificationUrl`. */
  userCode: string;
  /** `${PUBLIC_URL}/activate` */
  verificationUrl: string;
  /** `${PUBLIC_URL}/activate?code=WDJB-MJHT` */
  verificationUrlComplete: string;
  /** Seconds the CLI waits between polls. */
  interval: number;
  /** Seconds until the codes expire (`LIMITS.deviceCodeTtlSeconds`). */
  expiresIn: number;
}

/** POST /api/auth/device/token (no auth; rate limited) → `DeviceTokenResponse` (always 200). */
export const deviceTokenSchema = z.object({ deviceCode: z.string().min(1).max(200) });
export type DeviceTokenRequest = z.infer<typeof deviceTokenSchema>;

/**
 * - `authorization-pending`: keep polling every `interval` seconds.
 * - `slow-down`: polled faster than `interval`; add 5 s to the interval.
 * - `denied`: the user denied; stop.
 * - `expired`: unknown, expired or already used device code; stop.
 * - `approved`: the CLI login token (`sdu_…`), returned exactly once; the code is used up.
 */
export type DeviceTokenResponse =
  | { status: "authorization-pending" }
  | { status: "slow-down" }
  | { status: "denied" }
  | { status: "expired" }
  | { status: "approved"; token: string; user: User };

/**
 * GET /api/auth/device/:userCode (session) → `DeviceApprovalInfo`, for the `/activate` page.
 * 404 `device-code-invalid` when unknown, expired or already decided.
 */
export interface DeviceApprovalInfo {
  userCode: string;
  deviceName: string;
  /** Address the CLI requested the code from, shown to limit device-code phishing. */
  clientIp: string;
  createdAt: string;
  expiresAt: string;
}

/**
 * POST /api/auth/device/:userCode/approve and POST /api/auth/device/:userCode/deny (session, allowed
 * Origin) → `DeviceDecisionResponse`. 404 `device-code-invalid` as above.
 */
export interface DeviceDecisionResponse {
  ok: true;
  status: "approved" | "denied";
}

// ── MCP server and its browser login (OAuth 2.1; docs/concept-accounts.md, "MCP") ──

/** Paths of the MCP endpoints (Streamable HTTP, stateless). */
export const MCP_PATHS = {
  /** Never demands a login: anonymous, or the account of the bearer token sent. */
  open: "/mcp",
  /** Always an account: without a valid bearer token it answers 401 and the client starts the browser login. */
  account: "/mcp/account",
} as const;

/** Limits of the MCP login (sharedoc as the OAuth authorization server of its MCP endpoints). */
export const MCP_OAUTH_LIMITS = {
  /** A pending authorization request (the consent page) lives this long. */
  requestTtlSeconds: 600,
  /** An authorization code must be redeemed within this time, once. */
  codeTtlSeconds: 60,
  /** Dynamically registered clients in total; registration is refused above (unused ones are swept). */
  maxRegisteredClients: 10_000,
  /** A registration never used for an authorization is swept after this time. */
  unusedClientTtlSeconds: 86_400,
  /** Registrations per client address and 10 minutes. */
  registrationsPerWindow: 20,
  /** Redirect URIs of one client. */
  maxRedirectUris: 10,
  maxRedirectUriLength: 2_000,
  maxClientNameLength: 100,
  maxStateLength: 1_000,
  /** A client ID metadata document (fetched from the `client_id` URL): size, time, cache. */
  maxMetadataDocumentBytes: 64 * 1024,
  metadataFetchTimeoutMs: 5_000,
  metadataCacheSeconds: 300,
} as const;

/** GET /api/oauth/requests/:id (web session) → what the consent page shows. */
export interface OAuthConsentInfo {
  /** The pending request's id (from the consent page URL). */
  id: string;
  client: {
    /** The `client_id`: a registration id, or the https URL of a client ID metadata document. */
    id: string;
    /** As the client named itself. Unverified for a dynamically registered client. */
    name: string;
    /**
     * `registered`: dynamic client registration (anyone can pick any name); `metadata-document`: the
     * client's metadata document is published at `metadataHost` (that host vouches for it).
     */
    kind: "registered" | "metadata-document";
    metadataHost: string | null;
  };
  /** Where the browser is sent after the decision. */
  redirect: {
    uri: string;
    /** The redirect target's host (with port), shown prominently. */
    host: string;
    /** A loopback address (an app on this computer); any local program could claim it. */
    loopback: boolean;
  };
  /** The MCP endpoint the login is for. */
  resource: string;
  expiresAt: string;
}

/** POST /api/oauth/requests/:id/approve | deny (web session) → where to send the browser next. */
export interface OAuthDecisionResponse {
  ok: true;
  status: "approved" | "denied";
  redirectTo: string;
}

/**
 * Error codes the authorization endpoint sends to the consent page (`/authorize?error=<code>`) when it
 * cannot redirect back to the client (unknown client, unregistered redirect URI, …). Fixed codes only:
 * the page shows its own text for each.
 */
export const oauthPageErrorSchema = z.enum([
  "invalid-client",
  "invalid-redirect-uri",
  "invalid-request",
  "login-disabled",
  "expired",
]);
export type OAuthPageError = z.infer<typeof oauthPageErrorSchema>;

/** One entry of `~/.sharedoc/auth.json` (CLI), keyed by API URL. */
export interface CliAuthEntry {
  apiUrl: string;
  token: string;
  user: { id: string; name: string; email: string | null };
}

// ── Sharing: members, invites, access requests ──

/**
 * Role stored in `doc_members`: a `DocRole`, or `token` = the account proved it holds the edit token
 * (rights of the edit token: owner on ownerless docs, editor on owned ones).
 */
export const memberRoleSchema = z.enum(["owner", "editor", "viewer", "token"]);
export type MemberRole = z.infer<typeof memberRoleSchema>;

export interface DocMember {
  user: AccountRef & {
    /** Owners only (emails are visible to owners only). */
    email?: string | null;
    /** Owners only, with `email`: whether the provider verified that address. */
    emailVerified?: boolean;
  };
  role: MemberRole;
  grantedBy: AccountRef | null;
  createdAt: string;
}

/** A grant to an email without an account yet; applied at that person's first login with that verified email. */
export interface DocInvite {
  /** Lower-cased. */
  email: string;
  role: DocRole;
  grantedBy: AccountRef | null;
  createdAt: string;
}

export interface DocAccessRequest {
  user: AccountRef & { email: string | null; emailVerified: boolean };
  createdAt: string;
}

/**
 * GET /api/docs/:id/members (any member; owners also see invites and requests) → `DocMembersResponse`.
 * Callers without a membership get 403 `forbidden`.
 */
export interface DocMembersResponse {
  linkMode: LinkMode;
  /** Owners first, then editors, viewers, token holders. */
  members: DocMember[];
  /** Owners only; empty for everyone else. */
  invites: DocInvite[];
  /** Owners only; empty for everyone else. */
  requests: DocAccessRequest[];
  /** The caller's own resolved role. */
  role: DocRole;
}

/**
 * PUT /api/docs/:id/members (owner) → `GrantResponse`. Exactly one of `email` / `userId`:
 * - `email` of an account with that verified email: grants (or changes) its role at once.
 * - `email` without such an account: creates or updates a pending invite.
 * - `userId`: an account the doc already knows: a member (changing its role) or a pending requester
 *   (approving an access request; works for unverified accounts). Any other id → 404 `not-found`.
 * Granting `owner` makes the user an owner ("make owner"). An owner may change their own role
 * (step down) while another owner exists (409 `last-owner` otherwise). A granted user's pending
 * access request is removed.
 */
export const grantSchema = z
  .object({
    email: z.email().max(LIMITS.maxEmailLength).optional(),
    userId: z.string().min(1).max(64).optional(),
    role: docRoleSchema,
  })
  .refine((v) => (v.email === undefined) !== (v.userId === undefined), {
    message: "send exactly one of email and userId",
  });
export type GrantRequest = z.infer<typeof grantSchema>;

export type GrantResponse =
  { ok: true; status: "granted"; member: DocMember } | { ok: true; status: "invited"; invite: DocInvite };

/**
 * DELETE /api/docs/:id/members/:userId (owner, or the member themself = leave) → `{ ok: true }`.
 *   Also removes that user's webhooks on the doc and disconnects their realtime connections.
 *   409 `last-owner` when it would remove the last owner.
 * DELETE /api/docs/:id/invites/:email (owner) → `{ ok: true }`.
 */
export interface OkResponse {
  ok: true;
}

/**
 * POST /api/docs/:id/access-requests (account; restricted doc without a grant) → `AccessRequestResponse`.
 * Idempotent. Callers who already have access get `status: "has-access"`.
 * DELETE /api/docs/:id/access-requests/:userId (owner: decline; the requester: withdraw) → `{ ok: true }`.
 * Approving is a grant (PUT …/members with `userId`).
 */
export interface AccessRequestResponse {
  ok: true;
  status: "requested" | "has-access";
}

// ── Doc list ("My docs" and "Recent") ──

/** `mine`: member, token grant or pinned. `recent`: last opened, not in mine, capped at `LIMITS.maxRecentDocs`. */
export const docListKindSchema = z.enum(["mine", "recent"]);
export type DocListKind = z.infer<typeof docListKindSchema>;

/** What produced a doc's last activity. */
export const activityKindSchema = z.enum(["created", "version", "comment", "reply", "resolve", "reopen"]);
export type ActivityKind = z.infer<typeof activityKindSchema>;

export interface DocActivity {
  at: string;
  kind: ActivityKind;
  /** Display name of the actor (comment author, account name), null when unknown (e.g. anonymous upload). */
  by: string | null;
}

/** One row of GET /api/me/docs. */
export interface DocListItem {
  id: string;
  url: string;
  title: string;
  list: DocListKind;
  /**
   * The caller's grant on the doc: a member role, `token` (proved the edit token; owner rights on
   * ownerless docs, editor rights on owned ones), or null (opened via the link only: viewer).
   */
  role: MemberRole | null;
  /** Owner accounts; empty = "no owner". */
  owners: AccountRef[];
  linkMode: LinkMode;
  protected: boolean;
  version: number;
  lastActivity: DocActivity;
  /** The doc changed (new version or comment) since the caller last opened it. */
  unread: boolean;
  /** Unresolved root comments. */
  openThreads: number;
  expiresAt: string | null;
  /** Owners of restricted docs: number of pending access requests; null for everyone else. */
  pendingRequests: number | null;
  /**
   * The caller's folder for this doc; null = top level (always null in `recent`). For a doc filed in a
   * workspace folder: that folder (in a folder listing: the listed folder).
   */
  folderId: string | null;
  /**
   * The caller's effective role (own rights and those through workspace folders, see "Folder
   * workspaces"); null when the doc cannot be opened as listed. Absent on older servers.
   */
  effectiveRole?: DocRole | null;
  /** Workspace folders the caller can see that the doc is filed in. Absent when none. */
  placements?: DocPlacement[];
  /**
   * Filed in a workspace folder, but nobody who filed it there still has rights the caller could get
   * through it, and the caller has none of their own: a placeholder like `locked` (no metadata). Owners
   * of the folder can remove it (DELETE /api/folders/:id/docs/:docId).
   */
  unavailable?: true;
  /** In `mine` only because the caller pinned it (no membership). */
  pinned: boolean;
  lastOpenedAt: string | null;
  createdAt: string;
  /**
   * Set when the caller can no longer open the doc as listed: a password-protected doc without a grant
   * whose password changed (or was set) since the caller last opened it. Such a row is a placeholder
   * without the doc's metadata: `title` is empty, `version` 0, `owners` empty, `openThreads` 0,
   * `unread` false and `lastActivity`/`createdAt` show the caller's own last open. Opening the doc with
   * the password lists it normally again.
   */
  locked?: true;
}

/**
 * GET /api/me/docs?list=mine|recent&folder=<id>|root (account) → `DocListResponse`.
 * `list` defaults to `mine`. `folder` (only with `mine`): omitted = all docs in every folder;
 * `root` = top-level docs only; a folder id = docs directly in that folder (404 if not the caller's).
 * Sorted by last activity, newest first (`recent`: by `lastOpenedAt`).
 */
export const docListQuerySchema = z.object({
  list: docListKindSchema.default("mine"),
  folder: z.string().min(1).max(64).optional(),
});
export type DocListQuery = z.input<typeof docListQuerySchema>;

export interface DocListResponse {
  list: DocListKind;
  /** Echo of `folder` (null when omitted). */
  folder: string | null;
  docs: DocListItem[];
}

/**
 * PATCH /api/me/docs/:id (account) → `DocListItem`. `pinned: true` moves a recent doc into My docs;
 * `pinned: false` moves a pinned-only doc back to Recent. `folderId` files a doc of My docs (null = top
 * level); filing a Recent doc pins it.
 */
export const docListPatchSchema = z
  .object({
    folderId: z.string().min(1).max(64).nullable().optional(),
    pinned: z.boolean().optional(),
    /**
     * With `folderId`: the workspace folder the doc is moved out of (see `placeDocSchema.from`). Without
     * it, a doc filed in exactly one folder of the target's workspace that the caller may organise is
     * moved from there; otherwise it is added.
     */
    fromFolderId: z.string().min(1).max(64).optional(),
  })
  .refine((v) => v.folderId !== undefined || v.pinned !== undefined, { message: "nothing to change" });
export type DocListPatch = z.infer<typeof docListPatchSchema>;

/**
 * DELETE /api/me/docs/:id (account) → `RemoveFromListResponse`. Removes the doc from the caller's list;
 * for a membership (incl. a `token` grant) that means leaving the doc (409 `last-owner` for the last owner).
 */
export interface RemoveFromListResponse {
  ok: true;
  id: string;
  /** True when a membership or token grant was given up. */
  left: boolean;
}

/** POST /api/me/docs/import (account) → `ImportDocsResponse`: records a `token` grant per valid edit token. */
export const importDocsSchema = z.object({
  docs: z
    .array(z.object({ id: z.string().min(1).max(64), editToken: z.string().regex(EDIT_TOKEN_RE) }))
    .min(1)
    .max(LIMITS.maxImportDocs),
});
export type ImportDocsRequest = z.infer<typeof importDocsSchema>;

export interface ImportDocsResponse {
  ok: true;
  results: {
    id: string;
    /**
     * `imported`: token grant recorded; `already`: the caller already had this or a higher grant;
     * `invalid-token`: the token does not belong to the doc; `not-found`: doc gone or expired.
     */
    status: "imported" | "already" | "invalid-token" | "not-found";
  }[];
  imported: number;
}

// ── Folders ──

/** One path segment: no `/`, not `.` / `..`, trimmed. Unique among siblings (exact match). */
export const folderNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(LIMITS.maxFolderNameLength)
  .refine((n) => !n.includes("/") && n !== "." && n !== "..", {
    message: "must not contain / or be . or ..",
  });

export interface FolderNode {
  id: string;
  name: string;
  parentId: string | null;
  /** Docs directly in this folder (in a workspace: the docs filed there by any member). */
  docCount: number;
  /**
   * The folder itself has been shared with other accounts (see "Shared folders" below). Absent on
   * servers without folder sharing.
   */
  shared?: boolean;
  /** The caller's effective role on the folder ("Folder workspaces"). Absent on older servers. */
  role?: FolderRole;
  /**
   * The workspace the folder belongs to: the id of the topmost shared folder above it (itself when it is
   * that folder); null for personal folders. Absent on older servers.
   */
  workspaceId?: string | null;
  /** Sorted by name. */
  children: FolderNode[];
}

/** GET /api/me/folders (account) → `FolderTreeResponse`. */
export interface FolderTreeResponse {
  /** Top-level folders, each with its subtree. */
  folders: FolderNode[];
}

/** POST /api/me/folders (account) → `FolderNode` (201). 409 `folder-exists`, 400 `folder-too-deep`. */
export const createFolderSchema = z.object({
  name: folderNameSchema,
  /** Null / omitted: top level. */
  parentId: z.string().min(1).max(64).nullable().optional(),
});
export type CreateFolderRequest = z.infer<typeof createFolderSchema>;

/**
 * PATCH /api/me/folders/:id (account) → `FolderNode`. Rename and/or move (`parentId: null` = top level).
 * 409 `folder-exists`, 400 `folder-cycle` / `folder-too-deep`; 403 when moving a workspace subfolder
 * out of its workspace without the owner role on the workspace root.
 */
export const updateFolderSchema = z
  .object({
    name: folderNameSchema.optional(),
    parentId: z.string().min(1).max(64).nullable().optional(),
  })
  .refine((v) => v.name !== undefined || v.parentId !== undefined, { message: "nothing to change" });
export type UpdateFolderRequest = z.infer<typeof updateFolderSchema>;

/**
 * DELETE /api/me/folders/:id (account) → `DeleteFolderResponse`. Subfolders and docs move to the
 * parent (name clashes among moved subfolders get a ` (2)` suffix).
 */
export interface DeleteFolderResponse {
  ok: true;
  id: string;
  deleted: true;
}

/** Splits a CLI folder path (`clients/acme`, `/clients/acme/`) into names; `[]` = top level. */
export function splitFolderPath(path: string): string[] {
  return path
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Finds a folder by path in a tree; null if any segment is missing. */
export function findFolderByPath(tree: FolderNode[], path: string): FolderNode | null {
  let level = tree;
  let found: FolderNode | null = null;
  for (const name of splitFolderPath(path)) {
    found = level.find((f) => f.name === name) ?? null;
    if (!found) return null;
    level = found.children;
  }
  return found;
}

/**
 * Resolves a folder reference of a doc list tree (CLI, MCP): a path (`clients/acme`), or the id of any
 * folder in the tree (folders shared with you sit at the top level and may share a name with one of
 * yours). `ambiguous`: several folders match a path segment (name them by id instead).
 */
export function resolveFolderRef(
  tree: FolderNode[],
  ref: string,
): { folder: FolderNode } | { ambiguous: FolderNode[] } | null {
  let level = tree;
  let found: FolderNode | null = null;
  const names = splitFolderPath(ref);
  for (const [i, name] of names.entries()) {
    const matches = level.filter((f) => f.name === name);
    if (matches.length > 1 && i === names.length - 1) return { ambiguous: matches };
    // In the middle of a path: the first match that has the rest (else ambiguous).
    if (matches.length > 1) {
      const rest = names.slice(i + 1).join("/");
      const hits = matches.flatMap((m) => {
        const r = resolveFolderRef(m.children, rest);
        return r && "folder" in r ? [r.folder] : [];
      });
      if (hits.length === 1) return { folder: hits[0]! };
      if (hits.length > 1) return { ambiguous: hits };
      found = null;
      break;
    }
    found = matches[0] ?? null;
    if (!found) break;
    level = found.children;
  }
  if (found) return { folder: found };
  const id = ref.trim();
  const byId = (list: FolderNode[]): FolderNode | null => {
    for (const f of list) {
      if (f.id === id) return f;
      const hit = byId(f.children);
      if (hit) return hit;
    }
    return null;
  };
  const hit = names.length === 1 ? byId(tree) : null;
  return hit ? { folder: hit } : null;
}

// ── Shared folders: account memberships of a folder ──
//
// A folder stays personal (its creator is its only owner, nothing is stored) until it is shared. The first
// grant or invite records the creator as owner, then the grant. Roles inherit down the folder tree: a
// member's role on a folder is the highest of its grant there and its grants on every ancestor. A shared
// folder always keeps at least one owner (409 `last-owner`). Login-only: 404 while login is off.

/** Roles on a folder: same names and ranking as `DocRole` (`DOC_ROLE_RANK`). */
export const folderRoleSchema = docRoleSchema;
export type FolderRole = DocRole;

/** A folder as named in a sharing response (only folders the caller has a role on are named). */
export interface FolderRef {
  id: string;
  name: string;
}

/** One account with a role on the folder, directly or through an ancestor. */
export interface FolderMember {
  user: AccountRef & {
    /** Owners of the folder the shown grant is on only. */
    email?: string | null;
    /** With `email`: whether the provider verified that address. */
    emailVerified?: boolean;
  };
  /** Effective role: the highest of `direct` and `inherited`. */
  role: FolderRole;
  /** The grant stored on this folder; null when the role comes only from an ancestor. */
  direct: FolderRole | null;
  /** The highest role from an ancestor folder; null when none. */
  inherited: FolderRole | null;
  /**
   * The ancestor `inherited` comes from (the nearest one granting it), when the caller has a role on it;
   * null otherwise (also when `inherited` is null).
   */
  inheritedFrom: FolderRef | null;
  /** Who stored `direct` (null without a direct grant, or when that account is gone). */
  grantedBy: AccountRef | null;
  /** When `direct` was stored; null without a direct grant. */
  createdAt: string | null;
}

/** A pending folder grant to an email; applied at that person's next login with that verified email. */
export interface FolderInvite {
  /** Lower-cased. */
  email: string;
  role: FolderRole;
  grantedBy: AccountRef | null;
  createdAt: string;
}

/**
 * GET /api/folders/:id/members (any account with a role on the folder) → `FolderMembersResponse`.
 * Everyone else gets 404 `not-found` (the folder's existence is not revealed).
 */
export interface FolderMembersResponse {
  folder: FolderRef & { parentId: string | null };
  /** The caller's own effective role. */
  role: FolderRole;
  /** False while the folder and all its ancestors are personal (no grants stored). */
  shared: boolean;
  /** Owners first, then editors, viewers; within a role by grant time. */
  members: FolderMember[];
  /** Owners only; empty for everyone else. */
  invites: FolderInvite[];
}

/**
 * PUT /api/folders/:id/members (owner of the folder, directly or inherited) → `FolderGrantResponse`.
 * Exactly one of `email` / `userId` (as `grantSchema` for docs):
 * - `email` of an account with that verified email: grants (or changes) its role at once.
 * - `email` without such an account: creates or updates a pending invite.
 * - `userId`: an account that already has a role on the folder (changing its grant here). Any other
 *   id → 404 `not-found`.
 * A grant never lowers an inherited role (the effective role is the highest). 409 `last-owner` when the
 * change would leave the folder without an owner.
 */
export const folderGrantSchema = grantSchema;
export type FolderGrantRequest = GrantRequest;

export type FolderGrantResponse =
  | { ok: true; status: "granted"; member: FolderMember }
  | { ok: true; status: "invited"; invite: FolderInvite };

/**
 * DELETE /api/folders/:id/members/:userId (owner; or the member themself = leave) → `OkResponse`.
 *   Removes the grant stored on this folder (inherited roles stay; leave the ancestor for those).
 *   404 `not-found` without a grant here, 409 `last-owner` when it would remove the last owner.
 * DELETE /api/folders/:id/invites/:email (owner) → `OkResponse`.
 */

// ── Folder workspaces: common contents, folder roles on docs, folder links ──
//
// A shared folder and everything below it form a workspace (`FolderNode.workspaceId` = the topmost shared
// folder). Docs filed in a workspace folder are filed for everyone with a role there: a "placement"
// records the folder, the doc and the account that filed it (the contributor). Personal folders keep
// per-account filing as before.
//
// Roles on the folder's contents (inherited by every descendant):
// - viewer: browse, open and comment on the docs filed there.
// - editor: also edit those docs (new versions, title, description), upload new docs into the folder,
//   create and rename subfolders, and move docs and subfolders within the workspace.
// - owner: also share (members, invites, links), move docs or folders out of the workspace, delete
//   folders and remove docs from them. Co-owners have the creator's rights; a workspace keeps an owner.
//   Moving a subfolder out of the workspace (to the top level, a personal folder or another workspace)
//   needs the owner role on the workspace root: owning only the subfolder or its parent is not enough.
//
// A doc's effective role for a caller = the highest of the caller's own rights on the doc and, for every
// placement the caller can reach, min(the caller's folder role there, the contributor's own rights on the
// doc now). A contributor's rights are their doc grant (owner, editor, viewer, a `token` grant from the
// edit link) or, for a doc in `link` mode, viewer (with a password: only while they opened it under the
// current password). Losing those rights (grant removed, password changed, doc restricted) lowers what
// the placement gives at once. Folder roles never grant doc sharing, link mode or transfer (those need a
// doc owner account), never reveal the edit token, and do not let anyone register webhooks.
//
// Folder links (viewer or editor, never owner) open the folder's subtree without login: browse it with
// GET /api/folders/:id/contents and open, comment on and (editor links) edit its docs, presenting the
// link in `HEADERS.folderAccess`, `?access=` (access tokens only) or the cookie set by
// POST /api/folder-links/access. Uploading and organising need a login (a logged-in caller's link role
// counts like a grant for that, but never makes them a member). Links are revocable and rotatable;
// a revoked link stops working everywhere at once.

/** A workspace folder a doc is filed in (as the caller sees it). */
export interface DocPlacement {
  folderId: string;
  /** The account that filed the doc there (whose rights the placement passes on); null when gone. */
  addedBy: AccountRef | null;
  addedAt: string;
  /** What this placement gives the caller: min(folder role, contributor's rights); null = nothing. */
  role: DocRole | null;
}

/** Roles a folder link can carry. */
export const folderLinkRoleSchema = z.enum(["viewer", "editor"]);
export type FolderLinkRole = z.infer<typeof folderLinkRoleSchema>;

/** A folder link, as its owners see it. */
export interface FolderLink {
  id: string;
  role: FolderLinkRole;
  /** The link token (`sdf_…`). Secret: anyone holding it has `role` on the folder's subtree. */
  token: string;
  /** `${PUBLIC_URL}/f/<folderId>#<token>`: the token stays in the fragment (never sent to the server). */
  url: string;
  createdBy: AccountRef | null;
  createdAt: string;
}

/**
 * GET /api/folders/:id/links (owner) → `FolderLinksResponse` (others: 403; no role: 404).
 * PUT /api/folders/:id/links (owner) `{ role }` → `FolderLink`: creates the link of that role, or
 *   rotates it (a new token; the old one stops working). Shares a personal folder first.
 * DELETE /api/folders/:id/links/:role (owner) → `OkResponse`: revokes it (404 when there is none).
 * Revoking or rotating closes live connections that came through folders and invalidates every access
 * token and cookie made from the old link.
 */
export interface FolderLinksResponse {
  links: FolderLink[];
}

export const createFolderLinkSchema = z.object({ role: folderLinkRoleSchema });
export type CreateFolderLinkRequest = z.infer<typeof createFolderLinkSchema>;

/** POST /api/folder-links/access `{ token }` (no auth) → `FolderLinkAccessResponse` + an HttpOnly cookie. */
export const folderLinkAccessSchema = z.object({ token: z.string().min(1).max(200) });
export type FolderLinkAccessRequest = z.infer<typeof folderLinkAccessSchema>;

export interface FolderLinkAccessResponse {
  ok: true;
  /**
   * Folder access token (`fa1.…`, expires): send it in `HEADERS.folderAccess` or as `?access=` (WebSocket
   * URLs, raw links). The response also sets the cookie `sd_folder_<folderId>_<role>` with it.
   */
  accessToken: string;
  expiresAt: string;
  folder: FolderRef & { parentId: string | null };
  role: FolderLinkRole;
}

/** A doc filed in a folder, as GET /api/folders/:id/contents lists it. */
export interface FolderDocItem {
  id: string;
  url: string;
  /** Empty when `unavailable`. */
  title: string;
  /** The caller's effective role on the doc; null when `unavailable`. */
  role: DocRole | null;
  linkMode: LinkMode;
  version: number;
  lastActivity: DocActivity;
  openThreads: number;
  addedBy: AccountRef | null;
  addedAt: string;
  /** See `DocListItem.unavailable`. */
  unavailable?: true;
}

/**
 * GET /api/folders/:id/contents → `FolderContentsResponse`: for members (login) and folder link holders
 * (`HEADERS.folderAccess`, the folder cookie). Everyone else: 404 (401 `login-required` is never sent, so
 * a folder's existence is not revealed). Works for personal folders too (their owner only: docs filed
 * there by the owner).
 */
export interface FolderContentsResponse {
  folder: FolderRef & { parentId: string | null; workspaceId: string | null; shared: boolean };
  /** The caller's effective role on the folder. */
  role: FolderRole;
  /** `link`: only a folder link gives the role (no membership). */
  via: "member" | "link";
  /** Ancestors the caller has a role on, topmost first (breadcrumbs), the folder itself excluded. */
  path: FolderRef[];
  /** Direct subfolders, by name (no grandchildren: fetch their contents). */
  folders: FolderNode[];
  /** Newest activity first. */
  docs: FolderDocItem[];
}

/**
 * PUT /api/folders/:id/docs/:docId (editor of the folder, logged in) `{ from? }` → `FolderDocItem`.
 * - Without `from`: files (adds) the doc you can open yourself, contributing your own rights (409
 *   `no-own-access` when you only reach it through folders); your personal filing of it is moved here.
 * - `from` in the same workspace: moves that placement (its contributor stays). Needs editor on both.
 * - `from` elsewhere: moving out of `from`'s workspace needs owner there; the doc is filed here with
 *   your own rights.
 * DELETE /api/folders/:id/docs/:docId (owner of the folder) → `OkResponse`. Filing a doc never lets its
 *   contributor take it out again: removing and moving out of the workspace are owner rights (the
 *   contributor keeps their own rights on the doc itself, e.g. a doc owner can still delete or share it).
 * PATCH /api/me/docs/:id `{ folderId, fromFolderId? }` does the same through the doc list.
 */
export const placeDocSchema = z.object({ from: z.string().min(1).max(64).optional() });
export type PlaceDocRequest = z.infer<typeof placeDocSchema>;

/** Error codes of folder workspaces (in `ApiError.error`). */
export const FOLDER_ERROR_CODES = {
  /** 409: filing or moving out needs your own access to the doc (not only through a folder). */
  noOwnAccess: "no-own-access",
} as const;

// ── Avatars ──
// GET /api/users/:id/avatar (no auth) → the cached image (image/png|jpeg|webp|gif), 404 when none.
