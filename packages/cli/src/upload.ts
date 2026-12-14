/** `sharedoc upload` and `sharedoc check`. */
import {
  expiresInSchema,
  LIMITS,
  type ApiError,
  type CheckResponse,
  type UploadReceipt,
  type UploadRequest,
} from "@sharedoc/shared";
import {
  ApiFailure,
  bearerFor,
  CliError,
  docPath,
  editHeaders,
  loginCommandFor,
  request,
  resolveApiUrl,
  resolveDoc,
  uploadTimeout,
  ownerHeaders,
  type ApiUrlSource,
  type GlobalOptions,
} from "./api.ts";
import { accountRequest, requireLogin } from "./account.ts";
import { locateFolder } from "./library.ts";
import { collectInput, formatBytes, type CollectedInput } from "./files.ts";
import { formatExpiry, formatIssue, note, out, printJson } from "./output.ts";
import { displayPath, findBySource, registryPath, removeDoc, upsertDoc } from "./state.ts";

export interface UploadOptions extends GlobalOptions {
  type?: string;
  title?: string;
  description?: string;
  expires?: string;
  doc?: string;
  new?: boolean;
  /** false with --no-inline. */
  inline?: boolean;
  /** Logged in: file the doc in this folder of the account's doc list. */
  folder?: string;
  /** Logged in: only people added with `share add` (and the edit link) can open the doc. */
  restricted?: boolean;
  /** A new doc in a shared folder: link mode `link` instead of the folder default (restricted). */
  link?: boolean;
}

/** `upload` / `check` JSON fields describing client-side inlining (only for file/folder input). */
interface InliningReport {
  inlined?: {
    /** Distinct image files inlined. */
    count: number;
    /** Their total size on disk. */
    bytes: number;
    /** Bytes the data: URIs add to the pages (base64, every reference). */
    dataBytes: number;
    assets: CollectedInput["inlined"];
  };
  warnings?: CollectedInput["warnings"];
  skipped?: string[];
}

function inliningReport(input: CollectedInput): InliningReport {
  const r: InliningReport = {};
  if (input.inline) {
    const files = new Map(input.inlined.map((a) => [a.file, a.bytes]));
    r.inlined = {
      count: files.size,
      bytes: [...files.values()].reduce((n, b) => n + b, 0),
      dataBytes: input.inlined.reduce((n, a) => n + a.dataBytes, 0),
      assets: input.inlined,
    };
    r.warnings = input.warnings;
  }
  if (input.kind === "folder") r.skipped = input.skipped;
  return r;
}

function validateSettings(opts: UploadOptions): void {
  if (opts.expires !== undefined && !expiresInSchema.safeParse(opts.expires).success) {
    throw new CliError(
      `invalid --expires ${opts.expires}: use e.g. 30m, 12h, 7d, 2w or never`,
      "invalid-request",
    );
  }
  if (opts.password !== undefined) {
    if (opts.password.length < LIMITS.minPasswordLength || opts.password.length > LIMITS.maxPasswordLength) {
      throw new CliError(
        `--password must be ${LIMITS.minPasswordLength}-${LIMITS.maxPasswordLength} characters`,
        "invalid-request",
      );
    }
  }
  if (opts.title !== undefined && opts.title.length > LIMITS.maxTitleLength) {
    throw new CliError(`--title is longer than ${LIMITS.maxTitleLength} characters`, "invalid-request");
  }
  if (opts.description !== undefined && opts.description.length > LIMITS.maxDescriptionLength) {
    throw new CliError(
      `--description is longer than ${LIMITS.maxDescriptionLength} characters`,
      "invalid-request",
    );
  }
}

function clientIssuesError(input: CollectedInput): ApiFailure {
  return new ApiFailure({
    ok: false,
    status: 422,
    error: input.issues.some((i) => i.code === "too-large") ? "too-large" : "policy-violation",
    message: `the upload is not valid (${input.issues.length} issue${input.issues.length === 1 ? "" : "s"}, checked locally)`,
    issues: input.issues,
  });
}

function listSome(items: string[], n = 5): string {
  return items.slice(0, n).join(", ") + (items.length > n ? ", …" : "");
}

/** Human notes (stderr) about inlined images, image warnings and ignored files. */
function reportCollected(input: CollectedInput, json: boolean): void {
  if (json) return;
  const report = inliningReport(input).inlined;
  // Over the size limit the upload stops here, so a note about what was inlined would only mislead.
  if (report?.count && !input.issues.some((i) => i.code === "too-large")) {
    note(
      `note: inlined ${report.count} image${report.count === 1 ? "" : "s"} as data: URIs (${formatBytes(report.bytes)} on disk, +${formatBytes(report.dataBytes)} to the upload): ${listSome(report.assets.map((a) => a.file).filter((f, i, all) => all.indexOf(f) === i))}`,
    );
  }
  for (const w of input.warnings) note(`warning: ${formatIssue(w)}`);
  if (input.skipped.length) {
    note(
      `note: ignored ${input.skipped.length} non-page file(s) (only .html/.md are uploaded${input.inline ? "; images the pages reference are inlined" : ""}): ${listSome(input.skipped)}`,
    );
  }
}

function quote(arg: string): string {
  return /^[A-Za-z0-9_\-./:=@~+]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

function updateCommand(
  input: CollectedInput,
  id: string,
  apiUrl: string,
  apiUrlSource: ApiUrlSource,
): string {
  const parts = ["npx", "sharedoc", "upload"];
  if (input.sourcePath) parts.push(quote(input.sourcePath));
  else parts.push("-", "--doc", id);
  // Keep the opt-out: re-uploading without it would inline the images this upload left as is.
  if (input.sourcePath && !input.inline) parts.push("--no-inline");
  // Re-uploading the same path against the same API URL updates the same doc (matched via docs.json),
  // so the API URL only needs repeating when env/config would not name it again (flag, doc URL, or a
  // registry entry found via --doc <id>).
  if (apiUrlSource !== "env" && apiUrlSource !== "config") parts.push("--api-url", quote(apiUrl));
  return parts.join(" ");
}

export async function uploadCommand(arg: string, opts: UploadOptions): Promise<number> {
  validateSettings(opts);
  if (opts.doc && opts.new) throw new CliError("--doc and --new cannot be combined", "invalid-request");
  if (opts.restricted && opts.password !== undefined)
    throw new CliError(
      "--restricted and --password cannot be combined (restricted docs have no password)",
      "invalid-request",
    );
  if (opts.restricted && opts.link)
    throw new CliError("--restricted and --link cannot be combined", "invalid-request");
  if (opts.link && opts.folder === undefined)
    throw new CliError(
      "--link only applies with --folder <shared folder> (elsewhere new docs open with their link anyway)",
      "invalid-usage",
    );
  const input = await collectInput(arg, opts.type, { inline: opts.inline !== false });
  const json = !!opts.json;
  reportCollected(input, json);
  if (input.issues.length) throw clientIssuesError(input);

  // Decide: update an explicit doc, update the doc previously uploaded from this path, or create.
  let target: {
    id: string;
    apiUrl: string;
    apiUrlSource: ApiUrlSource;
    /** null: no edit token; the login's role on the doc carries the update. */
    editToken: string | null;
    explicit: boolean;
  } | null = null;
  let apiUrl: string;
  let apiUrlSource: ApiUrlSource;
  if (opts.doc) {
    const t = resolveDoc(opts.doc, opts);
    editHeaders(t, true); // no edit token, login or folder link: fail before reading anything else
    target = {
      id: t.id,
      apiUrl: t.apiUrl,
      apiUrlSource: t.apiUrlSource,
      editToken: t.editToken,
      explicit: true,
    };
    ({ apiUrl, apiUrlSource } = t);
  } else {
    ({ apiUrl, source: apiUrlSource } = resolveApiUrl(opts));
    if (!opts.new && input.sourcePath) {
      const prev = findBySource(input.sourcePath, apiUrl);
      if (prev && (prev.editToken || bearerFor(apiUrl)))
        target = { id: prev.id, apiUrl, apiUrlSource, editToken: prev.editToken, explicit: false };
    }
  }

  // Account options need a login at the API URL the upload goes to; the folder is looked up first so
  // a typo fails before anything is published.
  const accountOptions = opts.folder !== undefined || !!opts.restricted;
  if (accountOptions) await requireLogin(apiUrl);
  const located = opts.folder !== undefined ? await locateFolder(apiUrl, opts.folder) : undefined;
  const folder = located === undefined ? undefined : (located?.node ?? null);

  const files = input.files;
  let receipt: UploadReceipt & { note?: string };
  let replacedNote: string | undefined;

  // Title, description, password and expiry travel in the upload body for both create and update:
  // on an update the server applies them atomically with the new version (also when the content is
  // unchanged), so a new version is never published before it is protected.
  const body: UploadRequest = { files };
  if (opts.title !== undefined) body.title = opts.title;
  if (opts.description !== undefined) body.description = opts.description;
  if (opts.password !== undefined) body.password = opts.password;
  if (opts.expires !== undefined) body.expiresIn = opts.expires;

  if (target) {
    const headers = target.editToken ? ownerHeaders(target.editToken) : {};
    let restrictedNow = false;
    try {
      // PUT cannot change the link mode: restrict first, so the new version is never readable via the
      // link. Restricting also removes any password, so the content is validated before anything
      // changes: rejected content must not leave the old version restricted.
      if (opts.restricted) {
        await serverCheck(target.apiUrl, files);
        await request(target.apiUrl, "PATCH", docPath(target.id), {
          body: { linkMode: "restricted" },
          headers,
        });
        restrictedNow = true;
      }
      receipt = await request<UploadReceipt>(target.apiUrl, "PUT", docPath(target.id), {
        body,
        headers,
        timeoutMs: uploadTimeout(body.files),
      });
    } catch (err) {
      if (restrictedNow) {
        throw partialFailure(err, {
          id: target.id,
          completed: ["link-mode"],
          failed: "upload",
          message: `doc ${target.id} is now restricted (link mode changed, any password removed), but uploading the new version failed`,
        });
      }
      // The doc this path was uploaded to is gone (expired/deleted): forget it and create a new one.
      if (
        !target.explicit &&
        err instanceof ApiFailure &&
        (err.body.status === 404 || err.body.status === 410)
      ) {
        removeDoc(target.id, target.apiUrl);
        replacedNote = `previous doc ${target.id} no longer exists (${err.body.error}); created a new doc`;
        target = null;
      } else {
        throw err;
      }
    }
  }

  if (!target) {
    if (folder) body.folderId = folder.id;
    if (opts.restricted) body.linkMode = "restricted";
    else if (opts.link) body.linkMode = "link";
    try {
      receipt = await request<UploadReceipt>(apiUrl, "POST", "/api/docs", {
        body,
        timeoutMs: uploadTimeout(body.files),
      });
    } catch (err) {
      if (err instanceof ApiFailure && err.body.error === "login-required" && !bearerFor(apiUrl)) {
        throw new ApiFailure({
          ...err.body,
          message: `${apiUrl} requires a login to upload: run \`${loginCommandFor(apiUrl)}\` first (viewing, commenting and updating with an edit token stay open)`,
        });
      }
      throw err;
    }
  }
  receipt = receipt!;
  if (replacedNote) receipt.note = replacedNote;
  // The folder as output names it (a folder link given as --folder: its name, never its token).
  const folderPath = located === undefined ? undefined : (located?.label ?? "/");

  // Saved before any later step: a published version must be in the registry even if filing fails.
  upsertDoc({
    id: receipt.id,
    apiUrl: target?.apiUrl ?? apiUrl,
    editToken: receipt.editToken ?? target?.editToken ?? null,
    title: opts.title ?? deriveTitle(receipt, input),
    url: receipt.url,
    version: receipt.version,
    sourcePath: input.sourcePath,
    updatedAt: new Date().toISOString(),
  });

  if (target && folder !== undefined) {
    // An update keeps the doc where it is unless --folder says otherwise.
    try {
      await accountRequest(apiUrl, "PATCH", `/api/me/docs/${encodeURIComponent(target.id)}`, {
        body: { folderId: folder?.id ?? null },
      });
    } catch (err) {
      throw partialFailure(err, {
        id: receipt.id,
        completed: opts.restricted ? ["link-mode", "upload"] : ["upload"],
        failed: "folder",
        message: `${opts.restricted ? `doc ${receipt.id} is now restricted and ` : ""}${receipt.action === "unchanged" ? `the upload left doc ${receipt.id} unchanged at` : `doc ${receipt.id} was updated to`} v${receipt.version} (${receipt.url}, saved to ${displayPath(registryPath())}), but filing it into ${folderPath} failed`,
        receipt,
      });
    }
  }

  if (opts.password !== undefined && !receipt.protected) {
    // A server that predates atomic protect-on-update would silently ignore the password.
    throw new CliError(
      `the server did not apply --password to doc ${receipt.id} (v${receipt.version} is NOT password-protected)`,
      "not-protected",
      `protect it now with: npx sharedoc protect ${receipt.id} --password <pw>`,
    );
  }
  const cmd = updateCommand(
    input,
    receipt.id,
    target?.apiUrl ?? apiUrl,
    target?.apiUrlSource ?? apiUrlSource,
  );
  if (json) {
    printJson({
      ...receipt,
      ...(folderPath !== undefined ? { folder: folderPath } : {}),
      updateCommand: cmd,
      ...inliningReport(input),
    });
    return 0;
  }
  if (replacedNote) note(`note: ${replacedNote}`);
  printReceipt(receipt, cmd, folderPath, !!folder?.workspaceId);
  return 0;
}

/**
 * Validates the content with POST /api/check before a step that changes the doc; throws the same
 * envelope the upload itself would (422 policy-violation / 413 too-large), so nothing changes.
 */
async function serverCheck(apiUrl: string, files: UploadRequest["files"]): Promise<void> {
  let res: CheckResponse;
  try {
    res = await request<CheckResponse>(apiUrl, "POST", "/api/check", {
      body: { files },
      timeoutMs: uploadTimeout(files),
    });
  } catch (err) {
    if (err instanceof ApiFailure && err.body.issues)
      res = { ok: false, issues: err.body.issues } as CheckResponse;
    else throw err;
  }
  if (res.ok) return;
  const issues = res.issues ?? [];
  const tooLarge = issues.some((i) => i.code === "too-large" || i.code === "too-many-pages");
  throw new ApiFailure({
    ok: false,
    status: tooLarge ? 413 : 422,
    error: tooLarge ? "too-large" : "policy-violation",
    message: `the upload is not valid (${issues.length} issue${issues.length === 1 ? "" : "s"}, checked by the server); nothing was changed`,
    issues,
  });
}

type UploadStep = "link-mode" | "upload" | "folder";

/**
 * A later step of an upload failed after earlier ones changed the doc: the error names what already
 * happened (`completed`) and what did not (`failed`), in the message and in the --json envelope.
 */
function partialFailure(
  err: unknown,
  info: { id: string; completed: UploadStep[]; failed: UploadStep; message: string; receipt?: UploadReceipt },
): ApiFailure {
  const base =
    err instanceof ApiFailure
      ? err.body
      : err instanceof CliError
        ? {
            ok: false as const,
            status: 0,
            error: err.code,
            message: err.message,
            ...(err.hint ? { hint: err.hint } : {}),
          }
        : {
            ok: false as const,
            status: 0,
            error: "internal",
            message: (err as Error)?.message ?? String(err),
          };
  const { editToken: _secret, ...receipt } = info.receipt ?? ({} as Partial<UploadReceipt>);
  return new ApiFailure({
    ...base,
    message: `${info.message}: ${base.message}`,
    id: info.id,
    completed: info.completed,
    failed: info.failed,
    ...(info.receipt ? { receipt } : {}),
  } as ApiError);
}

function deriveTitle(receipt: UploadReceipt, input: CollectedInput): string {
  const entry = receipt.pages.find((p) => /^index\./i.test(p.path)) ?? receipt.pages[0];
  return entry?.title || input.files[0]?.path || receipt.id;
}

function printReceipt(r: UploadReceipt, cmd: string, folder: string | undefined, sharedFolder = false): void {
  const headline = r.action === "created" ? "Created" : r.action === "updated" ? "Updated" : "Unchanged";
  out(`${headline}  ${r.url}`);
  const rows: [string, string][] = [];
  // Ownerless docs: the edit link grants owner rights (new versions, settings, delete), for co-owners
  // only. Owned docs (uploaded while logged in): it grants editor rights and also opens a restricted doc.
  if (r.editUrl)
    rows.push([
      "Edit link",
      r.owned
        ? `${r.editUrl}  (editor rights${r.linkMode === "restricted" ? ", also opens this restricted doc" : ""} — share only with editors)`
        : `${r.editUrl}  (owner rights — share only with co-owners)`,
    ]);
  if (r.owned && r.role === "owner") rows.push(["Owner", "you (logged in)"]);
  if (r.linkMode === "restricted")
    rows.push([
      "Access",
      sharedFolder
        ? `restricted: the shared folder's people, and people you add (sharedoc share ${r.id} add <email>)`
        : `restricted: only people you add (sharedoc share ${r.id} add <email>)`,
    ]);
  if (folder !== undefined) rows.push(["Folder", folder === "/" ? "top level" : folder]);
  rows.push(
    ["Raw", r.rawUrl],
    ["Doc ID", r.id],
    ["Version", String(r.version) + (r.action === "unchanged" ? " (content identical, no new version)" : "")],
    [
      "Pages",
      r.pages.length === 1
        ? `${r.pages[0]!.path} (${formatBytes(r.pages[0]!.bytes)})`
        : `${r.pages.length} (${r.pages.map((p) => p.path).join(", ")}), ${formatBytes(r.totalBytes)}`,
    ],
    ["Protected", r.protected ? "yes (password)" : "no"],
    ["Expires", formatExpiry(r.expiresAt)],
  );
  if (r.comments) rows.push(["Comments", `${r.comments.anchored} anchored, ${r.comments.outdated} outdated`]);
  for (const [k, v] of rows) out(`  ${(k + ":").padEnd(11)}${v}`);
  if (r.editToken) out(`  Edit token saved to ${displayPath(registryPath())}`);
  out(`Update: ${cmd}`);
}

export async function checkCommand(
  arg: string,
  opts: GlobalOptions & { type?: string; inline?: boolean },
): Promise<number> {
  const input = await collectInput(arg, opts.type, { inline: opts.inline !== false });
  const json = !!opts.json;
  reportCollected(input, json);
  let res: CheckResponse;
  if (input.issues.length) {
    res = {
      ok: false,
      issues: input.issues,
      pages: [],
      totalBytes: input.totalBytes,
      limits: {
        maxTotalBytes: LIMITS.maxTotalBytes,
        maxPages: LIMITS.maxPages,
        maxPdfBytes: LIMITS.maxPdfBytes,
        maxPdfPages: LIMITS.maxPdfPages,
      },
    };
  } else {
    const { apiUrl } = resolveApiUrl(opts);
    try {
      res = await request<CheckResponse>(apiUrl, "POST", "/api/check", {
        body: { files: input.files },
        timeoutMs: uploadTimeout(input.files),
      });
    } catch (err) {
      // Some servers may answer an invalid upload with a 422 ApiError instead of ok:false.
      if (err instanceof ApiFailure && err.body.issues) {
        res = {
          ok: false,
          issues: err.body.issues,
          pages: [],
          totalBytes: input.totalBytes,
          limits: {
            maxTotalBytes: LIMITS.maxTotalBytes,
            maxPages: LIMITS.maxPages,
            maxPdfBytes: LIMITS.maxPdfBytes,
            maxPdfPages: LIMITS.maxPdfPages,
          },
        };
      } else throw err;
    }
  }
  if (json) {
    printJson({ ...res, ...inliningReport(input) });
  } else if (res.ok) {
    out(
      `Ready. ${res.pages.length} page${res.pages.length === 1 ? "" : "s"}, ${formatBytes(res.totalBytes)}.`,
    );
    for (const p of res.pages) out(`  ${p.path}  ${p.kind}  "${p.title}"  ${formatBytes(p.bytes)}`);
    for (const i of res.issues) out(`  warning: ${formatIssue(i)}`);
  } else {
    out(`Not ready. ${res.issues.length} issue${res.issues.length === 1 ? "" : "s"}:`);
    for (const i of res.issues) out(`  ${formatIssue(i)}`);
  }
  return res.ok ? 0 : 1;
}
