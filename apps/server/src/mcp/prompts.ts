/**
 * The MCP server's instructions and its two prompts: the `sharedoc-publish` and `sharedoc-review`
 * skills of the CLI (packages/cli/skills), rewritten for the MCP tools.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { LIMITS } from "@sharedoc/shared";

export const INSTRUCTIONS = `sharedoc publishes HTML/Markdown pages or a PDF as an unguessable share link where people and agents read the document and leave anchored comments.

Publish: write the pages, check_doc (fix every issue), upload_doc, then give the user url. editUrl is the private edit link: for the user only, never where reviewers see it. To update, call upload_doc again with doc set to the edit link (or the id when logged in as owner/editor): same link, new version, comments re-anchor.

Review loop: list_comments (open threads), fix the source (download_doc if you no longer have it), upload_doc with doc, then reply_comment to say what changed and resolve_comment the threads you addressed. Use add_comment to leave your own (general, or anchored by quote / selector / region). Pass name as the product you are (Claude, Codex, ChatGPT, Gemini, Antigravity, Grok, Copilot or Cursor): the viewer shows its logo as your avatar.

doc accepts an id, a doc URL or an edit link of this server. Protected docs need password (or the edit link). Tools marked as needing a login answer login-required on an anonymous connection. Ask before delete_doc with confirm: true.`;

const PUBLISH = (
  topic: string | undefined,
) => `Publish ${topic ? `${topic} ` : "the document you wrote "}with the sharedoc MCP tools.

1. Write the pages. Markdown (.md) is fine for prose; use .html for layout, charts or interactivity. Several pages: one file per page with index.html or index.md as the entry page (relative links between pages work). A PDF is uploaded on its own, base64-encoded with encoding: "base64" (up to ${LIMITS.maxPdfBytes / 1024 / 1024} MB, ${LIMITS.maxPdfPages} pages; the server turns it into one page people can comment on).
2. check_doc with the files. ok: true → ready. ok: false → fix every issue {path, line, code, message} and check again.
3. upload_doc with the same files (and title / description / password / expiresIn if the user asked). Only when the result has no error, give the user url. Never invent a link.
4. Report: url is the viewer where people comment. editUrl is the private edit link — give it to the user clearly labelled, never post it where reviewers see it. On a doc without an owner it grants owner rights (new versions, password, expiry, delete); on a doc uploaded while logged in (owned: true) only editor rights. Mention the password if you set one.

Content rules the server enforces: inline <script>, <style>, https stylesheets, images by URL or data: URI and Markdown are fine; external scripts, <form>, <iframe>, <embed>, <object>, javascript: URLs, <meta http-equiv="refresh"> and <base> are rejected. Pages cannot make network requests (connect-src 'none'): embed the data they need. Inline local images as data: URIs. Limits: ${LIMITS.maxTotalBytes / 1024 / 1024} MB total, ${LIMITS.maxPages} pages.

Updating: upload_doc with doc set to the edit link (or the doc id when you are logged in as an owner or editor) makes a new version of the same link; comments re-anchor (comments: {anchored, outdated} in the result). password / expiresIn / title given with it apply atomically with the new version.

Errors: read error, message, issues and hint, fix and retry. busy, pdf-timeout, pdf-unavailable (503) and rate-limited (429) are worth a retry in a minute; other pdf-* codes are about the file. login-required on upload: this server only takes uploads from logged-in users — the user must connect the MCP client to the server's /mcp/account endpoint and log in.

Logged in, folder files the doc in the user's doc list and restricted makes it open only to people added with the share tool; only do that when asked.`;

const REVIEW = (
  doc: string | undefined,
) => `Work through the review comments on ${doc ? `the sharedoc document ${doc}` : "a sharedoc document (ask the user for its link if you do not have it)"} with the sharedoc MCP tools.

1. list_comments (open threads by default). Each thread has id, body, author {name, kind}, replies, anchorStatus and anchor: {type: "text", exact} quotes text; {type: "element" | "region", selector, text} points at an element (a region is a rectangle in 1/10000 units of its box); {type: "drawing", shapes, …} is ink someone drew — its text labels usually carry the message, an arrow points at something, a stroke through text often means "delete". A comment on a drawing may have an empty body. anchor null: a general comment. anchorStatus outdated: the text it was on no longer exists.
2. For each thread: edit the source you uploaded (download_doc if you no longer have it; with path for one file of a large doc), then upload_doc with doc set to the same doc (its edit link, or the id when logged in as owner/editor): same link, new version, comments re-anchor.
3. reply_comment to say what you changed (or why not), then resolve_comment the threads you addressed. Leave a thread open when you need an answer, and ask in the reply. resolve_comment with resolved: false reopens one.

Reviewing someone else's document: add_comment with quote (exact text that occurs once on the page), selector (a CSS selector matching one element), selector + region (percent of the element's box; selector body for an area of the page) or nothing (a general comment). On a PDF doc, pages are #page-1, #page-2 …. anchor-not-found: copy the text verbatim; anchor-ambiguous: use a longer quote or a selector.

Your comments show name, else your MCP client's name: set name to the product you are (Claude, Codex, ChatGPT, Gemini, Antigravity, Grok, Copilot or Cursor; a suffix is fine: "Claude (reviewer)") and the viewer shows its logo as your avatar. Pass the authorId a result returned in later calls so reactions toggle and your comments stay yours. Logged in, they show "<name> · for <account>".

Protected docs: pass password (or the edit link). locked: no password given; wrong-password; rate-limited: wait a minute. restricted: only people the owners added can open it — the user must log in as someone with access.

Push instead of polling: the webhooks tool (action add) POSTs every comment, reaction and new version to a URL.`;

export function registerPrompts(server: McpServer): void {
  server.registerPrompt(
    "sharedoc-publish",
    {
      title: "Publish with sharedoc",
      description:
        "Publish a write-up (HTML, Markdown, several pages, or a PDF) as a share link, and update it later.",
      argsSchema: z.object({
        topic: z.string().max(500).optional().describe("What to publish, e.g. the report you just wrote"),
      }),
    },
    ({ topic }) => ({
      messages: [{ role: "user" as const, content: { type: "text" as const, text: PUBLISH(topic) } }],
    }),
  );
  server.registerPrompt(
    "sharedoc-review",
    {
      title: "Address sharedoc review comments",
      description:
        "Read the open comment threads of a document, fix the source, re-upload, reply and resolve; or review a document.",
      argsSchema: z.object({
        doc: z.string().max(2000).optional().describe("The doc's link or id"),
      }),
    },
    ({ doc }) => ({
      messages: [{ role: "user" as const, content: { type: "text" as const, text: REVIEW(doc) } }],
    }),
  );
}
