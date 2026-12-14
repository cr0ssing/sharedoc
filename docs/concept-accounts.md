# Concept: optional login and accounts

Status: concept, not implemented. Companion to [ARCHITECTURE.md](../ARCHITECTURE.md).

sharedoc stays usable exactly as today without login: anonymous uploads, share links, edit tokens,
passwords, comments under a free-text name. An operator can configure one or more login providers
(OIDC or plain OAuth2; Keycloak and authentik are the reference targets) through environment
variables. With no provider configured, none of the account features exist: no login button, no new
endpoints answering, and no behaviour change apart from the wider webhook rule (see Webhooks).

Logging in adds:

- name and avatar from the provider, in comments and presence
- an account doc list: docs you own, were granted, edit, or recently opened
- personal folders for that list, in the web app and the CLI
- last activity, your role and the owners of each doc
- per-user permissions on docs, and docs restricted to named users

## Decisions

| Topic              | Decision                                                                                                                                                                                                                                                    |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Optional           | Auth is off unless `AUTH_PROVIDERS` is set. Everything that works today works without login, on instances with and without providers.                                                                                                                       |
| Providers          | Several at once, each `oidc` (discovery from an issuer) or `oauth2` (explicit endpoints and claim mapping). The login screen shows one button per provider.                                                                                                 |
| Accounts           | A user has one or more identities `(provider, subject)`. Identities with the same **verified** email are merged into one account, across providers.                                                                                                         |
| Identity           | Name and avatar come from the provider, are refreshed at every login and cannot be edited in sharedoc. Comments and presence of accounts are marked as signed in; guests cannot produce that mark.                                                          |
| Roles              | `viewer` (read, comment), `editor` (plus new versions, title, description), `owner` (plus permissions, link mode, password, expiry, delete).                                                                                                                |
| Webhooks           | Anyone who can open a doc can add webhooks and list or remove the ones they added. Editors, owners and the edit token list and remove all of them.                                                                                                          |
| Ownership          | Only an upload made while logged in (web, CLI, API token) creates an owner. Anonymous uploads stay ownerless forever; holding their edit token never makes an account an owner.                                                                             |
| Link mode          | Per doc: `link` (anyone with the link, today's behaviour, default) or `restricted` (only granted users, logged in). Only docs with an owner can be restricted.                                                                                              |
| Edit token         | Always valid, never rotated. On an ownerless doc it keeps today's full powers. On a doc with an owner it is reduced to editor rights. It cannot manage permissions or the link mode. It opens the doc in either link mode and skips the password.           |
| Passwords          | Gate link visitors only. Granted users and the edit token skip the password. Restricted docs have no password.                                                                                                                                              |
| Granting           | By email address. An existing account gets the role at once; otherwise the grant is pending and applies at that person's first login with that verified email. sharedoc sends no mail; the owner passes on the link.                                        |
| Access requests    | A logged-in user without a grant sees "Request access" on a restricted doc. Owners see pending requests in the share dialog and the doc list.                                                                                                               |
| Doc list           | "My docs": owned, granted, and docs you hold edit access to. Docs you only opened go to a separate, capped "Recent" list and can be pinned into "My docs".                                                                                                  |
| Folders            | Personal and nested. Each user files a doc in at most one of their own folders. Folders are private until shared; a shared folder's contents are common to its members, with roles capped by the doc rights of whoever filed each doc (see Shared folders). |
| Activity           | Last activity is the newest of: new version, new comment or reply, resolve or reopen, with the actor. The list also shows an unread mark (changed since you last opened it) and the number of open threads.                                                 |
| CLI login          | Device-code flow run by sharedoc itself: the CLI prints a URL and a code, the user approves in any browser. The CLI gets a sharedoc-issued token, stored in `~/.sharedoc/auth.json`. It never sees provider tokens.                                         |
| API tokens         | Personal access tokens for agents and CI, created in the account page or the CLI, optional expiry, sent as `Authorization: Bearer`.                                                                                                                         |
| CLI comments       | Attributed to an agent of the account: the agent's own name (`--name` / config) plus "for <account name>", verified through the account.                                                                                                                    |
| Local docs         | After the first login the web app and the CLI offer to add the docs they hold edit tokens for to the account.                                                                                                                                               |
| Upload restriction | `AUTH_REQUIRE_LOGIN_FOR_UPLOAD=true` makes creating a doc require a login. Viewing, commenting and updating with an edit token stay open. Off by default.                                                                                                   |
| Account deletion   | Self-service. Docs the user solely owns are deleted; co-owned docs stay with the other owners; the user's comments keep the name and lose the account link.                                                                                                 |
| Transfer           | An owner can make another user owner and step down. A doc with owners always keeps at least one.                                                                                                                                                            |

## Permission matrix

"Link visitor" is anyone with the URL of a doc in `link` mode (after the password, if one is set).

| Action                                          | Link visitor | Viewer | Editor | Owner | Edit token, ownerless doc | Edit token, owned doc |
| ----------------------------------------------- | ------------ | ------ | ------ | ----- | ------------------------- | --------------------- |
| Open, read, download, comment, react            | yes          | yes    | yes    | yes   | yes                       | yes                   |
| Open a `restricted` doc                         | no           | yes    | yes    | yes   | not applicable            | yes                   |
| Skip the password                               | no           | yes    | yes    | yes   | yes                       | yes                   |
| Upload a new version, set title and description | no           | no     | yes    | yes   | yes                       | yes                   |
| Password, expiry                                | no           | no     | no     | yes   | yes                       | no                    |
| Add webhooks; list and remove your own          | yes          | yes    | yes    | yes   | yes                       | yes                   |
| List and remove all webhooks                    | no           | no     | yes    | yes   | yes                       | yes                   |
| Edit or delete other people's comments          | no           | no     | no     | yes   | yes                       | no                    |
| Delete the doc                                  | no           | no     | no     | yes   | yes                       | no                    |
| Grant roles, link mode, transfer                | no           | no     | no     | yes   | no                        | no                    |

Consequences worth knowing:

- A restricted doc is only as closed as its edit link. The share dialog says so and labels the link
  "Edit link (editor rights, also opens this restricted doc)".
- An anonymous doc cannot be converted into an owned one. Its uploader re-uploads it while logged in
  (`sharedoc upload --new`) to get an owned doc at a new link.
- Owned docs lose token-based deletion, password and expiry changes. Agents that need those use an
  API token of an owner. Webhooks keep working with the edit token on every doc.

## Configuration

Providers are named in `AUTH_PROVIDERS`; each name namespaces its variables. The redirect URI to
register at the provider is `{PUBLIC_URL}/api/auth/callback/<name>`.

| Variable                                                                                          | Purpose                                                                                                                     |
| ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `AUTH_PROVIDERS`                                                                                  | Comma-separated provider names (`[a-z0-9-]+`). Unset or empty: login is off.                                                |
| `AUTH_<NAME>_TYPE`                                                                                | `oidc` (default) or `oauth2`.                                                                                               |
| `AUTH_<NAME>_LABEL`                                                                               | Button text, default the name.                                                                                              |
| `AUTH_<NAME>_CLIENT_ID`, `AUTH_<NAME>_CLIENT_SECRET`                                              | Confidential client at the provider.                                                                                        |
| `AUTH_<NAME>_ISSUER`                                                                              | `oidc`: issuer URL; endpoints and keys come from `/.well-known/openid-configuration`.                                       |
| `AUTH_<NAME>_SCOPES`                                                                              | Default `openid profile email` (`oidc`); required for `oauth2`.                                                             |
| `AUTH_<NAME>_AUTHORIZATION_URL`, `_TOKEN_URL`, `_USERINFO_URL`                                    | `oauth2`: explicit endpoints. Also accepted for `oidc` to override discovery.                                               |
| `AUTH_<NAME>_CLAIM_SUB`, `_CLAIM_EMAIL`, `_CLAIM_EMAIL_VERIFIED`, `_CLAIM_NAME`, `_CLAIM_PICTURE` | Claim names in the ID token / userinfo response. Defaults: `sub`, `email`, `email_verified`, `name`, `picture`.             |
| `AUTH_<NAME>_TRUST_EMAIL`                                                                         | `true`: treat every email from this provider as verified, for providers that do not send `email_verified`. Default `false`. |
| `AUTH_SESSION_TTL`                                                                                | Lifetime of web sessions and CLI logins, sliding. Default `30d`.                                                            |
| `AUTH_REQUIRE_LOGIN_FOR_UPLOAD`                                                                   | `true`: `POST /api/docs` needs a login. Default `false`.                                                                    |

Startup validates the configuration and refuses to start on an incomplete provider (a login button
that cannot work is worse than a clear error). OIDC discovery is fetched lazily and cached, so a
provider that is down at boot does not keep sharedoc from starting.

Keycloak:

```sh
AUTH_PROVIDERS=keycloak
AUTH_KEYCLOAK_LABEL=Company SSO
AUTH_KEYCLOAK_ISSUER=https://sso.example.org/realms/main
AUTH_KEYCLOAK_CLIENT_ID=sharedoc
AUTH_KEYCLOAK_CLIENT_SECRET=…
```

authentik:

```sh
AUTH_PROVIDERS=authentik
AUTH_AUTHENTIK_ISSUER=https://auth.example.org/application/o/sharedoc/
AUTH_AUTHENTIK_CLIENT_ID=…
AUTH_AUTHENTIK_CLIENT_SECRET=…
# authentik's default email scope mapping may report email_verified=false; either map the claim
# in authentik or trust the provider here:
AUTH_AUTHENTIK_TRUST_EMAIL=true
```

Plain OAuth2 (example: a provider without OIDC):

```sh
AUTH_PROVIDERS=forge
AUTH_FORGE_TYPE=oauth2
AUTH_FORGE_AUTHORIZATION_URL=https://forge.example.org/login/oauth/authorize
AUTH_FORGE_TOKEN_URL=https://forge.example.org/login/oauth/access_token
AUTH_FORGE_USERINFO_URL=https://forge.example.org/api/v1/user
AUTH_FORGE_SCOPES=read:user
AUTH_FORGE_CLAIM_SUB=id
AUTH_FORGE_CLAIM_NAME=full_name
AUTH_FORGE_CLAIM_PICTURE=avatar_url
AUTH_FORGE_TRUST_EMAIL=true
```

The same variables go into `.env.example`, `docker-compose.yaml` and the Helm chart
(`auth.providers[]` in `values.yaml`, client secrets in the chart's secret).

`GET /api/about` gains `auth: { providers: [{ name, label }], requireLoginForUpload } | null`, so the
web app and the CLI know whether to show anything account-related.

## Login

### Web

1. `GET /api/auth/login/<name>?returnTo=/d/abc` creates `state`, a PKCE verifier and (OIDC) a `nonce`,
   stores them in a short-lived signed cookie and redirects to the provider. `returnTo` must be a
   same-origin path.
2. `GET /api/auth/callback/<name>` checks `state`, exchanges the code, validates the ID token (OIDC:
   signature via JWKS, issuer, audience, nonce, expiry) or calls the userinfo endpoint (OAuth2), and
   maps the claims.
3. The server finds or creates the user (see Accounts), applies pending grants for the verified
   email, creates a session and redirects to `returnTo`.

The session is an opaque random token in the cookie `sd_session` (`HttpOnly`, `SameSite=Lax`,
`Secure` in production, `Path=/`); Postgres stores its SHA-256. Sessions are revocable and listed in
the account page. The existing Origin rule for the access cookie applies to the session cookie too:
it is ignored on state-changing requests and WebSocket upgrades from a foreign `Origin`. Documents
keep rendering in an opaque-origin sandbox with `connect-src 'none'`, so document scripts can neither
read nor use the session.

Provider tokens are used once at login and then discarded. sharedoc does not keep refresh tokens and
does not call the provider again until the next login. A user removed at the provider therefore keeps
access until the session expires (`AUTH_SESSION_TTL`) or an operator deletes the account. Logout ends
the sharedoc session only.

Library: `oauth4webapi` (or `openid-client` on top of it) covers discovery, PKCE, ID-token validation
and plain OAuth2 code exchange without a framework.

### Accounts

- Lookup by `(provider, subject)`. If found: refresh name, avatar and email from the claims.
- Otherwise, if the email is verified and a user with that email exists: attach the new identity to
  that user (merge by verified email).
- Otherwise create a user.
- A login without a verified email still works. Such an account is keyed on its identity alone,
  never merges, and cannot receive grants by email; the account page explains why.

Merging means every configured provider is trusted to verify emails. `AUTH_<NAME>_TRUST_EMAIL` is an
explicit statement of that trust for providers that do not say so themselves.

The avatar is fetched once per login from the `picture` claim (size cap, image types only, through
the same SSRF guard as webhooks), stored in S3 and served as `/api/users/<id>/avatar`. Viewers'
browsers never contact the provider's host. No picture: coloured initials, as today.

### CLI

```
$ sharedoc login
Open https://docs.example.org/activate and enter the code  WDJB-MJHT
(or open https://docs.example.org/activate?code=WDJB-MJHT)
Waiting for approval… logged in as Robin Lamberti. Token saved to ~/.sharedoc/auth.json
```

1. `POST /api/auth/device` `{ deviceName }` → `{ deviceCode, userCode, verificationUrl, interval, expiresIn }`.
2. The user opens `/activate` in any browser, logs in to sharedoc if needed, sees the device name and
   the requesting address, and approves or denies.
3. The CLI polls `POST /api/auth/device/token` `{ deviceCode }` → `authorization-pending`, `denied`,
   `expired`, or `{ token, user }`.

Codes live 10 minutes, are single-use, and both endpoints are rate limited per address. This flow is
sharedoc's own, so it needs no device-grant support and no second client at the provider, and works
the same for OIDC and OAuth2.

Tokens:

| Kind                  | Prefix | Created by                      | Lifetime                    |
| --------------------- | ------ | ------------------------------- | --------------------------- |
| CLI login             | `sdu_` | `sharedoc login`                | `AUTH_SESSION_TTL`, sliding |
| Personal access token | `sdp_` | account page, `sharedoc tokens` | chosen at creation, or none |
| MCP login             | `sdm_` | an AI app's MCP OAuth login     | `AUTH_SESSION_TTL`, sliding |

Both are opaque, stored hashed, shown once, sent as `Authorization: Bearer …`, and carry the full
rights of the account. `~/.sharedoc/auth.json` (mode 0600, written under the existing lock) holds one
entry per API URL: `{ apiUrl, token, user: { id, name, email } }`. The CLI sends a token only to the
API URL it was issued for, as it already does for edit tokens. `SHAREDOC_TOKEN` overrides the file
(for CI). `sharedoc logout` revokes the token on the server and removes the entry.

Without a token the CLI behaves exactly as today.

### MCP (AI apps)

The remote MCP server (`/mcp`, `/mcp/account`; ARCHITECTURE.md "MCP server") logs apps in with OAuth 2.1,
sharedoc being the authorization server: the app registers (dynamic client registration or a client ID
metadata document), opens `/api/oauth/authorize` in the browser with PKCE, the user logs in to sharedoc if
needed and approves the app on `/authorize` (client name, marked as self-declared for registered clients,
the redirect host, and that it gets the full rights of the account), and the app exchanges the code for an
**MCP login** (`sdm_…`). It is listed under "MCP logins" on the account page and revocable there.

Decisions:

- An MCP login has no more rights than a CLI login, and fewer: it is accepted only by the MCP endpoints
  (REST refuses `sdm_`), and the MCP tools cannot list, create or revoke tokens, delete the account, or
  approve device codes and OAuth consents (those need a browser session).
- MCP logins count toward `LIMITS.maxTokensPerUser` together with API tokens and CLI logins (checked when
  the user approves, and again when the code is redeemed).
- An MCP login works only on the MCP endpoint it was authorized for (`/mcp/account`, or `/mcp`); API
  tokens and CLI logins work on both.
- A bearer token that does not authenticate is refused on the MCP endpoints, also while login is off; a
  request is never quietly served anonymously instead.
- Every authorization creates a new MCP login, also for a client that is already connected (like a second
  `sharedoc login`); old ones stay until they expire or are revoked.
- No refresh tokens: the login slides like a CLI login and the app logs in again when it expires.
- On `/mcp` without login, API tokens and CLI logins work as bearer tokens too; the session cookie never
  authenticates an MCP request.

## Identity in comments and presence

`Author` gains a server-set field; clients cannot send it:

```ts
account?: { id: string; name: string; avatarUrl: string | null }
```

- **Browser, logged in**: `author.name` is forced to the account name, `kind: human`. The name dialog
  is not shown and "rename" is gone from the menu.
- **CLI or API token**: `author.name` and `kind: agent` stay the agent's own (`--name`, config);
  `account` names who it acts for. The viewer shows "Claude · for Robin Lamberti" with Robin's avatar
  badge.
- **Guest**: unchanged, no `account`. A guest who types an account holder's name gets no badge.

"Own comment" (edit, delete, reaction toggle) is decided by the account id when the comment has one,
by the client id otherwise. Comments made before logging in stay tied to that browser's client id.

Realtime: the upgrade authenticates with the session cookie (allowed origins only) or a bearer token.
For accounts the server ignores the name in `hello` and adds `account` to the peer. When a user's
grant is removed, or a doc becomes restricted, the server closes the affected connections.

## Doc access

`checkAccess` becomes a role resolution with these inputs: the session or bearer token, the edit
token, and the existing password / access-token / cookie checks.

```
role = owner | editor | viewer | none
1. member of the doc          → that role
2. valid edit token           → owner if the doc has no owner, else editor (the higher of 1 and 2 wins)
3. link mode `link`           → viewer, after the password check if a password is set
4. otherwise                  → none
```

`DocMeta` gains `role`, `linkMode`, `owners: [{ id, name, avatarUrl }]` and keeps `owner: boolean`
(true for the owner role) for existing clients. A restricted doc without access answers with the
locked shape plus `reason: "restricted"`, and `canRequestAccess` when the caller is logged in. The
viewer then shows "log in" (anonymous) or "request access" (logged in) instead of the password form.

Every access by a logged-in user is recorded for the doc list (see below). Access with an edit token
by a logged-in user records a `token` grant: the server remembers that this account proved possession
of the token, and from then on gives it the token's rights without the token, on every device. The
token itself is not stored (the server only ever has its hash). Since tokens are never rotated, this
is equivalent to holding the token.

## Webhooks

Anyone with access to a doc can register webhooks for it: link visitors (after the password), every
role, and the edit token. What differs is whose webhooks they can see and remove.

- **Creator**: a webhook belongs to the account that created it. An anonymous creator instead gets a
  **webhook token** (`sdw_…`) once, in the create response; the server stores its hash. The CLI saves
  it next to the doc in `~/.sharedoc/docs.json` and sends it for `webhooks list` / `remove`.
- **Own webhooks**: creators list and remove their own, identified by account or by webhook token.
- **All webhooks**: editors, owners and the edit token list and remove every webhook of the doc.
  Target URLs and secrets of other people's webhooks are never shown to plain readers.
- **Limits**: today's 5 per doc becomes 5 per creator, with a higher cap per doc (e.g. 50), so one
  reader cannot use up the doc's allowance. Creation is rate limited per address.
- **Losing access ends delivery**: a webhook is delivered only while its creator could still open the
  doc. Removing a member's grant removes their webhooks. Switching a doc to restricted, or setting or
  changing its password, removes the webhooks of anonymous creators (their access cannot be
  re-checked); those of members and of the edit token stay.

The SSRF guard, signing and events are unchanged.

This is the one change that also reaches instances without login: there, too, readers can add
webhooks and manage their own, while the edit token keeps managing all of them.

## Doc list, recent, folders

**My docs** contains a doc when you are a member (owner, editor, viewer), hold a `token` grant, or
pinned it. **Recent** contains the last 50 docs you opened that are not in My docs. Entries can be
removed from either list; removing a membership entry means leaving the doc (not possible for the
last owner).

Each row shows: title, your role, owners (or "no owner"), link mode, last activity ("Ana commented
2 h ago"), unread mark, open thread count, expiry if set, and for restricted docs the number of
pending access requests if you are an owner.

- **Last activity** is stored on the doc (`last_activity_at`, kind, actor name) and updated in the
  same transaction as the version, comment or resolve.
- **Unread** compares the doc's current version and newest comment sequence with what the user had
  seen when they last opened it.
- **Open threads** is counted in the list query.

Folders form a tree per user. A doc is in one folder or at the top level; Recent entries have no
folder until pinned. Deleting a folder moves its content to its parent. Names are unique among
siblings, so the CLI can address folders as paths (`clients/acme`).

Web: the landing page keeps the upload panel; logged in, it shows My docs with the folder tree and
Recent below, replacing today's "docs created in this browser" list (which remains for anonymous
use). New routes: `/account` (profile, sessions, CLI logins, API tokens, delete account) and
`/activate` (device approval). The top bar gets an account menu, or "Log in" when providers exist.

### Shared folders (workspaces)

A folder is personal until its owner shares it: its creator is its implicit owner and nothing is
stored. Sharing works like doc sharing: owners add people by email (an account with that verified
email gets the role at once, otherwise a pending invite applies at that person's next login with it;
sharedoc sends no mail), change roles and remove people; every member may leave. Existing folders can
be shared; their docs, subfolders and every doc's own grants and links stay as they are.

A shared folder and everything below it form a **workspace**: its docs and subfolders are common to
everyone with a role there (a personal folder files docs only for its creator). Roles carry over to
subfolders; a member's role on a folder is the highest of their grant there and on its ancestors.
Invited co-owners have the same rights as the creator, and a workspace always keeps an owner
(`409 last-owner`).

| Folder role | Allows                                                                                                                               |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| viewer      | Browse the folder, open and comment on its docs                                                                                      |
| editor      | Also edit its docs (new versions, title, description), upload into it, create and rename subfolders, move docs and folders within it |
| owner       | Also share it (people, invites, links), move docs or folders out of it, remove docs from it, delete folders                          |

Only owners take things out: an editor who filed or uploaded a doc cannot remove it or move it out of
the workspace again. Taking a subfolder (with everything in it) out of the workspace, to the top level,
a personal folder or another workspace, needs the owner role on the workspace's top folder: someone
made owner of only a subfolder can share that subfolder, but could otherwise move the workspace's docs
into it and walk away with them. They keep their own rights on the doc itself (a doc owner can still share or
delete it).

**What a folder gives on its docs.** A placement records the folder, the doc and who filed it (the
contributor). Through a placement a member gets min(their folder role, the contributor's own rights
on the doc now); the effective role is the highest of their own rights and every placement they reach:

```
effective = max(own rights, max over placements of min(folder role, contributor's own rights))
```

A contributor's own rights are their grant (or edit link) on the doc, or viewer for a doc anyone with
the link can open. When they lose them (grant removed, doc restricted, password changed) every
placement of theirs passes on less at once; an entry nobody can open any more shows as "unavailable"
(owners can remove it). Folder roles never grant doc sharing, link mode or transfer, never reveal the
edit link and do not let anyone register webhooks.

Only independent document owners can permanently delete a document, change its password or set its
expiry. Folder owners can remove it from the workspace. Leaving the workspace or losing membership
keeps contributions in place and preserves each uploader's own access. Moving items between
subfolders can change who sees them when those subfolders have additional members or links.

**Folder links.** Owners create a viewer and an editor link per folder, copy, replace (the old link
stops working at once, live connections close) and revoke them. A link opens the folder's whole
subtree without login: browse it (`/f/<id>#<token>`, the token stays in the fragment), read and comment
on its docs, and with an editor link edit them. Uploading and organising need a login; a logged-in
visitor's link role then counts like a grant, without making them a member. The web app exchanges the
link for an HttpOnly cookie (POST /api/folder-links/access) and keeps the link in the browser, so the
folder and its docs stay open across visits and logins.

**New uploads into a shared folder** are restricted by default (only the folder's people and people
added to the doc can open them); anyone-with-the-link has to be chosen. The uploader owns the doc and
keeps it and its edit link after leaving the workspace.

Web: My docs lists the workspaces shared with you at the top level; menus offer only what your role
allows (move within, remove and move out for owners), drag and drop follows the same rules, the share
dialog holds people and links, and a shared folder's page `/f/<id>` serves link recipients and members.
CLI: `folders share`, `folders links`, `folders open`, `folders unfile`, `move --from`, `--folder-link`.
MCP: `folder_share`, `folder_links`, `folder_contents`, `unfile_doc`, `move_doc` (`from`), and `folderLink`
on the doc tools, `upload_doc`, `move_doc` and `folders`.

CLI and MCP name folders with one resolver: the caller's tree (path or id; a name matching several
folders is refused as ambiguous), then, with a folder link, the linked folder's subtree (by id, or by a
path starting with the linked folder's name), read through `GET /api/folders/:id/contents`. So a
logged-in holder of an editor link uploads into, creates and renames subfolders in and moves docs within
the linked folder although it is not in their tree; anonymous holders only read, comment and (editor)
edit. A folder link is sent only to its own server (a bare `sdf_…` token only to the configured API URL)
and never shown in output. Moving a doc to a personal folder or the top level takes it out of the shared
folder only for an owner of that folder; anyone else files it in their own doc list and it stays there
(`movedOut: false`). An explicit `--from` / `from` always means moving out (owners).

**Import of local docs**: after login the web app (localStorage) and the CLI (`docs.json`) offer
"Add N docs from this device to your account". Accepting sends each edit token once; the server
verifies it and records a `token` grant. Local storage is left as it is.

## Sharing

The share dialog of an owner gets a "People" section:

- link mode switch: "Anyone with the link" / "Only people added below"
- add by email with a role; rows show name and avatar, or "pending" for emails without an account
- change role, remove, "make owner"; owners can step down while another owner exists
- pending access requests with approve (choose role) / decline

Pending grants are matched at every login against the verified email, case-insensitively. Switching
to restricted removes the password and disconnects peers without a grant.

## Data model

New tables (ids are nanoids like doc ids):

```
users            id, email (unique where verified), email_verified, name, avatar_key, created_at, last_login_at
user_identities  provider, subject, user_id                                    PK (provider, subject)
auth_tokens      id, token_hash (unique), user_id, kind (session|cli|pat|mcp), name, created_at, last_used_at, expires_at,
                 oauth_client_id, oauth_resource (MCP logins)
oauth_clients    id, name, redirect_uris, client_ip, created_at, last_authorized_at      (dynamic registrations)
oauth_requests   id_hash, browser_hash, client_id, client_name, client_kind, redirect_uri, code_challenge,
                 state, resource, created_at, expires_at                                 (pending consents, 10 min)
oauth_codes      code_hash, user_id, client_id, client_name, redirect_uri, code_challenge, resource,
                 token_id, created_at, expires_at                                        (60 s, single use)
device_codes     device_code_hash, user_code, device_name, client_ip, user_id (null until approved), status, expires_at
doc_members      doc_id, user_id, role (owner|editor|viewer|token), granted_by, created_at   PK (doc_id, user_id)
doc_invites      doc_id, email, role, granted_by, created_at                   PK (doc_id, email)
access_requests  doc_id, user_id, created_at                                   PK (doc_id, user_id)
folders          id, user_id, parent_id, name, shared_at (null = personal)     UNIQUE (user_id, parent_id, name)
folder_members   folder_id, user_id, role (owner|editor|viewer), granted_by, created_at   PK (folder_id, user_id)
folder_invites   folder_id, email (lower-cased), role, granted_by, created_at  PK (folder_id, email)
folder_docs      folder_id, doc_id, added_by (contributor), created_at         PK (folder_id, doc_id)
folder_links     id, folder_id, role (viewer|editor), nonce, created_by, created_at   UNIQUE (folder_id, role)
user_docs        user_id, doc_id, folder_id, listed (my docs | recent), last_opened_at,
                 seen_version, seen_comment_seq                                PK (user_id, doc_id)
```

Changed tables:

```
docs       + link_mode text NOT NULL DEFAULT 'link'
           + last_activity_at, last_activity_kind, last_activity_by, last_comment_seq
comments   + author_user_id (null for guests; SET NULL when the account is deleted)
reactions  + author_user_id
webhooks   + created_by_user_id (null for anonymous creators), manage_token_hash (anonymous creators),
             via_edit_token boolean
```

All foreign keys to `docs` cascade, so expiry and deletion clean up as today. The sweeper also drops
expired tokens and device codes, and expired OAuth requests and codes and unused client registrations. Migrations stay additive and idempotent, so an instance can turn
login on and off without a schema step.

## HTTP API additions

All are absent (404) while login is off, except the extended `/api/about`.

| Method & path                                                 | Auth           | Purpose                                                                       |
| ------------------------------------------------------------- | -------------- | ----------------------------------------------------------------------------- |
| `GET /api/auth/login/:provider?returnTo=`                     | –              | Start the provider redirect                                                   |
| `GET /api/auth/callback/:provider`                            | –              | Finish login, set `sd_session`                                                |
| `POST /api/auth/logout`                                       | session        | End the session                                                               |
| `POST /api/auth/device`, `POST /api/auth/device/token`        | –              | CLI device flow                                                               |
| `GET /api/auth/device/:userCode`, `POST …/approve\|deny`      | session        | Approval page                                                                 |
| `GET /api/me`, `DELETE /api/me`                               | account        | Profile; delete the account                                                   |
| `GET /api/me/tokens`, `POST`, `DELETE …/:id`                  | account        | Sessions, CLI logins and API tokens (creating a PAT returns it once)          |
| `GET /api/me/docs?folder=&list=mine\|recent`                  | account        | Doc list rows                                                                 |
| `PATCH /api/me/docs/:id`, `DELETE`                            | account        | Move to a folder, pin, remove from the list / leave                           |
| `POST /api/me/docs/import`                                    | account        | `{ docs: [{ id, editToken }] }` → `token` grants                              |
| `GET /api/me/folders`, `POST`, `PATCH …/:id`, `DELETE`        | account        | Folder tree (`shared` marks shared folders)                                   |
| `GET /api/folders/:id/members`                                | member         | Your role, members (direct / inherited role), invites (owners only)           |
| `PUT /api/folders/:id/members`                                | owner          | `{ email \| userId, role }`: grant, change, or create a pending invite        |
| `DELETE /api/folders/:id/members/:userId`, `…/invites/:email` | owner          | Remove a grant stored on the folder (a member may remove themself: leave)     |
| `GET /api/folders/:id/contents`                               | member / link  | Subfolders and docs with your role; 404 without access                        |
| `GET /api/folders/:id/links`, `PUT {role}`, `DELETE …/:role`  | owner          | Folder links: list, create or rotate, revoke                                  |
| `POST /api/folder-links/access`                               | –              | `{ token }` → folder access token + cookie                                    |
| `PUT /api/folders/:id/docs/:docId`, `DELETE`                  | editor / owner | File or move a doc into the folder; remove it (owners only)                   |
| `GET /api/users/:id/avatar`                                   | –              | Cached avatar image                                                           |
| `GET /api/docs/:id/members`                                   | member         | Members, pending invites, access requests (requests and invites: owners only) |
| `PUT /api/docs/:id/members`                                   | owner          | `{ email, role }`: grant, change, or create a pending invite                  |
| `DELETE /api/docs/:id/members/:userId`, `…/invites/:email`    | owner          | Remove (a member may remove themself)                                         |
| `POST /api/docs/:id/access-requests`, `DELETE …/:userId`      | account        | Request access; owners decline (approving is a grant)                         |

Existing endpoints: `PATCH /api/docs/:id` accepts `linkMode` (owner). `POST /api/docs` records the
caller as owner when authenticated, and answers `401 login-required` to anonymous callers when
`AUTH_REQUIRE_LOGIN_FOR_UPLOAD` is on. "edit token" in the auth column of the existing table becomes
"editor" or "owner" per the permission matrix.

Webhook endpoints: `POST /api/docs/:id/webhooks` needs only access and returns `manageToken` to
anonymous callers; `GET` returns the caller's own webhooks, or all for editors, owners and the edit
token; `DELETE …/:wid` follows the same rule. The webhook token travels in `x-sharedoc-webhook-token`.

## CLI additions

```
sharedoc login [--name <device>] | logout | whoami
sharedoc tokens create <name> [--expires 90d] | list | revoke <id>
sharedoc list [--folder <path>] [--recent] [--local] [--json]      # account list when logged in; --local = this machine's registry
sharedoc folders list | create <path> | rename <path> <name> | move <path> <parent> | delete <path>
sharedoc folders share <path|folder-id> list | add <email|user-id> [--role …] | remove <email|user-id> | leave
sharedoc folders links <path|id> [list | create | rotate | revoke] [--role viewer|editor]
sharedoc folders open <path|id|folder link> | unfile <path|id> <doc>
sharedoc move <doc> <folder path|id|link | /> [--from <shared folder>]
sharedoc upload … [--folder <path|id|link>] [--restricted | --link]
sharedoc --folder-link <…/f/<id>#sdf_…> <command>               # read/comment/edit docs through a folder link; logged in: upload/organise (editor)
sharedoc share <doc> list
sharedoc share <doc> add <email> [--role viewer|editor|owner]
sharedoc share <doc> remove <email>
sharedoc share <doc> mode link|restricted
sharedoc share <doc> requests | approve <email> [--role …] | decline <email>
sharedoc import                                                    # add this machine's docs to the account
```

Every command keeps `--json`. Logged in, `upload` creates owned docs and `info` shows role and owners.
The receipt still carries the edit token and edit link; for owned docs the CLI describes it as
"editor rights". The local registry (`docs.json`) keeps working as the source-path → doc mapping for
re-uploads.

## Security notes

- Authorization-code flow with `state`, PKCE and `nonce`; `returnTo` restricted to same-origin paths.
- Session and bearer tokens are random, stored hashed, revocable individually and all at once.
- Cross-site requests cannot use the session: `SameSite=Lax` plus the existing Origin allow-list for
  state-changing requests and WebSocket upgrades.
- The device approval page names the device and requesting address and requires an explicit click,
  which limits device-code phishing.
- Merge by verified email trusts every configured provider; documented next to `TRUST_EMAIL`.
- Emails are visible only to owners in the share dialog. Other members see names and avatars.
- The privacy policy (`apps/web/src/legal/`) must describe the account data: provider identity,
  email, name, avatar, doc list and open history, tokens.

## Delivery in phases

Each phase is shippable; an instance without providers is unaffected by all of them.

1. **Login**: provider config, web login, sessions, `/api/about` and `/api/me`, account menu, verified
   name and avatar in comments and presence, Helm and compose variables.
2. **CLI**: device flow, `auth.json`, `login` / `logout` / `whoami`, API tokens, agent-of-account
   attribution.
3. **Ownership and doc list**: webhooks for everyone with access, owner on upload, role resolution, edit token reduced on owned docs,
   My docs and Recent, activity, unread, thread counts, import of local docs, `sharedoc list`.
4. **Folders**: tree, web and CLI.
5. **Sharing**: members, pending invites, restricted mode, access requests, transfer, `sharedoc share`.
6. **Housekeeping**: account deletion, `AUTH_REQUIRE_LOGIN_FOR_UPLOAD`, privacy text, docs.

## Confirmed details

1. **Imported edit tokens are not stored.** The import question offered "tokens are also kept
   server-side". This concept records a `token` grant instead (the account proved it holds the token),
   which gives the same rights on every device without storing a secret. The cost: the edit link
   itself cannot be shown again on a device that never had it.
2. **Deprovisioning lag.** A user removed at the provider keeps access until the session expires.
   Shorter `AUTH_SESSION_TTL` is the lever; periodic re-validation against the provider is not planned.
3. **Editors cannot moderate comments.** Only owners (and the token on ownerless docs) can edit or
   delete other people's comments.
4. **Unverified emails.** Such accounts work but cannot be granted access by email. For authentik
   this usually means setting `TRUST_EMAIL` or mapping the claim.
