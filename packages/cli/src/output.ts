/** Output helpers: JSON vs human, error reporting, thread rendering. */
import {
  DRAW_UNITS,
  type ApiError,
  type AreaAnchor,
  type Comment,
  type CommentThread,
  type DrawingAnchor,
  type DrawShape,
  type PolicyIssue,
} from "@sharedoc/shared";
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
  busy: "the server is busy converting other PDFs; retry in a few seconds",
  "pdf-timeout":
    "the PDF took too long to convert; retry later, or upload a smaller PDF (fewer pages, simpler pages)",
  "pdf-unavailable":
    "the server's PDF converter is not available right now (not this file's fault); retry later",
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

/** `<table> #pricing > table "Basic $5 …"`: an element as an agent can find it again. */
function elementLabel(a: { selector: string; tag?: string | undefined; text?: string | undefined }): string {
  return `<${a.tag ?? "element"}> ${truncate(a.selector, 80)}${a.text ? ` "${truncate(a.text, 40)}"` : ""}`;
}

/** Area coordinates (units of 1/DRAW_UNITS of the base element) as a percentage: `12%`, `12.5%`. */
function pct(units: number): string {
  return `${Math.round((units / DRAW_UNITS) * 1000) / 10}%`;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

const SHAPE_NAMES: Record<Exclude<DrawShape["kind"], "text">, [string, string]> = {
  path: ["stroke", "strokes"],
  line: ["line", "lines"],
  arrow: ["arrow", "arrows"],
  rect: ["rectangle", "rectangles"],
  ellipse: ["ellipse", "ellipses"],
};

/** `3 strokes, 1 arrow, label "fix this"` — what a drawing consists of, for readers who cannot see it. */
export function describeShapes(shapes: readonly DrawShape[]): string {
  const counts = new Map<string, number>();
  const labels: string[] = [];
  for (const s of shapes) {
    if (s.kind === "text") labels.push(s.text);
    else counts.set(s.kind, (counts.get(s.kind) ?? 0) + 1);
  }
  const parts: string[] = [];
  for (const kind of Object.keys(SHAPE_NAMES) as (keyof typeof SHAPE_NAMES)[]) {
    const n = counts.get(kind);
    if (n) parts.push(plural(n, ...SHAPE_NAMES[kind]));
  }
  if (labels.length) {
    const shown = labels.slice(0, 3).map((l) => `"${truncate(l, 40)}"`);
    if (labels.length > 3) shown.push(`${labels.length - 3} more`);
    parts.push(`${labels.length === 1 ? "label" : "labels"} ${shown.join(", ")}`);
  }
  return parts.join(", ");
}

/** Bounding box of a drawing's shapes (label: its anchor point), in units of the base element. */
function drawingBounds(shapes: readonly DrawShape[]): { x1: number; y1: number; x2: number; y2: number } {
  const xs: number[] = [];
  const ys: number[] = [];
  const add = (x: number, y: number) => {
    xs.push(x);
    ys.push(y);
  };
  for (const s of shapes) {
    switch (s.kind) {
      case "path":
        for (let i = 0; i + 1 < s.points.length; i += 2)
          add(s.points[i] as number, s.points[i + 1] as number);
        break;
      case "line":
      case "arrow":
        add(s.x1, s.y1);
        add(s.x2, s.y2);
        break;
      case "rect":
      case "ellipse":
        add(s.x, s.y);
        add(s.x + s.w, s.y + s.h);
        break;
      case "text":
        add(s.x, s.y);
    }
  }
  return { x1: Math.min(...xs), y1: Math.min(...ys), x2: Math.max(...xs), y2: Math.max(...ys) };
}

/**
 * Where an area sits within its base element, in percent of the element's width / height:
 * `x 12%, y 40%, 30% × 20%` for a region, `x 5%–60%, y 10%–40%` around a drawing.
 */
export function areaPlacement(a: AreaAnchor): string {
  if (a.type === "region")
    return `x ${pct(a.rect.x)}, y ${pct(a.rect.y)}, ${pct(a.rect.w)} × ${pct(a.rect.h)}`;
  const b = drawingBounds(a.shapes);
  const range = (from: number, to: number) => (from === to ? pct(from) : `${pct(from)}–${pct(to)}`);
  return `x ${range(b.x1, b.x2)}, y ${range(b.y1, b.y2)}`;
}

function drawingLabel(a: DrawingAnchor): string {
  return `drawing${a.pen ? " (handwritten)" : ""}: ${describeShapes(a.shapes)}`;
}

/**
 * One line naming what a comment is anchored to, in words an agent can act on (it cannot see a
 * region's outline or a drawing's ink): `region in <table> … (x 12%, y 40%, 30% × 20%)`,
 * `drawing (handwritten): 3 strokes, 1 arrow, label "fix this" on <p> … (around x 5%–60%, y 10%–40%)`.
 * Percentages are of the base element's box (x from its left, y from its top edge).
 */
export function anchorLabel(c: Comment): string {
  const a = c.anchor;
  if (!a) return "general comment";
  switch (a.type) {
    case "text":
      return `on "${truncate(a.exact, 80)}" (${a.page})`;
    case "element":
      return `on ${elementLabel(a)} (${a.page})`;
    case "region":
      return `region in ${elementLabel(a)} (${areaPlacement(a)}) (${a.page})`;
    case "drawing":
      return `${drawingLabel(a)} on ${elementLabel(a)} (around ${areaPlacement(a)}) (${a.page})`;
  }
}

/** A comment's text; a drawing without text is the comment itself, which a reader has to be told. */
function bodyText(c: Comment): string {
  if (c.body) return c.body;
  return c.anchor?.type === "drawing" ? "(no text: the drawing is the comment)" : "(no text)";
}

function imagesOf(c: Comment): Comment["images"] {
  return (c as { images?: Comment["images"] }).images ?? [];
}

export function renderThread(t: CommentThread): string {
  const lines: string[] = [];
  const status = t.resolved ? "resolved" : "open";
  const flags = [status, t.anchorStatus === "outdated" ? "outdated" : null, `v${t.version}`]
    .filter(Boolean)
    .join(", ");
  lines.push(`● ${t.id}  [${flags}]  ${anchorLabel(t)}`);
  lines.push(`  ${authorLine(t)}`);
  // tolerant of servers that predate snapshots and images (no fields at all)
  const snap = (t as { snapshot?: CommentThread["snapshot"] }).snapshot;
  if (snap?.state === "present")
    lines.push(
      `  picture of the page: ${snap.url}  (v${snap.version}, ${Math.round(snap.width)}×${Math.round(snap.height)})`,
    );
  lines.push(indent(bodyText(t), "    "));
  for (const image of imagesOf(t)) lines.push(`    image: ${image.url}  (${image.width}×${image.height})`);
  const r = reactionLine(t);
  if (r) lines.push(`    ${r}`);
  if (t.resolved && t.resolvedBy)
    lines.push(`  resolved by ${t.resolvedBy}${t.resolvedAt ? ` · ${relativeTime(t.resolvedAt)}` : ""}`);
  for (const reply of t.replies ?? []) {
    lines.push(`  ↳ ${reply.id}  ${authorLine(reply)}`);
    lines.push(indent(bodyText(reply), "      "));
    for (const image of imagesOf(reply))
      lines.push(`      image: ${image.url}  (${image.width}×${image.height})`);
    const rr = reactionLine(reply);
    if (rr) lines.push(`      ${rr}`);
  }
  return lines.join("\n");
}
