/**
 * The MCP tools: the CLI's server operations (except login, logout, config, tokens and `list --local`)
 * with the CLI's `--json` results and error codes. Each tool calls the REST routes in process (api.ts),
 * so the permissions are the REST API's. Results carry the JSON as `structuredContent` and as text.
 */
import { randomBytes } from "node:crypto";
import type { CallToolResult, McpServer, ServerContext } from "@modelcontextprotocol/server";
import { CLIENT_INFO_META_KEY } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  DRAW_UNITS,
  HEADERS,
  LIMITS,
  WEBHOOK_TOKEN_RE,
  docRoleSchema,
  editUrlFor,
  expiresInSchema,
  folderNameSchema,
  resolveFolderRef,
  grantSchema,
  normalizeText,
  splitFolderPath,
  webhookEventSchema,
  type Author,
  type CheckResponse,
  type Comment,
  type CommentListResponse,
  type CreateCommentRequest,
  type DocAccessRequest,
  type DocListItem,
  type DocListResponse,
  type DocMembersResponse,
  type DocMeta,
  type DocRole,
  type DocSource,
  type FolderContentsResponse,
  type FolderGrantResponse,
  type FolderLink,
  type FolderLinksResponse,
  type FolderMember,
  type FolderMembersResponse,
  type FolderNode,
  type FolderRole,
  type FolderTreeResponse,
  type GrantResponse,
  type ImportDocsResponse,
  type Me,
  type UploadReceipt,
  type UploadRequest,
} from "@sharedoc/shared";
import {
  api,
  docPath,
  editHeaders,
  fail,
  folderHeaders,
  invalidRequest,
  looksLikeFolderLink,
  parseDocRef,
  parseFolderLink,
  redactFolderLink,
  pathId,
  requireAccount,
  resolveDoc,
  ToolFailure,
  withAccess,
  type Caller,
  type DocTarget,
  type FolderLinkRef,
  type ToolErrorBody,
} from "./api.ts";

// ─── results ───

type Json = Record<string, unknown>;

function ok(value: object): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
    structuredContent: value as Json,
  };
}

function errorResult(body: ToolErrorBody): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(body, null, 2) }],
    structuredContent: body as Json,
    isError: true,
  };
}

/** Runs a tool body; a `ToolFailure` becomes the REST error envelope as a tool error. */
async function run(body: () => Promise<object>): Promise<CallToolResult> {
  try {
    return ok(await body());
  } catch (err) {
    if (err instanceof ToolFailure) return errorResult(err.body);
    if ((err as Error)?.name === "AbortError")
      return errorResult({
        ok: false,
        status: 499,
        error: "cancelled",
        message: "The request was cancelled",
      });
    // never echo arguments (they may hold secrets); the message of an internal error is generic
    console.error("[sharedoc] MCP tool failed:", (err as Error)?.message ?? err);
    return errorResult({ ok: false, status: 500, error: "internal", message: "Internal server error" });
  }
}

// ─── shared argument schemas ───

const docArg = z
  .string()
  .min(1)
  .max(2000)
  .describe(
    "The doc: its id, its URL (…/d/<id>) or its edit link (…/d/<id>/edit#sde_…, which carries the edit token)",
  );
const editTokenArg = z
  .string()
  .max(200)
  .optional()
  .describe(
    "The doc's edit token (sde_…), if not given as an edit link in doc. Grants owner rights on docs without an owner, editor rights otherwise",
  );
const passwordArg = z
  .string()
  .max(LIMITS.maxPasswordLength)
  .optional()
  .describe(
    "The doc's password, when it is password-protected (exchanged for a short-lived access token, never stored)",
  );
const nameArg = z
  .string()
  .max(LIMITS.maxNameLength)
  .optional()
  .describe(
    'Your display name as a commenter: the product you are (Claude, Codex, ChatGPT, Gemini, Antigravity, Grok, Copilot or Cursor; a suffix is fine, e.g. "Claude (reviewer)"), so the viewer shows its logo as your avatar. Default: your MCP client\'s name, else "Agent". Keep it the same across calls',
  );
const authorIdArg = z
  .string()
  .regex(/^[A-Za-z0-9_-]{8,64}$/)
  .optional()
  .describe(
    "Your stable commenter id (8-64 letters, digits, - or _). Pass the authorId a previous result returned so reactions toggle and your comments stay yours; omitted, one is generated and returned",
  );
const filesArg = z
  .array(
    z.object({
      path: z.string().min(1).max(200).describe("File path, e.g. index.html, notes/api.md or report.pdf"),
      content: z.string().describe("HTML or Markdown as text; a PDF base64-encoded (with encoding: base64)"),
      encoding: z.literal("base64").optional().describe("Only for a .pdf: its content is base64"),
    }),
  )
  .min(1)
  .max(LIMITS.maxPages)
  .describe(
    "The pages: .html/.htm/.md/.markdown text, or exactly one .pdf (base64). Entry page: index.html, else index.md, else the only file. Inline images as data: URIs",
  );

const folderLinkArg = z
  .string()
  .max(400)
  .optional()
  .describe(
    "A shared folder's link (…/f/<id>#sdf_…, or its sdf_… token) that opens this doc: read and comment (viewer link), also edit (editor link), without login. A secret: only for this server, never shown back",
  );

const DOC_ARGS = { doc: docArg, editToken: editTokenArg, password: passwordArg };
/** Reading and commenting: also through a folder link. */
const OPEN_ARGS = { ...DOC_ARGS, folderLink: folderLinkArg };

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

// ─── helpers ───

function author(
  server: McpServer,
  ctx: ServerContext,
  args: { name?: string | undefined; authorId?: string | undefined },
): Author {
  const envelope = (ctx.mcpReq.envelope ?? {}) as Record<string, unknown>;
  const fromEnvelope = (envelope[CLIENT_INFO_META_KEY] as { name?: unknown } | undefined)?.name;
  const fromInit = server.server.getClientVersion()?.name;
  const candidates = [
    args.name,
    typeof fromEnvelope === "string" ? fromEnvelope : undefined,
    fromInit,
    "Agent",
  ];
  let name = "Agent";
  for (const c of candidates) {
    const n = c?.trim().slice(0, LIMITS.maxNameLength).trim();
    if (n) {
      name = n;
      break;
    }
  }
  return { name, kind: "agent", id: args.authorId ?? `mcp-${randomBytes(12).toString("hex")}` };
}

function checkComment(body: string): string {
  if (!body.trim()) throw invalidRequest("comment body is empty");
  if (body.length > LIMITS.maxCommentLength)
    throw invalidRequest(`comment body is longer than ${LIMITS.maxCommentLength} characters`);
  return body;
}

async function folderTree(caller: Caller): Promise<FolderNode[]> {
  const res = await api<FolderTreeResponse>(caller, "GET", "/api/me/folders");
  return Array.isArray(res?.folders) ? res.folders : [];
}

function folderPaths(tree: FolderNode[], prefix = "", map = new Map<string, string>()): Map<string, string> {
  for (const f of tree) {
    const path = prefix ? `${prefix}/${f.name}` : f.name;
    map.set(f.id, path);
    folderPaths(f.children ?? [], path, map);
  }
  return map;
}

const cleanFolderPath = (path: string): string => splitFolderPath(path).join("/") || "/";

function ambiguousFolders(ref: string, hits: FolderNode[], paths: Map<string, string>): ToolFailure {
  return fail(
    409,
    "ambiguous",
    `${cleanFolderPath(ref)} names several folders: ${hits.map((f) => `${paths.get(f.id) ?? f.name} [${f.id}]`).join(", ")}`,
    "name the folder by its id instead",
  );
}

/** A folder of the caller's tree by path (a/b) or id; `/` is the top level (null). */
function findFolder(tree: FolderNode[], path: string): FolderNode | null {
  if (!splitFolderPath(path).length) return null;
  const r = resolveFolderRef(tree, path);
  if (r && "ambiguous" in r) throw ambiguousFolders(path, r.ambiguous, folderPaths(tree));
  if (!r)
    throw fail(
      404,
      "not-found",
      `no folder ${cleanFolderPath(path)} in your doc list`,
      "see your folders with the folders tool (action list; paths or ids); create one with action create",
    );
  return r.folder;
}

const FOLDER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** A located folder: the node (with role and workspaceId), how to name it in results (never a token). */
interface LocatedFolder {
  node: FolderNode;
  label: string;
}

/**
 * Folder references of one tool call: the caller's tree (logged in) and, with a folder link, the linked
 * folder's subtree, reached through GET /api/folders/:id/contents (also for logged-in link holders,
 * whose tree does not hold it). A folder link goes only to this server (`parseFolderLink`), travels only
 * in the folder access header and never appears in a result or message.
 */
function folderScope(caller: Caller, folderLink: string | undefined) {
  let link: FolderLinkRef | null =
    folderLink !== undefined ? parseFolderLink(caller.publicUrl, folderLink) : null;
  let tree: Promise<FolderNode[]> | null = null;
  const contentsCache = new Map<string, Promise<FolderContentsResponse | null>>();

  const headers = (): Record<string, string> => folderHeaders(link?.token);
  const getTree = (): Promise<FolderNode[]> =>
    (tree ??= caller.principal ? folderTree(caller) : Promise.resolve([]));
  /** A folder's contents as the caller (login, folder link) sees them; null when it is out of reach. */
  const contents = (id: string): Promise<FolderContentsResponse | null> => {
    if (!FOLDER_ID_RE.test(id)) return Promise.resolve(null);
    let p = contentsCache.get(id);
    if (!p) {
      p = api<FolderContentsResponse>(caller, "GET", `/api/folders/${id}/contents`, {
        headers: headers(),
      }).catch((err) => {
        if (err instanceof ToolFailure && err.body.status === 404) return null;
        throw err;
      });
      contentsCache.set(id, p);
    }
    return p;
  };
  const nodeOf = (c: FolderContentsResponse): FolderNode => ({
    id: c.folder.id,
    name: c.folder.name,
    parentId: c.folder.parentId,
    docCount: c.docs.length,
    shared: c.folder.shared,
    role: c.role,
    workspaceId: c.folder.workspaceId,
    children: c.folders,
  });
  /** Adopts a folder link given as the folder itself (one link per call). */
  const adopt = (ref: FolderLinkRef): void => {
    if (link && link.token !== ref.token)
      throw invalidRequest("two different folder links were given; pass one");
    link = ref;
  };
  const byId = (list: FolderNode[], id: string): FolderNode | null => {
    for (const f of list) {
      if (f.id === id) return f;
      const hit = byId(f.children ?? [], id);
      if (hit) return hit;
    }
    return null;
  };

  type Cursor = { node: FolderNode; fromTree: boolean; names: string[] };
  /** The first segment: a top-level folder of the tree, a folder id, or the linked folder (name or id). */
  const start = async (first: string, ref: string): Promise<Cursor | null> => {
    const t = await getTree();
    const top = t.filter((f) => f.name === first);
    if (top.length > 1) throw ambiguousFolders(ref, top, folderPaths(t));
    if (top[0]) return { node: top[0], fromTree: true, names: [top[0].name] };
    const inTree = byId(t, first);
    if (inTree) return { node: inTree, fromTree: true, names: [inTree.name] };
    if (link?.folderId) {
      const root = await contents(link.folderId);
      if (root && (first === root.folder.id || first === root.folder.name))
        return { node: nodeOf(root), fromTree: false, names: [root.folder.name] };
    }
    const c = await contents(first);
    return c ? { node: nodeOf(c), fromTree: false, names: [c.folder.name] } : null;
  };
  /** Follows `names` as far as they exist; ambiguous names fail. */
  const walk = async (ref: string): Promise<{ at: Cursor | null; matched: number }> => {
    const names = splitFolderPath(ref);
    let at = await start(names[0]!, ref);
    if (!at) return { at: null, matched: 0 };
    let i = 1;
    for (; i < names.length; i++) {
      const kids: FolderNode[] = at.fromTree
        ? (at.node.children ?? [])
        : ((await contents(at.node.id))?.folders ?? []);
      const hits: FolderNode[] = kids.filter((f) => f.name === names[i]);
      if (hits.length > 1) throw ambiguousFolders(ref, hits, new Map());
      if (!hits[0]) break;
      at = { node: hits[0], fromTree: at.fromTree, names: [...at.names, hits[0].name] };
    }
    if (!at.fromTree) {
      // A subfolder listed by its parent's contents: fetch its own (role, workspace, reachability).
      const own = await contents(at.node.id);
      if (!own) throw fail(404, "not-found", `no access to folder ${at.names.join("/")}`);
      at = { ...at, node: nodeOf(own) };
    }
    return { at, matched: i };
  };

  return {
    get link() {
      return link;
    },
    headers,
    tree: getTree,
    contents,
    nodeOf,
    walk,
    /** The node of a folder id: the tree's, else its contents (null when out of reach). */
    async byId(id: string): Promise<FolderNode | null> {
      const hit = byId(await getTree(), id);
      if (hit) return hit;
      const c = await contents(id);
      return c ? nodeOf(c) : null;
    },
    /**
     * A folder by path or id of the caller's tree, a folder link (…/f/<id>#sdf_…), or (beyond the tree)
     * a folder id the caller reaches or a path starting with the linked folder's name or id. `/` (or
     * empty) is the top level: null.
     */
    async locate(ref: string): Promise<LocatedFolder | null> {
      if (looksLikeFolderLink(ref)) {
        const l = parseFolderLink(caller.publicUrl, ref);
        if (!l.folderId)
          throw invalidRequest("a bare folder link token does not say which folder: pass the whole link");
        adopt(l);
        const c = await contents(l.folderId);
        if (!c)
          throw fail(
            404,
            "not-found",
            `the folder link ${redactFolderLink(ref)} does not work (revoked, replaced or unknown)`,
            "ask an owner of the folder for the current link",
          );
        return { node: nodeOf(c), label: c.folder.name };
      }
      if (!splitFolderPath(ref).length) return null;
      const t = await getTree();
      const r = resolveFolderRef(t, ref);
      if (r && "ambiguous" in r) throw ambiguousFolders(ref, r.ambiguous, folderPaths(t));
      if (r) return { node: r.folder, label: cleanFolderPath(ref) };
      const { at, matched } = await walk(ref);
      if (at && matched === splitFolderPath(ref).length) return { node: at.node, label: at.names.join("/") };
      throw fail(
        404,
        "not-found",
        `no folder ${cleanFolderPath(ref)} in your doc list${link ? " or the linked folder" : ""}`,
        caller.principal
          ? "see your folders with the folders tool (action list; paths or ids); a folder reached through a folder link: pass folderLink and name it by id or by a path starting with the linked folder's name"
          : "log in for your own folders; with folderLink, name a folder by id or by a path starting with the linked folder's name",
      );
    },
  };
}

function parseFolderName(name: string): string {
  const r = folderNameSchema.safeParse(name);
  if (!r.success) throw invalidRequest(`invalid folder name "${name}": ${r.error.issues[0]?.message}`);
  return r.data;
}

function checkSettings(args: {
  title?: string | undefined;
  description?: string | undefined;
  password?: string | undefined;
  expiresIn?: string | undefined;
}): void {
  if (args.expiresIn !== undefined && !expiresInSchema.safeParse(args.expiresIn).success)
    throw invalidRequest(`invalid expiresIn ${args.expiresIn}: use e.g. 30m, 12h, 7d, 2w or never`);
  if (
    args.password !== undefined &&
    (args.password.length < LIMITS.minPasswordLength || args.password.length > LIMITS.maxPasswordLength)
  )
    throw invalidRequest(
      `password must be ${LIMITS.minPasswordLength}-${LIMITS.maxPasswordLength} characters`,
    );
  if (args.title !== undefined && args.title.length > LIMITS.maxTitleLength)
    throw invalidRequest(`title is longer than ${LIMITS.maxTitleLength} characters`);
  if (args.description !== undefined && args.description.length > LIMITS.maxDescriptionLength)
    throw invalidRequest(`description is longer than ${LIMITS.maxDescriptionLength} characters`);
}

/** POST /api/check before a step that changes the doc, so an invalid upload changes nothing. */
async function serverCheck(caller: Caller, files: UploadRequest["files"]): Promise<void> {
  let res: CheckResponse;
  try {
    res = await api<CheckResponse>(caller, "POST", "/api/check", { body: { files } });
  } catch (err) {
    if (err instanceof ToolFailure && err.body.issues)
      res = { ok: false, issues: err.body.issues } as CheckResponse;
    else throw err;
  }
  if (res.ok) return;
  const issues = res.issues ?? [];
  const tooLarge = issues.some((i) => i.code === "too-large" || i.code === "too-many-pages");
  throw new ToolFailure({
    ok: false,
    status: tooLarge ? 413 : 422,
    error: tooLarge ? "too-large" : "policy-violation",
    message: `the upload is not valid (${issues.length} issue${issues.length === 1 ? "" : "s"}, checked by the server); nothing was changed`,
    issues,
  });
}

type UploadStep = "link-mode" | "upload" | "folder";

function partialFailure(
  err: unknown,
  info: { id: string; completed: UploadStep[]; failed: UploadStep; message: string; receipt?: UploadReceipt },
): ToolFailure {
  const base: ToolErrorBody =
    err instanceof ToolFailure
      ? err.body
      : { ok: false, status: 500, error: "internal", message: (err as Error)?.message ?? String(err) };
  const { editToken: _secret, ...receipt } = info.receipt ?? ({} as Partial<UploadReceipt>);
  return new ToolFailure({
    ...base,
    message: `${info.message}: ${base.message}`,
    id: info.id,
    completed: info.completed,
    failed: info.failed,
    ...(info.receipt ? { receipt } : {}),
  });
}

/** Region in percent of the element's box → anchor units (1/DRAW_UNITS of the box), as the CLI. */
function region(r: { x: number; y: number; w: number; h: number }): {
  x: number;
  y: number;
  w: number;
  h: number;
} {
  const usage =
    "region is a rectangle in percent of the selector element's box: x and y its left and top edge, w and h its width and height";
  const [x, y, w, h] = [r.x, r.y, r.w, r.h].map((p) => Math.round((p / 100) * DRAW_UNITS)) as [
    number,
    number,
    number,
    number,
  ];
  if (x < 0 || y < 0) throw invalidRequest(`${usage}; x and y cannot be negative`);
  if (w < 1 || h < 1) throw invalidRequest(`${usage}; width and height must be greater than 0`);
  if (x + w > DRAW_UNITS || y + h > DRAW_UNITS)
    throw invalidRequest(`${usage}; the region must lie within the element (x + w and y + h at most 100)`);
  return { x, y, w, h };
}

/** Text a download returns inline, in total, without `path`. */
const DOWNLOAD_INLINE_BYTES = 512 * 1024;
/** One file returned with `path` (a PDF base64: up to 4/3 of its size). */
const DOWNLOAD_FILE_BYTES = Math.ceil(LIMITS.maxPdfBytes / 3) * 4;

// ─── share helpers (as the CLI) ───

const isEmail = (who: string): boolean => who.includes("@");
const sameEmail = (a: string | null | undefined, b: string): boolean =>
  !!a && a.trim().toLowerCase() === b.trim().toLowerCase();

function ambiguous(who: string, candidates: string[]): ToolFailure {
  return fail(
    409,
    "ambiguous",
    `${who} matches ${candidates.length} people: ${candidates.join(", ")}`,
    "pass the user id instead of the email (share action list or requests shows them)",
  );
}

function findRequest(res: DocMembersResponse, who: string): DocAccessRequest {
  const listHint =
    "see pending requests and their user ids with the share tool, action requests (owners only)";
  if (!isEmail(who)) {
    const r = res.requests.find((x) => x.user.id === who);
    if (!r) throw fail(404, "not-found", `no pending access request from user ${who}`, listHint);
    return r;
  }
  const matches = res.requests.filter((x) => sameEmail(x.user.email, who));
  const verified = matches.filter((x) => x.user.emailVerified);
  if (verified.length === 1) return verified[0]!;
  if (verified.length > 1)
    throw ambiguous(
      who,
      verified.map((x) => `${x.user.name} [${x.user.id}]`),
    );
  if (matches.length)
    throw fail(
      409,
      "email-not-verified",
      `no pending access request from a verified ${who}: the request(s) showing it come from accounts whose email is not verified (${matches.map((x) => `${x.user.name} [${x.user.id}]`).join(", ")})`,
      "an unverified email can be shown by anyone; if you know who it is, pass the user id",
    );
  throw fail(404, "not-found", `no pending access request from ${who}`, listHint);
}

// ─── registration ───

export function registerTools(server: McpServer, caller: Caller): void {
  const doc = (args: {
    doc: string;
    editToken?: string | undefined;
    password?: string | undefined;
    folderLink?: string | undefined;
  }): DocTarget => resolveDoc(caller, args);

  // ── publish ──

  server.registerTool(
    "check_doc",
    {
      title: "Check a document",
      description:
        "Dry run of upload_doc: validates the pages against the server's content rules and limits and publishes nothing. ok:false lists issues {path,line,code,message} to fix.",
      inputSchema: z.object({ files: filesArg }),
      annotations: READ,
    },
    ({ files }) =>
      run(async () => {
        try {
          return await api<CheckResponse>(caller, "POST", "/api/check", { body: { files } });
        } catch (err) {
          if (err instanceof ToolFailure && err.body.issues)
            return {
              ok: false,
              issues: err.body.issues,
              pages: [],
              totalBytes: 0,
              limits: {
                maxTotalBytes: LIMITS.maxTotalBytes,
                maxPages: LIMITS.maxPages,
                maxPdfBytes: LIMITS.maxPdfBytes,
                maxPdfPages: LIMITS.maxPdfPages,
              },
            };
          throw err;
        }
      }),
  );

  server.registerTool(
    "upload_doc",
    {
      title: "Publish a document",
      description:
        "Publishes HTML/Markdown pages or one PDF as a share link, or with doc uploads a new version of that doc (same link; comments re-anchor). Give the user url; editUrl is the private edit link (owner rights on a doc without an owner, editor rights otherwise): for the user only. Settings given with a new version apply atomically with it.",
      inputSchema: z.object({
        files: filesArg,
        doc: docArg
          .optional()
          .describe("Upload a new version of this doc (id, URL or edit link) instead of creating a new one"),
        editToken: editTokenArg,
        title: z
          .string()
          .max(LIMITS.maxTitleLength)
          .optional()
          .describe("Title (default: the page's <title> or first heading)"),
        description: z.string().max(LIMITS.maxDescriptionLength).optional(),
        password: z
          .string()
          .max(LIMITS.maxPasswordLength)
          .optional()
          .describe(
            `Require this password to view (${LIMITS.minPasswordLength}-${LIMITS.maxPasswordLength} characters)`,
          ),
        expiresIn: z.string().max(10).optional().describe("Auto-delete after 30m, 12h, 7d, 2w … or never"),
        folder: z
          .string()
          .max(1000)
          .optional()
          .describe(
            "Logged in: file the doc in this folder of your doc list (a/b/c or a folder id; / for the top level), or in a folder an editor folder link opens (the link itself, or with folderLink: a folder id or a path starting with the linked folder's name). A shared folder (editor role) files it for everyone there; a new doc there is restricted unless link or password is given, and stays yours",
          ),
        folderLink: folderLinkArg.describe(
          "A shared folder's link (…/f/<id>#sdf_…, or its sdf_… token): with doc, an editor link updates a doc filed there without login; with folder (logged in), it reaches the linked folder and its subfolders. A secret: only for this server, never shown back",
        ),
        restricted: z
          .boolean()
          .optional()
          .describe("Logged in: only people added with the share tool (and the edit link) can open the doc"),
        link: z
          .boolean()
          .optional()
          .describe(
            "New doc in a shared folder: anyone with the doc's link can open it (default there: restricted)",
          ),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    (args) =>
      run(async () => {
        checkSettings(args);
        if (args.restricted && args.password !== undefined)
          throw invalidRequest(
            "restricted and password cannot be combined (restricted docs have no password)",
          );
        if (args.restricted && args.link) throw invalidRequest("restricted and link cannot be combined");
        const scope = folderScope(caller, args.folderLink);
        const target =
          args.doc !== undefined
            ? doc({ doc: args.doc, editToken: args.editToken, folderLink: args.folderLink })
            : null;
        if (!target && args.editToken !== undefined)
          throw invalidRequest("editToken needs doc (the doc to upload a new version of)");
        const headers = target ? editHeaders(caller, target, true) : {};
        if (args.folder !== undefined || args.restricted) requireAccount(caller);
        const located = args.folder !== undefined ? await scope.locate(args.folder) : undefined;
        const folder = located === undefined ? undefined : (located?.node ?? null);
        const folderPath = located === undefined ? undefined : (located?.label ?? "/");
        const folderH = scope.headers();

        const body: UploadRequest = { files: args.files };
        if (args.title !== undefined) body.title = args.title;
        if (args.description !== undefined) body.description = args.description;
        if (args.password !== undefined) body.password = args.password;
        if (args.expiresIn !== undefined) body.expiresIn = args.expiresIn;

        let receipt: UploadReceipt;
        if (target) {
          let restrictedNow = false;
          try {
            if (args.restricted) {
              await serverCheck(caller, args.files);
              await api(caller, "PATCH", docPath(target.id), { body: { linkMode: "restricted" }, headers });
              restrictedNow = true;
            }
            receipt = await api<UploadReceipt>(caller, "PUT", docPath(target.id), { body, headers });
          } catch (err) {
            if (restrictedNow)
              throw partialFailure(err, {
                id: target.id,
                completed: ["link-mode"],
                failed: "upload",
                message: `doc ${target.id} is now restricted (link mode changed, any password removed), but uploading the new version failed`,
              });
            throw err;
          }
          if (folder !== undefined) {
            try {
              await api(caller, "PATCH", `/api/me/docs/${encodeURIComponent(target.id)}`, {
                body: { folderId: folder?.id ?? null },
                headers: folderH,
              });
            } catch (err) {
              throw partialFailure(err, {
                id: receipt.id,
                completed: args.restricted ? ["link-mode", "upload"] : ["upload"],
                failed: "folder",
                message: `${args.restricted ? `doc ${receipt.id} is now restricted and ` : ""}${receipt.action === "unchanged" ? `the upload left doc ${receipt.id} unchanged at` : `doc ${receipt.id} was updated to`} v${receipt.version} (${receipt.url}), but filing it into ${folderPath} failed`,
                receipt,
              });
            }
          }
          if (!receipt.editUrl && target.editToken)
            receipt.editUrl = editUrlFor(receipt.url, target.editToken);
        } else {
          if (folder) body.folderId = folder.id;
          if (args.restricted) body.linkMode = "restricted";
          else if (args.link) body.linkMode = "link";
          try {
            receipt = await api<UploadReceipt>(caller, "POST", "/api/docs", { body, headers: folderH });
          } catch (err) {
            if (err instanceof ToolFailure && err.body.error === "login-required" && !caller.principal)
              throw new ToolFailure({
                ...err.body,
                message:
                  "this server requires a login to upload (viewing, commenting and updating with an edit token stay open)",
                hint: `connect your MCP client to ${caller.accountUrl ?? "the server's /mcp/account endpoint"} and log in`,
              });
            throw err;
          }
        }
        if (args.password !== undefined && !receipt.protected)
          throw fail(
            500,
            "not-protected",
            `the server did not apply the password to doc ${receipt.id} (v${receipt.version} is NOT password-protected)`,
            "protect it now with protect_doc",
          );
        return { ...receipt, ...(folderPath !== undefined ? { folder: folderPath } : {}) };
      }),
  );

  // ── read ──

  server.registerTool(
    "get_doc",
    {
      title: "Get a document's details",
      description:
        "Title, URLs, versions, pages, protection, expiry and (logged in) your role, owners and link mode of a doc.",
      inputSchema: z.object(OPEN_ARGS),
      annotations: READ,
    },
    (args) =>
      run(async () => {
        const t = doc(args);
        const meta = await withAccess(
          caller,
          t,
          (headers) => api<DocMeta>(caller, "GET", docPath(t.id), { headers }),
          (m) => !!m.locked && m.reason !== "restricted",
        );
        if (meta.locked && meta.reason === "restricted")
          throw fail(
            403,
            "restricted",
            meta.canRequestAccess
              ? `Doc ${t.id} is restricted to people its owners added${meta.accessRequested ? "; your access request is pending" : "; ask an owner for access (Request access on the doc page)"}`
              : `Doc ${t.id} is restricted to people its owners added`,
          );
        if (meta.locked)
          throw fail(401, "locked", `Doc ${t.id} is password-protected`, "pass password (or the edit link)");
        return meta;
      }),
  );

  server.registerTool(
    "download_doc",
    {
      title: "Download a document's sources",
      description: `The uploaded source files (HTML/Markdown text; a PDF base64) of a doc's latest or given version. Without path: every file with its size, and the contents when they total at most ${DOWNLOAD_INLINE_BYTES / 1024} KB (else ask again with path for one file).`,
      inputSchema: z.object({
        ...OPEN_ARGS,
        version: z.number().int().min(1).optional().describe("A version number (default: the latest)"),
        path: z.string().max(200).optional().describe("Return only this file, with its content"),
      }),
      annotations: READ,
    },
    (args) =>
      run(async () => {
        const t = doc(args);
        const src = await withAccess(caller, t, (headers) =>
          api<DocSource>(caller, "GET", docPath(t.id, "/source"), {
            headers,
            query: { version: args.version },
          }),
        );
        const sized = src.files.map((f) => ({ ...f, bytes: Buffer.byteLength(f.content, "utf8") }));
        if (args.path !== undefined) {
          const f = sized.find((x) => x.path === args.path);
          if (!f)
            throw fail(
              404,
              "not-found",
              `no file ${args.path} in v${src.version} of ${t.id}`,
              `files: ${sized.map((x) => x.path).join(", ")}`,
            );
          if (f.bytes > DOWNLOAD_FILE_BYTES) throw fail(413, "too-large", `${f.path} is too large to return`);
          return { ok: true, id: t.id, version: src.version, title: src.title, files: [f] };
        }
        const total = sized.reduce((n, f) => n + f.bytes, 0);
        const inline = total <= DOWNLOAD_INLINE_BYTES;
        return {
          ok: true,
          id: t.id,
          version: src.version,
          title: src.title,
          totalBytes: total,
          ...(inline
            ? {}
            : {
                truncated: true,
                note: "contents left out (too large together); ask again with path for each file you need",
              }),
          files: sized.map(({ content, ...f }) => (inline ? { ...f, content } : f)),
        };
      }),
  );

  server.registerTool(
    "list_docs",
    {
      title: "List my documents",
      description:
        "Logged in: your doc list (mine: docs you own or were added to, filed in folders; recent: docs you opened) with role, owners, last activity, unread and open threads.",
      inputSchema: z.object({
        list: z.enum(["mine", "recent"]).default("mine"),
        folder: z
          .string()
          .max(1000)
          .optional()
          .describe("Only the docs in this folder (a/b; / for the top level); not with recent"),
      }),
      annotations: READ,
    },
    (args) =>
      run(async () => {
        requireAccount(caller);
        if (args.list === "recent" && args.folder !== undefined)
          throw invalidRequest("recent and folder cannot be combined (recent docs are not in folders)");
        const tree = args.list === "recent" ? [] : await folderTree(caller);
        const paths = folderPaths(tree);
        const folderQuery =
          args.folder !== undefined ? (findFolder(tree, args.folder)?.id ?? "root") : undefined;
        const res = await api<DocListResponse>(caller, "GET", "/api/me/docs", {
          query: { list: args.list, folder: folderQuery },
        });
        const docs = (res.docs ?? []).map((d) => ({
          ...d,
          folderPath: d.folderId ? (paths.get(d.folderId) ?? null) : null,
        }));
        return {
          ok: true,
          source: "account",
          apiUrl: caller.publicUrl,
          list: args.list,
          folder: args.folder !== undefined ? cleanFolderPath(args.folder) : null,
          docs,
        };
      }),
  );

  // ── owner settings ──

  server.registerTool(
    "protect_doc",
    {
      title: "Set or remove a document's password",
      description:
        "Owner (the doc's own owner; owner rights through a shared folder do not include it): require a password to view the doc, or remove: true to remove it (anyone with the link can then read it).",
      inputSchema: z.object({
        doc: docArg,
        editToken: editTokenArg,
        password: z
          .string()
          .max(LIMITS.maxPasswordLength)
          .optional()
          .describe(`The new password (${LIMITS.minPasswordLength}-${LIMITS.maxPasswordLength} characters)`),
        remove: z.boolean().optional().describe("Remove the password instead"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    (args) =>
      run(async () => {
        if (args.remove && args.password !== undefined) throw invalidRequest("use either password or remove");
        if (!args.remove && args.password === undefined)
          throw invalidRequest("pass password to protect, or remove: true to unprotect");
        if (args.password !== undefined) checkSettings({ password: args.password });
        const t = doc({ doc: args.doc, editToken: args.editToken });
        return api<DocMeta>(caller, "PATCH", docPath(t.id), {
          body: { password: args.remove ? null : args.password },
          headers: editHeaders(caller, t),
        });
      }),
  );

  server.registerTool(
    "expire_doc",
    {
      title: "Set a document's expiry",
      description:
        "Owner (the doc's own owner; owner rights through a shared folder do not include it): delete the doc automatically after 30m, 12h, 7d, 2w … from now, or never.",
      inputSchema: z.object({
        doc: docArg,
        editToken: editTokenArg,
        expiresIn: z.string().max(10).describe("e.g. 30m, 12h, 7d, 2w or never"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    (args) =>
      run(async () => {
        checkSettings({ expiresIn: args.expiresIn });
        const t = doc(args);
        return api<DocMeta>(caller, "PATCH", docPath(t.id), {
          body: { expiresIn: args.expiresIn },
          headers: editHeaders(caller, t),
        });
      }),
  );

  server.registerTool(
    "delete_doc",
    {
      title: "Delete a document",
      description:
        "Owner (the doc's own owner; owner rights through a shared folder do not include it): deletes the doc with all versions and comments; this cannot be undone. Without confirm: true it changes nothing and reports what would be deleted: show that to the user and ask before confirming.",
      inputSchema: z.object({
        doc: docArg,
        editToken: editTokenArg,
        confirm: z
          .boolean()
          .optional()
          .describe("true deletes; anything else only reports what would be deleted"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    (args) =>
      run(async () => {
        const t = doc(args);
        const headers = editHeaders(caller, t);
        if (args.confirm !== true) {
          const meta = await api<DocMeta>(caller, "GET", docPath(t.id), { headers });
          const known = !meta.locked;
          return {
            ok: true,
            id: t.id,
            deleted: false,
            confirmationRequired: true,
            wouldDelete: known
              ? {
                  id: meta.id,
                  title: meta.title,
                  url: meta.url,
                  versions: meta.versions.length,
                  createdAt: meta.createdAt,
                }
              : { id: t.id },
            message: `Nothing was deleted. Call delete_doc again with confirm: true to delete ${t.id}${known && meta.title ? ` ("${meta.title}")` : ""} with all versions and comments; this cannot be undone.`,
          };
        }
        await api(caller, "DELETE", docPath(t.id), { headers });
        return { ok: true, id: t.id, deleted: true };
      }),
  );

  server.registerTool(
    "move_doc",
    {
      title: "File a document in a folder",
      description:
        "Logged in: move a doc to a folder of your doc list (a/b or a folder id), or / for the top level; or into a folder an editor folder link opens (folderLink, or the link itself as folder). Into a shared folder (editor role): everyone there gets it, up to your own rights. Within a shared folder an editor moves it. Out of a shared folder (to a personal folder, the top level or another shared folder) only an owner of the folder it leaves moves it; for anyone else, a personal folder or / only files it in your own doc list and it stays in the shared folder (movedOut: false). from names the shared folder it moves out of (when filed in several), and always means moving out.",
      inputSchema: z.object({
        doc: docArg,
        folder: z
          .string()
          .max(1000)
          .describe("Folder path or id, / for the top level, or a folder link (…/f/<id>#sdf_…)"),
        from: z.string().max(1000).optional().describe("The shared folder it moves out of (path or id)"),
        folderLink: folderLinkArg.describe(
          "A shared folder's link (…/f/<id>#sdf_…, or its sdf_… token) whose folders folder / from name (by id or by a path starting with the linked folder's name). A secret: only for this server, never shown back",
        ),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args) =>
      run(async () => {
        requireAccount(caller);
        const { id } = parseDocRef(caller.publicUrl, args.doc);
        const scope = folderScope(caller, args.folderLink);
        const located = await scope.locate(args.folder);
        const folder = located?.node ?? null;
        const path = `/api/me/docs/${encodeURIComponent(id)}`;
        let fromFolderId: string | undefined;
        if (args.from !== undefined) {
          const from = await scope.locate(args.from);
          if (!from) throw invalidRequest("from must name a shared folder, not the top level");
          fromFolderId = from.node.id;
        } else if (!folder?.workspaceId) {
          // Into a personal place: an owner of the one shared folder it is filed in moves it out of
          // there; anyone else only files it in their own doc list (it stays in the shared folder).
          const listed = await api<DocListResponse>(caller, "GET", "/api/me/docs", {
            query: { list: "mine" },
            headers: scope.headers(),
          });
          const placements = listed.docs.find((d) => d.id === id)?.placements ?? [];
          const owned: string[] = [];
          for (const p of placements)
            if ((await scope.byId(p.folderId))?.role === "owner") owned.push(p.folderId);
          if (owned.length && placements.length > 1)
            throw fail(
              409,
              "ambiguous",
              `doc ${id} is filed in ${placements.length} shared folders`,
              "name the one it leaves with from (owners only), or file it in your own doc list from a folder you do not own",
            );
          if (owned.length === 1) fromFolderId = owned[0];
        }
        let item = await api<DocListItem>(caller, "PATCH", path, {
          body: { folderId: folder?.id ?? null, ...(fromFolderId ? { fromFolderId } : {}) },
          headers: scope.headers(),
        });
        if (!folder && item?.list === "recent")
          item = await api<DocListItem>(caller, "PATCH", path, {
            body: { folderId: null, pinned: true },
            headers: scope.headers(),
          });
        // Shared folders it stays filed in (a personal filing by a non-owner of the folder).
        const stays =
          folder?.workspaceId || fromFolderId ? [] : (item?.placements ?? []).map((p) => p.folderId);
        return {
          ok: true,
          id,
          folder: located?.label ?? "/",
          folderId: folder?.id ?? null,
          ...(fromFolderId
            ? { movedOut: true, fromFolderId }
            : stays.length
              ? {
                  movedOut: false,
                  stillIn: stays,
                  note: "filed in your own doc list only: it stays in the shared folder (only an owner of that folder can take it out)",
                }
              : {}),
          doc: item,
        };
      }),
  );

  server.registerTool(
    "import_docs",
    {
      title: "Add documents to my account",
      description:
        "Logged in: adds docs you hold edit links or edit tokens for to your doc list (as their edit-token holder). Pass edit links, or ids with editToken.",
      inputSchema: z.object({
        docs: z
          .array(z.object({ doc: docArg, editToken: editTokenArg }))
          .min(1)
          .max(LIMITS.maxImportDocs * 10),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args) =>
      run(async () => {
        requireAccount(caller);
        const docs = args.docs.map((d) => {
          const t = resolveDoc(caller, d);
          if (!t.editToken)
            throw invalidRequest(`no edit token for ${t.id}: pass its edit link or editToken`);
          return { id: t.id, editToken: t.editToken };
        });
        const results: ImportDocsResponse["results"] = [];
        for (let i = 0; i < docs.length; i += LIMITS.maxImportDocs) {
          const res = await api<ImportDocsResponse>(caller, "POST", "/api/me/docs/import", {
            body: { docs: docs.slice(i, i + LIMITS.maxImportDocs) },
          });
          results.push(...(res.results ?? []));
        }
        const count = (s: string): number => results.filter((r) => r.status === s).length;
        return {
          ok: true,
          apiUrl: caller.publicUrl,
          total: docs.length,
          imported: count("imported"),
          already: count("already"),
          invalidToken: count("invalid-token"),
          notFound: count("not-found"),
          results,
        };
      }),
  );

  server.registerTool(
    "whoami",
    {
      title: "Who am I",
      description:
        "The account this MCP connection acts for, or loggedIn: false (with how to log in) when it is anonymous.",
      inputSchema: z.object({}),
      annotations: READ,
    },
    () =>
      run(async () => {
        if (!caller.principal)
          return {
            ok: true,
            apiUrl: caller.publicUrl,
            loggedIn: false,
            loginEnabled: caller.loginEnabled,
            ...(caller.accountUrl
              ? {
                  hint: `connect your MCP client to ${caller.accountUrl} to log in (it opens a browser login)`,
                }
              : {}),
          };
        const me = await api<Me>(caller, "GET", "/api/me");
        return {
          ok: true,
          apiUrl: caller.publicUrl,
          loggedIn: true,
          via: caller.principal.tokenKind,
          user: me,
        };
      }),
  );

  // ── comments ──

  server.registerTool(
    "list_comments",
    {
      title: "List comment threads",
      description:
        "The comment threads of a doc (default: open ones), each with id, body, author, anchor (what it is about: quoted text, element, region or drawing; null for a general comment), anchorStatus and replies.",
      inputSchema: z.object({
        ...OPEN_ARGS,
        status: z.enum(["open", "resolved", "all"]).default("open"),
        page: z.string().max(200).optional().describe("Only threads on this page of a multi-page doc"),
      }),
      annotations: READ,
    },
    (args) =>
      run(async () => {
        const t = doc(args);
        const res = await withAccess(caller, t, (headers) =>
          api<CommentListResponse>(caller, "GET", docPath(t.id, "/comments"), {
            headers,
            query: { status: args.status, page: args.page },
          }),
        );
        res.threads = res.threads.filter(
          (th) =>
            (args.status === "all" || (args.status === "open" ? !th.resolved : th.resolved)) &&
            (!args.page || th.anchor?.page === args.page),
        );
        return res;
      }),
  );

  server.registerTool(
    "add_comment",
    {
      title: "Comment on a document",
      description:
        "A general comment, or one anchored to text (quote: must match the page exactly once), an element (selector: a CSS selector matching exactly one element) or a region of an element (selector + region in percent of its box). On a PDF doc, pages are #page-1, #page-2 …",
      inputSchema: z.object({
        ...OPEN_ARGS,
        body: z.string().max(LIMITS.maxCommentLength).describe("The comment (Markdown)"),
        quote: z
          .string()
          .max(LIMITS.maxQuoteLength)
          .optional()
          .describe("Anchor to this exact text of the page"),
        selector: z
          .string()
          .max(1000)
          .optional()
          .describe("Anchor to the element this CSS selector matches (also narrows quote)"),
        region: z
          .object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() })
          .optional()
          .describe(
            "With selector: a rectangle in percent of the element's box (x, y: left and top edge; w, h: size). Use selector body for an area of the page",
          ),
        page: z
          .string()
          .max(200)
          .optional()
          .describe("The page of a multi-page doc (default: the entry page)"),
        name: nameArg,
        authorId: authorIdArg,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    (args, ctx) =>
      run(async () => {
        const t = doc(args);
        if (args.region !== undefined && (args.quote !== undefined || args.selector === undefined))
          throw invalidRequest(
            "region needs selector (the element the percentages refer to) and cannot be combined with quote; use selector body for the whole page",
          );
        const rect = args.region !== undefined ? region(args.region) : undefined;
        const req: CreateCommentRequest = {
          body: checkComment(args.body),
          author: author(server, ctx, args),
        };
        const page = args.page ? { page: args.page } : {};
        if (args.quote !== undefined) {
          const exact = normalizeText(args.quote);
          if (!exact) throw invalidRequest("quote is empty");
          req.anchor = {
            type: "text",
            exact,
            ...(args.selector ? { selector: args.selector } : {}),
            ...page,
          } as CreateCommentRequest["anchor"];
        } else if (args.selector !== undefined) {
          const selector = args.selector.trim();
          if (!selector) throw invalidRequest("selector is empty");
          req.anchor = (
            rect ? { type: "region", selector, rect, ...page } : { type: "element", selector, ...page }
          ) as CreateCommentRequest["anchor"];
        } else if (args.page)
          throw invalidRequest("page needs quote or selector (general comments are not tied to a page)");
        return withAccess(caller, t, (headers) =>
          api<Comment>(caller, "POST", docPath(t.id, "/comments"), { body: req, headers }),
        );
      }),
  );

  server.registerTool(
    "reply_comment",
    {
      title: "Reply to a comment thread",
      description: "Adds a reply to a thread (the id of its first comment, from list_comments).",
      inputSchema: z.object({
        ...OPEN_ARGS,
        commentId: z.string().max(128),
        body: z.string().max(LIMITS.maxCommentLength).describe("The reply (Markdown)"),
        name: nameArg,
        authorId: authorIdArg,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    (args, ctx) =>
      run(async () => {
        const t = doc(args);
        const req: CreateCommentRequest = {
          body: checkComment(args.body),
          author: author(server, ctx, args),
          parentId: pathId(args.commentId, "comment"),
        };
        return withAccess(caller, t, (headers) =>
          api<Comment>(caller, "POST", docPath(t.id, "/comments"), { body: req, headers }),
        );
      }),
  );

  server.registerTool(
    "resolve_comment",
    {
      title: "Resolve or reopen a thread",
      description:
        "Marks a thread resolved (default) or, with resolved: false, reopens it. Only resolve threads you addressed.",
      inputSchema: z.object({
        ...OPEN_ARGS,
        commentId: z.string().max(128),
        resolved: z.boolean().default(true),
        name: nameArg,
        authorId: authorIdArg,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (args, ctx) =>
      run(async () => {
        const t = doc(args);
        const cid = pathId(args.commentId, "comment");
        return withAccess(caller, t, (headers) =>
          api<Comment>(caller, "PATCH", docPath(t.id, `/comments/${cid}`), {
            body: { resolved: args.resolved, author: author(server, ctx, args) },
            headers,
          }),
        );
      }),
  );

  server.registerTool(
    "react_comment",
    {
      title: "React to a comment",
      description:
        "Toggles an emoji reaction on a comment (the same authorId again removes it). added says which happened.",
      inputSchema: z.object({
        ...OPEN_ARGS,
        commentId: z.string().max(128),
        emoji: z.string().min(1).max(16),
        name: nameArg,
        authorId: authorIdArg,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    (args, ctx) =>
      run(async () => {
        const t = doc(args);
        const cid = pathId(args.commentId, "comment");
        const a = author(server, ctx, args);
        const comment = await withAccess(caller, t, (headers) =>
          api<Comment>(caller, "POST", docPath(t.id, `/comments/${cid}/reactions`), {
            body: { emoji: args.emoji, author: a },
            headers,
          }),
        );
        const added = !!comment.reactions
          .find((r) => r.emoji === args.emoji)
          ?.authors.some((x) => x.id === a.id);
        return { ...comment, added, authorId: a.id };
      }),
  );

  // ── webhooks ──

  server.registerTool(
    "webhooks",
    {
      title: "Manage a document's webhooks",
      description:
        "add: POST every change (comments, reactions, new versions) to a URL; anyone who can open the doc may. list / remove: all webhooks with the edit token or as editor/owner, else only your own (by login, or by the webhookToken sdw_… that add returned to an anonymous caller: keep it).",
      inputSchema: z.object({
        action: z.enum(["add", "list", "remove"]),
        ...DOC_ARGS,
        url: z.string().max(2000).optional().describe("add: the https URL to POST to"),
        events: z.array(webhookEventSchema).optional().describe("add: the events (default: all)"),
        secret: z
          .string()
          .min(8)
          .max(256)
          .optional()
          .describe("add: HMAC-SHA256 secret, signs each delivery (x-sharedoc-signature)"),
        webhookId: z.string().max(128).optional().describe("remove: the webhook"),
        webhookToken: z
          .string()
          .max(200)
          .optional()
          .describe("The manage token (sdw_…) add returned, for list and remove without login or edit token"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    (args) =>
      run(async () => {
        const t = doc(args);
        if (args.webhookToken !== undefined && !WEBHOOK_TOKEN_RE.test(args.webhookToken))
          throw invalidRequest("webhookToken is not a webhook manage token (sdw_…)");
        const call = <T>(method: string, path: string, body?: unknown) =>
          withAccess(caller, t, (access) => {
            const headers = { ...access };
            if (args.webhookToken && !t.editToken) headers[HEADERS.webhookToken] = args.webhookToken;
            return api<T>(caller, method, docPath(t.id, path), {
              headers,
              ...(body !== undefined ? { body } : {}),
            });
          });
        switch (args.action) {
          case "add": {
            if (!args.url) throw invalidRequest("add needs url");
            try {
              const u = new URL(args.url);
              if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error();
            } catch {
              throw invalidRequest(`invalid webhook URL: ${args.url.slice(0, 200)}`);
            }
            const data = await call<{ webhook?: object } & Json>("POST", "/webhooks", {
              url: args.url,
              ...(args.events ? { events: args.events } : {}),
              ...(args.secret !== undefined ? { secret: args.secret } : {}),
            });
            return (data.webhook as object | undefined) ?? data;
          }
          case "list": {
            const data = await call<unknown>("GET", "/webhooks");
            return Array.isArray(data) ? { webhooks: data } : (data as object);
          }
          case "remove": {
            if (!args.webhookId) throw invalidRequest("remove needs webhookId");
            const wid = pathId(args.webhookId, "webhook");
            await call("DELETE", `/webhooks/${wid}`);
            return { ok: true, id: wid, deleted: true };
          }
        }
      }),
  );

  // ── folders ──

  server.registerTool(
    "folders",
    {
      title: "Manage my folders",
      description:
        "Logged in: the folders of your doc list (yours and those shared with you, each with your role and its workspaceId: the shared folder it belongs to). Name folders by path (a/b) or id; with folderLink (an editor folder link), also the linked folder and its subfolders, by id or by a path starting with the linked folder's name. list; create path (with missing parents); rename path to name; move path into parent (/ for the top level); delete path (its docs and subfolders move up a level; a shared folder's top folder goes for everyone, its docs stay with their owners). In shared folders: viewers read and comment; editors (members or logged-in editor link holders) also edit, upload, create and rename subfolders and move things within; owners also share, manage links, move things out and delete.",
      inputSchema: z.object({
        action: z.enum(["list", "create", "rename", "move", "delete"]),
        path: z.string().max(1000).optional().describe("The folder, e.g. clients/acme"),
        name: z.string().max(200).optional().describe("rename: the new name"),
        parent: z
          .string()
          .max(1000)
          .optional()
          .describe("move: the folder to move it into, / for the top level"),
        folderLink: folderLinkArg.describe(
          "A shared folder's link (…/f/<id>#sdf_…, or its sdf_… token): its folder and subfolders can then be named too (organising needs a login and an editor link). A secret: only for this server, never shown back",
        ),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    (args) =>
      run(async () => {
        requireAccount(caller);
        const need = (v: string | undefined, what: string): string => {
          if (v === undefined) throw invalidRequest(`${args.action} needs ${what}`);
          return v;
        };
        const scope = folderScope(caller, args.folderLink);
        const fid = (f: FolderNode) => pathId(f.id, "folder");
        const located = async (path: string, what: string): Promise<LocatedFolder> => {
          const f = await scope.locate(path);
          if (!f) throw invalidRequest(`the top level cannot be ${what}`);
          return f;
        };
        switch (args.action) {
          case "list":
            return { ok: true, apiUrl: caller.publicUrl, folders: await scope.tree() };
          case "create": {
            const raw = need(args.path, "path");
            if (looksLikeFolderLink(raw))
              throw invalidRequest(
                "create takes a path, not a folder link: pass the link as folderLink and a path starting with the linked folder's name",
              );
            const names = splitFolderPath(raw).map(parseFolderName);
            if (!names.length) throw invalidRequest("give a folder path, e.g. clients/acme");
            // The longest existing prefix (your tree, else the linked folder), then the missing rest.
            const { at, matched } = await scope.walk(names.join("/"));
            if (at && matched === names.length)
              throw fail(409, "folder-exists", `folder ${at.names.join("/")} already exists`);
            let parent: FolderNode | null = at?.node ?? null;
            const shown = at ? [...at.names] : [];
            const created: string[] = [];
            for (const name of names.slice(matched)) {
              parent = await api<FolderNode>(caller, "POST", "/api/me/folders", {
                body: { name, parentId: parent?.id ?? null },
                headers: scope.headers(),
              });
              shown.push(name);
              created.push(shown.join("/"));
            }
            return { ok: true, path: shown.join("/"), folder: parent, created };
          }
          case "rename": {
            const path = need(args.path, "path");
            const newName = parseFolderName(need(args.name, "name"));
            const folder = await located(path, "renamed");
            const node = await api<FolderNode>(caller, "PATCH", `/api/me/folders/${fid(folder.node)}`, {
              body: { name: newName },
              headers: scope.headers(),
            });
            return {
              ok: true,
              from: folder.label,
              path: [...splitFolderPath(folder.label).slice(0, -1), newName].join("/"),
              folder: node,
            };
          }
          case "move": {
            const path = need(args.path, "path");
            const parentPath = need(args.parent, "parent");
            const folder = await located(path, "moved");
            const parent = await scope.locate(parentPath);
            const node = await api<FolderNode>(caller, "PATCH", `/api/me/folders/${fid(folder.node)}`, {
              body: { parentId: parent?.node.id ?? null },
              headers: scope.headers(),
            });
            const target = parent?.label ?? "/";
            return {
              ok: true,
              from: folder.label,
              path: target === "/" ? folder.node.name : `${target}/${folder.node.name}`,
              folder: node,
            };
          }
          case "delete": {
            const folder = await located(need(args.path, "path"), "deleted");
            await api(caller, "DELETE", `/api/me/folders/${fid(folder.node)}`, { headers: scope.headers() });
            return { ok: true, path: folder.label, id: folder.node.id, deleted: true };
          }
        }
      }),
  );

  // ── sharing ──

  server.registerTool(
    "share",
    {
      title: "Share a document with people",
      description:
        "Logged in. list: link mode, members, invites, your role. add who (email or user id) with role (default viewer; an email not yet known becomes an invite applied at their first login; sharedoc sends no mail). remove who. mode link|restricted (restricted: only members and the edit link; removes any password). requests: pending access requests; approve / decline who.",
      inputSchema: z.object({
        action: z.enum(["list", "add", "remove", "mode", "requests", "approve", "decline"]),
        ...DOC_ARGS,
        who: z.string().max(320).optional().describe("An email address or a user id"),
        role: docRoleSchema.optional().describe("add / approve: viewer (default), editor or owner"),
        mode: z
          .enum(["link", "restricted"])
          .optional()
          .describe("mode: link (anyone with the link) or restricted"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    (args) =>
      run(async () => {
        requireAccount(caller);
        const t = doc(args);
        const needsWho = ["add", "remove", "approve", "decline"].includes(args.action);
        if (needsWho && !args.who)
          throw invalidRequest(`share ${args.action} needs who (an email or user id)`);
        if (args.action === "mode" && !args.mode)
          throw invalidRequest("share mode needs mode: link or restricted");
        if (args.role !== undefined && args.action !== "add" && args.action !== "approve")
          throw invalidRequest("role only applies to add and approve");
        const who = args.who?.trim() ?? "";
        const role: DocRole = args.role ?? "viewer";
        const members = () =>
          withAccess(caller, t, (headers) =>
            api<DocMembersResponse>(caller, "GET", docPath(t.id, "/members"), { headers }),
          );
        const send = <T>(method: string, path: string, body?: unknown) =>
          withAccess(caller, t, (headers) =>
            api<T>(caller, method, docPath(t.id, path), { headers, ...(body !== undefined ? { body } : {}) }),
          );
        switch (args.action) {
          case "list":
            return { ok: true, id: t.id, ...(await members()) };
          case "requests":
            return { ok: true, id: t.id, requests: (await members()).requests };
          case "add": {
            let body: { email: string; role: DocRole } | { userId: string; role: DocRole };
            if (isEmail(who)) {
              body = { email: who, role };
              if (!grantSchema.safeParse(body).success) throw invalidRequest(`not an email address: ${who}`);
            } else {
              const res = await members();
              const known =
                res.members.some((m) => m.user.id === who) || res.requests.some((r) => r.user.id === who);
              if (!known)
                throw invalidRequest(
                  `not an email address, nor the user id of a member or requester of ${t.id}: ${who}`,
                  "add new people by email; user ids (from list / requests) select existing members and requesters",
                );
              body = { userId: who, role };
            }
            return { id: t.id, ...(await send<GrantResponse>("PUT", "/members", body)) };
          }
          case "approve": {
            const r = findRequest(await members(), who);
            return {
              id: t.id,
              ...(await send<GrantResponse>("PUT", "/members", { userId: r.user.id, role })),
            };
          }
          case "decline": {
            const r = findRequest(await members(), who);
            await send("DELETE", `/access-requests/${pathId(r.user.id, "user")}`);
            return { ok: true, id: t.id, declined: r.user };
          }
          case "remove": {
            const res = await members();
            const byId = !isEmail(who);
            const memberMatches = res.members.filter((m) =>
              byId ? m.user.id === who : sameEmail(m.user.email, who),
            );
            const invite = byId ? undefined : res.invites.find((i) => sameEmail(i.email, who));
            if (memberMatches.length + (invite ? 1 : 0) > 1)
              throw ambiguous(who, [
                ...memberMatches.map((m) => `${m.role} ${m.user.name} [${m.user.id}]`),
                ...(invite ? [`the pending invite for ${invite.email}`] : []),
              ]);
            const member = memberMatches[0];
            if (member) {
              await send("DELETE", `/members/${pathId(member.user.id, "user")}`);
              return { ok: true, id: t.id, removed: "member", user: member.user };
            }
            if (invite) {
              await send("DELETE", `/invites/${encodeURIComponent(invite.email)}`);
              return { ok: true, id: t.id, removed: "invite", email: invite.email };
            }
            throw fail(
              404,
              "not-found",
              `${who} is neither a member nor invited to ${t.id}`,
              "see who has access with action list",
            );
          }
          case "mode": {
            const meta = await send<DocMeta>("PATCH", "", { linkMode: args.mode });
            return { ok: true, id: t.id, linkMode: args.mode, doc: meta };
          }
        }
      }),
  );

  // ── folder sharing ──

  server.registerTool(
    "folder_share",
    {
      title: "Share a folder with people",
      description:
        "Logged in. People with a role on a folder; roles carry over to its subfolders. Name the folder by path (a/b, your doc list; folders shared with you are at its top level) or folderId. list: your role, members (role, direct grant, inherited role and from where), invites (owners only). add who (email or user id) with role (default viewer): an email of an account with that verified address is granted at once, any other email becomes an invite applied at their first login (sharedoc sends no mail); a user id changes a member's role. remove who (email or user id; only a role stored on this folder, not an inherited one) or a pending invite by email. leave: remove your own role here. Owners add, change and remove; a shared folder keeps at least one owner (409 last-owner).",
      inputSchema: z.object({
        action: z.enum(["list", "add", "remove", "leave"]),
        path: z.string().max(1000).optional().describe("The folder in your doc list, e.g. clients/acme"),
        folderId: z.string().max(64).optional().describe("Or the folder's id (instead of path)"),
        who: z.string().max(320).optional().describe("add / remove: an email address or a user id"),
        role: docRoleSchema.optional().describe("add: viewer (default), editor or owner"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    (args) =>
      run(async () => {
        requireAccount(caller);
        if ((args.path === undefined) === (args.folderId === undefined))
          throw invalidRequest("give exactly one of path and folderId");
        const needsWho = args.action === "add" || args.action === "remove";
        if (needsWho && !args.who) throw invalidRequest(`${args.action} needs who (an email or user id)`);
        if (!needsWho && args.who !== undefined) throw invalidRequest(`${args.action} takes no who`);
        if (args.role !== undefined && args.action !== "add")
          throw invalidRequest("role only applies to add");
        let id: string;
        if (args.path !== undefined) {
          const folder = findFolder(await folderTree(caller), args.path);
          if (!folder) throw invalidRequest("the top level cannot be shared");
          id = pathId(folder.id, "folder");
        } else id = pathId(args.folderId!, "folder");
        const base = `/api/folders/${id}`;
        const res = await api<FolderMembersResponse>(caller, "GET", `${base}/members`);
        const who = args.who?.trim() ?? "";
        const role: FolderRole = args.role ?? "viewer";
        const inheritedFrom = (m: FolderMember) =>
          m.inheritedFrom ? `from ${m.inheritedFrom.name}` : "from a parent folder";
        switch (args.action) {
          case "list":
            return { ok: true, id, ...res };
          case "add": {
            let body: { email: string; role: FolderRole } | { userId: string; role: FolderRole };
            if (isEmail(who)) {
              body = { email: who, role };
              if (!grantSchema.safeParse(body).success) throw invalidRequest(`not an email address: ${who}`);
            } else {
              if (!res.members.some((m) => m.user.id === who))
                throw invalidRequest(
                  `not an email address, nor the user id of a member of the folder: ${who}`,
                  "add new people by email; user ids (from list) select existing members",
                );
              body = { userId: who, role };
            }
            return { id, ...(await api<FolderGrantResponse>(caller, "PUT", `${base}/members`, { body })) };
          }
          case "remove": {
            const byId = !isEmail(who);
            const matches = res.members.filter((m) =>
              byId ? m.user.id === who : sameEmail(m.user.email, who),
            );
            const invite = byId ? undefined : res.invites.find((i) => sameEmail(i.email, who));
            if (matches.length + (invite ? 1 : 0) > 1)
              throw ambiguous(who, [
                ...matches.map((m) => `${m.role} ${m.user.name} [${m.user.id}]`),
                ...(invite ? [`the pending invite for ${invite.email}`] : []),
              ]);
            const member = matches[0];
            if (member) {
              if (!member.direct)
                throw fail(
                  409,
                  "inherited",
                  `${member.user.name} has no role stored on this folder: it is inherited ${inheritedFrom(member)}`,
                  "remove them on the folder the role comes from",
                );
              await api(caller, "DELETE", `${base}/members/${pathId(member.user.id, "user")}`);
              return { ok: true, id, removed: "member", user: member.user, keeps: member.inherited };
            }
            if (invite) {
              await api(caller, "DELETE", `${base}/invites/${encodeURIComponent(invite.email)}`);
              return { ok: true, id, removed: "invite", email: invite.email };
            }
            throw fail(
              404,
              "not-found",
              `${who} is neither a member of nor invited to the folder`,
              "see who has access with action list (emails are shown to owners only)",
            );
          }
          case "leave": {
            const me = requireAccount(caller).user.id;
            const mine = res.members.find((m) => m.user.id === me);
            if (!mine?.direct)
              throw fail(
                409,
                "inherited",
                `you have no role stored on this folder${mine?.inherited ? `: yours is inherited ${inheritedFrom(mine)}` : ""}`,
                "leave the folder your role comes from",
              );
            await api(caller, "DELETE", `${base}/members/${pathId(me, "user")}`);
            return { ok: true, id, left: true };
          }
        }
      }),
  );

  // ── shared folders: links, contents, unfiling ──

  /** A folder id from path / folderId (exactly one). */
  const folderIdOf = async (args: { path?: string | undefined; folderId?: string | undefined }) => {
    if ((args.path === undefined) === (args.folderId === undefined))
      throw invalidRequest("give exactly one of path and folderId");
    if (args.folderId !== undefined) return pathId(args.folderId, "folder");
    const folder = findFolder(await folderTree(caller), args.path!);
    if (!folder) throw invalidRequest("the top level is not a folder");
    return pathId(folder.id, "folder");
  };

  server.registerTool(
    "folder_links",
    {
      title: "Manage a shared folder's links",
      description:
        "Logged in, owners of the folder. A folder has at most one viewer and one editor link; each opens the folder and every subfolder without login (viewer: read and comment on its docs; editor: also edit them; uploading and organising need a login). list; create role (returns the existing link if there is one); rotate role (a new link, the old one stops working at once); revoke role. Links are secrets: give them only to the user. Creating a link shares a personal folder.",
      inputSchema: z.object({
        action: z.enum(["list", "create", "rotate", "revoke"]),
        path: z.string().max(1000).optional().describe("The folder in your doc list, e.g. clients/acme"),
        folderId: z.string().max(64).optional().describe("Or the folder's id (instead of path)"),
        role: z.enum(["viewer", "editor"]).optional().describe("create / rotate / revoke: which link"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    (args) =>
      run(async () => {
        requireAccount(caller);
        if (args.action === "list" && args.role !== undefined) throw invalidRequest("list takes no role");
        if (args.action !== "list" && args.role === undefined)
          throw invalidRequest(`${args.action} needs role (viewer or editor)`);
        const id = await folderIdOf(args);
        const base = `/api/folders/${id}/links`;
        const links = async () => (await api<FolderLinksResponse>(caller, "GET", base)).links;
        switch (args.action) {
          case "list":
            return { ok: true, id, links: await links() };
          case "create": {
            const cur = (await links()).find((l) => l.role === args.role);
            if (cur) return { ok: true, id, created: false, link: cur };
            const link = await api<FolderLink>(caller, "PUT", base, { body: { role: args.role } });
            return { ok: true, id, created: true, link };
          }
          case "rotate": {
            const link = await api<FolderLink>(caller, "PUT", base, { body: { role: args.role } });
            return { ok: true, id, rotated: true, link };
          }
          case "revoke":
            await api(caller, "DELETE", `${base}/${args.role}`);
            return { ok: true, id, revoked: args.role };
        }
      }),
  );

  server.registerTool(
    "folder_contents",
    {
      title: "List a folder's contents",
      description:
        "A folder's subfolders and docs with your role on each (owners' and contributors' rights capped as the folder passes them on; unavailable entries: filed by someone who no longer shares them). Name the folder by path or folderId (your doc list; logged in), or pass link: a folder link (…/f/<id>#sdf_…), which works without login; with link, path or folderId name a subfolder of the linked folder (by id, or by a path starting with the linked folder's name).",
      inputSchema: z.object({
        path: z.string().max(1000).optional().describe("The folder in your doc list, e.g. clients/acme"),
        folderId: z.string().max(64).optional().describe("Or the folder's id"),
        link: z
          .string()
          .max(400)
          .optional()
          .describe(
            "Or a folder link URL (or its sdf_… token, with path or folderId); a secret, never shown back",
          ),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (args) =>
      run(async () => {
        if (args.path !== undefined && args.folderId !== undefined)
          throw invalidRequest("give one of path and folderId");
        const scope = folderScope(caller, args.link);
        if (args.link === undefined && args.path === undefined && args.folderId === undefined)
          throw invalidRequest("give one of path, folderId and link");
        if (args.link === undefined && args.path !== undefined) requireAccount(caller);
        let id: string;
        if (args.folderId !== undefined) id = pathId(args.folderId, "folder");
        else if (args.path !== undefined) {
          const f = await scope.locate(args.path);
          if (!f) throw invalidRequest("the top level is not a folder");
          id = f.node.id;
        } else {
          if (!scope.link?.folderId)
            throw invalidRequest("a bare folder link token does not say which folder: pass the whole link");
          id = scope.link.folderId;
        }
        const res = await scope.contents(id);
        if (!res)
          throw fail(
            404,
            "not-found",
            args.link !== undefined && args.path === undefined && args.folderId === undefined
              ? `the folder link ${redactFolderLink(args.link)} does not work (revoked, replaced or unknown)`
              : "Folder not found",
            args.link !== undefined ? "ask an owner of the folder for the current link" : undefined,
          );
        return { ok: true, ...res };
      }),
  );

  server.registerTool(
    "unfile_doc",
    {
      title: "Remove a document from a shared folder",
      description:
        "Logged in, owners of the shared folder: takes a doc out of it (people who reach it only through the folder lose access). The doc itself stays with its owners. Also removes unavailable entries.",
      inputSchema: z.object({
        doc: docArg,
        path: z.string().max(1000).optional().describe("The shared folder, e.g. clients/acme"),
        folderId: z.string().max(64).optional().describe("Or the folder's id"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    (args) =>
      run(async () => {
        requireAccount(caller);
        const { id: docId } = parseDocRef(caller.publicUrl, args.doc);
        const id = await folderIdOf(args);
        await api(caller, "DELETE", `/api/folders/${id}/docs/${encodeURIComponent(docId)}`);
        return { ok: true, id: docId, folderId: id, removed: true };
      }),
  );
}
