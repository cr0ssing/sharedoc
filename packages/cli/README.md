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

Requires Node 22+. The default server is `http://localhost:4747`; point the CLI at another one with
`--api-url`, `SHAREDOC_API_URL` or `sharedoc config set api-url <url>`.

## Agent skills

`skills/sharedoc-publish/SKILL.md` (check → upload → share the link → update) and
`skills/sharedoc-review/SKILL.md` (list comments → fix → re-upload → reply → resolve, webhooks).
Copy them into your agent's skills directory, e.g.
`cp -r node_modules/sharedoc/skills/* ~/.claude/skills/`.

## Commands

`<doc>` is a doc id or any doc URL (`…/d/<id>`, `…/d/<id>/raw/…`). When you pass a full URL and no
`--api-url`, the URL's origin is used as the API base.

| Command | What it does |
|---|---|
| `upload <file\|folder\|->` | Create a doc, or a new version of the doc previously uploaded from the same path (`--new` forces a new doc). Flags: `--type html\|md` (stdin; default sniffed: starts with `<` → HTML), `--title`, `--description`, `--password <pw>`, `--expires 30m\|12h\|7d\|2w\|never`, `--doc <id\|url>` (update that doc), `--json` |
| `check <file\|folder\|->` | Dry-run policy validation; prints `Ready.` / `Not ready.` + issues; exit 1 when not ready |
| `list` | Docs uploaded from this machine (local registry; no edit tokens printed) |
| `info <doc>` | Title, URL, version history, pages, protection, expiry, whether you are the owner |
| `download <doc> [--out dir] [--version n]` | Original sources into `./<id>-v<n>/`; never overwrites (`index-2.md`, …) |
| `protect <doc> --password <pw>` / `--remove` | Set or remove the view password (owner) |
| `expire <doc> <7d\|never>` | Change the expiry (owner) |
| `delete <doc> [--yes]` | Delete the doc, all versions and comments (owner). Asks to confirm; non-interactive shells need `--yes` |
| `comments list <doc> [--status open\|resolved\|all] [--page path]` | Thread view, or `CommentListResponse` with `--json`. **Default status: `open`** (human and JSON) |
| `comments add <doc> <body\|->` | General comment, or anchored with `--quote "exact text"` / `--selector "css"`, `--page path`. `--as-human` posts as a human |
| `comments reply <doc> <commentId> <body\|->` | Reply to a thread |
| `comments resolve\|reopen <doc> <commentId>` | Resolve / reopen a thread |
| `comments react <doc> <commentId> <emoji>` | Toggle a reaction |
| `webhooks add <doc> <url> [--secret s] [--events a,b]` | Push events to a URL (owner). Events: `comment.created`, `comment.updated`, `comment.resolved`, `comment.reopened`, `comment.deleted`, `reaction.changed`, `doc.updated` |
| `webhooks list <doc>` / `webhooks remove <doc> <id>` | Manage webhooks (owner) |
| `config set name\|api-url <value>`, `config get [key]` | Local settings |

Global options (any command): `--api-url <url>`, `--json`, `--name <name>`, `--password <pw>`,
`--edit-token <token>`. `sharedoc --version` prints the CLI version.

### Upload details

- A **file** must be `.html`, `.htm`, `.md` or `.markdown` (or pass `--type`). It is uploaded under its file
  name (falls back to `index.html` / `index.md` if the name has unusual characters).
- A **folder** uploads every `.html`/`.htm`/`.md`/`.markdown` file recursively (forward-slash relative paths;
  dotfiles and `node_modules` skipped; other files ignored with a note). It needs `index.html` or
  `index.md` at the top level. Limits (checked locally too): 4 MB total, 50 pages.
- `-` reads stdin and uploads it as `index.html` or `index.md`. Stdin uploads always create a new doc
  unless you pass `--doc <id>`.
- Re-uploading the **same absolute path** against the **same API URL** updates the same doc
  (`PUT` with the stored edit token). If that doc has since expired or been deleted, a new one is created
  (the JSON receipt then carries a `note`).
- On an update, `--password` / `--expires` are applied with a `PATCH` after the new version is uploaded.
- Human output is a short receipt (Created / Updated / Unchanged, URL, raw URL, id, version, pages,
  protection, expiry, `Comments: 3 anchored, 1 outdated` after updates, and the update command).
  `--json` prints the API's `UploadReceipt` plus `updateCommand`. The edit token appears only in the
  JSON receipt of a newly created doc; human output just says where it was saved.
- Policy violations exit 1 and list `path:line code message` (with `--json`: the `ApiError` object).

### Passwords

On `upload` and `protect`, `--password` is the password to **set**. On every other command it is the
password used to **access** a protected doc (sent as `x-sharedoc-password`; `SHAREDOC_PASSWORD` works
too and is only ever used for access). The machine that uploaded a doc sends its edit token, which
also grants access.

### Output and errors

- `--json`: results on stdout; errors also on stdout as `{"ok":false,"status","error","message","issues?","hint?"}`.
- Without `--json`: errors on stderr as `error: <message> (<code>)` plus a `hint:` line where useful.
- Exit code 0 on success, 1 on any failure (including `check` "Not ready").
- Timeouts: 120 s for uploads/checks, 30 s otherwise.

## Environment

| Variable | Purpose |
|---|---|
| `SHAREDOC_API_URL` | API base. Precedence: `--api-url` > doc URL origin (when `<doc>` is a URL) > env > the API URL stored with that doc in `docs.json` > `config.json` > `http://localhost:4747` |
| `SHAREDOC_PASSWORD` | Access password for protected docs |
| `SHAREDOC_NAME` | Comment author name (default: config `name`, else `Agent`) |
| `SHAREDOC_EDIT_TOKEN` | Edit token for owner actions on docs not in the local registry |
| `SHAREDOC_HOME` | State directory (default `~/.sharedoc`) |

State: `~/.sharedoc/config.json` (`apiUrl`, `name`, `clientId` — a random id that identifies you as a
commenter) and `~/.sharedoc/docs.json` (per doc: id, API URL, **edit token**, title, url, version,
source path, last upload). Directory mode 0700, files 0600, written atomically.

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
# → {"ok":true,"action":"created","id":"k3x9…","url":"…/d/k3x9…","editToken":"sde_…",…}

ID=k3x9...; TOKEN=sde_...

# New version (same link; comments are re-anchored)
curl -s -X PUT $API/api/docs/$ID -H "x-sharedoc-edit-token: $TOKEN" -H 'content-type: application/json' \
  -d '{"files":[{"path":"index.md","content":"# Hello\n\nSecond draft."}]}'

# Settings: password (null removes), expiry, title
curl -s -X PATCH $API/api/docs/$ID -H "x-sharedoc-edit-token: $TOKEN" -H 'content-type: application/json' \
  -d '{"password":"s3cret","expiresIn":"2w"}'

# Read: metadata, raw HTML, original sources (protected docs: add -H "x-sharedoc-password: s3cret")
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

# Webhooks (owner)
curl -s $API/api/docs/$ID/webhooks -H "x-sharedoc-edit-token: $TOKEN" -H 'content-type: application/json' \
  -d '{"url":"https://example.com/hook","secret":"at-least-8","events":["comment.created"]}'

# Delete (owner)
curl -s -X DELETE $API/api/docs/$ID -H "x-sharedoc-edit-token: $TOKEN"
```

The server also serves agent-readable instructions at `GET /llms.txt` and `GET /skill.md`.

## Development (in the sharedoc monorepo)

```sh
pnpm --filter sharedoc build        # bundles src/ + @sharedoc/shared + deps into dist/cli.js (esbuild)
pnpm --filter sharedoc dev          # rebuild on change
pnpm --filter sharedoc typecheck
pnpm --filter sharedoc test         # builds, then runs the CLI against an in-process fake API
node packages/cli/dist/cli.js --help
```

The published package has no runtime dependencies: `commander`, `zod` and the private
`@sharedoc/shared` contract are bundled into `dist/cli.js`.

## License

MIT
