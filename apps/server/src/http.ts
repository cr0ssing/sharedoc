/** Request helpers shared by the route modules. */
import type { Context } from "hono";
import type { z } from "zod";
import { HEADERS } from "@sharedoc/shared";
import { RateLimitedError, checkAccess, isOwner, type AccessResult } from "./access.ts";
import { getDoc, type DocRow } from "./docs.ts";
import { HttpError, forbidden, fromZod, invalid, locked, notFound } from "./errors.ts";
import { DOC_ID_RE } from "./ids.ts";
import type { Services } from "./services.ts";

export type AppEnv = { Variables: { services: Services } };
export type AppContext = Context<AppEnv>;

export function clientIp(c: Context): string {
  const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
  return env?.incoming?.socket?.remoteAddress ?? "unknown";
}

export async function readJson<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  let body: unknown;
  try {
    const text = await c.req.text();
    body = text.trim() === "" ? {} : JSON.parse(text);
  } catch {
    throw invalid("Request body must be valid JSON");
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw fromZod(parsed.error);
  return parsed.data;
}

export async function loadDoc(c: AppContext, id: string): Promise<DocRow> {
  if (!DOC_ID_RE.test(id)) throw notFound();
  const doc = await getDoc(c.get("services").sql, id);
  if (!doc) throw notFound();
  return doc;
}

export async function accessFor(c: AppContext, doc: DocRow): Promise<AccessResult> {
  const services = c.get("services");
  try {
    return await checkAccess(
      doc,
      {
        header: (n) => c.req.header(n),
        queryAccess: c.req.query("access"),
        clientKey: clientIp(c),
      },
      services.config.sessionSecret,
      services.unlockLimiter,
    );
  } catch (err) {
    if (err instanceof RateLimitedError) throw new HttpError(429, "rate-limited", "Too many password attempts; try again in a minute");
    throw err;
  }
}

/** Loads the doc and requires read access (401 `locked` otherwise). */
export async function docWithAccess(c: AppContext, id: string): Promise<{ doc: DocRow; owner: boolean }> {
  const doc = await loadDoc(c, id);
  const { access, owner } = await accessFor(c, doc);
  if (!access) throw locked();
  return { doc, owner };
}

/** Loads the doc and requires the edit token. */
export async function docAsOwner(c: AppContext, id: string): Promise<DocRow> {
  const doc = await loadDoc(c, id);
  const token = c.req.header(HEADERS.editToken);
  if (!token) throw forbidden(`This action needs the edit token in the ${HEADERS.editToken} header`);
  if (!isOwner(doc, token)) throw forbidden("Invalid edit token");
  return doc;
}

export function parseVersion(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "" || raw === "latest") return undefined;
  if (!/^\d{1,9}$/.test(raw)) throw invalid("version must be a positive integer");
  const n = Number(raw);
  if (n < 1) throw invalid("version must be a positive integer");
  return n;
}
