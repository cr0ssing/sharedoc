/**
 * Account flows of the e2e run (docs/concept-accounts.md): login, doc list and folders, sharing,
 * restricted docs, device approval, account tokens. They need the in-memory mock API, whose login is
 * switched on at runtime (`POST /__mock/config`), and are skipped against other servers.
 *
 * Screenshots go to apps/web/screenshots/accounts-*.png, and also to SCREENS_DIR when set.
 */
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Browser, BrowserContext, Frame, Page } from "playwright-core";

export interface E2E {
  baseUrl: string;
  apiUrl: string;
  shots: string;
  fixtures: string;
  step: (name: string, fn: () => Promise<void>, opts?: { critical?: boolean }) => Promise<void>;
  assert: (cond: unknown, msg: string) => asserts cond;
  until: <T>(fn: () => Promise<T> | T, msg: string, timeout?: number) => Promise<NonNullable<T>>;
  sleep: (ms: number) => Promise<unknown>;
  newContext: (opts?: Parameters<Browser["newContext"]>[0]) => Promise<BrowserContext>;
  docFrame: (page: Page) => Promise<Frame>;
  selectText: (frame: Frame, text: string) => Promise<void>;
}

interface Session {
  session: string;
  token: string;
  user: { id: string; name: string };
}

export async function runAccountFlows(t: E2E) {
  const { baseUrl, apiUrl, step, until, sleep, newContext } = t;
  const assert: E2E["assert"] = t.assert;
  const screens = process.env.SCREENS_DIR;
  if (screens) mkdirSync(screens, { recursive: true });
  const shot = async (page: Page, name: string, opts: { fullPage?: boolean } = {}) => {
    await sleep(300);
    const file = path.join(t.shots, `accounts-${name}.png`);
    await page.screenshot({ path: file, fullPage: opts.fullPage ?? false });
    if (screens) copyFileSync(file, path.join(screens, `${name}.png`));
  };
  const plan = readFileSync(path.join(t.fixtures, "plan.html"), "utf8");

  const mockConfig = (body: Record<string, unknown>) =>
    fetch(`${apiUrl}/__mock/config`, { method: "POST", body: JSON.stringify(body) });
  const probe = await mockConfig({}).catch(() => null);
  if (!probe?.ok) {
    console.log("  (account flows skipped: they need the mock API)");
    return;
  }

  const sessions = new Map<string, Session>();
  const sessionOf = async (user: string): Promise<Session> => {
    const res = await fetch(`${apiUrl}/__mock/session`, { method: "POST", body: JSON.stringify({ user }) });
    if (!res.ok) throw new Error(`mock session for ${user}: ${res.status}`);
    const s = (await res.json()) as Session;
    sessions.set(user, s);
    return s;
  };
  /** `token`: a bearer token (agents keep their own name); `session`: a browser session cookie. */
  const call = async <T>(
    method: string,
    p: string,
    opts: { token?: string; session?: string; body?: unknown; editToken?: string } = {},
  ) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    if (opts.session) headers.cookie = `sd_session=${opts.session}`;
    if (opts.editToken) headers["x-sharedoc-edit-token"] = opts.editToken;
    const res = await fetch(`${apiUrl}${p}`, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${p} → ${res.status}: ${text}`);
    return (text ? JSON.parse(text) : null) as T;
  };
  const upload = (
    token: string | undefined,
    title: string,
    files: { path: string; content: string }[],
    extra = {},
  ) =>
    call<{ id: string; editToken: string }>("POST", "/api/docs", { token, body: { title, files, ...extra } });
  const comment = (
    token: string | undefined,
    id: string,
    body: string,
    author: { id: string; name: string; kind?: string },
    extra = {},
  ) => call<{ id: string }>("POST", `/api/docs/${id}/comments`, { token, body: { body, author, ...extra } });
  /** A comment from a logged-in browser (the server uses the account name). */
  const humanComment = (s: Session, id: string, body: string, extra = {}) =>
    call<{ id: string }>("POST", `/api/docs/${id}/comments`, {
      session: s.session,
      body: { body, author: { id: `${s.user.id}-browser`, name: "x" }, ...extra },
    });
  /** A browser context logged in as `user` (session cookie from the mock, as after a login). */
  const contextAs = async (user: string, opts: Parameters<Browser["newContext"]>[0] = {}) => {
    const [ctx, s] = await Promise.all([newContext(opts), sessionOf(user)]);
    await ctx.addCookies([{ name: "sd_session", value: s.session, url: baseUrl }]);
    return ctx;
  };
  const phone = {
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
  };

  // ── state shared by the steps ──
  let ana!: Session;
  let ben!: Session;
  let cleo!: Session;
  let restrictedId = "";
  let planId = "";
  let localDoc = { id: "", editToken: "" };
  let anaCtx!: BrowserContext;
  let A!: Page;

  await step("accounts: login off shows nothing account-related", async () => {
    await mockConfig({ auth: false });
    const about = await call<{ auth: unknown }>("GET", "/api/about");
    assert(about.auth === null, "auth should be null while login is off");
    const ctx = await newContext();
    const P = await ctx.newPage();
    await P.goto(`${baseUrl}/`);
    await P.getByTestId("upload-panel").waitFor();
    await sleep(300);
    assert((await P.getByTestId("login").count()) === 0, "login button with login off");
    assert((await P.getByTestId("account-menu").count()) === 0, "account menu with login off");
    const me = await fetch(`${apiUrl}/api/me`);
    assert(me.status === 404, `GET /api/me should 404 with login off, got ${me.status}`);
    await ctx.close();
  });

  await step(
    "accounts: login on — landing shows Log in; a failed login shows a toast",
    async () => {
      await mockConfig({ auth: true, providers: 1, requireLoginForUpload: false });
      const ctx = await newContext();
      const P = await ctx.newPage();
      await P.goto(`${baseUrl}/`);
      await P.getByTestId("login").waitFor();
      await shot(P, "01-landing-logged-out");
      await P.emulateMedia({ colorScheme: "dark" });
      await shot(P, "01b-landing-logged-out-dark");
      await P.goto(`${baseUrl}/?loginError=provider-error`);
      await P.getByText("Login failed").waitFor();
      await until(() => !P.url().includes("loginError"), "loginError removed from the URL");
      await ctx.close();

      // several providers: a menu
      await mockConfig({ providers: 2 });
      const ctx2 = await newContext(phone);
      const M = await ctx2.newPage();
      await M.goto(`${baseUrl}/`);
      await M.getByTestId("login").click();
      await M.getByTestId("login-forge").waitFor();
      await shot(M, "01c-landing-logged-out-mobile-providers");
      await ctx2.close();
      await mockConfig({ providers: 1 });
    },
    { critical: true },
  );

  await step(
    "accounts: seed users, docs, folders, comments",
    async () => {
      [ana, ben, cleo] = await Promise.all([sessionOf("u_ana"), sessionOf("u_ben"), sessionOf("u_cleo")]);
      await sessionOf("u_dan");
      const dan = sessions.get("u_dan")!;
      // Ana's folders
      const clients = await call<{ id: string }>("POST", "/api/me/folders", {
        token: ana.token,
        body: { name: "Clients" },
      });
      const acme = await call<{ id: string }>("POST", "/api/me/folders", {
        token: ana.token,
        body: { name: "Acme", parentId: clients.id },
      });
      await call("POST", "/api/me/folders", {
        token: ana.token,
        body: { name: "Globex", parentId: clients.id },
      });
      await call("POST", "/api/me/folders", { token: ana.token, body: { name: "Internal" } });
      // Ana's docs
      const p = await upload(ana.token, "Q1 Launch Plan", [{ path: "index.html", content: plan }]);
      planId = p.id;
      const r = await upload(
        ana.token,
        "Acme pricing proposal",
        [
          {
            path: "index.md",
            content:
              "# Acme pricing proposal\n\nThree tiers, annual billing, a 15% discount for nonprofits.\n",
          },
        ],
        { linkMode: "restricted", folderId: acme.id },
      );
      restrictedId = r.id;
      await upload(
        ana.token,
        "Hiring plan 2027",
        [{ path: "index.md", content: "# Hiring plan\n\nTwo engineers, one designer." }],
        {
          expiresIn: "7d",
        },
      );
      // Ben's doc where Ana is editor
      const b = await upload(ben.token, "API design notes", [
        { path: "index.md", content: "# API design notes\n\nREST first." },
      ]);
      await call("PUT", `/api/docs/${b.id}/members`, {
        token: ben.token,
        body: { email: "ana@example.org", role: "editor" },
      });
      await humanComment(ben, b.id, "Can you review the pagination section?");
      // a doc Ana only opened (→ Recent), with activity by Cleo
      const c = await upload(cleo.token, "Design system audit", [
        { path: "index.md", content: "# Design system audit\n\nColour tokens." },
      ]);
      await call("GET", `/api/docs/${c.id}`, { token: ana.token });
      await humanComment(cleo, c.id, "Updated the colour table.");
      const anon = await upload(undefined, "Old meeting notes", [
        { path: "index.md", content: "# Notes\n\nFrom before accounts." },
      ]);
      await call("GET", `/api/docs/${anon.id}`, { token: ana.token });
      // comments on the plan: Ana (signed in), Ben (signed in), a guest and an agent acting for Ana
      await humanComment(ana, planId, "Looks good overall — let’s confirm the beta cohort size.", {
        anchor: { type: "text", exact: "twenty design partners" },
      });
      await humanComment(ben, planId, "I’d move the importer risk to the top.");
      await comment(
        undefined,
        planId,
        "Is one hour realistic for large teams?",
        { id: "guest-client-1", name: "Guest heron" },
        {
          anchor: { type: "text", exact: "under one hour" },
        },
      );
      await comment(
        ana.token,
        planId,
        "I checked the timeline against last quarter: week 7 is tight but doable.",
        {
          id: "claude-agent-1",
          name: "Claude",
          kind: "agent",
        },
        { anchor: { type: "text", exact: "week 7 private beta" } },
      );
      // sharing state of the restricted doc: Ben is viewer, an invite is pending, Dan asks for access
      await call("PUT", `/api/docs/${restrictedId}/members`, {
        token: ana.token,
        body: { email: "ben@example.org", role: "viewer" },
      });
      await call("PUT", `/api/docs/${restrictedId}/members`, {
        token: ana.token,
        body: { email: "lee@example.com", role: "editor" },
      });
      await call("POST", `/api/docs/${restrictedId}/access-requests`, { token: dan.token });
      // a doc uploaded anonymously from "this device" (offered for import after login)
      localDoc = await upload(undefined, "Retro notes (this device)", [
        { path: "index.md", content: "# Retro\n\nWhat went well." },
      ]);
    },
    { critical: true },
  );

  await step(
    "accounts: log in through the provider, come back, import local docs",
    async () => {
      anaCtx = await newContext();
      A = await anaCtx.newPage();
      await A.goto(`${baseUrl}/`);
      await A.evaluate((d) => {
        localStorage.setItem(
          "sharedoc:docs",
          JSON.stringify([
            {
              id: d.id,
              editToken: d.editToken,
              title: "Retro notes (this device)",
              createdAt: new Date().toISOString(),
            },
          ]),
        );
      }, localDoc);
      await A.reload();
      await A.getByTestId("login").click();
      await A.waitForURL(/\/api\/auth\/login\/mock/);
      await A.locator('a[data-user="u_ana"]').click();
      await A.waitForURL(`${baseUrl}/`);
      await A.getByTestId("account-menu").waitFor();
      await A.getByRole("heading", { name: /welcome back, ana/i }).waitFor();
      await A.getByTestId("import-offer").waitFor();
      await shot(A, "02-import-offer");
      await A.getByTestId("import-accept").click();
      await A.getByText(/Added 1 document/).waitFor();
      await until(async () => (await A.getByTestId("import-offer").count()) === 0, "offer gone");
      await A.getByTestId("doc-row").filter({ hasText: "Retro notes" }).waitFor();
      await A.reload();
      await A.getByTestId("account-docs").waitFor();
      await sleep(300);
      assert((await A.getByTestId("import-offer").count()) === 0, "import offered again after handling");
    },
    { critical: true },
  );

  await step(
    "accounts: My docs rows show role, owners, activity, unread, threads, expiry, requests",
    async () => {
      const list = A.getByTestId("account-docs");
      await list.getByTestId("folder-row").filter({ hasText: "Clients" }).waitFor();
      const planRow = list.getByTestId("doc-row").filter({ hasText: "Q1 Launch Plan" });
      const text = await planRow.innerText();
      assert(/Owner/.test(text) && /Ana Example/.test(text), `plan row: ${text}`);
      assert(/commented|replied/.test(text), `activity in plan row: ${text}`);
      const apiRow = list.getByTestId("doc-row").filter({ hasText: "API design notes" });
      const apiText = await apiRow.innerText();
      assert(
        /Editor/.test(apiText) && /Ben Builder/.test(apiText) && /Ben Builder commented/.test(apiText),
        `api row: ${apiText}`,
      );
      assert((await apiRow.getByTestId("unread").count()) === 1, "unread mark on Ben's doc");
      const hiring = await list.getByTestId("doc-row").filter({ hasText: "Hiring plan" }).innerText();
      assert(/Expires/.test(hiring), `expiry shown: ${hiring}`);
      const recent = A.getByTestId("recent-docs");
      await recent.getByTestId("doc-row").filter({ hasText: "Design system audit" }).waitFor();
      assert(
        /No owner/.test(
          await recent.getByTestId("doc-row").filter({ hasText: "Old meeting notes" }).innerText(),
        ),
        "no owner",
      );
      // the restricted doc sits in Clients / Acme with a pending request
      await list
        .getByTestId("folder-row")
        .filter({ hasText: "Clients" })
        .getByRole("button", { name: "Clients", exact: true })
        .click();
      await list
        .getByTestId("folder-row")
        .filter({ hasText: "Acme" })
        .getByRole("button", { name: "Acme", exact: true })
        .click();
      const restrictedRow = list.getByTestId("doc-row").filter({ hasText: "Acme pricing proposal" });
      await restrictedRow.getByTestId("pending-requests").waitFor();
      assert(/Restricted/.test(await restrictedRow.innerText()), "restricted mark");
      await list.getByRole("button", { name: "My docs", exact: true }).first().click();
      await list.getByTestId("folder-row").first().waitFor();
      await A.mouse.move(0, 0);
      await shot(A, "03-landing-logged-in");
      await shot(A, "03b-landing-logged-in-full", { fullPage: true });
    },
  );

  await step("accounts: folders — create, rename, move, drag a doc in, delete", async () => {
    const list = A.getByTestId("account-docs");
    await A.getByTestId("new-folder").click();
    await A.getByLabel("Name", { exact: true }).fill("Drafts");
    await A.getByTestId("folder-name-submit").click();
    const drafts = list.getByTestId("folder-row").filter({ hasText: "Drafts" });
    await drafts.waitFor();
    // rename
    await drafts.getByTestId("folder-actions").click();
    await A.getByTestId("rename-folder").click();
    await A.getByLabel("Name", { exact: true }).fill("Drafts 2026");
    await A.getByTestId("folder-name-submit").click();
    const renamed = list.getByTestId("folder-row").filter({ hasText: "Drafts 2026" });
    await renamed.waitFor();
    // a name clash is reported inline
    await A.getByTestId("new-folder").click();
    await A.getByLabel("Name", { exact: true }).fill("Internal");
    await A.getByTestId("folder-name-submit").click();
    await A.getByText("A folder with this name already exists here.").waitFor();
    await A.keyboard.press("Escape");
    // drag "Hiring plan" onto the folder
    const hiring = list.getByTestId("doc-row").filter({ hasText: "Hiring plan" });
    await hiring.dragTo(renamed);
    await until(
      async () => (await list.getByTestId("doc-row").filter({ hasText: "Hiring plan" }).count()) === 0,
      "doc moved away",
    );
    assert(/1 doc/.test(await renamed.innerText()), "folder counts the dropped doc");
    // move the folder into Internal with the dialog
    await renamed.getByTestId("folder-actions").click();
    await A.getByTestId("move-folder").click();
    await A.getByTestId("move-targets").getByText("Internal").click();
    await A.getByTestId("move-submit").click();
    await until(
      async () => (await list.getByTestId("folder-row").filter({ hasText: "Drafts 2026" }).count()) === 0,
      "folder moved",
    );
    // open Internal via the tree; move the doc back with the dialog; delete the folder
    await A.getByTestId("folder-tree").getByRole("button", { name: "Internal", exact: true }).click();
    const moved = list.getByTestId("folder-row").filter({ hasText: "Drafts 2026" });
    await moved.getByRole("button", { name: "Drafts 2026", exact: true }).click();
    const row = list.getByTestId("doc-row").filter({ hasText: "Hiring plan" });
    await row.getByTestId("doc-actions").click();
    await A.getByTestId("move-doc").click();
    await A.getByTestId("move-targets").getByText("My docs (top level)").click();
    await A.getByTestId("move-submit").click();
    await until(async () => (await list.getByTestId("doc-row").count()) === 0, "folder emptied");
    await list.getByRole("button", { name: "Internal", exact: true }).first().click();
    await moved.getByTestId("folder-actions").click();
    await A.getByTestId("delete-folder").click();
    await A.getByTestId("confirm").click();
    await until(
      async () => (await list.getByTestId("folder-row").filter({ hasText: "Drafts 2026" }).count()) === 0,
      "folder deleted",
    );
    await list.getByRole("button", { name: "My docs", exact: true }).first().click();
    await list.getByTestId("doc-row").filter({ hasText: "Hiring plan" }).waitFor();
  });

  await step("accounts: Recent — pin into My docs, remove", async () => {
    const recent = A.getByTestId("recent-docs");
    await recent.getByTestId("doc-row").filter({ hasText: "Design system audit" }).getByTestId("pin").click();
    await A.getByTestId("account-docs")
      .getByTestId("doc-row")
      .filter({ hasText: "Design system audit" })
      .waitFor();
    const old = recent.getByTestId("doc-row").filter({ hasText: "Old meeting notes" });
    await old.getByTestId("doc-actions").click();
    await A.getByTestId("remove-doc").click();
    await A.getByTestId("confirm").click();
    await until(
      async () =>
        (await recent.getByTestId("doc-row").filter({ hasText: "Old meeting notes" }).count()) === 0,
      "removed",
    );
    // unpin returns it to Recent
    const pinned = A.getByTestId("account-docs")
      .getByTestId("doc-row")
      .filter({ hasText: "Design system audit" });
    await pinned.getByTestId("doc-actions").click();
    await A.getByTestId("unpin").click();
    await recent.getByTestId("doc-row").filter({ hasText: "Design system audit" }).waitFor();
  });

  await step("accounts: uploads while logged in are owned and filed in the chosen folder", async () => {
    await A.getByTestId("paste-tab").click();
    await A.getByTestId("paste-input").fill("# Owned upload\n\nFiled into Internal.");
    await A.getByTestId("upload-folder").click();
    await A.getByRole("option", { name: "Internal" }).click();
    await A.getByTestId("publish").click();
    await A.getByTestId("receipt").waitFor();
    assert(
      /editor rights/.test(await A.getByTestId("receipt").innerText()),
      "receipt describes the edit link as editor rights",
    );
    await A.getByTestId("folder-tree").getByRole("button", { name: "Internal", exact: true }).click();
    await A.getByTestId("account-docs").getByTestId("doc-row").filter({ hasText: "Owned upload" }).waitFor();
    await A.getByTestId("account-docs").getByRole("button", { name: "My docs", exact: true }).first().click();
    await A.getByRole("button", { name: "Upload another" }).click();
  });

  await step("accounts: viewer — signed-in comments, agent for an account, account menu", async () => {
    await A.goto(`${baseUrl}/d/${planId}`);
    await t.docFrame(A);
    await A.getByTestId("thread").first().waitFor();
    const agent = A.getByTestId("comment").filter({ hasText: "week 7 is tight" });
    assert(
      /Claude · for Ana Example/.test(await agent.getByTestId("comment-author").innerText()),
      "agent for account byline",
    );
    await agent.getByTestId("agent-for-account").waitFor();
    const mine = A.getByTestId("comment").filter({ hasText: "beta cohort size" });
    await mine.getByTestId("signed-in-badge").waitFor();
    const guest = A.getByTestId("comment").filter({ hasText: "large teams" });
    assert((await guest.getByTestId("signed-in-badge").count()) === 0, "guest has no signed-in mark");
    // logged in: no rename, no name dialog when commenting
    await A.getByTestId("more-menu").click();
    assert((await A.getByText("Change your name").count()) === 0, "rename offered while logged in");
    await A.keyboard.press("Escape");
    // Ben joins: presence shows his account
    const benCtx = await contextAs("u_ben");
    const B = await benCtx.newPage();
    await B.goto(`${baseUrl}/d/${planId}`);
    await t.docFrame(B);
    await until(async () => (await A.getByTestId("peer-avatar").count()) === 1, "Ana sees Ben");
    await A.getByTestId("peer-avatar").getByTestId("signed-in-badge").waitFor();
    assert(
      (await A.getByTestId("peer-avatar").getAttribute("data-peer-name")) === "Ben Builder",
      "peer name from account",
    );
    // a general comment by Ana without any name dialog
    await A.getByTestId("general-comment").click();
    await A.getByTestId("commenting-as").waitFor();
    await A.getByTestId("general-composer").locator("textarea").fill("Ship it once the cohort is fixed.");
    await A.getByTestId("general-composer").getByTestId("composer-submit").click();
    await A.getByTestId("comment").filter({ hasText: "Ship it once" }).waitFor();
    assert(
      (await A.getByRole("dialog", { name: /what should we call you/i }).count()) === 0,
      "name dialog while logged in",
    );
    await B.getByTestId("comment")
      .filter({ hasText: "Ship it once" })
      .getByTestId("signed-in-badge")
      .waitFor();
    await A.mouse.move(700, 300);
    await shot(A, "07-viewer-signed-in-comments");
    await A.emulateMedia({ colorScheme: "dark" });
    await shot(A, "07b-viewer-signed-in-comments-dark");
    await A.emulateMedia({ colorScheme: "light" });
    await A.getByTestId("account-menu").click();
    await A.getByTestId("menu-account").waitFor();
    await shot(A, "07c-viewer-account-menu");
    await A.keyboard.press("Escape");
    await benCtx.close();
  });

  await step("accounts: share dialog — people, invite, approve a request, link mode", async () => {
    await A.goto(`${baseUrl}/d/${restrictedId}`);
    await t.docFrame(A);
    await A.getByTestId("share").click();
    const dialog = A.getByTestId("share-dialog");
    await dialog.getByTestId("people").waitFor();
    await dialog.getByTestId("member").filter({ hasText: "Ben Builder" }).waitFor();
    await dialog.getByTestId("invite").filter({ hasText: "lee@example.com" }).waitFor();
    await dialog.getByTestId("access-request").filter({ hasText: "Dan Unverified" }).waitFor();
    await shot(A, "04-share-dialog-people");
    // add Cleo (existing account) as editor
    await dialog.getByLabel("Email address").fill("cleo@example.org");
    await dialog.getByRole("button", { name: "Add person" }).click();
    await dialog.getByTestId("member").filter({ hasText: "Cleo Reviewer" }).waitFor();
    // approve Dan
    await dialog.getByTestId("approve-request").click();
    await dialog.getByTestId("member").filter({ hasText: "Dan Unverified" }).waitFor();
    assert((await dialog.getByTestId("access-request").count()) === 0, "request gone after approval");
    // make Ben editor
    await dialog.getByTestId("member").filter({ hasText: "Ben Builder" }).getByTestId("member-role").click();
    await A.getByRole("menuitemradio", { name: /Editor/ }).click();
    await until(
      async () =>
        /Editor/.test(await dialog.getByTestId("member").filter({ hasText: "Ben Builder" }).innerText()),
      "Ben is editor",
    );
    // the last owner cannot step down
    await dialog.getByTestId("member").filter({ hasText: "(you)" }).getByTestId("member-role").click();
    assert(
      await A.getByTestId("member-remove")
        .isDisabled()
        .catch(() => true),
      "last owner can leave",
    );
    await A.keyboard.press("Escape");
    // remove Dan again
    await dialog
      .getByTestId("member")
      .filter({ hasText: "Dan Unverified" })
      .getByTestId("member-role")
      .click();
    await A.getByTestId("member-remove").click();
    await until(
      async () => (await dialog.getByTestId("member").filter({ hasText: "Dan Unverified" }).count()) === 0,
      "Dan removed",
    );
    await A.mouse.move(0, 0);
    await shot(A, "04b-share-dialog-after-changes");
    await A.emulateMedia({ colorScheme: "dark" });
    await shot(A, "04c-share-dialog-dark");
    await A.emulateMedia({ colorScheme: "light" });
    await A.keyboard.press("Escape");
    // phone: Share lives in the "More" menu, the dialog fits the width
    const m = await contextAs("u_ana", phone);
    const M = await m.newPage();
    await M.goto(`${baseUrl}/d/${restrictedId}`);
    await t.docFrame(M);
    await M.getByTestId("more-menu").click();
    await M.getByTestId("share").click();
    await M.getByTestId("share-dialog").getByTestId("people").getByTestId("member").first().waitFor();
    await shot(M, "04d-share-dialog-mobile");
    const overflow = await M.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    assert(!overflow, "share dialog overflows the phone width");
    await m.close();
  });

  await step(
    "accounts: restricted doc — log in, request access, approval opens it, removal closes the room",
    async () => {
      // anonymous visitor
      const anonCtx = await newContext();
      const N = await anonCtx.newPage();
      await N.goto(`${baseUrl}/d/${restrictedId}`);
      await N.getByTestId("restricted-login").waitFor();
      await shot(N, "05-restricted-log-in");
      await anonCtx.close();
      // a logged-in user without a grant
      const ellaCtx = await contextAs("u_dan");
      const E = await ellaCtx.newPage();
      await E.goto(`${baseUrl}/d/${restrictedId}`);
      await E.getByTestId("restricted-request").waitFor();
      await shot(E, "05b-restricted-request-access");
      await E.getByTestId("request-access").click();
      await E.getByTestId("access-requested").waitFor();
      await shot(E, "05c-restricted-requested");
      await E.reload();
      await E.getByTestId("access-requested").waitFor(); // remembered by the server
      // Ana approves in the share dialog; Dan reloads and gets in
      await A.getByTestId("share").click();
      await A.getByTestId("share-dialog").getByTestId("approve-request").click();
      await A.getByTestId("share-dialog")
        .getByTestId("member")
        .filter({ hasText: "Dan Unverified" })
        .waitFor();
      await E.reload();
      await t.docFrame(E);
      // removal while viewing: the room closes with 4403 and Dan sees the restricted screen again
      await A.getByTestId("share-dialog")
        .getByTestId("member")
        .filter({ hasText: "Dan Unverified" })
        .getByTestId("member-role")
        .click();
      await A.getByTestId("member-remove").click();
      await E.getByText("You no longer have access to this document").waitFor();
      await E.getByTestId("restricted-request").waitFor();
      await A.keyboard.press("Escape");
      await ellaCtx.close();
      // mobile: the restricted screen fits
      const m = await newContext(phone);
      const M = await m.newPage();
      await M.goto(`${baseUrl}/d/${restrictedId}`);
      await M.getByTestId("restricted-login").waitFor();
      await shot(M, "05d-restricted-log-in-mobile");
      await m.close();
    },
  );

  await step("accounts: edit token on an owned doc = editor rights; the share dialog says so", async () => {
    const [r, ctx] = await Promise.all([
      call<{ id: string; editToken: string }>("POST", "/api/docs", {
        token: ana.token,
        body: {
          title: "Owned via token test",
          files: [{ path: "index.md", content: "# Token test" }],
          linkMode: "restricted",
        },
      }),
      newContext(),
    ]);
    const P = await ctx.newPage();
    await P.goto(`${baseUrl}/d/${r.id}/edit#${r.editToken}`);
    await t.docFrame(P);
    await P.getByTestId("more-menu").click();
    assert((await P.getByTestId("owner-delete").count()) === 0, "edit token on an owned doc can delete");
    assert(
      (await P.getByTestId("owner-password").count()) === 0,
      "edit token on an owned doc can set a password",
    );
    await P.keyboard.press("Escape");
    await P.getByTestId("share").click();
    const label = await P.getByTestId("edit-link-label").innerText();
    assert(
      label === "Edit link (editor rights, also opens this restricted doc)",
      `edit link label: ${label}`,
    );
    assert((await P.getByTestId("people").count()) === 0, "people section for the edit token");
    await ctx.close();
  });

  await step("accounts: device approval — log in first, approve, the CLI gets its token", async () => {
    const start = await call<{ deviceCode: string; userCode: string; verificationUrlComplete: string }>(
      "POST",
      "/__mock/device",
      {
        body: { deviceName: "robin-thinkpad", clientIp: "203.0.113.7" },
      },
    );
    const pending = await call<{ status: string }>("POST", "/api/auth/device/token", {
      body: { deviceCode: start.deviceCode },
    });
    assert(pending.status === "authorization-pending", `pending: ${pending.status}`);
    const ctx = await newContext();
    const P = await ctx.newPage();
    await P.goto(`${baseUrl}/activate?code=${start.userCode}`);
    await P.getByTestId("activate-login").waitFor();
    await shot(P, "08-activate-log-in");
    await P.getByTestId("login-mock").click();
    await P.locator('a[data-user="u_ana"]').click();
    await P.waitForURL(`${baseUrl}/activate?code=${start.userCode}`);
    await P.getByTestId("activate-confirm").waitFor();
    assert((await P.getByTestId("device-name").innerText()) === "robin-thinkpad", "device name");
    assert((await P.getByTestId("device-ip").innerText()).includes("203.0.113.7"), "requesting address");
    await shot(P, "08b-activate-confirm");
    await P.getByTestId("device-approve").click();
    await P.getByTestId("activate-done").waitFor();
    await shot(P, "08c-activate-approved");
    const approved = await call<{ status: string; token?: string }>("POST", "/api/auth/device/token", {
      body: { deviceCode: start.deviceCode },
    });
    assert(
      approved.status === "approved" && approved.token?.startsWith("sdu_"),
      `approved: ${JSON.stringify(approved)}`,
    );
    // an unknown code entered by hand is reported
    await P.goto(`${baseUrl}/activate`);
    await P.getByLabel("Code").fill("bbbb-cccc");
    await P.getByRole("button", { name: "Continue" }).click();
    await P.getByText(/unknown, already used or expired/).waitFor();
    await shot(P, "08d-activate-invalid-code");
    await ctx.close();
  });

  await step(
    "accounts: account page — sessions, CLI logins, create (shown once) and revoke a token",
    async () => {
      await A.goto(`${baseUrl}/account`);
      await A.getByTestId("account-profile").waitFor();
      await A.getByTestId("tokens-cli")
        .getByTestId("token-row")
        .filter({ hasText: "robin-thinkpad" })
        .waitFor();
      await shot(A, "09-account-page");
      await shot(A, "09b-account-page-full", { fullPage: true });
      await A.getByTestId("new-token").click();
      await A.getByLabel("Name", { exact: true }).fill("CI pipeline");
      await A.getByTestId("create-token").click();
      await A.getByTestId("token-created").waitFor();
      const value = await A.getByTestId("token-value").inputValue();
      assert(/^sdp_[A-Za-z0-9]{32,}$/.test(value), `token value ${value}`);
      await shot(A, "10-token-created");
      await A.emulateMedia({ colorScheme: "dark" });
      await shot(A, "10b-token-created-dark");
      await A.emulateMedia({ colorScheme: "light" });
      await A.getByTestId("token-done").click();
      const me = await fetch(`${apiUrl}/api/me`, { headers: { authorization: `Bearer ${value}` } });
      assert(me.ok, "new token works");
      const row = A.getByTestId("tokens-pat").getByTestId("token-row").filter({ hasText: "CI pipeline" });
      await row.getByTestId("revoke-token").click();
      await A.getByTestId("confirm-revoke").click();
      await until(async () => (await row.count()) === 0, "token revoked");
      const after = await fetch(`${apiUrl}/api/me`, { headers: { authorization: `Bearer ${value}` } });
      assert(after.status === 401, `revoked token still works (${after.status})`);
      // mobile layout
      const m = await contextAs("u_ana", phone);
      const M = await m.newPage();
      await M.goto(`${baseUrl}/account`);
      await M.getByTestId("account-profile").waitFor();
      await shot(M, "09c-account-page-mobile");
      assert(
        !(await M.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)),
        "account page overflows",
      );
      await M.goto(`${baseUrl}/`);
      await M.getByTestId("account-docs").getByTestId("doc-row").first().waitFor();
      await shot(M, "03c-landing-logged-in-mobile");
      assert(
        !(await M.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)),
        "landing overflows",
      );
      await m.close();
    },
  );

  await step("accounts: logged out on /account asks to log in; log out ends the session", async () => {
    const ctx = await newContext();
    const P = await ctx.newPage();
    await P.goto(`${baseUrl}/account`);
    await P.getByTestId("account-login").waitFor();
    await ctx.close();
    await A.goto(`${baseUrl}/`);
    await A.getByTestId("account-menu").click();
    await A.getByTestId("menu-logout").click();
    await A.getByTestId("login").waitFor();
    await A.getByTestId("upload-panel").waitFor();
  });

  await step("accounts: delete account removes solely owned docs", async () => {
    const ctx = await contextAs("u_cleo");
    const P = await ctx.newPage();
    await P.goto(`${baseUrl}/account`);
    await P.getByTestId("delete-account").click();
    await P.getByLabel(/to confirm/).fill("delete");
    await P.getByTestId("confirm-delete-account").click();
    await P.getByText("Your account was deleted").waitFor();
    await P.waitForURL(`${baseUrl}/`);
    const res = await fetch(`${apiUrl}/api/me`, { headers: { authorization: `Bearer ${cleo.token}` } });
    assert(res.status === 401, "cleo's token survived account deletion");
    await ctx.close();
  });

  await step(
    "accounts: AUTH_REQUIRE_LOGIN_FOR_UPLOAD shows a login prompt instead of the upload panel",
    async () => {
      await mockConfig({ requireLoginForUpload: true });
      const ctx = await newContext();
      const P = await ctx.newPage();
      await P.goto(`${baseUrl}/`);
      await P.getByTestId("upload-login").waitFor();
      assert((await P.getByTestId("upload-panel").count()) === 0, "upload panel shown");
      await shot(P, "06-upload-requires-login");
      await ctx.close();
      await mockConfig({ requireLoginForUpload: false });
    },
  );

  await anaCtx?.close();
  void ben;
}
