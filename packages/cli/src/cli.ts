/**
 * sharedoc — agent-first CLI. Upload HTML/Markdown, get a share link, read and answer review comments.
 * Every command supports --json (machine-readable receipts on stdout, errors as {ok:false,…}).
 */
import { Argument, Command, CommanderError, Option } from "commander";
import {
  importCommand,
  loginCommand,
  logoutCommand,
  tokensCreateCommand,
  tokensListCommand,
  tokensRevokeCommand,
  whoamiCommand,
} from "./account.ts";
import { setAuthScope, VERSION, type GlobalOptions } from "./api.ts";
import {
  commentsAddCommand,
  commentsListCommand,
  commentsReactCommand,
  commentsReplyCommand,
  commentsResolveCommand,
  configGetCommand,
  configSetCommand,
  configUnsetCommand,
  webhooksAddCommand,
  webhooksListCommand,
  webhooksRemoveCommand,
} from "./comments.ts";
import {
  deleteCommand,
  downloadCommand,
  expireCommand,
  infoCommand,
  listCommand,
  protectCommand,
} from "./docs.ts";
import {
  foldersCreateCommand,
  foldersDeleteCommand,
  foldersListCommand,
  foldersMoveCommand,
  foldersRenameCommand,
  moveCommand,
} from "./library.ts";
import { printJson, reportError } from "./output.ts";
import { SHARE_ACTIONS, shareCommand, type ShareAction } from "./share.ts";
import { FOLDER_SHARE_ACTIONS, folderShareCommand, type FolderShareAction } from "./folderShare.ts";
import {
  FOLDER_LINK_ACTIONS,
  folderLinksCommand,
  folderOpenCommand,
  folderUnfileCommand,
  type FolderLinkAction,
} from "./folderLinks.ts";
import { checkCommand, uploadCommand } from "./upload.ts";

// `sharedoc … | head` closes stdout early: exit quietly instead of crashing with EPIPE.
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE") process.exit(process.exitCode ?? 0);
    throw err;
  });
}

const program = new Command();
const wantsJson = process.argv.includes("--json");

// Parse errors (missing argument, unknown option, bad choice…) throw instead of exiting, so --json can
// report them as {ok:false,error:"invalid-usage",message}. Set before defining subcommands: they
// inherit these settings when created.
program.exitOverride();
if (wantsJson) program.configureOutput({ outputError: () => {}, writeErr: () => {} });

program
  .name("sharedoc")
  .description(
    "Publish HTML or Markdown as a shareable link and collect anchored review comments from humans and agents.\n" +
      "Agent workflow: `sharedoc check <path>` → `sharedoc upload <path> --json` → share the url → `sharedoc comments list <doc> --json`.",
  )
  .option(
    "--api-url <url>",
    "sharedoc API base URL; required unless set with `sharedoc config set api-url <url>` or env SHAREDOC_API_URL",
  )
  .option("--json", "machine-readable JSON on stdout (errors too, as {ok:false,…})")
  .option(
    "--name <name>",
    "your display name on comments: the product you are (Claude, Codex, ChatGPT, Gemini, Antigravity, Grok, Copilot, Cursor) shows its logo as your avatar (env SHAREDOC_NAME; default from config, else Agent)",
  )
  .option(
    "--password <password>",
    "password of a protected doc (env SHAREDOC_PASSWORD); on upload/protect: the password to set",
  )
  .option(
    "--edit-token <token>",
    "edit token for owner actions on docs not in ~/.sharedoc/docs.json (env SHAREDOC_EDIT_TOKEN)",
  )
  .option(
    "--folder-link <url>",
    "a shared folder's link (…/f/<id>#sdf_…): opens that folder, its subfolders and docs, also without login; logged in, an editor link also lets you upload and organise there (env SHAREDOC_FOLDER_LINK; sent only to the link's server, a bare sdf_… token only to the configured API URL)",
  )
  .configureHelp({ showGlobalOptions: true, sortSubcommands: false })
  .showHelpAfterError("(run with --help for usage)")
  .addHelpText(
    "after",
    `
Version:
  sharedoc --version   print the CLI version (only as the first argument; \`download --version <n>\` picks a doc version)

Environment:
  SHAREDOC_API_URL     API base URL (precedence: --api-url > env > ~/.sharedoc/config.json; there is
                       no default server). SHAREDOC_TOKEN and SHAREDOC_EDIT_TOKEN belong to
                       SHAREDOC_API_URL, else config, and are never sent elsewhere (not to --api-url,
                       not to a doc URL on another server)
  SHAREDOC_PASSWORD    access password for protected docs
  SHAREDOC_NAME        display name for comments; agents: the product you are (Claude, Codex, …),
                       which the viewer shows as that product's logo
  SHAREDOC_EDIT_TOKEN  edit token for owner actions (on a doc with an owner: editor rights only)
  SHAREDOC_TOKEN       login / API token (sdu_… or sdp_…) for the configured API URL; overrides
                       \`sharedoc login\` (never sent to other servers, e.g. a doc URL's origin)
  SHAREDOC_FOLDER_LINK a shared folder's link (…/f/<id>#sdf_…): read, comment on and (editor links)
                       update its docs without login; logged in, upload and organise with an editor
                       link; never sent to another server (a bare token: only to SHAREDOC_API_URL /
                       --api-url / config)
  SHAREDOC_HOME        state directory (default ~/.sharedoc)

Server (no default: pass --api-url <url> each time, or set it once for every command):
  sharedoc config set api-url https://sharedoc.example.com
  sharedoc config unset api-url   back to passing --api-url
  (a doc URL as <doc> also names its server)

Login (only on servers with login enabled; everything works without it):
  sharedoc login                  device-code login; the token goes to ~/.sharedoc/auth.json
  sharedoc list                   then shows your account's docs (--local: this machine's uploads)

Examples:
  npx sharedoc check report.md
  npx sharedoc upload report.md --json
  npx sharedoc upload ./site --title "Q3 plan" --expires 7d
  npx sharedoc upload report.pdf --json
  cat notes.md | npx sharedoc upload - --type md
  npx sharedoc comments list <doc> --json
  npx sharedoc comments reply <doc> <commentId> "Fixed in v2"
  npx sharedoc comments resolve <doc> <commentId>`,
  );

type Opts = GlobalOptions & Record<string, unknown>;

/** Wraps an action: merges global options, maps errors to exit codes / JSON. */
function run<A extends unknown[]>(fn: (...args: [...A, Opts]) => Promise<number>) {
  return async (...raw: unknown[]): Promise<void> => {
    const cmd = raw[raw.length - 1] as Command;
    const opts = cmd.optsWithGlobals() as Opts;
    const args = raw.slice(0, -2) as A;
    try {
      setAuthScope(opts);
      process.exitCode = await fn(...args, opts);
    } catch (err) {
      process.exitCode = reportError(err, !!opts.json);
    }
  };
}

program
  .command("upload")
  .description(
    "Upload a .html/.md file, a folder of pages (needs index.html or index.md), a .pdf (on its own: " +
      "the server converts it into a page) or stdin (-). " +
      "Re-uploading the same path updates the same doc (new version, comments re-anchored) unless --new.",
  )
  .argument("<path>", "file (.html, .md, .pdf), folder, or - for stdin")
  .addOption(
    new Option(
      "--type <type>",
      "content type for stdin (or a file with another extension); default: sniffed",
    ).choices(["html", "md"]),
  )
  .option("--title <title>", "document title (default: from the content)")
  .option("--description <text>", "short description")
  .option("--expires <duration>", "expire after e.g. 30m, 12h, 7d, 2w, or never (default never)")
  .option("--doc <id|url>", "update this doc instead of the one previously uploaded from this path")
  .option("--new", "always create a new doc, even if this path was uploaded before")
  .option(
    "--no-inline",
    "do not inline local images (<img src>, srcset, CSS url(), Markdown ![](…)) as data: URIs",
  )
  .option(
    "--folder <path>",
    "logged in: file the doc in this folder of your doc list (path or id, / = top level), or in a folder an editor " +
      "folder link opens (the link itself, or with --folder-link its id or a path starting with its name); in a shared " +
      "folder (editor role) a new doc is restricted unless --link or --password says otherwise, and stays yours",
  )
  .option(
    "--restricted",
    "logged in: only people you add with `sharedoc share` (and the edit link) can open it",
  )
  .option(
    "--link",
    "new doc in a shared folder: anyone with the doc's link can open it (instead of the default: only the folder's people)",
  )
  .action(run<[string]>((path, opts) => uploadCommand(path, opts)));

program
  .command("check")
  .description(
    "Dry-run: validate a file/folder/stdin against the publishing policy without publishing. Exit 1 when not ready.",
  )
  .argument("<path>", "file (.html, .md, .pdf), folder, or - for stdin")
  .addOption(new Option("--type <type>", "content type for stdin").choices(["html", "md"]))
  .option("--no-inline", "do not inline local images as data: URIs (as upload --no-inline)")
  .action(run<[string]>((path, opts) => checkCommand(path, opts)));

program
  .command("list")
  .description(
    "Logged in: your account's docs (role, owners, last activity, unread, open threads). " +
      "Otherwise: docs uploaded from this machine (local registry ~/.sharedoc/docs.json).",
  )
  .option("--folder <path>", "only docs directly in this folder (path or id, / = top level)")
  .option("--recent", "docs you opened recently that are not in My docs")
  .option("--local", "this machine's registry, even when logged in")
  .action(run<[]>((opts) => listCommand(opts)));

program
  .command("info")
  .description(
    "Show a doc's metadata: title, version, pages, protection, expiry; role, owners and link mode.",
  )
  .argument("<doc>", "doc id or URL")
  .action(run<[string]>((doc, opts) => infoCommand(doc, opts)));

program
  .command("download")
  .description(
    "Download the original sources of a doc into a folder (never overwrites: existing files get -2, -3 …).",
  )
  .argument("<doc>", "doc id or URL")
  .option("--out <dir>", "output directory (default ./<id>-v<version>/)")
  .option("--version <n>", "version to download (default latest)")
  .action(run<[string]>((doc, opts) => downloadCommand(doc, opts)));

program
  .command("protect")
  .description(
    "Set (--password <pw>) or remove (--remove) a doc's password. Needs the edit token (ownerless docs) or the owner role.",
  )
  .argument("<doc>", "doc id or URL")
  .option("--remove", "remove password protection")
  .action(run<[string]>((doc, opts) => protectCommand(doc, opts)));

program
  .command("expire")
  .description(
    "Change when a doc expires (30m, 12h, 7d, 2w or never). Needs the edit token (ownerless docs) or the owner role.",
  )
  .argument("<doc>", "doc id or URL")
  .argument("<duration>", "e.g. 7d or never")
  .action(run<[string, string]>((doc, duration, opts) => expireCommand(doc, duration, opts)));

program
  .command("delete")
  .description(
    "Delete a doc with all versions and comments. Asks for confirmation unless --yes (required when not a TTY).",
  )
  .argument("<doc>", "doc id or URL")
  .option("-y, --yes", "do not ask for confirmation")
  .action(run<[string]>((doc, opts) => deleteCommand(doc, opts)));

const comments = program.command("comments").description("Read and answer review comments.");

comments
  .command("list")
  .description("List comment threads (default: open only, for human and --json output alike).")
  .argument("<doc>", "doc id or URL")
  .addOption(
    new Option("--status <status>", "which threads").choices(["open", "resolved", "all"]).default("open"),
  )
  .option("--page <path>", "only threads anchored on this page (multi-page docs)")
  .action(run<[string]>((doc, opts) => commentsListCommand(doc, opts)));

comments
  .command("add")
  .description(
    "Add a comment: general, or anchored to a quote (--quote), an element (--selector) or an area of an element (--selector with --region). Body - reads stdin.",
  )
  .argument("<doc>", "doc id or URL")
  .argument("<body>", "comment text (Markdown-ish plain text), or - for stdin")
  .option("--quote <text>", "anchor to this exact text on the page (must be unique)")
  .option("--selector <css>", "anchor to the element matching this CSS selector (must match exactly one)")
  .option(
    "--region <x,y,w,h>",
    'with --selector: anchor to a rectangle of that element, in percent of its box (left, top, width, height; e.g. "10,20,50,30"; --selector body for the whole page)',
  )
  .option("--page <path>", "page the anchor is on (default: entry page)")
  .option("--as-human", "post as a human instead of an agent")
  .action(run<[string, string]>((doc, body, opts) => commentsAddCommand(doc, body, opts)));

comments
  .command("reply")
  .description("Reply to a comment thread. Body - reads stdin.")
  .argument("<doc>", "doc id or URL")
  .argument("<commentId>", "comment id (from comments list)")
  .argument("<body>", "reply text, or - for stdin")
  .option("--as-human", "post as a human instead of an agent")
  .action(run<[string, string, string]>((doc, id, body, opts) => commentsReplyCommand(doc, id, body, opts)));

comments
  .command("resolve")
  .description("Mark a thread resolved.")
  .argument("<doc>", "doc id or URL")
  .argument("<commentId>", "root comment id")
  .action(run<[string, string]>((doc, id, opts) => commentsResolveCommand(doc, id, true, opts)));

comments
  .command("reopen")
  .description("Reopen a resolved thread.")
  .argument("<doc>", "doc id or URL")
  .argument("<commentId>", "root comment id")
  .action(run<[string, string]>((doc, id, opts) => commentsResolveCommand(doc, id, false, opts)));

comments
  .command("react")
  .description("Toggle an emoji reaction on a comment.")
  .argument("<doc>", "doc id or URL")
  .argument("<commentId>", "comment id")
  .argument("<emoji>", "e.g. 👍 ✅ 🎉")
  .action(
    run<[string, string, string]>((doc, id, emoji, opts) => commentsReactCommand(doc, id, emoji, opts)),
  );

const webhooks = program
  .command("webhooks")
  .description(
    "Push comment events to a URL. Anyone who can open the doc may add webhooks and manage their own; " +
      "the edit token, editors and owners manage all.",
  );

webhooks
  .command("add")
  .description(
    "Register a webhook. Deliveries are JSON POSTs; with --secret they carry x-sharedoc-signature: sha256=<hmac>.",
  )
  .argument("<doc>", "doc id or URL")
  .argument("<url>", "https URL to POST events to")
  .option("--secret <secret>", "HMAC secret (min 8 chars)")
  .option(
    "--events <list>",
    "comma-separated: comment.created,comment.updated,comment.resolved,comment.reopened,comment.deleted,reaction.changed,doc.updated (default all)",
  )
  .action(run<[string, string]>((doc, url, opts) => webhooksAddCommand(doc, url, opts)));

webhooks
  .command("list")
  .description("List a doc's webhooks (all with the edit token or as editor/owner, else your own).")
  .argument("<doc>", "doc id or URL")
  .action(run<[string]>((doc, opts) => webhooksListCommand(doc, opts)));

webhooks
  .command("remove")
  .description("Remove a webhook.")
  .argument("<doc>", "doc id or URL")
  .argument("<id>", "webhook id")
  .action(run<[string, string]>((doc, id, opts) => webhooksRemoveCommand(doc, id, opts)));

// ─── accounts (servers with login enabled) ───

program
  .command("login")
  .description(
    "Log in with the device-code flow: open the printed URL, enter the code, approve. The token is saved to " +
      "~/.sharedoc/auth.json for this API URL only. --json prints JSON Lines: a pending event, then the result.",
  )
  .option("--name <device>", "name of this login on your account page (default: this machine's hostname)")
  .action(run<[]>((opts) => loginCommand(opts)));

program
  .command("logout")
  .description("Revoke this API URL's login token on the server and remove it from ~/.sharedoc/auth.json.")
  .action(run<[]>((opts) => logoutCommand(opts)));

program
  .command("whoami")
  .description("Show the account you are logged in as at the API URL (exit 1 when not logged in).")
  .action(run<[]>((opts) => whoamiCommand(opts)));

const tokens = program
  .command("tokens")
  .description(
    "Personal API tokens (sdp_…) for agents and CI: send as Authorization: Bearer or SHAREDOC_TOKEN.",
  );

tokens
  .command("create")
  .description("Create an API token; it is printed once.")
  .argument("<name>", "what the token is for, e.g. ci")
  .option("--expires <duration>", "e.g. 30d, 90d, 2w, or never (default never)")
  .action(run<[string]>((name, opts) => tokensCreateCommand(name, opts)));

tokens
  .command("list")
  .description("List your web sessions, CLI logins and API tokens.")
  .action(run<[]>((opts) => tokensListCommand(opts)));

tokens
  .command("revoke")
  .description("Revoke a session, CLI login or API token by id.")
  .argument("<id>", "token id (from tokens list)")
  .action(run<[string]>((id, opts) => tokensRevokeCommand(id, opts)));

const folders = program
  .command("folders")
  .description(
    "Folders for your doc list, named by path (clients/acme) or id. Private until shared with `folders share`: " +
      "then everyone with a role there sees the same docs and subfolders (viewer: read and comment; editor: also " +
      "edit, upload, create and rename subfolders, move within it; owner: also share, links, move out, delete).",
  );

folders
  .command("list")
  .description("Show your folder tree.")
  .action(run<[]>((opts) => foldersListCommand(opts)));

folders
  .command("create")
  .description(
    "Create a folder (missing parent folders are created too). With --folder-link (an editor link, logged in): " +
      "also inside the linked folder, by a path starting with its name or id.",
  )
  .argument("<path>", "e.g. clients/acme")
  .action(run<[string]>((path, opts) => foldersCreateCommand(path, opts)));

folders
  .command("rename")
  .description("Rename a folder (in a shared folder: its owners, or editors of its parent).")
  .argument("<path>", "folder path or id")
  .argument("<name>", "new name (one path segment)")
  .action(run<[string, string]>((path, name, opts) => foldersRenameCommand(path, name, opts)));

folders
  .command("move")
  .description(
    "Move a folder into another one (/ = top level). Within a shared folder: editors; out of it: owners.",
  )
  .argument("<path>", "folder path or id")
  .argument("<parent>", "new parent folder path or id, or /")
  .action(run<[string, string]>((path, parent, opts) => foldersMoveCommand(path, parent, opts)));

folders
  .command("delete")
  .description(
    "Delete a folder; its docs and subfolders move to its parent. Shared folders: owners only; deleting a shared " +
      "folder's top folder removes it and its subfolders for everyone (the docs stay with their owners).",
  )
  .argument("<path>", "folder path or id")
  .action(run<[string]>((path, opts) => foldersDeleteCommand(path, opts)));

folders
  .command("share")
  .description(
    "People with a role on a folder (inherited by its subfolders). Actions: list | add <email|user-id> [--role] | " +
      "remove <email|user-id> | leave. add by email grants an account with that verified email, else creates a " +
      "pending invite; add by user id changes a member's role. Owners add, change and remove; anyone may leave.",
  )
  .argument("<folder>", "folder path in your doc list, or a folder id")
  .addArgument(new Argument("<action>", "what to do").choices(FOLDER_SHARE_ACTIONS))

  .argument("[target]", "email or user id (add, remove)")
  .addOption(
    new Option("--role <role>", "role for add (default viewer)").choices(["viewer", "editor", "owner"]),
  )
  .action(
    run<[string, FolderShareAction, string | undefined]>((folder, action, target, opts) =>
      folderShareCommand(folder, action, target, opts),
    ),
  );

folders
  .command("links")
  .description(
    "A shared folder's links (owners): one viewer and one editor link, opening the folder and every subfolder " +
      "without login. create (keeps an existing one), rotate (a new link; the old one stops working), revoke.",
  )
  .argument("<folder>", "folder path or id")
  .addArgument(new Argument("[action]", "what to do").choices(FOLDER_LINK_ACTIONS).default("list"))
  .addOption(
    new Option("--role <role>", "viewer or editor (create, rotate, revoke)").choices(["viewer", "editor"]),
  )
  .action(
    run<[string, FolderLinkAction]>((folder, action, opts) => folderLinksCommand(folder, action, opts)),
  );

folders
  .command("open")
  .description(
    "A folder's subfolders and docs: a folder of yours (path or id), or a folder link (…/f/<id>#sdf_…, no login needed); " +
      "with --folder-link also its subfolders (id, or a path starting with the linked folder's name).",
  )
  .argument("<folder>", "folder path or id, or a folder link URL")
  .action(run<[string]>((folder, opts) => folderOpenCommand(folder, opts)));

folders
  .command("unfile")
  .description("Take a doc out of a shared folder (owners of the folder); the doc itself is not deleted.")
  .argument("<folder>", "folder path or id")
  .argument("<doc>", "doc id or URL")
  .action(run<[string, string]>((folder, doc, opts) => folderUnfileCommand(folder, doc, opts)));

program
  .command("move")
  .description(
    "File a doc in a folder (/ = top level). Within a shared folder: editors (also logged-in editor link holders, " +
      "with --folder-link). Out of a shared folder: owners of that folder only; for anyone else a personal folder or / " +
      "files it in their own doc list and it stays in the shared folder.",
  )
  .argument("<doc>", "doc id or URL")
  .argument("<folder>", "folder path or id, a folder link, or /")
  .option(
    "--from <folder>",
    "the shared folder it moves out of (owners of it; needed when it is filed in several)",
  )
  .action(run<[string, string]>((doc, folder, opts) => moveCommand(doc, folder, opts)));

program
  .command("share")
  .description(
    "People with access to a doc (logged in). Actions: list | add <email|user-id> [--role] | remove <email|user-id> | " +
      "mode link|restricted | requests | approve <email|user-id> [--role] | decline <email|user-id>. " +
      "An email selects only a verified, unambiguous match; user ids are shown by list and requests. Granting needs the owner role.",
  )
  .argument("<doc>", "doc id or URL")
  .addArgument(new Argument("<action>", "what to do").choices(SHARE_ACTIONS))
  .argument("[target]", "email or user id (add, remove, approve, decline) or link|restricted (mode)")
  .addOption(
    new Option("--role <role>", "role for add / approve (default viewer)").choices([
      "viewer",
      "editor",
      "owner",
    ]),
  )
  .action(
    run<[string, ShareAction, string | undefined]>((doc, action, target, opts) =>
      shareCommand(doc, action, target, opts),
    ),
  );

program
  .command("import")
  .description(
    "Add the docs this machine holds edit tokens for (~/.sharedoc/docs.json, this API URL) to your account.",
  )
  .action(run<[]>((opts) => importCommand(opts)));

const config = program.command("config").description("Local settings in ~/.sharedoc/config.json.");

config
  .command("set")
  .description("Set name or api-url (the server every command uses unless --api-url is given).")
  .addArgument(new Argument("<key>", "name | api-url").choices(["name", "api-url"]))
  .argument("<value>", "value")
  .action(run<[string, string]>((key, value, opts) => configSetCommand(key, value, opts)));

config
  .command("unset")
  .description("Remove name or api-url from config.json (without api-url, commands need --api-url).")
  .addArgument(new Argument("<key>", "name | api-url").choices(["name", "api-url"]))
  .action(run<[string]>((key, opts) => configUnsetCommand(key, opts)));

config
  .command("get")
  .description("Show the effective name and api-url (or one key; an unset api-url exits 1).")
  .argument("[key]", "name | api-url")
  .action(run<[string | undefined]>((key, opts) => configGetCommand(key, opts)));

const first = process.argv[2];
try {
  if (first === "-v" || first === "--version") process.stdout.write(VERSION + "\n");
  else await program.parseAsync(process.argv);
} catch (err) {
  if (err instanceof CommanderError) {
    // --help / --version style exits (exit code 0) and plain help output are not errors.
    if (err.exitCode === 0) process.exitCode = 0;
    else if (wantsJson) {
      const message =
        err.code === "commander.help"
          ? "missing command (run with --help for usage)"
          : err.message.replace(/^error: /, "");
      printJson({ ok: false, status: 0, error: "invalid-usage", message });
      process.exitCode = 1;
    } else process.exitCode = err.exitCode;
  } else {
    process.exitCode = reportError(err, wantsJson);
  }
}
