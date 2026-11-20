import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { createHealth } from "../src/health.ts";
import type { Services } from "../src/services.ts";

let dist: string;
let dbUp: boolean;
let s3Up: boolean;
let dbPings: number;

const database = {
  ping: () => {
    dbPings++;
    return dbUp ? Promise.resolve() : Promise.reject(new Error("ECONNREFUSED 10.0.0.5:5432"));
  },
};
const storage = {
  ping: () => (s3Up ? Promise.resolve() : Promise.reject(new Error("NoSuchBucket"))),
};

function writeDist(html: string, assets: string[]) {
  mkdirSync(join(dist, "assets"), { recursive: true });
  writeFileSync(join(dist, "index.html"), html);
  for (const a of assets) writeFileSync(join(dist, a), "");
}
const INDEX = `<!doctype html><script type="module" src="/assets/index-abc.js"></script>
<link rel="stylesheet" href="/assets/index-abc.css"><div id="root"></div>`;
const ASSETS = ["assets/index-abc.js", "assets/index-abc.css"];

beforeEach(() => {
  dist = mkdtempSync(join(tmpdir(), "sharedoc-health-"));
  dbUp = true;
  s3Up = true;
  dbPings = 0;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  rmSync(dist, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const health = (requireWeb = true) =>
  createHealth({ database, storage, webDist: dist, requireWeb, cacheMs: 0, timeoutMs: 200 });

describe("health", () => {
  it("is ready when Postgres, S3 and the built web app are", async () => {
    writeDist(INDEX, ASSETS);
    expect(await health().check()).toEqual({
      ok: true,
      checks: { server: "ok", database: "ok", storage: "ok", web: "ok" },
    });
  });

  it("fails when a dependency is down", async () => {
    writeDist(INDEX, ASSETS);
    dbUp = false;
    expect(await health().check()).toMatchObject({ ok: false, checks: { database: "fail", storage: "ok" } });
    dbUp = true;
    s3Up = false;
    expect(await health().check()).toMatchObject({ ok: false, checks: { database: "ok", storage: "fail" } });
  });

  it("fails when the web app or one of its bundles is missing or not a file", async () => {
    expect(await health().check()).toMatchObject({ ok: false, checks: { web: "fail" } });
    writeDist(INDEX, ["assets/index-abc.js"]);
    expect(await health().check()).toMatchObject({ ok: false, checks: { web: "fail" } });
    mkdirSync(join(dist, "assets/index-abc.css"));
    expect(await health().check()).toMatchObject({ ok: false, checks: { web: "fail" } });
  });

  it("skips the web app when the server does not serve it (development)", async () => {
    expect(await health(false).check()).toMatchObject({ ok: true, checks: { web: "skipped" } });
  });

  it("times out a hanging dependency, aborts it and never stacks up attempts", async () => {
    const started: AbortSignal[] = [];
    let release = () => {};
    const stalled = {
      // Ignores the abort, like a connection that stopped answering.
      ping: (signal: AbortSignal) => {
        started.push(signal);
        return new Promise<void>((resolve) => (release = resolve));
      },
    };
    const h = createHealth({
      database: stalled,
      storage,
      webDist: dist,
      requireWeb: false,
      cacheMs: 0,
      timeoutMs: 30,
    });
    for (let i = 0; i < 3; i++)
      expect(await h.check()).toMatchObject({ ok: false, checks: { database: "fail" } });
    expect(started).toHaveLength(1);
    expect(started[0]?.aborted).toBe(true);
    release();
    await new Promise((r) => setTimeout(r, 0));
    expect(await h.check()).toMatchObject({ checks: { database: "fail" } });
    expect(started).toHaveLength(2);
  });

  it("shares concurrent and recent checks", async () => {
    const h = createHealth({ database, storage, webDist: dist, requireWeb: false, cacheMs: 60_000 });
    await Promise.all([h.check(), h.check(), h.check()]);
    await h.check();
    expect(dbPings).toBe(1);
  });

  it("is not ready once shutting down", async () => {
    const h = createHealth({ database, storage, webDist: dist, requireWeb: false, cacheMs: 60_000 });
    expect((await h.check()).ok).toBe(true);
    h.markShuttingDown();
    expect(await h.check()).toMatchObject({ ok: false, checks: { server: "shutting-down" } });
  });

  it("answers 503 on readiness and 200 on liveness over HTTP, without error details", async () => {
    writeDist(INDEX, ASSETS);
    dbUp = false;
    const app = buildApp({ config: loadConfig({}), health: health() } as unknown as Services);
    const ready = await app.request("/api/health");
    expect(ready.status).toBe(503);
    expect(ready.headers.get("cache-control")).toBe("no-store");
    const text = await ready.text();
    expect(JSON.parse(text)).toMatchObject({ ok: false, checks: { database: "fail" } });
    expect(text).not.toContain("ECONNREFUSED");
    const live = await app.request("/api/health/live");
    expect(live.status).toBe(200);
    expect(await live.json()).toEqual({ ok: true });
  });
});
