/** Collects the files of an upload (single file, folder, or stdin) and validates them client-side. */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import { LIMITS, pagePathSchema, type PolicyIssue, type UploadFile } from "@sharedoc/shared";
import { CliError } from "./api.ts";

export type InputType = "html" | "md";

export interface CollectedInput {
  files: UploadFile[];
  /** Absolute path of the file/folder; null for stdin. */
  sourcePath: string | null;
  kind: "file" | "folder" | "stdin";
  /** Non-page files that were ignored in a folder upload (relative paths). */
  skipped: string[];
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

function finish(
  files: UploadFile[],
  sourcePath: string | null,
  kind: CollectedInput["kind"],
  skipped: string[] = [],
  issues: PolicyIssue[] = [],
): CollectedInput {
  const totalBytes = files.reduce((n, f) => n + Buffer.byteLength(f.content, "utf8"), 0);
  if (files.length > LIMITS.maxPages) {
    issues.push({
      path: ".",
      code: "too-many-pages",
      message: `${files.length} pages; the limit is ${LIMITS.maxPages}`,
    });
  }
  if (totalBytes > LIMITS.maxTotalBytes) {
    issues.push({
      path: ".",
      code: "too-large",
      message: `${formatBytes(totalBytes)} in total; the limit is ${formatBytes(LIMITS.maxTotalBytes)}`,
    });
  }
  return { files, sourcePath, kind, skipped, issues, totalBytes };
}

/** `arg` is a file, a folder, or `-` (stdin). */
export async function collectInput(arg: string, typeOpt?: string): Promise<CollectedInput> {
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
    return finish(files, abs, "folder", found.skipped, issues);
  }

  if (!st.isFile()) throw new CliError(`not a regular file: ${arg}`, "not-found");
  const detected = kindOf(abs);
  const t = type ?? detected;
  if (!t) {
    throw new CliError(
      `unsupported file type: ${basename(abs)} (expected .html, .htm, .md or .markdown; or pass --type html|md)`,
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
  return finish([{ path, content }], abs, "file");
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}
