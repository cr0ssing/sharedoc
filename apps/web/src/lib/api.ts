import {
  HEADERS,
  type ApiError,
  type Author,
  type CheckResponse,
  type Comment,
  type CommentListResponse,
  type CreateCommentRequest,
  type DocMeta,
  type DocSettings,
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
  if (raw) for (const [k, v] of Object.entries(JSON.parse(raw) as Record<string, string>)) accessTokens.set(k, v);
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
export function getAccessToken(docId: string) {
  return accessTokens.get(docId) ?? null;
}

function docHeaders(docId: string | null): Record<string, string> {
  const h: Record<string, string> = {};
  if (!docId) return h;
  const edit = getEditToken(docId);
  if (edit) h[HEADERS.editToken] = edit;
  const access = accessTokens.get(docId);
  if (access) h[HEADERS.accessToken] = access;
  return h;
}

async function request<T>(method: string, path: string, opts: { body?: unknown; docId?: string | null } = {}): Promise<T> {
  const headers: Record<string, string> = { accept: "application/json", ...docHeaders(opts.docId ?? null) };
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
    throw new ApiRequestError(0, "network", "Could not reach the server. Check your connection and try again.");
  }
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON */
  }
  if (!res.ok) {
    const err = (data ?? {}) as Partial<ApiError>;
    throw new ApiRequestError(
      res.status,
      typeof err.error === "string" ? err.error : `http-${res.status}`,
      typeof err.message === "string" ? err.message : `Request failed (${res.status})`,
      Array.isArray(err.issues) ? err.issues : undefined,
    );
  }
  return data as T;
}

const enc = encodeURIComponent;

export const api = {
  check: (body: UploadRequest) => request<CheckResponse>("POST", "/api/check", { body }),
  createDoc: (body: UploadRequest) => request<UploadReceipt>("POST", "/api/docs", { body }),
  getMeta: (id: string) => request<DocMeta>("GET", `/api/docs/${enc(id)}`, { docId: id }),
  updateSettings: (id: string, body: DocSettings) =>
    request<DocMeta>("PATCH", `/api/docs/${enc(id)}`, { body, docId: id }),
  deleteDoc: (id: string) => request<unknown>("DELETE", `/api/docs/${enc(id)}`, { docId: id }),
  async unlock(id: string, password: string) {
    const res = await request<UnlockResponse>("POST", `/api/docs/${enc(id)}/unlock`, { body: { password } });
    accessTokens.set(id, res.accessToken);
    persistAccess();
    return res;
  },
  getPage: (id: string, path: string | null, version: number | null) => {
    const q = new URLSearchParams();
    if (path) q.set("path", path);
    if (version) q.set("version", String(version));
    const s = q.toString();
    return request<PageContent>("GET", `/api/docs/${enc(id)}/pages${s ? `?${s}` : ""}`, { docId: id });
  },
  listComments: (id: string) => request<CommentListResponse>("GET", `/api/docs/${enc(id)}/comments?status=all`, { docId: id }),
  createComment: (id: string, body: CreateCommentRequest) =>
    request<Comment>("POST", `/api/docs/${enc(id)}/comments`, { body, docId: id }),
  updateComment: (id: string, cid: string, body: { body?: string; resolved?: boolean; author: Author }) =>
    request<Comment>("PATCH", `/api/docs/${enc(id)}/comments/${enc(cid)}`, { body, docId: id }),
  deleteComment: (id: string, cid: string, authorId: string) =>
    request<unknown>("DELETE", `/api/docs/${enc(id)}/comments/${enc(cid)}?authorId=${enc(authorId)}`, { docId: id }),
  react: (id: string, cid: string, emoji: string, author: Author) =>
    request<Comment>("POST", `/api/docs/${enc(id)}/comments/${enc(cid)}/reactions`, { body: { emoji, author }, docId: id }),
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
