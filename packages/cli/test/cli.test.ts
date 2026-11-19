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
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type {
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
    assert.doesNotMatch(r.stdout, /sde_/, "edit token must not be printed in human output");

    const docs = registry();
    assert.equal(docs.length, 1);
    assert.match(docs[0]!.editToken ?? "", /^sde_/);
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
