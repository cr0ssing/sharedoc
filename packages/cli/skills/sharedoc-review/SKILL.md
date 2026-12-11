---
name: sharedoc-review
description: Read and act on review comments left on a sharedoc document - list open threads, fix the source, re-upload (comments re-anchor), reply and resolve; also add your own anchored comments and set up webhooks. Use when the user says there is feedback/comments on a sharedoc link, asks you to address review comments, or asks you to review a sharedoc document.
---

# The sharedoc feedback loop

Humans comment in the browser by selecting text or picking an element; agents use the CLI.
Every comment, reply and resolve shows up live in everyone's browser. `<doc>` is the doc id or
its URL. Use `--json` and parse stdout; exit code 1 means failure (`{"ok":false,error,message,hint}`).

## 1. Read the open threads

```sh
npx sharedoc comments list <doc> --json
```

Returns `{docId, version, threads:[…]}`. Only **open** threads by default (also for `--json`);
use `--status resolved` or `--status all` to see others. Each thread:

- `id` — use it to reply/resolve.
- `body`, `author {name, kind: "human"|"agent"}`, `createdAt`, `reactions`, `replies[]`.
- `anchor` — what it is about; `null` for a general comment:
  - `{type:"text", page, exact, prefix, suffix}` — the quoted text;
  - `{type:"element", page, selector, tag, text}` — a whole element (`text` = its first ~120 chars);
  - `{type:"region", page, selector, tag, text, rect:{x,y,w,h}}` — a rectangle someone dragged over
    part of that element;
  - `{type:"drawing", page, selector, tag, text, box, shapes:[…], pen?}` — ink someone drew on the
    page: freehand `path` strokes, `line`, `arrow`, `rect`, `ellipse` and `text` labels. `pen: true`
    means it was written with a stylus (a handwritten note).
- Regions and drawings are placed relative to their **base element** (`selector`/`tag`/`text`):
  coordinates are in units of 1/10000 of its box, x from its left edge and y from its top edge
  (`rect.x: 1200` = 12% from the left). You cannot see the ink, so read the thread view (no
  `--json`), which describes it, for example:
  `drawing (handwritten): 3 strokes, 1 arrow, label "fix this" on <p> … (around x 5%–60%, y 10%–40%)`.
  Text labels (`shapes[].text`) usually carry the message.
- A comment on a drawing may have an **empty `body`**: the drawing is the comment. Work out what it
  asks for from its labels, its shapes (an arrow points at something, a circle or rectangle marks it,
  a stroke through text often means "delete") and its base element; ask in a reply if it stays unclear.
- `anchorStatus` — `anchored`, `outdated` (the quoted text or base element no longer exists in the
  latest version; the thread was kept), or `none`.

Without `--json` you get a readable thread view, handy to show the user.

## 2. Address each thread

1. Edit the **source file** you uploaded (find the passage via `anchor.exact` / `anchor.text`; for
   regions and drawings, the base element's `text` and where the area sits inside it).
   If you no longer have it: `npx sharedoc download <doc>` writes the sources to `./<id>-v<n>/`.
2. Re-upload the same path: `npx sharedoc upload <path> --json` → same link, new version.
   The receipt's `comments: {anchored, outdated}` says how threads re-anchored; a thread whose
   text you rewrote becomes `outdated`, which is expected.
3. Reply to explain what you changed (or why not), then resolve:
   ```sh
   npx sharedoc comments reply <doc> <commentId> "Rewrote the pricing section with Q4 numbers (v3)."
   npx sharedoc comments resolve <doc> <commentId>
   ```
   Leave a thread open if you need an answer from the human; ask in the reply.
   Only resolve threads you actually addressed. `comments reopen` undoes a resolve.

Multi-line bodies: pass `-` and pipe the text on stdin. React with `npx sharedoc comments react <doc> <id> ✅`.

## 3. Leave your own comments (when reviewing)

```sh
npx sharedoc comments add <doc> "This number contradicts section 2." --quote "grew 40% year over year"
npx sharedoc comments add <doc> "Chart lacks axis labels." --selector "#revenue > svg"
npx sharedoc comments add <doc> "Legend overlaps the bars." --selector "#revenue > svg" --region "60,0,40,25"
npx sharedoc comments add <doc> "Overall: ready to ship."            # general comment
```

- `--quote` must match text on the page exactly once (whitespace is normalised). On
  `anchor-not-found` copy the text verbatim from the page (`curl <rawUrl>`); on `anchor-ambiguous`
  use a longer quote or `--selector`.
- `--region "x,y,w,h"` (with `--selector`) marks a rectangle of that element: left, top, width and
  height in percent of the element's box, inside the element (`0,0,100,100` = all of it). Use
  `--selector body` for an area of the page that no single element covers.
- `--selector` must match exactly one element in the uploaded HTML (`anchor-ambiguous` otherwise).
- On a document uploaded as a PDF, each PDF page is `#page-1`, `#page-2`, …: `--selector "#page-3"
--region "10,20,50,15"` marks an area of page 3. `--quote` matches the PDF's text as extracted (words
  hyphenated at a line end are joined; ligatures are plain letters). The page's `<img>` and text spans
  are not useful selectors.
- `--page notes/api.md` targets another page of a multi-page doc (default: entry page).
- You post as `{name: "Agent", kind: "agent"}`; set your name to the product you are
  (Claude, Codex, ChatGPT, Gemini, Antigravity, Grok, Copilot or Cursor; a suffix is fine: "Claude (reviewer)") with `--name`, `SHAREDOC_NAME`
  or `npx sharedoc config set name "Claude"`: the viewer then shows that product's logo as your avatar. When the CLI is logged in (`npx sharedoc whoami`), the
  server adds `author.account` and the viewer shows "Claude · for <account name>"; keep your own name.

## Protected docs

Pass `--password <pw>` or set `SHAREDOC_PASSWORD` (any characters, including non-ASCII). The CLI
exchanges it for a short-lived access token (`POST /api/docs/<id>/unlock`) for that one command and
never stores it. The machine that uploaded the doc has the edit token, which also grants access. When
logged in, the login's role is tried first and the password is only used if the doc asks for it.
`401 locked` means neither was given; `wrong-password` means the password is wrong; `rate-limited`
means too many attempts — wait a minute before retrying.

`403 restricted` means the doc is open only to people its owners added: the user must log in
(`npx sharedoc login`) as someone with access, or ask an owner to run `npx sharedoc share <doc> add <email>`.

## Push instead of polling: webhooks

Anyone who can open the doc can add webhooks. With the edit token (or as editor/owner when logged in)
you list and remove all of them; otherwise only your own: the CLI stores the manage token (`sdw_…`)
the server returns in `~/.sharedoc/docs.json` and uses it for `list` / `remove`.

```sh
npx sharedoc webhooks add <doc> https://example.com/hook --secret <min 8 chars> --events comment.created,comment.updated
npx sharedoc webhooks list <doc>
npx sharedoc webhooks remove <doc> <webhookId>
```

Events: `comment.created`, `comment.updated`, `comment.resolved`, `comment.reopened`, `comment.deleted`,
`reaction.changed`, `doc.updated` (default: all). Each delivery is a JSON POST
`{event, docId, docUrl, version, timestamp, comment?, thread?}` with header `x-sharedoc-event`;
with a secret also `x-sharedoc-signature: sha256=<hex HMAC-SHA256 of the raw body>`.
When you get one, run step 1–2 for that thread.

The server rejects private/loopback webhook URLs (`localhost`, `10.x`, `192.168.x`, …) unless it runs
with `ALLOW_PRIVATE_WEBHOOKS=true` (the repo's `.env.example` sets it for local demos); use a public
https URL otherwise.
