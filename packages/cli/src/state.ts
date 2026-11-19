/**
 * Local state in ~/.sharedoc (or $SHAREDOC_HOME):
 *   config.json  { apiUrl?, name?, clientId }
 *   docs.json    { version: 1, docs: RegistryEntry[] }  — contains edit tokens
 * Directory 0700, files 0600, written atomically (tmp file + rename). Every read-modify-write runs
 * under an exclusive lock file (`<file>.lock`, created with O_EXCL) so parallel CLI processes never
 * lose each other's updates (e.g. edit tokens from concurrent uploads).
 */
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface Config {
  apiUrl?: string;
  name?: string;
  clientId?: string;
}

export interface RegistryEntry {
  id: string;
  apiUrl: string;
  editToken: string | null;
  title: string;
  url: string;
  version: number;
  /** Absolute path of the uploaded file/folder; null for stdin uploads. */
  sourcePath: string | null;
  updatedAt: string;
}

interface RegistryFile {
  version: 1;
  docs: RegistryEntry[];
}

export function stateDir(): string {
  return process.env.SHAREDOC_HOME || join(homedir(), ".sharedoc");
}

/** Path for display, with the home directory abbreviated to `~`. */
export function displayPath(p: string): string {
  const home = homedir();
  return home && p.startsWith(home + "/") ? "~" + p.slice(home.length) : p;
}

export const configPath = (): string => join(stateDir(), "config.json");
export const registryPath = (): string => join(stateDir(), "docs.json");

function ensureDir(): void {
  const dir = stateDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* not ours to fix */
  }
}

function readJson<T>(path: string, fallback: T): T {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch (err) {
    throw new Error(`cannot read ${path}: ${(err as Error).message}`, { cause: err });
  }
}

function writeJsonAtomic(path: string, data: unknown): void {
  ensureDir();
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

// ─── locking ───

/** A lock older than this is considered abandoned (crashed process) and broken. */
const LOCK_STALE_MS = 10_000;
/** Give up waiting for a live lock after this long. */
const LOCK_TIMEOUT_MS = 5_000;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Runs `fn` while holding `<path>.lock` (exclusive create; retried with backoff; stale locks broken by mtime). */
export function withFileLock<T>(path: string, fn: () => T): T {
  ensureDir();
  const lock = `${path}.lock`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let delay = 5;
  for (;;) {
    try {
      const fd = openSync(lock, "wx", 0o600);
      try {
        writeFileSync(fd, `${process.pid}\n`);
      } finally {
        closeSync(fd);
      }
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    let age: number;
    try {
      age = Date.now() - statSync(lock).mtimeMs;
    } catch {
      continue; // released between our open and stat: retry immediately
    }
    if (age > LOCK_STALE_MS) {
      try {
        unlinkSync(lock);
      } catch {
        /* someone else broke it first */
      }
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `timed out waiting for the lock ${lock} (another sharedoc process is writing; delete the file if no sharedoc process is running)`,
      );
    }
    sleepSync(delay + Math.random() * delay);
    delay = Math.min(delay * 2, 200);
  }
  try {
    return fn();
  } finally {
    try {
      unlinkSync(lock);
    } catch {
      /* already gone */
    }
  }
}

// ─── config ───

export function loadConfig(): Config {
  return readJson<Config>(configPath(), {});
}

/** Read-modify-write of config.json under its lock. Returns the saved config. */
export function updateConfig(mutate: (config: Config) => void): Config {
  return withFileLock(configPath(), () => {
    const config = loadConfig();
    mutate(config);
    writeJsonAtomic(configPath(), config);
    return config;
  });
}

/** Stable random commenter id for this machine; created on first use. */
export function clientId(): string {
  const existing = loadConfig().clientId;
  if (existing && existing.length >= 8) return existing;
  const saved = updateConfig((config) => {
    // Re-checked under the lock: a parallel process may have created it meanwhile.
    if (!config.clientId || config.clientId.length < 8)
      config.clientId = "cli_" + randomBytes(12).toString("hex");
  });
  return saved.clientId!;
}

// ─── registry ───

export function loadRegistry(): RegistryEntry[] {
  const file = readJson<Partial<RegistryFile>>(registryPath(), { version: 1, docs: [] });
  return Array.isArray(file.docs) ? file.docs : [];
}

function saveRegistry(docs: RegistryEntry[]): void {
  writeJsonAtomic(registryPath(), { version: 1, docs } satisfies RegistryFile);
}

/** Read-modify-write of docs.json under its lock; `mutate` returns false to skip the write. */
function mutateRegistry(mutate: (docs: RegistryEntry[]) => RegistryEntry[] | false): void {
  withFileLock(registryPath(), () => {
    const next = mutate(loadRegistry());
    if (next) saveRegistry(next);
  });
}

const byRecent = (a: RegistryEntry, b: RegistryEntry): number => b.updatedAt.localeCompare(a.updatedAt);

/** Entry for a doc id; prefers the one stored for `apiUrl` when given. */
export function findDoc(id: string, apiUrl?: string): RegistryEntry | undefined {
  const matches = loadRegistry()
    .filter((d) => d.id === id)
    .sort(byRecent);
  return matches.find((d) => d.apiUrl === apiUrl) ?? matches[0];
}

/** Most recently updated doc uploaded from `sourcePath` against `apiUrl`. */
export function findBySource(sourcePath: string, apiUrl: string): RegistryEntry | undefined {
  return loadRegistry()
    .filter((d) => d.sourcePath === sourcePath && d.apiUrl === apiUrl)
    .sort(byRecent)[0];
}

export function upsertDoc(entry: RegistryEntry): void {
  mutateRegistry((docs) => {
    const i = docs.findIndex((d) => d.id === entry.id && d.apiUrl === entry.apiUrl);
    if (i >= 0) {
      const prev = docs[i]!;
      docs[i] = { ...entry, editToken: entry.editToken ?? prev.editToken };
    } else {
      docs.push(entry);
    }
    return docs;
  });
}

export function updateDoc(id: string, apiUrl: string, patch: Partial<RegistryEntry>): void {
  mutateRegistry((docs) => {
    const entry = docs.find((d) => d.id === id && d.apiUrl === apiUrl);
    if (!entry) return false;
    Object.assign(entry, patch);
    return docs;
  });
}

export function removeDoc(id: string, apiUrl: string): void {
  mutateRegistry((docs) => {
    const rest = docs.filter((d) => !(d.id === id && d.apiUrl === apiUrl));
    return rest.length !== docs.length ? rest : false;
  });
}
