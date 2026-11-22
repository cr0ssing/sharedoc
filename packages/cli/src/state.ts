/**
 * Local state in ~/.sharedoc (or $SHAREDOC_HOME):
 *   config.json  { apiUrl?, name?, clientId }
 *   docs.json    { version: 1, docs: RegistryEntry[], webhookTokens?: WebhookTokenEntry[] }
 *                — contains edit tokens and webhook manage tokens
 *   auth.json    { version: 1, logins: CliAuthEntry[] }  — one login token per API URL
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
import type { CliAuthEntry } from "@sharedoc/shared";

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

/**
 * A webhook manage token (`sdw_…`) the server handed to this machine when it created a webhook without
 * an account or edit token. Sent as `x-sharedoc-webhook-token` (only to `apiUrl`) to list and remove
 * the webhooks it created.
 */
export interface WebhookTokenEntry {
  docId: string;
  apiUrl: string;
  token: string;
  /** Webhooks created with this token (as far as this machine knows). */
  webhookIds: string[];
}

interface RegistryFile {
  version: 1;
  docs: RegistryEntry[];
  webhookTokens?: WebhookTokenEntry[];
}

interface AuthFile {
  version: 1;
  logins: CliAuthEntry[];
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
export const authPath = (): string => join(stateDir(), "auth.json");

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

function loadRegistryFile(): RegistryFile {
  const file = readJson<Partial<RegistryFile>>(registryPath(), { version: 1, docs: [] });
  return {
    version: 1,
    docs: Array.isArray(file.docs) ? file.docs : [],
    ...(Array.isArray(file.webhookTokens) ? { webhookTokens: file.webhookTokens } : {}),
  };
}

export function loadRegistry(): RegistryEntry[] {
  return loadRegistryFile().docs;
}

/** Read-modify-write of docs.json under its lock; `mutate` returns false to skip the write. */
function mutateRegistryFile(mutate: (file: RegistryFile) => boolean): void {
  withFileLock(registryPath(), () => {
    const file = loadRegistryFile();
    if (mutate(file)) writeJsonAtomic(registryPath(), file);
  });
}

function mutateRegistry(mutate: (docs: RegistryEntry[]) => RegistryEntry[] | false): void {
  mutateRegistryFile((file) => {
    const next = mutate(file.docs);
    if (!next) return false;
    file.docs = next;
    return true;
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
  mutateRegistryFile((file) => {
    const docs = file.docs.filter((d) => !(d.id === id && d.apiUrl === apiUrl));
    const hooks = (file.webhookTokens ?? []).filter((w) => !(w.docId === id && w.apiUrl === apiUrl));
    if (docs.length === file.docs.length && hooks.length === (file.webhookTokens ?? []).length) return false;
    file.docs = docs;
    if (file.webhookTokens) file.webhookTokens = hooks;
    return true;
  });
}

// ─── webhook manage tokens (in docs.json) ───

/** Distinct API URLs this machine holds webhook manage tokens for, for a doc id. */
export function webhookApiUrlsFor(docId: string): string[] {
  return [
    ...new Set(
      (loadRegistryFile().webhookTokens ?? []).filter((w) => w.docId === docId).map((w) => w.apiUrl),
    ),
  ];
}

/** Manage tokens this machine holds for a doc on `apiUrl` (never those of another API URL). */
export function webhookTokensFor(docId: string, apiUrl: string): WebhookTokenEntry[] {
  return (loadRegistryFile().webhookTokens ?? []).filter((w) => w.docId === docId && w.apiUrl === apiUrl);
}

/** Remembers that `webhookId` was created with `token` (adds the token if it is new). */
export function addWebhookToken(docId: string, apiUrl: string, token: string, webhookId: string): void {
  mutateRegistryFile((file) => {
    const list = (file.webhookTokens ??= []);
    const entry = list.find((w) => w.docId === docId && w.apiUrl === apiUrl && w.token === token);
    if (entry) {
      if (!entry.webhookIds.includes(webhookId)) entry.webhookIds.push(webhookId);
    } else list.push({ docId, apiUrl, token, webhookIds: [webhookId] });
    return true;
  });
}

/** Forgets a removed webhook; a token with no webhooks left is dropped. */
export function forgetWebhook(docId: string, apiUrl: string, webhookId: string): void {
  mutateRegistryFile((file) => {
    if (!file.webhookTokens) return false;
    let changed = false;
    for (const w of file.webhookTokens) {
      if (w.docId !== docId || w.apiUrl !== apiUrl || !w.webhookIds.includes(webhookId)) continue;
      w.webhookIds = w.webhookIds.filter((id) => id !== webhookId);
      changed = true;
    }
    const kept = file.webhookTokens.filter((w) => w.webhookIds.length > 0);
    if (kept.length !== file.webhookTokens.length) changed = true;
    file.webhookTokens = kept;
    return changed;
  });
}

// ─── logins (auth.json) ───

export function loadLogins(): CliAuthEntry[] {
  const file = readJson<Partial<AuthFile>>(authPath(), { version: 1, logins: [] });
  return Array.isArray(file.logins) ? file.logins.filter((l) => l && typeof l.apiUrl === "string") : [];
}

/** The saved login for exactly this API URL (tokens are never shared between API URLs). */
export function findLogin(apiUrl: string): CliAuthEntry | undefined {
  return loadLogins().find((l) => l.apiUrl === apiUrl);
}

function mutateLogins(mutate: (logins: CliAuthEntry[]) => CliAuthEntry[] | false): void {
  withFileLock(authPath(), () => {
    const next = mutate(loadLogins());
    if (next) writeJsonAtomic(authPath(), { version: 1, logins: next } satisfies AuthFile);
  });
}

/** Saves (or replaces) the login for `entry.apiUrl`. Returns the entry it replaced, if any. */
export function saveLogin(entry: CliAuthEntry): CliAuthEntry | undefined {
  let previous: CliAuthEntry | undefined;
  mutateLogins((logins) => {
    previous = logins.find((l) => l.apiUrl === entry.apiUrl);
    return [...logins.filter((l) => l.apiUrl !== entry.apiUrl), entry];
  });
  return previous;
}

/** Refreshes the cached user of a login, if that login still holds `token`. */
export function updateLoginUser(apiUrl: string, token: string, user: CliAuthEntry["user"]): void {
  mutateLogins((logins) => {
    const entry = logins.find((l) => l.apiUrl === apiUrl && l.token === token);
    if (!entry) return false;
    if (entry.user.id === user.id && entry.user.name === user.name && entry.user.email === user.email)
      return false;
    entry.user = user;
    return logins;
  });
}

/** Removes the login for `apiUrl`; with `token`, only if it still holds that token. */
export function removeLogin(apiUrl: string, token?: string): boolean {
  let removed = false;
  mutateLogins((logins) => {
    const rest = logins.filter((l) => !(l.apiUrl === apiUrl && (token === undefined || l.token === token)));
    removed = rest.length !== logins.length;
    return removed ? rest : false;
  });
  return removed;
}
