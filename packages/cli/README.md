# sharedoc

Agent-first CLI for **sharedoc**: upload an HTML or Markdown document (or a folder of pages) or a PDF,
get an unguessable share link, and read / answer the anchored comments humans and agents leave on it.
JSON receipts on every command, a `check` dry run before `upload`, and agent skills in `skills/`.

```sh
npx sharedoc check report.md
npx sharedoc upload report.md --json          # → {"ok":true,"url":"https://…/d/k3x9…", …}
npx sharedoc upload paper.pdf --json           # a PDF: converted by the server, commented like a page
npx sharedoc comments list <doc> --json        # open threads
npx sharedoc comments reply <doc> <commentId> "Fixed in v2"
npx sharedoc comments resolve <doc> <commentId>
```

Requires Node 22+. Until the npm release, the CLI is published to GitHub Packages as
`@cr0ssing/sharedoc-cli` (the command is still `sharedoc`). GitHub Packages needs a token even to
install, a classic personal access token with `read:packages`:

```sh
echo "@cr0ssing:registry=https://npm.pkg.github.com" >> ~/.npmrc
echo "//npm.pkg.github.com/:_authToken=<token>" >> ~/.npmrc
npx @cr0ssing/sharedoc-cli --help      # or: npm i -g @cr0ssing/sharedoc-cli && sharedoc --help
```

There is no default server: pass `--api-url <url>` to each command, or set it once for every command
with `sharedoc config set api-url <url>` (or `SHAREDOC_API_URL`), after which `--api-url` is optional.
`sharedoc config unset api-url` removes the setting again. A full doc URL as `<doc>` names its own
server, so it works without either.

> **MCP instead of the CLI:** AI apps that speak MCP can connect to the server directly
> (`<server>/mcp`, or `<server>/mcp/account` to log in through the browser) and get the same operations
> as tools. See "MCP server" in the [main README](../../README.md#mcp-server).

## Agent skills

`skills/sharedoc-publish/SKILL.md` (check → upload → share the link → update) and
`skills/sharedoc-review/SKILL.md` (list comments → fix → re-upload → reply → resolve, webhooks).
Copy them into your agent's skills directory, e.g.
`cp -r node_modules/sharedoc/skills/* ~/.claude/skills/`.

## Commands

`<doc>` is a doc id or any doc URL (`…/d/<id>`, `…/d/<id>/raw/…`). When you pass a full URL and no
`--api-url`, the URL's origin is used as the API base.

| Command                                                                                                                              | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `upload <file\|folder\|->`                                                                                                           | Create a doc, or a new version of the doc previously uploaded from the same path (`--new` forces a new doc). A `.pdf` is uploaded on its own (base64) and converted by the server into one page (see PDFs). Flags: `--type html\|md` (stdin; default sniffed: starts with `<` → HTML), `--title`, `--description`, `--password <pw>`, `--expires 30m\|12h\|7d\|2w\|never`, `--doc <id\|url>` (update that doc), `--no-inline` (do not inline local images), `--json`. Logged in: `--folder <path>` (file it in your doc list), `--restricted` (only people you add can open it)                                                                                                                                   |
| `check <file\|folder\|->`                                                                                                            | Dry-run policy validation (after inlining local images, as `upload` does; `--no-inline` to skip); prints `Ready.` / `Not ready.` + issues; exit 1 when not ready                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `list [--folder <path>] [--recent] [--local]`                                                                                        | Logged in: your account's doc list (My docs, or `--recent`), with role, owners, link mode, last activity, unread, open threads; `--folder` = docs directly in that folder (`/` = top level). Not logged in, or `--local`: docs uploaded from this machine (local registry; no edit tokens printed)                                                                                                                                                                                                                                                                                                                                                                                                                |
| `info <doc>`                                                                                                                         | Title, URL, version history, pages, protection, expiry; your role, the owners and the link mode (servers with login), else whether you are the owner                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `download <doc> [--out dir] [--version n]`                                                                                           | Original sources (a PDF as its original file) into `./<id>-v<n>/`; never overwrites (`index-2.md`, …), never writes through symlinks or outside the output folder                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `protect <doc> --password <pw>` / `--remove`                                                                                         | Set or remove the view password (owner: the edit token of an ownerless doc, or the owner role)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `expire <doc> <7d\|never>`                                                                                                           | Change the expiry (owner, as above)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `delete <doc> [--yes]`                                                                                                               | Delete the doc, all versions and comments (owner, as above). Asks to confirm; non-interactive shells need `--yes`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `comments list <doc> [--status open\|resolved\|all] [--page path]`                                                                   | Thread view, or `CommentListResponse` with `--json`. **Default status: `open`** (human and JSON)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `comments add <doc> <body\|->`                                                                                                       | General comment, or anchored with `--quote "exact text"` / `--selector "css"` (`--region "x,y,w,h"`: an area of that element, in percent of its box), `--page path`. `--as-human` posts as a human                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `comments reply <doc> <commentId> <body\|->`                                                                                         | Reply to a thread                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `comments resolve\|reopen <doc> <commentId>`                                                                                         | Resolve / reopen a thread                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `comments react <doc> <commentId> <emoji>`                                                                                           | Toggle a reaction                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `webhooks add <doc> <url> [--secret s] [--events a,b]`                                                                               | Push events to a URL (anyone who can open the doc; see Webhooks). Events: `comment.created`, `comment.updated`, `comment.resolved`, `comment.reopened`, `comment.deleted`, `reaction.changed`, `doc.updated`. Private/loopback URLs (e.g. `http://localhost:…`) are rejected unless the server runs with `ALLOW_PRIVATE_WEBHOOKS=true`                                                                                                                                                                                                                                                                                                                                                                            |
| `webhooks list <doc>` / `webhooks remove <doc> <id>`                                                                                 | All webhooks with the edit token or as editor/owner; otherwise the ones you created                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `login [--name <device>]` / `logout` / `whoami`                                                                                      | Log in (device code), revoke and forget the login, show the account (see Accounts)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `tokens create <name> [--expires 90d]` / `tokens list` / `tokens revoke <id>`                                                        | Personal API tokens (`sdp_…`) for agents and CI, shown once                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `folders list\|create <path>\|rename <path> <name>\|move <path> <parent>\|delete <path>`                                             | Folders of your doc list (private until shared); paths like `clients/acme`, `/` = top level. `create` adds missing parents; `delete` moves content to the parent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `folders share <path\|folder-id> list\|add <email\|user-id> [--role]\|remove <email\|user-id>\|leave`                                | People with a role on a folder, inherited by its subfolders. `add` by email grants an account with that verified email at once, else creates a pending invite (applies at their first login; no mail is sent); `add` by user id changes a member's role. `remove` takes a role stored on this folder or an invite. Owners add, change and remove; anyone may `leave`; a shared folder keeps an owner. Shared folders are common to their members: viewers read and comment, editors also edit, upload, create/rename subfolders and move things within, owners also share, manage links, move things out and delete. Folders shared with you are at the top level of your tree (name them by id when names clash) |
| `folders links <path\|id> [list\|create\|rotate\|revoke] [--role viewer\|editor]`                                                    | A shared folder's links (owners): open the folder and every subfolder without login. `rotate` replaces a link (the old one stops working), `revoke` ends it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `folders open <path\|id\|folder link>` / `folders unfile <path\|id> <doc>`                                                           | A folder's subfolders and docs (a folder link works without login; with `--folder-link` also its subfolders, by id or a path starting with the linked folder's name); take a doc out of a shared folder (owners)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `move <doc> <folder\|/> [--from <folder>]`                                                                                           | File a doc in a folder (path, id or folder link). Within a shared folder: editors (logged-in editor link holders too, with `--folder-link`). Out of a shared folder: owners of that folder only; for anyone else a personal folder or `/` files it in their own doc list and it stays in the shared folder (`movedOut: false`, `stillIn`). `--from` always means moving out                                                                                                                                                                                                                                                                                                                                       |
| `share <doc> list\|add <email> [--role]\|remove <email>\|mode link\|restricted\|requests\|approve <email> [--role]\|decline <email>` | Who has access (owner role to change it). `--role viewer\|editor\|owner`, default `viewer`. Wherever an email is taken, a user id (shown by `list` / `requests`) selects exactly one person; see Accounts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `import`                                                                                                                             | Add the docs this machine holds edit tokens for (this API URL) to your account                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `config set name\|api-url <value>`, `config unset <key>`, `config get [key]`                                                         | Local settings                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

Global options (any command): `--api-url <url>`, `--json`, `--name <name>`, `--password <pw>`,
`--edit-token <token>`. `sharedoc --version` prints the CLI version.

`<doc>` is a doc id or any doc URL. An **edit link** (`…/d/<id>/edit#sde_…`, from the upload receipt or
the viewer's Share menu) also carries the edit token, so it works for owner actions on any machine:
`sharedoc upload report.md --doc '<edit link>'` (quote it — `#` starts a shell comment). Token
precedence: `--edit-token` > edit link > `SHAREDOC_EDIT_TOKEN` > `~/.sharedoc/docs.json`. A link's token
is only ever sent to that link's server (a different `--api-url` is refused). `SHAREDOC_EDIT_TOKEN` is
only sent to the API URL configured by `SHAREDOC_API_URL` (else config), never to an
`--api-url` override or to a doc URL on another server; pass `--edit-token` for those. On a doc with an
owner the edit token has editor rights only (new versions, title, description); password, expiry and
delete then need an owner's login. Like the token itself, the
edit link ends up in shell history when typed as an argument and in captured output of `upload`.

### PDFs

`upload paper.pdf` / `check paper.pdf` send the PDF base64-encoded as the only file of the doc (a PDF
cannot be combined with other files; folder uploads skip `.pdf` files). The server converts it into
one page: every PDF page as a picture (`#page-1`, `#page-2`, …) with the PDF's real text over it, so
`comments add --quote` matches the PDF's text and `--selector "#page-2" --region "x,y,w,h"` marks an
area of a page. Re-uploading makes a new version and re-anchors comments; the page stays `paper.pdf`
whatever the new file is called (`--doc <id>` with `final.pdf` keeps the comments), regions and
drawings keep their place on their page. Limits: 20 MB, 100 pages; password-protected PDFs are refused
(`pdf-encrypted`), scanned PDFs without text work for regions and drawings only. A PDF upload waits up
to 300 s; `busy`, `pdf-timeout` and `pdf-unavailable` (503) and `rate-limited` (429) are worth a retry
later. The others are about the file: `pdf-too-large` and `pdf-too-many-pages` (413), `pdf-invalid`,
`pdf-encrypted`, `pdf-too-complex`, `pdf-crashed` and `pdf-mixed` (422). Where a server requires a login to
upload, `check` needs it for a PDF too. `download` writes the original under its uploaded name.

### Accounts (optional login)

Servers can offer login (the operator configures OIDC / OAuth2 providers). Without login the CLI
behaves exactly as without accounts; on servers without login, account commands answer
`login-disabled`. Logging in adds an account doc list with folders, owned docs, roles and sharing
with named people.

```sh
$ sharedoc login
Open https://docs.example.org/activate and enter the code  WDJB-MJHT
(or open https://docs.example.org/activate?code=WDJB-MJHT)
Waiting for approval… logged in as Robin Lamberti <robin@example.org>. Token saved to ~/.sharedoc/auth.json
3 docs uploaded from this machine can be added to your account: sharedoc import
```

- `login` polls at the interval the server asks for until you approve or deny in a browser (any
  device), the code expires (10 min), or you press Ctrl-C (exit 130). `--name` names the login on your
  account page (default: the hostname). `login --json` prints **JSON Lines**: first
  `{"ok":true,"status":"pending","verificationUrl","verificationUrlComplete","userCode","expiresIn",…}`
  (show it to the user), then `{"ok":true,"status":"approved","user",…,"importable":n}` or an
  `{"ok":false,"error":"denied"|"expired"|"cancelled",…}` line. The token is never printed.
- `~/.sharedoc/auth.json` (mode 0600, written atomically under `auth.json.lock`) holds one entry per
  API URL: `{apiUrl, token, user: {id, name, email}}`. A token is only ever sent, as
  `Authorization: Bearer …`, to the API URL it was issued for — never to the origin of a doc URL on
  another server, never across redirects. `logout` revokes it on the server and removes the entry;
  `whoami` shows who you are.
- `SHAREDOC_TOKEN` (a login or API token) overrides the file, for the configured API URL only:
  `SHAREDOC_API_URL`, else config. It is never sent to an `--api-url` override or to a doc
  URL on another server; those use the login saved for that URL, if any. In CI set `SHAREDOC_API_URL`
  together with `SHAREDOC_TOKEN`. Use `sharedoc tokens create ci --expires 90d` for CI.
- With `--password` / `SHAREDOC_PASSWORD` and a login, a command first tries the login's role and only
  exchanges the password when the server reports a password lock (a restricted doc has no password).
- A token that was revoked or expired fails with `invalid-token` naming where it came from; run
  `sharedoc login` again (or `logout` to continue without login).
- **Owned docs**: uploads while logged in are owned by your account. The edit link of an owned doc
  grants **editor rights** (new versions, title, description; it also opens a restricted doc); password,
  expiry, delete, link mode and sharing need the owner role, which the CLI carries through the login
  without an edit token. Docs uploaded anonymously stay ownerless; re-upload with `--new` while logged
  in to get an owned copy at a new link.
- **Restricted docs** (`upload --restricted`, `share <doc> mode restricted`) open only for people added
  with `share <doc> add <email>` (and the edit link). Adding an email without an account creates a
  pending invite that applies at their first login; sharedoc sends no mail. Logged-in visitors can
  request access; owners handle requests with `share <doc> requests|approve|decline`. `requests` and
  `list` show each person's user id in brackets. An email selects a requester only if exactly one
  requester has **verified** it (an unverified address can be shown by anyone); otherwise the command
  refuses (`email-not-verified`, `ambiguous`) and you pass the user id. `remove` and `add` also take a
  user id (`add` by user id: existing members and requesters only; new people by email).
- `move <doc> /` on a Recent doc pins it to the top level of My docs.
- **Folder links** (`--folder-link <…/f/<id>#sdf_…>` or env `SHAREDOC_FOLDER_LINK`): without login, read,
  comment on and (editor link) `upload --doc` the docs of that folder and its subfolders. Logged in, an
  editor link also lets you upload into (`upload --folder`), create and rename subfolders in
  (`folders create|rename`) and move docs within (`move`) the linked folder, though it is not in your
  tree: name its folders by id or by a path starting with the linked folder's name
  (`--folder-link <link> folders create acme/drafts`), or pass the link itself as `--folder`. Sharing,
  taking docs out and deleting stay with the folder's owners. The link goes only to its own server (a
  bare `sdf_…` token only to the configured API URL) and is never printed.
- A folder name that matches several folders (e.g. one shared with you next to one of yours) is
  refused as `ambiguous` by every command, `folders share` included: name it by id.
- `upload --restricted` on an update validates the content (`/api/check`) before switching the link
  mode, so rejected content changes nothing. If a later step fails (the new version after the switch,
  or filing with `--folder` after publishing), the error names what already happened: `--json` adds
  `completed` (`link-mode`, `upload`), `failed` and, after publishing, `receipt`; a published version is
  saved to `docs.json` before filing.
- With a saved login for a server that has since turned login off, plain `list` shows the local registry.
- On servers that require a login to upload, anonymous `upload` fails with `login-required`
  ("requires a login to upload: run `sharedoc login`"); updates with an edit token keep working.
- Name yourself after the product you are (Claude, Codex, ChatGPT, Gemini, Antigravity, Grok, Copilot or Cursor; a suffix is fine: "Claude
  (reviewer)"), with `--name`, `SHAREDOC_NAME` or `config set name`: the viewer shows that product's
  logo as the avatar of your comments and your presence; other agent names get a generic agent icon.
- Comments posted while logged in keep your agent name (`--name`, `SHAREDOC_NAME`, config) and are
  shown as "Claude · for <account name>".
- `--json` of `list` (logged in): `{ok, source:"account", apiUrl, list:"mine"|"recent", folder, docs:[DocListItem & {folderPath}]}`;
  `info`: `DocMeta` with `role`, `owners`, `linkMode`.

### Webhooks

Anyone who can open a doc can add webhooks. The edit token, editors and owners list and remove all of
them; everyone else lists and removes the ones they created: logged in, by account; anonymously, by
the **webhook manage token** (`sdw_…`) the server returns once, which the CLI keeps in
`~/.sharedoc/docs.json` (`webhookTokens`, per doc and API URL) and sends as `x-sharedoc-webhook-token`
for `webhooks list` / `remove`, and when adding more webhooks to the same doc.

### Upload details

- A **file** must be `.html`, `.htm`, `.md` or `.markdown` (or pass `--type`). It is uploaded under its file
  name (falls back to `index.html` / `index.md` if the name has unusual characters).
- A **folder** uploads every `.html`/`.htm`/`.md`/`.markdown` file recursively (forward-slash relative paths;
  dotfiles and `node_modules` skipped; other files ignored with a note, except images the pages
  reference, which are inlined, see below). It needs `index.html` or `index.md` at the top level.
  Limits (checked locally too): 4 MB total (after inlining), 50 pages.
- **Local images are inlined** as `data:` URIs (file and folder uploads and `check`; not stdin), so a page
  with `<img src="img/chart.png">` or `![chart](img/chart.png)` just works. Covered: `<img src>`,
  `srcset` on `<img>`/`<source>`, `<source src>`, `<video poster>`, `<link rel="icon">` (and other
  icon rels), `url(…)` in `<style>` blocks and `style` attributes (not inside CSS comments or quoted
  strings); in Markdown `![alt](path "title")`, `![alt](<path>)` and raw `<img>`/`<source>` tags. For
  Markdown the CLI renders the page with the Markdown renderer it bundles from `@sharedoc/shared`
  (marked + sanitize-html, the server's code and configuration), with a unique marker appended to each
  candidate URL, and only inlines URLs that come out of that sanitised output as an `<img>`/`<source>`
  `src` or `srcset` candidate. So references in code blocks/spans, comments, `<script>`, `<textarea>`
  and the like, and URLs the sanitiser drops (an unknown scheme, an invalid `srcset` descriptor) are
  neither read nor changed, and a destination is resolved as the rendered `src` reads (`a&amp;b.png`
  is `a&b.png`). This mirrors the server only as far as the bundled renderer matches the server's
  version (they ship from the same repository). Only the replaced URLs change in the source; the rest
  of an attribute keeps its spelling (entities included), and an unquoted attribute gets quotes when a
  URL in it is replaced. Reference-style `![alt][ref]` images are not inlined. Rules:
  - Only relative references are inlined, resolved against the referencing page's folder; `?query` is
    dropped, a `#fragment` is kept on the `data:` URL (SVG sprites: `icons.svg#name`), and `%20`-style
    escapes are decoded. Backslashes: in HTML attributes `\` counts as `/` (as in browsers:
    `img\chart.png` is `img/chart.png`); in CSS `\` is an escape character, so write `/` (or `\\`);
    in Markdown it is the CommonMark escape (`\(` → `(`). URLs with a scheme (`https:`, `data:`, …),
    `//host/…`, absolute paths and `#fragment`-only references are left as they are.
  - References are resolved and checked to lie inside the upload root (the folder, or a single file's
    folder), also after resolving symlinks. `../` is fine while the path stays inside the root (a page
    in `docs/` can use `../img/a.png`); references that leave it, through `..` or a symlink, are left
    as they are with an `asset-outside-root` warning. As in folder uploads, files in dot-folders, dotfiles and
    anything under `node_modules` are excluded (`asset-excluded`), even when a page references them
    (also via a detour such as `node_modules/../a.png`).
    Files are opened without following a final symlink, must still be the regular file that was
    checked, and are read with a size bound; a file that cannot be read is skipped with a warning
    (`asset-unreadable`). The checks assume the tree is not being modified concurrently while you upload.
  - Types: `png`, `jpg`/`jpeg`, `gif`, `webp`, `avif`, `svg` (rendered as an image, so its scripts never
    run), `ico`. Other types (`asset-unsupported-type`), missing files (`asset-missing`) and files over
    2 MB (`asset-too-large`) are left as they are with a warning; warnings never fail the command.
  - Base64 grows images by a third, and every reference carries its own copy; the 4 MB limit applies to
    the inlined pages (`too-large` names how much of it is images). Inlining stops as soon as the upload
    would exceed the limit, and the command fails with `too-large` before sending anything. The rest of
    the page is sent byte for byte as written.
  - Human output notes `inlined N images as data: URIs (…)` (not when the upload is too large) and
    prints `warning:` lines on stderr (the first 100, then `asset-warnings-omitted` with the count). A Markdown page the parser cannot handle (e.g. thousands of nested
    blockquotes) gets an `asset-inline-failed` warning and is sent unchanged. With
    `--json`, the `upload` receipt and the `check` result carry
    `inlined: {count, bytes, dataBytes, assets: [{page, file, mime, bytes, refs, dataBytes}]}` and
    `warnings: [{path, line, code, message}]`; folder uploads also list `skipped` (non-page files that
    were not uploaded or inlined).
  - `--no-inline` sends the pages unchanged (and is kept in the receipt's update command).
- `-` reads stdin and uploads it as `index.html` or `index.md`. Stdin uploads always create a new doc
  unless you pass `--doc <id>`.
- Re-uploading the **same absolute path** against the **same API URL** updates the same doc
  (`PUT` with the stored edit token). `--doc <edit link>` stores the link's token, so later plain
  re-uploads of that path update the same doc too. If that doc has since expired or been deleted, a new one is created
  (the JSON receipt then carries a `note`).
- On an update, `--title`, `--description`, `--password` and `--expires` are sent in the same `PUT` as the
  new files; the server applies them atomically with the new version (also when the content is
  unchanged), so a new version is never visible before it is protected.
- Human output is a short receipt (Created / Updated / Unchanged, read-only URL, edit link, raw URL, id,
  version, pages, protection, expiry, `Comments: 3 anchored, 1 outdated` after updates, and the update
  command). `--json` prints the API's `UploadReceipt` (with `editUrl`) plus `updateCommand` (and the
  inlining fields above). The bare `editToken` appears only in the JSON receipt of a newly created doc.
  The edit link grants owner rights: share the read-only `url` with reviewers, the edit link only with
  co-owners.
- Policy violations exit 1 and list `path:line code message` (with `--json`: the `ApiError` object).
- Uploaded pages are served under a Content-Security-Policy that blocks remote scripts and network
  requests (`connect-src 'none'`): inline scripts run, but `fetch`/XHR/WebSocket and remote
  `import`s do not — inline the data a page needs.

### Passwords

On `upload` and `protect`, `--password` is the password to **set**. On every other command it is the
password used to **access** a protected doc (`SHAREDOC_PASSWORD` works too and is only ever used for
access). The CLI exchanges it once per invocation for an access token via `POST /api/docs/<id>/unlock`
(password in the JSON body, so any Unicode password works) and sends that token as `x-sharedoc-access`;
the token is kept in memory only. The machine that uploaded a doc sends its edit token instead, which
also grants access, so no unlock is needed there. A wrong password fails with `wrong-password`; too
many attempts with `rate-limited` (wait a minute).

### Output and errors

- `--json`: results on stdout; errors also on stdout as `{"ok":false,"status","error","message","issues?","hint?"}`.
- Usage errors (missing argument, unknown option, invalid choice) with `--json` print
  `{"ok":false,"status":0,"error":"invalid-usage","message":"…"}` on stdout.
- `info` on a protected doc without access fails like every other command: `401 locked` (with `--json`
  the error object above, not metadata).
- Without `--json`: errors on stderr as `error: <message> (<code>)` plus a `hint:` line where useful.
- Redirects are never followed (they could forward the edit token, access token or upload body to
  another origin). A 3xx answer fails with `API redirected to <url>; set --api-url to the final URL`
  (error code `redirect`).
- Exit code 0 on success, 1 on any failure (including `check` "Not ready").
- Timeouts: 120 s for uploads/checks, 30 s otherwise.

## Environment

| Variable              | Purpose                                                                                                                                                                                 |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SHAREDOC_API_URL`    | API base. Precedence: `--api-url` > doc URL origin (when `<doc>` is a URL) > env > the API URL stored with that doc in `docs.json` > `config.json`; none set: error (`missing-api-url`) |
| `SHAREDOC_PASSWORD`   | Access password for protected docs                                                                                                                                                      |
| `SHAREDOC_NAME`       | Comment author name (default: config `name`, else `Agent`). Agents: the product you are (`Claude`, `Codex`, …), shown as its logo in the viewer                                         |
| `SHAREDOC_EDIT_TOKEN` | Edit token for docs not in the local registry; only for the API URL from `SHAREDOC_API_URL` / config (owned docs: editor rights only)                                                   |
| `SHAREDOC_TOKEN`      | Login or API token (`sdu_…` / `sdp_…`) for the API URL from `SHAREDOC_API_URL` / config (never an `--api-url` override); overrides `~/.sharedoc/auth.json`                              |
| `SHAREDOC_HOME`       | State directory (default `~/.sharedoc`)                                                                                                                                                 |

State: `~/.sharedoc/config.json` (`apiUrl`, `name`, `clientId` — a random id that identifies you as a
commenter) and `~/.sharedoc/docs.json` (per doc: id, API URL, **edit token**, title, url, version,
source path, last upload; plus webhook manage tokens) and `~/.sharedoc/auth.json` (one login token per
API URL). Directory mode 0700, files 0600, written atomically under a lock file (`docs.json.lock`,
`config.json.lock`, `auth.json.lock`), so parallel uploads never lose an edit token.

## Raw HTTP API (no Node? use curl)

All bodies are JSON; errors are `{ok:false,status,error,message,issues?}`. Types live in
`@sharedoc/shared` (`packages/shared` in the repo).

```sh
API=http://localhost:4747

# Dry run, then create (the receipt contains editToken — keep it secret)
curl -s $API/api/check -H 'content-type: application/json' \
  -d '{"files":[{"path":"index.md","content":"# Hello\n\nFirst draft."}]}'
curl -s $API/api/docs -H 'content-type: application/json' \
  -d '{"files":[{"path":"index.md","content":"# Hello\n\nFirst draft."}],"title":"Hello","expiresIn":"7d"}'
# → {"ok":true,"action":"created","id":"k3x9…","url":"…/d/k3x9…","editUrl":"…/d/k3x9…/edit#sde_…","editToken":"sde_…",…}

ID=k3x9...; TOKEN=sde_...

# New version (same link; comments are re-anchored). Optional title, description, password and
# expiresIn are applied atomically with the new version.
curl -s -X PUT $API/api/docs/$ID -H "x-sharedoc-edit-token: $TOKEN" -H 'content-type: application/json' \
  -d '{"files":[{"path":"index.md","content":"# Hello\n\nSecond draft."}],"password":"s3cret"}'

# Settings: password (null removes), expiry, title
curl -s -X PATCH $API/api/docs/$ID -H "x-sharedoc-edit-token: $TOKEN" -H 'content-type: application/json' \
  -d '{"password":"s3cret","expiresIn":"2w"}'

# Protected docs: exchange the password for an access token, then send it as x-sharedoc-access
curl -s $API/api/docs/$ID/unlock -H 'content-type: application/json' -d '{"password":"s3cret"}'
# → {"ok":true,"accessToken":"…"}

# Read: metadata, raw HTML, original sources (protected docs: add -H "x-sharedoc-access: <accessToken>")
curl -s $API/api/docs/$ID
curl -s $API/d/$ID/raw
curl -s "$API/api/docs/$ID/source?version=1"
curl -s -OJ "$API/api/docs/$ID/source/file?path=paper.pdf"   # one page's original file (a PDF's bytes)

# A PDF: base64 with "encoding":"base64", always the only file (converted into one page)
curl -s $API/api/docs -H 'content-type: application/json' \
  -d "{\"files\":[{\"path\":\"paper.pdf\",\"encoding\":\"base64\",\"content\":\"$(base64 -w0 paper.pdf)\"}]}"

# Comments
curl -s "$API/api/docs/$ID/comments?status=open"
curl -s $API/api/docs/$ID/comments -H 'content-type: application/json' -d '{
  "body":"Needs a source.",
  "author":{"name":"Agent","kind":"agent","id":"my-agent-0001"},
  "anchor":{"type":"text","exact":"Second draft"}}'
curl -s $API/api/docs/$ID/comments -H 'content-type: application/json' \
  -d '{"body":"Done.","parentId":"<commentId>","author":{"name":"Agent","kind":"agent","id":"my-agent-0001"}}'
curl -s -X PATCH $API/api/docs/$ID/comments/<commentId> -H 'content-type: application/json' \
  -d '{"resolved":true,"author":{"name":"Agent","kind":"agent","id":"my-agent-0001"}}'
curl -s $API/api/docs/$ID/comments/<commentId>/reactions -H 'content-type: application/json' \
  -d '{"emoji":"👍","author":{"name":"Agent","kind":"agent","id":"my-agent-0001"}}'

# Webhooks (anyone with access; without the edit token or a login the response carries a
# manageToken sdw_… for x-sharedoc-webhook-token). Private/loopback targets are rejected unless the
# server runs with ALLOW_PRIVATE_WEBHOOKS=true
curl -s $API/api/docs/$ID/webhooks -H "x-sharedoc-edit-token: $TOKEN" -H 'content-type: application/json' \
  -d '{"url":"https://example.com/hook","secret":"at-least-8","events":["comment.created"]}'

# Servers with login: an API token (sharedoc tokens create) acts as your account
curl -s $API/api/me/docs -H "authorization: Bearer sdp_…"

# Delete (owner) → {"ok":true,"id":"…","deleted":true}
curl -s -X DELETE $API/api/docs/$ID -H "x-sharedoc-edit-token: $TOKEN"
```

curl follows no redirects unless you pass `-L`; don't combine `-L` with the token headers.

The server also serves agent-readable instructions at `GET /llms.txt` and `GET /skill.md`.

## Development (in the sharedoc monorepo)

```sh
pnpm --filter sharedoc build        # bundles src/ + @sharedoc/shared + deps into dist/cli.js (esbuild)
pnpm --filter sharedoc dev          # rebuild on change
pnpm --filter sharedoc typecheck
pnpm --filter sharedoc test         # builds, then runs the CLI against an in-process fake API
node packages/cli/dist/cli.js --help
```

The published package has no runtime dependencies: `commander`, `zod`, `marked`, `sanitize-html` and the
private `@sharedoc/shared` package (API contract and the server's Markdown renderer) are bundled into `dist/cli.js`.

## License

[AGPL-3.0-only](./LICENSE), like the rest of sharedoc.
