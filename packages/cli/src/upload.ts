/** `sharedoc upload` and `sharedoc check`. */
import {
  DEFAULT_API_URL,
  expiresInSchema,
  LIMITS,
  type CheckResponse,
  type UploadReceipt,
  type UploadRequest,
} from "@sharedoc/shared";
import {
  ApiFailure,
  CliError,
  docPath,
  request,
  requireEditToken,
  resolveApiUrl,
  resolveDoc,
  UPLOAD_TIMEOUT_MS,
  ownerHeaders,
  type ApiUrlSource,
  type GlobalOptions,
} from "./api.ts";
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

function reportSkipped(input: CollectedInput, json: boolean): void {
  if (!json && input.skipped.length) {
    note(
      `note: ignored ${input.skipped.length} non-page file(s) (only .html/.md are uploaded): ${input.skipped.slice(0, 5).join(", ")}${input.skipped.length > 5 ? ", …" : ""}`,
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
  // Re-uploading the same path against the same API URL updates the same doc (matched via docs.json),
  // so the API URL only needs repeating when it came from a flag or doc URL rather than env/config.
  if (apiUrl !== DEFAULT_API_URL && (apiUrlSource === "flag" || apiUrlSource === "doc-url"))
    parts.push("--api-url", quote(apiUrl));
  return parts.join(" ");
}

export async function uploadCommand(arg: string, opts: UploadOptions): Promise<number> {
  validateSettings(opts);
  if (opts.doc && opts.new) throw new CliError("--doc and --new cannot be combined", "invalid-request");
  const input = await collectInput(arg, opts.type);
  const json = !!opts.json;
  reportSkipped(input, json);
  if (input.issues.length) throw clientIssuesError(input);

  // Decide: update an explicit doc, update the doc previously uploaded from this path, or create.
  let target: {
    id: string;
    apiUrl: string;
    apiUrlSource: ApiUrlSource;
    editToken: string;
    explicit: boolean;
  } | null = null;
  let apiUrl: string;
  let apiUrlSource: ApiUrlSource;
  if (opts.doc) {
    const t = resolveDoc(opts.doc, opts);
    target = {
      id: t.id,
      apiUrl: t.apiUrl,
      apiUrlSource: t.apiUrlSource,
      editToken: requireEditToken(t),
      explicit: true,
    };
    ({ apiUrl, apiUrlSource } = t);
  } else {
    ({ apiUrl, source: apiUrlSource } = resolveApiUrl(opts));
    if (!opts.new && input.sourcePath) {
      const prev = findBySource(input.sourcePath, apiUrl);
      if (prev?.editToken)
        target = { id: prev.id, apiUrl, apiUrlSource, editToken: prev.editToken, explicit: false };
    }
  }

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
    try {
      receipt = await request<UploadReceipt>(target.apiUrl, "PUT", docPath(target.id), {
        body,
        headers: ownerHeaders(target.editToken),
        timeoutMs: UPLOAD_TIMEOUT_MS,
      });
    } catch (err) {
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
    receipt = await request<UploadReceipt>(apiUrl, "POST", "/api/docs", {
      body,
      timeoutMs: UPLOAD_TIMEOUT_MS,
    });
  }
  receipt = receipt!;
  if (replacedNote) receipt.note = replacedNote;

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
    printJson({ ...receipt, updateCommand: cmd });
    return 0;
  }
  if (replacedNote) note(`note: ${replacedNote}`);
  printReceipt(receipt, cmd);
  return 0;
}

function deriveTitle(receipt: UploadReceipt, input: CollectedInput): string {
  const entry = receipt.pages.find((p) => /^index\./i.test(p.path)) ?? receipt.pages[0];
  return entry?.title || input.files[0]?.path || receipt.id;
}

function printReceipt(r: UploadReceipt, cmd: string): void {
  const headline = r.action === "created" ? "Created" : r.action === "updated" ? "Updated" : "Unchanged";
  out(`${headline}  ${r.url}`);
  const rows: [string, string][] = [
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
  ];
  if (r.comments) rows.push(["Comments", `${r.comments.anchored} anchored, ${r.comments.outdated} outdated`]);
  for (const [k, v] of rows) out(`  ${(k + ":").padEnd(11)}${v}`);
  if (r.editToken) out(`  Edit token saved to ${displayPath(registryPath())}`);
  out(`Update: ${cmd}`);
}

export async function checkCommand(arg: string, opts: GlobalOptions & { type?: string }): Promise<number> {
  const input = await collectInput(arg, opts.type);
  const json = !!opts.json;
  reportSkipped(input, json);
  let res: CheckResponse;
  if (input.issues.length) {
    res = {
      ok: false,
      issues: input.issues,
      pages: [],
      totalBytes: input.totalBytes,
      limits: { maxTotalBytes: LIMITS.maxTotalBytes, maxPages: LIMITS.maxPages },
    };
  } else {
    const { apiUrl } = resolveApiUrl(opts);
    try {
      res = await request<CheckResponse>(apiUrl, "POST", "/api/check", {
        body: { files: input.files },
        timeoutMs: UPLOAD_TIMEOUT_MS,
      });
    } catch (err) {
      // Some servers may answer an invalid upload with a 422 ApiError instead of ok:false.
      if (err instanceof ApiFailure && err.body.issues) {
        res = {
          ok: false,
          issues: err.body.issues,
          pages: [],
          totalBytes: input.totalBytes,
          limits: { maxTotalBytes: LIMITS.maxTotalBytes, maxPages: LIMITS.maxPages },
        };
      } else throw err;
    }
  }
  if (json) {
    printJson(res);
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
