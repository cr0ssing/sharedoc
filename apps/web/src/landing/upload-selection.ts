/**
 * The upload panel's file list, apart from React: picks are applied one after another (a pick made
 * while an earlier one is still being read waits for it), and every pick is checked against the list
 * as it will be — by the paths the files are uploaded under (a file's path inside a dropped folder,
 * not its base name) — before anything is read, and that final list once more after reading.
 */
import type { UploadFile } from "@sharedoc/shared";

export const PDF = /\.pdf$/i;

export const MIXED_MESSAGE =
  "A PDF is published on its own. Remove the other files, or choose the PDF alone.";

/** The path a picked file is uploaded under: its path inside a dropped folder, else its name. */
export function uploadPath(f: File): string {
  // a dropped folder: drop the top-level folder name, keep the relative path inside it
  const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath;
  return rel ? rel.split("/").slice(1).join("/") || f.name : f.name;
}

/** The server refuses a PDF with other files (`pdf-mixed`); the panel says so before the upload. */
export function isMixedPdf(paths: string[]): boolean {
  const unique = new Set(paths);
  return unique.size > 1 && [...unique].some((p) => PDF.test(p));
}

/** `current` with `added` put in (a file under the same path replaces the earlier one). */
export function mergeFiles(current: UploadFile[], added: UploadFile[]): UploadFile[] {
  const byPath = new Map(current.map((f) => [f.path, f]));
  for (const f of added) byPath.set(f.path, f);
  return [...byPath.values()];
}

export type PickResult = { ok: true } | { ok: false; message: string };

export class FileSelection {
  private current: UploadFile[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  private readonly onChange: (files: UploadFile[]) => void;
  private readonly read: (picked: File[]) => Promise<UploadFile[]>;

  constructor(onChange: (files: UploadFile[]) => void, read: (picked: File[]) => Promise<UploadFile[]>) {
    this.onChange = onChange;
    this.read = read;
  }

  get files(): UploadFile[] {
    return this.current;
  }

  /** Adds a pick once every earlier pick is done; refuses one that would mix a PDF with other files. */
  add(picked: File[]): Promise<PickResult> {
    const run = this.queue.then(() => this.apply(picked));
    this.queue = run.catch(() => {});
    return run;
  }

  remove(path: string): void {
    this.set(this.current.filter((f) => f.path !== path));
  }

  clear(): void {
    this.set([]);
  }

  private set(files: UploadFile[]): void {
    this.current = files;
    this.onChange(files);
  }

  private async apply(picked: File[]): Promise<PickResult> {
    const mixed = (paths: string[]) => isMixedPdf(paths);
    // decided from the paths before anything is read (a PDF may be tens of megabytes)
    if (mixed([...this.current.map((f) => f.path), ...picked.map(uploadPath)]))
      return { ok: false, message: MIXED_MESSAGE };
    let read: UploadFile[];
    try {
      read = await this.read(picked);
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
    // the list may have changed while reading (a file removed): check what it would become
    const next = mergeFiles(this.current, read);
    if (mixed(next.map((f) => f.path))) return { ok: false, message: MIXED_MESSAGE };
    this.set(next);
    return { ok: true };
  }
}
