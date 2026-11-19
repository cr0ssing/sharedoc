/**
 * Packaging: `npm pack` the built CLI and run the tarball with npx from a directory outside the
 * workspace — proves the bundle has no dependency on the private @sharedoc/shared package.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const pkgDir = fileURLToPath(new URL("..", import.meta.url));

test("npm pack + npx <tarball> works outside the workspace", { timeout: 120_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "sharedoc-pack-"));
  try {
    const packOut = execFileSync("npm", ["pack", "--json", "--pack-destination", dir], {
      cwd: pkgDir,
      encoding: "utf8",
    });
    const [info] = JSON.parse(packOut) as { filename: string; files: { path: string }[] }[];
    const files = info!.files.map((f) => f.path).sort();
    assert.ok(files.includes("dist/cli.js"));
    assert.ok(files.includes("skills/sharedoc-publish/SKILL.md"));
    assert.ok(files.includes("skills/sharedoc-review/SKILL.md"));
    assert.ok(files.includes("README.md"));
    assert.ok(!files.some((f) => f.startsWith("src/") || f.startsWith("test/")));

    const outside = mkdtempSync(join(dir, "outside-"));
    const env = {
      ...process.env,
      npm_config_cache: join(dir, "npm-cache"),
      SHAREDOC_HOME: join(dir, "home"),
    };
    const tarball = join(dir, info!.filename);
    const help = execFileSync("npx", ["--yes", `--package=${tarball}`, "sharedoc", "--help"], {
      cwd: outside,
      encoding: "utf8",
      env,
    });
    assert.match(help, /Usage: sharedoc/);
    assert.match(help, /comments/);
    const version = execFileSync("npx", ["--yes", `--package=${tarball}`, "sharedoc", "--version"], {
      cwd: outside,
      encoding: "utf8",
      env,
    });
    assert.match(version.trim(), /^\d+\.\d+\.\d+$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
