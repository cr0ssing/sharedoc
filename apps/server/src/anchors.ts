/**
 * Server-side anchor resolution on a parsed DOM. Pure (no I/O): used to validate API-created
 * anchors and to re-anchor comments when a new version is uploaded.
 *
 * The HTML is first run through parse5 (a spec-compliant tree builder, so implied
 * `<tbody>`/`<body>`/auto-closed `<p>` match what browsers build) and then loaded into linkedom
 * for `querySelectorAll`.
 */
import { parseHTML } from "linkedom";
import { parse, serialize } from "parse5";
import {
  normalizeText,
  type Anchor,
  type PageKind,
  type DrawingAnchor,
  type ElementAnchor,
  type TextAnchor,
} from "@sharedoc/shared";

export const CONTEXT_CHARS = 32;
export const ELEMENT_TEXT_CHARS = 120;
/** Quotes at least this long are trusted on their own when re-anchoring. */
const SELF_IDENTIFYING_QUOTE = 20;
/** Context characters that must still agree when re-anchoring a short quote. */
const MIN_CONTEXT_MATCH = 3;
const SKIP_TAGS = new Set(["script", "style", "noscript", "template"]);
/** Occurrences of a quote beyond this are not considered (bounded work on pathological pages). */
export const MAX_CANDIDATES = 10_000;
/** `textSimilarity` threshold for an element found by its old selector to still count as the same one. */
export const ELEMENT_SIMILARITY = 0.6;

// Minimal structural DOM types (linkedom's own typings are loose).
interface DomNode {
  nodeType: number;
  nodeValue: string | null;
  childNodes: ArrayLike<DomNode>;
  parentNode: DomNode | null;
}
interface DomElement extends DomNode {
  localName: string;
  id: string;
  parentElement: DomElement | null;
  children: ArrayLike<DomElement>;
  getAttribute(name: string): string | null;
}
interface DomDocument {
  body: DomElement | null;
  documentElement: DomElement;
  querySelectorAll(selector: string): ArrayLike<DomElement>;
  getElementsByTagName(tag: string): ArrayLike<DomElement>;
}

interface TextSpan {
  node: DomNode;
  start: number;
  end: number;
}

/** A parsed page with its whitespace-normalised body text and node → offset map. */
export interface PageModel {
  document: DomDocument;
  /** `normalizeText` of all text in <body>, skipping script/style. */
  text: string;
  spans: TextSpan[];
  /** The stored page is a converted PDF (known from the page's kind, never from its markup). */
  pdf: boolean;
}

/** `kind`: the page's stored kind; only a `pdf` page gets the text-layer rule of `pdfPageOf`. */
export function parsePage(html: string, kind: PageKind = "html"): PageModel {
  const normalized = serialize(parse(html));
  const { document } = parseHTML(normalized) as unknown as { document: DomDocument };
  const root = document.body ?? document.documentElement;
  const spans: TextSpan[] = [];
  let out = "";
  let pendingSpace = false;
  // Iterative (explicit stack): deeply nested markup must not overflow the call stack.
  const stack: DomNode[] = [root];
  while (stack.length) {
    const node = stack.pop() as DomNode;
    if (node.nodeType === 3) {
      const value = node.nodeValue ?? "";
      let first = -1;
      for (const ch of value) {
        if (/\s/.test(ch)) {
          pendingSpace = true;
        } else {
          if (pendingSpace && out.length > 0) out += " ";
          pendingSpace = false;
          if (first < 0) first = out.length;
          out += ch;
        }
      }
      spans.push({ node, start: first < 0 ? out.length : first, end: out.length });
      continue;
    }
    if (node.nodeType === 1 && SKIP_TAGS.has((node as DomElement).localName)) continue;
    pushChildren(stack, node);
  }
  return { document, text: out, spans, pdf: kind === "pdf" };
}

/** Pushes children in reverse so popping visits them in document order. */
function pushChildren(stack: DomNode[], node: DomNode): void {
  const kids = node.childNodes;
  for (let i = kids.length - 1; i >= 0; i--) {
    const k = kids[i];
    if (k) stack.push(k);
  }
}

/** Normalised text of one element (script/style skipped). */
export function elementText(el: DomElement): string {
  let raw = "";
  const stack: DomNode[] = [el];
  while (stack.length) {
    const node = stack.pop() as DomNode;
    if (node.nodeType === 3) raw += node.nodeValue ?? "";
    else if (node.nodeType === 1 && SKIP_TAGS.has((node as DomElement).localName)) continue;
    else pushChildren(stack, node);
  }
  return normalizeText(raw);
}

/**
 * Similarity of two normalised snippets in [0,1]: the better of (shared prefix / longer length)
 * and the Dice coefficient of their lower-cased word sets. Two empty snippets are identical.
 */
export function textSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  if (!a || !b) return 0;
  const prefix = commonPrefixLen(a, b) / Math.max(a.length, b.length);
  const words = (s: string) =>
    new Set(
      s
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter(Boolean),
    );
  const wa = words(a);
  const wb = words(b);
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared++;
  const dice = wa.size + wb.size ? (2 * shared) / (wa.size + wb.size) : 0;
  return Math.max(prefix, dice);
}

function contains(ancestor: DomNode, node: DomNode): boolean {
  for (let n: DomNode | null = node; n; n = n.parentNode) if (n === ancestor) return true;
  return false;
}

/** [start,end) of an element's text within the page text, or null if it has none. */
function elementRange(page: PageModel, el: DomElement): [number, number] | null {
  let start = -1;
  let end = -1;
  for (const s of page.spans) {
    if (s.end > s.start && contains(el, s.node)) {
      if (start < 0) start = s.start;
      end = s.end;
    }
  }
  return start < 0 ? null : [start, end];
}

/**
 * The page section (`section.pdf-page#page-N`) of an element in a converted PDF's text layer, else
 * null. A selection's hint names its run positionally (`div.tl > span:nth-child(7)`), which points at
 * another run as soon as a new version has a line more above it; the page is as specific as a hint
 * can stay there (prefix and suffix then single out the occurrence). Only for pages stored as a
 * converted PDF (`PageModel.pdf`): uploaded HTML with the same classes keeps its hints as they are.
 */
function pdfPageOf(el: DomElement): DomElement | null {
  const classes = (e: DomElement) => (e.getAttribute("class") ?? "").split(/\s+/);
  let inLayer = false;
  for (let e: DomElement | null = el; e; e = e.parentElement) {
    if (e.localName === "div" && classes(e).includes("tl")) inLayer = true;
    else if (e.localName === "section" && classes(e).includes("pdf-page"))
      return inLayer && /^page-\d+$/.test(e.id) ? e : null;
  }
  return null;
}

function querySafe(page: PageModel, selector: string): DomElement[] | null {
  try {
    return Array.from(page.document.querySelectorAll(selector));
  } catch {
    return null;
  }
}

/** At most MAX_CANDIDATES + 1 occurrences (one extra so callers can tell the cap was hit). */
function allIndexes(haystack: string, needle: string): number[] {
  const out: number[] = [];
  if (!needle) return out;
  let i = haystack.indexOf(needle);
  while (i >= 0 && out.length <= MAX_CANDIDATES) {
    out.push(i);
    i = haystack.indexOf(needle, i + 1);
  }
  return out;
}

/** Occurrences of `exact` in the page text as [start,end) ranges; falls back to whitespace-insensitive matching. */
function findOccurrences(text: string, exact: string): [number, number][] {
  const direct = allIndexes(text, exact).map((i): [number, number] => [i, i + exact.length]);
  if (direct.length) return direct;
  // Fallback: ignore whitespace entirely (block boundaries may or may not produce a space client-side).
  const map: number[] = [];
  let squashed = "";
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== " ") {
      squashed += text[i];
      map.push(i);
    }
  }
  const needle = exact.replace(/\s+/g, "");
  return allIndexes(squashed, needle).map((s): [number, number] => [
    map[s] ?? 0,
    (map[s + needle.length - 1] ?? 0) + 1,
  ]);
}

function commonPrefixLen(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
}

/**
 * How many characters of `prefix` (from its end) / `suffix` (from its start) agree with the page
 * text around [start,end), ignoring the space at the boundary. Index-based: no slicing of the page
 * text, so scoring is O(context length) per candidate.
 */
function contextScore(text: string, start: number, end: number, prefix: string, suffix: string): number {
  let score = 0;
  if (prefix) {
    let i = start - 1;
    while (i >= 0 && text[i] === " ") i--;
    let j = prefix.length - 1;
    for (; j >= 0 && i >= 0 && text[i] === prefix[j]; i--, j--) score++;
  }
  if (suffix) {
    let i = end;
    while (i < text.length && text[i] === " ") i++;
    let j = 0;
    for (; j < suffix.length && i < text.length && text[i] === suffix[j]; i++, j++) score++;
  }
  return score;
}

/**
 * An anchor as re-anchoring reads and writes it: a drawing comes without its `shapes`. They can be
 * ~200 KB of ink that re-anchoring never looks at (it only re-finds the base element), so a publish
 * neither loads nor rewrites them (see `anchoredRoots` / `setReanchored` in comments.ts).
 */
export type AnchorHead = Exclude<Anchor, DrawingAnchor> | Omit<DrawingAnchor, "shapes">;

export type ResolveResult<A> =
  | { ok: true; anchor: A; changed: boolean }
  | { ok: false; reason: "not-found" | "ambiguous"; message: string };

/** Result of `matchText`: the chosen occurrence and whether it was singled out. */
export interface TextMatch {
  /** Occurrences of the quote considered (capped at MAX_CANDIDATES + 1). */
  count: number;
  /** The best candidate (first in document order among equally good ones); -1 when count is 0. */
  start: number;
  end: number;
  /** True when exactly one candidate is best: the quote is unique, or selector/context single it out. */
  unique: boolean;
}

/**
 * Picks the occurrence of `exact` in the normalised page `text` that an anchor means. Pure, and
 * mirrored step by step by the viewer's bridge (`apps/web/src/bridge/text-match.js`); both are run
 * against `packages/shared/fixtures/text-anchors.json` so they cannot drift:
 *  1. candidates: occurrences of `exact` (at most MAX_CANDIDATES + 1), else whitespace-insensitive ones;
 *  2. if several and the selector's element (`selectorRange`, its [start,end) in `text`) contains some
 *     of them, only those;
 *  3. if still several, the best `contextScore` against prefix/suffix (when > 0);
 *  4. `unique` iff exactly one candidate is left.
 */
export function matchText(
  text: string,
  exact: string,
  prefix: string,
  suffix: string,
  selectorRange: [number, number] | null,
): TextMatch {
  let candidates = findOccurrences(text, exact);
  const count = candidates.length;
  if (count === 0) return { count, start: -1, end: -1, unique: false };
  if (candidates.length > 1 && selectorRange) {
    const [from, to] = selectorRange;
    const inside = candidates.filter(([s, e]) => s >= from && e <= to);
    if (inside.length > 0) candidates = inside;
  }
  if (candidates.length > 1 && (prefix || suffix)) {
    // Single pass, no spreading: pages may contain hundreds of thousands of repeats.
    let best = 0;
    let top: [number, number][] = [];
    for (const c of candidates) {
      const score = contextScore(text, c[0], c[1], prefix, suffix);
      if (score > best) {
        best = score;
        top = [c];
      } else if (score === best && best > 0) top.push(c);
    }
    if (best > 0) candidates = top;
  }
  const [start, end] = candidates[0] as [number, number];
  return { count, start, end, unique: candidates.length === 1 };
}

/**
 * Resolve a text anchor. `strict` (API validation): repeated quotes that prefix/suffix/selector
 * can't single out are `ambiguous`. Non-strict (re-anchoring): the best candidate wins.
 */
export function resolveTextAnchor(
  page: PageModel,
  anchor: TextAnchor,
  strict: boolean,
): ResolveResult<TextAnchor> {
  const exact = normalizeText(anchor.exact);
  if (!exact) return { ok: false, reason: "not-found", message: "Quote is empty" };
  const prefix = anchor.prefix ? normalizeText(anchor.prefix) : "";
  const suffix = anchor.suffix ? normalizeText(anchor.suffix) : "";
  let selectorRange: [number, number] | null = null;
  let selector = anchor.selector;
  if (selector) {
    const els = querySafe(page, selector);
    if (els && els.length === 1 && els[0]) {
      const pdfPage = page.pdf ? pdfPageOf(els[0]) : null;
      if (pdfPage) selector = `#${pdfPage.id}`;
      selectorRange = elementRange(page, pdfPage ?? els[0]);
    }
  }
  const match = matchText(page.text, exact, prefix, suffix, selectorRange);
  if (match.count === 0) {
    return {
      ok: false,
      reason: "not-found",
      message: `Quote not found on page ${anchor.page}: "${clip(exact)}"`,
    };
  }

  if (!strict && (prefix || suffix) && exact.length < SELF_IDENTIFYING_QUOTE) {
    // Re-anchoring a short quote: require that its surroundings still roughly agree, otherwise
    // "TBD" would silently jump to an unrelated "TBD" elsewhere in the new version.
    if (contextScore(page.text, match.start, match.end, prefix, suffix) < MIN_CONTEXT_MATCH) {
      return { ok: false, reason: "not-found", message: "Quote found only in a different context" };
    }
  }

  if (!match.unique && strict) {
    const times = match.count > MAX_CANDIDATES ? `more than ${MAX_CANDIDATES}` : String(match.count);
    return {
      ok: false,
      reason: "ambiguous",
      message: `Quote occurs ${times} times on page ${anchor.page}; add prefix/suffix or a selector, or quote more text`,
    };
  }
  const { start, end } = match;
  const resolved: TextAnchor = {
    type: "text",
    page: anchor.page,
    exact: page.text.slice(start, end),
    prefix: page.text.slice(Math.max(0, start - CONTEXT_CHARS), start),
    suffix: page.text.slice(end, end + CONTEXT_CHARS),
  };
  if (selector) resolved.selector = selector;
  const changed =
    resolved.exact !== anchor.exact ||
    resolved.prefix !== anchor.prefix ||
    resolved.suffix !== anchor.suffix ||
    resolved.selector !== anchor.selector;
  return { ok: true, anchor: resolved, changed };
}

/** CSS path of an element: `#id` when unique, otherwise `tag:nth-of-type(n)` steps from <body>. */
export function buildSelector(page: PageModel, el: DomElement): string {
  const steps: string[] = [];
  for (let cur: DomElement | null = el; cur; cur = cur.parentElement) {
    const tag = cur.localName;
    if (tag === "html") break;
    if (tag === "body" || tag === "head") {
      steps.unshift(tag);
      break;
    }
    const id = cur.id;
    if (id && /^[A-Za-z][\w-]*$/.test(id) && (querySafe(page, `#${id}`)?.length ?? 0) === 1) {
      steps.unshift(`#${id}`);
      break;
    }
    let n = 1;
    const parent: DomElement | null = cur.parentElement;
    if (parent) {
      const sibs: ArrayLike<DomElement> = parent.children;
      for (let i = 0; i < sibs.length; i++) {
        const s: DomElement | undefined = sibs[i];
        if (s === cur) break;
        if (s && s.localName === tag) n++;
      }
    }
    steps.unshift(`${tag}:nth-of-type(${n})`);
  }
  return steps.join(" > ");
}

/** The fields that name an element: an element anchor, or the base element of a region / drawing. */
export interface ElementRef {
  page: string;
  selector: string;
  tag?: string | undefined;
  text?: string | undefined;
}

/** A found element, described like an element anchor (selector, lower-case tag, text snippet). */
interface FoundElement {
  ok: true;
  selector: string;
  tag: string;
  text: string;
}
type FindResult = FoundElement | { ok: false; reason: "not-found" | "ambiguous"; message: string };

/**
 * Finds the element an element anchor, or the base element of an area anchor, names. Strict (API
 * validation) with only a selector: it must match exactly one element. Strict with `tag`/`text`
 * (viewer picks) and non-strict (re-anchoring): the element must also look like the one described
 * (see below), else the unique tag + text match is used. `<body>` is always the same element: it is
 * the viewer's fallback base for areas that no smaller element contains.
 */
export function findElement(page: PageModel, ref: ElementRef, strict: boolean): FindResult {
  const matches = querySafe(page, ref.selector);
  if (matches === null)
    return { ok: false, reason: "not-found", message: `Invalid selector: ${clip(ref.selector)}` };
  const found = (el: DomElement, selector: string): FoundElement => ({
    ok: true,
    selector,
    tag: el.localName,
    text: elementText(el).slice(0, ELEMENT_TEXT_CHARS),
  });

  const claimsElement = ref.tag !== undefined || ref.text !== undefined;
  if (strict && !claimsElement) {
    // Agents: the selector alone names the element.
    if (matches.length === 0)
      return {
        ok: false,
        reason: "not-found",
        message: `Selector matches no element on page ${ref.page}`,
      };
    if (matches.length > 1)
      return {
        ok: false,
        reason: "ambiguous",
        message: `Selector matches ${matches.length} elements; it must match exactly one`,
      };
    return found(matches[0] as DomElement, ref.selector);
  }
  if (strict && matches.length > 1)
    return {
      ok: false,
      reason: "ambiguous",
      message: `Selector matches ${matches.length} elements; it must match exactly one`,
    };

  // Re-anchoring, and validating a viewer's pick (which carries the tag + text of the element in the
  // LIVE page: document scripts may have moved or created elements, so the selector alone could
  // name a different element in the stored HTML). A positional selector (`li:nth-of-type(1)`) happily matches whatever element
  // moved into that position, so a selector match only counts when it is the same element:
  //  1) the selector matches exactly one element with the stored tag, and either the selector
  //     ends in an `#id` step (ids are trusted), the element is <body> (there is only one), or
  //     the element's text is the stored text or similar enough (`textSimilarity` ≥
  //     ELEMENT_SIMILARITY — light edits keep the anchor);
  //  2) otherwise the unique element with the same tag and exactly the stored text, anywhere;
  //  3) otherwise (missing or ambiguous) the comment is outdated.
  const snippet = ref.text ? normalizeText(ref.text) : "";
  const snippetOf = (el: DomElement) => elementText(el).slice(0, ELEMENT_TEXT_CHARS);
  const direct = matches.length === 1 ? matches[0] : undefined;
  if (direct && (!ref.tag || direct.localName === ref.tag)) {
    const byId = /#[A-Za-z][\w-]*$/.test(ref.selector.trim());
    if (
      byId ||
      direct.localName === "body" ||
      ref.text === undefined ||
      textSimilarity(snippetOf(direct), snippet) >= ELEMENT_SIMILARITY
    ) {
      return found(direct, ref.selector);
    }
  }
  if (ref.tag && snippet) {
    const hits = Array.from(page.document.getElementsByTagName(ref.tag)).filter(
      (el) => snippetOf(el) === snippet,
    );
    if (hits.length === 1 && hits[0]) return found(hits[0], buildSelector(page, hits[0]));
  }
  if (strict)
    return {
      ok: false,
      reason: "not-found",
      message:
        "The picked element is not part of the uploaded page — it only exists (there) after the document's scripts ran. Comment on text or on another element instead.",
    };
  return { ok: false, reason: "not-found", message: "Element no longer exists" };
}

/**
 * Resolves an element anchor, or a region / drawing anchor through its base element (`findElement`).
 * `selector`, `tag` and `text` are refreshed from the element found; everything else (an area's
 * `rect`, `shapes`, `box`, `pen`) is carried over unchanged.
 */
export function resolveElementLike<A extends ElementRef>(
  page: PageModel,
  anchor: A,
  strict: boolean,
): ResolveResult<A> {
  const el = findElement(page, anchor, strict);
  if (!el.ok) return el;
  const resolved: A = { ...anchor, selector: el.selector, tag: el.tag, text: el.text };
  const changed = el.selector !== anchor.selector || el.tag !== anchor.tag || el.text !== anchor.text;
  return { ok: true, anchor: resolved, changed };
}

/** See `findElement` for the rules. */
export function resolveElementAnchor(
  page: PageModel,
  anchor: ElementAnchor,
  strict: boolean,
): ResolveResult<ElementAnchor> {
  return resolveElementLike(page, anchor, strict);
}

export function resolveAnchor<A extends AnchorHead>(
  page: PageModel,
  anchor: A,
  strict: boolean,
): ResolveResult<A> {
  const a: AnchorHead = anchor;
  const res = a.type === "text" ? resolveTextAnchor(page, a, strict) : resolveElementLike(page, a, strict);
  return res as ResolveResult<A>;
}

export interface ReanchorInput {
  id: string;
  anchor: AnchorHead;
}
export interface ReanchorOutput {
  id: string;
  anchor: AnchorHead;
  status: "anchored" | "outdated";
  /** The anchor differs from the input (refreshed selector, context, tag or text). */
  changed: boolean;
}

/**
 * Re-resolve stored anchors against a new version. `pages` maps page path → HTML of the new
 * version, `pdfPages` the paths among them stored as converted PDFs. Anchors whose page disappeared,
 * or whose target can't be found, become `outdated` (keeping their old anchor); found ones become
 * `anchored` (with refreshed context/selector).
 */
export function reanchor(
  inputs: ReanchorInput[],
  pages: Map<string, string>,
  pdfPages: ReadonlySet<string> = new Set(),
): ReanchorOutput[] {
  const models = new Map<string, PageModel>();
  const model = (path: string): PageModel | null => {
    const cached = models.get(path);
    if (cached) return cached;
    const html = pages.get(path);
    if (html === undefined) return null;
    const m = parsePage(html, pdfPages.has(path) ? "pdf" : "html");
    models.set(path, m);
    return m;
  };
  return inputs.map(({ id, anchor }) => {
    const page = model(anchor.page);
    if (!page) return { id, anchor, status: "outdated", changed: false };
    const res = resolveAnchor(page, anchor, false);
    return res.ok
      ? { id, anchor: res.anchor, status: "anchored", changed: res.changed }
      : { id, anchor, status: "outdated", changed: false };
  });
}

function clip(s: string, n = 60): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}
