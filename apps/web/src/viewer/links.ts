import type { PageInfo } from "@sharedoc/shared";

const BASE = "https://doc.invalid";

/** Resolve a relative link from inside a page to `{path, hash}` within the document; null if it leaves the document. */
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

export function findPage(pages: PageInfo[], path: string): PageInfo | undefined {
  const dir = path.replace(/\/$/, "");
  return (
    pages.find((p) => p.path === path) ??
    pages.find((p) => stripExt(p.path) === stripExt(path)) ??
    pages.find((p) => p.path === `${dir}/index.html` || p.path === `${dir}/index.md`)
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
