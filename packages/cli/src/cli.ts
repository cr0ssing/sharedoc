/**
 * sharedoc — agent-first CLI. Upload HTML/Markdown, get a share link, read and answer review comments.
 * Every command supports --json (machine-readable receipts on stdout, errors as {ok:false,…}).
 */
import { Argument, Command, CommanderError, Option } from "commander";
import { VERSION, type GlobalOptions } from "./api.ts";
import {
  commentsAddCommand,
  commentsListCommand,
  commentsReactCommand,
  commentsReplyCommand,
  commentsResolveCommand,
  configGetCommand,
  configSetCommand,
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
import { printJson, reportError } from "./output.ts";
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
    "sharedoc API base URL (env SHAREDOC_API_URL; default from config, else http://localhost:4747)",
  )
  .option("--json", "machine-readable JSON on stdout (errors too, as {ok:false,…})")
  .option(
    "--name <name>",
    "your display name on comments (env SHAREDOC_NAME; default from config, else Agent)",
  )
  .option(
    "--password <password>",
    "password of a protected doc (env SHAREDOC_PASSWORD); on upload/protect: the password to set",
  )
  .option(
    "--edit-token <token>",
    "edit token for owner actions on docs not in ~/.sharedoc/docs.json (env SHAREDOC_EDIT_TOKEN)",
  )
  .configureHelp({ showGlobalOptions: true, sortSubcommands: false })
  .showHelpAfterError("(run with --help for usage)")
  .addHelpText(
    "after",
    `
Version:
  sharedoc --version   print the CLI version (only as the first argument; \`download --version <n>\` picks a doc version)

Environment:
  SHAREDOC_API_URL     API base URL (precedence: --api-url > env > ~/.sharedoc/config.json > default)
  SHAREDOC_PASSWORD    access password for protected docs
  SHAREDOC_NAME        display name for comments
  SHAREDOC_EDIT_TOKEN  edit token for owner actions
  SHAREDOC_HOME        state directory (default ~/.sharedoc)

Examples:
  npx sharedoc check report.md
  npx sharedoc upload report.md --json
  npx sharedoc upload ./site --title "Q3 plan" --expires 7d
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
      process.exitCode = await fn(...args, opts);
    } catch (err) {
      process.exitCode = reportError(err, !!opts.json);
    }
  };
}

program
  .command("upload")
  .description(
    "Upload a .html/.md file, a folder of pages (needs index.html or index.md) or stdin (-). " +
      "Re-uploading the same path updates the same doc (new version, comments re-anchored) unless --new.",
  )
  .argument("<path>", "file, folder, or - for stdin")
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
  .action(run<[string]>((path, opts) => uploadCommand(path, opts)));

program
  .command("check")
  .description(
    "Dry-run: validate a file/folder/stdin against the publishing policy without publishing. Exit 1 when not ready.",
  )
  .argument("<path>", "file, folder, or - for stdin")
  .addOption(new Option("--type <type>", "content type for stdin").choices(["html", "md"]))
  .option("--no-inline", "do not inline local images as data: URIs (as upload --no-inline)")
  .action(run<[string]>((path, opts) => checkCommand(path, opts)));

program
  .command("list")
  .description("Docs uploaded from this machine (local registry ~/.sharedoc/docs.json).")
  .action(run<[]>((opts) => listCommand(opts)));

program
  .command("info")
  .description("Show a doc's metadata: title, version, pages, protection, expiry.")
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
  .description("Set (--password <pw>) or remove (--remove) a doc's password. Needs the edit token.")
  .argument("<doc>", "doc id or URL")
  .option("--remove", "remove password protection")
  .action(run<[string]>((doc, opts) => protectCommand(doc, opts)));

program
  .command("expire")
  .description("Change when a doc expires (30m, 12h, 7d, 2w or never). Needs the edit token.")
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
    "Add a comment: general, or anchored to a quote (--quote) or an element (--selector). Body - reads stdin.",
  )
  .argument("<doc>", "doc id or URL")
  .argument("<body>", "comment text (Markdown-ish plain text), or - for stdin")
  .option("--quote <text>", "anchor to this exact text on the page (must be unique)")
  .option("--selector <css>", "anchor to the element matching this CSS selector")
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
  .description("Push comment events to a URL (needs the edit token).");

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
  .description("List a doc's webhooks.")
  .argument("<doc>", "doc id or URL")
  .action(run<[string]>((doc, opts) => webhooksListCommand(doc, opts)));

webhooks
  .command("remove")
  .description("Remove a webhook.")
  .argument("<doc>", "doc id or URL")
  .argument("<id>", "webhook id")
  .action(run<[string, string]>((doc, id, opts) => webhooksRemoveCommand(doc, id, opts)));

const config = program.command("config").description("Local settings in ~/.sharedoc/config.json.");

config
  .command("set")
  .description("Set name or api-url.")
  .addArgument(new Argument("<key>", "name | api-url").choices(["name", "api-url"]))
  .argument("<value>", "value")
  .action(run<[string, string]>((key, value, opts) => configSetCommand(key, value, opts)));

config
  .command("get")
  .description("Show the effective name and api-url (or one key).")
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
