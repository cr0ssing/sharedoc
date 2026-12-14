/**
 * In-process fake of the sharedoc HTTP API — just enough of the contract in packages/shared
 * to exercise the CLI end to end (no Postgres / S3 needed).
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  createCommentSchema,
  DOC_ROLE_RANK,
  HEADERS,
  LIMITS,
  maxRole,
  normalizeText,
  webhookEventSchema,
  type AccountRef,
  type Anchor,
  type ApiError,
  type Author,
  type AuthTokenInfo,
  type CreateCommentRequest,
  type DocListItem,
  type DocMember,
  type DocMembersResponse,
  type DocRole,
  type FolderNode,
  type LinkMode,
  type MemberRole,
  type TokenKind,
  type User,
  type WebhookEvent,
  type CheckResponse,
  type Comment,
  type CommentThread,
  type DocMeta,
  editUrlFor,
  type PageInfo,
  type PolicyIssue,
  type UploadFile,
  type UploadReceipt,
  type Webhook,
} from "@sharedoc/shared";

/** Union of the request bodies the fake reads (each route only uses its own fields). */
interface FakeBody {
  files: UploadFile[];
  title?: string;
  description?: string;
  password?: string | null;
  expiresIn?: string;
  body: string;
  author: Author;
  parentId?: string | null;
  fromFolderId?: string;
  anchor?: CreateCommentRequest["anchor"];
  resolved?: boolean;
  emoji: string;
  url: string;
  events?: WebhookEvent[];
  secret?: string;
  folderId?: string | null;
  linkMode?: LinkMode;
  deviceName: string;
  deviceCode: string;
  name: string;
  pinned?: boolean;
  email?: string;
  userId?: string;
  role: DocRole;
  docs: { id: string; editToken: string }[];
}

type Creator =
  { kind: "account"; userId: string } | { kind: "edit-token" } | { kind: "anonymous"; token: string };

interface FakeWebhook extends Webhook {
  creator: Creator;
}

export interface FakeUser extends User {
  createdAt: string;
}

export interface FakeToken {
  id: string;
  token: string;
  userId: string;
  kind: TokenKind;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
}

export interface FakeFolder {
  id: string;
  userId: string;
  parentId: string | null;
  name: string;
  /** Folder sharing: set at the first grant or invite (the creator becomes an owner member). */
  shared?: boolean;
  members?: Map<string, DocRole>;
  invites?: Map<string, DocRole>;
  /** Folder links by role (`sdf_<12>.<43>` tokens). */
  links?: Map<"viewer" | "editor", { id: string; token: string; createdAt: string }>;
  /** Docs filed in the shared folder (doc id → contributor id). */
  docs?: Map<string, string>;
}

/** A user's entry for a doc in "My docs" / "Recent". */
export interface FakeUserDoc {
  folderId: string | null;
  pinned: boolean;
  lastOpenedAt: string | null;
}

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
  webhooks: FakeWebhook[];
  linkMode: LinkMode;
  /** Accounts with a role on the doc (`token` = proved the edit token). */
  members: Map<string, MemberRole>;
  invites: Map<string, DocRole>;
  /** Pending access requests: user id → created at. */
  requests: Map<string, string>;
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
  /** Knobs for error-path tests. */
  settings: {
    /** When true, POST …/unlock answers 429 rate-limited. */
    rateLimitUnlock: boolean;
    /** Requests to `/redir/<rest>` answer 307 with `Location: <redirectTo ?? own origin>/<rest>`. */
    redirectTo: string | null;
    /** When set, GET …/source answers with this body verbatim (malicious-server tests). */
    sourceOverride: unknown;
    /** When > 0, POST /api/docs responses are held until this many creates are pending, then released together. */
    createBarrier: number;
    /** Login on (`/api/about` → auth, account endpoints answer). Off: they 404 and `auth: null`. */
    authEnabled: boolean;
    requireLoginForUpload: boolean;
    /** Device flow: seconds between polls the server asks for. */
    deviceInterval: number;
    deviceExpiresIn: number;
    /** Device flow: statuses answered to successive polls; once used up, the code is approved. */
    deviceScript: ("authorization-pending" | "slow-down" | "denied" | "expired")[];
    /** Device flow: who approves (default: the first user). */
    deviceUserId: string | null;
    /** One-shot failures: the next request matching method and path answers this error. */
    failNext: { method: string; path: string; status: number; error: string }[];
  };
  users: Map<string, FakeUser>;
  tokens: Map<string, FakeToken>;
  folders: Map<string, FakeFolder>;
  /** key `${userId}|${docId}` */
  userDocs: Map<string, FakeUserDoc>;
  /** Device codes started (most recent last). */
  devices: { deviceCode: string; userCode: string; deviceName: string; polls: number; used: boolean }[];
  addUser(name: string, email?: string | null, emailVerified?: boolean): FakeUser;
  /** Issues a login token (`sdu_…`) or personal access token (`sdp_…`) for a user. */
  issueToken(userId: string, kind?: TokenKind, name?: string): string;
  close(): Promise<void>;
}

const MEMBER_ORDER: Record<MemberRole, number> = { owner: 0, editor: 1, viewer: 2, token: 3 };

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
      if (/<iframe/i.test(line))
        issues.push({ path: f.path, line: i + 1, code: "iframe", message: "<iframe> is not allowed" });
      if (/<script[^>]+src=/i.test(line))
        issues.push({
          path: f.path,
          line: i + 1,
          code: "external-script",
          message: "external scripts are not allowed",
        });
    });
  }
  return issues;
}

function pages(files: UploadFile[]): PageInfo[] {
  return files.map((f) => ({
    path: f.path,
    kind: /\.(md|markdown)$/i.test(f.path) ? "markdown" : /\.pdf$/i.test(f.path) ? "pdf" : "html",
    title: f.encoding === "base64" ? f.path.replace(/\.pdf$/i, "") : pageTitle(f),
    bytes: Buffer.byteLength(f.content, f.encoding === "base64" ? "base64" : "utf8"),
  }));
}

function entryOf(files: UploadFile[]): UploadFile {
  return (
    files.find((f) => /^index\.html?$/i.test(f.path)) ??
    files.find((f) => /^index\.(md|markdown)$/i.test(f.path)) ??
    files[0]!
  );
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
  const settings: FakeApi["settings"] = {
    rateLimitUnlock: false,
    redirectTo: null,
    sourceOverride: undefined,
    createBarrier: 0,
    authEnabled: false,
    requireLoginForUpload: false,
    deviceInterval: 0.02,
    deviceExpiresIn: 600,
    deviceScript: [],
    deviceUserId: null,
    failNext: [],
  };
  const users = new Map<string, FakeUser>();
  const tokens = new Map<string, FakeToken>();
  const folders = new Map<string, FakeFolder>();
  const userDocs = new Map<string, FakeUserDoc>();
  const devices: FakeApi["devices"] = [];

  const addUser = (name: string, email: string | null = null, emailVerified = true): FakeUser => {
    const u: FakeUser = {
      id: "u_" + rid(8),
      name,
      email,
      emailVerified,
      avatarUrl: null,
      createdAt: new Date().toISOString(),
    };
    users.set(u.id, u);
    return u;
  };
  const issueToken = (userId: string, kind: TokenKind = "cli", name = "test"): string => {
    const token = (kind === "pat" ? "sdp_" : "sdu_") + rid(32);
    tokens.set(token, {
      id: "t_" + rid(8),
      token,
      userId,
      kind,
      name,
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
      expiresAt: null,
    });
    return token;
  };
  const ref = (u: FakeUser): AccountRef => ({ id: u.id, name: u.name, avatarUrl: u.avatarUrl });
  const owners = (d: FakeDoc): FakeUser[] =>
    [...d.members].filter(([, r]) => r === "owner").map(([id]) => users.get(id)!);
  const owned = (d: FakeDoc): boolean => owners(d).length > 0;
  const udKey = (userId: string, docId: string): string => `${userId}|${docId}`;
  /** The user's row for the doc in either list (as the server's `listDocs`), or null when unlisted. */
  /** Shared folders filing `d` that the caller reaches (a role there, or a presented folder link). */
  const placementsOf = (user: FakeUser, d: FakeDoc, token: string | null) =>
    [...folders.values()].flatMap((f) => {
      const by = f.docs?.get(d.id);
      if (by === undefined) return [];
      const r = orgRole(f, user, token);
      if (!r) return [];
      const u = users.get(by);
      return [{ folderId: f.id, addedBy: u ? ref(u) : null, addedAt: d.createdAt, role: r }];
    });
  const listItem = (user: FakeUser, d: FakeDoc, token: string | null = null): DocListItem | null => {
    const member = d.members.get(user.id) ?? null;
    const ud = userDocs.get(udKey(user.id, d.id));
    const placements = placementsOf(user, d, token);
    if (!member && !ud && !placements.length) return null;
    if (d.expiresAt && Date.parse(d.expiresAt) <= Date.now()) return null;
    if (!member && d.linkMode === "restricted") return null;
    const mine = !!member || !!ud?.pinned || (!ud && placements.length > 0);
    return {
      id: d.id,
      url: `${base}/d/${d.id}`,
      title: d.title,
      list: mine ? "mine" : "recent",
      role: member,
      owners: owners(d).map(ref),
      linkMode: d.linkMode,
      protected: !!d.password,
      version: latest(d).version,
      lastActivity: { at: d.updatedAt, kind: d.versions.length > 1 ? "version" : "created", by: null },
      unread: false,
      openThreads: d.comments.filter((c) => !c.parentId && !c.resolved).length,
      expiresAt: d.expiresAt,
      pendingRequests: member === "owner" && d.linkMode === "restricted" ? d.requests.size : null,
      folderId: mine ? (ud?.folderId ?? placements[0]?.folderId ?? null) : null,
      pinned: !member && !!ud?.pinned,
      lastOpenedAt: ud?.lastOpenedAt ?? null,
      createdAt: d.createdAt,
      ...(placements.length ? { placements } : {}),
    };
  };
  /** access token → doc id, issued by POST …/unlock. */
  const accessTokens = new Map<string, string>();
  let base = "";
  let held: (() => void)[] = [];

  const send = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const fail = (
    res: ServerResponse,
    status: number,
    error: string,
    message: string,
    issues?: PolicyIssue[],
  ): void => {
    const body: ApiError = { ok: false, status, error, message, ...(issues ? { issues } : {}) };
    send(res, status, body);
  };

  const latest = (d: FakeDoc): Version => d.versions[d.versions.length - 1]!;
  const accountMeta = (d: FakeDoc, role: DocRole | null, editTokenOk: boolean, user: FakeUser | null) =>
    settings.authEnabled
      ? {
          role: role ?? "viewer",
          linkMode: d.linkMode,
          owners: owners(d).map(ref),
          editToken: editTokenOk,
          ...(role === "owner" && user && d.linkMode === "restricted"
            ? { pendingRequests: d.requests.size }
            : {}),
        }
      : {};
  const meta = (d: FakeDoc, owner: boolean, extra: Record<string, unknown> = {}): DocMeta => {
    const v = latest(d);
    return {
      ...extra,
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
  const receipt = (
    d: FakeDoc,
    action: UploadReceipt["action"],
    role: DocRole | null,
    /** As the server: the edit link only for a caller holding the edit token (create, or sent it). */
    withEditUrl: boolean,
  ): UploadReceipt => {
    const v = latest(d);
    return {
      ...(settings.authEnabled ? { role: role ?? undefined, owned: owned(d), linkMode: d.linkMode } : {}),
      ok: true,
      action,
      id: d.id,
      url: `${base}/d/${d.id}`,
      rawUrl: `${base}/d/${d.id}/raw`,
      ...(withEditUrl ? { editUrl: editUrlFor(`${base}/d/${d.id}`, d.editToken) } : {}),
      version: v.version,
      contentHash: v.hash,
      totalBytes: v.files.reduce((n, f) => n + Buffer.byteLength(f.content), 0),
      pages: pages(v.files),
      protected: !!d.password,
      expiresAt: d.expiresAt,
    };
  };
  const hash = (files: UploadFile[]): string =>
    createHash("sha256").update(JSON.stringify(files)).digest("hex");

  // ── shared folders (simplified apps/server/src/folderSharing.ts) ──
  const RANK: Record<DocRole, number> = { viewer: 1, editor: 2, owner: 3 };
  /** Effective role and the folder it comes from: the highest along the chain (nearest wins a tie). */
  const folderRole = (f: FakeFolder, userId: string): { role: DocRole; from: FakeFolder } | null => {
    const chain: FakeFolder[] = [];
    for (let x: FakeFolder | undefined = f; x; x = x.parentId ? folders.get(x.parentId) : undefined)
      chain.unshift(x);
    let best: { role: DocRole; from: FakeFolder } | null = null;
    for (const x of chain) {
      const r = x.shared ? x.members?.get(userId) : x.userId === userId ? "owner" : undefined;
      if (r && (!best || RANK[r] >= RANK[best.role])) best = { role: r, from: x };
    }
    return best;
  };
  const folderMember = (f: FakeFolder, u: FakeUser, viewer: FakeUser) => {
    const eff = folderRole(f, u.id)!;
    const parent = f.parentId ? folders.get(f.parentId) : undefined;
    const inh = parent ? folderRole(parent, u.id) : null;
    return {
      user: {
        ...ref(u),
        ...(folderRole(f, viewer.id)?.role === "owner"
          ? { email: u.email, emailVerified: u.emailVerified }
          : {}),
      },
      role: eff.role,
      direct: f.shared ? (f.members?.get(u.id) ?? null) : null,
      inherited: inh?.role ?? null,
      inheritedFrom: inh ? { id: inh.from.id, name: inh.from.name } : null,
      grantedBy: null,
      createdAt: null,
    };
  };
  const folderMembersRoute = (
    res: ServerResponse,
    m: string,
    p: string,
    me: FakeUser,
    body: FakeBody | undefined,
  ): void => {
    const match = /^\/api\/folders\/([^/]+)\/(members|invites)(?:\/([^/]+))?$/.exec(p);
    const f = match ? folders.get(decodeURIComponent(match[1]!)) : undefined;
    const mine = f ? folderRole(f, me.id) : null;
    if (!match || !f || !mine) return fail(res, 404, "not-found", "Folder not found");
    const owner = mine.role === "owner";
    const target = match[3] ? decodeURIComponent(match[3]) : undefined;
    const share = () => {
      if (f.shared) return;
      f.shared = true;
      f.members = new Map([[f.userId, "owner"]]);
      f.invites = new Map();
    };
    const hasOwner = () => [...users.values()].some((u) => folderRole(f, u.id)?.role === "owner");
    if (match[2] === "members" && !target && m === "GET") {
      const people = [...users.values()].filter((u) => folderRole(f, u.id));
      people.sort((a, b) => RANK[folderRole(f, b.id)!.role] - RANK[folderRole(f, a.id)!.role]);
      return send(res, 200, {
        folder: { id: f.id, name: f.name, parentId: f.parentId },
        role: mine.role,
        shared: !!f.shared,
        members: people.map((u) => folderMember(f, u, me)),
        invites: owner
          ? [...(f.invites ?? [])].map(([email, role]) => ({
              email,
              role,
              grantedBy: ref(me),
              createdAt: "",
            }))
          : [],
      });
    }
    if (match[2] === "members" && !target && m === "PUT") {
      if (!owner) return fail(res, 403, "forbidden", "Only an owner can share the folder");
      const role = body!.role as DocRole;
      let u: FakeUser | undefined;
      if (body!.userId) {
        u = users.get(body!.userId);
        if (!u || !folderRole(f, u.id)) return fail(res, 404, "not-found", "No member with this account id");
      } else {
        const email = String(body!.email).trim().toLowerCase();
        u = [...users.values()].reverse().find((x) => x.emailVerified && x.email?.toLowerCase() === email);
        if (!u) {
          share();
          f.invites!.set(email, role);
          return send(res, 200, {
            ok: true,
            status: "invited",
            invite: { email, role, grantedBy: ref(me), createdAt: new Date().toISOString() },
          });
        }
      }
      share();
      const before = f.members!.get(u.id);
      f.members!.set(u.id, role);
      if (!hasOwner()) {
        if (before) f.members!.set(u.id, before);
        else f.members!.delete(u.id);
        return fail(res, 409, "last-owner", "A shared folder must keep at least one owner");
      }
      return send(res, 200, { ok: true, status: "granted", member: folderMember(f, u, me) });
    }
    if (match[2] === "members" && target && m === "DELETE") {
      if (target !== me.id && !owner) return fail(res, 403, "forbidden", "Only an owner can remove others");
      const before = f.members?.get(target);
      if (!before) return fail(res, 404, "not-found", "Member not found");
      f.members!.delete(target);
      if (!hasOwner()) {
        f.members!.set(target, before);
        return fail(res, 409, "last-owner", "A shared folder must keep at least one owner");
      }
      return send(res, 200, { ok: true });
    }
    if (match[2] === "invites" && target && m === "DELETE") {
      if (!owner) return fail(res, 403, "forbidden", "Only an owner can manage invites");
      if (!f.invites?.delete(target.toLowerCase())) return fail(res, 404, "not-found", "Invite not found");
      return send(res, 200, { ok: true });
    }
    return fail(res, 404, "not-found", `No route ${m} ${p}`);
  };

  // ── folder links, contents, unfiling (simplified apps/server/src/routes/folders.ts) ──
  const chainOf = (f: FakeFolder): FakeFolder[] => {
    const chain: FakeFolder[] = [];
    for (let x: FakeFolder | undefined = f; x; x = x.parentId ? folders.get(x.parentId) : undefined)
      chain.unshift(x);
    return chain;
  };
  const linkRole = (f: FakeFolder, token: string | null): "viewer" | "editor" | null => {
    if (!token) return null;
    for (const x of chainOf(f))
      for (const [role, l] of x.links ?? [])
        if (
          token
            .split(",")
            .map((t) => t.trim())
            .includes(l.token)
        )
          return role;
    return null;
  };
  /** In a workspace: the folder or one above it is shared. */
  const inWorkspace = (f: FakeFolder): boolean => chainOf(f).some((x) => x.shared);
  /** The caller's role on a folder: a grant (or personal ownership), or a presented folder link. */
  const orgRole = (f: FakeFolder, user: FakeUser | null, token: string | null): DocRole | null => {
    const member = user ? (folderRole(f, user.id)?.role ?? null) : null;
    const viaLink = linkRole(f, token);
    if (!member) return viaLink;
    if (!viaLink) return member;
    return RANK[member] >= RANK[viaLink] ? member : viaLink;
  };
  const atLeast = (r: DocRole | null, min: DocRole): boolean => !!r && RANK[r] >= RANK[min];
  /** Returns true when it answered. */
  const folderWorkspaceRoute = (
    res: ServerResponse,
    m: string,
    p: string,
    user: FakeUser | null,
    body: FakeBody | undefined,
    token: string | null,
  ): boolean => {
    const match = /^\/api\/folders\/([^/]+)\/(links|contents|docs)(?:\/([^/]+))?$/.exec(p);
    if (!match) return false;
    const f = folders.get(decodeURIComponent(match[1]!));
    const member = f && user ? folderRole(f, user.id) : null;
    const viaLink = f ? linkRole(f, token) : null;
    if (!f || (!member && !viaLink)) return (fail(res, 404, "not-found", "Folder not found"), true);
    const owner = member?.role === "owner";
    const target = match[3] ? decodeURIComponent(match[3]) : undefined;
    if (match[2] === "contents" && m === "GET") {
      const role = member && (!viaLink || RANK[member.role] >= RANK[viaLink]) ? member.role : viaLink!;
      send(res, 200, {
        folder: {
          id: f.id,
          name: f.name,
          parentId: f.parentId,
          workspaceId: chainOf(f).find((x) => x.shared)?.id ?? null,
          shared: !!f.shared,
        },
        role,
        via: member ? "member" : "link",
        path: chainOf(f)
          .slice(0, -1)
          .map((x) => ({ id: x.id, name: x.name })),
        folders: [...folders.values()]
          .filter((c) => c.parentId === f.id)
          .map((c) => ({
            id: c.id,
            name: c.name,
            parentId: f.id,
            docCount: c.docs?.size ?? 0,
            children: [],
          })),
        docs: [...(f.docs ?? [])].flatMap(([id, by]) => {
          const d = docs.get(id);
          if (!d) return [];
          const u = users.get(by);
          return [
            {
              id,
              url: `${base}/d/${id}`,
              title: d.title,
              role,
              linkMode: d.linkMode ?? "link",
              version: d.versions.length,
              lastActivity: { at: d.createdAt, kind: "created", by: null },
              openThreads: 0,
              addedBy: u ? ref(u) : null,
              addedAt: d.createdAt,
            },
          ];
        }),
      });
      return true;
    }
    if (!user) return (fail(res, 401, "login-required", "Log in first"), true);
    if (!member) return (fail(res, 404, "not-found", "Folder not found"), true);
    if (match[2] === "docs" && target && m === "DELETE") {
      if (!owner) return (fail(res, 403, "forbidden", "Removing needs the owner role"), true);
      if (!f.docs?.delete(target)) return (fail(res, 404, "not-found", "Not in that folder"), true);
      send(res, 200, { ok: true });
      return true;
    }
    if (match[2] !== "links") return false;
    if (!owner) return (fail(res, 403, "forbidden", "Only an owner can manage the folder's links"), true);
    f.links ??= new Map();
    const toLink = (role: "viewer" | "editor", l: { id: string; token: string; createdAt: string }) => ({
      id: l.id,
      role,
      token: l.token,
      url: `${base}/f/${f.id}#${l.token}`,
      createdBy: ref(user),
      createdAt: l.createdAt,
    });
    if (!target && m === "GET") {
      send(res, 200, { links: [...f.links].map(([r, l]) => toLink(r, l)) });
      return true;
    }
    if (!target && m === "PUT") {
      const role = body!.role as "viewer" | "editor";
      if (role !== "viewer" && role !== "editor")
        return (fail(res, 400, "invalid-request", "bad role"), true);
      f.shared = true;
      f.members ??= new Map([[f.userId, "owner"]]);
      const l = { id: rid(12), token: `sdf_${rid(12)}.${rid(43)}`, createdAt: new Date().toISOString() };
      f.links.set(role, l);
      send(res, 200, toLink(role, l));
      return true;
    }
    if (target && m === "DELETE") {
      if (!f.links.delete(target as "viewer" | "editor"))
        return (fail(res, 404, "not-found", "No such link"), true);
      send(res, 200, { ok: true });
      return true;
    }
    return false;
  };

  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw ? (JSON.parse(raw) as FakeBody) : undefined;
    const url = new URL(req.url ?? "/", base);
    requests.push({ method: req.method ?? "", path: url.pathname + url.search, headers: req.headers, body });
    const m = req.method;
    const p = url.pathname;
    const faHeader = req.headers[HEADERS.folderAccess];
    const folderToken = typeof faHeader === "string" ? faHeader : null;

    if (p.startsWith("/redir/")) {
      res.writeHead(307, {
        location: `${settings.redirectTo ?? base}${p.slice("/redir".length)}${url.search}`,
      });
      return res.end();
    }
    if (m === "GET" && p === "/api/health") return send(res, 200, { ok: true });
    const failIdx = settings.failNext.findIndex((f) => f.method === m && f.path === p);
    if (failIdx >= 0) {
      const [f] = settings.failNext.splice(failIdx, 1);
      return fail(res, f!.status, f!.error, `injected failure of ${m} ${p}`);
    }

    // ── accounts ──
    let user: FakeUser | null = null;
    let currentToken: FakeToken | null = null;
    const authz = req.headers.authorization;
    if (settings.authEnabled && typeof authz === "string") {
      const t = tokens.get(/^Bearer (\S+)$/.exec(authz)?.[1] ?? "");
      if (!t) return fail(res, 401, "invalid-token", "Unknown, revoked or expired token");
      t.lastUsedAt = new Date().toISOString();
      currentToken = t;
      user = users.get(t.userId) ?? null;
    }
    if (m === "GET" && p === "/api/about") {
      return send(res, 200, {
        imprint: null,
        sourceUrl: "https://example.org/src",
        auth: settings.authEnabled
          ? {
              providers: [{ name: "kc", label: "Company SSO" }],
              requireLoginForUpload: settings.requireLoginForUpload,
            }
          : null,
      });
    }
    if (p.startsWith("/api/folders/")) {
      if (!settings.authEnabled) return fail(res, 404, "not-found", "No such route");
      const fa = req.headers[HEADERS.folderAccess];
      const handled = folderWorkspaceRoute(
        res,
        m ?? "GET",
        p,
        user,
        body,
        typeof fa === "string" ? fa : null,
      );
      if (handled) return;
      if (!user) return fail(res, 401, "login-required", "Log in first");
      return folderMembersRoute(res, m ?? "GET", p, user, body);
    }
    if (p.startsWith("/api/auth/") || p === "/api/me" || p.startsWith("/api/me/")) {
      if (!settings.authEnabled) return fail(res, 404, "not-found", "No such route");
      if (m === "POST" && p === "/api/auth/device") {
        const dev = {
          deviceCode: "dc_" + rid(24),
          userCode: "WDJB-MJHT",
          deviceName: body!.deviceName,
          polls: 0,
          used: false,
        };
        devices.push(dev);
        return send(res, 200, {
          deviceCode: dev.deviceCode,
          userCode: dev.userCode,
          verificationUrl: `${base}/activate`,
          verificationUrlComplete: `${base}/activate?code=${dev.userCode}`,
          interval: settings.deviceInterval,
          expiresIn: settings.deviceExpiresIn,
        });
      }
      if (m === "POST" && p === "/api/auth/device/token") {
        const dev = devices.find((x) => x.deviceCode === body?.deviceCode);
        if (!dev || dev.used) return send(res, 200, { status: "expired" });
        const status = settings.deviceScript[dev.polls++];
        if (status) return send(res, 200, { status });
        const approver = users.get(settings.deviceUserId ?? "") ?? [...users.values()][0]!;
        dev.used = true;
        const token = issueToken(approver.id, "cli", dev.deviceName);
        const { createdAt: _c, ...u } = approver;
        return send(res, 200, { status: "approved", token, user: u });
      }
      if (!user) return fail(res, 401, "login-required", "Log in first");
      if (p === "/api/me" && m === "GET") {
        return send(res, 200, { ...user, lastLoginAt: null, identities: [{ provider: "kc" }] });
      }
      if (p === "/api/me/tokens") {
        if (m === "GET") {
          const list: AuthTokenInfo[] = [...tokens.values()]
            .filter((t) => t.userId === user.id)
            .map(({ token, userId: _u, ...t }) => ({ ...t, current: token === currentToken!.token }));
          return send(res, 200, { tokens: list });
        }
        if (m === "POST") {
          const token = issueToken(user.id, "pat", body!.name);
          const t = tokens.get(token)!;
          t.expiresAt = expires(body!.expiresIn);
          const { token: _t, userId: _u, ...info } = t;
          return send(res, 201, { token, info: { ...info, current: false } });
        }
      }
      const tm = /^\/api\/me\/tokens\/([^/]+)$/.exec(p);
      if (tm && m === "DELETE") {
        const t = [...tokens.values()].find((x) => x.id === tm[1] && x.userId === user.id);
        if (!t) return fail(res, 404, "not-found", "No such token");
        tokens.delete(t.token);
        return send(res, 200, { ok: true, id: t.id, revoked: true });
      }
      if (p === "/api/me/docs" && m === "GET") {
        const list = url.searchParams.get("list") ?? "mine";
        const folder = url.searchParams.get("folder");
        if (folder && folder !== "root" && folders.get(folder)?.userId !== user.id)
          return fail(res, 404, "not-found", "No such folder");
        const rows: DocListItem[] = [];
        for (const d of docs.values()) {
          const item = listItem(user, d, folderToken);
          if (!item || item.list !== list) continue;
          if (folder === "root" && item.folderId !== null) continue;
          if (folder && folder !== "root" && item.folderId !== folder) continue;
          rows.push(item);
        }
        // As the server (doclist.ts): Recent newest-opened first, capped; My docs by last activity.
        if (list === "recent") {
          rows.sort((a, b) => Date.parse(b.lastOpenedAt ?? "0") - Date.parse(a.lastOpenedAt ?? "0"));
          rows.splice(LIMITS.maxRecentDocs);
        } else {
          rows.sort(
            (a, b) =>
              Date.parse(b.lastActivity?.at ?? "0") - Date.parse(a.lastActivity?.at ?? "0") ||
              a.id.localeCompare(b.id),
          );
        }
        return send(res, 200, { list, folder: folder ?? null, docs: rows });
      }
      if (p === "/api/me/docs/import" && m === "POST") {
        const results = body!.docs.map(({ id, editToken }) => {
          const d = docs.get(id);
          if (!d) return { id, status: "not-found" as const };
          if (d.editToken !== editToken) return { id, status: "invalid-token" as const };
          // As the server: a grant ranking at least editor stays; a viewer is upgraded to a token grant.
          const cur = d.members.get(user.id);
          if (cur && (cur === "token" || DOC_ROLE_RANK[cur] >= DOC_ROLE_RANK.editor))
            return { id, status: "already" as const };
          d.members.set(user.id, "token");
          return { id, status: "imported" as const };
        });
        return send(res, 200, {
          ok: true,
          results,
          imported: results.filter((r) => r.status === "imported").length,
        });
      }
      const dlm = /^\/api\/me\/docs\/([^/]+)$/.exec(p);
      if (dlm && m === "PATCH") {
        const d = docs.get(dlm[1]!);
        const key = udKey(user.id, dlm[1]!);
        if (!d || !listItem(user, d, folderToken)) return fail(res, 404, "not-found", "Not in your doc list");
        const member = d.members.has(user.id);
        const entry = userDocs.get(key) ?? { folderId: null, pinned: false, lastOpenedAt: null };
        let personal = body!.folderId !== undefined;
        const into = body!.folderId ? folders.get(body!.folderId) : undefined;
        const fromId = body!.fromFolderId;
        const from = fromId ? folders.get(fromId) : undefined;
        if (fromId && (!from || !from.docs?.has(d.id) || !orgRole(from, user, folderToken)))
          return fail(res, 404, "not-found", "Document in that folder not found");
        if (into && inWorkspace(into)) {
          // As the server (placeDoc): editor of the target; leaving another workspace needs owner there.
          if (!atLeast(orgRole(into, user, folderToken), "editor"))
            return fail(
              res,
              into && orgRole(into, user, folderToken) ? 403 : 404,
              "forbidden",
              "Needs the editor role there",
            );
          const ws = (f: FakeFolder) => chainOf(f).find((x) => x.shared)?.id;
          const auto = from
            ? undefined
            : placementsOf(user, d, folderToken).filter(
                (pl) =>
                  pl.folderId !== into.id &&
                  ws(folders.get(pl.folderId)!) === ws(into) &&
                  atLeast(orgRole(folders.get(pl.folderId)!, user, folderToken), "editor"),
              );
          const src = from ?? (auto?.length === 1 ? folders.get(auto[0]!.folderId) : undefined);
          if (src) {
            const need = ws(src) === ws(into) ? "editor" : "owner";
            if (!atLeast(orgRole(src, user, folderToken), need))
              return fail(res, 403, "forbidden", `Moving it out of that folder needs the ${need} role`);
            const by = src.docs!.get(d.id)!;
            src.docs!.delete(d.id);
            (into.docs ??= new Map()).set(d.id, ws(src) === ws(into) ? by : user.id);
          } else (into.docs ??= new Map()).set(d.id, user.id);
          personal = false;
        } else {
          if (body!.folderId !== undefined && body!.folderId !== null && into?.userId !== user.id)
            return fail(res, 404, "not-found", "No such folder");
          if (from) {
            // Out of a workspace into a personal place: owners of the folder it leaves only.
            if (folderRole(from, user.id)?.role !== "owner")
              return fail(res, 403, "forbidden", "Taking a doc out of a shared folder needs the owner role");
            from.docs!.delete(d.id);
          }
        }
        if (personal) {
          entry.folderId = body!.folderId ?? null;
          // As the server: filing a Recent doc pins it only into a folder, not to the top level.
          if (!member && body!.folderId !== null) entry.pinned = true;
        }
        if (body!.pinned === true) entry.pinned = true;
        else if (body!.pinned === false) {
          entry.pinned = false;
          if (!member) entry.folderId = null;
        }
        if (personal || body!.pinned !== undefined) userDocs.set(key, entry);
        return send(res, 200, listItem(user, d, folderToken));
      }
      if (p === "/api/me/folders") {
        // Personal folders and those shared with the user (with role and workspace, as the server sends).
        const mineF = [...folders.values()].filter((f) => folderRole(f, user.id));
        const wsOf = (f: FakeFolder) => chainOf(f).find((x) => x.shared)?.id ?? null;
        const node = (f: FakeFolder): FolderNode => ({
          id: f.id,
          name: f.name,
          parentId: f.parentId,
          docCount:
            wsOf(f) !== null
              ? (f.docs?.size ?? 0)
              : [...userDocs].filter(([k, v]) => k.startsWith(user.id + "|") && v.folderId === f.id).length,
          ...(f.shared ? { shared: true } : {}),
          ...(wsOf(f) !== null
            ? { role: orgRole(f, user, folderToken) ?? "viewer", workspaceId: wsOf(f) }
            : {}),
          children: mineF
            .filter((c) => c.parentId === f.id)
            .sort((a, b) => a.name.localeCompare(b.name))
            .map(node),
        });
        if (m === "GET")
          return send(res, 200, {
            folders: mineF
              .filter((f) => f.parentId === null || !mineF.some((x) => x.id === f.parentId))
              .sort((a, b) => a.name.localeCompare(b.name))
              .map(node),
          });
        if (m === "POST") {
          const parentId = body!.parentId ?? null;
          const parent = parentId ? folders.get(parentId) : undefined;
          // A personal parent of the caller's, or a workspace folder they edit (a grant or a link).
          const allowed =
            !parentId ||
            (parent &&
              (inWorkspace(parent)
                ? atLeast(orgRole(parent, user, folderToken), "editor")
                : parent.userId === user.id));
          if (!allowed) return fail(res, 404, "not-found", "No such parent folder");
          if (
            [...folders.values()].some(
              (f) => f.parentId === parentId && f.name === body!.name && (parentId || f.userId === user.id),
            )
          )
            return fail(res, 409, "folder-exists", "A folder with this name exists here");
          const f: FakeFolder = {
            id: "f_" + rid(8),
            userId: parent && inWorkspace(parent) ? parent.userId : user.id,
            parentId,
            name: body!.name,
          };
          folders.set(f.id, f);
          return send(res, 201, node(f));
        }
      }
      const fm = /^\/api\/me\/folders\/([^/]+)$/.exec(p);
      if (fm) {
        const f = folders.get(fm[1]!);
        const r = f ? orgRole(f, user, folderToken) : null;
        if (!f || !r) return fail(res, 404, "not-found", "No such folder");
        // As the server: rename and move within a workspace as an editor; delete as an owner.
        if (m === "DELETE" ? r !== "owner" : !atLeast(r, "editor"))
          return fail(res, 403, "forbidden", "Needs a higher role on the folder");
        const siblings = (parentId: string | null): FakeFolder[] =>
          [...folders.values()].filter(
            (x) => (parentId !== null || x.userId === user.id) && x.parentId === parentId && x.id !== f.id,
          );
        if (m === "PATCH") {
          const parentId = body!.parentId === undefined ? f.parentId : body!.parentId;
          const name = body!.name ?? f.name;
          for (let a: string | null = parentId; a; a = folders.get(a)?.parentId ?? null)
            if (a === f.id) return fail(res, 400, "folder-cycle", "Cannot move a folder into itself");
          if (siblings(parentId).some((x) => x.name === name))
            return fail(res, 409, "folder-exists", "A folder with this name exists there");
          f.parentId = parentId;
          f.name = name;
          return send(res, 200, { id: f.id, name: f.name, parentId: f.parentId, docCount: 0, children: [] });
        }
        if (m === "DELETE") {
          for (const x of folders.values()) if (x.parentId === f.id) x.parentId = f.parentId;
          for (const v of userDocs.values()) if (v.folderId === f.id) v.folderId = f.parentId;
          folders.delete(f.id);
          return send(res, 200, { ok: true, id: f.id, deleted: true });
        }
      }
      return fail(res, 404, "not-found", `No route ${m} ${p}`);
    }
    if (m === "POST" && p === "/api/check") {
      const files = body!.files;
      const issues = policy(files);
      const r: CheckResponse = {
        ok: issues.length === 0,
        issues,
        pages: pages(files),
        totalBytes: files.reduce((n, f) => n + Buffer.byteLength(f.content), 0),
        limits: {
          maxTotalBytes: 4 * 1024 * 1024,
          maxPages: 50,
          maxPdfBytes: 20 * 1024 * 1024,
          maxPdfPages: 100,
        },
      };
      return send(res, 200, r);
    }
    if (m === "POST" && p === "/api/docs") {
      if (settings.authEnabled && settings.requireLoginForUpload && !user)
        return fail(res, 401, "login-required", "This server requires a login to upload");
      if ((body!.folderId !== undefined || body!.linkMode !== undefined) && !user)
        return fail(res, 401, "login-required", "folderId and linkMode need a login");
      const into = body!.folderId ? folders.get(body!.folderId) : undefined;
      const intoRole = into && user ? orgRole(into, user, folderToken) : null;
      if (body!.folderId && (!intoRole || (!inWorkspace(into!) && into!.userId !== user?.id)))
        return fail(res, 404, "not-found", "No such folder");
      if (body!.folderId && inWorkspace(into!) && !atLeast(intoRole, "editor"))
        return fail(res, 403, "forbidden", "Uploading into the folder needs the editor role");
      if (body!.linkMode === "restricted" && body!.password)
        return fail(res, 400, "invalid-request", "restricted docs have no password");
      const files = body!.files;
      const issues = policy(files);
      if (issues.length)
        return fail(res, 422, "policy-violation", "The upload violates the publishing policy", issues);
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
        // A shared folder's new docs are restricted unless asked otherwise.
        linkMode: body!.linkMode ?? (into && inWorkspace(into) && !body!.password ? "restricted" : "link"),
        members: new Map(),
        invites: new Map(),
        requests: new Map(),
      };
      docs.set(d.id, d);
      if (user) {
        d.members.set(user.id, "owner");
        const ws = !!into && inWorkspace(into);
        if (ws) (into.docs ??= new Map()).set(d.id, user.id);
        userDocs.set(udKey(user.id, d.id), {
          folderId: ws ? null : (body!.folderId ?? null),
          pinned: false,
          lastOpenedAt: now,
        });
      }
      const reply = (): void =>
        send(res, 201, { ...receipt(d, "created", "owner", true), editToken: d.editToken });
      if (settings.createBarrier > 0) {
        held.push(reply);
        if (held.length >= settings.createBarrier) {
          const all = held;
          held = [];
          settings.createBarrier = 0;
          for (const r of all) r();
        }
        return;
      }
      return reply();
    }

    const dm = /^\/api\/docs\/([^/]+)(\/.*)?$/.exec(p);
    if (!dm) return fail(res, 404, "not-found", "No such route");
    const d = docs.get(dm[1]!);
    if (!d) return fail(res, 404, "not-found", "Document not found");
    const rest = dm[2] ?? "";
    const editTokenOk = req.headers[HEADERS.editToken] === d.editToken;
    // Proving the edit token while logged in records a `token` grant.
    if (user && editTokenOk && !d.members.has(user.id)) d.members.set(user.id, "token");
    const tokenHeader = req.headers[HEADERS.accessToken];
    const passwordOk =
      !d.password ||
      req.headers[HEADERS.password] === d.password ||
      (typeof tokenHeader === "string" && accessTokens.get(tokenHeader) === d.id);
    const memberRole = user ? (d.members.get(user.id) ?? null) : null;
    let role: DocRole | null =
      memberRole === "token" ? (owned(d) ? "editor" : "owner") : (memberRole as DocRole | null);
    if (editTokenOk) role = maxRole(role, owned(d) ? "editor" : "owner");
    // Folder links of shared folders filing the doc (simplified: the link's role, never owner).
    for (const f of folders.values())
      if (f.docs?.has(d.id)) {
        const viaLink = linkRole(f, folderToken);
        if (viaLink) role = maxRole(role, viaLink);
      }
    if (!role && d.linkMode === "link" && passwordOk) role = "viewer";
    const owner = role === "owner";
    const access = role !== null;
    if (user && access) {
      const key = udKey(user.id, d.id);
      const ud = userDocs.get(key) ?? { folderId: null, pinned: false, lastOpenedAt: null };
      ud.lastOpenedAt = new Date().toISOString();
      userDocs.set(key, ud);
    }
    const isAccountOwner = !!user && d.members.get(user.id) === "owner";
    const needRole = (min: DocRole): boolean => {
      if (!needAccess()) return false;
      if (role && maxRole(role, min) === role) return true;
      fail(res, 403, "forbidden", `This action needs the ${min} role or the edit token`);
      return false;
    };
    const needOwner = (): boolean => needRole("owner");
    function needAccess(): boolean {
      if (access) return true;
      if (d!.linkMode === "restricted")
        fail(res, 403, "restricted", "This document is restricted to people its owners added");
      else fail(res, 401, "locked", "This document is password-protected");
      return false;
    }
    const memberView = (id: string, r: MemberRole, withEmail: boolean): DocMember => {
      const u = users.get(id)!;
      return {
        user: { ...ref(u), ...(withEmail ? { email: u.email } : {}) },
        role: r,
        grantedBy: null,
        createdAt: d.createdAt,
      };
    };

    if (rest === "") {
      if (m === "GET") {
        if (!access && d.linkMode === "restricted")
          return send(res, 200, {
            id: d.id,
            locked: true,
            protected: false,
            reason: "restricted",
            canRequestAccess: !!user,
            ...(user ? { accessRequested: d.requests.has(user.id) } : {}),
          });
        if (!access)
          return send(res, 200, {
            id: d.id,
            locked: true,
            protected: true,
            ...(settings.authEnabled ? { reason: "password" } : {}),
          });
        return send(res, 200, meta(d, owner, accountMeta(d, role, editTokenOk, user)));
      }
      if (m === "PUT") {
        if (!needRole("editor")) return;
        // As the server: password and expiry are owner settings, also along with a new version.
        if ((body!.password !== undefined || body!.expiresIn !== undefined) && role !== "owner")
          return fail(res, 403, "forbidden", "Setting the password or expiry needs the owner role");
        if (body!.password !== undefined && d.linkMode === "restricted")
          return fail(res, 400, "invalid-request", "A restricted doc cannot have a password");
        const files = body!.files;
        const issues = policy(files);
        if (issues.length)
          return fail(res, 422, "policy-violation", "The upload violates the publishing policy", issues);
        // Settings in the upload body apply atomically with the new version — also when unchanged.
        if (body!.password !== undefined) d.password = body!.password;
        if (body!.expiresIn !== undefined) d.expiresAt = expires(body!.expiresIn);
        if (body!.title !== undefined) d.title = body!.title;
        if (body!.description !== undefined) d.description = body!.description;
        if (hash(files) === latest(d).hash)
          return send(res, 200, receipt(d, "unchanged", role ?? "editor", editTokenOk));
        const now = new Date().toISOString();
        d.versions.push({ version: latest(d).version + 1, files, hash: hash(files), createdAt: now });
        d.updatedAt = now;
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
        return send(res, 200, {
          ...receipt(d, "updated", role ?? "editor", editTokenOk),
          comments: { anchored, outdated },
        });
      }
      if (m === "PATCH") {
        const ownerFields = body!.password !== undefined || body!.expiresIn !== undefined;
        if (!needRole(ownerFields ? "owner" : "editor")) return;
        if (body!.linkMode !== undefined) {
          if (!isAccountOwner) return fail(res, 403, "forbidden", "Only owners can change the link mode");
          if (body!.linkMode === "restricted" && !owned(d))
            return fail(res, 409, "no-owner", "Only docs with an owner can be restricted");
          if (body!.linkMode === "restricted" && body!.password)
            return fail(res, 400, "invalid-request", "restricted docs have no password");
          d.linkMode = body!.linkMode;
          if (d.linkMode === "restricted") d.password = null;
        }
        if (body!.password !== undefined) d.password = body!.password;
        if (body!.expiresIn !== undefined) d.expiresAt = expires(body!.expiresIn);
        if (body!.title !== undefined) d.title = body!.title;
        return send(res, 200, meta(d, owner, accountMeta(d, role, editTokenOk, user)));
      }
      if (m === "DELETE") {
        if (!needOwner()) return;
        docs.delete(d.id);
        return send(res, 200, { ok: true, id: d.id, deleted: true });
      }
    }
    if (settings.authEnabled && rest === "/members") {
      if (!user) return fail(res, 401, "login-required", "Log in first");
      if (m === "GET") {
        if (!memberRole) return fail(res, 403, "forbidden", "Members only");
        const isOwner = memberRole === "owner";
        const r: DocMembersResponse = {
          linkMode: d.linkMode,
          // As the server: owners first, then editors, viewers, token holders.
          members: [...d.members]
            .sort(([, a], [, b]) => MEMBER_ORDER[a] - MEMBER_ORDER[b])
            .map(([id, mr]) => memberView(id, mr, isOwner)),
          invites: isOwner
            ? [...d.invites].map(([email, ir]) => ({
                email,
                role: ir,
                grantedBy: null,
                createdAt: d.createdAt,
              }))
            : [],
          requests: isOwner
            ? [...d.requests].map(([id, at]) => {
                const u = users.get(id)!;
                return { user: { ...ref(u), email: u.email, emailVerified: u.emailVerified }, createdAt: at };
              })
            : [],
          role: role ?? "viewer",
        };
        return send(res, 200, r);
      }
      if (m === "PUT") {
        if (!isAccountOwner) return fail(res, 403, "forbidden", "Owners only");
        const email = body!.email?.toLowerCase();
        const target = body!.userId
          ? users.get(body!.userId)
          : // Newest first: tests add users with the same email in every test.
            [...users.values()].reverse().find((u) => u.emailVerified && u.email?.toLowerCase() === email);
        if (!target && body!.userId) return fail(res, 404, "not-found", "No such user");
        // As the server (by user id): only existing members and pending requesters; new people by email.
        if (body!.userId && !d.members.has(body!.userId) && !d.requests.has(body!.userId))
          return fail(
            res,
            404,
            "not-found",
            "Not a member or requester of this doc; add new people by email",
          );
        if (!target) {
          d.invites.set(email!, body!.role);
          return send(res, 200, {
            ok: true,
            status: "invited",
            invite: { email, role: body!.role, grantedBy: ref(user), createdAt: new Date().toISOString() },
          });
        }
        if (target.id === user.id && body!.role !== "owner" && owners(d).length === 1)
          return fail(res, 409, "last-owner", "A doc keeps at least one owner");
        d.members.set(target.id, body!.role);
        d.requests.delete(target.id);
        if (target.emailVerified && target.email) d.invites.delete(target.email.toLowerCase());
        return send(res, 200, {
          ok: true,
          status: "granted",
          member: memberView(target.id, body!.role, true),
        });
      }
    }
    const mm = /^\/(members|invites|access-requests)\/([^/]+)$/.exec(rest);
    if (settings.authEnabled && mm && m === "DELETE") {
      if (!user) return fail(res, 401, "login-required", "Log in first");
      const id = decodeURIComponent(mm[2]!);
      if (!isAccountOwner && id !== user.id) return fail(res, 403, "forbidden", "Owners only");
      if (mm[1] === "members") {
        if (!d.members.has(id)) return fail(res, 404, "not-found", "Not a member");
        if (d.members.get(id) === "owner" && owners(d).length === 1)
          return fail(res, 409, "last-owner", "A doc keeps at least one owner");
        d.members.delete(id);
        d.webhooks = d.webhooks.filter((h) => !(h.creator.kind === "account" && h.creator.userId === id));
      } else if (mm[1] === "invites") {
        if (!d.invites.delete(id.toLowerCase())) return fail(res, 404, "not-found", "No such invite");
      } else if (!d.requests.delete(id)) return fail(res, 404, "not-found", "No such request");
      return send(res, 200, { ok: true });
    }
    if (m === "POST" && rest === "/unlock") {
      if (settings.rateLimitUnlock)
        return fail(res, 429, "rate-limited", "Too many unlock attempts; try again in a minute");
      // As the server: the edit token is exchanged without a body; a restricted doc has no password.
      if (editTokenOk) {
        const token = "sda_" + rid(24);
        accessTokens.set(token, d.id);
        return send(res, 200, { ok: true, accessToken: token });
      }
      if (d.linkMode === "restricted")
        return fail(res, 403, "restricted", "This document is restricted to people its owners added");
      if (typeof body?.password !== "string" || !body.password)
        return fail(res, 400, "invalid-request", "password is required");
      if (d.password && body.password !== d.password)
        return fail(res, 401, "wrong-password", "Wrong password");
      const token = "sda_" + rid(24);
      accessTokens.set(token, d.id);
      return send(res, 200, { ok: true, accessToken: token });
    }
    if (m === "GET" && rest === "/source") {
      if (!needAccess()) return;
      if (settings.sourceOverride !== undefined) return send(res, 200, settings.sourceOverride);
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
        // Like the server: the shared contract decides (e.g. only a drawing may have an empty body).
        const valid = createCommentSchema.safeParse(body);
        if (!valid.success)
          return fail(res, 400, "invalid-request", valid.error.issues[0]?.message ?? "Invalid request");
        const now = new Date().toISOString();
        let parentId: string | null = body!.parentId ?? null;
        if (parentId) {
          const parent = d.comments.find((c) => c.id === parentId);
          if (!parent) return fail(res, 404, "not-found", "Parent comment not found");
          parentId = parent.parentId ?? parent.id;
        }
        const requested = body!.anchor ?? null;
        let anchor: Anchor | null = null;
        if (requested) {
          const v = latest(d);
          const page = requested.page ? v.files.find((f) => f.path === requested.page) : entryOf(v.files);
          if (!page) return fail(res, 422, "anchor-not-found", `Page ${requested.page} does not exist`);
          anchor = { ...requested, page: page.path };
          if (anchor.type === "text") {
            const text = pageText(page);
            const count = text.split(anchor.exact).length - 1;
            if (count === 0) return fail(res, 422, "anchor-not-found", `Quote not found on ${page.path}`);
            if (count > 1)
              return fail(res, 422, "anchor-ambiguous", `Quote occurs ${count} times on ${page.path}`);
          }
        }
        const c: Comment = {
          id: "c_" + rid(10),
          docId: d.id,
          parentId,
          body: valid.data.body,
          author: user
            ? {
                ...body!.author,
                ...(body!.author.kind === "human" ? { name: user.name } : {}),
                account: ref(user),
              }
            : body!.author,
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
          snapshot:
            !parentId &&
            (anchor?.type === "region" || anchor?.type === "drawing") &&
            valid.data.snapshot === "declined"
              ? { state: "declined" }
              : null,
          images: [],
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
      if (m === "DELETE" && !cm[2]) {
        if (!owner && url.searchParams.get("authorId") !== c.author.id)
          return fail(res, 403, "forbidden", "Not your comment");
        d.comments = d.comments.filter((x) => x.id !== c.id && x.parentId !== c.id);
        return send(res, 200, { ok: true, id: c.id, deleted: true });
      }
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
        if (r.authors.some((a) => a.id === author.id))
          r.authors = r.authors.filter((a) => a.id !== author.id);
        else r.authors.push({ id: author.id, name: author.name });
        c.reactions = c.reactions.filter((x) => x.authors.length);
        return send(res, 200, c);
      }
    }
    // Webhooks: anyone with access adds; editors, owners and the edit token see all, others their own.
    const hookToken = req.headers[HEADERS.webhookToken];
    const isMine = (h: FakeWebhook): boolean =>
      (h.creator.kind === "account" && !!user && h.creator.userId === user.id) ||
      (h.creator.kind === "anonymous" && h.creator.token === hookToken) ||
      (h.creator.kind === "edit-token" && editTokenOk);
    const seesAll = role === "editor" || role === "owner";
    const view = (h: FakeWebhook): Webhook => {
      const { creator, ...rest } = h;
      return {
        ...rest,
        createdBy:
          creator.kind === "account"
            ? { kind: "account", account: ref(users.get(creator.userId)!) }
            : { kind: creator.kind },
        mine: isMine(h),
      };
    };
    if (rest === "/webhooks") {
      if (!needAccess()) return;
      if (m === "GET") return send(res, 200, d.webhooks.filter((h) => seesAll || isMine(h)).map(view));
      if (m === "POST") {
        let creator: Creator;
        let manageToken: string | undefined;
        // As the server: an account first, else the edit token, else an anonymous visitor.
        if (user) creator = { kind: "account", userId: user.id };
        else if (editTokenOk) creator = { kind: "edit-token" };
        // As the server: a presented webhook token is reused as is, even when it manages no webhook
        // (any more); only a caller without one gets a new token.
        else if (typeof hookToken === "string" && hookToken)
          creator = { kind: "anonymous", token: hookToken };
        else creator = { kind: "anonymous", token: (manageToken = "sdw_" + rid(32)) };
        const h: FakeWebhook = {
          id: "wh_" + rid(8),
          url: body!.url,
          events: body!.events ?? webhookEventSchema.options,
          hasSecret: !!body!.secret,
          createdAt: new Date().toISOString(),
          lastStatus: null,
          lastDeliveryAt: null,
          creator,
        };
        d.webhooks.push(h);
        const v = view(h);
        return send(res, 201, { ...v, mine: true, ...(manageToken ? { manageToken } : {}) });
      }
    }
    const wm = /^\/webhooks\/([^/]+)$/.exec(rest);
    if (wm && m === "DELETE") {
      if (!needAccess()) return;
      const h = d.webhooks.find((x) => x.id === wm[1]);
      if (!h || !(seesAll || isMine(h))) return fail(res, 404, "not-found", "Webhook not found");
      d.webhooks = d.webhooks.filter((x) => x.id !== wm[1]);
      return send(res, 200, { ok: true, id: wm[1], deleted: true });
    }
    return fail(res, 404, "not-found", `No route ${m} ${p}`);
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url: base,
    docs,
    requests,
    settings,
    users,
    tokens,
    folders,
    userDocs,
    devices,
    addUser,
    issueToken,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
