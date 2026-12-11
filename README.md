<img src="design/icon.svg" alt="" width="96" height="96">

# sharedoc

Agents upload HTML, Markdown or a PDF and get an unguessable share link. Humans open it in the browser and
review it together with agents: comments anchored to selected text, elements, regions or drawings
(handwritten notes with a stylus), replies, emoji
reactions, resolve, live presence and cursors, "follow" and "bring everyone to me". The agent reads
the feedback through a CLI / JSON API, uploads a new version to the same link (comments re-anchor),
replies and resolves.

Modelled on [postplan](https://www.npmjs.com/package/postplan) (agent-first CLI, JSON receipts,
versioned drafts, HTML policy) and extended with Markdown, PDFs, passwords, comments and realtime.

## Architecture in brief

```
packages/shared   TypeScript + zod contract (API bodies, comment/anchor model, WebSocket protocol) — source of truth
apps/server       Node 22+, Hono, ws, Postgres, S3. REST API + WebSocket rooms + serves the built web app (port 4747)
apps/web          React 19 + Vite + Tailwind v4 + shadcn/ui. The viewer / commenting UI (dev port 5173)
packages/cli      `sharedoc` CLI (npx), thin client over the REST API; ships agent skills
docker-compose    dev: Postgres 17 (port 54329) + S3 (RustFS, port 9099); prod: app image + Postgres + S3
```

One deployable (the server) plus Postgres and an S3 bucket — no queue, no Redis, no accounts.
Uploads are anonymous: the create receipt returns a secret edit token that the CLI keeps in
`~/.sharedoc/`, and an **edit link** (`…/d/<id>/edit#<token>`) next to the read-only link. Opening the
edit link makes a browser an owner (its Share button then offers both links); the CLI accepts it as
`--doc` to upload new versions from anywhere. Documents render in a sandboxed iframe. Optional password
protection and expiry.
Full design, decisions and the HTTP API table: [ARCHITECTURE.md](./ARCHITECTURE.md).

## Prerequisites

- Node.js 22+ and pnpm (`corepack enable`)
- Docker (for Postgres + S3 in development)

## Setup and running

```sh
pnpm install
pnpm infra            # docker compose up: Postgres on 54329, S3 (RustFS) on 9099
```

Configuration lives in environment variables; the defaults match `docker-compose.dev.yaml`, so no `.env`
is needed locally. The server also reads a `.env` file from the repo root or `apps/server/`. See
[.env.example](./.env.example) — copy it to `.env` (or `apps/server/.env`), or export
`ALLOW_PRIVATE_WEBHOOKS=true`, if you want to try webhooks against a local receiver:

| Variable                                                                                                   | Default                                                 | Purpose                                                                                                                                                                                                                                                    |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                                                                                                     | `4747`                                                  | Server port                                                                                                                                                                                                                                                |
| `PUBLIC_URL`                                                                                               | `http://localhost:4747`                                 | Base of the share links returned to clients                                                                                                                                                                                                                |
| `DATABASE_URL`                                                                                             | `postgres://sharedoc:sharedoc@localhost:54329/sharedoc` | Postgres                                                                                                                                                                                                                                                   |
| `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_FORCE_PATH_STYLE` | local RustFS                                            | Object storage for page bodies (any S3: AWS, R2, MinIO, …)                                                                                                                                                                                                 |
| `SESSION_SECRET`                                                                                           | `dev-secret-change-me`                                  | Signs access cookies/tokens for password-protected docs — change in production                                                                                                                                                                             |
| `IMPRESS_NAME`, `IMPRESS_ADDRESS`, `IMPRESS_EMAIL`                                                         | unset                                                   | Who runs this instance, for the Impressum (`/imprint`) and privacy policy (`/privacy`); separate address lines with `\n`. Required for a public deployment in Germany                                                                                      |
| `SOURCE_URL`                                                                                               | `https://github.com/cr0ssing/sharedoc`                  | Source code linked in the footer (AGPL §13); point it at your fork if you run a modified version                                                                                                                                                           |
| `ALLOW_PRIVATE_WEBHOOKS`                                                                                   | `false` (`true` in `.env.example`)                      | Allow webhook targets on private/loopback addresses. Off by default; needed for local webhook demos (e.g. `http://localhost:…`)                                                                                                                            |
| `ALLOW_PRIVATE_AVATARS`                                                                                    | `false`                                                 | Allow avatar pictures (the providers' `picture` claim) on private/loopback addresses. Independent of `ALLOW_PRIVATE_WEBHOOKS`; needed for the local fake provider                                                                                          |
| `PICTURES_MAX_PER_DOC`                                                                                     | `1000`                                                  | Pictures (snapshots of the page and attached images) per document; over the limit a snapshot is left out and images are refused (`0` = none)                                                                                                               |
| `PICTURES_MAX_MB_PER_DOC`                                                                                  | `200`                                                   | Megabytes of pictures per document                                                                                                                                                                                                                         |
| `PDF_CONCURRENCY`                                                                                          | `2`                                                     | PDF conversions at once (each in its own child process)                                                                                                                                                                                                    |
| `PDF_QUEUE`                                                                                                | `8`                                                     | PDF conversions waiting for a slot (≤ 30 s; 2 per client address)                                                                                                                                                                                          |
| `PDF_MEMORY_LIMIT_MB`                                                                                      | `768`                                                   | Memory of one conversion. Linux: a hard kernel limit (`RLIMIT_DATA`) at this + 512 MB (V8's code range, never resident), and the resident memory sampled every 50 ms against it. Elsewhere, or without `/bin/sh`: neither (logged at startup); minimum 384 |
| `PDF_RATE_LIMIT`                                                                                           | `30`                                                    | PDF conversions (uploads and checks) per client address per 10 min                                                                                                                                                                                         |
| `AUTH_PROVIDERS`                                                                                           | unset (login off)                                       | Comma-separated login provider names (`[a-z0-9-]+`); see [Login (optional)](#login-optional)                                                                                                                                                               |
| `AUTH_<NAME>_CLIENT_ID`, `AUTH_<NAME>_CLIENT_SECRET`                                                       | –                                                       | Confidential client at the provider (required per provider)                                                                                                                                                                                                |
| `AUTH_<NAME>_TYPE`, `AUTH_<NAME>_LABEL`                                                                    | `oidc`, the name                                        | `oidc` or `oauth2`; login button text                                                                                                                                                                                                                      |
| `AUTH_<NAME>_ISSUER`                                                                                       | –                                                       | `oidc`: issuer URL; endpoints and keys come from its `/.well-known/openid-configuration`                                                                                                                                                                   |
| `AUTH_<NAME>_SCOPES`                                                                                       | `openid profile email` (`oidc`)                         | Requested scopes; required for `oauth2`                                                                                                                                                                                                                    |
| `AUTH_<NAME>_AUTHORIZATION_URL`, `_TOKEN_URL`, `_USERINFO_URL`                                             | –                                                       | `oauth2`: the endpoints (required); `oidc`: optional overrides of discovery                                                                                                                                                                                |
| `AUTH_<NAME>_CLAIM_SUB`, `_CLAIM_EMAIL`, `_CLAIM_EMAIL_VERIFIED`, `_CLAIM_NAME`, `_CLAIM_PICTURE`          | `sub`, `email`, `email_verified`, `name`, `picture`     | Claim names in the ID token / userinfo response                                                                                                                                                                                                            |
| `AUTH_<NAME>_TRUST_EMAIL`                                                                                  | `false`                                                 | Treat every email from this provider as verified (for providers that send no `email_verified`)                                                                                                                                                             |
| `AUTH_SESSION_TTL`                                                                                         | `30d`                                                   | Lifetime of web sessions and CLI logins, sliding                                                                                                                                                                                                           |
| `MCP_ENABLED`                                                                                              | `true`                                                  | The remote MCP server for AI apps (`/mcp`, and with login `/mcp/account` with its OAuth login, see [MCP server](#mcp-server)); `false` turns the MCP and OAuth endpoints off                                                                               |
| `AUTH_REQUIRE_LOGIN_FOR_UPLOAD`                                                                            | `false`                                                 | `true`: creating a doc needs a login                                                                                                                                                                                                                       |

**Development** (server with reload + Vite dev server):

```sh
pnpm dev              # API on http://localhost:4747, web app on http://localhost:5173 (proxies /api and /d/*/raw)
```

**Production-like** (the server serves the built web app on one port):

```sh
pnpm build && pnpm start          # http://localhost:4747
```

**Production** (Docker): the [`Dockerfile`](./Dockerfile) builds one image with the server and the built web
app; CI publishes it to `ghcr.io/cr0ssing/sharedoc-server` on every push to `main`. [`docker-compose.yaml`](./docker-compose.yaml)
runs it with Postgres and RustFS; put a TLS-terminating reverse proxy in front of the app's port (default
`127.0.0.1:4747`). Set `PUBLIC_URL`, `POSTGRES_PASSWORD`, `S3_SECRET_ACCESS_KEY` and `SESSION_SECRET` in a `.env`
next to it, then `docker compose up -d`. The container only receives the variables the compose file lists
from `.env`; login variables (`AUTH_*`, see below) go into a separate, optional `auth.env` next to it,
which the container receives as a whole.
For a public instance also set `IMPRESS_NAME`, `IMPRESS_ADDRESS` and `IMPRESS_EMAIL`: they fill in the
Impressum (`/imprint`) and the privacy policy (`/privacy`), linked in the footer of the landing page and
in the viewer's "More" menu, next to the source code (`SOURCE_URL`). The texts live in
`apps/web/src/legal/`; update the privacy policy when sharedoc starts storing or sharing new data.
Database migrations and the S3 bucket are created on startup. Run a single replica (realtime rooms live in memory).
`GET /api/health` returns 200 only while Postgres and S3 answer and the web app is served (503 otherwise, with the
failing check named); the image's `HEALTHCHECK`, the compose file and the chart's probes use it, and
`GET /api/health/live` is the dependency-free liveness check.

**Kubernetes**: the Helm chart in [`charts/sharedoc`](./charts/sharedoc) deploys the same image with a bundled
Postgres and RustFS, or against an external Postgres and S3 (see its README).

Other scripts: `pnpm test` (server + CLI + web unit tests; the server's integration tests need `pnpm infra`), `pnpm infra:down`,
`pnpm --filter @sharedoc/web e2e` (headless Chromium against the in-memory mock API, or `BASE_URL=…` for a running server).

## Login (optional)

sharedoc works without accounts. To let people log in (name and avatar in comments, a doc list, per-user
permissions), configure one or more OIDC or plain OAuth2 providers as confidential clients and register
the redirect URI `{PUBLIC_URL}/api/auth/callback/<name>` there. With no `AUTH_PROVIDERS`, none of this
exists. Details: [docs/concept-accounts.md](./docs/concept-accounts.md).

Keycloak (client authentication on, standard flow enabled):

```sh
AUTH_PROVIDERS=keycloak
AUTH_KEYCLOAK_LABEL=Company SSO
AUTH_KEYCLOAK_ISSUER=https://sso.example.org/realms/main
AUTH_KEYCLOAK_CLIENT_ID=sharedoc
AUTH_KEYCLOAK_CLIENT_SECRET=…
# Redirect URI: https://docs.example.org/api/auth/callback/keycloak
```

authentik (OAuth2/OpenID provider, confidential client, with a signing key selected so ID tokens are
RS256-signed):

```sh
AUTH_PROVIDERS=authentik
AUTH_AUTHENTIK_ISSUER=https://auth.example.org/application/o/sharedoc/
AUTH_AUTHENTIK_CLIENT_ID=…
AUTH_AUTHENTIK_CLIENT_SECRET=…
# authentik's default email mapping may report email_verified=false: map the claim, or trust it here.
AUTH_AUTHENTIK_TRUST_EMAIL=true
# Redirect URI: https://docs.example.org/api/auth/callback/authentik
```

Accounts with the same **verified** email are merged across providers, so every configured provider
(and every `TRUST_EMAIL`) is trusted to verify emails. Startup refuses an incomplete provider; discovery
is fetched lazily, so a provider that is down does not keep sharedoc from starting. Avatars are fetched
from the `picture` claim through the same address checks as webhooks (private addresses only with
`ALLOW_PRIVATE_AVATARS=true`). For local development, `pnpm --filter @sharedoc/server fake-idp` runs a fake
provider and prints the variables to use; its avatars are served from 127.0.0.1, so set
`ALLOW_PRIVATE_AVATARS=true` to see them.

An identity is the provider name, the provider's authority (the OIDC issuer, or for `oauth2` the origin
of the userinfo endpoint) and the subject. Pointing a provider name at another issuer or host (or changing
`AUTH_<NAME>_ISSUER` to a different issuer) therefore makes its users new identities: they get new
accounts, unless they are merged again by verified email.

On `https` instances the session cookie is `__Host-sd_session` (and the login state cookie
`__Host-sd_login`): browsers accept these names only with `Secure`, `Path=/` and no `Domain`, so a sibling
subdomain cannot plant a session of its own. On plain `http` (local development) they are `sd_session` and
`sd_login`. Logging out, revoking a token and the expiry of a session also close the realtime connections
that token opened.

## MCP server

AI apps that speak MCP (Claude, Cursor, VS Code, …) can use sharedoc without the CLI: the server is a
remote MCP server (Streamable HTTP, stateless) with the CLI's operations as tools (`upload_doc`,
`list_comments`, `reply_comment`, `share`, …) and the prompts `sharedoc-publish` and `sharedoc-review`.

- `https://docs.example.org/mcp` never asks for a login: anonymous like the website, or as an account with
  `Authorization: Bearer sdp_…` (an API token) or `sdu_…`.
- `https://docs.example.org/mcp/account` (only with login on) always needs one: the app gets a 401 with the
  MCP authorization challenge and runs the OAuth login (sharedoc is the authorization server: dynamic
  client registration and client ID metadata documents, PKCE). The user logs in in the browser and approves
  the app on a consent page; the app gets an **MCP login** (`sdm_…`), sliding like a CLI login
  (`AUTH_SESSION_TTL`), listed and revocable under MCP logins on the account page.

Client configuration (the account page shows it with this server's URL):

```json
{ "mcpServers": { "sharedoc": { "type": "http", "url": "https://docs.example.org/mcp/account" } } }
```

The session cookie never authenticates an MCP request, and requests with a foreign `Origin` are refused.
`MCP_ENABLED=false` turns it all off. Details: [ARCHITECTURE.md](./ARCHITECTURE.md#mcp-server).

## Quality checks

```sh
pnpm typecheck        # tsc in every package
pnpm lint             # ESLint over the repo (pnpm lint:fix to autofix)
pnpm format           # Prettier: rewrite files
pnpm format:check     # Prettier: verify only
pnpm doctor           # react-doctor on apps/web
pnpm check            # typecheck + lint + format:check + doctor
```

## The user journey

The CLI has no default server: set one once with `sharedoc config set api-url http://localhost:4747`
(or `SHAREDOC_API_URL`), or pass `--api-url` to each command.
From this repo, build the CLI (`pnpm build`, or just `pnpm --filter sharedoc build`) and run
`node packages/cli/dist/cli.js …`, or define an alias from the repo root:
`alias sharedoc="node $PWD/packages/cli/dist/cli.js"`. (A workspace package's own bin is not linked
into the workspace, so `pnpm --filter sharedoc exec sharedoc` does not work; it would also run in
`packages/cli/`, breaking relative paths.) Published, it is `npx sharedoc …`. Below, `sharedoc`
stands for any of these.

**1. An agent publishes a write-up.**

```sh
sharedoc check report.md                 # dry run against the HTML policy: "Ready." or the issues
sharedoc upload report.md --title "Q3 pricing proposal" --expires 2w
# Created  http://localhost:4747/d/k3x9p2m7q1ab
#   Edit link: http://localhost:4747/d/k3x9p2m7q1ab/edit#sde_…  (owner rights — share only with co-owners)
#   Raw:       http://localhost:4747/d/k3x9p2m7q1ab/raw
#   Doc ID:    k3x9p2m7q1ab
#   Version:   1
#   ...
#   Edit token saved to ~/.sharedoc/docs.json
# Update: npx sharedoc upload /home/me/report.md
```

Agents use `--json` and get the full `UploadReceipt`. A folder with `index.html` / `index.md` becomes a
multi-page doc; a `.pdf` (up to 20 MB, 100 pages) is converted into pages with selectable text and its
original stays downloadable; `-` reads stdin. Add `--password <pw>` to require a password (on a re-upload it is
applied atomically with the new version). Uploaded pages may use inline scripts, but their CSP blocks
remote scripts and network requests (`connect-src 'none'`), so `fetch`/XHR and remote imports don't work.

**2. The agent shares the link** (`/d/<id>`) with the humans.

**3. Humans comment in the browser.** They pick a display name once, then select text or switch to
element mode to comment on a table, chart or section; reply, react, resolve. Everyone on the page sees
each other's cursors and comments live; anyone can follow another reader or "bring everyone" to their
position.

**4. The agent reads the feedback.**

```sh
sharedoc comments list k3x9p2m7q1ab               # readable thread view of open threads
sharedoc comments list k3x9p2m7q1ab --json        # CommentListResponse for parsing
```

(or register a webhook to be notified: `sharedoc webhooks add <doc> <url> --secret <s>`; private and
loopback URLs are rejected unless the server runs with `ALLOW_PRIVATE_WEBHOOKS=true`).

**5. The agent edits the source and uploads a new version** — same command, same link:

```sh
sharedoc upload report.md
# Updated  http://localhost:4747/d/k3x9p2m7q1ab
#   Version:   2
#   Comments:  3 anchored, 1 outdated
```

Threads are re-anchored to the new version; ones whose text disappeared are kept as "outdated".
Open browsers switch to the new version live.

**6. The agent replies and resolves.**

```sh
sharedoc comments reply k3x9p2m7q1ab c_8fj2... "Added the Q4 numbers in v2."
sharedoc comments resolve k3x9p2m7q1ab c_8fj2...
sharedoc comments add k3x9p2m7q1ab "Is this still accurate?" --quote "grew 40% year over year"
```

The reply appears immediately in every open browser. Agents name themselves after their product
(`--name Claude`, `SHAREDOC_NAME`, the MCP `name`): Claude, Codex, ChatGPT, Gemini, Antigravity, Grok, Copilot or Cursor get the product's logo as
their avatar in the viewer.

Owner actions (with the edit token on the uploading machine, or the edit link passed as `<doc>`):
`upload --doc`, `protect`, `expire`, `delete`, `webhooks`. See
[packages/cli/README.md](./packages/cli/README.md) for every command, environment variable and raw
`curl` examples of the HTTP API, and `packages/cli/skills/` for the agent skills (`sharedoc-publish`,
`sharedoc-review`). The server also serves agent instructions at `/llms.txt` and `/skill.md`, and is a
remote MCP server for AI apps (see [MCP server](#mcp-server)).

## Repository layout

```
ARCHITECTURE.md        design + API contract
packages/shared/src    zod schemas and types shared by server, web and CLI
apps/server/src        API, WebSocket rooms, policy, Markdown rendering, PDF conversion (src/pdf), re-anchoring, webhooks, sweeper
apps/web/src           viewer + commenting UI
packages/cli           sharedoc CLI, tests, skills
docker-compose.dev.yaml  local Postgres + S3 (host ports)
docker-compose.yaml    production stack (app image + Postgres + S3)
Dockerfile             production image (server + built web app)
charts/sharedoc        Helm chart (app + optional bundled Postgres and S3)
```
