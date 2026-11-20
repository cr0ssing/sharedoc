/**
 * Inlines local images referenced by an uploaded page as `data:` URIs, so documents with images work
 * after upload (the server stores text pages only; the document CSP allows `img-src data:`).
 *
 * Only the exact spans of rewritten references change — everything else is copied byte for byte, so a
 * page without inlinable references comes back identical. HTML is parsed with parse5 (source locations
 * map attributes and `<style>` text back to offsets in the original string); CSS is tokenised (comments
 * and strings skipped). Markdown is lexed with the same parser and options the server renders with
 * (`marked`): only its `image` tokens and the `<img>`/`<source>` tags inside its `html` tokens are
 * rewritten, located in the source through the tokens' raw text, so code, raw `<script>` blocks, text
 * that merely looks like a tag and the like are never touched.
 *
 * Every rewrite is charged, as the exact UTF-8 size change of the serialized edit, against a byte budget
 * shared by all pages of the upload; inlining stops before the upload would exceed the server's limit.
 *
 * Confinement: a reference is only read when it resolves (lexically and after resolving symlinks) inside
 * the upload root and outside dot-folders/dotfiles and `node_modules`. The file is opened without
 * following a final symlink, and the opened file must be the regular file the checked path still
 * names; reads are bounded. Anything else is left as is with a warning. (The tree is assumed not to be
 * modified concurrently in a hostile way; the checks narrow, but cannot fully close, such races.)
 */
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { Lexer, Marked, type Token, type Tokens } from "marked";
import { parse, parseFragment, type DefaultTreeAdapterTypes } from "parse5";
import type { PolicyIssue } from "@sharedoc/shared";
// The server's own Markdown renderer (marked + sanitize-html, same config), bundled into the CLI: it
// decides which references the shared doc really renders as images.
import { renderMarkdown } from "@sharedoc/shared/markdown";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;
type ParentNode = DefaultTreeAdapterTypes.ParentNode;

/** Larger files are not inlined (warning `asset-too-large`). */
export const MAX_INLINE_ASSET_BYTES = 2 * 1024 * 1024;

export const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

export interface InlinedAsset {
  /** Page the reference is in. */
  page: string;
  /** The file, relative to the upload root (forward slashes). */
  file: string;
  mime: string;
  /** Size of the file. */
  bytes: number;
  /** References in the page that were replaced (each one carries a full copy). */
  refs: number;
  /** Bytes the `data:` URIs add to the page (all refs). */
  dataBytes: number;
}

type Loaded =
  | { ok: true; file: string; mime: string; bytes: number; dataUri: string }
  | { ok: false; code: string; message: string };

function isInside(root: string, p: string): boolean {
  const rel = relative(root, p);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/** Shared across the pages of one upload: each file is read once. */
export class AssetLoader {
  private readonly cache = new Map<string, Loaded>();
  private realRoot: string | null = null;
  /** Test hook: called right after the file was opened (to simulate a concurrent swap). */
  private readonly onOpen: ((realPath: string) => void) | undefined;

  /** Absolute folder nothing may be read from outside of. */
  readonly root: string;

  constructor(root: string, opts: { onOpen?: (realPath: string) => void } = {}) {
    this.root = root;
    this.onOpen = opts.onOpen;
  }

  /**
   * Drops cached file contents. Called once the upload's byte budget is used up: what stays cached
   * otherwise is only what was inlined (each file is read when a reference to it is about to be
   * written, and inlining stops at the first one that does not fit), so the cache is bounded by the
   * budget plus one file.
   */
  clear(): void {
    this.cache.clear();
  }

  /** `abs` is lexically inside the root; `ref` is the reference as written (for messages). */
  load(abs: string, ref: string): Loaded {
    let hit = this.cache.get(abs);
    if (!hit) {
      hit = this.read(abs, ref);
      this.cache.set(abs, hit);
    }
    return hit;
  }

  private read(abs: string, ref: string): Loaded {
    const mime = IMAGE_MIME[extname(abs).toLowerCase()];
    if (!mime) {
      return {
        ok: false,
        code: "asset-unsupported-type",
        message: `"${ref}" is not an image type that can be inlined (png, jpg, gif, webp, avif, svg, ico); left as is`,
      };
    }
    const failed = (err: unknown): Loaded => {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR")
        return {
          ok: false,
          code: "asset-missing",
          message: `image "${ref}" not found; left as is (it will not load in the shared doc)`,
        };
      if (code === "EISDIR") return notAFile;
      return {
        ok: false,
        code: "asset-unreadable",
        message:
          code === "ELOOP"
            ? `image "${ref}" changed while it was being read (now a symlink); not inlined`
            : `image "${ref}" could not be read (${code ?? String(err)}); left as is`,
      };
    };
    const notAFile: Loaded = {
      ok: false,
      code: "asset-missing",
      message: `image "${ref}" is not a regular file; left as is (it will not load in the shared doc)`,
    };
    const outside = (how: string): Loaded => ({
      ok: false,
      code: "asset-outside-root",
      message: `image "${ref}" ${how} outside the upload folder; not inlined`,
    });
    /** `size` is MAX + 1 when the file grew past the cap while being read. */
    const tooLarge = (size: number): Loaded => ({
      ok: false,
      code: "asset-too-large",
      message: `image "${ref}" is ${(size / 1024 / 1024).toFixed(2)} MB${size === MAX_INLINE_ASSET_BYTES + 1 ? "+" : ""}; images over ${MAX_INLINE_ASSET_BYTES / 1024 / 1024} MB are not inlined (shrink or compress it)`,
    });

    let realRoot: string;
    let real: string;
    try {
      realRoot = this.realRoot ??= realpathSync(this.root);
      real = realpathSync(abs);
    } catch (err) {
      return failed(err);
    }
    if (!isInside(realRoot, real)) return outside("is a symlink to a file");
    if (isExcluded(relative(realRoot, real))) return excluded(ref);

    let fd: number;
    try {
      // Never follow a final symlink (the checked path has none); never block on a FIFO.
      fd = openSync(real, OPEN_FLAGS);
    } catch (err) {
      return failed(err);
    }
    let data: Buffer;
    try {
      this.onOpen?.(real);
      const st = fstatSync(fd);
      if (!st.isFile()) return notAFile;
      if (st.size > MAX_INLINE_ASSET_BYTES) return tooLarge(st.size);
      // The opened file must be the one the (re-checked) path names now: a directory swapped for a
      // symlink between the check and the open fails one of these.
      let again: string;
      let now;
      try {
        again = realpathSync(real);
        now = statSync(again);
      } catch {
        return changed(ref);
      }
      if (!isInside(realRoot, again)) return outside("now resolves to a file");
      if (again !== real || now.dev !== st.dev || now.ino !== st.ino) return changed(ref);
      const buf = Buffer.allocUnsafe(MAX_INLINE_ASSET_BYTES + 1);
      let n = 0;
      for (;;) {
        const r = readSync(fd, buf, n, buf.length - n, null);
        if (r === 0) break;
        n += r;
        if (n === buf.length) break;
      }
      if (n > MAX_INLINE_ASSET_BYTES) return tooLarge(n);
      data = buf.subarray(0, n);
    } catch (err) {
      return failed(err);
    } finally {
      closeSync(fd);
    }
    return {
      ok: true,
      file: relative(this.root, abs).split(sep).join("/"),
      mime,
      bytes: data.length,
      dataUri: `data:${mime};base64,${data.toString("base64")}`,
    };
  }
}

/** Folder uploads skip dot-folders/dotfiles and `node_modules`; so does inlining. */
function hasExcludedSegment(segments: string[]): boolean {
  return segments.some(
    (seg) => (seg.startsWith(".") && seg !== "." && seg !== "..") || seg === "node_modules",
  );
}

function isExcluded(rel: string): boolean {
  return hasExcludedSegment(rel.split(/[\\/]/));
}

function excluded(ref: string): Loaded {
  return {
    ok: false,
    code: "asset-excluded",
    message: `image "${ref}" is in a dot-folder, a dotfile or node_modules, which uploads exclude; not inlined`,
  };
}

function changed(ref: string): Loaded {
  return {
    ok: false,
    code: "asset-unreadable",
    message: `image "${ref}" changed while it was being read; not inlined`,
  };
}

/**
 * Byte budget shared by all pages of one upload: each edit is charged with the exact UTF-8 size change
 * it makes, and inlining stops once the upload would exceed the server's total limit, so a page cannot
 * blow up (e.g. one image referenced thousands of times).
 */
export class InlineBudget {
  readonly limit: number;
  /** Upload size so far (pages plus the edits made). */
  used: number;
  /** data: URI bytes added (including the edit that did not fit). */
  imageBytes = 0;
  /** Set once an edit did not fit; nothing more is inlined. */
  exceeded = false;
  /** The (lower bound of the) size the upload would have had with the edit that did not fit. */
  attempted = 0;

  constructor(limit: number, initialBytes: number) {
    this.limit = limit;
    this.used = initialBytes;
  }

  /** Accounts for an edit growing the upload by `delta` bytes; false (and exceeded) when it does not fit. */
  charge(delta: number, dataBytes: number): boolean {
    if (this.exceeded) return false;
    this.imageBytes += dataBytes;
    if (this.used + delta > this.limit) {
      this.exceeded = true;
      this.attempted = this.used + delta;
      return false;
    }
    this.used += delta;
    return true;
  }
}

export interface InlineContext {
  /** Page path (as uploaded), for messages and the report. */
  page: string;
  /** Absolute directory the page's relative references resolve against. */
  baseDir: string;
  loader: AssetLoader;
  budget: InlineBudget;
}

export interface InlineResult {
  content: string;
  inlined: InlinedAsset[];
  /** The first `MAX_PAGE_WARNINGS` warnings of the page. */
  warnings: PolicyIssue[];
  /** Warnings beyond those (counted, not kept). */
  omittedWarnings: number;
}

/** Warnings kept per page (a page with 100,000 broken references would otherwise flood the output). */
export const MAX_PAGE_WARNINGS = 100;

interface Edit {
  start: number;
  end: number;
  text: string;
}

/** A reference that can be inlined (not yet applied). */
interface Resolved {
  uri: string;
  file: string;
  mime: string;
  bytes: number;
}

const FRAGMENT_KEEP = /^[A-Za-z0-9\-._~!$*+,;=:@/?]$/;

/** A `#fragment` safe in any URL context: valid `%XX` kept, other characters UTF-8 percent-encoded per code point. */
export function safeFragment(fragment: string): string {
  return fragment.replace(/%[0-9A-Fa-f]{2}|[\s\S]/gu, (m) => {
    if (m.length === 3 && m[0] === "%") return m;
    if (FRAGMENT_KEEP.test(m)) return m;
    // A lone surrogate becomes U+FFFD (EF BF BD), like any UTF-8 encoder.
    return [...Buffer.from(m, "utf8")]
      .map((b) => "%" + b.toString(16).toUpperCase().padStart(2, "0"))
      .join("");
  });
}

/** What the URL parser strips around a URL: C0 controls and space (not Unicode whitespace). */
// eslint-disable-next-line no-control-regex
const URL_TRIM = /^[\x00-\x20]+|[\x00-\x20]+$/g;

/** Collects edits and warnings for one page. */
class Rewriter {
  readonly edits: Edit[] = [];
  readonly warnings: PolicyIssue[] = [];
  private readonly assets = new Map<string, InlinedAsset>();
  private lineStarts: number[] | null = null;
  private omittedWarnings = 0;

  readonly source: string;
  private readonly ctx: InlineContext;

  constructor(source: string, ctx: InlineContext) {
    this.source = source;
    this.ctx = ctx;
  }

  get exceeded(): boolean {
    return this.ctx.budget.exceeded;
  }

  /**
   * Returns what a reference would be inlined as, or null when it is left as is (external, absolute,
   * fragment-only — silently; missing, unsupported, escaping, excluded or too large — with a warning).
   * The reference is an HTML/CSS URL (as decoded from the attribute, stylesheet or rendered Markdown):
   * it is trimmed by the URL parser's rules (C0 controls and space, not Unicode spaces), tabs and
   * newlines inside are dropped and `\\` counts as `/`. Nothing is charged or applied yet: see `commit`.
   */
  resolve(rawRef: string, offset: number): Resolved | null {
    if (this.exceeded) return null;
    const ref = rawRef
      .replace(URL_TRIM, "")
      .replace(/[\t\n\r]/g, "")
      .replace(/\\/g, "/");
    if (!isLocalRef(ref)) return null;
    const cut = ref.search(/[?#]/);
    const pathPart = cut < 0 ? ref : ref.slice(0, cut);
    const hash = ref.indexOf("#");
    const fragment = hash < 0 ? "" : "#" + safeFragment(ref.slice(hash + 1));
    if (!pathPart) return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathPart);
    } catch {
      this.warn(
        offset,
        "asset-invalid-path",
        `image "${ref}" is not a valid (percent-encoded) path; left as is`,
      );
      return null;
    }
    if (decoded.includes("\0")) {
      this.warn(offset, "asset-invalid-path", `image "${ref}" is not a valid path; left as is`);
      return null;
    }
    // A directory-shaped URL (`a.png/`, `a.png%2F`, `.`, `x/..`) never names a file: path.resolve would
    // drop the trailing slash and open `a.png` instead.
    if (/(^|\/)\.{0,2}$/.test(decoded)) {
      this.warn(offset, "asset-missing", `image "${ref}" is a folder path, not a file; left as is`);
      return null;
    }
    // Exclusions apply to the path as written too (`node_modules/../a.png`), not only once normalised.
    if (hasExcludedSegment(decoded.split("/"))) {
      const e = excluded(ref);
      if (!e.ok) this.warn(offset, e.code, e.message);
      return null;
    }
    const abs = resolve(this.ctx.baseDir, decoded);
    if (!isInside(this.ctx.loader.root, abs)) {
      this.warn(offset, "asset-outside-root", `image "${ref}" points outside the upload folder; not inlined`);
      return null;
    }
    if (isExcluded(relative(this.ctx.loader.root, abs))) {
      const e = excluded(ref);
      if (!e.ok) this.warn(offset, e.code, e.message);
      return null;
    }
    const loaded = this.ctx.loader.load(abs, ref);
    if (!loaded.ok) {
      this.warn(offset, loaded.code, loaded.message);
      return null;
    }
    return { uri: loaded.dataUri + fragment, file: loaded.file, mime: loaded.mime, bytes: loaded.bytes };
  }

  /** `commitEdits` with one edit. */
  commit(start: number, end: number, text: string, used: Resolved[]): boolean {
    return this.commitEdits([{ start, end, text }], used);
  }

  /**
   * Applies edits that together inline `used` (e.g. a URL plus the quotes its attribute needs),
   * charging the exact UTF-8 size difference. False when they do not fit the budget (then nothing
   * more is inlined and the loader's cache is dropped).
   */
  commitEdits(edits: Edit[], used: Resolved[]): boolean {
    let delta = 0;
    for (const e of edits)
      delta +=
        Buffer.byteLength(e.text, "utf8") - Buffer.byteLength(this.source.slice(e.start, e.end), "utf8");
    let dataBytes = 0;
    for (const r of used) dataBytes += r.uri.length;
    if (!this.ctx.budget.charge(delta, dataBytes)) {
      this.ctx.loader.clear();
      return false;
    }
    for (const e of edits) this.edits.push(e);
    for (const r of used) {
      const a = this.assets.get(r.file);
      if (a) {
        a.refs++;
        a.dataBytes += r.uri.length;
      } else {
        this.assets.set(r.file, {
          page: this.ctx.page,
          file: r.file,
          mime: r.mime,
          bytes: r.bytes,
          refs: 1,
          dataBytes: r.uri.length,
        });
      }
    }
    return true;
  }

  warn(offset: number, code: string, message: string): void {
    if (this.warnings.length >= MAX_PAGE_WARNINGS) {
      this.omittedWarnings++;
      return;
    }
    this.warnings.push({ path: this.ctx.page, code, message, line: this.lineOf(offset) });
  }

  private lineOf(offset: number): number {
    if (!this.lineStarts) {
      this.lineStarts = [0];
      for (let i = 0; i < this.source.length; i++) if (this.source[i] === "\n") this.lineStarts.push(i + 1);
    }
    let lo = 0;
    let hi = this.lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.lineStarts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  }

  result(): InlineResult {
    // Insertions (empty spans) go before a replacement starting at the same offset.
    const sorted = [...this.edits].sort((a, b) => a.start - b.start || a.end - b.end);
    const parts: string[] = [];
    let pos = 0;
    for (const e of sorted) {
      if (e.start < pos) continue; // overlapping edit (cannot happen for well-formed input): keep the first
      parts.push(this.source.slice(pos, e.start), e.text);
      pos = e.end;
    }
    parts.push(this.source.slice(pos));
    return {
      content: sorted.length ? parts.join("") : this.source,
      inlined: [...this.assets.values()],
      warnings: this.warnings,
      omittedWarnings: this.omittedWarnings,
    };
  }
}

/** Relative references only: no scheme, no `//host`, no absolute path, not fragment-only. */
export function isLocalRef(ref: string): boolean {
  if (!ref || ref.startsWith("#")) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(ref)) return false; // http:, https:, data:, blob:, mailto:, C:…
  if (ref.startsWith("/") || ref.startsWith("\\")) return false; // absolute path or //host
  return true;
}

// ───────────────────────────────── Attributes ────────────────────────────────

const ICON_RELS = new Set(["icon", "shortcut", "apple-touch-icon", "mask-icon"]);

function attrValue(el: Element, name: string): string | undefined {
  return el.attrs.find((a) => !a.prefix && a.name === name)?.value;
}

/** The value span of the attribute whose raw source is `source[start, end)` (`name = "value"`). */
function attrValueSpan(
  source: string,
  start: number,
  end: number,
): { start: number; end: number; quote: string } | null {
  const raw = source.slice(start, end);
  const eq = raw.indexOf("=");
  if (eq < 0) return null;
  let v = eq + 1;
  while (v < raw.length && /[\t\n\f\r ]/.test(raw[v]!)) v++; // HTML whitespace only
  const q = raw[v];
  if ((q === '"' || q === "'") && raw.endsWith(q) && raw.length - v >= 2)
    return { start: start + v + 1, end: end - 1, quote: q };
  return { start: start + v, end, quote: "" };
}

/** A URL inside a decoded attribute value: `value.slice(start, end) === url`. */
interface UrlTarget {
  start: number;
  end: number;
  url: string;
}

const CHAR_UNIT = /&(?:#[0-9]+;?|#[xX][0-9a-fA-F]+;?|[A-Za-z][A-Za-z0-9]*;?)|\r\n?|[\s\S]/g;
const charRefCache = new Map<string, string>();

/** What a character reference decodes to inside an attribute value (decoded by parse5 itself). */
function decodeCharRef(ref: string): string {
  let out = charRefCache.get(ref);
  if (out === undefined) {
    const [el] = elements(parseFragment(`<i title="${ref}">`));
    out = (el && attrValue(el, "title")) ?? ref;
    charRefCache.set(ref, out);
  }
  return out;
}

/**
 * Maps offsets in an attribute's decoded value to offsets in its raw source text (-1 inside a
 * character reference or CRLF). Null when decoding the raw text unit by unit does not reproduce the
 * decoded value exactly (then the attribute is left alone).
 */
function rawOffsets(raw: string, decoded: string): Int32Array | null {
  const map = new Int32Array(decoded.length + 1).fill(-1);
  let d = 0;
  for (const m of raw.matchAll(CHAR_UNIT)) {
    const u = m[0];
    const dec =
      u.length > 1 && u[0] === "&" ? decodeCharRef(u) : u[0] === "\r" ? "\n" : u === "\0" ? "\uFFFD" : u;
    if (!decoded.startsWith(dec, d)) return null;
    map[d] = m.index;
    d += dec.length;
  }
  if (d !== decoded.length) return null;
  map[d] = raw.length;
  return map;
}

/**
 * Replaces URLs inside one attribute value in place: only the source text of each replaced URL
 * changes — everything else keeps its original spelling (entities included). An unquoted value gets
 * quotes, added together with its first replacement (a data: URI ends in `=`): `"` unless the raw
 * value contains one, else `'`; a value containing both is left alone. Each file is
 * read only when its URL is about to be replaced; nothing is read or charged for a URL that is not.
 */
function editAttrUrls(
  rw: Rewriter,
  attrStart: number,
  attrEnd: number,
  decoded: string,
  targets: UrlTarget[],
  resolveUrl: (t: UrlTarget) => Resolved | null = (t) => rw.resolve(t.url, attrStart),
): void {
  if (!targets.length || rw.exceeded) return;
  const span = attrValueSpan(rw.source, attrStart, attrEnd);
  const raw = span && rw.source.slice(span.start, span.end);
  const map = span && raw !== null && rawOffsets(raw, decoded);
  if (!span || raw === null || !map) return;
  // An unquoted value must get a delimiter it does not contain (`style=a:url(x);content:"y"`); with both
  // quote characters in it, it is left alone — decided before any file is read.
  const quote = span.quote || (!raw.includes('"') ? '"' : !raw.includes("'") ? "'" : null);
  if (!quote) return;
  let quoted = span.quote !== "";
  for (const t of targets) {
    if (rw.exceeded) return;
    const rs = map[t.start] ?? -1;
    const re = map[t.end] ?? -1;
    if (rs < 0 || re < 0) continue;
    const ref = resolveUrl(t);
    if (!ref) continue;
    // Base64 and the percent-encoded fragment never contain these; checked anyway.
    if (/["'&<>`\s]/.test(ref.uri)) continue;
    const edits: Edit[] = [{ start: span.start + rs, end: span.start + re, text: ref.uri }];
    if (!quoted)
      edits.push(
        { start: span.start, end: span.start, text: quote },
        { start: span.end, end: span.end, text: quote },
      );
    if (!rw.commitEdits(edits, [ref])) return;
    quoted = true;
  }
}

/** The whole value as one URL (HTML strips ASCII whitespace around URL attributes). */
function wholeUrl(value: string): UrlTarget[] {
  const start = value.length - value.replace(/^[\t\n\f\r ]+/, "").length;
  const end = value.replace(/[\t\n\f\r ]+$/, "").length;
  return end > start ? [{ start, end, url: value.slice(start, end) }] : [];
}

interface SrcsetCandidate {
  url: string;
  descriptor: string;
  /** Offsets of `url` in the srcset value. */
  start: number;
  end: number;
}

/** Parses a `srcset` value (HTML spec algorithm, simplified: descriptors run to the next comma). */
export function parseSrcset(value: string): SrcsetCandidate[] {
  const out: SrcsetCandidate[] = [];
  let i = 0;
  const n = value.length;
  const ws = (c: string | undefined) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f";
  while (i < n) {
    while (i < n && (ws(value[i]) || value[i] === ",")) i++;
    if (i >= n) break;
    const start = i;
    let j = i;
    while (j < n && !ws(value[j])) j++;
    let url = value.slice(i, j);
    i = j;
    let descriptor = "";
    if (url.endsWith(",")) {
      url = url.replace(/,+$/, "");
    } else {
      let depth = 0;
      let k = i;
      while (k < n && (value[k] !== "," || depth > 0)) {
        if (value[k] === "(") depth++;
        else if (value[k] === ")") depth = Math.max(0, depth - 1);
        k++;
      }
      descriptor = value.slice(i, k).trim();
      i = k + 1;
    }
    if (url) out.push({ url, descriptor, start, end: start + url.length });
  }
  return out;
}

/** Local-looking srcset candidates (cheap check, no file access). */
function srcsetTargets(value: string): UrlTarget[] {
  return parseSrcset(value).filter((c) => maybeLocal(c.url));
}

/** Local-looking `url(…)`s of a style attribute value. */
function styleTargets(value: string): UrlTarget[] {
  if (!/url\(/i.test(value)) return [];
  return findCssUrls(value)
    .map((u) => ({ start: u.start, end: u.end, url: cssUnescape(value.slice(u.start, u.end)) }))
    .filter((t) => maybeLocal(t.url));
}

/** Cheap pre-check (no file access): could this HTML/CSS URL be a local file reference? */
function maybeLocal(url: string): boolean {
  return isLocalRef(url.replace(URL_TRIM, "").replace(/\\/g, "/"));
}

// ──────────────────────────────────── CSS ────────────────────────────────────

/** A `url(…)` value in CSS: the raw span (inside quotes, if any) relative to the CSS text. */
interface CssUrl {
  start: number;
  end: number;
}

/** CSS whitespace before preprocessing (CR, LF, FF, CRLF all count as a newline). */
const CSS_WS = /[ \t\n\r\f]/;
const CSS_NEWLINE = /[\n\r\f]/;

/** Length of the escape starting at the backslash at `i` (`\` + CRLF counts as one escaped newline). */
function escapeLength(css: string, i: number): number {
  return css[i + 1] === "\r" && css[i + 2] === "\n" ? 3 : 2;
}

/** End index (exclusive) of the CSS string starting at `i` (a quote); an unescaped newline ends it. */
function skipCssString(css: string, i: number): number {
  const q = css[i];
  let j = i + 1;
  while (j < css.length) {
    const c = css[j]!;
    if (c === "\\") j += escapeLength(css, j);
    else if (c === q) return j + 1;
    else if (CSS_NEWLINE.test(c)) return j;
    else j++;
  }
  return css.length;
}

function isIdentChar(c: string | undefined): boolean {
  return c !== undefined && (/[A-Za-z0-9_-]/.test(c) || c.charCodeAt(0) >= 0x80);
}

/**
 * Finds `url(…)` functions in CSS (comments and quoted strings skipped, `url` must be a whole
 * identifier): `url(a.png)`, `url("a.png")`, `url('a.png')`. Works on the unpreprocessed text, treating
 * CRLF/CR/FF like a newline, so offsets are those of the source.
 */
export function findCssUrls(css: string): CssUrl[] {
  const out: CssUrl[] = [];
  const n = css.length;
  let i = 0;
  while (i < n) {
    const c = css[i]!;
    if (c === "/" && css[i + 1] === "*") {
      const e = css.indexOf("*/", i + 2);
      i = e < 0 ? n : e + 2;
    } else if (c === '"' || c === "'") {
      i = skipCssString(css, i);
    } else if (c === "\\") {
      i += escapeLength(css, i);
    } else if (isIdentChar(c)) {
      let j = i;
      while (j < n && (isIdentChar(css[j]) || css[j] === "\\"))
        j += css[j] === "\\" ? escapeLength(css, j) : 1;
      if (css[j] === "(" && css.slice(i, j).toLowerCase() === "url") {
        const parsed = parseCssUrlFunction(css, j + 1);
        if (parsed.url) out.push(parsed.url);
        i = parsed.end;
      } else {
        i = j;
      }
    } else {
      i++;
    }
  }
  return out;
}

/** Parses the inside of `url(` starting at `k`; returns the value span (if valid) and where to continue. */
function parseCssUrlFunction(css: string, k: number): { url: CssUrl | null; end: number } {
  const n = css.length;
  let i = k;
  while (i < n && CSS_WS.test(css[i]!)) i++;
  const q = css[i];
  if (q === '"' || q === "'") {
    const end = skipCssString(css, i);
    if (css[end - 1] !== q || end - 1 === i) return { url: null, end };
    let j = end;
    while (j < n && CSS_WS.test(css[j]!)) j++;
    if (css[j] !== ")") return { url: null, end }; // e.g. url("a" b): not a plain URL
    return { url: { start: i + 1, end: end - 1 }, end: j + 1 };
  }
  const start = i;
  while (i < n) {
    const c = css[i]!;
    if (c === ")") return { url: i > start ? { start, end: i } : null, end: i + 1 };
    if (c === "\\") {
      if (CSS_NEWLINE.test(css[i + 1] ?? "")) break; // escaped newline: bad url
      i += 2;
      continue;
    }
    if (CSS_WS.test(c)) {
      const end = i;
      while (i < n && CSS_WS.test(css[i]!)) i++;
      if (css[i] === ")") return { url: end > start ? { start, end } : null, end: i + 1 };
      break;
    }
    // eslint-disable-next-line no-control-regex
    if (c === '"' || c === "'" || c === "(" || /[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(c)) break;
    i++;
  }
  // bad url: consume up to the closing parenthesis
  const close = css.indexOf(")", i);
  return { url: null, end: close < 0 ? n : close + 1 };
}

/** Resolves CSS escapes (`\26`, `\"`, escaped newlines). */
export function cssUnescape(s: string): string {
  return s.replace(
    /\\(?:([0-9a-fA-F]{1,6})(?:\r\n|[ \t\n\r\f])?|(\r\n|[\n\r\f])|([\s\S]))/g,
    (_m, hex: string | undefined, nl: string | undefined, ch: string | undefined) => {
      if (hex) {
        const cp = parseInt(hex, 16);
        return cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) ? "�" : String.fromCodePoint(cp);
      }
      if (nl) return "";
      return ch ?? "";
    },
  );
}

/** `<style>` text is raw: each URL is replaced in place in the source. */
function rewriteStyleElement(rw: Rewriter, el: Element): void {
  for (const child of el.childNodes) {
    const loc = child.sourceCodeLocation;
    if (child.nodeName !== "#text" || !loc) continue;
    const css = rw.source.slice(loc.startOffset, loc.endOffset);
    for (const u of findCssUrls(css)) {
      const start = loc.startOffset + u.start;
      const ref = rw.resolve(cssUnescape(css.slice(u.start, u.end)), start);
      if (ref && !rw.commit(start, loc.startOffset + u.end, ref.uri, [ref])) return;
    }
  }
}

// ───────────────────────────────── HTML pages ────────────────────────────────

/** Attribute `name` of `el`: its decoded value and its source span (relative to the parsed text). */
function attrAt(el: Element, name: string): { value: string; start: number; end: number } | null {
  const value = attrValue(el, name);
  const loc = el.sourceCodeLocation?.attrs?.[name];
  return value === undefined || !loc ? null : { value, start: loc.startOffset, end: loc.endOffset };
}

const HTML_NS = "http://www.w3.org/1999/xhtml";

/** An HTML-namespace element with this tag (not e.g. an SVG `<style>` or MathML element of that name). */
function isHtml(el: Element, ...tags: string[]): boolean {
  return el.namespaceURI === HTML_NS && tags.includes(el.tagName);
}

function visitElement(rw: Rewriter, el: Element): void {
  if (!el.sourceCodeLocation) return; // implied by the parser, not in the source
  const tag = el.namespaceURI === HTML_NS ? el.tagName : "";
  const urlAttr = (name: string) => {
    const a = attrAt(el, name);
    if (a) editAttrUrls(rw, a.start, a.end, a.value, wholeUrl(a.value));
  };
  if (tag === "img" || tag === "source") {
    urlAttr("src");
    const s = attrAt(el, "srcset");
    if (s) editAttrUrls(rw, s.start, s.end, s.value, srcsetTargets(s.value));
  } else if (tag === "video") {
    urlAttr("poster");
  } else if (tag === "link") {
    const rels = (attrValue(el, "rel") ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    if (rels.length && rels.every((r) => ICON_RELS.has(r))) urlAttr("href");
  } else if (tag === "style") {
    rewriteStyleElement(rw, el);
  }
  const style = attrAt(el, "style");
  if (style) editAttrUrls(rw, style.start, style.end, style.value, styleTargets(style.value));
}

/** Every element in document order (template contents included), without recursion. */
function* elements(root: ParentNode): Generator<Element> {
  const stack: Node[] = [...(root.childNodes as Node[])].reverse();
  while (stack.length) {
    const node = stack.pop()!;
    if (!("tagName" in node)) continue;
    yield node;
    // Only an HTML <template> has a content fragment (an SVG/MathML <template> is an ordinary element).
    const content = isHtml(node, "template")
      ? (node as Partial<DefaultTreeAdapterTypes.Template>).content
      : undefined;
    const fragment = (content?.childNodes ?? []) as Node[];
    for (let i = fragment.length - 1; i >= 0; i--) stack.push(fragment[i]!);
    const kids = (node.childNodes ?? []) as Node[];
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
  }
}

export function inlineHtml(source: string, ctx: InlineContext): InlineResult {
  const rw = new Rewriter(source, ctx);
  for (const el of elements(parse(source, { sourceCodeLocationInfo: true }))) {
    if (rw.exceeded) break;
    visitElement(rw, el);
  }
  return rw.result();
}

// ───────────────────────────────── Markdown ──────────────────────────────────

/** Index of the `]` closing the bracket opened at `open` (escapes and nesting respected), or -1. */
function closingBracket(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (c === "\\") i++;
    else if (c === "[") depth++;
    else if (c === "]" && --depth === 0) return i;
  }
  return -1;
}

/** CommonMark backslash escapes, resolved as marked resolves them in link destinations. */
function unescapeMarkdown(s: string): string {
  return s.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~])/g, "$1");
}

/** What may follow a link destination up to the closing `)` (optional title), per marked's grammar. */
const AFTER_DESTINATION =
  /^(?:[ \t]*(?:\n[ \t]*)?(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\((?:\\[\s\S]|[^)\\])*\)))?\s*\)$/;

/**
 * The destination span (inside `<>` for the angle form) in the raw text of a marked `image` token
 * `![alt](dest "title")`, following marked's link grammar. Verified: the destination must resolve
 * to exactly the token's `href` and the rest of the raw text must be an optional title and `)`;
 * otherwise null (the image is left alone; there are never partial edits).
 */
function imageDestination(raw: string, href: string): { start: number; end: number } | null {
  if (!raw.startsWith("![")) return null;
  const close = closingBracket(raw, 1);
  if (close < 0 || raw[close + 1] !== "(") return null; // reference-style image
  let i = close + 2;
  while (i < raw.length && /\s/.test(raw[i]!)) i++; // marked: `\(\s*`
  let start: number;
  let end: number;
  let after: number;
  if (raw[i] === "<") {
    start = i + 1;
    end = start;
    while (end < raw.length && raw[end] !== ">" && raw[end] !== "\n" && raw[end] !== "<") {
      if (raw[end] === "\\") end++;
      end++;
    }
    if (raw[end] !== ">") return null;
    after = end + 1;
  } else {
    start = i;
    end = i;
    let depth = 0;
    while (end < raw.length) {
      const c = raw[end]!;
      const code = c.charCodeAt(0);
      if (code <= 0x20) break; // marked: [^ \t\n\x00-\x1f]* (Unicode spaces belong to it)
      if (c === "\\") {
        end += 2;
        continue;
      }
      if (c === "(") depth++;
      else if (c === ")") {
        if (depth === 0) break;
        depth--;
      }
      end++;
    }
    end = Math.min(end, raw.length);
    after = end;
  }
  if (end <= start) return null;
  const value = raw.slice(start, end);
  if (unescapeMarkdown(raw[start - 1] === "<" ? value : value.trim()) !== href) return null;
  if (!AFTER_DESTINATION.test(raw.slice(after))) return null;
  return { start, end };
}

/** Maps a range of a token's raw text to the lexed text: one segment per verbatim piece. */
interface Seg {
  raw: number;
  src: number;
  len: number;
}

/**
 * Characters marked drops between a container's source and its children's raw text: blockquote and
 * list prefixes, heading hashes, emphasis/link/table punctuation, task-list boxes, whitespace.
 */
const GAP = /[\s>#*_~\-+|:.)0-9=[\]xX]/;

/**
 * Finds the source positions of marked tokens. A token's raw text is located at the cursor of its
 * parent, after a gap of `GAP` characters only; tokens whose lines were de-prefixed (inside
 * blockquotes and lists) are located line by line. A token that cannot be located stops its siblings
 * from being located (they are then not inlined), so a match is never taken from the wrong place.
 */
class Locator {
  private readonly text: string;
  constructor(text: string) {
    this.text = text;
  }

  private find(needle: string, from: number, end: number): number {
    for (let i = from; i + needle.length <= end; i++) {
      if (this.text.startsWith(needle, i)) return i;
      if (!GAP.test(this.text[i]!)) return -1;
    }
    return -1;
  }

  locate(raw: string, cursor: number, end: number): { segs: Seg[]; start: number; end: number } | null {
    if (!raw.includes("\n")) {
      if (!raw) return { segs: [], start: cursor, end: cursor };
      const at = this.find(raw, cursor, end);
      return at < 0
        ? null
        : { segs: [{ raw: 0, src: at, len: raw.length }], start: at, end: at + raw.length };
    }
    if (this.text.startsWith(raw, cursor) && cursor + raw.length <= end)
      return { segs: [{ raw: 0, src: cursor, len: raw.length }], start: cursor, end: cursor + raw.length };
    const segs: Seg[] = [];
    let pos = cursor;
    let rawOff = 0;
    for (const line of raw.split("\n")) {
      if (line) {
        const at = this.find(line, pos, end);
        if (at < 0) return null;
        segs.push({ raw: rawOff, src: at, len: line.length });
        pos = at + line.length;
      }
      rawOff += line.length + 1;
    }
    return { segs, start: segs[0]?.src ?? cursor, end: pos };
  }
}

/** Maps `raw[a, b)` through the segments; null unless it lies within one verbatim segment. */
function mapRange(segs: Seg[], a: number, b: number): [number, number] | null {
  for (const s of segs) if (a >= s.raw && b <= s.raw + s.len) return [s.src + a - s.raw, s.src + b - s.raw];
  return null;
}

/** Children of a marked token in document order (tables are handled cell by cell instead). */
function childTokens(t: Token): Token[] {
  if (t.type === "list") return (t as Tokens.List).items;
  return "tokens" in t && Array.isArray(t.tokens) ? (t.tokens as Token[]) : [];
}

/**
 * Source ranges of the cells of one table row `text[from, to)`, split like marked's splitCells: on
 * pipes not escaped by an odd number of backslashes, an outer leading/trailing pipe dropped, cells
 * trimmed.
 */
function tableCells(text: string, from: number, to: number): [number, number][] {
  let s = from;
  let e = to;
  while (s < e && /\s/.test(text[s]!)) s++;
  while (e > s && /\s/.test(text[e - 1]!)) e--;
  const pipes: number[] = [];
  for (let i = s; i < e; i++) {
    if (text[i] !== "|") continue;
    let bs = 0;
    for (let k = i - 1; k >= s && text[k] === "\\"; k--) bs++;
    if (bs % 2 === 0) pipes.push(i);
  }
  const bounds = [s - 1, ...pipes, e];
  const cells: [number, number][] = [];
  for (let k = 0; k + 1 < bounds.length; k++) {
    let a = bounds[k]! + 1;
    let b = bounds[k + 1]!;
    while (a < b && /\s/.test(text[a]!)) a++;
    while (b > a && /\s/.test(text[b - 1]!)) b--;
    cells.push([a, b]);
  }
  if (pipes[0] === s) cells.shift(); // leading pipe
  if (pipes.at(-1) === e - 1) cells.pop(); // trailing pipe
  return cells;
}

/** The text marked lexes (BOM stripped, CRLF/CR → LF) and a map from its offsets to the source's. */
function markedText(source: string): { text: string; toSource: (i: number) => number } {
  const bom = source.startsWith("\uFEFF") ? 1 : 0;
  if (!source.includes("\r")) return { text: source.slice(bom), toSource: (i) => i + bom };
  const map: number[] = [];
  let text = "";
  for (let i = bom; i < source.length; i++) {
    map.push(i);
    if (source[i] === "\r") {
      text += "\n";
      if (source[i + 1] === "\n") i++;
    } else text += source[i];
  }
  map.push(source.length);
  return { text, toSource: (i) => map[i]! };
}

/**
 * End (exclusive) of the start tag beginning at `i` (`<name …>`, HTML attribute syntax), or -1.
 * `noQuote` remembers from where on a quote character no longer occurs (keeps repeated failures cheap).
 */
function startTagEnd(html: string, i: number, noQuote: Record<string, number>): number {
  let j = i + 1;
  while (j < html.length && !/[\s/>]/.test(html[j]!)) j++; // tag name
  while (j < html.length) {
    const c = html[j]!;
    if (c === ">") return j + 1;
    if (/[\s/]/.test(c)) {
      j++;
      continue;
    }
    while (j < html.length && !/[\s/>=]/.test(html[j]!)) j++; // attribute name
    while (j < html.length && /\s/.test(html[j]!)) j++;
    if (html[j] !== "=") continue;
    j++;
    while (j < html.length && /\s/.test(html[j]!)) j++;
    const q = html[j];
    if (q === '"' || q === "'") {
      const close = j + 1 >= (noQuote[q] ?? Infinity) ? -1 : html.indexOf(q, j + 1);
      if (close < 0) {
        noQuote[q] = Math.min(noQuote[q] ?? Infinity, j + 1);
        return -1;
      }
      j = close + 1;
    } else {
      while (j < html.length && !/[\s>]/.test(html[j]!)) j++;
    }
  }
  return -1;
}

/**
 * Every `<img>`/`<source>` start tag in an html token, wherever it is: each tag is parsed on its own
 * (parse5, for decoded values and attribute spans), so raw-text context does not hide one. Whether the
 * server really renders it as an image is decided afterwards (see inlineMarkdown).
 */
function imageTags(html: string): { el: Element; offset: number }[] {
  const out: { el: Element; offset: number }[] = [];
  const noQuote: Record<string, number> = {};
  let lastEnd = 0;
  for (const m of html.matchAll(/<(?:img|source)(?=[\s/>])/gi)) {
    if (m.index < lastEnd) continue; // inside the previous tag (an attribute value): not a tag
    const end = startTagEnd(html, m.index, noQuote);
    if (end < 0) continue;
    lastEnd = end;
    const [el] = elements(parseFragment(html.slice(m.index, end), { sourceCodeLocationInfo: true }));
    if (el && isHtml(el, "img", "source") && el.sourceCodeLocation?.startOffset === 0)
      out.push({ el, offset: m.index });
  }
  return out;
}

/** Inline runs that can hold an image token or an `<img>`/`<source>` tag. */
const MAY_HOLD_IMAGE = /!\[|<(?:img|source)\b/i;

/**
 * marked's `lex()` (same options as the server, packages/shared/src/markdown.ts; its heading-id
 * extension does not affect lexing), except that inline content is only tokenised for the runs that
 * can contain an image: block structure is complete, other blocks just have no inline children.
 * Inline lexing of every paragraph is most of marked's time and not needed here.
 */
function lexForImages(text: string): Token[] {
  const lexer = new Lexer(new Marked({ gfm: true, breaks: false, async: false }).defaults);
  lexer.blockTokens(text, lexer.tokens);
  for (const run of lexer.inlineQueue) {
    if (!MAY_HOLD_IMAGE.test(run.src)) continue;
    lexer.state.inRawBlock = false; // as in Lexer.lex
    lexer.inlineTokens(run.src, run.tokens);
  }
  lexer.inlineQueue = [];
  return lexer.tokens;
}

/**
 * Runs `fn` with console output muted: the renderer's dependencies log diagnostics (parse-srcset
 * prints invalid descriptors with `console.log`), which would corrupt `--json` output on stdout.
 */
function quietly<T>(fn: () => T): T {
  const methods = ["log", "info", "warn", "error", "debug", "trace"] as const;
  const saved = methods.map((m) => console[m]);
  for (const m of methods) console[m] = () => {};
  try {
    return fn();
  } finally {
    methods.forEach((m, i) => (console[m] = saved[i]!));
  }
}

/** An `<img>`/`<source>` attribute (src or srcset) found in a Markdown html token. */
interface MdAttr {
  attrStart: number;
  attrEnd: number;
  value: string;
}

/** A Markdown reference that may be rewritten, with the source offset its marker is inserted at. */
type MdTarget =
  | { kind: "image"; start: number; end: number; at: number }
  | { kind: "attr"; attr: MdAttr; t: UrlTarget; at: number };

/**
 * Inlines a Markdown page.
 *
 * 1. Candidates come from the original source's marked tokens: `image` tokens and `<img>`/`<source>`
 *    tags inside `html` tokens, each located in the source exactly (verified text).
 * 2. A copy of the source with a unique `#marker` appended to each candidate URL (nothing removed:
 *    the server sees every original URL) is rendered with the server's own renderer
 *    (`renderMarkdown`: marked + sanitize-html). A candidate is confirmed only if its URL comes out of
 *    the sanitised output, followed by its marker, as the `src` of an `<img>`/`<source>` or as one of
 *    its `srcset` candidates; the rendered URL (without the marker) is what gets resolved. References
 *    the server does not render as images — in code, inside raw-text elements such as `<textarea>`,
 *    with a scheme or a `srcset` descriptor the sanitiser drops, … — are never read or rewritten.
 * 3. Confirmed candidates are rewritten in the original source, files read one at a time.
 */
export function inlineMarkdown(source: string, ctx: InlineContext): InlineResult {
  const rw = new Rewriter(source, ctx);
  if (!source.includes("![") && !/<(img|source)\b/i.test(source)) return rw.result();
  const failed = (err: unknown) => {
    rw.warn(
      0,
      "asset-inline-failed",
      `could not parse the Markdown to find images (${(err as Error)?.message ?? err}); no images were inlined in this page`,
    );
    return rw.result();
  };

  const { text, toSource } = markedText(source);
  let tokens: Token[];
  try {
    tokens = lexForImages(text);
  } catch (err) {
    return failed(err);
  }

  /** Maps `raw[a, b)` of a located token to the source; null unless it is there verbatim. */
  const toSourceRange = (raw: string, segs: Seg[], a: number, b: number): [number, number] | null => {
    const r = mapRange(segs, a, b);
    if (!r) return null;
    const s = toSource(r[0]);
    const e = toSource(r[1]);
    return source.slice(s, e) === raw.slice(a, b) ? [s, e] : null;
  };

  // 1. Candidates from the tokens, located without recursion (deeply nested input cannot overflow).
  const targets: MdTarget[] = [];
  const locator = new Locator(text);
  type Frame = { tokens: Token[]; i: number; cursor: number; end: number };
  const stack: Frame[] = [{ tokens, i: 0, cursor: 0, end: text.length }];
  while (stack.length) {
    const frame = stack[stack.length - 1]!;
    if (frame.i >= frame.tokens.length) {
      stack.pop();
      continue;
    }
    const t = frame.tokens[frame.i++]!;
    const loc = locator.locate(t.raw, frame.cursor, frame.end);
    if (!loc) {
      stack.pop(); // cannot place this token: leave it and its later siblings alone
      continue;
    }
    frame.cursor = loc.end;

    // An href that is literally external (scheme, `//host`, `/path`, `#frag`) stays so after the
    // render's entity decoding and URL cleaning: no need to confirm it.
    if (t.type === "image" && maybeLocal((t as Tokens.Image).href)) {
      const img = t as Tokens.Image;
      const d = imageDestination(img.raw, img.href);
      const range = d && toSourceRange(img.raw, loc.segs, d.start, d.end);
      if (range) targets.push({ kind: "image", start: range[0], end: range[1], at: range[1] });
    } else if (t.type === "html" && /<(img|source)\b/i.test(t.raw)) {
      for (const { el, offset } of imageTags(t.raw)) {
        for (const name of ["src", "srcset"] as const) {
          const a = attrAt(el, name);
          const range = a && toSourceRange(t.raw, loc.segs, offset + a.start, offset + a.end);
          const span = range && attrValueSpan(source, range[0], range[1]);
          const map = span && rawOffsets(source.slice(span.start, span.end), a.value);
          if (!a || !range || !span || !map) continue;
          const attr: MdAttr = { attrStart: range[0], attrEnd: range[1], value: a.value };
          for (const ut of name === "src"
            ? wholeUrl(a.value).filter((u) => maybeLocal(u.url))
            : srcsetTargets(a.value)) {
            const rs = map[ut.start] ?? -1;
            const re = map[ut.end] ?? -1;
            if (rs >= 0 && re >= 0) targets.push({ kind: "attr", attr, t: ut, at: span.start + re });
          }
        }
      }
    }

    if (t.type === "table") {
      // Cell by cell: marked unescapes `\|` in cell text, so one cell must not derail the others.
      const table = t as Tokens.Table;
      const lines = table.raw.split("\n");
      const cellFrames: Frame[] = [];
      let rawOff = 0;
      for (let li = 0; li < lines.length; li++) {
        const line = lines[li]!;
        const row = li === 0 ? table.header : li >= 2 ? table.rows[li - 2] : undefined;
        const r = row && line ? mapRange(loc.segs, rawOff, rawOff + line.length) : null;
        rawOff += line.length + 1;
        if (!row || !r) continue;
        const cells = tableCells(text, r[0], r[1]);
        for (let ci = 0; ci < cells.length; ci++) {
          const cell = row[ci];
          if (cell?.tokens.length)
            cellFrames.push({ tokens: cell.tokens, i: 0, cursor: cells[ci]![0], end: cells[ci]![1] });
        }
      }
      for (let k = cellFrames.length - 1; k >= 0; k--) stack.push(cellFrames[k]!);
      continue;
    }
    const kids = childTokens(t);
    if (kids.length) stack.push({ tokens: kids, i: 0, cursor: loc.start, end: loc.end });
  }
  if (!targets.length) return rw.result();
  targets.sort((a, b) => a.at - b.at);

  // 2. Render a copy with a marker after each candidate URL; collect the markers that come out as
  //    image URLs. Every `<img`/`<source` in the sanitised output is a real element (the sanitiser
  //    escapes text and attribute values), so a plain scan finds them.
  let tag: string;
  do tag = "sdinl" + randomBytes(6).toString("hex");
  while (source.includes(tag));
  const parts: string[] = [];
  let pos = 0;
  for (let i = 0; i < targets.length; i++) {
    parts.push(source.slice(pos, targets[i]!.at), `#${tag}${i}x`);
    pos = targets[i]!.at;
  }
  parts.push(source.slice(pos));
  const rendered = new Map<number, string>();
  const markerRe = new RegExp(`#${tag}(\\d+)x$`);
  const note = (url: string) => {
    const m = markerRe.exec(url);
    if (m) rendered.set(Number(m[1]), url.slice(0, m.index));
  };
  try {
    const html = quietly(() => renderMarkdown(parts.join(""), "").html);
    for (const m of html.matchAll(/<(?:img|source)\b[^>]*>/gi)) {
      const [el] = elements(parseFragment(m[0]));
      if (!el || !isHtml(el, "img", "source")) continue;
      const src = attrValue(el, "src");
      if (src !== undefined) note(src.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, ""));
      const srcset = attrValue(el, "srcset");
      if (srcset !== undefined) for (const c of parseSrcset(srcset)) note(c.url);
    }
  } catch (err) {
    return failed(err);
  }

  // 3. Rewrite the confirmed candidates in the original source (files are read only now, in order).
  const byAttr = new Map<MdAttr, UrlTarget[]>();
  for (let i = 0; i < targets.length; i++) {
    const c = targets[i]!;
    const url = rendered.get(i);
    if (url === undefined) continue; // not rendered as an image by the server: never read
    if (c.kind === "image") {
      if (rw.exceeded) break;
      const ref = rw.resolve(url, c.start);
      if (ref) rw.commit(c.start, c.end, ref.uri, [ref]);
    } else if (url === c.t.url) {
      let list = byAttr.get(c.attr);
      if (!list) byAttr.set(c.attr, (list = []));
      list.push(c.t);
    }
  }
  for (const [attr, list] of byAttr) {
    if (rw.exceeded) break;
    editAttrUrls(rw, attr.attrStart, attr.attrEnd, attr.value, list);
  }
  return rw.result();
}

export function inlineImages(content: string, kind: "html" | "md", ctx: InlineContext): InlineResult {
  return kind === "html" ? inlineHtml(content, ctx) : inlineMarkdown(content, ctx);
}
