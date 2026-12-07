/** `list`, `info`, `download`, `protect`, `expire`, `delete`. */
import {
  closeSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { createInterface } from "node:readline/promises";
import { extname, join, relative, resolve, sep } from "node:path";
import {
  editUrlFor,
  expiresInSchema,
  LIMITS,
  pagePathSchema,
  type DocMeta,
  type DocSource,
} from "@sharedoc/shared";
import {
  withAccess,
  ApiFailure,
  bearerFor,
  CliError,
  docPath,
  editHeaders,
  findApiUrl,
  request,
  resolveApiUrl,
  resolveDoc,
  type GlobalOptions,
} from "./api.ts";
import { requireLogin } from "./account.ts";
import { accountListCommand } from "./library.ts";
import { formatBytes } from "./files.ts";
import { formatExpiry, note, out, printJson, relativeTime } from "./output.ts";
import { displayPath, findDoc, loadRegistry, removeDoc, updateDoc } from "./state.ts";

export interface ListOptions extends GlobalOptions {
  folder?: string;
  recent?: boolean;
  local?: boolean;
}

/** Logged in at the API URL: the account's doc list. Otherwise (or with --local): this machine's registry. */
export async function listCommand(opts: ListOptions): Promise<number> {
  const accountOnly = opts.folder !== undefined || !!opts.recent;
  if (opts.local) {
    if (accountOnly)
      throw new CliError("--local cannot be combined with --folder or --recent", "invalid-request");
    return localListCommand(opts);
  }
  // No API URL set anywhere: nothing to be logged in to, so plain `list` shows this machine's registry.
  const found = accountOnly ? resolveApiUrl(opts) : findApiUrl(opts);
  if (!found) return localListCommand(opts);
  const { apiUrl } = found;
  if (bearerFor(apiUrl)) {
    try {
      return await accountListCommand(opts);
    } catch (err) {
      // A saved login for an instance that has since turned login off: plain `list` still shows this
      // machine's registry (the account-only flags keep the error).
      if (accountOnly || !(err instanceof CliError && err.code === "login-disabled")) throw err;
      if (!opts.json) note(`note: login is no longer enabled on ${apiUrl}; showing the docs of this machine`);
      return localListCommand(opts);
    }
  }
  if (accountOnly) await requireLogin(apiUrl);
  return localListCommand(opts);
}

async function localListCommand(opts: GlobalOptions): Promise<number> {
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
    out(
      `  uploaded ${relativeTime(d.updatedAt)}  from ${d.sourcePath ? displayPath(d.sourcePath) : "stdin"}${d.hasEditToken ? "" : "  (no edit token)"}`,
    );
  }
  return 0;
}

export async function infoCommand(ref: string, opts: GlobalOptions): Promise<number> {
  const t = resolveDoc(ref, opts);
  // GET answers 200 with `locked: true` instead of 401: a password lock (not a restricted doc) is
  // what the password is exchanged for.
  const meta = await withAccess(
    t,
    (headers) => request<DocMeta>(t.apiUrl, "GET", docPath(t.id), { headers }),
    (m) => !!m.locked && m.reason !== "restricted",
  );
  if (meta.locked && meta.reason === "restricted") {
    throw new ApiFailure({
      ok: false,
      status: 403,
      error: "restricted",
      message: meta.canRequestAccess
        ? `Doc ${t.id} is restricted to people its owners added${meta.accessRequested ? "; your access request is pending" : "; ask an owner for access (Request access on the doc page)"}`
        : `Doc ${t.id} is restricted to people its owners added`,
    });
  }
  if (meta.locked) {
    // Same envelope as every other locked endpoint (401 locked), for --json and human output alike.
    throw new ApiFailure({
      ok: false,
      status: 401,
      error: "locked",
      message: `Doc ${t.id} is password-protected`,
    });
  }
  if (opts.json) {
    printJson(meta);
    return 0;
  }
  if (findDoc(t.id, t.apiUrl)) {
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
  ];
  const owned = !!meta.owners?.length;
  if (meta.role) {
    rows.push(
      ["Your role", meta.role + (meta.editToken ? " (edit token known here)" : "")],
      ["Owners", owned ? meta.owners!.map((o) => o.name).join(", ") : "none (anonymous upload)"],
      [
        "Link mode",
        meta.linkMode === "restricted"
          ? "restricted (only people added, and the edit link)"
          : "anyone with the link",
      ],
    );
    if (meta.pendingRequests)
      rows.push(["Requests", `${meta.pendingRequests} pending (sharedoc share ${meta.id} requests)`]);
  } else rows.push(["Owner", meta.owner ? "yes (edit token known here)" : "no"]);
  if (t.editToken && (meta.owner || meta.editToken)) {
    rows.splice(1, 0, [
      "Edit link",
      `${editUrlFor(meta.url, t.editToken)}${owned ? "  (editor rights)" : ""}`,
    ]);
  }
  if (meta.description) rows.splice(0, 0, ["About", meta.description]);
  for (const [k, v] of rows) out(`  ${(k + ":").padEnd(11)}${v}`);
  return 0;
}

/** lstat that returns null for a missing path. */
function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function unsafe(message: string): CliError {
  return new CliError(message, "unsafe-path");
}

/**
 * Creates (or walks) the directories of `segments` below the real output dir without following
 * symlinks: an existing component must be a real directory, a missing one is created.
 */
function safeDir(realOut: string, segments: string[]): string {
  let dir = realOut;
  for (const seg of segments) {
    dir = join(dir, seg);
    const st = lstatOrNull(dir);
    if (!st) {
      try {
        mkdirSync(dir, { mode: 0o755 });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
    }
    const now = lstatSync(dir);
    if (now.isSymbolicLink() || !now.isDirectory()) {
      throw unsafe(
        `refusing to write through ${dir}: it is ${now.isSymbolicLink() ? "a symlink" : "not a directory"}`,
      );
    }
  }
  // Belt and braces: the directory must really be inside the output dir.
  const real = realpathSync(dir);
  if (real !== realOut && !real.startsWith(realOut + sep))
    throw unsafe(`refusing to write outside ${realOut}: ${real}`);
  return dir;
}

/**
 * Writes `content` to `dir/name`, or `name-2.ext`, `name-3.ext`, … when taken. Never overwrites and
 * never follows a symlink (O_CREAT|O_EXCL|O_NOFOLLOW).
 */
function writeNew(dir: string, name: string, content: string | Uint8Array): string {
  const ext = extname(name);
  const base = name.slice(0, name.length - ext.length);
  const flags =
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
  for (let n = 1; ; n++) {
    const dest = join(dir, n === 1 ? name : `${base}-${n}${ext}`);
    if (lstatOrNull(dest)) continue;
    let fd: number;
    try {
      fd = openSync(dest, flags, 0o644);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw err;
    }
    try {
      writeFileSync(fd, content);
    } finally {
      closeSync(fd);
    }
    return dest;
  }
}

export async function downloadCommand(
  ref: string,
  opts: GlobalOptions & { out?: string; version?: string },
): Promise<number> {
  const t = resolveDoc(ref, opts);
  let version: number | undefined;
  if (opts.version !== undefined) {
    version = Number(opts.version);
    if (!Number.isInteger(version) || version < 1)
      throw new CliError(`--version must be a positive integer`, "invalid-request");
  }
  const src = await withAccess(t, (headers) =>
    request<DocSource>(t.apiUrl, "GET", docPath(t.id, "/source"), { headers, query: { version } }),
  );
  // Never trust remote values for local paths: the dir name uses the validated requested id and an
  // integer-checked version; every file path must pass the shared page-path schema.
  const srcVersion = src?.version;
  if (typeof srcVersion !== "number" || !Number.isSafeInteger(srcVersion) || srcVersion < 1) {
    throw new CliError(`server returned an invalid version: ${String(srcVersion)}`, "bad-response");
  }
  if (version !== undefined && srcVersion !== version) {
    throw new CliError(`server returned version ${srcVersion} instead of ${version}`, "bad-response");
  }
  if (!Array.isArray(src.files)) throw new CliError("server returned no file list", "bad-response");
  for (const f of src.files) {
    if (!f || typeof f.content !== "string" || !pagePathSchema.safeParse(f.path).success) {
      throw unsafe(`server returned an unsafe or invalid file path: ${JSON.stringify(f?.path)}`);
    }
  }

  const outDir = resolve(opts.out ?? `${t.id}-v${srcVersion}`);
  mkdirSync(outDir, { recursive: true });
  const realOut = realpathSync(outDir);
  const written: { path: string; file: string; bytes: number }[] = [];
  for (const f of src.files) {
    const segments = f.path.split("/");
    const name = segments.pop()!;
    const target = resolve(realOut, f.path);
    if (!target.startsWith(realOut + sep)) throw unsafe(`server returned an unsafe path: ${f.path}`);
    const dir = safeDir(realOut, segments);
    // a PDF comes base64-encoded and is written as the original bytes
    const content = f.encoding === "base64" ? Buffer.from(f.content, "base64") : f.content;
    const dest = writeNew(dir, name, content);
    written.push({
      path: f.path,
      file: join(outDir, relative(realOut, dest)),
      bytes: typeof content === "string" ? Buffer.byteLength(content, "utf8") : content.length,
    });
  }
  const title = typeof src.title === "string" ? src.title : "";
  if (opts.json) {
    printJson({ ok: true, id: t.id, version: srcVersion, title, outDir, files: written });
    return 0;
  }
  out(
    `Downloaded ${t.id} v${srcVersion} (${written.length} file${written.length === 1 ? "" : "s"}) to ${relative(process.cwd(), outDir) || "."}/`,
  );
  for (const w of written) {
    const rel = relative(outDir, w.file).split(sep).join("/");
    out(`  ${rel}${rel !== w.path ? `  (${w.path} existed; not overwritten)` : ""}  ${formatBytes(w.bytes)}`);
  }
  return 0;
}

export async function protectCommand(
  ref: string,
  opts: GlobalOptions & { remove?: boolean },
): Promise<number> {
  const t = resolveDoc(ref, opts);
  const headers = editHeaders(t);
  if (opts.remove && opts.password)
    throw new CliError("use either --password <pw> or --remove", "invalid-request");
  if (!opts.remove && !opts.password)
    throw new CliError("pass --password <pw> to protect, or --remove to unprotect", "invalid-request");
  if (
    opts.password &&
    (opts.password.length < LIMITS.minPasswordLength || opts.password.length > LIMITS.maxPasswordLength)
  ) {
    throw new CliError(
      `--password must be ${LIMITS.minPasswordLength}-${LIMITS.maxPasswordLength} characters`,
      "invalid-request",
    );
  }
  const meta = await request<DocMeta>(t.apiUrl, "PATCH", docPath(t.id), {
    body: { password: opts.remove ? null : opts.password },
    headers,
  });
  if (opts.json) printJson(meta);
  else
    out(
      opts.remove
        ? `Removed password protection from ${t.id}.`
        : `Protected ${t.id} with a password. Viewers must enter it; agents pass --password.`,
    );
  return 0;
}

export async function expireCommand(ref: string, expiresIn: string, opts: GlobalOptions): Promise<number> {
  if (!expiresInSchema.safeParse(expiresIn).success) {
    throw new CliError(`invalid expiry ${expiresIn}: use e.g. 30m, 12h, 7d, 2w or never`, "invalid-request");
  }
  const t = resolveDoc(ref, opts);
  const headers = editHeaders(t);
  const meta = await request<DocMeta>(t.apiUrl, "PATCH", docPath(t.id), {
    body: { expiresIn },
    headers,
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
  const headers = editHeaders(t);
  if (!opts.yes) {
    if (!process.stdin.isTTY) {
      throw new CliError(
        "refusing to delete without confirmation in a non-interactive shell",
        "confirmation-required",
        "pass --yes to delete",
      );
    }
    const title = findDoc(t.id, t.apiUrl)?.title;
    const ok = await confirm(
      `Delete ${t.id}${title ? ` ("${title}")` : ""} with all versions and comments? This cannot be undone. [y/N] `,
    );
    if (!ok) {
      note("Aborted.");
      return 1;
    }
  }
  await request<unknown>(t.apiUrl, "DELETE", docPath(t.id), { headers });
  removeDoc(t.id, t.apiUrl);
  if (opts.json) printJson({ ok: true, id: t.id, deleted: true });
  else out(`Deleted ${t.id}.`);
  return 0;
}
