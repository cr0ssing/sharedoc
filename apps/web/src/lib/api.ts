import {
  HEADERS,
  type AboutResponse,
  type AccessRequestResponse,
  type CreateFolderRequest,
  type CreateTokenRequest,
  type CreateTokenResponse,
  type DeleteFolderResponse,
  type DeleteMeResponse,
  type DeviceApprovalInfo,
  type DeviceDecisionResponse,
  type OAuthConsentInfo,
  type OAuthDecisionResponse,
  type DocListItem,
  type DocListKind,
  type DocListPatch,
  type DocListResponse,
  type DocMembersResponse,
  type FolderContentsResponse,
  type FolderDocItem,
  type FolderGrantRequest,
  type FolderGrantResponse,
  type FolderLink,
  type FolderLinkAccessResponse,
  type FolderLinkRole,
  type FolderLinksResponse,
  type FolderMembersResponse,
  type FolderNode,
  type FolderTreeResponse,
  type GrantRequest,
  type GrantResponse,
  type ImportDocsRequest,
  type ImportDocsResponse,
  type LogoutResponse,
  type Me,
  type OkResponse,
  type RemoveFromListResponse,
  type RevokeTokenResponse,
  type RevokeTokensResponse,
  type SnapshotMeta,
  type TokenKind,
  type TokenListResponse,
  type UpdateFolderRequest,
  type ApiError,
  type Author,
  type CheckResponse,
  type Comment,
  type CommentListResponse,
  type CreateCommentRequest,
  type DocMeta,
  type DocSettings,
  type DocSource,
  type PageContent,
  type UnlockResponse,
  type UploadReceipt,
  type UploadRequest,
} from "@sharedoc/shared";
import { getEditToken } from "./owned";

export class ApiRequestError extends Error {
  status: number;
  code: string;
  issues: ApiError["issues"];
  constructor(status: number, code: string, message: string, issues?: ApiError["issues"]) {
    super(message);
    this.status = status;
    this.code = code;
    this.issues = issues;
  }
}

/**
 * How an access token from POST /unlock was obtained: with the password (`password`: opens a
 * link-mode doc past its password) or with the edit token (`edit`: also opens restricted docs and
 * survives password changes). The server tells them apart by itself; the client keeps the kind to know
 * when a password token has to be replaced by an edit one.
 */
export type AccessTokenKind = "password" | "edit";
interface AccessEntry {
  token: string;
  kind: AccessTokenKind;
}

/** Access tokens obtained via POST /unlock, kept for this tab (also sent as `?access=` on the WebSocket). */
const accessTokens = new Map<string, AccessEntry>();
try {
  const raw = sessionStorage.getItem("sharedoc:access");
  if (raw)
    for (const [k, v] of Object.entries(JSON.parse(raw) as Record<string, unknown>)) {
      const entry = parseAccessEntry(v);
      if (entry) accessTokens.set(k, entry);
    }
} catch {
  /* ignore */
}
/** A stored entry; older tabs kept the bare token (edit tokens of the real server start with `v1e.`). */
function parseAccessEntry(v: unknown): AccessEntry | null {
  if (typeof v === "string") return { token: v, kind: v.startsWith("v1e.") ? "edit" : "password" };
  if (v && typeof v === "object") {
    const { token, kind } = v as Partial<AccessEntry>;
    if (typeof token === "string" && (kind === "password" || kind === "edit")) return { token, kind };
  }
  return null;
}
function persistAccess() {
  try {
    sessionStorage.setItem("sharedoc:access", JSON.stringify(Object.fromEntries(accessTokens)));
  } catch {
    /* ignore */
  }
}
function rememberAccess(docId: string, token: string, kind: AccessTokenKind) {
  accessTokens.set(docId, { token, kind });
  persistAccess();
}
export function getAccessToken(docId: string) {
  return accessTokens.get(docId)?.token ?? null;
}
/** How this tab's access token for `docId` was obtained; null without one. */
export function getAccessTokenKind(docId: string): AccessTokenKind | null {
  return accessTokens.get(docId)?.kind ?? null;
}

function docHeaders(docId: string | null, editToken?: string): Record<string, string> {
  const h: Record<string, string> = {};
  if (!docId) return h;
  const edit = editToken ?? getEditToken(docId);
  if (edit) h[HEADERS.editToken] = edit;
  const access = accessTokens.get(docId);
  if (access) h[HEADERS.accessToken] = access.token;
  return h;
}

async function request<T>(
  method: string,
  path: string,
  opts: { body?: unknown; form?: FormData; docId?: string | null; editToken?: string } = {},
): Promise<T> {
  const headers: Record<string, string> = {
    accept: "application/json",
    ...docHeaders(opts.docId ?? null, opts.editToken),
  };
  // a FormData body sets its own multipart content type (with the boundary)
  if (opts.body !== undefined && !opts.form) headers["content-type"] = "application/json";
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers,
      credentials: "same-origin",
      body: opts.form ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
    });
  } catch {
    throw new ApiRequestError(
      0,
      "network",
      "Could not reach the server. Check your connection and try again.",
    );
  }
  if (!res.ok) {
    const err = ((await readJson(res)) ?? {}) as Partial<ApiError>;
    throw new ApiRequestError(
      res.status,
      typeof err.error === "string" ? err.error : `http-${res.status}`,
      typeof err.message === "string" ? err.message : `Request failed (${res.status})`,
      Array.isArray(err.issues) ? err.issues : undefined,
    );
  }
  return (await readJson(res)) as T;
}

/** The body as JSON; null when it is empty or not JSON (e.g. a proxy's HTML error page). */
async function readJson(res: Response): Promise<unknown> {
  const text = await res.text().catch(() => "");
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

const enc = encodeURIComponent;
const ownerUnlocks = new Map<string, Promise<UnlockResponse>>();

export const api = {
  about: () => request<AboutResponse>("GET", "/api/about"),
  check: (body: UploadRequest) => request<CheckResponse>("POST", "/api/check", { body }),
  createDoc: (body: UploadRequest) => request<UploadReceipt>("POST", "/api/docs", { body }),
  /** With `version`, `entry` and `pages` describe that version (404 when it does not exist). */
  getMeta: (id: string, version?: number) =>
    request<DocMeta>("GET", `/api/docs/${enc(id)}${version ? `?version=${version}` : ""}`, { docId: id }),
  /** Meta as seen with a candidate edit token (from an edit link) instead of the stored one. */
  getMetaWithEditToken: (id: string, editToken: string) =>
    request<DocMeta>("GET", `/api/docs/${enc(id)}`, { docId: id, editToken }),
  updateSettings: (id: string, body: DocSettings) =>
    request<DocMeta>("PATCH", `/api/docs/${enc(id)}`, { body, docId: id }),
  deleteDoc: (id: string) => request<unknown>("DELETE", `/api/docs/${enc(id)}`, { docId: id }),
  async unlock(id: string, password: string) {
    const res = await request<UnlockResponse>("POST", `/api/docs/${enc(id)}/unlock`, { body: { password } });
    rememberAccess(id, res.accessToken, "password");
    return res;
  },
  /**
   * Owner unlock: exchange this browser's edit token (sent as a header, no body) for an access
   * cookie + token, so the owner's WebSocket — which cannot carry headers — may join a protected room.
   */
  unlockAsOwner(id: string): Promise<UnlockResponse> {
    // Concurrent callers (meta load, socket recovery, StrictMode re-runs) share one request.
    let pending = ownerUnlocks.get(id);
    if (!pending) {
      pending = request<UnlockResponse>("POST", `/api/docs/${enc(id)}/unlock`, { docId: id })
        .then((res) => {
          rememberAccess(id, res.accessToken, "edit");
          return res;
        })
        .finally(() => ownerUnlocks.delete(id));
      ownerUnlocks.set(id, pending);
    }
    return pending;
  },
  getPage: (id: string, path: string | null, version: number | null) => {
    const q = new URLSearchParams();
    if (path) q.set("path", path);
    if (version) q.set("version", String(version));
    const s = q.toString();
    return request<PageContent>("GET", `/api/docs/${enc(id)}/pages${s ? `?${s}` : ""}`, { docId: id });
  },
  /** Original uploaded sources (Markdown / HTML as uploaded) of every page of one version. */
  getSource: (id: string, version: number | null) =>
    request<DocSource>("GET", `/api/docs/${enc(id)}/source${version ? `?version=${version}` : ""}`, {
      docId: id,
    }),
  /** One page's original file as uploaded (a PDF's bytes), with the doc's access headers. */
  /** The original file, with its Content-Disposition (it names the file as uploaded in that version). */
  getSourceFile: async (
    id: string,
    path: string,
    version: number | null,
  ): Promise<{ blob: Blob; disposition: string | null }> => {
    const q = new URLSearchParams({ path });
    if (version) q.set("version", String(version));
    let res: Response;
    try {
      res = await fetch(`/api/docs/${enc(id)}/source/file?${q}`, {
        headers: docHeaders(id),
        credentials: "same-origin",
      });
    } catch {
      throw new ApiRequestError(
        0,
        "network",
        "Could not reach the server. Check your connection and try again.",
      );
    }
    if (!res.ok) {
      const err = ((await readJson(res)) ?? {}) as Partial<ApiError>;
      throw new ApiRequestError(
        res.status,
        typeof err.error === "string" ? err.error : `http-${res.status}`,
        typeof err.message === "string" ? err.message : `Request failed (${res.status})`,
      );
    }
    return { blob: await res.blob(), disposition: res.headers.get("content-disposition") };
  },
  listComments: (id: string) =>
    request<CommentListResponse>("GET", `/api/docs/${enc(id)}/comments?status=all`, { docId: id }),
  /**
   * With a snapshot or images, the comment and its pictures go in one multipart request (see
   * `createCommentFieldsSchema`): a snapshot the server cannot store never fails the comment, an image
   * does.
   */
  createComment: (
    id: string,
    body: CreateCommentRequest,
    pictures?: { snapshot?: { blob: Blob; meta: SnapshotMeta } | null; images?: Blob[] },
  ) => {
    const images = pictures?.images ?? [];
    const snapshot = pictures?.snapshot ?? null;
    if (!snapshot && images.length === 0)
      return request<Comment>("POST", `/api/docs/${enc(id)}/comments`, { body, docId: id });
    const form = new FormData();
    form.set("comment", JSON.stringify(body));
    if (snapshot) {
      form.set("snapshot", snapshot.blob, "snapshot.jpg");
      form.set("snapshotMeta", JSON.stringify(snapshot.meta));
    }
    for (const image of images) form.append("image", image, "image.jpg");
    return request<Comment>("POST", `/api/docs/${enc(id)}/comments`, { form, body, docId: id });
  },
  /** Removes one image attached to a comment (author with `authorId`, or an owner). */
  removeImage: (id: string, cid: string, imageId: string, authorId: string) =>
    request<Comment>(
      "DELETE",
      `/api/docs/${enc(id)}/comments/${enc(cid)}/images/${enc(imageId)}?authorId=${enc(authorId)}`,
      { docId: id },
    ),
  /** Removes a root comment's picture for good (author with `authorId`, or an owner). */
  removeSnapshot: (id: string, cid: string, authorId: string) =>
    request<Comment>(
      "DELETE",
      `/api/docs/${enc(id)}/comments/${enc(cid)}/snapshot?authorId=${enc(authorId)}`,
      {
        docId: id,
      },
    ),
  /** A stored picture (`Snapshot.url`, `CommentImage.url`) with the document's access headers. */
  picture: async (docId: string, path: string, signal?: AbortSignal): Promise<Blob> => {
    if (!/^\/api\/docs\/[^/]+\/comments\/[^/]+\/(snapshot|images\/[^/]+)$/.test(path))
      throw new Error("not a picture path");
    const res = await fetch(path, { headers: docHeaders(docId), credentials: "same-origin", signal });
    if (!res.ok)
      throw new ApiRequestError(res.status, `http-${res.status}`, `Request failed (${res.status})`);
    return res.blob();
  },
  updateComment: (id: string, cid: string, body: { body?: string; resolved?: boolean; author: Author }) =>
    request<Comment>("PATCH", `/api/docs/${enc(id)}/comments/${enc(cid)}`, { body, docId: id }),
  deleteComment: (id: string, cid: string, authorId: string) =>
    request<unknown>("DELETE", `/api/docs/${enc(id)}/comments/${enc(cid)}?authorId=${enc(authorId)}`, {
      docId: id,
    }),
  react: (id: string, cid: string, emoji: string, author: Author) =>
    request<Comment>("POST", `/api/docs/${enc(id)}/comments/${enc(cid)}/reactions`, {
      body: { emoji, author },
      docId: id,
    }),
};

/** Endpoints of the optional login (they answer 404 while `AboutResponse.auth` is null). */
export const accountApi = {
  me: () => request<Me>("GET", "/api/me"),
  deleteMe: () => request<DeleteMeResponse>("DELETE", "/api/me"),
  logout: () => request<LogoutResponse>("POST", "/api/auth/logout"),
  tokens: () => request<TokenListResponse>("GET", "/api/me/tokens"),
  createToken: (body: CreateTokenRequest) => request<CreateTokenResponse>("POST", "/api/me/tokens", { body }),
  revokeToken: (id: string) => request<RevokeTokenResponse>("DELETE", `/api/me/tokens/${enc(id)}`),
  revokeTokens: (kind: TokenKind) => request<RevokeTokensResponse>("DELETE", `/api/me/tokens?kind=${kind}`),
  /** `folder`: undefined = every folder, `root` = top level only, or a folder id. */
  docs: (list: DocListKind, folder?: string) => {
    const q = new URLSearchParams({ list });
    if (folder) q.set("folder", folder);
    return request<DocListResponse>("GET", `/api/me/docs?${q}`);
  },
  patchDoc: (id: string, body: DocListPatch) =>
    request<DocListItem>("PATCH", `/api/me/docs/${enc(id)}`, { body }),
  removeDoc: (id: string) => request<RemoveFromListResponse>("DELETE", `/api/me/docs/${enc(id)}`),
  importDocs: (body: ImportDocsRequest) =>
    request<ImportDocsResponse>("POST", "/api/me/docs/import", { body }),
  folders: () => request<FolderTreeResponse>("GET", "/api/me/folders"),
  createFolder: (body: CreateFolderRequest) => request<FolderNode>("POST", "/api/me/folders", { body }),
  updateFolder: (id: string, body: UpdateFolderRequest) =>
    request<FolderNode>("PATCH", `/api/me/folders/${enc(id)}`, { body }),
  deleteFolder: (id: string) => request<DeleteFolderResponse>("DELETE", `/api/me/folders/${enc(id)}`),
  device: (userCode: string) => request<DeviceApprovalInfo>("GET", `/api/auth/device/${enc(userCode)}`),
  decideDevice: (userCode: string, decision: "approve" | "deny") =>
    request<DeviceDecisionResponse>("POST", `/api/auth/device/${enc(userCode)}/${decision}`),
  oauthRequest: (id: string) => request<OAuthConsentInfo>("GET", `/api/oauth/requests/${enc(id)}`),
  decideOAuth: (id: string, decision: "approve" | "deny") =>
    request<OAuthDecisionResponse>("POST", `/api/oauth/requests/${enc(id)}/${decision}`),
  members: (docId: string) =>
    request<DocMembersResponse>("GET", `/api/docs/${enc(docId)}/members`, { docId }),
  grant: (docId: string, body: GrantRequest) =>
    request<GrantResponse>("PUT", `/api/docs/${enc(docId)}/members`, { body, docId }),
  removeMember: (docId: string, userId: string) =>
    request<OkResponse>("DELETE", `/api/docs/${enc(docId)}/members/${enc(userId)}`, { docId }),
  removeInvite: (docId: string, email: string) =>
    request<OkResponse>("DELETE", `/api/docs/${enc(docId)}/invites/${enc(email)}`, { docId }),
  requestAccess: (docId: string) =>
    request<AccessRequestResponse>("POST", `/api/docs/${enc(docId)}/access-requests`),
  declineRequest: (docId: string, userId: string) =>
    request<OkResponse>("DELETE", `/api/docs/${enc(docId)}/access-requests/${enc(userId)}`, { docId }),
  folderMembers: (folderId: string) =>
    request<FolderMembersResponse>("GET", `/api/folders/${enc(folderId)}/members`),
  grantFolder: (folderId: string, body: FolderGrantRequest) =>
    request<FolderGrantResponse>("PUT", `/api/folders/${enc(folderId)}/members`, { body }),
  removeFolderMember: (folderId: string, userId: string) =>
    request<OkResponse>("DELETE", `/api/folders/${enc(folderId)}/members/${enc(userId)}`),
  removeFolderInvite: (folderId: string, email: string) =>
    request<OkResponse>("DELETE", `/api/folders/${enc(folderId)}/invites/${enc(email)}`),
  folderLinks: (folderId: string) =>
    request<FolderLinksResponse>("GET", `/api/folders/${enc(folderId)}/links`),
  /** Creates the folder's link of `role`, or rotates it (the old one stops working). */
  putFolderLink: (folderId: string, role: FolderLinkRole) =>
    request<FolderLink>("PUT", `/api/folders/${enc(folderId)}/links`, { body: { role } }),
  revokeFolderLink: (folderId: string, role: FolderLinkRole) =>
    request<OkResponse>("DELETE", `/api/folders/${enc(folderId)}/links/${enc(role)}`),
  /** Removes a doc from a shared folder (owners of the folder). */
  unfileDoc: (folderId: string, docId: string) =>
    request<OkResponse>("DELETE", `/api/folders/${enc(folderId)}/docs/${enc(docId)}`),
  /** Files a doc in a shared folder, or moves it there from another one (`from`). */
  fileDoc: (folderId: string, docId: string, from?: string) =>
    request<FolderDocItem>("PUT", `/api/folders/${enc(folderId)}/docs/${enc(docId)}`, {
      body: from ? { from } : {},
    }),
};

/** Folder links and contents: work without login (the folder link cookie). */
export const folderApi = {
  contents: (folderId: string) =>
    request<FolderContentsResponse>("GET", `/api/folders/${enc(folderId)}/contents`),
  /** Exchanges a folder link token for an access token; the response sets the folder cookie. */
  access: (token: string) =>
    request<FolderLinkAccessResponse>("POST", "/api/folder-links/access", { body: { token } }),
};

export function wsUrl(docId: string) {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const access = accessTokens.get(docId)?.token;
  return `${proto}//${location.host}/api/docs/${enc(docId)}/ws${access ? `?access=${enc(access)}` : ""}`;
}

export function errorMessage(err: unknown) {
  if (err instanceof ApiRequestError) return err.message;
  if (err instanceof Error) return err.message;
  return "Something went wrong";
}
