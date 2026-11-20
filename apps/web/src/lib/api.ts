import {
  HEADERS,
  type AboutResponse,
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

/** Access tokens obtained via POST /unlock, kept for this tab (also sent as `?access=` on the WebSocket). */
const accessTokens = new Map<string, string>();
try {
  const raw = sessionStorage.getItem("sharedoc:access");
  if (raw)
    for (const [k, v] of Object.entries(JSON.parse(raw) as Record<string, string>)) accessTokens.set(k, v);
} catch {
  /* ignore */
}
function persistAccess() {
  try {
    sessionStorage.setItem("sharedoc:access", JSON.stringify(Object.fromEntries(accessTokens)));
  } catch {
    /* ignore */
  }
}
function rememberAccess(docId: string, token: string) {
  accessTokens.set(docId, token);
  persistAccess();
}
export function getAccessToken(docId: string) {
  return accessTokens.get(docId) ?? null;
}

function docHeaders(docId: string | null, editToken?: string): Record<string, string> {
  const h: Record<string, string> = {};
  if (!docId) return h;
  const edit = editToken ?? getEditToken(docId);
  if (edit) h[HEADERS.editToken] = edit;
  const access = accessTokens.get(docId);
  if (access) h[HEADERS.accessToken] = access;
  return h;
}

async function request<T>(
  method: string,
  path: string,
  opts: { body?: unknown; docId?: string | null; editToken?: string } = {},
): Promise<T> {
  const headers: Record<string, string> = {
    accept: "application/json",
    ...docHeaders(opts.docId ?? null, opts.editToken),
  };
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers,
      credentials: "same-origin",
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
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
    rememberAccess(id, res.accessToken);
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
          rememberAccess(id, res.accessToken);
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
  listComments: (id: string) =>
    request<CommentListResponse>("GET", `/api/docs/${enc(id)}/comments?status=all`, { docId: id }),
  createComment: (id: string, body: CreateCommentRequest) =>
    request<Comment>("POST", `/api/docs/${enc(id)}/comments`, { body, docId: id }),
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

export function wsUrl(docId: string) {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const access = accessTokens.get(docId);
  return `${proto}//${location.host}/api/docs/${enc(docId)}/ws${access ? `?access=${enc(access)}` : ""}`;
}

export function errorMessage(err: unknown) {
  if (err instanceof ApiRequestError) return err.message;
  if (err instanceof Error) return err.message;
  return "Something went wrong";
}
