/**
 * Readiness (`GET /api/health`): 200 only when Postgres answers, the S3 bucket is reachable, the built
 * web app (index.html and the assets it references) can be served and the server is not shutting down;
 * 503 otherwise. Liveness (`GET /api/health/live`) only says the process answers HTTP, so an outage of
 * Postgres or S3 takes the app out of rotation without restarting it.
 *
 * The endpoint is public: concurrent probes share one check, results are reused briefly, a check whose
 * previous attempt is still running is not started again, and the response names failing checks
 * without their error messages (those go to the log on state change).
 */
import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

export type CheckName = "database" | "storage" | "web";
export type CheckStatus = "ok" | "fail";

export interface HealthReport {
  ok: boolean;
  checks: Record<CheckName, CheckStatus | "skipped"> & { server: "ok" | "shutting-down" };
}

/** A dependency check; it should stop its work when `signal` aborts (timeout). */
interface Pinger {
  ping(signal: AbortSignal): Promise<void>;
}

export interface HealthOptions {
  database: Pinger;
  storage: Pinger;
  /** Directory of the built web app. */
  webDist: string;
  /** Whether the server must serve the web app itself (production); otherwise `web` is "skipped". */
  requireWeb: boolean;
  /** Per-check timeout. */
  timeoutMs?: number;
  /** How long a result is reused. */
  cacheMs?: number;
}

export interface Health {
  check(): Promise<HealthReport>;
  /** From now on the server reports itself not ready (graceful shutdown). */
  markShuttingDown(): void;
}

const ASSET_REF = /\b(?:src|href)="(\/assets\/[^"?#]+)"/g;

async function readableFile(path: string): Promise<void> {
  if (!(await stat(path)).isFile()) throw new Error(`${path} is not a file`);
  await access(path, constants.R_OK);
}

/** index.html plus every `/assets/…` file it references must be readable files. */
async function checkWeb(webDist: string): Promise<void> {
  const html = await readFile(join(webDist, "index.html"), "utf8");
  if (!html.includes('id="root"')) throw new Error("index.html has no app root");
  const assets = [...html.matchAll(ASSET_REF)].map((m) => m[1] as string);
  if (!assets.length) throw new Error("index.html references no /assets/ bundle");
  await Promise.all(assets.map((a) => readableFile(join(webDist, a))));
}

/**
 * Runs `work` with a deadline. Aborts it on timeout, and refuses to start another attempt while an
 * earlier one has not settled yet, so a hanging dependency never accumulates pending probes.
 */
function guarded(work: (signal: AbortSignal) => Promise<void>, timeoutMs: number) {
  let pending: Promise<void> | null = null;
  return (): Promise<void> => {
    if (pending) return Promise.reject(new Error("previous check still pending"));
    const ctrl = new AbortController();
    const attempt = work(ctrl.signal);
    pending = attempt;
    void attempt
      .catch(() => {})
      .finally(() => {
        pending = null;
      });
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ctrl.abort();
        reject(new Error(`timed out after ${timeoutMs} ms`));
      }, timeoutMs);
    });
    return Promise.race([attempt, timeout]).finally(() => clearTimeout(timer));
  };
}

export function createHealth(opts: HealthOptions): Health {
  const timeoutMs = opts.timeoutMs ?? 3000;
  const cacheMs = opts.cacheMs ?? 1000;
  const checks: Partial<Record<CheckName, () => Promise<void>>> = {
    database: guarded((signal) => opts.database.ping(signal), timeoutMs),
    storage: guarded((signal) => opts.storage.ping(signal), timeoutMs),
    ...(opts.requireWeb ? { web: guarded(() => checkWeb(opts.webDist), timeoutMs) } : {}),
  };

  let shuttingDown = false;
  let inflight: Promise<HealthReport> | null = null;
  let cached: { at: number; report: HealthReport } | null = null;
  const lastError = new Map<CheckName, string>();

  async function run(): Promise<HealthReport> {
    const names = Object.keys(checks) as CheckName[];
    const results = await Promise.allSettled(names.map((n) => checks[n]?.()));
    const report: HealthReport = {
      // Read after the checks, so a shutdown that started meanwhile is not reported as ready.
      ok: !shuttingDown,
      checks: {
        server: shuttingDown ? "shutting-down" : "ok",
        database: "ok",
        storage: "ok",
        web: opts.requireWeb ? "ok" : "skipped",
      },
    };
    names.forEach((name, i) => {
      const r = results[i] as PromiseSettledResult<unknown>;
      if (r.status === "fulfilled") {
        if (lastError.delete(name)) console.log(`[sharedoc] health: ${name} recovered`);
        return;
      }
      report.ok = false;
      report.checks[name] = "fail";
      const msg = (r.reason as Error)?.message || String(r.reason);
      if (lastError.get(name) !== msg) console.warn(`[sharedoc] health: ${name} failing: ${msg}`);
      lastError.set(name, msg);
    });
    return report;
  }

  return {
    check() {
      if (cached && Date.now() - cached.at < cacheMs && !shuttingDown) return Promise.resolve(cached.report);
      inflight ??= run()
        .then((report) => {
          cached = { at: Date.now(), report };
          return report;
        })
        .finally(() => {
          inflight = null;
        });
      return inflight;
    },
    markShuttingDown() {
      shuttingDown = true;
      cached = null;
    },
  };
}
