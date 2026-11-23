/**
 * Serves the built web app (`apps/web/dist`) with SPA fallback for `/`, `/d/:id`, `/d/:id/edit`,
 * `/imprint`, `/privacy`, `/account` and `/activate`.
 */
import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import type { Context } from "hono";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".map": "application/json; charset=utf-8",
};

/** Headers for the app shell. No CSP: srcdoc iframes inherit it and would break uploaded documents. */
export const SHELL_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  // Share links are secrets; never leak them via Referer.
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "Cross-Origin-Opener-Policy": "same-origin",
};

// `spike/capture`: the capture spike's corpus page (docs/concept-snapshot-previews.md, phase 0)
const SPA_ROUTE =
  /^\/(d\/[0-9a-z]{12}(\/edit)?\/?|imprint\/?|privacy\/?|account\/?|activate\/?|spike\/capture\/?)?$/;

export function staticHandler(distDir: string) {
  const root = normalize(distDir + sep);
  const isFile = (p: string) => {
    try {
      return statSync(p).isFile();
    } catch {
      return false;
    }
  };

  return async (c: Context): Promise<Response | null> => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") return null;
    if (!existsSync(join(root, "index.html"))) return null;
    let pathname: string;
    try {
      pathname = decodeURIComponent(new URL(c.req.url).pathname);
    } catch {
      return null;
    }
    if (pathname.includes("\0")) return null;

    if (SPA_ROUTE.test(pathname)) {
      const html = await readFile(join(root, "index.html"));
      return c.body(html, 200, {
        ...SHELL_HEADERS,
        "Content-Type": TYPES[".html"] as string,
        "Cache-Control": "no-cache",
      });
    }
    const file = normalize(join(root, pathname));
    if (!file.startsWith(root) || !isFile(file)) return null;
    const body = await readFile(file);
    const immutable = pathname.startsWith("/assets/");
    return c.body(body, 200, {
      ...SHELL_HEADERS,
      "Content-Type": TYPES[extname(file).toLowerCase()] ?? "application/octet-stream",
      "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
    });
  };
}
