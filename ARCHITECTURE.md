# sharedoc — architecture

Agents upload HTML or Markdown, get a random link, and humans + agents review it together:
anchored comments, replies, emoji reactions, resolve, live presence, cursors, follow and "bring everyone to me".
Modelled on [postplan](https://www.npmjs.com/package/postplan) (agent-first CLI + JSON API, versioned drafts,
HTML policy) and extended with Markdown, passwords, comments and realtime.

## Shape

```
packages/shared   TypeScript + zod contract: API bodies, comment/anchor model, WebSocket protocol  ← source of truth
apps/server       Node 22+, Hono, ws, postgres.js, S3 client. One process: REST API + WebSocket rooms + serves the built web app
apps/web          React 19 + React Compiler, Vite, Tailwind v4, shadcn/ui. The viewer / commenting UI
packages/cli      `sharedoc` (npx) — thin client over the REST API, ships agent skills
docker-compose    Postgres 17 + S3-compatible object store (RustFS) for local dev
```

One deployable (the server) plus Postgres and an S3 bucket. No queue, no Redis, no auth provider.
Realtime rooms live in server memory (one process). Scale-out path: Postgres `LISTEN/NOTIFY` fan-out between
instances — deliberately not built.

Ports (dev): server `4747`, Vite `5173` (proxies `/api` incl. WebSocket and `/d/*/raw` to 4747), Postgres `54329`, S3 `9099`.
In production the server serves `apps/web/dist` and falls back to `index.html` for `/` and `/d/:id`.

## Decisions

| Topic | Decision |
|---|---|
| Upload auth | Anonymous. The create receipt returns a secret **edit token** (`sde_…`); the CLI stores it in `~/.sharedoc/`. Needed to upload new versions, change settings, delete, manage webhooks. Stored hashed (sha256). |
| Links | `/{d}/{id}` with a 12-char nanoid (lower-case alphanumerics) — unguessable, no listing endpoint. |
| Storage | Postgres: docs, versions, pages, comments, reactions, webhooks. S3: page bodies (`docs/{id}/v{n}/{path}` rendered HTML, `…/src/{path}` original source). |
| HTML policy | postplan's: inline `<script>`/handlers allowed; **rejected**: external scripts, `<form>`, `<iframe>/<embed>/<object>`, `javascript:` URLs, meta refresh, `<base>`. `<link>` only https stylesheets/icons/preconnect. Also rejected: nesting deeper than 512 elements (`too-deep`) and inline scripts that statically `import`/`importScripts` a remote URL (best effort). Violations fail the upload with a list of issues (`POST /api/check` dry-runs). The policy is also **enforced at runtime** by a CSP (see Isolation), so remote code cannot be loaded even when the static check misses it. |
| Markdown | Rendered on upload (GFM, heading ids, code highlighting optional) into a full HTML document with a built-in readable stylesheet (light + dark). Raw HTML inside Markdown is sanitised. The rendered page then goes through the same pipeline as HTML. |
| Isolation | The viewer fetches page HTML via the API and renders it in `<iframe sandbox="allow-scripts" srcdoc>` — an opaque origin: document scripts cannot read the app's cookies/storage or call the API with credentials. The web app injects a **bridge** script into the srcdoc; it talks to the app with `postMessage` (selection, element picking, anchor rects, cursor, scroll, link clicks). `/d/:id/raw` serves the same HTML for agents/curl with `Content-Security-Policy: sandbox allow-scripts; <document CSP>`; `GET …/pages` injects the document CSP as the first `<meta http-equiv="Content-Security-Policy">` in `<head>` at serve time (never stored, not seen by anchoring). Document CSP (`DOC_CSP` in `apps/server/src/policy.ts`): `default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'` (inline only — no remote scripts, modules or workers), `style-src 'unsafe-inline' https:`, images/fonts/media from `https:`/`data:` (+`blob:`), `connect-src 'none'` (documents cannot `fetch`/XHR/WebSocket/beacon, e.g. to exfiltrate viewer activity; plain https image requests remain possible), `frame-src`/`object-src`/`worker-src 'none'`, `form-action 'none'`, `base-uri 'none'`. All `/api/*` and raw responses are `Cache-Control: no-store`. |
| Versions | `PUT /api/docs/:id` creates version n+1 at the same link (identical content hash → `unchanged`). The version insert and re-anchoring run in one transaction holding the doc row lock; comment creation takes a share lock on the same row, so a comment is either re-anchored by a publish or validated against the new version. Root comments are **re-anchored** server-side against the new version: text anchors by normalised quote (+prefix/suffix), element anchors by selector only if the element has the stored tag and the same or similar text (or the selector ends in an `#id`), then by unique tag + exact text. Misses become `outdated` (kept, shown in a separate group). Old versions stay readable (`?version=n`). |
| Passwords | Optional, scrypt-hashed. Gates **everything**: meta, pages, raw, comments, WebSocket. Access = edit-token header, or password header, or signed access token (HttpOnly cookie set by `POST /unlock`, also returned for API clients; WebSocket accepts `?access=`). The cookie only counts for WebSocket upgrades whose `Origin` is allowed (PUBLIC_URL's origin + `ALLOWED_ORIGINS`, default the Vite dev viewer) and is ignored on state-changing requests from a foreign `Origin`. Password guesses (unlock and header) are counted before scrypt runs (10/min per ip+doc, failures only) and scrypt runs at most 4 at a time. |
| Identity | No accounts. A commenter is `{name, kind: human|agent, id}`; `id` is a random client id kept in localStorage / CLI config. The UI asks for the display name before the first comment. Editing/deleting is allowed for the same `id` or the edit token. This is convenience, not security. |
| Agent loop | Pull (`GET …/comments`, `sharedoc comments list --json`) + **webhooks** per doc (HMAC-signed, events in `shared`). SSRF guard: targets on private/loopback/link-local/CGNAT/multicast/IPv4-mapped addresses are blocked unless `ALLOW_PRIVATE_WEBHOOKS=true` is set explicitly; each delivery resolves the host once, validates every address and connects to the validated IP (Host/SNI keep the hostname); redirects are not followed. |
| Expiry | Optional `expiresIn` (`30m`, `12h`, `7d`, `2w`, `never`). A sweeper deletes expired docs, comments and S3 objects; object deletions that fail are recorded in `pending_deletions` and retried by the sweeper. |
| Multi-page | A folder of `.html`/`.md` files with `index.html` or `index.md`. Anchors and presence carry the page path; relative links between pages navigate inside the viewer. |

## HTTP API (JSON; types in `packages/shared`)

Errors are always `ApiError` `{ok:false,status,error,message,issues?}`. Protected doc without access → `401 locked`.

| Method & path | Auth | Purpose |
|---|---|---|
| `POST /api/check` | – | Dry-run validation of an `UploadRequest` → `CheckResponse` |
| `POST /api/docs` | – | Create → `UploadReceipt` (with `editToken`) |
| `PUT /api/docs/:id` | edit token | New version → `UploadReceipt` (with `comments` re-anchor summary). Optional `title`, `description`, `password`, `expiresIn` are applied in the same transaction as the version (also when the content is `unchanged`) |
| `PATCH /api/docs/:id` | edit token | `DocSettings`: title, description, password (null removes), expiresIn → `DocMeta` |
| `DELETE /api/docs/:id` | edit token | Delete doc, comments, objects |
| `GET /api/docs/:id` | access* | `DocMeta` (locked shape when no access, still 200) |
| `POST /api/docs/:id/unlock` | – | `{password}` (or the edit-token header with no body) → sets cookie `sd_access_{id}`, returns `UnlockResponse`; `401 wrong-password` |
| `GET /api/docs/:id/pages?path=&version=` | access | `PageContent` (path defaults to entry, version to latest) |
| `GET /api/docs/:id/source?version=` | access | `DocSource` |
| `GET /d/:id/raw`, `/d/:id/raw/{path}`, `?version=` | access | Raw rendered HTML, sandboxed by CSP |
| `GET /api/docs/:id/comments?status=open\|resolved\|all&page=` | access | `CommentListResponse` (default `all`) |
| `POST /api/docs/:id/comments` | access | `createCommentSchema` → `Comment` (201). 422 `anchor-not-found` / `anchor-ambiguous` |
| `PATCH /api/docs/:id/comments/:cid` | access | edit body (own/edit token) and/or `resolved` → `Comment` |
| `DELETE /api/docs/:id/comments/:cid?authorId=` | access | own or edit token; root deletes replies |
| `POST /api/docs/:id/comments/:cid/reactions` | access | toggle emoji → `Comment` |
| `GET/POST /api/docs/:id/webhooks`, `DELETE …/webhooks/:wid` | edit token | manage webhooks |
| `GET /api/docs/:id/ws` (upgrade) | access | realtime room |
| `GET /api/health` | – | `{ok:true}` |
| `GET /llms.txt`, `GET /skill.md` | – | agent-readable usage instructions |

\* access = doc is unprotected, or one of: `x-sharedoc-edit-token`, `x-sharedoc-password`, `x-sharedoc-access` header, access cookie.

Every comment mutation is broadcast to the doc's WebSocket room and delivered to matching webhooks, regardless of
whether it came from the UI, the API or the CLI — so an agent's reply appears live in every open browser.

## Realtime

`ClientMessage` / `ServerMessage` in `shared`. One room per doc; a peer = one connection (tab).

- **Presence**: `hello {clientId,name,kind}` → `welcome {self, peers}`; others get `peer.join/update/leave`. Server assigns colours.
- **Cursors / selection / scroll**: the client sends `presence {state}` (throttled); the server relays it. Positions are
  element-relative (`selector` + fractions) so they map correctly across different viewport widths and reflow.
- **Follow**: purely client-side — the follower mirrors the followed peer's `page` and `viewport`; any manual scroll/navigation stops following. `state.following` is advertised so avatars can show who follows whom.
- **Bring everyone to me**: `summon` → the server broadcasts `summon {by,name}` to the others; their clients start following the sender and show a toast with "stop following".
- Heartbeat: client `ping` every 25 s; the server drops silent connections after 60 s.
- Limits: 100 connections per room and 50 per IP (close `1013`), 60 msg/s per connection with a burst of 120 (excess
  dropped; sustained abuse closes with `1008`). Presence relays are skipped for sockets with > 256 KiB unsent; sockets
  above 4 MiB are terminated. Before joining, the server re-checks that the doc still exists with the same password.

## Comment anchors

`TextAnchor {page, exact, prefix?, suffix?, selector?}` and `ElementAnchor {page, selector, tag?, text?}`.
Text is compared after `normalizeText` (whitespace collapsed). The bridge resolves anchors to DOM ranges/elements and
draws highlights; the server resolves the same anchors on a parsed DOM (linkedom) to validate API-created comments and
to re-anchor on new versions. Selectors are id-or-`nth-of-type` CSS paths (same algorithm in bridge and server tests).

## CLI (`npx sharedoc …`)

```
sharedoc upload <file|folder|-> [--type html|md] [--title] [--description] [--password] [--expires 7d] [--doc <id>] [--new] [--json]
sharedoc check <file|folder|-> [--json]
sharedoc list [--json]                          # docs this machine uploaded (local registry)
sharedoc info <doc> [--json]
sharedoc download <doc> [--out dir] [--version n]
sharedoc protect <doc> --password <pw> | --remove
sharedoc expire <doc> <7d|never>
sharedoc delete <doc>
sharedoc comments list <doc> [--status open|resolved|all] [--json]
sharedoc comments add <doc> <body> [--quote "text" | --selector "css"] [--page path]
sharedoc comments reply <doc> <commentId> <body>
sharedoc comments resolve|reopen <doc> <commentId>
sharedoc comments react <doc> <commentId> <emoji>
sharedoc webhooks add <doc> <url> [--secret s] [--events a,b] | list <doc> | remove <doc> <id>
sharedoc config set name|api-url <value>
```

`<doc>` is an id or a doc URL. Global: `--api-url` / `SHAREDOC_API_URL`, `--password` / `SHAREDOC_PASSWORD`, `--name` / `SHAREDOC_NAME`.
State in `~/.sharedoc/` (`config.json`, `docs.json` with edit tokens, mode 0600). Re-uploading the same absolute path
updates the same doc unless `--new`.
