/** Output helpers: JSON vs human, error reporting, thread rendering. */
import type { ApiError, Comment, CommentThread, PolicyIssue } from "@sharedoc/shared";
import { ApiFailure, CliError } from "./api.ts";

export function printJson(data: unknown): void {
  process.stdout.write(JSON.stringify(data, null, 2) + "\n");
}

/** One JSON object per line (JSON Lines), for commands that report several events (`login`). */
export function printJsonLine(data: unknown): void {
  process.stdout.write(JSON.stringify(data) + "\n");
}

export function out(line = ""): void {
  process.stdout.write(line + "\n");
}

export function note(line: string): void {
  process.stderr.write(line + "\n");
}

export function formatIssue(i: PolicyIssue): string {
  return `${i.path}${i.line ? `:${i.line}` : ""} ${i.code} ${i.message}`;
}

const HINTS: Record<string, string> = {
  locked:
    "this doc is password-protected: pass --password <pw> or set SHAREDOC_PASSWORD (the owner's edit token also grants access)",
  "wrong-password": "the password is wrong; check --password / SHAREDOC_PASSWORD",
  "anchor-not-found":
    'the quote/selector was not found in the latest version. Copy the exact text from the page (whitespace is normalised), or anchor to an element with --selector "css" (use --page for other pages)',
  "anchor-ambiguous":
    'the quote occurs more than once: use a longer, unique quote, or anchor to an element with --selector "css"',
  forbidden:
    "this action needs the doc's edit token (pass --edit-token or SHAREDOC_EDIT_TOKEN), a role on the doc (log in with `sharedoc login` as an editor or owner), or must be your own comment",
  "not-found": "check the doc id / URL (and --api-url); expired or deleted docs are gone",
  expired: "the doc has expired and was deleted",
  "rate-limited": "too many requests; wait a moment and retry",
  "login-required": "log in with `sharedoc login` (or set SHAREDOC_TOKEN to an API token) and retry",
  "invalid-token":
    "log in again with `sharedoc login`, or `sharedoc logout` to continue without login; a SHAREDOC_TOKEN must be replaced or unset",
  restricted:
    "this doc is restricted to people its owners added: log in with `sharedoc login` as one of them, use the edit link, or ask an owner to run `sharedoc share <doc> add <your email>`",
  "last-owner":
    "a doc with owners keeps at least one: make someone else owner first (`sharedoc share <doc> add <email> --role owner`)",
  "no-owner":
    "only docs with an owner can be restricted: re-upload while logged in (`sharedoc upload <path> --new`) to get an owned doc",
  "folder-exists": "a folder with this name already exists there; pick another name",
  "folder-cycle": "a folder cannot be moved into itself or one of its subfolders",
  "folder-too-deep": "folders nest at most 8 levels deep",
  "email-not-verified":
    "this account has no verified email at its login provider, so it cannot be granted access by email",
};

/** Prints an error (stderr, or JSON on stdout with --json) and returns the exit code. */
export function reportError(err: unknown, json: boolean, jsonLine = false): number {
  let body: ApiError & { hint?: string };
  if (err instanceof ApiFailure) {
    body = { ...err.body };
    const hint = HINTS[body.error];
    if (hint) body.hint = hint;
  } else if (err instanceof CliError) {
    body = {
      ok: false,
      status: 0,
      error: err.code,
      message: err.message,
      ...(err.hint ? { hint: err.hint } : {}),
    };
  } else {
    const e = err as Error;
    body = { ok: false, status: 0, error: "internal", message: e?.message ?? String(err) };
  }
  if (json) {
    if (jsonLine) printJsonLine(body);
    else printJson(body);
  } else {
    note(`error: ${body.message} (${body.error})`);
    for (const issue of body.issues ?? []) note(`  ${formatIssue(issue)}`);
    if (body.hint) note(`hint: ${body.hint}`);
  }
  return 1;
}

export function relativeTime(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  const s = Math.round((now - t) / 1000);
  if (s < 0) return "just now";
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d}d ago`;
  return new Date(t).toISOString().slice(0, 10);
}

export function formatExpiry(expiresAt: string | null): string {
  if (!expiresAt) return "never";
  const t = Date.parse(expiresAt);
  if (Number.isNaN(t)) return expiresAt;
  const s = Math.round((t - Date.now()) / 1000);
  let rel: string;
  if (s <= 0) rel = "expired";
  else if (s < 3600) rel = `in ${Math.max(1, Math.round(s / 60))}m`;
  else if (s < 86400) rel = `in ${Math.round(s / 3600)}h`;
  else rel = `in ${Math.round(s / 86400)}d`;
  return `${expiresAt} (${rel})`;
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}

function indent(text: string, pad: string): string {
  return text
    .split("\n")
    .map((l) => pad + l)
    .join("\n");
}

/** `Claude [agent] for Robin`, `Robin (signed in)`, or the plain guest name. */
export function authorLabel(a: Comment["author"]): string {
  const agent = a.kind === "agent";
  const account = a.account ? (agent ? ` for ${a.account.name}` : " (signed in)") : "";
  return `${a.name}${agent ? " [agent]" : ""}${account}`;
}

function authorLine(c: Comment): string {
  return `${authorLabel(c.author)} · ${relativeTime(c.createdAt)}${c.edited ? " · edited" : ""}`;
}

function reactionLine(c: Comment): string | null {
  if (!c.reactions?.length) return null;
  return c.reactions.map((r) => `${r.emoji} ${r.authors.length}`).join("  ");
}

export function anchorLabel(c: Comment): string {
  const a = c.anchor;
  if (!a) return "general comment";
  if (a.type === "text") return `on "${truncate(a.exact, 80)}" (${a.page})`;
  return `on <${a.tag ?? "element"}> ${truncate(a.selector, 80)}${a.text ? ` "${truncate(a.text, 40)}"` : ""} (${a.page})`;
}

export function renderThread(t: CommentThread): string {
  const lines: string[] = [];
  const status = t.resolved ? "resolved" : "open";
  const flags = [status, t.anchorStatus === "outdated" ? "outdated" : null, `v${t.version}`]
    .filter(Boolean)
    .join(", ");
  lines.push(`● ${t.id}  [${flags}]  ${anchorLabel(t)}`);
  lines.push(`  ${authorLine(t)}`);
  lines.push(indent(t.body, "    "));
  const r = reactionLine(t);
  if (r) lines.push(`    ${r}`);
  if (t.resolved && t.resolvedBy)
    lines.push(`  resolved by ${t.resolvedBy}${t.resolvedAt ? ` · ${relativeTime(t.resolvedAt)}` : ""}`);
  for (const reply of t.replies ?? []) {
    lines.push(`  ↳ ${reply.id}  ${authorLine(reply)}`);
    lines.push(indent(reply.body, "      "));
    const rr = reactionLine(reply);
    if (rr) lines.push(`      ${rr}`);
  }
  return lines.join("\n");
}
