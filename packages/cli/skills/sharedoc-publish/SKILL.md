---
name: sharedoc-publish
description: Publish an HTML or Markdown write-up (report, plan, design doc, prototype, multi-page folder) or a PDF as a private share link with sharedoc, and update it in place later. Use when the user asks to share, publish, host or send a link to a document you wrote, or to "put it on sharedoc".
---

# Publishing a document with sharedoc

`sharedoc` turns a `.html` / `.md` file (or a folder of them), or a `.pdf`, into an unguessable link
(`https://<host>/d/<id>`) where humans and agents can read it and leave anchored comments.
Run it with `npx sharedoc …` (Node 22+). Every command takes `--json`; use it and parse stdout.

## Workflow

1. **Write the document** to a file. Markdown (`.md`) is fine for prose; use `.html` for
   anything that needs layout, charts or interactivity. For several pages, use a folder with an
   `index.html` or `index.md` at its top level (relative links between pages work).
2. **Check it** (dry run, publishes nothing):
   ```sh
   npx sharedoc check report.html --json
   ```
   `{"ok":true,…}` → ready. `{"ok":false,"issues":[{path,line,code,message}]}` → fix every
   issue in the source and check again. Exit code is 1 when not ready. Also read `warnings`
   (images that could not be inlined, see below) and fix them if the images matter.
3. **Upload**:
   ```sh
   npx sharedoc upload report.html --json
   ```
   Only when the JSON has `"ok": true`, give the user the `url`. If `ok` is `false` (exit 1),
   read `error`, `message`, `issues` and `hint`, fix, and retry. Never invent a link.
4. **Report**: share `url` (the read-only viewer, where people comment). `rawUrl` is the bare HTML.
   Mention the password if you set one. Also give the user `editUrl`, clearly labelled as the
   private edit link: on a doc uploaded without login it grants owner rights (new versions, password,
   expiry, delete) in the browser and from the CLI, so it is for the user and co-owners only — never
   post it where reviewers see it. On a doc uploaded while logged in (`"owned":true`) it grants editor
   rights only (new versions, title, description); password, expiry and delete need the owner's login.
   Do not paste the raw `editToken`; it is already saved to `~/.sharedoc/docs.json`.

## PDFs

`npx sharedoc check report.pdf --json` / `npx sharedoc upload report.pdf --json` work the same way. The
server converts the PDF into one page (each PDF page as a picture with its real text over it), so
people comment on selected text, regions and drawings as on any document; re-uploading the same path
(or `--doc`, also with a differently named file) makes a new version and re-anchors the comments. A PDF is always uploaded on its own (not
with other files, not in a folder; folder uploads skip `.pdf` files). Up to 20 MB and 100 pages; a
password-protected PDF is refused (`pdf-encrypted`): upload an unlocked copy. Scanned PDFs without a
text layer work, but only regions and drawings can be commented (there is no text to quote).
`download <doc>` returns the original PDF. Codes about the file (do not retry): `pdf-invalid`,
`pdf-encrypted`, `pdf-too-many-pages`, `pdf-too-large`, `pdf-too-complex`, `pdf-crashed`, `pdf-mixed`;
worth a retry in a minute: `busy`, `pdf-timeout` and `pdf-unavailable` (HTTP 503), `rate-limited` (429).

## Updating

Re-run the same command on the same path: `npx sharedoc upload report.html --json`.
It updates the same link as a new version (`"action":"updated"`, or `"unchanged"` if the
content is identical) and re-anchors existing comments (`"comments":{"anchored":n,"outdated":m}`).
`--password` / `--expires` / `--title` on an update are applied atomically with the new version
(also when the content is unchanged), so the new version is never public before it is protected.
The receipt's `updateCommand` is the exact command to use. Other cases:

- From stdin: `cat out.md | npx sharedoc upload - --doc <id> --json`.
- Another machine: pass the edit link as the doc — `npx sharedoc upload report.html --doc '<editUrl>' --json`
  (quote it: it contains `#`). The token is then remembered for that path. Alternatives:
  `--edit-token <sde_…>` or `SHAREDOC_EDIT_TOKEN` (only sent to the API URL set by `SHAREDOC_API_URL` /
  config, never to `--api-url` or a doc URL on another server).
- Force a separate, new link: `--new`.

## Options

| Flag                               | Meaning                                                                                                                                                                                                                   |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--title "…"`, `--description "…"` | Metadata (title defaults to the page's `<title>` / first heading)                                                                                                                                                         |
| `--password <pw>`                  | Require a password to view (also later: `npx sharedoc protect <doc> --password <pw>` / `--remove`)                                                                                                                        |
| `--expires 7d`                     | Auto-delete after `30m`, `12h`, `7d`, `2w`, or `never` (later: `npx sharedoc expire <doc> 7d`)                                                                                                                            |
| `--type html\|md`                  | Content type for stdin (default: sniffed: starts with `<` → HTML)                                                                                                                                                         |
| `--no-inline`                      | Upload pages as written, without inlining local images (see below)                                                                                                                                                        |
| `--api-url <url>`                  | Server. Required unless set once with `npx sharedoc config set api-url <url>` or env `SHAREDOC_API_URL` (else error `missing-api-url`). Use the final URL: redirects are not followed (error `redirect` names the target) |

## Content rules (the server enforces these)

- Allowed: inline `<script>` and event handlers, inline `<style>`, `https` stylesheets/icons via
  `<link>`, images by URL or `data:` URI, Markdown (GFM tables, task lists, code blocks).
- Rejected: external scripts (`<script src>`), `<form>`, `<iframe>`, `<embed>`, `<object>`,
  `javascript:` URLs, `<meta http-equiv="refresh">`, `<base>`.
- Raw HTML inside Markdown is sanitised. Pages run in a sandbox without access to the viewer's cookies.
- Pages are served with a Content-Security-Policy that blocks remote scripts and all network requests
  (`connect-src 'none'`): inline scripts work, but `fetch`/XHR/WebSocket and remote `import`s do not.
  Embed the data a page needs (inline JSON, `data:` URIs) instead of loading it at runtime.
- Limits: 4 MB total, 50 pages (a PDF: 20 MB, 100 pages). Only `.html/.htm/.md/.markdown` files are
  uploaded from a folder (dotfiles and `node_modules` are skipped).

## Images

Local images just work: `upload` and `check` inline images that a file or folder references by a
relative path (`<img src="img/chart.png">`, `srcset`, CSS `url(…)`, `<link rel="icon">`, Markdown
`![chart](img/chart.png)`) as `data:` URIs. Keep images next to the document (in its folder or a
subfolder, not in a dot-folder or `node_modules`): references are resolved and checked to stay
inside that folder; `../` is fine as long as the path stays inside it, but references that leave it
(through `../` or a symlink) are not inlined. Use `/` in paths (in CSS a `\` is an
escape character). Supported: png, jpg, gif,
webp, avif, svg, ico, up to 2 MB each; the 4 MB total limit counts the inlined size (~1.33× the
files). The JSON result lists `inlined.assets` and `warnings` (`asset-missing`,
`asset-outside-root`, `asset-excluded`, `asset-unsupported-type`, `asset-too-large`, `asset-unreadable`; the page is still uploaded with
those references unchanged, so they show as broken images). Stdin is not inlined; `https://` image
URLs are left as they are. In Markdown, only images the sanitised render shows are inlined (the CLI
checks with the renderer it bundles, the same code as the server's): images in code blocks or in raw
HTML the server drops are never touched; warnings beyond the first 100 are only counted. If the total gets too large
(`too-large`), shrink/compress images (e.g. JPEG/WebP) or reference each one fewer times.

## Servers with login (optional)

Some servers offer accounts. Without login everything above works as described. When the user wants
uploads owned by their account (doc list, folders, sharing with named people):

1. `npx sharedoc login --json` prints JSON Lines. The first line is
   `{"status":"pending","verificationUrl","verificationUrlComplete","userCode",…}`: show the user the URL
   and code and ask them to approve in their browser. The command waits and ends with
   `{"status":"approved","user",…}` (or `ok:false` with `denied` / `expired`). Run it in the background
   if you cannot read output while it waits. `login-disabled` means the server has no login: carry on
   without. In CI, use an API token instead: `SHAREDOC_TOKEN=sdp_…` (created with
   `npx sharedoc tokens create <name>`) together with `SHAREDOC_API_URL` for that server: the token is
   never sent to an `--api-url` override.
2. Uploads are then owned by the account (`"owned":true,"role":"owner"` in the receipt). The edit link of
   an owned doc grants **editor** rights only; describe it that way. Owners change password, expiry and
   sharing through the login, without the edit link.
3. `--folder clients/acme` files the doc in the user's doc list (create folders with
   `npx sharedoc folders create <path>`); `--restricted` makes it open only for people added with
   `npx sharedoc share <doc> add <email> [--role viewer|editor|owner]`. Only do that when asked.
4. `npx sharedoc import` adds the docs this machine uploaded earlier to the account.
5. A shared folder's link (`…/f/<id>#sdf_…`, a secret: never repeat it in output) opens its docs with
   `--folder-link <link>`: read and comment, with an editor link also `upload --doc <id>`, no login
   needed. Uploading into it (`--folder <link>`, or `--folder-link <link> --folder <linked folder>/<sub>`)
   and organising need a login; new docs there are restricted by default and owned by you.

`login-required` on upload means this server only accepts uploads from logged-in users: ask the user to
log in (step 1). The token is stored per server in `~/.sharedoc/auth.json` and never sent elsewhere.

## Other commands

`npx sharedoc list --json` (docs uploaded from this machine; when logged in: the account's doc list with
role, owners, last activity, unread and open threads, `--local` for this machine's), `info <doc>`,
`download <doc> [--out dir]`, `delete <doc> --yes`, `move <doc> <folder|/>`, `folders share <path> list|add <email> [--role]|remove <email>|leave` (people with a role on a folder and its subfolders; a shared folder's docs are common to its members), `folders links <path> create --role viewer|editor` (owners: a link that opens the folder without login; give it only to the user), `folders open <path|link>`, `upload <file> --folder <shared folder>` (restricted by default there, `--link` for anyone with the doc's link), `whoami`, `logout`. `<doc>` is an id or any doc URL. For reading and answering comments, see the
`sharedoc-review` skill.
