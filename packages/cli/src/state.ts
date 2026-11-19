/**
 * Local state in ~/.sharedoc (or $SHAREDOC_HOME):
 *   config.json  { apiUrl?, name?, clientId }
 *   docs.json    { version: 1, docs: RegistryEntry[] }  — contains edit tokens
 * Directory 0700, files 0600, written atomically (tmp file + rename).
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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
    throw new Error(`cannot read ${path}: ${(err as Error).message}`);
  }
}

function writeJsonAtomic(path: string, data: unknown): void {
  ensureDir();
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

// ─── config ───

export function loadConfig(): Config {
  return readJson<Config>(configPath(), {});
}

export function saveConfig(config: Config): void {
  writeJsonAtomic(configPath(), config);
}

/** Stable random commenter id for this machine; created on first use. */
export function clientId(): string {
  const config = loadConfig();
  if (config.clientId && config.clientId.length >= 8) return config.clientId;
  const id = "cli_" + randomBytes(12).toString("hex");
  saveConfig({ ...config, clientId: id });
  return id;
}

// ─── registry ───

export function loadRegistry(): RegistryEntry[] {
  const file = readJson<Partial<RegistryFile>>(registryPath(), { version: 1, docs: [] });
  return Array.isArray(file.docs) ? file.docs : [];
}

function saveRegistry(docs: RegistryEntry[]): void {
  writeJsonAtomic(registryPath(), { version: 1, docs } satisfies RegistryFile);
}

const byRecent = (a: RegistryEntry, b: RegistryEntry): number => b.updatedAt.localeCompare(a.updatedAt);

/** Entry for a doc id; prefers the one stored for `apiUrl` when given. */
export function findDoc(id: string, apiUrl?: string): RegistryEntry | undefined {
  const matches = loadRegistry().filter((d) => d.id === id).sort(byRecent);
  return matches.find((d) => d.apiUrl === apiUrl) ?? matches[0];
}

/** Most recently updated doc uploaded from `sourcePath` against `apiUrl`. */
export function findBySource(sourcePath: string, apiUrl: string): RegistryEntry | undefined {
  return loadRegistry()
    .filter((d) => d.sourcePath === sourcePath && d.apiUrl === apiUrl)
    .sort(byRecent)[0];
}

export function upsertDoc(entry: RegistryEntry): void {
  const docs = loadRegistry();
  const i = docs.findIndex((d) => d.id === entry.id && d.apiUrl === entry.apiUrl);
  if (i >= 0) {
    const prev = docs[i]!;
    docs[i] = { ...entry, editToken: entry.editToken ?? prev.editToken };
  } else {
    docs.push(entry);
  }
  saveRegistry(docs);
}

export function updateDoc(id: string, apiUrl: string, patch: Partial<RegistryEntry>): void {
  const docs = loadRegistry();
  const entry = docs.find((d) => d.id === id && d.apiUrl === apiUrl);
  if (!entry) return;
  Object.assign(entry, patch);
  saveRegistry(docs);
}

export function removeDoc(id: string, apiUrl: string): void {
  const docs = loadRegistry();
  const rest = docs.filter((d) => !(d.id === id && d.apiUrl === apiUrl));
  if (rest.length !== docs.length) saveRegistry(rest);
}
