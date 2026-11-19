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
import { normalizeText, type Anchor, type ElementAnchor, type TextAnchor } from "@sharedoc/shared";

export const CONTEXT_CHARS = 32;
export const ELEMENT_TEXT_CHARS = 120;
/** Quotes at least this long are trusted on their own when re-anchoring. */
const SELF_IDENTIFYING_QUOTE = 20;
/** Context characters that must still agree when re-anchoring a short quote. */
const MIN_CONTEXT_MATCH = 3;
const SKIP_TAGS =new Set(["script", "style", "noscript", "template"]);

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
}

export function parsePage(html: string): PageModel {
  const normalized = serialize(parse(html));
  const { document } = parseHTML(normalized) as unknown as { document: DomDocument };
  const root = document.body ?? document.documentElement;
  const spans: TextSpan[] = [];
  let out = "";
  let pendingSpace = false;
  const walk = (node: DomNode) => {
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
      return;
    }
    if (node.nodeType === 1 && SKIP_TAGS.has((node as DomElement).localName)) return;
    const kids = node.childNodes;
    for (let i = 0; i < kids.length; i++) {
      const k = kids[i];
      if (k) walk(k);
    }
  };
  walk(root);
  return { document, text: out, spans };
}

/** Normalised text of one element (script/style skipped). */
export function elementText(el: DomElement): string {
  let raw = "";
  const walk = (node: DomNode) => {
    if (node.nodeType === 3) raw += node.nodeValue ?? "";
    else if (node.nodeType === 1 && SKIP_TAGS.has((node as DomElement).localName)) return;
    else {
      const kids = node.childNodes;
      for (let i = 0; i < kids.length; i++) {
        const k = kids[i];
        if (k) walk(k);
      }
    }
  };
  walk(el);
  return normalizeText(raw);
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

function querySafe(page: PageModel, selector: string): DomElement[] | null {
  try {
    return Array.from(page.document.querySelectorAll(selector));
  } catch {
    return null;
  }
}

function allIndexes(haystack: string, needle: string): number[] {
  const out: number[] = [];
  if (!needle) return out;
  let i = haystack.indexOf(needle);
  while (i >= 0) {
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
  return allIndexes(squashed, needle).map((s): [number, number] => [map[s] ?? 0, (map[s + needle.length - 1] ?? 0) + 1]);
}

function commonSuffixLen(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
  return n;
}
function commonPrefixLen(a: string, b: string): number {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
}

export type ResolveResult<A extends Anchor> =
  | { ok: true; anchor: A; changed: boolean }
  | { ok: false; reason: "not-found" | "ambiguous"; message: string };

/**
 * Resolve a text anchor. `strict` (API validation): repeated quotes that prefix/suffix/selector
 * can't single out are `ambiguous`. Non-strict (re-anchoring): the best candidate wins.
 */
export function resolveTextAnchor(page: PageModel, anchor: TextAnchor, strict: boolean): ResolveResult<TextAnchor> {
  const exact = normalizeText(anchor.exact);
  if (!exact) return { ok: false, reason: "not-found", message: "Quote is empty" };
  let candidates = findOccurrences(page.text, exact);
  if (candidates.length === 0) {
    return { ok: false, reason: "not-found", message: `Quote not found on page ${anchor.page}: "${clip(exact)}"` };
  }
  let disambiguated = candidates.length === 1;

  if (candidates.length > 1 && anchor.selector) {
    const els = querySafe(page, anchor.selector);
    if (els && els.length === 1 && els[0]) {
      const range = elementRange(page, els[0]);
      if (range) {
        const inside = candidates.filter(([s, e]) => s >= range[0] && e <= range[1]);
        if (inside.length > 0) candidates = inside;
        if (inside.length === 1) disambiguated = true;
      }
    }
  }

  if (candidates.length > 1 && (anchor.prefix || anchor.suffix)) {
    const prefix = anchor.prefix ? normalizeText(anchor.prefix) : "";
    const suffix = anchor.suffix ? normalizeText(anchor.suffix) : "";
    const scored = candidates.map((c) => {
      const before = page.text.slice(0, c[0]).trimEnd();
      const after = page.text.slice(c[1]).trimStart();
      return { c, score: (prefix ? commonSuffixLen(before, prefix) : 0) + (suffix ? commonPrefixLen(after, suffix) : 0) };
    });
    const best = Math.max(...scored.map((s) => s.score));
    const top = scored.filter((s) => s.score === best);
    if (best > 0) candidates = top.map((s) => s.c);
    if (best > 0 && top.length === 1) disambiguated = true;
  }

  if (!strict && (anchor.prefix || anchor.suffix) && exact.length < SELF_IDENTIFYING_QUOTE) {
    // Re-anchoring a short quote: require that its surroundings still roughly agree, otherwise
    // "TBD" would silently jump to an unrelated "TBD" elsewhere in the new version.
    const prefix = anchor.prefix ? normalizeText(anchor.prefix) : "";
    const suffix = anchor.suffix ? normalizeText(anchor.suffix) : "";
    const [s, e] = candidates[0] as [number, number];
    const score =
      (prefix ? commonSuffixLen(page.text.slice(0, s).trimEnd(), prefix) : 0) +
      (suffix ? commonPrefixLen(page.text.slice(e).trimStart(), suffix) : 0);
    if (score < MIN_CONTEXT_MATCH && (prefix || suffix)) {
      return { ok: false, reason: "not-found", message: "Quote found only in a different context" };
    }
  }

  if (!disambiguated && strict) {
    return {
      ok: false,
      reason: "ambiguous",
      message: `Quote occurs ${candidates.length} times on page ${anchor.page}; add prefix/suffix or a selector, or quote more text`,
    };
  }
  const [start, end] = candidates[0] as [number, number];
  const resolved: TextAnchor = {
    type: "text",
    page: anchor.page,
    exact: page.text.slice(start, end),
    prefix: page.text.slice(Math.max(0, start - CONTEXT_CHARS), start),
    suffix: page.text.slice(end, end + CONTEXT_CHARS),
  };
  if (anchor.selector) resolved.selector = anchor.selector;
  const changed =
    resolved.exact !== anchor.exact || resolved.prefix !== anchor.prefix || resolved.suffix !== anchor.suffix;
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

/** Resolve an element anchor (API validation is the strict selector match only). */
export function resolveElementAnchor(
  page: PageModel,
  anchor: ElementAnchor,
  strict: boolean,
): ResolveResult<ElementAnchor> {
  const matches = querySafe(page, anchor.selector);
  if (matches === null) return { ok: false, reason: "not-found", message: `Invalid selector: ${clip(anchor.selector)}` };
  const fill = (el: DomElement, selector: string): ResolveResult<ElementAnchor> => {
    const resolved: ElementAnchor = {
      type: "element",
      page: anchor.page,
      selector,
      tag: el.localName,
      text: elementText(el).slice(0, ELEMENT_TEXT_CHARS),
    };
    const changed = resolved.selector !== anchor.selector || resolved.tag !== anchor.tag || resolved.text !== anchor.text;
    return { ok: true, anchor: resolved, changed };
  };

  if (strict) {
    if (matches.length === 0)
      return { ok: false, reason: "not-found", message: `Selector matches no element on page ${anchor.page}` };
    if (matches.length > 1)
      return { ok: false, reason: "ambiguous", message: `Selector matches ${matches.length} elements; it must match exactly one` };
    return fill(matches[0] as DomElement, anchor.selector);
  }

  // Re-anchoring: 1) selector still points at the same thing
  const direct = matches.length === 1 ? matches[0] : undefined;
  const sameTag = (el: DomElement) => !anchor.tag || el.localName === anchor.tag;
  const snippet = anchor.text ? normalizeText(anchor.text) : "";
  if (direct && sameTag(direct) && (!snippet || elementText(direct).slice(0, ELEMENT_TEXT_CHARS) === snippet)) {
    return fill(direct, anchor.selector);
  }
  // 2) same tag + same text snippet elsewhere → update the selector
  if (anchor.tag && snippet) {
    const byTag = Array.from(page.document.getElementsByTagName(anchor.tag));
    const hit = byTag.find((el) => elementText(el).slice(0, ELEMENT_TEXT_CHARS) === snippet);
    if (hit) return fill(hit, buildSelector(page, hit));
  }
  // 3) selector still matches an element of the same tag whose content was edited
  if (direct && sameTag(direct)) return fill(direct, anchor.selector);
  return { ok: false, reason: "not-found", message: "Element no longer exists" };
}

export function resolveAnchor(page: PageModel, anchor: Anchor, strict: boolean): ResolveResult<Anchor> {
  return anchor.type === "text" ? resolveTextAnchor(page, anchor, strict) : resolveElementAnchor(page, anchor, strict);
}

export interface ReanchorInput {
  id: string;
  anchor: Anchor;
}
export interface ReanchorOutput {
  id: string;
  anchor: Anchor;
  status: "anchored" | "outdated";
}

/**
 * Re-resolve stored anchors against a new version. `pages` maps page path → HTML of the new
 * version. Anchors whose page disappeared, or whose target can't be found, become `outdated`
 * (keeping their old anchor); found ones become `anchored` (with refreshed context/selector).
 */
export function reanchor(inputs: ReanchorInput[], pages: Map<string, string>): ReanchorOutput[] {
  const models = new Map<string, PageModel>();
  const model = (path: string): PageModel | null => {
    const cached = models.get(path);
    if (cached) return cached;
    const html = pages.get(path);
    if (html === undefined) return null;
    const m = parsePage(html);
    models.set(path, m);
    return m;
  };
  return inputs.map(({ id, anchor }) => {
    const page = model(anchor.page);
    if (!page) return { id, anchor, status: "outdated" };
    const res = resolveAnchor(page, anchor, false);
    return res.ok ? { id, anchor: res.anchor, status: "anchored" } : { id, anchor, status: "outdated" };
  });
}

function clip(s: string, n = 60): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}
