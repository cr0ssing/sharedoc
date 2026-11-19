/** `list`, `info`, `download`, `protect`, `expire`, `delete`. */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { dirname, extname, relative, resolve, sep } from "node:path";
import { expiresInSchema, LIMITS, pagePathSchema, type DocMeta, type DocSource } from "@sharedoc/shared";
import { authHeaders, CliError, docPath, request, requireEditToken, resolveDoc, type GlobalOptions } from "./api.ts";
import { formatBytes } from "./files.ts";
import { formatExpiry, note, out, printJson, relativeTime } from "./output.ts";
import { displayPath, findDoc, loadRegistry, removeDoc, updateDoc } from "./state.ts";

export async function listCommand(opts: GlobalOptions): Promise<number> {
  const docs = loadRegistry()
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map(({ editToken, ...rest }) => ({ ...rest, hasEditToken: !!editToken }));
  if (opts.json) {
    printJson({ ok: true, docs });
    return 0;
  }
  if (!docs.length) {
    out("No docs uploaded from this machine yet. Try: npx sharedoc upload report.md");
    return 0;
  }
  for (const d of docs) {
    out(`${d.id}  v${d.version}  ${d.title}`);
    out(`  ${d.url}`);
    out(`  uploaded ${relativeTime(d.updatedAt)}  from ${d.sourcePath ? displayPath(d.sourcePath) : "stdin"}${d.hasEditToken ? "" : "  (no edit token)"}`);
  }
  return 0;
}

export async function infoCommand(ref: string, opts: GlobalOptions): Promise<number> {
  const t = resolveDoc(ref, opts);
  const meta = await request<DocMeta>(t.apiUrl, "GET", docPath(t.id), { headers: authHeaders(t) });
  if (opts.json) {
    printJson(meta);
    return meta.locked ? 1 : 0;
  }
  if (meta.locked) {
    note(`Doc ${meta.id} is password-protected.`);
    note("hint: pass --password <pw> or set SHAREDOC_PASSWORD (the owner's edit token also grants access)");
    return 1;
  }
  if (!meta.locked && findDoc(t.id, t.apiUrl)) {
    updateDoc(t.id, t.apiUrl, { title: meta.title, url: meta.url, version: meta.version });
  }
  out(`${meta.title || "(untitled)"}`);
  const rows: [string, string][] = [
    ["URL", meta.url],
    ["Raw", meta.rawUrl],
    ["Doc ID", meta.id],
    ["Version", `${meta.version} (${meta.versions.length} version${meta.versions.length === 1 ? "" : "s"})`],
    ["Entry", meta.entry],
    ["Pages", meta.pages.map((p) => `${p.path} (${formatBytes(p.bytes)})`).join(", ")],
    ["Protected", meta.protected ? "yes (password)" : "no"],
    ["Expires", formatExpiry(meta.expiresAt)],
    ["Created", `${meta.createdAt} (${relativeTime(meta.createdAt)})`],
    ["Updated", `${meta.updatedAt} (${relativeTime(meta.updatedAt)})`],
    ["Owner", meta.owner ? "yes (edit token on this machine)" : "no"],
  ];
  if (meta.description) rows.splice(0, 0, ["About", meta.description]);
  for (const [k, v] of rows) out(`  ${(k + ":").padEnd(11)}${v}`);
  return 0;
}

/** `name.md` → `name-2.md`, `name-3.md`, … until free. */
function freePath(path: string): string {
  if (!existsSync(path)) return path;
  const ext = extname(path);
  const base = path.slice(0, path.length - ext.length);
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}${ext}`;
    if (!existsSync(candidate)) return candidate;
  }
}

export async function downloadCommand(ref: string, opts: GlobalOptions & { out?: string; version?: string }): Promise<number> {
  const t = resolveDoc(ref, opts);
  let version: number | undefined;
  if (opts.version !== undefined) {
    version = Number(opts.version);
    if (!Number.isInteger(version) || version < 1) throw new CliError(`--version must be a positive integer`, "invalid-request");
  }
  const src = await request<DocSource>(t.apiUrl, "GET", docPath(t.id, "/source"), {
    headers: authHeaders(t),
    query: { version },
  });
  const outDir = resolve(opts.out ?? `${src.id}-v${src.version}`);
  const written: { path: string; file: string; bytes: number }[] = [];
  for (const f of src.files) {
    if (!pagePathSchema.safeParse(f.path).success) throw new CliError(`server returned an unsafe path: ${f.path}`, "bad-response");
    const target = resolve(outDir, f.path);
    if (!target.startsWith(outDir + sep)) throw new CliError(`server returned an unsafe path: ${f.path}`, "bad-response");
    const dest = freePath(target);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, f.content, { flag: "wx" });
    written.push({ path: f.path, file: dest, bytes: Buffer.byteLength(f.content, "utf8") });
  }
  if (opts.json) {
    printJson({ ok: true, id: src.id, version: src.version, title: src.title, outDir, files: written });
    return 0;
  }
  out(`Downloaded ${src.id} v${src.version} (${src.files.length} file${src.files.length === 1 ? "" : "s"}) to ${relative(process.cwd(), outDir) || "."}/`);
  for (const w of written) {
    const rel = relative(outDir, w.file).split(sep).join("/");
    out(`  ${rel}${rel !== w.path ? `  (${w.path} existed; not overwritten)` : ""}  ${formatBytes(w.bytes)}`);
  }
  return 0;
}

export async function protectCommand(ref: string, opts: GlobalOptions & { remove?: boolean }): Promise<number> {
  const t = resolveDoc(ref, opts);
  const token = requireEditToken(t);
  if (opts.remove && opts.password) throw new CliError("use either --password <pw> or --remove", "invalid-request");
  if (!opts.remove && !opts.password) throw new CliError("pass --password <pw> to protect, or --remove to unprotect", "invalid-request");
  if (opts.password && (opts.password.length < LIMITS.minPasswordLength || opts.password.length > LIMITS.maxPasswordLength)) {
    throw new CliError(`--password must be ${LIMITS.minPasswordLength}-${LIMITS.maxPasswordLength} characters`, "invalid-request");
  }
  const meta = await request<DocMeta>(t.apiUrl, "PATCH", docPath(t.id), {
    body: { password: opts.remove ? null : opts.password },
    headers: authHeaders({ editToken: token, password: null }),
  });
  if (opts.json) printJson(meta);
  else out(opts.remove ? `Removed password protection from ${t.id}.` : `Protected ${t.id} with a password. Viewers must enter it; agents pass --password.`);
  return 0;
}

export async function expireCommand(ref: string, expiresIn: string, opts: GlobalOptions): Promise<number> {
  if (!expiresInSchema.safeParse(expiresIn).success) {
    throw new CliError(`invalid expiry ${expiresIn}: use e.g. 30m, 12h, 7d, 2w or never`, "invalid-request");
  }
  const t = resolveDoc(ref, opts);
  const token = requireEditToken(t);
  const meta = await request<DocMeta>(t.apiUrl, "PATCH", docPath(t.id), {
    body: { expiresIn },
    headers: authHeaders({ editToken: token, password: null }),
  });
  if (opts.json) printJson(meta);
  else out(`Expiry of ${t.id}: ${formatExpiry(meta.locked ? null : meta.expiresAt)}`);
  return 0;
}

async function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(question);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

export async function deleteCommand(ref: string, opts: GlobalOptions & { yes?: boolean }): Promise<number> {
  const t = resolveDoc(ref, opts);
  const token = requireEditToken(t);
  if (!opts.yes) {
    if (!process.stdin.isTTY) {
      throw new CliError("refusing to delete without confirmation in a non-interactive shell", "confirmation-required", "pass --yes to delete");
    }
    const title = findDoc(t.id, t.apiUrl)?.title;
    const ok = await confirm(`Delete ${t.id}${title ? ` ("${title}")` : ""} with all versions and comments? This cannot be undone. [y/N] `);
    if (!ok) {
      note("Aborted.");
      return 1;
    }
  }
  await request<unknown>(t.apiUrl, "DELETE", docPath(t.id), { headers: authHeaders({ editToken: token, password: null }) });
  removeDoc(t.id, t.apiUrl);
  if (opts.json) printJson({ ok: true, id: t.id, deleted: true });
  else out(`Deleted ${t.id}.`);
  return 0;
}

