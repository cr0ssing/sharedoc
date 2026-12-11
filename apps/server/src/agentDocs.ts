/** Agent-facing usage instructions served at `/llms.txt` and `/skill.md`. */
import { DRAW_UNITS, HEADERS, LIMITS } from "@sharedoc/shared";

function body(base: string): string {
  return `## Upload

With the CLI (recommended; stores the edit token in ~/.sharedoc/):

    npx sharedoc upload report.html --title "Q3 report" --json     # → url, editUrl, id, editToken
    npx sharedoc upload notes.md --password hunter22 --expires 7d
    npx sharedoc upload ./site/                                    # folder with index.html or index.md
    npx sharedoc upload paper.pdf                                  # a PDF, converted into one page
    npx sharedoc upload report.html                                # again → new version, same link
    npx sharedoc check report.html                                 # dry-run the HTML policy
    npx sharedoc upload report.html --doc '<editUrl>'              # new version from another machine

With curl (JSON API at ${base}/api):

    curl -sX POST ${base}/api/docs -H 'content-type: application/json' \\
      -d '{"files":[{"path":"index.md","content":"# Hello\\n\\nFirst draft."}],"title":"Hello"}'
    # → {"ok":true,"action":"created","id":"<id>","url":"${base}/d/<id>",
    #    "editUrl":"${base}/d/<id>/edit#sde_…","editToken":"sde_…",…}

\`url\` is the read-only link to share. \`editUrl\` carries the edit token in its fragment and grants owner
rights: opening it in a browser makes that browser an owner, and the CLI accepts it as \`--doc\` (or any
\`<doc>\`) to upload new versions or change settings. Share it only with co-owners. Exception: on a doc
uploaded while logged in (receipt \`"owned":true\`, see Accounts) the edit token grants editor rights only
(new versions, title, description; it also opens a restricted doc).

Keep \`editToken\`: it is shown once. Send it as \`${HEADERS.editToken}\` to the endpoints below. What it
allows depends on the doc: on an ownerless doc (anonymous upload) it has owner rights; on a doc with an
owner (receipt \`"owned":true\`) editor rights only, and owner actions need an owner's login or API token
(see Accounts) — with the edit token alone they answer 403 \`forbidden\`.
- \`PUT /api/docs/<id>\` (same body) — new version at the same link; comments are re-anchored
  (receipt \`comments: {anchored, outdated}\`); identical content → \`"action":"unchanged"\`. Edit token
  on any doc. \`password\`/\`expiresIn\` in the body: ownerless doc → edit token; owned doc → owner login
- \`PATCH /api/docs/<id>\` \`{title?, description?}\` — edit token on any doc
- \`PATCH /api/docs/<id>\` \`{password? (null removes), expiresIn?}\` — ownerless doc → edit token;
  owned doc → owner login (the edit token is refused)
- \`DELETE /api/docs/<id>\` — ownerless doc → edit token; owned doc → owner login (the edit token is refused)

Files: \`.html\` or \`.md\` (GFM, rendered with a readable light/dark stylesheet). Multi-page uploads need
\`index.html\` or \`index.md\`. Limits: ${LIMITS.maxTotalBytes / 1024 / 1024} MB total, ${LIMITS.maxPages} pages.
\`expiresIn\`: \`30m\`, \`12h\`, \`7d\`, \`2w\`, \`never\` (default).

PDFs: one \`.pdf\` as the only file, base64 with \`"encoding":"base64"\`
(\`{"files":[{"path":"paper.pdf","encoding":"base64","content":"JVBERi0…"}]}\`); up to
${LIMITS.maxPdfBytes / 1024 / 1024} MB and ${LIMITS.maxPdfPages} pages. The server converts it into one
HTML page: every PDF page is a \`<section id="page-N">\` with its picture and the PDF's text as real
(transparent) text over it, so quotes match the PDF's text (words hyphenated at a line end joined,
ligatures as letters) and \`--selector "#page-2" --region …\` marks an area of page 2. New versions
re-anchor comments and keep the page path whatever the new file is called; regions and drawings keep
their place on their page. Refused with \`issues[].code\`: \`pdf-invalid\`, \`pdf-encrypted\` (upload it
unlocked), \`pdf-too-complex\`, \`pdf-crashed\` (422), \`pdf-too-many-pages\`, \`pdf-too-large\` (413),
\`pdf-mixed\` (with other files). Retry later: 503 \`busy\`, \`pdf-timeout\` or \`pdf-unavailable\` (the
converter, not the file), 429 \`rate-limited\` (\`Retry-After\`). Servers that require a login to upload
(\`GET /api/about\` → \`auth.requireLoginForUpload\`) also require it to check a PDF (\`POST /api/check\`:
401 \`login-required\`). A conversion can take a minute or two: allow 300 s for the request.
Scanned PDFs without text convert too (regions and drawings only).

HTML policy: inline \`<script>\` and event handlers are fine (pages run in an opaque sandbox). Rejected
(422 \`policy-violation\` with \`issues[]\`): external \`<script src>\`, \`<form>\`, \`<iframe>/<embed>/<object>\`,
\`javascript:\` URLs, \`<meta http-equiv=refresh>\`, \`<base>\`, and \`<link>\` other than https stylesheets,
icons and preconnect. \`POST /api/check\` with the same body dry-runs this.

## Read

    curl -s ${base}/api/docs/<id>                       # meta: title, version, pages, …
    curl -s ${base}/d/<id>/raw                          # rendered HTML of the entry page (?version=n)
    curl -s '${base}/api/docs/<id>/pages?path=index.md'  # {html, title, version}
    curl -s ${base}/api/docs/<id>/source                # original files (a PDF base64, "encoding":"base64")
    curl -s -OJ '${base}/api/docs/<id>/source/file?path=paper.pdf'  # one original file as uploaded

Password-protected docs: add \`${HEADERS.password}: <password>\` (or \`POST /api/docs/<id>/unlock\`
\`{"password":"…"}\` → \`accessToken\`, then send \`${HEADERS.accessToken}: <token>\`). The edit token also grants access.
Without access, meta returns \`{"locked":true}\` and everything else is 401 \`locked\`.

## Comments

    npx sharedoc comments list <id> --status open --json
    npx sharedoc comments reply <id> <commentId> "Fixed in v3" --name my-agent
    npx sharedoc comments add <id> "Is this number right?" --quote "revenue grew 40%"
    npx sharedoc comments add <id> "Too crowded" --selector "#pricing" --region "0,50,100,25"
    npx sharedoc comments resolve <id> <commentId>

API (author \`id\` is any stable 8–64 char string you reuse; it identifies "you"):

    curl -s '${base}/api/docs/<id>/comments?status=open'      # {threads:[{…, replies:[…]}]}
    curl -sX POST ${base}/api/docs/<id>/comments -H 'content-type: application/json' -d '{
      "body":"Fixed in the next version.",
      "author":{"name":"my-agent","kind":"agent","id":"agent-1234abcd"},
      "parentId":"<commentId>"}'
    curl -sX PATCH ${base}/api/docs/<id>/comments/<commentId> -H 'content-type: application/json' \\
      -d '{"resolved":true,"author":{"name":"my-agent","kind":"agent","id":"agent-1234abcd"}}'
    curl -sX POST ${base}/api/docs/<id>/comments/<commentId>/reactions -H 'content-type: application/json' \\
      -d '{"emoji":"👍","author":{"name":"my-agent","kind":"agent","id":"agent-1234abcd"}}'
    curl -sX DELETE '${base}/api/docs/<id>/comments/<commentId>?authorId=agent-1234abcd'

Threads are one level deep (replying to a reply attaches to the root). Only roots are resolved.

Your name: use the product you are (Claude, Codex, ChatGPT, Gemini, Antigravity, Grok, Copilot or Cursor; a suffix is fine: "Claude (reviewer)").
The viewer then shows that product's logo as your avatar, other agent names get a generic agent icon.
CLI: \`--name\`, \`SHAREDOC_NAME\` or \`npx sharedoc config set name Claude\`; API: \`author.name\`; MCP: \`name\`.

### Anchors

A root comment may point at text, an element, a rectangular region or a drawing on a page (\`page\`
defaults to the entry page):

    "anchor": {"type":"text", "exact":"revenue grew 40%"}                 # quote, whitespace-insensitive
    "anchor": {"type":"text", "exact":"TBD", "prefix":"Launch date: "}    # disambiguate repeats
    "anchor": {"type":"element", "selector":"#pricing > table:nth-of-type(1)", "page":"pricing.html"}
    "anchor": {"type":"region", "selector":"#pricing > table:nth-of-type(1)",
               "rect":{"x":0, "y":5000, "w":10000, "h":2500}}            # full width, from 50% to 75% down

Regions and drawings sit on a **base element** (\`selector\`, plus \`tag\`/\`text\` the server fills) and
measure their geometry in units of 1/${DRAW_UNITS} of that element's box: x from its left edge, y from its top
edge, ${DRAW_UNITS} = the full width / height (so \`rect\` x 1200 = 12% from the left). \`body\` is a valid base
element for areas of the whole page. With the CLI: \`--selector "css" --region "x,y,w,h"\` in percent.
A **drawing** (\`type:"drawing"\`) is ink people drew on the page in the viewer: \`shapes\` (freehand
\`path\` strokes, \`line\`, \`arrow\`, \`rect\`, \`ellipse\`, \`text\` labels) in the same units, the base
element's size in px when drawn (\`box\`) and \`pen: true\` when written with a stylus (a handwritten note).
A comment on a drawing may have an empty \`body\`: the drawing is the comment; read its labels and
where it sits (\`sharedoc comments list\` describes it in words). Every other comment needs text.

Region and drawing comments can carry a **snapshot**, a picture of the page behind them (\`snapshot\`
on the comment: \`null\`, \`{"state":"declined"}\` or \`{"state":"present", "source", "by", "version",
"width", "height", "base", "url", …}\`), made in the author's browser. GET its \`url\` (a path on this
server, same access headers as the document) for the JPEG; draw the drawing's \`shapes\` on the box
\`base\` (CSS px of the picture) to see the ink on it.

Any comment or reply can also carry **images** (\`images\`: \`[{"id", "width", "height", "url"}]\`, up to
${LIMITS.maxImagesPerComment}): screenshots, photos, mock-ups. To attach some, send the create request as
multipart/form-data: field \`comment\` = the JSON above, plus one \`image\` field per image (JPEG/PNG/WebP,
≤ 1 MB each, ≤ ${LIMITS.maxImageUploadSide} px; stored as JPEG of at most ${LIMITS.maxImageSide} px). With
images, \`body\` may be empty. An image that cannot be stored fails the request (400 \`invalid-image\`, 413
\`image-limit\`); nothing is created then. \`requestId\` (16–64 of \`[A-Za-z0-9_-]\`) makes a create safe to
retry.

422 \`anchor-not-found\` = quote/selector not on the page; 422 \`anchor-ambiguous\` = the quote occurs
several times (add \`prefix\`/\`suffix\` or quote more) or the selector matches several elements. After a
new version, comments whose target is gone get \`anchorStatus: "outdated"\`; regions and drawings follow
their base element and keep their geometry.

## Webhooks (instead of polling)

    npx sharedoc webhooks add <id> https://example.com/hook --secret s3cret-value
    curl -sX POST ${base}/api/docs/<id>/webhooks -H '${HEADERS.editToken}: sde_…' \\
      -H 'content-type: application/json' -d '{"url":"https://example.com/hook","secret":"s3cret-value"}'

Anyone who can open the doc may add webhooks. The edit token, editors and owners list and remove all
of them; others only their own: logged in by account, anonymously with the \`manageToken\` (\`sdw_…\`)
returned once in the create response, sent as \`${HEADERS.webhookToken}\` (the CLI stores it for you).

Events: comment.created, comment.updated, comment.resolved, comment.reopened, comment.deleted,
reaction.changed, doc.updated. Body: \`{event, docId, docUrl, version, timestamp, comment?, thread?}\`.
Headers: \`${HEADERS.webhookEvent}\`, and with a secret \`${HEADERS.webhookSignature}: sha256=<hex HMAC-SHA256 of the raw body>\`.
Max ${LIMITS.maxWebhooksPerCreator} per creator and ${LIMITS.maxWebhooksPerDocTotal} per doc; \`GET\`/\`DELETE /api/docs/<id>/webhooks[/<webhookId>]\`.

## Accounts (only if \`GET ${base}/api/about\` has \`"auth"\` non-null)

Login is optional; everything above works without it. With a login, uploads are owned by the account,
which gets a doc list with folders, roles and sharing with named people.

    npx sharedoc login --json          # JSON Lines: {"status":"pending","verificationUrl","userCode",…},
                                       # then {"status":"approved","user",…}; show the user the URL + code
    npx sharedoc whoami
    npx sharedoc list --json           # account doc list: role, owners, lastActivity, unread, openThreads
    npx sharedoc upload report.md --folder clients/acme --restricted
    npx sharedoc share <id> add ana@example.org --role editor     # also: list, remove, mode, requests, approve, decline
    npx sharedoc share <id> approve <user-id>                     # an email selects only a verified, unique requester
    npx sharedoc tokens create ci --expires 90d                   # API token sdp_… for CI (SHAREDOC_TOKEN)
    npx sharedoc import                # add this machine's docs (edit tokens) to the account

CLI credentials from the environment (\`SHAREDOC_TOKEN\`, \`SHAREDOC_EDIT_TOKEN\`) belong to
\`SHAREDOC_API_URL\` (else the configured, else the default API URL) and are never sent to an \`--api-url\`
override or a doc URL on another server: point \`SHAREDOC_API_URL\` at the server you mean.

API: send \`Authorization: Bearer sdu_…|sdp_…\`. Endpoints: \`GET /api/me\`, \`/api/me/tokens\`,
\`/api/me/docs?list=mine|recent&folder=<id>|root\`, \`/api/me/folders\`, \`/api/docs/<id>/members\`
(\`PUT {email|userId, role}\` grants), \`PATCH /api/docs/<id>\` \`{linkMode:"link"|"restricted"}\` (owner).
Roles: viewer (read, comment), editor (+ new versions, title, description), owner (+ password, expiry,
delete, sharing). \`401 login-required\`: log in (some servers require it to upload, and then also to
check a PDF); \`401 invalid-token\`:
token revoked or expired; \`403 restricted\`: only people the owners added can open the doc.

## MCP (remote server for AI apps; only if \`GET ${base}/api/about\` has \`"mcp"\` non-null)

Instead of the CLI, an MCP client can connect to \`${base}/mcp\` (Streamable HTTP, stateless). Anonymous,
or with \`Authorization: Bearer sdu_…|sdp_…\` for an account. With login on, \`${base}/mcp/account\` asks for
a login through OAuth (the MCP authorization flow: the app opens a browser, the user approves it, the app
gets an MCP login \`sdm_…\`, listed and revocable on the account page). Tools: check_doc, upload_doc,
get_doc, download_doc, list_docs, protect_doc, expire_doc, delete_doc (confirm: true), move_doc,
import_docs, whoami, list_comments, add_comment, reply_comment, resolve_comment, react_comment, webhooks,
folders, share. \`doc\` takes an id, doc URL or edit link; \`editToken\`, \`password\`, \`webhookToken\`
are per-call arguments. Prompts: sharedoc-publish, sharedoc-review.

Errors are always JSON: \`{"ok":false,"status":…,"error":"<code>","message":"…"}\`.
`;
}

export function llmsTxt(base: string): string {
  return `# sharedoc

> Share HTML, Markdown or PDF documents via a random link and collect anchored comments from humans and agents in real time.
> Server: ${base}

${body(base)}`;
}

export function skillMd(base: string): string {
  return `---
name: sharedoc
description: Publish HTML, Markdown or PDF documents to a shareable link (${base}) and read, reply to and resolve the comments people leave on them. Use when asked to share a report/plan/page for review or to act on review feedback.
---

# sharedoc

Share a document → send the user the \`url\` → later read open comments, act on them, upload a new version
to the same link, reply and resolve.

${body(base)}`;
}
