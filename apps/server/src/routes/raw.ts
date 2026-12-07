/** `GET /d/:id/raw[/<path>]` — the rendered HTML, sandboxed by CSP, for agents and curl. */
import { Hono, type Context } from "hono";
import { pagePathSchema } from "@sharedoc/shared";
import { getPages, loadPage } from "../docs.ts";
import { notFound } from "../errors.ts";
import { spliceBytes } from "../pdf/images.ts";
import { RAW_CSP } from "../policy.ts";
import { docWithAccess, parseVersion, type AppEnv } from "../http.ts";
import { resolveVersion } from "./docs.ts";

export function rawRoutes() {
  const app = new Hono<AppEnv>();

  const serve = async (c: Context<AppEnv>, rawPath: string | null) => {
    const services = c.get("services");
    const { doc } = await docWithAccess(c, c.req.param("id") ?? "");
    const { version, entry } = await resolveVersion(services.sql, doc, parseVersion(c.req.query("version")));
    let path = entry;
    if (rawPath) {
      try {
        path = rawPath.split("/").map(decodeURIComponent).join("/");
      } catch {
        throw notFound("Page");
      }
      if (!pagePathSchema.safeParse(path).success) throw notFound("Page");
    }
    const info = (await getPages(services.sql, doc.id, version)).find((p) => p.path === path);
    if (!info) throw notFound("Page");
    const page = await loadPage(services, doc.id, version, info);
    if (page === null) throw notFound("Page");
    // a converted PDF's pictures go in at their recorded offsets
    const body = page.images ? (spliceBytes(page.html, page.images) as Uint8Array<ArrayBuffer>) : page.html;
    return c.body(body, 200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": RAW_CSP,
      "X-Content-Type-Options": "nosniff",
      "X-Sharedoc-Version": String(version),
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
    });
  };

  app.get("/d/:id/raw", (c) => serve(c, null));
  app.get("/d/:id/raw/", (c) => serve(c, null));
  app.get("/d/:id/raw/*", (c) => {
    const prefix = `/d/${c.req.param("id")}/raw/`;
    const rawPath = new URL(c.req.url).pathname.slice(prefix.length);
    return serve(c, rawPath || null);
  });

  return app;
}
