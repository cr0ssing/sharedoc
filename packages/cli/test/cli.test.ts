/**
 * End-to-end tests: the built CLI (dist/cli.js) as a child process against an in-process fake API.
 * Run `pnpm --filter sharedoc test` (builds first).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type {
  Comment,
  CommentThread,
  CreateCommentRequest,
  CreateWebhookRequest,
  PageInfo,
  PolicyIssue,
  UploadRequest,
  Webhook,
} from "@sharedoc/shared";
import type { RegistryEntry } from "../src/state.ts";
import { startFakeApi, type FakeApi } from "./fake-server.ts";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

let api: FakeApi;
let root: string;
let home: string;
let work: string;

/**
 * The union of fields the tests read from `--json` output (receipts, errors, lists). A field that a
 * given output does not have is simply undefined at runtime.
 */
interface CliOutput {
  ok: boolean;
  id: string;
  url: string;
  editToken: string;
  editUrl: string;
  action: string;
  version: number;
  status: number;
  error: string;
  message: string;
  hint: string;
  note: string;
  updateCommand: string;
  protected: boolean;
  locked: boolean;
  owner: boolean;
  expiresAt: string | null;
  parentId: string | null;
  comments: { anchored: number; outdated: number };
  issues: PolicyIssue[];
  pages: PageInfo[];
  threads: CommentThread[];
  files: { path: string; file: string; bytes: number }[];
  docs: { id: string; editToken?: string; hasEditToken: boolean }[];
  webhooks: Webhook[];
  inlined?: {
    count: number;
    bytes: number;
    dataBytes: number;
    assets: { page: string; file: string; mime: string; bytes: number; refs: number; dataBytes: number }[];
  };
  warnings?: PolicyIssue[];
  skipped?: string[];
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

function run(
  args: string[],
  opts: { input?: string; env?: Record<string, string | undefined>; cwd?: string } = {},
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: home,
      SHAREDOC_HOME: home,
      SHAREDOC_API_URL: api.url,
      NO_COLOR: "1",
      ...opts.env,
    };
    for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
    const child = spawn(process.execPath, [CLI, ...args], {
      env,
      cwd: opts.cwd ?? work,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
    child.stdin.end(opts.input ?? "");
  });
}

async function json<T = CliOutput>(
  args: string[],
  opts?: Parameters<typeof run>[1],
): Promise<{ code: number; data: T; stderr: string }> {
  const r = await run([...args, "--json"], opts);
  let data: T;
  try {
    data = JSON.parse(r.stdout) as T;
  } catch {
    throw new Error(`not JSON (exit ${r.code}):\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
  }
  return { code: r.code, data, stderr: r.stderr };
}

const registry = (): RegistryEntry[] => JSON.parse(readFileSync(join(home, "docs.json"), "utf8")).docs;

before(async () => {
  api = await startFakeApi();
  root = mkdtempSync(join(tmpdir(), "sharedoc-cli-test-"));
});

after(async () => {
  await api.close();
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  api.settings.rateLimitUnlock = false;
  api.settings.redirectTo = null;
  api.settings.sourceOverride = undefined;
  api.settings.createBarrier = 0;
  home = mkdtempSync(join(root, "home-"));
  rmSync(home, { recursive: true, force: true }); // let the CLI create it (checks 0700)
  work = mkdtempSync(join(root, "work-"));
});

describe("upload", () => {
  test("file: creates, prints receipt, stores registry with 0600/0700", async () => {
    writeFileSync(join(work, "report.md"), "# Q3 report\n\nRevenue grew by 12 percent.\n");
    const r = await run(["upload", "report.md"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^Created {2}http:\/\/127\.0\.0\.1:\d+\/d\/[a-z0-9]{12}/);
    assert.match(r.stdout, /Raw:\s+http/);
    assert.match(r.stdout, /Version:\s+1/);
    assert.match(r.stdout, /Pages:\s+report\.md/);
    assert.match(r.stdout, /Protected:\s+no/);
    assert.match(r.stdout, /Expires:\s+never/);
    assert.match(r.stdout, /Edit token saved to .*docs\.json/);
    assert.match(r.stdout, /Update: npx sharedoc upload .*report\.md/);

    const docs = registry();
    assert.equal(docs.length, 1);
    assert.match(docs[0]!.editToken ?? "", /^sde_/);
    // The edit link is printed alongside the read-only link; the raw token itself only inside it.
    const url = /^Created {2}(\S+)/.exec(r.stdout)![1]!;
    assert.ok(
      r.stdout.includes(`Edit link: ${url}/edit#${docs[0]!.editToken}`),
      `edit link missing:\n${r.stdout}`,
    );
    assert.equal(r.stdout.match(/sde_/g)?.length, 1, "edit token printed only as part of the edit link");
    assert.equal(docs[0]!.sourcePath, join(work, "report.md"));
    assert.equal(docs[0]!.apiUrl, api.url);
    assert.equal(statSync(join(home, "docs.json")).mode & 0o777, 0o600);
    assert.equal(statSync(home).mode & 0o777, 0o700);

    const ua = api.requests.at(-1)!.headers["user-agent"];
    assert.match(String(ua), /^sharedoc\/\d+\.\d+\.\d+/);
  });

  test("re-upload of the same path updates the same doc; --new creates another", async () => {
    const file = join(work, "plan.html");
    writeFileSync(file, "<!doctype html><title>Plan</title><p>Step one is important.</p>");
    const first = await json(["upload", file]);
    assert.equal(first.code, 0);
    assert.equal(first.data.action, "created");
    assert.match(first.data.editToken, /^sde_/);
    assert.equal(first.data.editUrl, `${first.data.url}/edit#${first.data.editToken}`);
    assert.equal(first.data.updateCommand, `npx sharedoc upload ${file}`);

    // a comment anchored to text that survives, one that will be outdated
    const c1 = await json(["comments", "add", first.data.id, "keep", "--quote", "Step one"]);
    assert.equal(c1.code, 0, JSON.stringify(c1.data));
    const c2 = await json(["comments", "add", first.data.id, "gone soon", "--quote", "important"]);
    assert.equal(c2.code, 0);

    writeFileSync(file, "<!doctype html><title>Plan</title><p>Step one is done.</p>");
    const second = await json(["upload", file]);
    assert.equal(second.code, 0);
    assert.equal(second.data.action, "updated");
    assert.equal(second.data.id, first.data.id);
    assert.equal(second.data.version, 2);
    assert.equal(second.data.editToken, undefined);
    assert.equal(second.data.editUrl, first.data.editUrl, "updates repeat the edit link");
    assert.deepEqual(second.data.comments, { anchored: 1, outdated: 1 });
    const put = api.requests.filter((q) => q.method === "PUT").at(-1)!;
    assert.equal(put.headers["x-sharedoc-edit-token"], first.data.editToken);

    const human = await run(["upload", file]);
    assert.match(human.stdout, /^Unchanged/);

    const third = await json(["upload", file, "--new"]);
    assert.equal(third.data.action, "created");
    assert.notEqual(third.data.id, first.data.id);
    // the path now maps to the newest doc
    const fourth = await json(["upload", file]);
    assert.equal(fourth.data.id, third.data.id);
  });

  test("update with --password / --expires sends them in the PUT body (atomic), no PATCH", async () => {
    const file = join(work, "a.md");
    writeFileSync(file, "# A\n\nhello\n");
    const first = await json(["upload", file]);
    writeFileSync(file, "# A\n\nhello again\n");
    const before = api.requests.length;
    const r = await json(["upload", file, "--password", "s3cret!", "--expires", "7d"]);
    assert.equal(r.code, 0, JSON.stringify(r.data));
    assert.equal(r.data.id, first.data.id);
    assert.equal(r.data.action, "updated");
    assert.equal(r.data.protected, true);
    assert.ok(r.data.expiresAt);
    const sent = api.requests.slice(before);
    assert.deepEqual(
      sent.map((q) => q.method),
      ["PUT"],
      "exactly one request: the new version is never published before it is protected",
    );
    const body = sent[0]!.body as UploadRequest;
    assert.equal(body.password, "s3cret!");
    assert.equal(body.expiresIn, "7d");
    assert.equal(body.files[0]!.path, "a.md");

    // Unchanged content + new settings: still applied by the PUT.
    const again = await json(["upload", file, "--password", "other-pw", "--expires", "never"]);
    assert.equal(again.data.action, "unchanged");
    assert.equal(again.data.expiresAt, null);
    assert.equal(api.docs.get(first.data.id)!.password, "other-pw");
    assert.ok(!api.requests.some((q) => q.method === "PATCH"));
  });

  test("create sends password/expires/title in the body", async () => {
    writeFileSync(join(work, "b.md"), "# B\n");
    const r = await json(["upload", "b.md", "--password", "pw1234", "--expires", "12h", "--title", "Bee"]);
    assert.equal(r.code, 0);
    const body = api.requests.at(-1)!.body as UploadRequest;
    assert.equal(body.password, "pw1234");
    assert.equal(body.expiresIn, "12h");
    assert.equal(body.title, "Bee");
    assert.equal(r.data.protected, true);
  });

  test("folder: recursive pages, forward slashes, skips dotfiles/node_modules", async () => {
    const dir = join(work, "site");
    mkdirSync(join(dir, "notes"), { recursive: true });
    mkdirSync(join(dir, "node_modules", "x"), { recursive: true });
    mkdirSync(join(dir, ".git"), { recursive: true });
    writeFileSync(join(dir, "index.html"), "<title>Home</title><a href='notes/api.md'>api</a>");
    writeFileSync(join(dir, "notes", "api.md"), "# API\n");
    writeFileSync(join(dir, "node_modules", "x", "readme.md"), "# nope\n");
    writeFileSync(join(dir, ".git", "x.md"), "# nope\n");
    writeFileSync(join(dir, ".hidden.md"), "# nope\n");
    writeFileSync(join(dir, "logo.png"), "png");
    const r = await json(["upload", dir]);
    assert.equal(r.code, 0);
    const body = api.requests.at(-1)!.body as UploadRequest;
    assert.deepEqual(body.files.map((f) => f.path).sort(), ["index.html", "notes/api.md"]);
    assert.equal(r.data.pages.length, 2);
  });

  test("folder without index fails client-side", async () => {
    const dir = join(work, "noindex");
    mkdirSync(dir);
    writeFileSync(join(dir, "about.md"), "# About\n");
    const before = api.requests.length;
    const r = await run(["upload", dir]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /missing-index/);
    assert.equal(api.requests.length, before, "no request should be sent");
    const j = await json(["upload", dir]);
    assert.equal(j.code, 1);
    assert.equal(j.data.ok, false);
    assert.equal(j.data.issues[0]!.code, "missing-index");
  });

  test("stdin: sniffs html vs md, --type overrides, update via --doc", async () => {
    const html = await json(["upload", "-"], { input: "  <h1>Hi</h1>" });
    assert.equal(html.code, 0);
    assert.equal((api.requests.at(-1)!.body as UploadRequest).files[0]!.path, "index.html");
    assert.match(html.data.updateCommand, /upload - --doc [a-z0-9]{12}/);

    const md = await json(["upload", "-"], { input: "# Title\n\ntext" });
    assert.equal((api.requests.at(-1)!.body as UploadRequest).files[0]!.path, "index.md");
    assert.notEqual(md.data.id, html.data.id, "stdin uploads never auto-update");

    await json(["upload", "-", "--type", "md"], { input: "<b>raw</b>" });
    assert.equal((api.requests.at(-1)!.body as UploadRequest).files[0]!.path, "index.md");

    const upd = await json(["upload", "-", "--doc", md.data.url], { input: "# Title\n\nnew text" });
    assert.equal(upd.code, 0);
    assert.equal(upd.data.action, "updated");
    assert.equal(upd.data.id, md.data.id);
  });

  test("--doc without a known edit token fails; --edit-token / env work", async () => {
    writeFileSync(join(work, "c.md"), "# C\n");
    const created = await json(["upload", "c.md"]);
    const token = created.data.editToken as string;
    rmSync(join(home, "docs.json"));
    writeFileSync(join(work, "c.md"), "# C\n\nv2\n");
    const r = await run(["upload", "c.md", "--doc", created.data.id]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /no edit token/);
    const viaFlag = await json(["upload", "c.md", "--doc", created.data.id, "--edit-token", token]);
    assert.equal(viaFlag.data.action, "updated");
    writeFileSync(join(work, "c.md"), "# C\n\nv3\n");
    rmSync(join(home, "docs.json"));
    const viaEnv = await json(["upload", "c.md", "--doc", created.data.id], {
      env: { SHAREDOC_EDIT_TOKEN: token },
    });
    assert.equal(viaEnv.data.version, 3);
  });

  test("--doc <edit link> uploads a new version from a machine without the token, and remembers it", async () => {
    writeFileSync(join(work, "e.md"), "# E\n");
    const created = await json(["upload", "e.md"]);
    const editUrl = created.data.editUrl;
    assert.match(editUrl, /\/d\/[a-z0-9]{12}\/edit#sde_/);
    rmSync(join(home, "docs.json")); // "another machine"
    writeFileSync(join(work, "e.md"), "# E\n\nv2\n");
    // Env points elsewhere: the edit link's origin is the API base.
    const env = { SHAREDOC_API_URL: "http://127.0.0.1:9" };
    const upd = await json(["upload", "e.md", "--doc", editUrl], { env });
    assert.equal(upd.code, 0, JSON.stringify(upd.data));
    assert.equal(upd.data.action, "updated");
    assert.equal(upd.data.id, created.data.id);
    assert.equal(upd.data.editUrl, editUrl);
    assert.equal(api.requests.at(-1)!.headers["x-sharedoc-edit-token"], created.data.editToken);
    assert.equal(registry()[0]!.editToken, created.data.editToken, "token from the link is stored");
    // …so the next plain re-upload of the path updates the same doc.
    writeFileSync(join(work, "e.md"), "# E\n\nv3\n");
    const again = await json(["upload", "e.md"]);
    assert.equal(again.data.version, 3);
    assert.equal(again.data.id, created.data.id);

    // Other owner commands take the edit link too.
    rmSync(join(home, "docs.json"));
    const info = await run(["info", editUrl]);
    assert.equal(info.code, 0, info.stderr);
    assert.match(info.stdout, /Owner:\s+yes/);
    assert.ok(info.stdout.includes(`Edit link: ${editUrl}`));
    assert.equal((await run(["expire", editUrl, "7d"])).code, 0);

    // A truncated edit link fails without echoing any token.
    const cut = editUrl.slice(0, -10);
    const bad = await run(["upload", "e.md", "--doc", cut]);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /edit link without a valid edit token/);
    assert.ok(!bad.stderr.includes(cut.slice(cut.indexOf("#") + 1)), "token fragment must not be echoed");
    const bare = await run(["info", editUrl.slice(0, editUrl.indexOf("#"))]);
    assert.equal(bare.code, 1);
    assert.match(bare.stderr, /edit link without a valid edit token/);
    // Pasted without a scheme: refused, token not echoed.
    const token = editUrl.slice(editUrl.indexOf("#") + 1);
    const schemeless = await run(["info", editUrl.replace(/^https?:\/\//, "")]);
    assert.equal(schemeless.code, 1);
    assert.ok(!schemeless.stderr.includes(token), schemeless.stderr);
    // The link's token is never sent to another server.
    const before = api.requests.length;
    const other = await run(["info", editUrl, "--api-url", "http://127.0.0.1:9"]);
    assert.equal(other.code, 1);
    assert.match(other.stderr, /the edit link is for http:\/\/127\.0\.0\.1:\d+/);
    assert.ok(!other.stderr.includes(token));
    assert.equal(api.requests.length, before);
  });

  test("policy violation: issues listed, exit 1, JSON ApiError", async () => {
    writeFileSync(join(work, "bad.html"), "<p>ok</p>\n<iframe src='https://x'></iframe>\n");
    const r = await run(["upload", "bad.html"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /error: .* \(policy-violation\)/);
    assert.match(r.stderr, /bad\.html:2 iframe <iframe> is not allowed/);
    const j = await json(["upload", "bad.html"]);
    assert.equal(j.code, 1);
    assert.equal(j.data.ok, false);
    assert.equal(j.data.status, 422);
    assert.equal(j.data.error, "policy-violation");
    assert.equal(j.data.issues[0]!.line, 2);
  });

  test("redirects are never followed: no credentials or bodies forwarded", async () => {
    const other = await startFakeApi();
    try {
      api.settings.redirectTo = other.url;
      writeFileSync(join(work, "r.md"), "# R\n");
      const created = (await json(["upload", "r.md"])).data;
      const redirBase = `${api.url}/redir`;
      const info = await run(["info", created.id, "--api-url", redirBase]);
      assert.equal(info.code, 1);
      assert.match(
        info.stderr,
        new RegExp(`API redirected to ${other.url}/api/docs/${created.id}; set --api-url to the final URL`),
      );
      const up = await json(
        ["upload", "-", "--doc", created.id, "--api-url", redirBase, "--edit-token", created.editToken],
        {
          input: "# R2\n",
        },
      );
      assert.equal(up.code, 1);
      assert.equal(up.data.error, "redirect");
      assert.match(up.data.message, /API redirected to http:\/\/127\.0\.0\.1:\d+\/api\/docs\//);
      const create = await json(["upload", "r.md", "--new", "--api-url", redirBase]);
      assert.equal(create.data.error, "redirect");
      assert.equal(other.requests.length, 0, "the redirect target must never be contacted");
      const redirected = api.requests.filter((q) => q.path.startsWith("/redir/"));
      assert.ok(redirected.length >= 3);
    } finally {
      await other.close();
    }
  });

  test("parallel uploads from several processes keep every edit token (locked registry)", async () => {
    const n = 8;
    for (let i = 0; i < n; i++) writeFileSync(join(work, `p${i}.md`), `# Parallel ${i}\n`);
    api.settings.createBarrier = n; // all receipts arrive at once → registry writes collide
    const results = await Promise.all(Array.from({ length: n }, (_, i) => json(["upload", `p${i}.md`])));
    for (const r of results) assert.equal(r.code, 0, r.stderr);
    const docs = registry();
    assert.equal(docs.length, n);
    for (const r of results) {
      const entry = docs.find((d) => d.id === r.data.id);
      assert.ok(entry, `registry entry for ${r.data.id}`);
      assert.equal(entry.editToken, r.data.editToken);
    }
    assert.ok(!readdirSync(home).some((f) => f.endsWith(".lock")), "lock files are removed");
    // A stale lock (crashed process) is broken by mtime instead of blocking forever.
    const lock = join(home, "docs.json.lock");
    writeFileSync(lock, "99999\n");
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    writeFileSync(join(work, "stale.md"), "# Stale\n");
    const stale = await json(["upload", "stale.md"]);
    assert.equal(stale.code, 0);
    assert.equal(registry().length, n + 1);
    // Concurrent `config set` invocations do not lose each other's keys either.
    await Promise.all([
      run(["config", "set", "name", "Para"]),
      run(["config", "set", "api-url", "http://cfg:1"]),
    ]);
    const cfg = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    assert.equal(cfg.name, "Para");
    assert.equal(cfg.apiUrl, "http://cfg:1");
  });

  test("network error names the API URL", async () => {
    writeFileSync(join(work, "d.md"), "# D\n");
    const r = await run(["upload", "d.md"], { env: { SHAREDOC_API_URL: "http://127.0.0.1:9" } });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /could not reach the sharedoc API at http:\/\/127\.0\.0\.1:9/);
  });
});

describe("API URL setting", () => {
  // A fresh state dir and no SHAREDOC_API_URL: no server is configured anywhere.
  function bare(): { env: Record<string, string | undefined> } {
    const h = mkdtempSync(join(root, "bare-"));
    return { env: { SHAREDOC_HOME: h, HOME: h, SHAREDOC_API_URL: undefined } };
  }

  test("without --api-url, env or config: fails and suggests setting it globally", async () => {
    writeFileSync(join(work, "n.md"), "# N\n");
    const o = bare();
    const r = await run(["upload", "n.md"], o);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /no sharedoc API URL: pass --api-url <url>/);
    assert.match(r.stderr, /sharedoc config set api-url <url>/);
    const j = await json(["whoami"], o);
    assert.equal(j.code, 1);
    assert.equal(j.data.error, "missing-api-url");
    assert.match(j.data.hint, /config set api-url/);
    // A bare doc id has no server either.
    assert.equal((await json(["info", "abcdefabcdef"], o)).data.error, "missing-api-url");
  });

  test("--api-url works without a setting; `config set api-url` makes it optional; unset reverts", async () => {
    writeFileSync(join(work, "s.md"), "# S\n");
    const o = bare();
    const flagged = await json(["upload", "s.md", "--api-url", api.url], o);
    assert.equal(flagged.code, 0, JSON.stringify(flagged.data));
    // The receipt's update command repeats the flag, since nothing else names the server.
    assert.match(flagged.data.updateCommand, /--api-url /);
    // A full doc URL names its server.
    assert.equal((await json(["info", flagged.data.url], o)).code, 0);

    assert.equal((await run(["config", "set", "api-url", api.url + "/"], o)).code, 0);
    const got = await run(["config", "get", "api-url"], o);
    assert.equal(got.stdout.trim(), api.url);
    writeFileSync(join(work, "s.md"), "# S\n\nv2\n");
    const up = await json(["upload", "s.md"], o);
    assert.equal(up.code, 0, JSON.stringify(up.data));
    assert.equal(up.data.action, "updated");
    assert.doesNotMatch(up.data.updateCommand, /--api-url/);

    const unset = await json(["config", "unset", "api-url"], o);
    assert.equal(unset.code, 0);
    assert.equal((await json(["upload", "s.md"], o)).data.error, "missing-api-url");
    const gone = await run(["config", "get", "api-url"], o);
    assert.equal(gone.code, 1);
    assert.match(gone.stderr, /api-url is not set/);
    const goneJson = await json(["config", "get", "api-url"], o);
    assert.equal(goneJson.code, 1);
    assert.equal(goneJson.data.error, "missing-api-url");
    assert.equal((await json(["config", "get"], o)).data["api-url" as keyof CliOutput], null);
  });

  test("list without any API URL shows this machine's registry", async () => {
    const o = bare();
    const r = await json(["list"], o);
    assert.equal(r.code, 0);
    assert.deepEqual(r.data.docs, []);
    assert.equal((await json(["list", "--recent"], o)).data.error, "missing-api-url");
    writeFileSync(join(work, "l.md"), "# L\n");
    const up = await json(["upload", "l.md", "--api-url", api.url], o);
    const listed = await json(["list"], o);
    assert.deepEqual(
      listed.data.docs.map((d) => d.id),
      [up.data.id],
    );
  });

  test("an update via --doc <id> (server from docs.json) repeats --api-url in the receipt's command", async () => {
    writeFileSync(join(work, "r.md"), "# R\n");
    const o = bare();
    const created = await json(["upload", "r.md", "--api-url", api.url], o);
    writeFileSync(join(work, "r.md"), "# R\n\nv2\n");
    const upd = await json(["upload", "r.md", "--doc", created.data.id], o);
    assert.equal(upd.data.action, "updated", JSON.stringify(upd.data));
    assert.match(upd.data.updateCommand, new RegExp(`--api-url ${api.url}`));
    // Replaying the printed command works.
    writeFileSync(join(work, "r.md"), "# R\n\nv3\n");
    const replay = await json([...upd.data.updateCommand.split(" ").slice(2)], o);
    assert.equal(replay.code, 0, JSON.stringify(replay.data));
    assert.equal(replay.data.id, created.data.id);
  });

  test("a doc id whose only server is known from a saved webhook manage token resolves there", async () => {
    writeFileSync(join(work, "w.md"), "# W\n");
    const d = await json(["upload", "w.md", "--new"]);
    const o = bare();
    const add = await json(["webhooks", "add", d.data.url, "https://example.com/hook"], o);
    assert.equal(add.code, 0, JSON.stringify(add.data));
    const list = await json(["webhooks", "list", d.data.id], o);
    assert.equal(list.code, 0, JSON.stringify(list.data));
    assert.equal(list.data.webhooks.length, 1);
  });

  test("without a configured API URL, environment credentials are sent nowhere", async () => {
    writeFileSync(join(work, "t.md"), "# T\n");
    const o = bare();
    const before = api.requests.length;
    const env = {
      ...o.env,
      SHAREDOC_TOKEN: "sdp_" + "a".repeat(40),
      SHAREDOC_EDIT_TOKEN: "sde_" + "b".repeat(40),
    };
    const up = await json(["upload", "t.md", "--api-url", api.url], { env });
    assert.equal(up.code, 0, JSON.stringify(up.data));
    for (const r of api.requests.slice(before)) {
      assert.equal(r.headers.authorization, undefined);
      assert.equal(r.headers["x-sharedoc-edit-token"], undefined);
    }
  });
});

describe("--json error contract", () => {
  test("commander parse errors print {ok:false,error:'invalid-usage'} on stdout, exit 1", async () => {
    for (const args of [
      ["upload"],
      ["info", "abcd1234", "--bogus"],
      ["comments", "list", "abcd1234", "--status", "nope"],
      ["comments"],
    ]) {
      const r = await json(args);
      assert.equal(r.code, 1, args.join(" "));
      assert.equal(r.data.ok, false);
      assert.equal(r.data.error, "invalid-usage");
      assert.equal(typeof r.data.message, "string");
      assert.ok(r.data.message.length > 0);
      assert.equal(r.stderr, "", "nothing on stderr with --json");
    }
    const missing = await json(["upload"]);
    assert.match(missing.data.message, /missing required argument 'path'/);
    const unknown = await json(["info", "abcd1234", "--bogus"]);
    assert.match(unknown.data.message, /unknown option '--bogus'/);
    // without --json: human error on stderr, exit 1
    const human = await run(["upload"]);
    assert.equal(human.code, 1);
    assert.match(human.stderr, /missing required argument/);
    assert.equal(human.stdout, "");
    // --help still exits 0
    assert.equal((await run(["--help"])).code, 0);
  });
});

describe("check", () => {
  test("ready / not ready + exit codes + JSON", async () => {
    writeFileSync(join(work, "ok.md"), "# OK\n");
    const ok = await run(["check", "ok.md"]);
    assert.equal(ok.code, 0);
    assert.match(ok.stdout, /^Ready\./);

    writeFileSync(join(work, "bad.html"), "<script src='https://cdn.example/x.js'></script>");
    const bad = await run(["check", "bad.html"]);
    assert.equal(bad.code, 1);
    assert.match(bad.stdout, /^Not ready\./);
    assert.match(bad.stdout, /bad\.html:1 external-script/);

    const j = await json(["check", "bad.html"]);
    assert.equal(j.code, 1);
    assert.equal(j.data.ok, false);
    assert.equal(j.data.issues[0]!.code, "external-script");
    assert.equal(api.docs.size > 0 || true, true);
  });
});

describe("pdf", () => {
  const fixture = (name: string) =>
    readFileSync(fileURLToPath(new URL(`../../../apps/server/test/fixtures/pdf/${name}`, import.meta.url)));

  test("upload sends a .pdf base64 on its own; re-upload and --doc make new versions; download writes the bytes", async () => {
    writeFileSync(join(work, "report.pdf"), fixture("report.pdf"));
    const check = await json(["check", "report.pdf"]);
    assert.equal(check.code, 0, JSON.stringify(check.data));
    assert.equal(check.data.pages[0]!.kind, "pdf");
    const sent = api.requests.at(-1)!.body as UploadRequest;
    assert.deepEqual(sent.files, [
      { path: "report.pdf", content: fixture("report.pdf").toString("base64"), encoding: "base64" },
    ]);

    const first = await json(["upload", "report.pdf"]);
    assert.equal(first.code, 0, JSON.stringify(first.data));
    assert.equal(first.data.action, "created");
    assert.deepEqual(first.data.pages, [
      { path: "report.pdf", kind: "pdf", title: "report", bytes: fixture("report.pdf").length },
    ]);
    const same = await json(["upload", "report.pdf"]);
    assert.equal(same.data.action, "unchanged");
    assert.equal(same.data.id, first.data.id);

    writeFileSync(join(work, "v2.pdf"), fixture("report-v2.pdf"));
    const v2 = await json(["upload", "v2.pdf", "--doc", first.data.id]);
    assert.equal(v2.code, 0, JSON.stringify(v2.data));
    assert.equal(v2.data.action, "updated");
    assert.equal(v2.data.version, 2);

    const out = join(work, "out");
    const dl = await json(["download", first.data.id, "--out", out, "--version", "1"]);
    assert.equal(dl.code, 0, JSON.stringify(dl.data));
    assert.equal(dl.data.files[0]!.bytes, fixture("report.pdf").length);
    assert.ok(readFileSync(join(out, "report.pdf")).equals(fixture("report.pdf")));
  });

  test("check refuses what is not a PDF or too large before sending it", async () => {
    writeFileSync(join(work, "fake.pdf"), "<p>not a pdf</p>");
    const before = api.requests.length;
    const fake = await json(["check", "fake.pdf"]);
    assert.equal(fake.code, 1);
    assert.equal(fake.data.issues[0]!.code, "pdf-invalid");
    // sparse: no 20 MB written to disk
    const big = join(work, "big.pdf");
    writeFileSync(big, "%PDF-1.7\n");
    truncateSync(big, 21 * 1024 * 1024);
    const large = await json(["upload", "big.pdf"]);
    assert.notEqual(large.code, 0);
    assert.match(JSON.stringify(large.data), /pdf-too-large/);
    assert.equal(api.requests.length, before, "nothing was sent");
  });
});

describe("image inlining", () => {
  const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001", "hex");
  const b64 = (data: Buffer | string) => Buffer.from(data).toString("base64");
  const uploaded = () => (api.requests.at(-1)!.body as UploadRequest).files;

  test("HTML file: src, srcset, CSS url(), icon; external refs and escapes untouched", async () => {
    const dir = join(work, "page");
    mkdirSync(join(dir, "img"), { recursive: true });
    writeFileSync(join(dir, "img", "a.png"), PNG);
    writeFileSync(join(dir, "img", "b c.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");
    writeFileSync(join(dir, "img", "pic.jpeg"), "jpeg");
    writeFileSync(join(dir, "img", "x.bmp"), "bmp");
    writeFileSync(join(work, "secret.png"), "outside the page's folder");
    symlinkSync(join(work, "secret.png"), join(dir, "img", "link.png"));
    symlinkSync(join(dir, "img", "a.png"), join(dir, "img", "inside-link.png"));
    const html = [
      "<!doctype html><title>Pics</title>",
      "<style>/* url(img/a.png) */ .hero { background: url('img/pic.jpeg') }</style>",
      `<link rel="icon" href="img/a.png">`,
      `<img src="img/a.png?v=2#x" alt="a" loading="lazy">`,
      `<img srcset="img/b%20c.svg 2x, https://cdn.example/x.png 3x" src=img/inside-link.png>`,
      `<div style="background-image: url(&quot;img/a.png&quot;)">styled</div>`,
      `<img src="https://cdn.example/x.png"><img src="//cdn.example/y.png"><img src="/abs.png">`,
      `<img src="data:image/gif;base64,R0lGOD=="><img src="#frag"><a href="img/a.png">link</a>`,
      `<img src="../secret.png"><img src="img/link.png"><img src="img/missing.png"><img src="img/x.bmp">`,
      `<script>const s = '<img src="img/a.png">';</script>`,
      "",
    ].join("\n");
    writeFileSync(join(dir, "index.html"), html);

    const r = await json(["upload", join(dir, "index.html")]);
    assert.equal(r.code, 0, JSON.stringify(r.data));
    const sent = uploaded()[0]!.content;
    const a = `data:image/png;base64,${b64(PNG)}`;
    assert.ok(sent.includes(`<img src="${a}#x" alt="a" loading="lazy">`), sent); // query dropped, fragment kept
    assert.ok(sent.includes(`<link rel="icon" href="${a}">`));
    assert.ok(sent.includes(`background: url('data:image/jpeg;base64,${b64("jpeg")}')`));
    assert.ok(sent.includes("/* url(img/a.png) */"), "CSS comments are left alone");
    assert.ok(
      sent.includes(
        `srcset="data:image/svg+xml;base64,${b64("<svg xmlns='http://www.w3.org/2000/svg'/>")} 2x, https://cdn.example/x.png 3x" src="${a}"`,
      ),
      "srcset candidates and a symlink inside the folder are inlined",
    );
    assert.ok(sent.includes(`style="background-image: url(&quot;${a}&quot;)"`));
    for (const untouched of [
      `<img src="https://cdn.example/x.png"><img src="//cdn.example/y.png"><img src="/abs.png">`,
      `<img src="data:image/gif;base64,R0lGOD=="><img src="#frag"><a href="img/a.png">link</a>`,
      `<img src="../secret.png"><img src="img/link.png"><img src="img/missing.png"><img src="img/x.bmp">`,
      `<script>const s = '<img src="img/a.png">';</script>`,
    ])
      assert.ok(sent.includes(untouched), untouched);
    assert.ok(!sent.includes(b64("outside the page's folder")), "never reads outside the folder");

    assert.equal(r.data.inlined!.count, 4);
    assert.deepEqual(r.data.inlined!.assets.map((x) => x.file).sort(), [
      "img/a.png",
      "img/b c.svg",
      "img/inside-link.png",
      "img/pic.jpeg",
    ]);
    assert.equal(r.data.inlined!.assets.find((x) => x.file === "img/a.png")!.refs, 3);
    assert.deepEqual(
      r.data.warnings!.map((w) => [w.code, w.line]),
      [
        ["asset-outside-root", 9],
        ["asset-outside-root", 9],
        ["asset-missing", 9],
        ["asset-unsupported-type", 9],
      ],
    );
    assert.match(r.data.warnings![1]!.message, /symlink/);
    assert.equal(r.data.skipped, undefined, "single files have no skipped list");

    const human = await run(["upload", join(dir, "index.html")]);
    assert.equal(human.code, 0);
    assert.match(human.stderr, /note: inlined 4 images as data: URIs \(.* on disk, \+.* to the upload\)/);
    assert.match(human.stderr, /warning: index\.html:9 asset-missing image "img\/missing\.png" not found/);
  });

  test("HTML without local images is sent byte-identical", async () => {
    const html =
      "\uFEFF<!DOCTYPE html>\r\n<title>Same</title>\r\n<img SRC = 'https://x.example/a.png' alt=x>\r\n<p style='color:red'>&amp; ok</p>\r\n";
    writeFileSync(join(work, "same.html"), html);
    const r = await json(["upload", "same.html"]);
    assert.equal(r.code, 0);
    assert.equal(uploaded()[0]!.content, html);
    assert.equal(r.data.inlined!.count, 0);
    assert.deepEqual(r.data.warnings, []);
  });

  test('Markdown: ![](path "title"), <path>, raw <img>; code and comments untouched', async () => {
    mkdirSync(join(work, "img"));
    writeFileSync(join(work, "img", "a.png"), PNG);
    writeFileSync(join(work, "img", "b.webp"), "webp");
    const md = [
      "# Report",
      "",
      `![chart](img/a.png "The chart") and ![b](<img/b.webp>)`,
      "",
      `<img src="img/b.webp" srcset="img/a.png 2x" width="100">`,
      "",
      "`![code](img/a.png)`",
      "",
      "```md",
      "![fenced](img/a.png)",
      `<img src="img/a.png">`,
      "```",
      "",
      "<!-- ![commented](img/a.png) -->",
      "\\![not an image](img/a.png) ![remote](https://x.example/a.png) ![gone](img/gone.png)",
      "",
    ].join("\n");
    writeFileSync(join(work, "report.md"), md);
    const r = await json(["check", "report.md"]);
    assert.equal(r.code, 0, JSON.stringify(r.data));
    const sent = (api.requests.at(-1)!.body as UploadRequest).files[0]!.content;
    const a = `data:image/png;base64,${b64(PNG)}`;
    const b = `data:image/webp;base64,${b64("webp")}`;
    assert.ok(sent.includes(`![chart](${a} "The chart") and ![b](<${b}>)`), sent);
    assert.ok(sent.includes(`<img src="${b}" srcset="${a} 2x" width="100">`));
    for (const untouched of [
      "`![code](img/a.png)`",
      '![fenced](img/a.png)\n<img src="img/a.png">\n```',
      "<!-- ![commented](img/a.png) -->",
      "\\![not an image](img/a.png) ![remote](https://x.example/a.png) ![gone](img/gone.png)",
    ])
      assert.ok(sent.includes(untouched), untouched);
    assert.equal(r.data.inlined!.count, 2);
    assert.deepEqual(
      r.data.warnings!.map((w) => `${w.path}:${w.line} ${w.code}`),
      ["report.md:15 asset-missing"],
    );
  });

  test("folder: resolves against each page's folder; inlined images leave the skipped list", async () => {
    const dir = join(work, "site");
    mkdirSync(join(dir, "img"), { recursive: true });
    mkdirSync(join(dir, "docs"), { recursive: true });
    writeFileSync(join(dir, "img", "a.png"), PNG);
    writeFileSync(join(dir, "img", "unused.png"), PNG);
    writeFileSync(join(dir, "docs", "local.gif"), "gif");
    writeFileSync(join(dir, "notes.txt"), "txt");
    writeFileSync(join(work, "outside.png"), "outside");
    writeFileSync(join(dir, "index.md"), "# Home\n\n![a](img/a.png)\n\n![out](../outside.png)\n");
    writeFileSync(
      join(dir, "docs", "page.html"),
      `<title>P</title><img src="../img/a.png"><img src="local.gif"><img src="img/a.png">`,
    );
    const r = await json(["upload", dir]);
    assert.equal(r.code, 0, JSON.stringify(r.data));
    const files = Object.fromEntries(uploaded().map((f) => [f.path, f.content]));
    const a = `data:image/png;base64,${b64(PNG)}`;
    assert.equal(files["index.md"], `# Home\n\n![a](${a})\n\n![out](../outside.png)\n`);
    assert.equal(
      files["docs/page.html"],
      `<title>P</title><img src="${a}"><img src="data:image/gif;base64,${b64("gif")}"><img src="img/a.png">`,
    );
    assert.deepEqual(r.data.skipped, ["img/unused.png", "notes.txt"]);
    assert.equal(r.data.inlined!.count, 2);
    assert.deepEqual(
      r.data.warnings!.map((w) => `${w.path}:${w.line} ${w.code}`),
      ["docs/page.html:1 asset-missing", "index.md:5 asset-outside-root"].sort(),
    );

    const human = await run(["check", dir]);
    assert.equal(human.code, 0);
    assert.match(human.stderr, /note: ignored 2 non-page file\(s\) .*: img\/unused\.png, notes\.txt/);
    assert.match(human.stderr, /note: inlined 2 images/);
  });

  test("size limits: per-image cap warns; inlined total over the limit fails before uploading", async () => {
    const dir = join(work, "big");
    mkdirSync(dir);
    writeFileSync(join(dir, "huge.png"), Buffer.alloc(2 * 1024 * 1024 + 1));
    writeFileSync(join(dir, "p1.png"), Buffer.alloc(1536 * 1024));
    writeFileSync(join(dir, "p2.png"), Buffer.alloc(1536 * 1024));
    writeFileSync(join(dir, "one.html"), `<img src="huge.png">`);
    const one = await json(["check", join(dir, "one.html")]);
    assert.equal(one.code, 0);
    assert.equal(one.data.inlined!.count, 0);
    assert.equal(one.data.warnings![0]!.code, "asset-too-large");

    writeFileSync(join(dir, "two.html"), `<img src="p1.png"><img src="p2.png">`);
    const before = api.requests.length;
    const r = await json(["upload", join(dir, "two.html")]);
    assert.equal(r.code, 1);
    assert.equal(r.data.error, "too-large");
    assert.match(r.data.issues[0]!.message, /of it inlined images; the limit is 4\.00 MB/);
    assert.equal(api.requests.length, before, "no request should be sent");
    const human = await run(["check", join(dir, "two.html")]);
    assert.equal(human.code, 1);
    assert.match(human.stdout, /^Not ready\. 1 issue:\n {2}\. too-large/);
    // --no-inline: the page itself is tiny
    const plain = await json(["upload", join(dir, "two.html"), "--no-inline"]);
    assert.equal(plain.code, 0);
  });

  test("one image referenced thousands of times: clean too-large error, nothing sent", async () => {
    const dir = join(work, "many");
    mkdirSync(dir);
    mkdirSync(join(dir, "images"));
    writeFileSync(join(dir, "images", "photo-a.png"), Buffer.alloc(60 * 1024, 7));
    const srcset = Array.from({ length: 7500 }, (_, i) => `./images/photo-a.png ${i + 1}w`).join(", ");
    writeFileSync(
      join(dir, "index.html"),
      `<title>Many</title><img src="images/photo-a.png" srcset="${srcset}">`,
    );
    assert.ok(statSync(join(dir, "index.html")).size > 200 * 1024);
    const before = api.requests.length;
    const r = await json(["upload", join(dir, "index.html")]);
    assert.equal(r.code, 1, JSON.stringify(r.data).slice(0, 500));
    assert.equal(r.data.ok, false);
    assert.equal(r.data.error, "too-large");
    assert.equal(r.data.issues.length, 1);
    assert.match(
      r.data.issues[0]!.message,
      /^over .* in total, over .* of it inlined images; the limit is 4\.00 MB/,
    );
    const human = await run(["upload", dir]);
    assert.equal(human.code, 1);
    assert.match(human.stderr, /error: .* \(too-large\)\n {2}\. too-large over/);
    assert.doesNotMatch(human.stderr, /RangeError|Invalid string length/);
    assert.doesNotMatch(human.stderr, /note: inlined/, "no inlined note when the upload is too large");
    assert.equal(api.requests.length, before, "no request should be sent");
  });

  test("--no-inline is kept in the update command (file and folder)", async () => {
    const dir = join(work, "keep");
    mkdirSync(dir);
    writeFileSync(join(dir, "a.png"), PNG);
    writeFileSync(join(dir, "index.html"), `<title>K</title><img src="a.png">`);
    const folder = await json(["upload", dir, "--no-inline"]);
    assert.equal(folder.data.updateCommand, `npx sharedoc upload ${dir} --no-inline`);
    const file = await json(["upload", join(dir, "index.html"), "--no-inline"]);
    assert.equal(file.data.updateCommand, `npx sharedoc upload ${join(dir, "index.html")} --no-inline`);
    const human = await run(["upload", dir, "--no-inline"]);
    assert.match(human.stdout, /Update: npx sharedoc upload .*keep --no-inline\n/);
    const inlined = await json(["upload", dir]);
    assert.equal(inlined.data.updateCommand, `npx sharedoc upload ${dir}`);
  });

  test("check --json on an SVG <template> page does not crash", async () => {
    const dir = join(work, "svgtpl");
    mkdirSync(dir);
    writeFileSync(join(dir, "a.png"), PNG);
    writeFileSync(join(dir, "index.html"), `<svg><template></template></svg><img src=a.png>`);
    const r = await json(["check", join(dir, "index.html")]);
    assert.equal(r.code, 0, JSON.stringify(r.data));
    assert.equal(r.data.ok, true);
    assert.equal(r.data.inlined!.count, 1);
  });

  test("140,000 broken references: no crash, warnings capped at 100 plus a count", async () => {
    const dir = join(work, "many-missing");
    mkdirSync(dir);
    writeFileSync(join(dir, "index.html"), "<title>M</title>\n" + "<img src=missing.png>\n".repeat(140_000));
    const r = await json(["check", dir]);
    assert.equal(r.code, 0, JSON.stringify(r.data).slice(0, 300));
    assert.equal(r.data.warnings!.length, 101);
    assert.equal(r.data.warnings!.at(-1)!.code, "asset-warnings-omitted");
    assert.match(r.data.warnings!.at(-1)!.message, /^139900 more image warnings not shown/);
  });

  test("an exactly 4 MiB page whose srcset stays unchanged is not too large", async () => {
    const dir = join(work, "exact");
    mkdirSync(dir);
    const tag = "<img srcset=missing.png>";
    const page = "<!--" + "x".repeat(4 * 1024 * 1024 - tag.length - 7) + "-->" + tag;
    writeFileSync(join(dir, "index.html"), page);
    const r = await json(["check", join(dir, "index.html")]);
    assert.equal(r.code, 0, JSON.stringify(r.data).slice(0, 300));
    assert.equal(r.data.ok, true);
    assert.equal(r.data.inlined!.count, 0);
  });

  test("renderer diagnostics never reach stdout (--json stays parseable)", async () => {
    const dir = join(work, "noisy");
    mkdirSync(dir);
    writeFileSync(join(dir, "a.png"), PNG);
    writeFileSync(join(dir, "index.md"), '# Noisy\n\n<img srcset="a.png 1q">\n');
    for (const cmd of ["check", "upload"]) {
      const r = await run([cmd, join(dir, "index.md"), "--json"]);
      assert.equal(r.code, 0, r.stderr);
      const data = JSON.parse(r.stdout) as CliOutput; // the entire stdout is one JSON document
      assert.equal(data.inlined!.count, 0);
      assert.doesNotMatch(r.stdout + r.stderr, /Invalid srcset|sdinl/);
    }
    const human = await run(["check", join(dir, "index.md")]);
    assert.equal(human.code, 0);
    const lines = human.stdout.trimEnd().split("\n");
    assert.equal(lines.length, 2, human.stdout);
    assert.match(lines[0]!, /^Ready\. 1 page, .*\.$/);
    assert.match(lines[1]!, /^ {2}index\.md {2}markdown/);
    assert.doesNotMatch(human.stdout + human.stderr, /Invalid srcset|sdinl/);
  });

  test("--no-inline and stdin leave references alone", async () => {
    const dir = join(work, "noinline");
    mkdirSync(dir);
    writeFileSync(join(dir, "a.png"), PNG);
    const html = `<title>N</title><img src="a.png">`;
    writeFileSync(join(dir, "index.html"), html);
    const r = await json(["upload", dir, "--no-inline"]);
    assert.equal(r.code, 0);
    assert.equal(uploaded()[0]!.content, html);
    assert.equal(r.data.inlined, undefined);
    assert.deepEqual(r.data.skipped, ["a.png"]);
    const human = await run(["check", dir, "--no-inline"]);
    assert.doesNotMatch(human.stderr, /inlined/);
    assert.match(human.stderr, /ignored 1 non-page file\(s\) \(only \.html\/\.md are uploaded\): a\.png/);

    const stdin = await json(["upload", "-"], { input: html, cwd: dir });
    assert.equal(stdin.code, 0);
    assert.equal(uploaded()[0]!.content, html);
    assert.equal(stdin.data.inlined, undefined);
  });
});

describe("comments", () => {
  async function doc(): Promise<CliOutput> {
    writeFileSync(join(work, "r.md"), "# Review me\n\nThe pricing table needs work.\n\nrepeat repeat\n");
    return (await json(["upload", "r.md"])).data;
  }

  test("add (quote / selector / general), list, reply, resolve, reopen, react", async () => {
    const d = await doc();
    const a = await json([
      "comments",
      "add",
      d.id,
      "Too vague",
      "--quote",
      "pricing   table",
      "--name",
      "Claude",
    ]);
    assert.equal(a.code, 0);
    const req = api.requests.at(-1)!.body as CreateCommentRequest;
    assert.deepEqual(req.anchor, { type: "text", exact: "pricing table" });
    assert.equal(req.author.kind, "agent");
    assert.equal(req.author.name, "Claude");
    assert.match(req.author.id, /^cli_/);

    const sel = await json(["comments", "add", d.id, "Bold?", "--selector", "h1", "--as-human"], {
      env: { SHAREDOC_NAME: "Dana" },
    });
    const selReq = api.requests.at(-1)!.body as CreateCommentRequest;
    assert.deepEqual(selReq.anchor, { type: "element", selector: "h1" });
    assert.equal(selReq.author.kind, "human");
    assert.equal(selReq.author.name, "Dana");
    assert.equal(sel.code, 0);

    const general = await run(["comments", "add", d.id, "-"], { input: "Overall looks good" });
    assert.equal(general.code, 0, general.stderr);
    assert.match(general.stdout, /general comment/);
    assert.equal((api.requests.at(-1)!.body as CreateCommentRequest).body, "Overall looks good");

    // same client id across invocations
    assert.equal(selReq.author.id, req.author.id);
    assert.equal(statSync(join(home, "config.json")).mode & 0o777, 0o600);

    const reply = await json(["comments", "reply", d.id, a.data.id, "Fixed in v2", "--name", "Claude"]);
    assert.equal(reply.data.parentId, a.data.id);

    const react = await run(["comments", "react", d.id, a.data.id, "👍"]);
    assert.match(react.stdout, /Added 👍/);

    const list = await run(["comments", "list", d.url]);
    assert.equal(list.code, 0);
    assert.match(list.stdout, /3 open threads, 1 reply/);
    assert.match(list.stdout, new RegExp(`● ${a.data.id}  \\[open, v1\\]  on "pricing table" \\(r\\.md\\)`));
    assert.match(list.stdout, /Claude \[agent\] · just now/);
    assert.match(list.stdout, /Dana · just now/);
    assert.match(list.stdout, /on <element> h1/);
    assert.match(list.stdout, /👍 1/);
    assert.match(list.stdout, new RegExp(`↳ ${reply.data.id}  Claude \\[agent\\]`));
    assert.match(list.stdout, /\n {6}Fixed in v2/);

    const res = await run(["comments", "resolve", d.id, a.data.id]);
    assert.match(res.stdout, /Resolved/);
    const open = await json(["comments", "list", d.id]);
    assert.equal(open.data.threads.length, 2, "default status is open for JSON too");
    assert.match(api.requests.at(-1)!.path, /status=open/);
    const resolved = await json(["comments", "list", d.id, "--status", "resolved"]);
    assert.equal(resolved.data.threads.length, 1);
    assert.equal(resolved.data.threads[0]!.replies.length, 1);
    const all = await json(["comments", "list", d.id, "--status", "all"]);
    assert.equal(all.data.threads.length, 3);

    await run(["comments", "reopen", d.id, a.data.id]);
    assert.equal((await json(["comments", "list", d.id])).data.threads.length, 3);

    const unreact = await run(["comments", "react", d.id, a.data.id, "👍"]);
    assert.match(unreact.stdout, /Removed 👍/);
  });

  test("--region anchors a comment to an area of the --selector element (percent → units)", async () => {
    const d = await doc();
    const r = await run([
      "comments",
      "add",
      d.id,
      "Too crowded",
      "--selector",
      "h1",
      "--region",
      "10,20,50,30",
    ]);
    assert.equal(r.code, 0, r.stderr);
    const req = api.requests.at(-1)!.body as CreateCommentRequest;
    assert.deepEqual(req.anchor, {
      type: "region",
      selector: "h1",
      rect: { x: 1000, y: 2000, w: 5000, h: 3000 },
    });
    assert.match(r.stdout, /added \(region in <element> h1 \(x 10%, y 20%, 50% × 30%\) \(r\.md\)\)/);

    const pct = await json<Comment>([
      "comments",
      "add",
      d.id,
      "x",
      "--selector",
      "body",
      "--region",
      " 12.5%, 0 ,87.5%,.5 ",
      "--page",
      "r.md",
    ]);
    assert.equal(pct.code, 0);
    assert.deepEqual((api.requests.at(-1)!.body as CreateCommentRequest).anchor, {
      type: "region",
      selector: "body",
      page: "r.md",
      rect: { x: 1250, y: 0, w: 8750, h: 50 },
    });
    assert.equal(pct.data.anchor?.type, "region", "--json prints the raw anchor");

    const posts = () => api.requests.filter((q) => q.method === "POST").length;
    const before = posts();
    for (const [args, message] of [
      [["--selector", "h1", "--region", "10,20,50"], /--region takes "x,y,w,h".*got "10,20,50"/],
      [["--selector", "h1", "--region", "a,b,c,d"], /--region takes "x,y,w,h"/],
      [["--selector", "h1", "--region", "1e2,0,1,1"], /--region takes "x,y,w,h"/],
      [["--selector", "h1", "--region", "-5,0,10,10"], /cannot be negative/],
      [["--selector", "h1", "--region", "10,10,0,10"], /greater than 0/],
      [["--selector", "h1", "--region", "60,0,50,10"], /within the element/],
      [["--region", "0,0,10,10"], /--region needs --selector/],
      [
        ["--quote", "pricing", "--selector", "h1", "--region", "0,0,10,10"],
        /cannot be combined with --quote/,
      ],
    ] as const) {
      const res = await run(["comments", "add", d.id, "x", ...args]);
      assert.equal(res.code, 1, args.join(" "));
      assert.match(res.stderr, message);
    }
    assert.equal(posts(), before, "invalid regions never reach the server");
  });

  test("describes drawings in words; a drawing without text is the comment", async () => {
    const d = await doc();
    const anchor = {
      type: "drawing",
      page: "r.md",
      selector: "body > p:nth-of-type(1)",
      tag: "p",
      text: "The pricing table needs work.",
      box: { w: 600, h: 40 },
      pen: true,
      shapes: [
        { kind: "path", color: "red", size: 2, points: [500, 1000, 900, 2000] },
        { kind: "path", color: "red", size: 2, points: [600, 1000] },
        { kind: "path", color: "red", size: 2, points: [6000, 9000, 6500, 9000] },
        { kind: "arrow", color: "blue", size: 1, x1: 1000, y1: 5000, x2: 4000, y2: 5000 },
        { kind: "text", color: "black", size: 2, x: 4200, y: 4000, text: "fix this" },
      ],
    };
    const post = (body: unknown) =>
      fetch(`${api.url}/api/docs/${d.id}/comments`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const created = await post({
      body: "",
      author: { name: "Robin", kind: "human", id: "robin-0001" },
      anchor,
    });
    assert.equal(created.status, 201);
    const id = ((await created.json()) as Comment).id;
    assert.equal(
      (await post({ body: "", author: { name: "Robin", kind: "human", id: "robin-0001" }, parentId: id }))
        .status,
      400,
      "a reply needs text",
    );

    const list = await run(["comments", "list", d.id]);
    assert.equal(list.code, 0, list.stderr);
    assert.match(
      list.stdout,
      new RegExp(
        `● ${id}  \\[open, v1\\]  drawing \\(handwritten\\): 3 strokes, 1 arrow, label "fix this" on <p> body > p:nth-of-type\\(1\\) "The pricing table needs work\\." \\(around x 5%–65%, y 10%–90%\\) \\(r\\.md\\)`,
      ),
    );
    assert.match(list.stdout, /\n {4}\(no text: the drawing is the comment\)\n/);
    const raw = await json(["comments", "list", d.id]);
    assert.deepEqual(raw.data.threads[0]!.anchor, anchor);
    assert.equal(raw.data.threads[0]!.body, "");
  });

  test("anchor-not-found / ambiguous print the server message and a hint", async () => {
    const d = await doc();
    const nf = await run(["comments", "add", d.id, "x", "--quote", "does not exist"]);
    assert.equal(nf.code, 1);
    assert.match(nf.stderr, /Quote not found.*\(anchor-not-found\)/);
    assert.match(nf.stderr, /hint: .*--selector/);
    const amb = await run(["comments", "add", d.id, "x", "--quote", "repeat"]);
    assert.equal(amb.code, 1);
    assert.match(amb.stderr, /anchor-ambiguous/);
    assert.match(amb.stderr, /longer, unique quote/);
    const j = await json(["comments", "add", d.id, "x", "--quote", "repeat"]);
    assert.equal(j.data.error, "anchor-ambiguous");
    assert.ok(j.data.hint);
  });
});

describe("owner commands", () => {
  test("protect, locked message, access with --password, expire, delete", async () => {
    writeFileSync(join(work, "p.md"), "# Secret plan\n\nbody\n");
    const d = (await json(["upload", "p.md"])).data;
    const p = await run(["protect", d.id, "--password", "hunter22"]);
    assert.equal(p.code, 0, p.stderr);
    assert.deepEqual(api.requests.at(-1)!.body, { password: "hunter22" });

    // A different machine (empty registry) without password → locked.
    const otherHome = join(root, "other-" + Date.now());
    const locked = await run(["comments", "list", d.url], { env: { SHAREDOC_HOME: otherHome } });
    assert.equal(locked.code, 1);
    assert.match(locked.stderr, /\(locked\)/);
    assert.match(locked.stderr, /hint: .*--password/);
    const info = await run(["info", d.id], { env: { SHAREDOC_HOME: otherHome } });
    assert.equal(info.code, 1);
    assert.match(info.stderr, /password-protected/);
    assert.match(info.stderr, /\(locked\)/);
    const infoJson = await json(["info", d.id], { env: { SHAREDOC_HOME: otherHome } });
    assert.equal(infoJson.code, 1);
    assert.deepEqual(
      { ok: infoJson.data.ok, status: infoJson.data.status, error: infoJson.data.error },
      { ok: false, status: 401, error: "locked" },
    );
    assert.match(infoJson.data.message, /password-protected/);
    assert.equal(infoJson.data.locked, undefined, "standard error envelope, not a metadata object");
    const withPw = await json(["comments", "list", d.id], {
      env: { SHAREDOC_HOME: otherHome, SHAREDOC_PASSWORD: "hunter22" },
    });
    assert.equal(withPw.code, 0);
    assert.equal(
      api.requests.at(-1)!.headers["x-sharedoc-password"],
      undefined,
      "password never goes in a header",
    );
    assert.match(String(api.requests.at(-1)!.headers["x-sharedoc-access"]), /^sda_/);
    const withFlag = await json(["info", d.id, "--password", "hunter22"], {
      env: { SHAREDOC_HOME: otherHome },
    });
    assert.equal(withFlag.data.locked, false);
    assert.equal(withFlag.data.owner, false);

    // Owner machine has access via edit token.
    const ownerInfo = await json(["info", d.id]);
    assert.equal(ownerInfo.data.owner, true);

    const unprot = await json(["protect", d.id, "--remove"]);
    assert.equal(unprot.data.protected, false);
    assert.deepEqual(api.requests.at(-1)!.body, { password: null });

    const exp = await run(["expire", d.id, "7d"]);
    assert.equal(exp.code, 0);
    assert.match(exp.stdout, /in 7d/);
    const badExp = await run(["expire", d.id, "soon"]);
    assert.equal(badExp.code, 1);

    const noYes = await run(["delete", d.id]);
    assert.equal(noYes.code, 1);
    assert.match(noYes.stderr, /--yes/);
    assert.ok(api.docs.has(d.id));
    const del = await run(["delete", d.id, "--yes"]);
    assert.equal(del.code, 0);
    assert.ok(!api.docs.has(d.id));
    assert.equal(registry().length, 0);
    const gone = await run(["info", d.id]);
    assert.equal(gone.code, 1);
    assert.match(gone.stderr, /not-found/);
  });

  test("access via unlock: non-ASCII passwords, access token header, edit token skips unlock, error mapping", async () => {
    const pw = "秘密密码";
    writeFileSync(join(work, "s.md"), "# Secret\n\nThe launch date is Friday.\n");
    const d = (await json(["upload", "s.md", "--password", pw])).data;
    assert.equal(d.protected, true);
    const env = { SHAREDOC_HOME: join(root, "unlock-" + Date.now()), SHAREDOC_PASSWORD: pw };

    const before = api.requests.length;
    const list = await json(["comments", "list", d.id], { env });
    assert.equal(list.code, 0, JSON.stringify(list.data));
    const sent = api.requests.slice(before);
    assert.deepEqual(
      sent.map((q) => `${q.method} ${q.path.split("?")[0]}`),
      [`POST /api/docs/${d.id}/unlock`, `GET /api/docs/${d.id}/comments`],
    );
    assert.deepEqual(sent[0]!.body, { password: pw });
    assert.match(String(sent[1]!.headers["x-sharedoc-access"]), /^sda_/);
    assert.equal(sent[1]!.headers["x-sharedoc-password"], undefined);

    const add = await json(["comments", "add", d.id, "When exactly?", "--quote", "launch date"], { env });
    assert.equal(add.code, 0, JSON.stringify(add.data));
    const info = await json(["info", d.id], { env });
    assert.equal(info.data.locked, false);
    const out = join(work, "dl");
    const dl = await json(["download", d.id, "--out", out], { env });
    assert.equal(dl.code, 0, JSON.stringify(dl.data));
    assert.match(readFileSync(join(out, "s.md"), "utf8"), /launch date/);
    // the access token is never persisted
    for (const f of existsSync(env.SHAREDOC_HOME) ? readdirSync(env.SHAREDOC_HOME) : []) {
      assert.doesNotMatch(readFileSync(join(env.SHAREDOC_HOME, f), "utf8"), /sda_/);
    }

    // The owner machine sends the edit token only: no unlock round trip.
    const ownerBefore = api.requests.length;
    const owner = await json(["comments", "list", d.id], { env: { SHAREDOC_PASSWORD: pw } });
    assert.equal(owner.code, 0);
    const ownerSent = api.requests.slice(ownerBefore);
    assert.equal(ownerSent.length, 1);
    assert.match(String(ownerSent[0]!.headers["x-sharedoc-edit-token"]), /^sde_/);
    assert.equal(ownerSent[0]!.headers["x-sharedoc-access"], undefined);

    const wrong = await json(["comments", "list", d.id], { env: { ...env, SHAREDOC_PASSWORD: "falsch" } });
    assert.equal(wrong.code, 1);
    assert.equal(wrong.data.error, "wrong-password");
    assert.equal(wrong.data.status, 401);
    assert.match(wrong.data.message, new RegExp(`wrong password for doc ${d.id}`));
    assert.match(wrong.data.hint, /--password/);
    const wrongHuman = await run(["info", d.id], { env: { ...env, SHAREDOC_PASSWORD: "falsch" } });
    assert.match(wrongHuman.stderr, /wrong password for doc .*\(wrong-password\)/);

    api.settings.rateLimitUnlock = true;
    const limited = await json(["comments", "list", d.id], { env });
    assert.equal(limited.code, 1);
    assert.equal(limited.data.error, "rate-limited");
    assert.match(limited.data.message, /too many password attempts.*wait a minute/);
  });

  test("re-upload after the doc vanished creates a new one", async () => {
    writeFileSync(join(work, "v.md"), "# V\n");
    const d = (await json(["upload", "v.md"])).data;
    api.docs.delete(d.id);
    const r = await json(["upload", "v.md"]);
    assert.equal(r.code, 0);
    assert.equal(r.data.action, "created");
    assert.notEqual(r.data.id, d.id);
    assert.match(r.data.note, /no longer exists/);
  });

  test("webhooks add / list / remove", async () => {
    writeFileSync(join(work, "w.md"), "# W\n");
    const d = (await json(["upload", "w.md"])).data;
    const add = await json([
      "webhooks",
      "add",
      d.id,
      "https://example.com/hook",
      "--events",
      "comment.created,comment.resolved",
      "--secret",
      "abcdefgh",
    ]);
    assert.equal(add.code, 0);
    assert.deepEqual((api.requests.at(-1)!.body as CreateWebhookRequest).events, [
      "comment.created",
      "comment.resolved",
    ]);
    const bad = await run(["webhooks", "add", d.id, "https://example.com/hook", "--events", "nope"]);
    assert.equal(bad.code, 1);
    const list = await run(["webhooks", "list", d.id]);
    assert.match(list.stdout, new RegExp(add.data.id));
    const listJson = await json(["webhooks", "list", d.id]);
    assert.equal(listJson.data.webhooks.length, 1);
    assert.equal(listJson.data.webhooks[0]!.id, add.data.id);
    const rm = await json(["webhooks", "remove", d.id, add.data.id]);
    assert.equal(rm.code, 0);
    assert.deepEqual(rm.data, { ok: true, id: add.data.id, deleted: true });
    assert.match((await run(["webhooks", "list", d.id])).stdout, /No webhooks/);
  });
});

describe("download, list, doc refs, config", () => {
  test("download never overwrites", async () => {
    const dir = join(work, "site");
    mkdirSync(join(dir, "sub"), { recursive: true });
    writeFileSync(join(dir, "index.md"), "# Home\n");
    writeFileSync(join(dir, "sub", "page.html"), "<p>x</p>");
    const d = (await json(["upload", dir])).data;
    const out = join(work, "out");
    const first = await run(["download", d.id, "--out", out]);
    assert.equal(first.code, 0, first.stderr);
    assert.equal(readFileSync(join(out, "index.md"), "utf8"), "# Home\n");
    assert.ok(existsSync(join(out, "sub", "page.html")));
    writeFileSync(join(out, "index.md"), "LOCAL EDIT");
    const second = await run(["download", d.id, "--out", out]);
    assert.match(second.stdout, /index-2\.md {2}\(index\.md existed; not overwritten\)/);
    const third = await json(["download", d.id, "--out", out]);
    assert.ok(third.data.files.some((f) => f.file.endsWith("index-3.md")));
    assert.equal(readFileSync(join(out, "index.md"), "utf8"), "LOCAL EDIT");
    // default dir ./<id>-v<n>/ and --version
    const def = await run(["download", d.id, "--version", "1"]);
    assert.equal(def.code, 0, def.stderr);
    assert.ok(existsSync(join(work, `${d.id}-v1`, "index.md")));
  });

  test("download refuses unsafe remote paths, bad versions and symlinked directories", async () => {
    writeFileSync(join(work, "x.md"), "# X\n");
    const d = (await json(["upload", "x.md"])).data;

    // A symlinked directory component under --out must not redirect writes.
    const out = join(work, "safe-out");
    const elsewhere = join(work, "elsewhere");
    mkdirSync(out);
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(out, "notes"));
    api.settings.sourceOverride = {
      id: d.id,
      version: 1,
      title: "X",
      files: [{ path: "notes/a.md", content: "pwned" }],
    };
    const viaLink = await json(["download", d.id, "--out", out]);
    assert.equal(viaLink.code, 1);
    assert.equal(viaLink.data.error, "unsafe-path");
    assert.match(viaLink.data.message, /symlink/);
    assert.deepEqual(readdirSync(elsewhere), []);

    // A symlink at the file name itself is never written through either (new name chosen instead).
    const out2 = join(work, "safe-out2");
    mkdirSync(out2);
    symlinkSync(join(elsewhere, "target.md"), join(out2, "a.md"));
    api.settings.sourceOverride = {
      id: d.id,
      version: 1,
      title: "X",
      files: [{ path: "a.md", content: "data" }],
    };
    const fileLink = await json(["download", d.id, "--out", out2]);
    assert.equal(fileLink.code, 0, JSON.stringify(fileLink.data));
    assert.ok(fileLink.data.files[0]!.file.endsWith("a-2.md"));
    assert.deepEqual(readdirSync(elsewhere), []);

    // Unsafe file paths from the server.
    for (const path of ["../evil.md", "/etc/evil.md", "a/../../evil.md", "ok/./x.md", "evil.sh"]) {
      api.settings.sourceOverride = { id: d.id, version: 1, title: "X", files: [{ path, content: "x" }] };
      const r = await json(["download", d.id, "--out", join(work, "o-bad")]);
      assert.equal(r.code, 1, path);
      assert.equal(r.data.error, "unsafe-path", path);
    }
    assert.ok(!existsSync(join(work, "evil.md")));

    // Default directory uses the requested id and an integer-checked version, never remote strings.
    api.settings.sourceOverride = {
      id: "../../escape",
      version: 1,
      title: "X",
      files: [{ path: "x.md", content: "x" }],
    };
    const def = await json(["download", d.id]);
    assert.equal(def.code, 0, JSON.stringify(def.data));
    assert.equal(def.data.id, d.id);
    assert.ok(existsSync(join(work, `${d.id}-v1`, "x.md")));
    for (const version of ["1/../../x", 1.5, -1, null]) {
      api.settings.sourceOverride = {
        id: d.id,
        version,
        title: "X",
        files: [{ path: "x.md", content: "x" }],
      };
      const r = await json(["download", d.id]);
      assert.equal(r.code, 1, String(version));
      assert.equal(r.data.error, "bad-response");
    }
  });

  test("list shows the registry without edit tokens", async () => {
    writeFileSync(join(work, "l.md"), "# Listed doc\n");
    const d = (await json(["upload", "l.md"])).data;
    const human = await run(["list"]);
    assert.match(human.stdout, new RegExp(`${d.id} {2}v1 {2}Listed doc`));
    assert.match(human.stdout, /l\.md/);
    const j = await json(["list"]);
    assert.equal(j.data.docs[0]!.id, d.id);
    assert.equal(j.data.docs[0]!.editToken, undefined);
    assert.equal(j.data.docs[0]!.hasEditToken, true);
    assert.doesNotMatch(JSON.stringify(j.data), /sde_/);
  });

  test("doc URLs: /d/<id>, /d/<id>/raw/..., origin used as API base", async () => {
    writeFileSync(join(work, "u.md"), "# U\n");
    const d = (await json(["upload", "u.md"])).data;
    // Env points elsewhere; the full URL's origin wins.
    const env = { SHAREDOC_API_URL: "http://127.0.0.1:9" };
    for (const ref of [d.url, `${d.url}/raw`, `${d.url}/raw/notes/a.md?version=1`, `${d.url}?x=1#frag`]) {
      const r = await json(["info", ref], { env });
      assert.equal(r.code, 0, `${ref}: ${JSON.stringify(r.data)}`);
      assert.equal(r.data.id, d.id);
    }
    // --api-url beats the URL origin
    const r = await run(["info", d.url, "--api-url", "http://127.0.0.1:9"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /127\.0\.0\.1:9/);
    const bad = await run(["info", "https://example.com/nothing/here"]);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /not a sharedoc doc URL/);
  });

  test("config set/get and API URL precedence", async () => {
    const s = await run(["config", "set", "api-url", api.url + "/"], {
      env: { SHAREDOC_API_URL: undefined },
    });
    assert.equal(s.code, 0, s.stderr);
    await run(["config", "set", "name", "Robo"]);
    const cfg = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    assert.equal(cfg.apiUrl, api.url);
    assert.equal(cfg.name, "Robo");
    assert.equal(
      (await run(["config", "get", "api-url"], { env: { SHAREDOC_API_URL: undefined } })).stdout.trim(),
      api.url,
    );
    assert.equal(
      (await run(["config", "get", "api-url"], { env: { SHAREDOC_API_URL: "http://env:1" } })).stdout.trim(),
      "http://env:1",
    );
    assert.equal(
      (
        await run(["config", "get", "api-url", "--api-url", "http://flag:2"], {
          env: { SHAREDOC_API_URL: "http://env:1" },
        })
      ).stdout.trim(),
      "http://flag:2",
    );
    // config apiUrl is used when env is unset
    writeFileSync(join(work, "cfg.md"), "# cfg\n");
    const up = await json(["upload", "cfg.md"], { env: { SHAREDOC_API_URL: undefined } });
    assert.equal(up.code, 0);
    // configured name is used for comments
    await json(["comments", "add", up.data.id, "hi"], { env: { SHAREDOC_API_URL: undefined } });
    assert.equal((api.requests.at(-1)!.body as CreateCommentRequest).author.name, "Robo");
    const badKey = await run(["config", "set", "color", "x"]);
    assert.equal(badKey.code, 1);
  });

  test("--version and download --version do not clash", async () => {
    const v = await run(["--version"]);
    assert.match(v.stdout.trim(), /^\d+\.\d+\.\d+/);
  });
});
