/** Collects the files of an upload (single file, folder, or stdin) and validates them client-side. */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { LIMITS, pagePathSchema, type PolicyIssue, type UploadFile } from "@sharedoc/shared";
import { CliError } from "./api.ts";
import { AssetLoader, InlineBudget, inlineImages, MAX_PAGE_WARNINGS, type InlinedAsset } from "./inline.ts";

export type InputType = "html" | "md";

export interface CollectedInput {
  files: UploadFile[];
  /** Absolute path of the file/folder; null for stdin. */
  sourcePath: string | null;
  kind: "file" | "folder" | "stdin";
  /** Non-page files that were ignored in a folder upload (relative paths); inlined images excluded. */
  skipped: string[];
  /** Whether local images were inlined (file/folder input without --no-inline). */
  inline: boolean;
  /** Local images inlined into pages as `data:` URIs (one entry per page and file). */
  inlined: InlinedAsset[];
  /** Non-fatal problems with image references (missing, outside the folder, unsupported, too large). */
  warnings: PolicyIssue[];
  /** Client-side problems (missing index, limits, bad paths). Upload/check stop when non-empty. */
  issues: PolicyIssue[];
  totalBytes: number;
}

const HTML_EXT = new Set([".html", ".htm"]);
const MD_EXT = new Set([".md", ".markdown"]);

function kindOf(path: string): InputType | null {
  const ext = extname(path).toLowerCase();
  if (HTML_EXT.has(ext)) return "html";
  if (MD_EXT.has(ext)) return "md";
  return null;
}

/** Content starting with `<` (after trimming) is HTML, anything else Markdown. */
export function sniffType(content: string): InputType {
  return content
    .replace(/^\uFEFF/, "")
    .trimStart()
    .startsWith("<")
    ? "html"
    : "md";
}

export async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    throw new CliError(
      "expected content on stdin (pipe it in, e.g. `cat report.md | sharedoc upload -`)",
      "no-stdin",
    );
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin)
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  return Buffer.concat(chunks).toString("utf8");
}

function parseType(type: string | undefined): InputType | undefined {
  if (type === undefined) return undefined;
  const t = type.toLowerCase();
  if (t === "html" || t === "htm") return "html";
  if (t === "md" || t === "markdown") return "md";
  throw new CliError(`--type must be html or md (got ${type})`, "invalid-type");
}

function walk(root: string, dir: string, out: { pages: string[]; skipped: string[] }): void {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(root, full, out);
    else if (entry.isFile()) {
      const rel = relative(root, full).split(sep).join("/");
      (kindOf(entry.name) ? out.pages : out.skipped).push(rel);
    }
  }
}

interface Inlining {
  inline: boolean;
  inlined: InlinedAsset[];
  warnings: PolicyIssue[];
  /** Set when inlining stopped because the upload would exceed the total size limit. */
  budget?: InlineBudget;
}

const NO_INLINING: Inlining = { inline: false, inlined: [], warnings: [] };

/**
 * Inlines the pages' local images in place (`baseDir` per page; `root` bounds what may be read),
 * under one byte budget for the whole upload.
 */
function inlinePages(
  pages: { file: UploadFile; type: InputType; baseDir: string }[],
  root: string,
): Inlining {
  const acc: Inlining = { inline: true, inlined: [], warnings: [] };
  const loader = new AssetLoader(root);
  const budget = new InlineBudget(
    LIMITS.maxTotalBytes,
    pages.reduce((n, p) => n + Buffer.byteLength(p.file.content, "utf8"), 0),
  );
  let omitted = 0;
  for (const { file, type, baseDir } of pages) {
    if (budget.exceeded) break;
    const res = inlineImages(file.content, type, { page: file.path, baseDir, loader, budget });
    file.content = res.content;
    // Loops, not push(...array): spreading 100,000 items as arguments overflows the stack.
    for (const a of res.inlined) acc.inlined.push(a);
    for (const w of res.warnings) {
      if (acc.warnings.length < MAX_PAGE_WARNINGS) acc.warnings.push(w);
      else omitted++;
    }
    omitted += res.omittedWarnings;
  }
  if (omitted) {
    acc.warnings.push({
      path: ".",
      code: "asset-warnings-omitted",
      message: `${omitted} more image warning${omitted === 1 ? "" : "s"} not shown (only the first ${MAX_PAGE_WARNINGS} are listed)`,
    });
  }
  if (budget.exceeded) acc.budget = budget;
  return acc;
}

function finish(
  files: UploadFile[],
  sourcePath: string | null,
  kind: CollectedInput["kind"],
  skipped: string[] = [],
  issues: PolicyIssue[] = [],
  inlining: Inlining = NO_INLINING,
): CollectedInput {
  const totalBytes = files.reduce((n, f) => n + uploadBytes(f), 0);
  const pdf = files.some((f) => f.encoding === "base64");
  if (files.length > LIMITS.maxPages) {
    issues.push({
      path: ".",
      code: "too-many-pages",
      message: `${files.length} pages; the limit is ${LIMITS.maxPages}`,
    });
  }
  const inlinedBytes = inlining.inlined.reduce((n, a) => n + a.dataBytes, 0);
  if (inlining.budget) {
    // Inlining stopped early: the pages are not fully inlined, so report the size it would reach.
    issues.push({
      path: ".",
      code: "too-large",
      message: `over ${formatBytes(inlining.budget.attempted)} in total, over ${formatBytes(inlining.budget.imageBytes)} of it inlined images; the limit is ${formatBytes(LIMITS.maxTotalBytes)} (shrink the images or reference each one less often, or pass --no-inline and link them by https URL)`,
    });
  } else if (!pdf && totalBytes > LIMITS.maxTotalBytes) {
    issues.push({
      path: ".",
      code: "too-large",
      message: inlinedBytes
        ? `${formatBytes(totalBytes)} in total, ${formatBytes(inlinedBytes)} of it inlined images; the limit is ${formatBytes(LIMITS.maxTotalBytes)} (shrink the images, or pass --no-inline and link them by https URL)`
        : `${formatBytes(totalBytes)} in total; the limit is ${formatBytes(LIMITS.maxTotalBytes)}`,
    });
  }
  const { inline, inlined, warnings } = inlining;
  return { files, sourcePath, kind, skipped, issues, totalBytes, inline, inlined, warnings };
}

/**
 * `arg` is a file, a folder, or `-` (stdin). Unless `inline` is false, local images referenced by
 * file/folder pages are inlined as `data:` URIs (never reading outside the file's folder / the folder).
 */
export async function collectInput(
  arg: string,
  typeOpt?: string,
  { inline = true }: { inline?: boolean } = {},
): Promise<CollectedInput> {
  const type = parseType(typeOpt);
  if (arg === "-") {
    const content = await readStdin();
    if (!content.trim()) throw new CliError("stdin was empty", "empty-input");
    const t = type ?? sniffType(content);
    return finish([{ path: t === "html" ? "index.html" : "index.md", content }], null, "stdin");
  }

  const abs = resolve(arg);
  let st;
  try {
    st = statSync(abs);
  } catch {
    throw new CliError(`no such file or folder: ${arg}`, "not-found");
  }

  if (st.isDirectory()) {
    const found = { pages: [] as string[], skipped: [] as string[] };
    walk(abs, abs, found);
    const issues: PolicyIssue[] = [];
    if (found.pages.length === 0) {
      throw new CliError(`folder ${arg} contains no .html or .md files`, "empty-input");
    }
    if (!found.pages.some((p) => /^index\.(html?|md|markdown)$/i.test(p))) {
      issues.push({
        path: ".",
        code: "missing-index",
        message: "a folder upload needs index.html or index.md at its top level (the entry page)",
      });
    }
    const files: UploadFile[] = [];
    for (const rel of found.pages) {
      if (!pagePathSchema.safeParse(rel).success) {
        issues.push({
          path: rel,
          code: "invalid-path",
          message:
            "page paths may only contain letters, digits, space, '.', '_', '-' and '/'; rename the file",
        });
      }
      files.push({ path: rel, content: readFileSync(join(abs, rel), "utf8") });
    }
    const inlining = inline
      ? inlinePages(
          files.map((file) => ({ file, type: kindOf(file.path)!, baseDir: dirname(join(abs, file.path)) })),
          abs,
        )
      : NO_INLINING;
    const used = new Set(inlining.inlined.map((a) => a.file));
    const skipped = found.skipped.filter((p) => !used.has(p));
    return finish(files, abs, "folder", skipped, issues, inlining);
  }

  if (!st.isFile()) throw new CliError(`not a regular file: ${arg}`, "not-found");
  if (extname(abs).toLowerCase() === ".pdf" && typeOpt === undefined) return collectPdf(abs, st.size);
  const detected = kindOf(abs);
  const t = type ?? detected;
  if (!t) {
    throw new CliError(
      `unsupported file type: ${basename(abs)} (expected .html, .htm, .md, .markdown or .pdf; or pass --type html|md)`,
      "unsupported-type",
    );
  }
  const content = readFileSync(abs, "utf8");
  if (!content.trim()) throw new CliError(`${arg} is empty`, "empty-input");
  // Keep the original file name as the page path when it is valid and matches the type; else index.<ext>.
  const name = basename(abs);
  const path =
    detected === t && pagePathSchema.safeParse(name).success
      ? name
      : t === "html"
        ? "index.html"
        : "index.md";
  const file = { path, content };
  const inlining = inline
    ? inlinePages([{ file, type: t, baseDir: dirname(abs) }], dirname(abs))
    : NO_INLINING;
  return finish([file], abs, "file", [], [], inlining);
}

/**
 * A PDF is always the only file of its upload: sent base64-encoded, converted by the server into one
 * page (page pictures + the PDF's text). Nothing is inlined; the size limit is checked here first.
 */
function collectPdf(abs: string, size: number): CollectedInput {
  const name = basename(abs);
  const path = pagePathSchema.safeParse(name).success ? name : "document.pdf";
  const issues: PolicyIssue[] = [];
  if (size > LIMITS.maxPdfBytes) {
    issues.push({
      path,
      code: "pdf-too-large",
      message: `${formatBytes(size)}; PDFs can be up to ${formatBytes(LIMITS.maxPdfBytes)}`,
    });
    return { ...finish([], abs, "file", [], issues), totalBytes: size };
  }
  const bytes = readFileSync(abs);
  if (!bytes.subarray(0, 1024).includes("%PDF-"))
    issues.push({ path, code: "pdf-invalid", message: `${name} does not look like a PDF file` });
  return finish([{ path, content: bytes.toString("base64"), encoding: "base64" }], abs, "file", [], issues);
}

/** Bytes of an upload file (a PDF travels base64-encoded). */
export function uploadBytes(f: UploadFile): number {
  if (f.encoding !== "base64") return Buffer.byteLength(f.content, "utf8");
  return Buffer.byteLength(f.content, "base64");
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}
