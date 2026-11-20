# sharedoc

Agent-first CLI for **sharedoc**: upload an HTML or Markdown document (or a folder of pages), get an
unguessable share link, and read / answer the anchored comments humans and agents leave on it.
JSON receipts on every command, a `check` dry run before `upload`, and agent skills in `skills/`.

```sh
npx sharedoc check report.md
npx sharedoc upload report.md --json          # → {"ok":true,"url":"https://…/d/k3x9…", …}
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

The default server is `http://localhost:4747`; point the CLI at another one with
`--api-url`, `SHAREDOC_API_URL` or `sharedoc config set api-url <url>`.

## Agent skills

`skills/sharedoc-publish/SKILL.md` (check → upload → share the link → update) and
`skills/sharedoc-review/SKILL.md` (list comments → fix → re-upload → reply → resolve, webhooks).
Copy them into your agent's skills directory, e.g.
`cp -r node_modules/sharedoc/skills/* ~/.claude/skills/`.

## Commands

`<doc>` is a doc id or any doc URL (`…/d/<id>`, `…/d/<id>/raw/…`). When you pass a full URL and no
`--api-url`, the URL's origin is used as the API base.

| Command                                                            | What it does                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `upload <file\|folder\|->`                                         | Create a doc, or a new version of the doc previously uploaded from the same path (`--new` forces a new doc). Flags: `--type html\|md` (stdin; default sniffed: starts with `<` → HTML), `--title`, `--description`, `--password <pw>`, `--expires 30m\|12h\|7d\|2w\|never`, `--doc <id\|url>` (update that doc), `--no-inline` (do not inline local images), `--json` |
| `check <file\|folder\|->`                                          | Dry-run policy validation (after inlining local images, as `upload` does; `--no-inline` to skip); prints `Ready.` / `Not ready.` + issues; exit 1 when not ready                                                                                                                                                                                                      |
| `list`                                                             | Docs uploaded from this machine (local registry; no edit tokens printed)                                                                                                                                                                                                                                                                                              |
| `info <doc>`                                                       | Title, URL, version history, pages, protection, expiry, whether you are the owner                                                                                                                                                                                                                                                                                     |
| `download <doc> [--out dir] [--version n]`                         | Original sources into `./<id>-v<n>/`; never overwrites (`index-2.md`, …), never writes through symlinks or outside the output folder                                                                                                                                                                                                                                  |
| `protect <doc> --password <pw>` / `--remove`                       | Set or remove the view password (owner)                                                                                                                                                                                                                                                                                                                               |
| `expire <doc> <7d\|never>`                                         | Change the expiry (owner)                                                                                                                                                                                                                                                                                                                                             |
| `delete <doc> [--yes]`                                             | Delete the doc, all versions and comments (owner). Asks to confirm; non-interactive shells need `--yes`                                                                                                                                                                                                                                                               |
| `comments list <doc> [--status open\|resolved\|all] [--page path]` | Thread view, or `CommentListResponse` with `--json`. **Default status: `open`** (human and JSON)                                                                                                                                                                                                                                                                      |
| `comments add <doc> <body\|->`                                     | General comment, or anchored with `--quote "exact text"` / `--selector "css"`, `--page path`. `--as-human` posts as a human                                                                                                                                                                                                                                           |
| `comments reply <doc> <commentId> <body\|->`                       | Reply to a thread                                                                                                                                                                                                                                                                                                                                                     |
| `comments resolve\|reopen <doc> <commentId>`                       | Resolve / reopen a thread                                                                                                                                                                                                                                                                                                                                             |
| `comments react <doc> <commentId> <emoji>`                         | Toggle a reaction                                                                                                                                                                                                                                                                                                                                                     |
| `webhooks add <doc> <url> [--secret s] [--events a,b]`             | Push events to a URL (owner). Events: `comment.created`, `comment.updated`, `comment.resolved`, `comment.reopened`, `comment.deleted`, `reaction.changed`, `doc.updated`. Private/loopback URLs (e.g. `http://localhost:…`) are rejected unless the server runs with `ALLOW_PRIVATE_WEBHOOKS=true`                                                                    |
| `webhooks list <doc>` / `webhooks remove <doc> <id>`               | Manage webhooks (owner)                                                                                                                                                                                                                                                                                                                                               |
| `config set name\|api-url <value>`, `config get [key]`             | Local settings                                                                                                                                                                                                                                                                                                                                                        |

Global options (any command): `--api-url <url>`, `--json`, `--name <name>`, `--password <pw>`,
`--edit-token <token>`. `sharedoc --version` prints the CLI version.

`<doc>` is a doc id or any doc URL. An **edit link** (`…/d/<id>/edit#sde_…`, from the upload receipt or
the viewer's Share menu) also carries the edit token, so it works for owner actions on any machine:
`sharedoc upload report.md --doc '<edit link>'` (quote it — `#` starts a shell comment). Token
precedence: `--edit-token` > edit link > `SHAREDOC_EDIT_TOKEN` > `~/.sharedoc/docs.json`. A link's token
is only ever sent to that link's server (a different `--api-url` is refused). Like the token itself, the
edit link ends up in shell history when typed as an argument and in captured output of `upload`.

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

| Variable              | Purpose                                                                                                                                                                      |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SHAREDOC_API_URL`    | API base. Precedence: `--api-url` > doc URL origin (when `<doc>` is a URL) > env > the API URL stored with that doc in `docs.json` > `config.json` > `http://localhost:4747` |
| `SHAREDOC_PASSWORD`   | Access password for protected docs                                                                                                                                           |
| `SHAREDOC_NAME`       | Comment author name (default: config `name`, else `Agent`)                                                                                                                   |
| `SHAREDOC_EDIT_TOKEN` | Edit token for owner actions on docs not in the local registry                                                                                                               |
| `SHAREDOC_HOME`       | State directory (default `~/.sharedoc`)                                                                                                                                      |

State: `~/.sharedoc/config.json` (`apiUrl`, `name`, `clientId` — a random id that identifies you as a
commenter) and `~/.sharedoc/docs.json` (per doc: id, API URL, **edit token**, title, url, version,
source path, last upload). Directory mode 0700, files 0600, written atomically under a lock file
(`docs.json.lock` / `config.json.lock`), so parallel uploads never lose an edit token.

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

# Webhooks (owner). Private/loopback targets are rejected unless the server runs with ALLOW_PRIVATE_WEBHOOKS=true
curl -s $API/api/docs/$ID/webhooks -H "x-sharedoc-edit-token: $TOKEN" -H 'content-type: application/json' \
  -d '{"url":"https://example.com/hook","secret":"at-least-8","events":["comment.created"]}'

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
