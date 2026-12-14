/**
 * Accounts (optional login): device-flow login, auth.json, bearer token isolation, tokens, account doc
 * list, folders, sharing, import and webhook manage tokens — the built CLI against the fake API.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { CliAuthEntry, DocListItem, FolderNode } from "@sharedoc/shared";
import { startFakeApi, type FakeApi, type FakeUser } from "./fake-server.ts";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

let api: FakeApi;
let api2: FakeApi;
let root: string;
let home: string;
let work: string;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

type RunOpts = { input?: string; env?: Record<string, string | undefined> };

function spawnCli(args: string[], opts: RunOpts = {}): ChildProcess {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    SHAREDOC_HOME: home,
    SHAREDOC_API_URL: api.url,
    NO_COLOR: "1",
    ...opts.env,
  };
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
  return spawn(process.execPath, [CLI, ...args], { env, cwd: work, stdio: ["pipe", "pipe", "pipe"] });
}

function run(args: string[], opts: RunOpts = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawnCli(args, opts);
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (d) => (stdout += d));
    child.stderr!.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
    child.stdin!.end(opts.input ?? "");
  });
}

async function json(args: string[], opts?: RunOpts): Promise<{ code: number; data: Json; stderr: string }> {
  const r = await run([...args, "--json"], opts);
  try {
    return { code: r.code, data: JSON.parse(r.stdout), stderr: r.stderr };
  } catch {
    throw new Error(`not JSON (exit ${r.code}):\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
  }
}

/** `login --json` prints JSON Lines. */
const lines = (stdout: string): Json[] =>
  stdout
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));

const authFile = (): { version: number; logins: CliAuthEntry[] } =>
  JSON.parse(readFileSync(join(home, "auth.json"), "utf8"));

/** Logs `user` in at `server` by writing auth.json directly (as `sharedoc login` would). */
function loginAs(user: FakeUser, server: FakeApi = api): string {
  const token = server.issueToken(user.id, "cli", "test machine");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  let logins: CliAuthEntry[] = [];
  try {
    logins = authFile().logins.filter((l) => l.apiUrl !== server.url);
  } catch {
    /* no file yet */
  }
  logins.push({ apiUrl: server.url, token, user: { id: user.id, name: user.name, email: user.email } });
  writeFileSync(join(home, "auth.json"), JSON.stringify({ version: 1, logins }), { mode: 0o600 });
  return token;
}

const bearerOf = (r: { headers: Record<string, unknown> }): unknown => r.headers.authorization;

async function upload(
  name: string,
  content = `# ${name}\n\nSome text here.\n`,
  extra: string[] = [],
): Promise<Json> {
  writeFileSync(join(work, name), content);
  const r = await json(["upload", name, ...extra]);
  assert.equal(r.code, 0, JSON.stringify(r.data));
  return r.data;
}

let ana: FakeUser;
let bob: FakeUser;

before(async () => {
  api = await startFakeApi();
  api2 = await startFakeApi();
  root = mkdtempSync(join(tmpdir(), "sharedoc-accounts-test-"));
});

after(async () => {
  await api.close();
  await api2.close();
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  for (const a of [api, api2]) {
    a.settings.authEnabled = true;
    a.settings.requireLoginForUpload = false;
    a.settings.deviceScript = [];
    a.settings.deviceUserId = null;
    a.settings.deviceInterval = 0.02;
    a.settings.deviceExpiresIn = 600;
    a.settings.failNext = [];
    a.requests.length = 0;
  }
  ana = api.addUser("Ana Admin", "ana@example.org");
  bob = api.addUser("Bob Builder", "bob@example.org");
  api.settings.deviceUserId = ana.id;
  home = mkdtempSync(join(root, "home-"));
  rmSync(home, { recursive: true, force: true });
  work = mkdtempSync(join(root, "work-"));
});

describe("logged out", () => {
  test("no Authorization header anywhere; list stays the local registry", async () => {
    const d = await upload("plain.md");
    assert.match(d.editToken, /^sde_/);
    assert.equal(d.owned, false);
    await run(["info", d.id]);
    await run(["comments", "add", d.id, "hello"]);
    const list = await json(["list"]);
    assert.equal(list.data.docs[0].id, d.id);
    assert.equal(list.data.source, undefined);
    assert.ok(api.requests.length >= 3);
    for (const r of api.requests) assert.equal(bearerOf(r), undefined, `${r.method} ${r.path}`);
    // The receipt keeps today's wording for ownerless docs.
    const human = await run(["upload", "plain.md", "--new"]);
    assert.match(human.stdout, /owner rights — share only with co-owners/);
  });

  test("account commands explain: not logged in, or login disabled on the server", async () => {
    for (const args of [
      ["whoami"],
      ["tokens", "list"],
      ["folders", "list"],
      ["import"],
      ["list", "--recent"],
    ]) {
      const r = await json(args);
      assert.equal(r.code, 1, args.join(" "));
      assert.equal(r.data.error, "not-logged-in", args.join(" "));
      assert.match(r.data.hint, /sharedoc login/);
    }
    api.settings.authEnabled = false;
    for (const args of [["login"], ["whoami"], ["tokens", "list"]]) {
      const r = await json(args);
      assert.equal(r.code, 1);
      assert.equal(r.data.error, "login-disabled", args.join(" "));
      assert.match(r.data.message, /login is not enabled/);
    }
    const human = await run(["login"]);
    assert.equal(human.code, 1);
    assert.match(human.stderr, /login is not enabled on http:\/\/127\.0\.0\.1:\d+/);
  });

  test("a server requiring login for uploads: a clear message", async () => {
    api.settings.requireLoginForUpload = true;
    writeFileSync(join(work, "x.md"), "# X\n");
    const r = await json(["upload", "x.md"]);
    assert.equal(r.code, 1);
    assert.equal(r.data.error, "login-required");
    assert.match(r.data.message, /requires a login to upload: run `sharedoc login`/);
    const h = await run(["upload", "x.md"]);
    assert.match(h.stderr, /sharedoc login/);
  });
});

describe("login (device flow)", () => {
  test("pending, slow-down, approved: saves auth.json (0600), human output, import hint", async () => {
    await upload("local.md"); // one importable doc from before the login
    api.settings.deviceScript = ["authorization-pending", "slow-down", "authorization-pending"];
    api.settings.deviceInterval = 0.01;
    const r = await run(["login", "--name", "ci-box"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Open http:\/\/127\.0\.0\.1:\d+\/activate and enter the code {2}WDJB-MJHT/);
    assert.match(r.stdout, /\(or open http:\/\/127\.0\.0\.1:\d+\/activate\?code=WDJB-MJHT\)/);
    assert.match(
      r.stdout,
      /Waiting for approval… logged in as Ana Admin <ana@example\.org>\. Token saved to .*auth\.json/,
    );
    assert.match(r.stdout, /1 doc uploaded from this machine can be added to your account: sharedoc import/);
    assert.equal(api.devices.at(-1)!.deviceName, "ci-box");
    assert.equal(api.devices.at(-1)!.polls, 4);
    const file = authFile();
    assert.equal(file.logins.length, 1);
    assert.equal(file.logins[0]!.apiUrl, api.url);
    assert.match(file.logins[0]!.token, /^sdu_/);
    assert.deepEqual(file.logins[0]!.user, { id: ana.id, name: "Ana Admin", email: "ana@example.org" });
    assert.equal(statSync(join(home, "auth.json")).mode & 0o777, 0o600);
    assert.doesNotMatch(r.stdout + r.stderr, /sdu_/, "the token is never printed");
    // Device flow requests carry no bearer token.
    for (const q of api.requests.filter((x) => x.path.startsWith("/api/auth/")))
      assert.equal(bearerOf(q), undefined);

    const who = await json(["whoami"]);
    assert.equal(who.code, 0);
    assert.equal(who.data.user.id, ana.id);
    assert.equal(who.data.source, "file");
    assert.equal(bearerOf(api.requests.at(-1)!), `Bearer ${file.logins[0]!.token}`);
    const whoHuman = await run(["whoami"]);
    assert.match(whoHuman.stdout, /Ana Admin <ana@example\.org> at http/);
  });

  test("--json prints JSON Lines: pending, then approved; re-login replaces and revokes the old token", async () => {
    const r = await run(["login", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const [pending, done] = lines(r.stdout);
    assert.equal(pending.status, "pending");
    assert.equal(pending.userCode, "WDJB-MJHT");
    assert.match(pending.verificationUrl, /\/activate$/);
    assert.equal(done.ok, true);
    assert.equal(done.status, "approved");
    assert.equal(done.user.name, "Ana Admin");
    assert.equal(done.importable, 0);
    assert.equal(JSON.stringify(done).includes("sdu_"), false);
    const first = authFile().logins[0]!.token;
    assert.ok(api.tokens.has(first));

    const again = await run(["login", "--json"]);
    assert.equal(again.code, 0);
    const second = authFile().logins[0]!.token;
    assert.notEqual(second, first);
    assert.equal(authFile().logins.length, 1);
    assert.equal(api.tokens.has(first), false, "the replaced token was revoked");
  });

  test("denied and expired end with an error; nothing is saved", async () => {
    api.settings.deviceScript = ["authorization-pending", "denied"];
    const denied = await run(["login", "--json"]);
    assert.equal(denied.code, 1);
    const [, err] = lines(denied.stdout);
    assert.equal(err.ok, false);
    assert.equal(err.error, "denied");

    api.settings.deviceScript = ["expired"];
    const expired = await run(["login"]);
    assert.equal(expired.code, 1);
    assert.match(expired.stderr, /login code expired/);
    assert.match(expired.stdout, /Waiting for approval… \n$/);

    // Local deadline: the server's expiresIn passes while still pending.
    api.settings.deviceScript = Array(1000).fill("authorization-pending");
    api.settings.deviceExpiresIn = 0.1;
    const timeout = await run(["login", "--json"]);
    assert.equal(timeout.code, 1);
    assert.deepEqual(
      lines(timeout.stdout).map((e) => e.status === "pending" || e.error),
      [true, "expired"],
    );
    assert.throws(() => statSync(join(home, "auth.json")));
  });

  test("Ctrl-C while waiting exits 130 without saving", async () => {
    api.settings.deviceScript = Array(10_000).fill("authorization-pending");
    api.settings.deviceInterval = 0.05;
    const child = spawnCli(["login", "--json"]);
    child.stdin!.end();
    let stdout = "";
    let killed = false;
    const code = await new Promise<number | null>((resolve) => {
      child.stdout!.on("data", (d) => {
        stdout += d;
        if (!killed && stdout.includes('"pending"')) killed = child.kill("SIGINT");
      });
      child.on("close", (c) => resolve(c));
    });
    assert.equal(code, 130);
    const events = lines(stdout);
    assert.equal(events.at(-1).error, "cancelled");
    assert.throws(() => statSync(join(home, "auth.json")));
  });
});

describe("tokens stay with their API URL", () => {
  test("auth.json entries are per API URL; a doc URL on another server gets no token", async () => {
    loginAs(ana);
    const carol = api2.addUser("Carol", "carol@example.org");
    const t2 = loginAs(carol, api2);
    assert.equal(authFile().logins.length, 2);
    // A doc on api2, uploaded anonymously by someone else.
    writeFileSync(join(work, "o.md"), "# Other\n");
    const other = await json(["upload", "o.md", "--api-url", api2.url]);
    assert.equal(bearerOf(api2.requests.at(-1)!), `Bearer ${t2}`);
    rmSync(join(home, "auth.json"));
    const t1 = loginAs(ana); // only api now
    api2.requests.length = 0;
    const info = await json(["info", other.data.url]);
    assert.equal(info.code, 0, JSON.stringify(info.data));
    for (const r of api2.requests) assert.equal(bearerOf(r), undefined);
    // …while the configured API URL gets its own token.
    await json(["whoami"]);
    assert.equal(bearerOf(api.requests.at(-1)!), `Bearer ${t1}`);
  });

  test("SHAREDOC_TOKEN overrides the file, only for the configured API URL", async () => {
    loginAs(ana);
    const pat = api.issueToken(bob.id, "pat", "ci");
    const who = await json(["whoami"], { env: { SHAREDOC_TOKEN: pat } });
    assert.equal(who.data.user.id, bob.id);
    assert.equal(who.data.source, "env");
    // Works without any auth.json.
    rmSync(join(home, "auth.json"));
    const who2 = await json(["whoami"], { env: { SHAREDOC_TOKEN: pat } });
    assert.equal(who2.data.user.id, bob.id);
    // Never sent to a doc URL on another server.
    writeFileSync(join(work, "o.md"), "# Other\n");
    const other = await json(["upload", "o.md", "--api-url", api2.url]);
    api2.requests.length = 0;
    const info = await json(["info", other.data.url], { env: { SHAREDOC_TOKEN: pat } });
    assert.equal(info.code, 0);
    for (const r of api2.requests) assert.equal(bearerOf(r), undefined);
    // A malformed value is a clear error.
    const bad = await json(["whoami"], { env: { SHAREDOC_TOKEN: "not-a-token" } });
    assert.equal(bad.code, 1);
    assert.equal(bad.data.error, "invalid-token");
    assert.match(bad.data.message, /SHAREDOC_TOKEN is not a sharedoc token/);
    assert.doesNotMatch(JSON.stringify(bad.data), /not-a-token/);
  });

  test("a revoked token: clear message naming its source, token never echoed", async () => {
    const t = loginAs(ana);
    api.tokens.delete(t);
    const r = await json(["list"]);
    assert.equal(r.code, 1);
    assert.equal(r.data.error, "invalid-token");
    assert.match(
      r.data.message,
      /login saved in .*auth\.json for http:\/\/127\.0\.0\.1:\d+ is no longer valid/,
    );
    assert.match(r.data.hint, /sharedoc login/);
    assert.doesNotMatch(JSON.stringify(r.data), /sdu_/);
    const pat = api.issueToken(bob.id, "pat");
    api.tokens.delete(pat);
    const env = await json(["whoami"], { env: { SHAREDOC_TOKEN: pat } });
    assert.match(env.data.message, /^SHAREDOC_TOKEN for .* is no longer valid/);
    // logout still cleans up locally.
    const out = await json(["logout"]);
    assert.equal(out.code, 0);
    assert.equal(out.data.loggedOut, true);
    assert.equal(authFile().logins.length, 0);
  });

  test("logout revokes on the server and removes only that API URL's entry", async () => {
    const t1 = loginAs(ana);
    const carol = api2.addUser("Carol", null);
    const t2 = loginAs(carol, api2);
    const r = await json(["logout"]);
    assert.equal(r.code, 0);
    assert.deepEqual([r.data.loggedOut, r.data.revoked], [true, true]);
    assert.equal(api.tokens.has(t1), false);
    assert.equal(api2.tokens.has(t2), true);
    assert.deepEqual(
      authFile().logins.map((l) => l.apiUrl),
      [api2.url],
    );
    assert.equal(statSync(join(home, "auth.json")).mode & 0o777, 0o600);
    const again = await run(["logout"]);
    assert.equal(again.code, 0);
    assert.match(again.stdout, /Not logged in/);
  });
});

describe("tokens", () => {
  test("create (shown once), list, revoke; revoking this login logs out", async () => {
    loginAs(ana);
    const c = await json(["tokens", "create", "ci", "--expires", "90d"]);
    assert.equal(c.code, 0);
    assert.match(c.data.token, /^sdp_/);
    assert.equal(c.data.info.name, "ci");
    assert.ok(c.data.info.expiresAt);
    const human = await run(["tokens", "create", "laptop"]);
    assert.match(human.stdout, /Created API token "laptop".*\n {2}sdp_\w+\nShown once/);
    const bad = await json(["tokens", "create", "x", "--expires", "soon"]);
    assert.equal(bad.data.error, "invalid-request");

    const list = await json(["tokens", "list"]);
    assert.equal(list.data.tokens.length, 3);
    assert.equal(list.data.tokens.filter((t: Json) => t.current).length, 1);
    assert.doesNotMatch(JSON.stringify(list.data), /sd[pu]_/);
    const listHuman = await run(["tokens", "list"]);
    assert.match(listHuman.stdout, /\(this one\)/);

    const rv = await json(["tokens", "revoke", c.data.info.id]);
    assert.deepEqual(rv.data, { ok: true, id: c.data.info.id, revoked: true, loggedOut: false });
    const missing = await json(["tokens", "revoke", "t_nope"]);
    assert.equal(missing.data.error, "not-found");
    const current = list.data.tokens.find((t: Json) => t.current);
    const self = await json(["tokens", "revoke", current.id]);
    assert.equal(self.data.loggedOut, true);
    assert.equal(authFile().logins.length, 0);
  });
});

describe("owned uploads, list, info, folders", () => {
  test("logged-in upload is owned; receipt says editor rights; info shows role, owners, link mode", async () => {
    const token = loginAs(ana);
    writeFileSync(join(work, "own.md"), "# Owned\n\nText.\n");
    const r = await run(["upload", "own.md"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Edit link: \S+\/edit#sde_\S+ {2}\(editor rights — share only with editors\)/);
    assert.match(r.stdout, /Owner: +you \(logged in\)/);
    assert.equal(bearerOf(api.requests.at(-1)!), `Bearer ${token}`);
    const id = /\/d\/([a-z0-9]+)/.exec(r.stdout)![1]!;
    assert.equal(api.docs.get(id)!.members.get(ana.id), "owner");
    const j = await json(["upload", "own.md"]);
    assert.equal(j.data.role, "owner");
    assert.equal(j.data.owned, true);

    const info = await run(["info", id]);
    assert.match(info.stdout, /Your role: +owner/);
    assert.match(info.stdout, /Owners: +Ana Admin/);
    assert.match(info.stdout, /Link mode: +anyone with the link/);
    assert.match(info.stdout, /Edit link: .*\(editor rights\)/);
    const ij = await json(["info", id]);
    assert.equal(ij.data.role, "owner");
    assert.equal(ij.data.owners[0].name, "Ana Admin");

    // Owners manage the doc without the edit token (bearer only).
    rmSync(join(home, "docs.json"));
    const exp = await json(["expire", id, "7d"]);
    assert.equal(exp.code, 0, JSON.stringify(exp.data));
    assert.equal(api.requests.at(-1)!.headers["x-sharedoc-edit-token"], undefined);
    const del = await json(["delete", id, "--yes"]);
    assert.equal(del.code, 0);
    assert.equal(api.docs.has(id), false);
  });

  test("upload --folder / --restricted; folders create/list/rename/move/delete; move <doc>", async () => {
    loginAs(ana);
    writeFileSync(join(work, "f.md"), "# F\n");
    const missing = await json(["upload", "f.md", "--folder", "clients/acme"]);
    assert.equal(missing.code, 1);
    assert.equal(missing.data.error, "not-found");
    assert.equal(api.requests.filter((r) => r.method === "POST" && r.path === "/api/docs").length, 0);

    const mk = await json(["folders", "create", "clients/acme"]);
    assert.equal(mk.code, 0, JSON.stringify(mk.data));
    assert.deepEqual(mk.data.created, ["clients", "clients/acme"]);
    const dup = await json(["folders", "create", "clients/acme"]);
    assert.equal(dup.data.error, "folder-exists");

    const up = await json(["upload", "f.md", "--folder", "clients/acme", "--restricted"]);
    assert.equal(up.code, 0, JSON.stringify(up.data));
    assert.equal(up.data.linkMode, "restricted");
    assert.equal(up.data.folder, "clients/acme");
    const acme = [...api.folders.values()].find((f) => f.name === "acme")!;
    assert.equal(api.userDocs.get(`${ana.id}|${up.data.id}`)!.folderId, acme.id);
    const bothBad = await json(["upload", "f.md", "--new", "--restricted", "--password", "abcd"]);
    assert.equal(bothBad.data.error, "invalid-request");

    const tree = await json(["folders", "list"]);
    assert.equal(tree.data.folders[0].name, "clients");
    assert.equal((tree.data.folders[0].children as FolderNode[])[0]!.docCount, 1);
    assert.match((await run(["folders", "list"])).stdout, /clients\/ {2}\(0 docs\)\n {2}acme\/ {2}\(1 doc\)/);

    const inFolder = await json(["list", "--folder", "clients/acme"]);
    assert.deepEqual(
      inFolder.data.docs.map((d: DocListItem) => d.id),
      [up.data.id],
    );
    assert.equal(inFolder.data.docs[0].folderPath, "clients/acme");
    assert.equal(
      api.requests.findLast((r) => r.path.startsWith("/api/me/docs"))!.path.includes(`folder=${acme.id}`),
      true,
    );
    const top = await json(["list", "--folder", "/"]);
    assert.equal(top.data.docs.length, 0);

    assert.equal((await json(["folders", "rename", "clients/acme", "acme-gmbh"])).code, 0);
    assert.equal((await json(["folders", "move", "clients/acme-gmbh", "/"])).code, 0);
    assert.equal(acme.parentId, null);
    assert.equal(acme.name, "acme-gmbh");
    const cycle = await json(["folders", "move", "clients", "clients"]);
    assert.equal(cycle.data.error, "folder-cycle");

    const mv = await json(["move", up.data.id, "clients"]);
    assert.equal(mv.code, 0, JSON.stringify(mv.data));
    assert.equal(mv.data.folder, "clients");
    const clients = [...api.folders.values()].find((f) => f.name === "clients")!;
    assert.equal(api.userDocs.get(`${ana.id}|${up.data.id}`)!.folderId, clients.id);
    const del = await run(["folders", "delete", "clients"]);
    assert.match(del.stdout, /moved to the top level/);
    assert.equal(api.userDocs.get(`${ana.id}|${up.data.id}`)!.folderId, null);
    assert.equal((await json(["move", up.data.id, "/"])).code, 0);
  });

  test("re-upload with --restricted restricts before the new version; --folder moves the doc", async () => {
    loginAs(ana);
    const d = await upload("r.md");
    await json(["folders", "create", "drafts"]);
    writeFileSync(join(work, "r.md"), "# r.md\n\nVersion two.\n");
    api.requests.length = 0;
    const r = await json(["upload", "r.md", "--restricted", "--folder", "drafts"]);
    assert.equal(r.code, 0, JSON.stringify(r.data));
    assert.equal(r.data.id, d.id);
    assert.equal(r.data.version, 2);
    const order = api.requests
      .filter((q) => q.path === `/api/docs/${d.id}` || q.path === `/api/me/docs/${d.id}`)
      .map((q) => `${q.method} ${q.path.startsWith("/api/me") ? "me" : "doc"}`);
    assert.deepEqual(order, ["PATCH doc", "PUT doc", "PATCH me"]);
    assert.equal(api.docs.get(d.id)!.linkMode, "restricted");
    const drafts = [...api.folders.values()].find((f) => f.name === "drafts" && f.userId === ana.id)!;
    assert.equal(api.userDocs.get(`${ana.id}|${d.id}`)!.folderId, drafts.id);
    // Logged out, the account options are refused before anything is uploaded.
    rmSync(join(home, "auth.json"));
    const out = await json(["upload", "r.md", "--folder", "drafts"]);
    assert.equal(out.data.error, "not-logged-in");
  });

  test("list: account rows (table and --json), --recent, --local", async () => {
    loginAs(ana);
    const mine = await upload("mine.md");
    // Bob's doc, opened by Ana via the link → Recent.
    const bobToken = api.issueToken(bob.id);
    writeFileSync(join(work, "b.md"), "# Bobs doc\n");
    const bobs = await json(["upload", "b.md"], {
      env: { SHAREDOC_TOKEN: bobToken, SHAREDOC_HOME: join(root, "bob-home") },
    });
    await run(["info", bobs.data.id]);
    await run(["comments", "add", mine.id, "open question"]);

    const l = await json(["list"]);
    assert.equal(l.code, 0);
    assert.equal(l.data.source, "account");
    assert.equal(l.data.list, "mine");
    assert.deepEqual(
      l.data.docs.map((d: DocListItem) => d.id),
      [mine.id],
    );
    const row = l.data.docs[0];
    assert.equal(row.role, "owner");
    assert.equal(row.owners[0].name, "Ana Admin");
    assert.equal(row.openThreads, 1);
    assert.equal(typeof row.unread, "boolean");
    assert.ok(row.lastActivity.at);

    const human = await run(["list"]);
    assert.match(human.stdout, /My docs at http.* \(1\)/);
    assert.match(human.stdout, new RegExp(`${mine.id} {2}mine\\.md`));
    assert.match(human.stdout, /owner · owners: Ana Admin · anyone with the link · v1 · 1 open thread/);
    assert.match(human.stdout, /Created \S+ ago|Created just now/);

    const recent = await json(["list", "--recent"]);
    assert.deepEqual(
      recent.data.docs.map((d: DocListItem) => d.id),
      [bobs.data.id],
    );
    assert.match((await run(["list", "--recent"])).stdout, /viewer \(link\) · owners: Bob Builder/);

    const local = await json(["list", "--local"]);
    assert.equal(local.data.source, undefined);
    assert.deepEqual(
      local.data.docs.map((d: Json) => d.id),
      [mine.id],
    );
    assert.equal((await json(["list", "--local", "--recent"])).data.error, "invalid-request");
  });

  test("import adds this machine's docs for this API URL", async () => {
    const a = await upload("a.md");
    const b = await upload("b.md");
    writeFileSync(join(work, "c.md"), "# C\n");
    await json(["upload", "c.md", "--api-url", api2.url]); // another server: not imported
    api.docs.delete(b.id); // gone meanwhile
    const r = await run(["import"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /not logged in/);
    loginAs(ana);
    const imp = await json(["import"]);
    assert.equal(imp.code, 0, JSON.stringify(imp.data));
    assert.equal(imp.data.total, 2);
    assert.equal(imp.data.imported, 1);
    assert.equal(imp.data.notFound, 1);
    assert.equal(api.docs.get(a.id)!.members.get(ana.id), "token");
    const sent = api.requests.find((q) => q.path === "/api/me/docs/import")!.body as Json;
    assert.deepEqual(sent.docs.map((d: Json) => d.id).sort(), [a.id, b.id].sort());
    const again = await run(["import"]);
    assert.match(again.stdout, /Added 0 docs .*\(1 already there, 1 no longer exist\)/);
    // The registry is left as it is.
    assert.equal(JSON.parse(readFileSync(join(home, "docs.json"), "utf8")).docs.length, 3);
  });
});

describe("share", () => {
  test("add (granted / invited), list, remove, mode, requests, approve, decline", async () => {
    loginAs(ana);
    const d = await upload("s.md");
    const add = await json(["share", d.id, "add", "BOB@example.org", "--role", "editor"]);
    assert.equal(add.code, 0, JSON.stringify(add.data));
    assert.equal(add.data.status, "granted");
    assert.equal(api.docs.get(d.id)!.members.get(bob.id), "editor");
    const inv = await run(["share", d.id, "add", "new@example.org"]);
    assert.match(inv.stdout, /Invited new@example\.org as viewer/);
    assert.equal((await json(["share", d.id, "add", "not-an-email"])).data.error, "invalid-request");
    assert.equal((await json(["share", d.id, "add"])).data.error, "invalid-usage");
    assert.equal((await json(["share", d.id, "list", "--role", "owner"])).data.error, "invalid-usage");

    const list = await json(["share", d.id, "list"]);
    assert.equal(list.data.members.length, 2);
    assert.equal(list.data.invites[0].email, "new@example.org");
    const listHuman = await run(["share", d.id, "list"]);
    assert.match(listHuman.stdout, /owner +Ana Admin <ana@example\.org>/);
    assert.match(listHuman.stdout, /viewer +new@example\.org {2}\(pending/);

    assert.equal((await json(["share", d.id, "remove", "new@example.org"])).data.removed, "invite");
    assert.equal((await json(["share", d.id, "remove", "bob@example.org"])).data.removed, "member");
    assert.equal(api.docs.get(d.id)!.members.has(bob.id), false);
    assert.equal((await json(["share", d.id, "remove", "zed@example.org"])).data.error, "not-found");
    const last = await json(["share", d.id, "remove", "ana@example.org"]);
    assert.equal(last.data.error, "last-owner");

    const mode = await run(["share", d.id, "mode", "restricted"]);
    assert.equal(mode.code, 0, mode.stderr);
    assert.match(mode.stdout, /is now restricted/);
    assert.equal(api.docs.get(d.id)!.linkMode, "restricted");
    // A logged-out reader now gets a clear "restricted" error.
    const outsider = await json(["info", d.id], { env: { SHAREDOC_HOME: join(root, "nobody") } });
    assert.equal(outsider.data.error, "restricted");
    assert.match(outsider.data.hint, /sharedoc share <doc> add/);

    // Access requests.
    const carl = api.addUser("Carl", "carl@example.org");
    const dee = api.addUser("Dee", "dee@example.org");
    api.docs.get(d.id)!.requests.set(carl.id, new Date().toISOString());
    api.docs.get(d.id)!.requests.set(dee.id, new Date().toISOString());
    const reqs = await run(["share", d.id, "requests"]);
    assert.match(reqs.stdout, /Carl <carl@example\.org>/);
    const ap = await json(["share", d.id, "approve", "carl@example.org", "--role", "editor"]);
    assert.equal(ap.data.status, "granted");
    assert.equal(api.docs.get(d.id)!.members.get(carl.id), "editor");
    assert.equal(api.docs.get(d.id)!.requests.has(carl.id), false);
    const dec = await json(["share", d.id, "decline", "dee@example.org"]);
    assert.equal(dec.code, 0);
    assert.equal(api.docs.get(d.id)!.requests.size, 0);
    assert.equal((await json(["share", d.id, "approve", "dee@example.org"])).data.error, "not-found");

    // Ownerless docs cannot be restricted.
    rmSync(join(home, "auth.json"));
    const anon = await upload("anon.md");
    loginAs(ana);
    const noOwner = await json(["share", anon.id, "mode", "restricted"]);
    assert.equal(noOwner.code, 1);
    assert.equal(noOwner.data.error, "forbidden");
  });
});

describe("folders share", () => {
  test("list, add (granted / invited / role change), inherited roles, remove, leave, last owner", async () => {
    loginAs(ana);
    await json(["folders", "create", "team/specs"]);
    const team = [...api.folders.values()].find((f) => f.name === "team" && f.userId === ana.id)!;
    const specs = [...api.folders.values()].find((f) => f.name === "specs" && f.userId === ana.id)!;

    const personal = await run(["folders", "share", "team", "list"]);
    assert.equal(personal.code, 0, personal.stderr);
    assert.match(personal.stdout, /team \[f_\w+\]: personal \(only you\) · your role: owner/);
    assert.match(personal.stdout, /owner +Ana Admin <ana@example\.org>/);

    const add = await json(["folders", "share", "team", "add", "BOB@example.org", "--role", "editor"]);
    assert.equal(add.code, 0, JSON.stringify(add.data));
    assert.equal(add.data.status, "granted");
    assert.equal(team.members!.get(bob.id), "editor");
    const inv = await run(["folders", "share", "team", "add", "new@example.org"]);
    assert.match(inv.stdout, /Invited new@example\.org as viewer of team/);
    assert.equal(team.invites!.get("new@example.org"), "viewer");
    assert.equal((await json(["folders", "share", "team", "add", "nobody"])).data.error, "invalid-request");
    assert.equal((await json(["folders", "share", "team", "add"])).data.error, "invalid-usage");
    assert.equal(
      (await json(["folders", "share", "team", "list", "--role", "owner"])).data.error,
      "invalid-usage",
    );
    assert.equal((await json(["folders", "share", "nope", "list"])).data.error, "not-found");
    assert.match(
      (await run(["folders", "list"])).stdout,
      /team\/ {2}\(0 docs, shared, you: owner\) {2}\[f_\w+\]/,
    );

    // a role change by user id; list shows it, with the invite
    const change = await json(["folders", "share", "team", "add", bob.id, "--role", "owner"]);
    assert.equal(change.data.member.role, "owner");
    const list = await json(["folders", "share", "team", "list"]);
    assert.equal(list.data.shared, true);
    assert.equal(list.data.members.length, 2);
    assert.equal(list.data.invites[0].email, "new@example.org");

    // the subfolder inherits; removing an inherited role there is refused with a hint
    const sub = await run(["folders", "share", "team/specs", "list"]);
    assert.match(sub.stdout, /owner \(inherited from team\) +Bob Builder/);
    const inherited = await json(["folders", "share", "team/specs", "remove", "bob@example.org"]);
    assert.equal(inherited.data.error, "inherited");
    assert.equal(specs.shared, undefined);

    // remove: the invite, then a member; an unknown address
    assert.equal(
      (await json(["folders", "share", "team", "remove", "new@example.org"])).data.removed,
      "invite",
    );
    assert.equal(
      (await json(["folders", "share", "team", "remove", "zed@example.org"])).data.error,
      "not-found",
    );

    // Bob (owner now) reaches the folder by id (it is not in his tree) and leaves; Ana is the last owner
    loginAs(bob);
    const byId = await json(["folders", "share", team.id, "list"]);
    assert.equal(byId.code, 0, JSON.stringify(byId.data));
    assert.equal(byId.data.role, "owner");
    const leave = await run(["folders", "share", team.id, "leave"]);
    assert.equal(leave.code, 0, leave.stderr);
    assert.match(leave.stdout, /You left team\./);
    assert.equal(team.members!.has(bob.id), false);
    assert.equal((await json(["folders", "share", team.id, "list"])).data.error, "not-found");

    loginAs(ana);
    const last = await json(["folders", "share", "team", "leave"]);
    assert.equal(last.data.error, "last-owner");
    assert.equal((await json(["folders", "share", "team", "remove", ana.id])).data.error, "last-owner");
  });
});

describe("webhooks and comments with accounts", () => {
  test("anyone with access adds webhooks; the manage token is stored per doc and API URL", async () => {
    const d = await upload("w.md");
    const reader = join(root, "reader-" + Math.random().toString(36).slice(2));
    const env = { SHAREDOC_HOME: reader };
    const add = await json(["webhooks", "add", d.url, "https://example.com/hook"], { env });
    assert.equal(add.code, 0, JSON.stringify(add.data));
    assert.match(add.data.manageToken, /^sdw_/);
    const stored = JSON.parse(readFileSync(join(reader, "docs.json"), "utf8"));
    assert.deepEqual(stored.webhookTokens, [
      { docId: d.id, apiUrl: api.url, token: add.data.manageToken, webhookIds: [add.data.id] },
    ]);
    assert.deepEqual(stored.docs, []);
    assert.equal(statSync(join(reader, "docs.json")).mode & 0o777, 0o600);
    // A second webhook reuses the same token.
    const add2 = await json(["webhooks", "add", d.id, "https://example.com/hook2"], { env });
    assert.equal(add2.data.manageToken, undefined);
    assert.equal(api.requests.at(-1)!.headers["x-sharedoc-webhook-token"], add.data.manageToken);
    // The reader sees its own; a third machine sees none; the edit token sees all.
    assert.equal((await json(["webhooks", "list", d.id], { env })).data.webhooks.length, 2);
    const stranger = await json(["webhooks", "list", d.id], {
      env: { SHAREDOC_HOME: join(root, "x" + Date.now()) },
    });
    assert.equal(stranger.data.webhooks.length, 0);
    const owner = await run(["webhooks", "list", d.id]);
    assert.match(owner.stdout, /by anonymous/);
    assert.equal((await json(["webhooks", "list", d.id])).data.webhooks.length, 2);
    // Remove with the manage token; the stored token goes once nothing is left.
    assert.equal((await json(["webhooks", "remove", d.id, add.data.id], { env })).code, 0);
    assert.equal((await json(["webhooks", "remove", d.id, add2.data.id], { env })).code, 0);
    assert.deepEqual(JSON.parse(readFileSync(join(reader, "docs.json"), "utf8")).webhookTokens, []);
    // The manage token never goes to another API URL.
    writeFileSync(join(work, "o.md"), "# O\n");
    const other = await json(["upload", "o.md", "--api-url", api2.url]);
    await json(["webhooks", "add", d.id, "https://example.com/again"], { env });
    api2.requests.length = 0;
    await json(["webhooks", "list", other.data.url], { env });
    for (const r of api2.requests) assert.equal(r.headers["x-sharedoc-webhook-token"], undefined);

    // Logged in (on a machine without the edit token): webhooks belong to the account, no manage token.
    home = mkdtempSync(join(root, "bob-"));
    loginAs(bob);
    const mine = await json(["webhooks", "add", d.id, "https://example.com/bob"]);
    assert.equal(mine.data.manageToken, undefined);
    assert.equal(mine.data.createdBy.kind, "account");
  });

  test("comments while logged in are attributed to the account; --name stays the agent's", async () => {
    loginAs(ana);
    const d = await upload("c.md");
    const c = await json(["comments", "add", d.id, "Looks good", "--name", "Claude"]);
    assert.equal(c.data.author.name, "Claude");
    assert.equal(c.data.author.kind, "agent");
    assert.equal(c.data.author.account.name, "Ana Admin");
    const sent = api.requests.findLast((r) => r.path.endsWith("/comments") && r.method === "POST")!;
    assert.equal((sent.body as Json).author.account, undefined, "clients never send account");
    const human = await run(["comments", "list", d.id]);
    assert.match(human.stdout, /Claude \[agent\] for Ana Admin/);
    const add = await run(["comments", "add", d.id, "Second", "--name", "Claude"]);
    assert.match(add.stdout, /as Claude \[agent\] for Ana Admin/);
  });
});

describe("review regressions", () => {
  test("share approve/decline/remove: verified emails only, never ambiguous; user ids select exactly", async () => {
    loginAs(ana);
    const d = await upload("pick.md");
    await json(["share", d.id, "mode", "restricted"]);
    const doc = api.docs.get(d.id)!;
    // Mallory shows Pat's address without having verified it, and asked first (the server lists requests
    // oldest first).
    const tag = Math.random().toString(36).slice(2);
    const patEmail = `pat-${tag}@example.net`;
    const mallory = api.addUser("Mallory", patEmail, false);
    const pat = api.addUser("Pat", patEmail, true);
    doc.requests.set(mallory.id, new Date(Date.now() - 60_000).toISOString());
    doc.requests.set(pat.id, new Date().toISOString());

    const reqs = await run(["share", d.id, "requests"]);
    assert.match(
      reqs.stdout,
      new RegExp(`Mallory <${patEmail}> \\(email not verified\\) {2}\\[${mallory.id}\\]`),
    );
    assert.match(reqs.stdout, new RegExp(`Pat <${patEmail}> {2}\\[${pat.id}\\]`));
    const reqsJson = await json(["share", d.id, "requests"]);
    assert.deepEqual(
      reqsJson.data.requests.map((r: Json) => r.user.id),
      [mallory.id, pat.id],
    );

    const ap = await json(["share", d.id, "approve", patEmail.toUpperCase()]);
    assert.equal(ap.code, 0, JSON.stringify(ap.data));
    assert.equal(ap.data.member.user.id, pat.id);
    assert.equal(doc.members.get(pat.id), "viewer");
    assert.equal(doc.members.has(mallory.id), false);

    // Only the unverified requester left: the email selects nobody; the user id does, explicitly.
    const unverified = await json(["share", d.id, "approve", patEmail]);
    assert.equal(unverified.code, 1);
    assert.equal(unverified.data.error, "email-not-verified");
    assert.match(unverified.data.message, new RegExp(mallory.id));
    assert.match(unverified.data.hint, /user id/);
    assert.equal(doc.members.has(mallory.id), false);
    assert.equal((await json(["share", d.id, "decline", patEmail])).data.error, "email-not-verified");
    const decl = await json(["share", d.id, "decline", mallory.id]);
    assert.equal(decl.code, 0, JSON.stringify(decl.data));
    assert.equal(decl.data.declined.id, mallory.id);
    assert.equal(doc.requests.size, 0);

    // Two verified accounts with one address: ambiguous, nothing granted.
    const twinEmail = `twin-${tag}@example.net`;
    const t1 = api.addUser("Twin One", twinEmail, true);
    const t2 = api.addUser("Twin Two", twinEmail, true);
    doc.requests.set(t1.id, new Date().toISOString());
    doc.requests.set(t2.id, new Date().toISOString());
    const amb = await json(["share", d.id, "approve", twinEmail, "--role", "editor"]);
    assert.equal(amb.code, 1);
    assert.equal(amb.data.error, "ambiguous");
    assert.match(amb.data.message, new RegExp(`${t1.id}.*${t2.id}`));
    assert.equal(doc.members.has(t1.id) || doc.members.has(t2.id), false);
    const byId = await json(["share", d.id, "approve", t2.id, "--role", "editor"]);
    assert.equal(byId.code, 0, JSON.stringify(byId.data));
    assert.equal(doc.members.get(t2.id), "editor");
    assert.equal(doc.members.has(t1.id), false);
    // The approve request granted by user id, the one selected.
    const put = api.requests.findLast((r) => r.method === "PUT" && r.path === `/api/docs/${d.id}/members`)!;
    assert.deepEqual(put.body, { userId: t2.id, role: "editor" });

    // share list shows user ids (table; JSON carries them in members[].user.id).
    const list = await run(["share", d.id, "list"]);
    assert.match(list.stdout, new RegExp(`owner +Ana Admin <ana@example\\.org> {2}\\[${ana.id}\\]`));
    assert.match(list.stdout, new RegExp(`editor +Twin Two <${twinEmail}> {2}\\[${t2.id}\\]`));

    // add by user id: changes the role of an existing member; a stranger's id is refused locally.
    assert.equal((await json(["share", d.id, "add", t2.id, "--role", "viewer"])).code, 0);
    assert.equal(doc.members.get(t2.id), "viewer");
    const nobody = api.addUser("Nobody", null);
    const stranger = await json(["share", d.id, "add", nobody.id]);
    assert.equal(stranger.code, 1);
    assert.equal(stranger.data.error, "invalid-request");
    assert.equal(doc.members.has(nobody.id), false);
    // add by user id also grants a pending requester (allowed by the server for requesters).
    assert.equal((await json(["share", d.id, "add", t1.id, "--role", "editor"])).data.error, undefined);

    // remove: an email that two members show is ambiguous; the user id removes exactly one.
    const ambRemove = await json(["share", d.id, "remove", twinEmail]);
    assert.equal(ambRemove.data.error, "ambiguous");
    assert.equal(doc.members.size, 4);
    const rm = await json(["share", d.id, "remove", t1.id]);
    assert.equal(rm.code, 0, JSON.stringify(rm.data));
    assert.equal(rm.data.user.id, t1.id);
    assert.equal(doc.members.has(t1.id), false);
    assert.equal(doc.members.get(t2.id), "viewer");
    assert.equal((await json(["share", d.id, "remove", "u_nobody"])).data.error, "not-found");
  });

  test("SHAREDOC_TOKEN stays with the configured API URL: never sent to an --api-url override", async () => {
    const pat = api.issueToken(bob.id, "pat", "ci");
    const env = { SHAREDOC_TOKEN: pat };
    // A one-off --api-url pointing elsewhere does not get the production token.
    const other = await json(["whoami", "--api-url", api2.url], { env });
    assert.equal(other.code, 1);
    assert.equal(other.data.error, "not-logged-in");
    assert.match(other.data.hint, /SHAREDOC_TOKEN is only sent to http:\/\/127\.0\.0\.1:\d+/);
    writeFileSync(join(work, "x.md"), "# X\n");
    const up = await json(["upload", "x.md", "--api-url", api2.url], { env });
    assert.equal(up.code, 0, JSON.stringify(up.data));
    assert.equal(up.data.owned, false, "uploaded anonymously, not as the env token's account");
    for (const r of api2.requests) assert.equal(bearerOf(r), undefined);
    // …while the stored login for that URL is used there.
    const carol = api2.addUser("Carol", "carol@example.org");
    const t2 = loginAs(carol, api2);
    const who = await json(["whoami", "--api-url", api2.url], { env });
    assert.equal(who.code, 0, JSON.stringify(who.data));
    assert.equal(who.data.user.id, carol.id);
    assert.equal(bearerOf(api2.requests.at(-1)!), `Bearer ${t2}`);
    // --api-url naming the configured URL itself is no override.
    const same = await json(["whoami", "--api-url", api.url], { env });
    assert.equal(same.data.user.id, bob.id);
  });

  test("SHAREDOC_EDIT_TOKEN stays with the configured API URL: not sent to a doc URL or --api-url elsewhere", async () => {
    // A doc on api2 uploaded from another machine; the edit token is in the environment.
    writeFileSync(join(work, "e.md"), "# E\n");
    const elsewhere = { SHAREDOC_HOME: join(root, "elsewhere-" + Math.random().toString(36).slice(2)) };
    const d = await json(["upload", "e.md", "--api-url", api2.url], { env: elsewhere });
    const env = { SHAREDOC_EDIT_TOKEN: d.data.editToken };
    api2.requests.length = 0;
    for (const args of [
      ["delete", d.data.url, "--yes"],
      ["delete", d.data.id, "--yes", "--api-url", api2.url],
      ["expire", d.data.url, "1d"],
    ]) {
      const r = await json(args, { env });
      assert.equal(r.code, 1, args.join(" "));
      assert.equal(r.data.error, "no-edit-token");
      assert.match(r.data.hint, /SHAREDOC_EDIT_TOKEN is only sent to/);
    }
    // Reads do not carry it either.
    assert.equal((await json(["info", d.data.url], { env })).code, 0);
    for (const r of api2.requests) assert.equal(r.headers["x-sharedoc-edit-token"], undefined);
    assert.ok(api2.docs.has(d.data.id));
    // Configured for api2 (SHAREDOC_API_URL), it applies there; an explicit --edit-token always does.
    const ok = await json(["expire", d.data.url, "1d"], { env: { ...env, SHAREDOC_API_URL: api2.url } });
    assert.equal(ok.code, 0, JSON.stringify(ok.data));
    const flag = await json(["delete", d.data.url, "--yes", "--edit-token", d.data.editToken]);
    assert.equal(flag.code, 0, JSON.stringify(flag.data));
    assert.equal(api2.docs.has(d.data.id), false);
  });

  test("a password with a login: the bearer is tried first; the password only for a password lock", async () => {
    loginAs(ana);
    const d = await upload("lock.md");
    await json(["share", d.id, "add", "bob@example.org"]);
    await json(["share", d.id, "mode", "restricted"]);
    home = mkdtempSync(join(root, "bob-"));
    loginAs(bob);
    api.requests.length = 0;
    // A stale password in the environment must not break access the login has.
    const env = { SHAREDOC_PASSWORD: "stale-password" };
    const info = await json(["info", d.id], { env });
    assert.equal(info.code, 0, JSON.stringify(info.data));
    assert.equal(info.data.role, "viewer");
    assert.equal((await json(["comments", "list", d.id], { env })).code, 0);
    assert.equal((await json(["download", d.id, "--out", join(work, "dl")], { env })).code, 0);
    assert.equal(
      api.requests.some((r) => r.path.endsWith("/unlock")),
      false,
    );
    // The server refuses /unlock on a restricted doc (as the fake now does).
    const res = await fetch(`${api.url}/api/docs/${d.id}/unlock`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "stale-password" }),
    });
    assert.equal(res.status, 403);
    assert.equal(((await res.json()) as Json).error, "restricted");

    // A password-protected doc the login has no grant on: locked first, then the password is exchanged.
    writeFileSync(join(work, "pw.md"), "# PW\n");
    const other = { SHAREDOC_HOME: join(root, "pw-" + Math.random().toString(36).slice(2)) };
    const pw = await json(["upload", "pw.md", "--password", "letmein1"], { env: other });
    api.requests.length = 0;
    const read = await json(["info", pw.data.id], { env: { SHAREDOC_PASSWORD: "letmein1" } });
    assert.equal(read.code, 0, JSON.stringify(read.data));
    assert.deepEqual(
      api.requests.map((r) => `${r.method} ${r.path}`),
      [`GET /api/docs/${pw.data.id}`, `POST /api/docs/${pw.data.id}/unlock`, `GET /api/docs/${pw.data.id}`],
    );
    const comments = await json(["comments", "list", pw.data.id], { env: { SHAREDOC_PASSWORD: "letmein1" } });
    assert.equal(comments.code, 0, JSON.stringify(comments.data));
    const wrong = await json(["info", pw.data.id], { env: { SHAREDOC_PASSWORD: "wrong-one" } });
    assert.equal(wrong.data.error, "wrong-password");
  });

  test("move <doc> / pins a Recent doc into the top level of My docs", async () => {
    loginAs(ana);
    const bobToken = api.issueToken(bob.id);
    writeFileSync(join(work, "b.md"), "# Bobs\n");
    const bobs = await json(["upload", "b.md"], {
      env: { SHAREDOC_TOKEN: bobToken, SHAREDOC_HOME: join(root, "bob-home-" + Date.now()) },
    });
    await run(["info", bobs.data.id]);
    assert.deepEqual(
      (await json(["list", "--recent"])).data.docs.map((x: DocListItem) => x.id),
      [bobs.data.id],
    );
    const mv = await json(["move", bobs.data.id, "/"]);
    assert.equal(mv.code, 0, JSON.stringify(mv.data));
    assert.equal(mv.data.doc.list, "mine");
    assert.equal(mv.data.doc.pinned, true);
    assert.equal(mv.data.doc.folderId, null);
    assert.deepEqual(api.requests.findLast((r) => r.method === "PATCH")!.body, {
      folderId: null,
      pinned: true,
    });
    assert.deepEqual(
      (await json(["list"])).data.docs.map((x: DocListItem) => x.id),
      [bobs.data.id],
    );
    assert.deepEqual((await json(["list", "--recent"])).data.docs, []);
    // A doc of one's own: one PATCH, no pin.
    const mine = await upload("own.md");
    api.requests.length = 0;
    assert.equal((await json(["move", mine.id, "/"])).code, 0);
    assert.deepEqual(
      api.requests.filter((r) => r.method === "PATCH").map((r) => r.body),
      [{ folderId: null }],
    );
  });

  test("upload --restricted: invalid content changes nothing; a later failure names the steps done", async () => {
    loginAs(ana);
    const d = await upload("u.md");
    await json(["protect", d.id, "--password", "secret-pw"]);
    // Rejected content: validated before the link mode changes, so the old version keeps its password.
    writeFileSync(join(work, "u.md"), '# u\n\n<iframe src="https://example.com"></iframe>\n');
    api.requests.length = 0;
    const bad = await json(["upload", "u.md", "--restricted"]);
    assert.equal(bad.code, 1);
    assert.equal(bad.data.error, "policy-violation");
    assert.match(bad.data.message, /nothing was changed/);
    assert.equal(bad.data.issues[0].code, "iframe");
    const doc = api.docs.get(d.id)!;
    assert.equal(doc.linkMode, "link");
    assert.equal(doc.password, "secret-pw");
    assert.deepEqual(
      api.requests.map((r) => `${r.method} ${r.path}`),
      ["POST /api/check"],
    );

    // The PUT fails after the link mode changed: the error says so (text and --json).
    writeFileSync(join(work, "u.md"), "# u\n\nVersion two.\n");
    api.settings.failNext.push({
      method: "PUT",
      path: `/api/docs/${d.id}`,
      status: 503,
      error: "unavailable",
    });
    const put = await json(["upload", "u.md", "--restricted"]);
    assert.equal(put.code, 1);
    assert.equal(put.data.error, "unavailable");
    assert.deepEqual([put.data.id, put.data.completed, put.data.failed], [d.id, ["link-mode"], "upload"]);
    assert.match(
      put.data.message,
      /is now restricted .*but uploading the new version failed: injected failure/,
    );
    assert.equal(doc.linkMode, "restricted");
    assert.equal(doc.versions.length, 1);
    api.settings.failNext.push({
      method: "PUT",
      path: `/api/docs/${d.id}`,
      status: 503,
      error: "unavailable",
    });
    const text = await run(["upload", "u.md", "--restricted"]);
    assert.equal(text.code, 1);
    assert.match(text.stderr, /error: doc \S+ is now restricted .*uploading the new version failed/);
  });

  test("upload --folder: the published version is saved locally before filing; a filing failure says so", async () => {
    loginAs(ana);
    const d = await upload("f.md");
    await json(["folders", "create", "drafts"]);
    writeFileSync(join(work, "f.md"), "# f\n\nVersion two.\n");
    api.settings.failNext.push({
      method: "PATCH",
      path: `/api/me/docs/${d.id}`,
      status: 500,
      error: "internal",
    });
    const r = await json(["upload", "f.md", "--folder", "drafts"]);
    assert.equal(r.code, 1);
    assert.deepEqual([r.data.completed, r.data.failed], [["upload"], "folder"]);
    assert.equal(r.data.receipt.version, 2);
    assert.equal(r.data.receipt.id, d.id);
    assert.match(r.data.message, /was updated to v2 .*but filing it into drafts failed/);
    const reg = JSON.parse(readFileSync(join(home, "docs.json"), "utf8")).docs;
    assert.equal(reg.find((x: Json) => x.id === d.id).version, 2);
    // The next upload of the path updates the same doc (it is known locally) and files it.
    writeFileSync(join(work, "f.md"), "# f\n\nVersion three.\n");
    const again = await json(["upload", "f.md", "--folder", "drafts"]);
    assert.equal(again.code, 0, JSON.stringify(again.data));
    assert.deepEqual([again.data.id, again.data.version], [d.id, 3]);
  });

  test("list with a saved login on an instance that turned login off shows the local registry", async () => {
    loginAs(ana);
    const d = await upload("l.md");
    api.settings.authEnabled = false;
    const l = await json(["list"]);
    assert.equal(l.code, 0, JSON.stringify(l.data));
    assert.equal(l.data.source, undefined);
    assert.deepEqual(
      l.data.docs.map((x: Json) => x.id),
      [d.id],
    );
    const human = await run(["list"]);
    assert.equal(human.code, 0);
    assert.match(human.stdout, new RegExp(d.id));
    assert.match(human.stderr, /login is no longer enabled/);
    // The account-only flags keep the clear error.
    assert.equal((await json(["list", "--recent"])).data.error, "login-disabled");
  });

  test("fake server matches the real one: edit link, owner settings, import, Recent, webhook token", async () => {
    loginAs(ana);
    const d = await upload("m.md");
    await json(["share", d.id, "add", "bob@example.org", "--role", "editor"]);
    home = mkdtempSync(join(root, "bob-"));
    loginAs(bob);
    // An account editor without the edit token: a new version, no edit link; owner settings refused.
    writeFileSync(join(work, "m.md"), "# m\n\nBy Bob.\n");
    const up = await json(["upload", "m.md", "--doc", d.id]);
    assert.equal(up.code, 0, JSON.stringify(up.data));
    assert.equal(up.data.editUrl, undefined);
    assert.equal(up.data.role, "editor");
    const exp = await json(["upload", "m.md", "--doc", d.id, "--expires", "1d"]);
    assert.equal(exp.data.error, "forbidden");

    // Import upgrades a viewer to a token grant.
    const v = api.addUser("Vic Viewer", null);
    const doc = api.docs.get(d.id)!;
    doc.members.set(v.id, "viewer");
    const vt = api.issueToken(v.id);
    const imp = await fetch(`${api.url}/api/me/docs/import`, {
      method: "POST",
      headers: { authorization: `Bearer ${vt}`, "content-type": "application/json" },
      body: JSON.stringify({ docs: [{ id: d.id, editToken: doc.editToken }] }),
    });
    assert.equal(((await imp.json()) as Json).results[0].status, "imported");
    assert.equal(doc.members.get(v.id), "token");

    // Recent: newest opened first, capped at 50.
    const opened: string[] = [];
    for (let i = 0; i < 52; i++) {
      const c = await fetch(`${api.url}/api/docs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ files: [{ path: "index.md", content: `# R${i}\n` }] }),
      });
      const id = ((await c.json()) as Json).id as string;
      await fetch(`${api.url}/api/docs/${id}`, { headers: { authorization: `Bearer ${vt}` } });
      opened.push(id);
      await new Promise((r) => setTimeout(r, 2));
    }
    const recent = await fetch(`${api.url}/api/me/docs?list=recent`, {
      headers: { authorization: `Bearer ${vt}` },
    });
    const ids = ((await recent.json()) as Json).docs.map((x: DocListItem) => x.id);
    assert.equal(ids.length, 50);
    assert.deepEqual(ids, opened.reverse().slice(0, 50));

    // A presented webhook token is reused even when it manages nothing (any more).
    const token = "sdw_" + "a".repeat(43);
    const hook = await fetch(`${api.url}/api/docs/${opened[0]}/webhooks`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-sharedoc-webhook-token": token },
      body: JSON.stringify({ url: "https://example.com/h" }),
    });
    const created = (await hook.json()) as Json;
    assert.equal(created.manageToken, undefined);
    assert.equal(created.mine, true);
  });
});

describe("shared folders: links, contents, uploads, folder refs", () => {
  test("links (owners), opening a folder through its link without login, shared uploads, ids", async () => {
    loginAs(ana);
    await json(["folders", "create", "acme"]);
    const acme = [...api.folders.values()].find((f) => f.name === "acme" && f.userId === ana.id)!;
    await json(["folders", "share", "acme", "add", "bob@example.org", "--role", "editor"]);

    assert.equal((await json(["folders", "links", "acme"])).data.links.length, 0);
    assert.equal((await json(["folders", "links", "acme", "create"])).data.error, "invalid-usage");
    assert.equal(
      (await json(["folders", "links", "acme", "create", "--role", "owner"])).data.error,
      "invalid-usage",
    );
    const created = await json(["folders", "links", "acme", "create", "--role", "viewer"]);
    assert.equal(created.code, 0, JSON.stringify(created.data));
    assert.equal(created.data.created, true);
    const url: string = created.data.link.url;
    assert.match(url, /\/f\/\w+#sdf_/);
    // create again keeps it; rotate replaces it
    assert.equal((await json(["folders", "links", "acme", "create", "--role", "viewer"])).data.link.url, url);
    const rotated = await json(["folders", "links", acme.id, "rotate", "--role", "viewer"]);
    assert.notEqual(rotated.data.link.url, url);
    const text = await run(["folders", "links", "acme"]);
    assert.match(text.stdout, /viewer +http.*\/f\/.*#sdf_/);

    // Bob (editor) uploads into the shared folder by id: restricted by default, or --link
    loginAs(bob);
    writeFileSync(join(work, "team.md"), "# Team\n");
    const up = await json(["upload", "team.md", "--folder", acme.id, "--new"]);
    assert.equal(up.code, 0, JSON.stringify(up.data));
    assert.equal(up.data.linkMode, "restricted");
    const open = await json(["upload", "team.md", "--folder", acme.id, "--new", "--link"]);
    assert.equal(open.data.linkMode, "link");
    assert.equal((await json(["upload", "team.md", "--new", "--link"])).data.error, "invalid-usage");
    // an editor cannot manage links
    assert.equal((await json(["folders", "links", acme.id])).data.error, "forbidden");

    // anyone with the link sees the contents, without login; the token goes only to its server
    rmSync(join(home, "auth.json"), { force: true });
    const before = api.requests.length;
    const contents = await json(["folders", "open", rotated.data.link.url]);
    assert.equal(contents.code, 0, JSON.stringify(contents.data));
    assert.equal(contents.data.via, "link");
    assert.equal(contents.data.role, "viewer");
    assert.deepEqual(
      contents.data.docs.map((d: { id: string }) => d.id).sort(),
      [up.data.id, open.data.id].sort(),
    );
    const sent = api.requests.slice(before).find((r) => r.path.endsWith("/contents"));
    assert.equal(sent?.headers["x-sharedoc-folder-access"], rotated.data.link.token);
    assert.equal((await json(["folders", "open", url])).data.error, "not-found"); // the rotated-away link
    const shown = await run(["folders", "open", rotated.data.link.url]);
    assert.match(shown.stdout, /acme +\[\w+\] · your role: viewer \(through a link\)/);
    assert.doesNotMatch(shown.stdout, /sdf_/);
    // --folder-link must be a folder link
    assert.equal((await json(["folders", "open", "x", "--folder-link", "nope"])).data.error, "invalid-usage");

    // owners take docs out; revoking ends the link
    loginAs(ana);
    assert.equal((await json(["folders", "unfile", "acme", up.data.id])).data.removed, true);
    assert.equal(
      (await json(["folders", "links", "acme", "revoke", "--role", "viewer"])).data.revoked,
      "viewer",
    );
    rmSync(join(home, "auth.json"), { force: true });
    assert.equal((await json(["folders", "open", rotated.data.link.url])).data.error, "not-found");
  });

  test("folder refs: ids, and names shared by two top-level folders are ambiguous", async () => {
    loginAs(ana);
    await json(["folders", "create", "dup"]);
    const first = [...api.folders.values()].find((f) => f.name === "dup" && f.userId === ana.id)!;
    // a second top-level "dup" (as a folder shared with you would appear)
    api.folders.set("f_dup2", { id: "f_dup2", userId: ana.id, parentId: null, name: "dup" });
    const amb = await json(["list", "--folder", "dup"]);
    assert.equal(amb.data.error, "ambiguous");
    assert.match(amb.data.message, /\[f_dup2\]/);
    assert.equal((await json(["list", "--folder", first.id])).code, 0);
    api.folders.delete("f_dup2");
  });

  test("folders share <name>: a name of several folders is ambiguous, never the first one", async () => {
    loginAs(ana);
    await json(["folders", "create", "dup"]);
    const mine = [...api.folders.values()].find((f) => f.name === "dup" && f.userId === ana.id)!;
    // a folder shared with Ana, also named dup, at the top level of her tree
    await json(["folders", "create", "dup2"], { env: { SHAREDOC_TOKEN: api.issueToken(bob.id) } });
    const bobs = [...api.folders.values()].find((f) => f.name === "dup2" && f.userId === bob.id)!;
    bobs.name = "dup";
    bobs.shared = true;
    bobs.members = new Map([
      [bob.id, "owner"],
      [ana.id, "viewer"],
    ]);
    api.requests.length = 0;
    const amb = await json(["folders", "share", "dup", "add", "zed@example.org"]);
    assert.equal(amb.data.error, "ambiguous", JSON.stringify(amb.data));
    assert.match(
      amb.data.message,
      new RegExp(`\\[${mine.id}\\].*\\[${bobs.id}\\]|\\[${bobs.id}\\].*\\[${mine.id}\\]`),
    );
    // nothing was sent to either folder
    assert.equal(
      api.requests.some((r) => r.path.startsWith("/api/folders/")),
      false,
    );
    const byId = await json(["folders", "share", mine.id, "list"]);
    assert.equal(byId.code, 0, JSON.stringify(byId.data));
    assert.equal(byId.data.id, mine.id);
  });

  test("an editor folder link: anonymous edits; logged in, upload, create, rename and move inside it", async () => {
    loginAs(ana);
    await json(["folders", "create", "lab/sub"]);
    const lab = [...api.folders.values()].find((f) => f.name === "lab" && f.userId === ana.id)!;
    const sub = [...api.folders.values()].find((f) => f.name === "sub" && f.parentId === lab.id)!;
    const editor = (await json(["folders", "links", "lab", "create", "--role", "editor"])).data.link;
    const viewer = (await json(["folders", "links", "lab", "create", "--role", "viewer"])).data.link;
    const secret = [editor.token, viewer.token];
    const noSecret = (r: { stdout?: string; stderr?: string; data?: Json }) =>
      secret.forEach((t) => assert.equal(JSON.stringify(r).includes(t), false, "token leaked"));

    // Carol: logged in, no member. Without the link the folder is not hers.
    const carol = api.addUser("Carol", "carol@example.org");
    home = mkdtempSync(join(root, "carol-"));
    loginAs(carol);
    writeFileSync(join(work, "c.md"), "# Carol\n");
    assert.equal((await json(["upload", "c.md", "--folder", "lab/sub", "--new"])).data.error, "not-found");
    api.requests.length = 0;
    const up = await json(["upload", "c.md", "--folder", "lab/sub", "--new", "--folder-link", editor.url]);
    assert.equal(up.code, 0, JSON.stringify(up.data));
    noSecret(up);
    assert.deepEqual([up.data.folder, up.data.linkMode, up.data.role], ["lab/sub", "restricted", "owner"]);
    assert.equal(sub.docs?.get(up.data.id), carol.id);
    const post = api.requests.find((r) => r.method === "POST" && r.path === "/api/docs")!;
    assert.equal(post.headers["x-sharedoc-folder-access"], editor.token);
    // the link itself as --folder
    const byLink = await json(["upload", "c.md", "--folder", editor.url, "--new"]);
    assert.equal(byLink.code, 0, JSON.stringify(byLink.data));
    noSecret(byLink);
    assert.equal(byLink.data.folder, "lab");
    assert.equal(lab.docs?.get(byLink.data.id), carol.id);
    // a viewer link does not let her upload
    assert.equal(
      (await json(["upload", "c.md", "--folder", "lab", "--new", "--folder-link", viewer.url])).data.error,
      "forbidden",
    );

    const made = await json(["folders", "create", "lab/sub/new", "--folder-link", editor.url]);
    assert.equal(made.code, 0, JSON.stringify(made.data));
    assert.deepEqual(made.data.created, ["lab/sub/new"]);
    const renamed = await json(["folders", "rename", "lab/sub/new", "renamed", "--folder-link", editor.url]);
    assert.equal(renamed.code, 0, JSON.stringify(renamed.data));
    assert.equal(renamed.data.path, "lab/sub/renamed");
    const dest = [...api.folders.values()].find((f) => f.name === "renamed")!;
    assert.equal(dest.parentId, sub.id);

    // within the workspace: an editor moves it; out of it: owners only, also with --from
    const within = await json(["move", up.data.id, "lab/sub/renamed", "--folder-link", editor.url]);
    assert.equal(within.code, 0, JSON.stringify(within.data));
    assert.equal(dest.docs?.has(up.data.id), true);
    assert.equal(sub.docs?.has(up.data.id), false);
    const out = await json([
      "move",
      up.data.id,
      "/",
      "--from",
      "lab/sub/renamed",
      "--folder-link",
      editor.url,
    ]);
    assert.equal(out.data.error, "forbidden");
    // a personal place without --from only files it in her own list: it stays in the shared folder
    api.requests.length = 0;
    const personal = await json(["move", up.data.id, "/", "--folder-link", editor.url]);
    assert.equal(personal.code, 0, JSON.stringify(personal.data));
    assert.deepEqual([personal.data.movedOut, personal.data.stillIn], [false, [dest.id]]);
    assert.equal(dest.docs?.has(up.data.id), true);
    assert.deepEqual(api.requests.find((r) => r.method === "PATCH")!.body, { folderId: null });
    const text = await run(["move", up.data.id, "/", "--folder-link", editor.url]);
    assert.match(text.stdout, /stays in the shared folder/);
    assert.equal(
      (await json(["folders", "delete", "lab/sub/renamed", "--folder-link", editor.url])).data.error,
      "forbidden",
    );

    // without login: a subfolder through the link, and an update of a doc filed there
    rmSync(join(home, "auth.json"), { force: true });
    const opened = await json(["folders", "open", "lab/sub", "--folder-link", editor.url]);
    assert.equal(opened.code, 0, JSON.stringify(opened.data));
    assert.deepEqual([opened.data.folder.id, opened.data.via], [sub.id, "link"]);
    const anonHome = { SHAREDOC_HOME: join(root, "anon-" + Date.now()) };
    writeFileSync(join(work, "v2.md"), "# Carol v2\n");
    const v2 = await json(["upload", "v2.md", "--doc", up.data.id, "--folder-link", editor.url], {
      env: anonHome,
    });
    assert.equal(v2.code, 0, JSON.stringify(v2.data));
    assert.equal(v2.data.version, 2);
    const v3 = await json(["upload", "v2.md", "--doc", up.data.id, "--folder-link", viewer.url], {
      env: anonHome,
    });
    assert.equal(v3.data.error, "forbidden");
  });

  test("folder link tokens never go to another server; owners still move docs out of their folder", async () => {
    loginAs(ana);
    await json(["folders", "create", "lab"]);
    const lab = [...api.folders.values()].find((f) => f.name === "lab" && f.userId === ana.id)!;
    const editor = (await json(["folders", "links", "lab", "create", "--role", "editor"])).data.link;
    const d = await upload("own.md", "# Own\n", ["--folder", "lab"]);
    assert.equal(lab.docs?.has(d.id), true);

    // a bare token goes only to the configured API URL, never to a doc URL's server
    writeFileSync(join(work, "o.md"), "# Other\n");
    const other = await json(["upload", "o.md", "--api-url", api2.url], {
      env: { SHAREDOC_HOME: join(root, "o-" + Date.now()) },
    });
    api2.requests.length = 0;
    await json(["info", other.data.url, "--folder-link", editor.token]);
    assert.ok(api2.requests.length > 0);
    assert.equal(
      api2.requests.some((r) => JSON.stringify(r.headers).includes(editor.token)),
      false,
    );
    // a link of this server given for another one is refused, without echoing the token
    loginAs(api2.addUser("Ana Elsewhere", "ana@example.org"), api2);
    const foreign = await json(["upload", "o.md", "--api-url", api2.url, "--folder", editor.url]);
    assert.equal(foreign.data.error, "invalid-usage");
    assert.equal(JSON.stringify(foreign).includes(editor.token), false);
    assert.equal(
      api2.requests.some((r) => JSON.stringify(r.headers).includes(editor.token)),
      false,
    );

    // Ana owns lab: moving her doc to a personal place still takes it out (as before)
    const mv = await json(["move", d.id, "/"]);
    assert.equal(mv.code, 0, JSON.stringify(mv.data));
    assert.deepEqual([mv.data.movedOut, mv.data.fromFolderId], [true, lab.id]);
    assert.equal(lab.docs?.has(d.id), false);
  });
});
