import type { PageInfo } from "@sharedoc/shared";

const BASE = "https://doc.invalid";

/**
 * Resolve a link from inside a page to `{path, hash}` within the document; null if it leaves the
 * document. Resolved against the page's own path (never against the viewer's URL — the frame has no
 * useful base URL). `path` is "" for the document root (`../` from `notes/a.html`, `/`); a path ending
 * in "/" names a directory.
 */
export function resolveDocLink(href: string, currentPage: string): { path: string; hash: string } | null {
  try {
    const url = new URL(href, `${BASE}/${currentPage}`);
    if (url.origin !== BASE) return null;
    return { path: decodeURIComponent(url.pathname.replace(/^\/+/, "")), hash: url.hash.slice(1) };
  } catch {
    return null;
  }
}

const stripExt = (p: string) => p.replace(/\.(html?|md|markdown)$/i, "");

/**
 * The page a link path means: exact path, the same path with another extension, or — for a directory
 * (`notes/`, `notes`, or "" for the root) — its `index.html` / `index.md`.
 */
export function findPage(pages: PageInfo[], path: string): PageInfo | undefined {
  const dir = path.replace(/\/+$/, "");
  const index = (name: string) => pages.find((p) => p.path === (dir ? `${dir}/${name}` : name));
  if (path === "" || path.endsWith("/")) return index("index.html") ?? index("index.md");
  return (
    pages.find((p) => p.path === path) ??
    pages.find((p) => stripExt(p.path) === stripExt(path)) ??
    index("index.html") ??
    index("index.md")
  );
}

/** Only http(s), mailto and tel links may be opened from a document. */
export function safeExternalUrl(raw: string): string | null {
  try {
    const u = new URL(raw);
    return ["http:", "https:", "mailto:", "tel:"].includes(u.protocol) ? u.href : null;
  } catch {
    return null;
  }
}
