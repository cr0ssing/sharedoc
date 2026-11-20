/*
 * Text-anchor matching for the bridge — the same algorithm as the server's `matchText` /
 * `contextScore` / `findOccurrences` in apps/server/src/anchors.ts (keep them in sync). Inlined into
 * bridge.js at injection time (frame-html.ts strips the `export` keywords and exposes the exported
 * functions as `TM`) and unit-tested as a module (text-match.test.ts): both sides run
 * packages/shared/fixtures/text-anchors.json so they cannot drift.
 *
 * ES5 only (it runs inside arbitrary documents), no imports, only `export function` declarations.
 * `approxText` (peers' live selections) is bridge-only and has no server counterpart.
 */

/** Occurrences of a quote beyond this are not considered (server: MAX_CANDIDATES). */
var MAX_CANDIDATES = 10000;
var SKIP_TAGS = { script: 1, style: 1, noscript: 1, template: 1 };

export function isWs(c) {
  return (
    c === 32 ||
    (c >= 9 && c <= 13) ||
    c === 0xa0 ||
    c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000 ||
    c === 0xfeff
  );
}

/**
 * Whitespace-normalised text of everything under `root` (script/style/noscript/template and
 * elements for which `skip(el)` is true are left out), with a map from each text char back to its
 * DOM text node + offset. Same normalisation as the server's `parsePage`.
 */
export function buildIndex(root, skip) {
  var nodes = [];
  var nodeStart = [];
  var mapNode = [];
  var mapOff = [];
  var out = [];
  var pendNode = -1;
  var pendOff = 0;
  var stack = root ? [root] : [];
  while (stack.length) {
    var n = stack.pop();
    if (n.nodeType === 3) {
      var k = nodes.length;
      nodes.push(n);
      nodeStart.push(out.length);
      var data = n.nodeValue || "";
      for (var i = 0; i < data.length; i++) {
        var c = data.charCodeAt(i);
        if (isWs(c)) {
          if (out.length && pendNode < 0) {
            pendNode = k;
            pendOff = i;
          }
          continue;
        }
        if (pendNode >= 0) {
          out.push(" ");
          mapNode.push(pendNode);
          mapOff.push(pendOff);
          pendNode = -1;
        }
        out.push(data[i]);
        mapNode.push(k);
        mapOff.push(i);
      }
      continue;
    }
    if (n.nodeType === 1 && n !== root) {
      if (SKIP_TAGS[String(n.localName).toLowerCase()] || (skip && skip(n))) continue;
    }
    var kids = n.childNodes;
    for (var j = kids.length - 1; j >= 0; j--) stack.push(kids[j]);
  }
  return { text: out.join(""), nodes: nodes, nodeStart: nodeStart, mapNode: mapNode, mapOff: mapOff };
}

/** [start, end) of `el`'s text in the index (first/last non-space char inside it), or null. */
export function elementRange(idx, el) {
  var first = -1;
  var last = -1;
  var inside = [];
  for (var k = 0; k < idx.nodes.length; k++) inside.push(el.contains(idx.nodes[k]));
  for (var i = 0; i < idx.mapNode.length; i++) {
    if (idx.text.charCodeAt(i) === 32 || !inside[idx.mapNode[i]]) continue;
    if (first < 0) first = i;
    last = i;
  }
  return first < 0 ? null : [first, last + 1];
}

/** At most MAX_CANDIDATES + 1 occurrences (one extra so callers can tell the cap was hit). */
function allIndexes(haystack, needle) {
  var out = [];
  if (!needle) return out;
  var i = haystack.indexOf(needle);
  while (i >= 0 && out.length <= MAX_CANDIDATES) {
    out.push(i);
    i = haystack.indexOf(needle, i + 1);
  }
  return out;
}

function findOccurrences(text, exact) {
  var direct = allIndexes(text, exact);
  if (direct.length) {
    return direct.map(function (i) {
      return [i, i + exact.length];
    });
  }
  // Fallback: ignore whitespace entirely (block boundaries may or may not produce a space).
  var map = [];
  var squashed = "";
  for (var i = 0; i < text.length; i++) {
    if (text[i] !== " ") {
      squashed += text[i];
      map.push(i);
    }
  }
  var needle = exact.replace(/\s+/g, "");
  return allIndexes(squashed, needle).map(function (s) {
    return [map[s] || 0, (map[s + needle.length - 1] || 0) + 1];
  });
}

function contextScore(text, start, end, prefix, suffix) {
  var score = 0;
  var i;
  var j;
  if (prefix) {
    i = start - 1;
    while (i >= 0 && text[i] === " ") i--;
    for (j = prefix.length - 1; j >= 0 && i >= 0 && text[i] === prefix[j]; i--, j--) score++;
  }
  if (suffix) {
    i = end;
    while (i < text.length && text[i] === " ") i++;
    for (j = 0; j < suffix.length && i < text.length && text[i] === suffix[j]; i++, j++) score++;
  }
  return score;
}

/** Same contract as the server's `matchText`: {count, start, end, unique}. */
export function matchText(text, exact, prefix, suffix, selectorRange) {
  var candidates = findOccurrences(text, exact);
  var count = candidates.length;
  if (count === 0) return { count: 0, start: -1, end: -1, unique: false };
  if (candidates.length > 1 && selectorRange) {
    var inside = candidates.filter(function (c) {
      return c[0] >= selectorRange[0] && c[1] <= selectorRange[1];
    });
    if (inside.length > 0) candidates = inside;
  }
  if (candidates.length > 1 && (prefix || suffix)) {
    var best = 0;
    var top = [];
    for (var i = 0; i < candidates.length; i++) {
      var score = contextScore(text, candidates[i][0], candidates[i][1], prefix, suffix);
      if (score > best) {
        best = score;
        top = [candidates[i]];
      } else if (score === best && best > 0) top.push(candidates[i]);
    }
    if (best > 0) candidates = top;
  }
  return { count: count, start: candidates[0][0], end: candidates[0][1], unique: candidates.length === 1 };
}

export function normalize(s) {
  return String(s).replace(/\s+/g, " ").trim();
}

/**
 * Resolve a text anchor against an index: [start, end) or null when the quote is missing or the
 * anchor cannot single out one occurrence (never guess). `selectorEl` is the element the anchor's
 * selector matches when it matches exactly one, else null.
 */
export function resolveText(idx, anchor, selectorEl) {
  var exact = normalize(anchor.exact || "");
  if (!exact) return null;
  var range = selectorEl ? elementRangeFast(idx, selectorEl) : null;
  var m = matchText(
    idx.text,
    exact,
    anchor.prefix ? normalize(anchor.prefix) : "",
    anchor.suffix ? normalize(anchor.suffix) : "",
    range,
  );
  return m.count > 0 && m.unique ? [m.start, m.end] : null;
}

// ── Bridge only (no server counterpart; never used for comment anchors) ──

/** Shortest piece of a quote / its context that `approxText` relies on. */
var MIN_PIECE = 3;

/** First occurrence of `piece` at/after `from` that ends by `hi`, or -1. */
function findIn(text, piece, from, hi) {
  var i = text.indexOf(piece, from);
  return i >= 0 && i + piece.length <= hi ? i : -1;
}

/**
 * Longest head (`fromStart`) or tail of `s`, at least MIN_PIECE chars, that occurs in text[from, hi):
 * {piece, at} or null. Binary search — when a piece occurs, every shorter piece of the same side does too.
 */
function longestPiece(text, s, fromStart, from, hi) {
  var lo = MIN_PIECE;
  var top = s.length;
  var best = null;
  while (lo <= top) {
    var mid = (lo + top) >> 1;
    var piece = fromStart ? s.slice(0, mid) : s.slice(s.length - mid);
    var at = findIn(text, piece, from, hi);
    if (at >= 0) {
      best = { piece: piece, at: at };
      lo = mid + 1;
    } else top = mid - 1;
  }
  return best;
}

/** How many leading chars of `s` match `text` at `pos`. */
function matchLen(text, pos, s) {
  var n = 0;
  while (n < s.length && pos + n < text.length && text[pos + n] === s[n]) n++;
  return n;
}

/** Index (in `map`: text node → position in idx.nodes) of the first / last indexed text node under `el`. */
function edgeTextNode(el, map, last) {
  var stack = [el];
  while (stack.length) {
    var n = stack.pop();
    if (n.nodeType === 3) {
      if (map.has(n)) return map.get(n);
      continue;
    }
    var kids = n.childNodes;
    if (last) for (var i = 0; i < kids.length; i++) stack.push(kids[i]);
    else for (var j = kids.length - 1; j >= 0; j--) stack.push(kids[j]);
  }
  return -1;
}

/**
 * Same result as `elementRange`, but walking only `el`'s subtree instead of the whole index, when
 * the index carries `nodeIdx` (text node → position; the bridge adds it): the text nodes inside `el`
 * are one contiguous run of the (document-ordered) index.
 */
function elementRangeFast(idx, el) {
  if (!idx.nodeIdx) return elementRange(idx, el);
  var first = edgeTextNode(el, idx.nodeIdx, false);
  if (first < 0) return null;
  var last = edgeTextNode(el, idx.nodeIdx, true);
  var s = idx.nodeStart[first];
  var e = last + 1 < idx.nodes.length ? idx.nodeStart[last + 1] : idx.text.length;
  while (s < e && idx.text.charCodeAt(s) === 32) s++;
  while (e > s && idx.text.charCodeAt(e - 1) === 32) e--;
  return e > s ? [s, e] : null;
}

/**
 * Where a live text selection most likely is when its quote no longer occurs (`resolveText` gave
 * null) — e.g. it spans a counter or a rotating word the document keeps changing. Only for peers'
 * selections, which are hints, never for comment anchors.
 *
 * Start: an occurrence of the longest surviving head of the quote, or the end of the longest
 * surviving tail of the prefix — whichever agrees best with both (prefix chars before it + quote
 * chars after it); else the start of the selection's element. End: the longest surviving tail of the
 * quote after the start, else the start of the suffix, else the element's end, else the head's end.
 * The selection's element (`selectorEl`, its common ancestor) bounds the result when known. Null when
 * nothing plausible is found or the result would be much longer than the quote.
 */
export function approxText(idx, anchor, selectorEl) {
  var exact = normalize(anchor.exact || "");
  if (!exact) return null;
  var text = idx.text;
  var prefix = anchor.prefix ? normalize(anchor.prefix) : "";
  var suffix = anchor.suffix ? normalize(anchor.suffix) : "";
  var region = selectorEl ? elementRangeFast(idx, selectorEl) : null;
  if (selectorEl && !region) return null;
  var lo = region ? region[0] : 0;
  var hi = region ? region[1] : text.length;
  var maxLen = exact.length * 2 + 64;

  var starts = [];
  var at;
  var n;
  var head = longestPiece(text, exact, true, lo, hi);
  if (head) {
    for (at = head.at, n = 0; at >= 0 && n < 100; at = findIn(text, head.piece, at + 1, hi), n++)
      starts.push(at);
  }
  var preFrom = Math.max(0, lo - prefix.length - 1);
  var pre = prefix ? longestPiece(text, prefix, false, preFrom, hi) : null;
  if (pre) {
    for (at = pre.at, n = 0; at >= 0 && n < 100; at = findIn(text, pre.piece, at + 1, hi), n++) {
      var p = at + pre.piece.length;
      while (p < hi && text.charCodeAt(p) === 32) p++;
      if (p >= lo && p < hi) starts.push(p);
    }
  }
  var start = -1;
  var best = -1;
  for (var k = 0; k < starts.length; k++) {
    var score = contextScore(text, starts[k], starts[k], prefix, "") + matchLen(text, starts[k], exact);
    if (score > best) {
      best = score;
      start = starts[k];
    }
  }
  if (start < 0) {
    if (!region) return null;
    start = lo;
  }
  var matched = matchLen(text, start, exact);
  var headEnd = matched >= MIN_PIECE ? start + matched : -1;

  var ends = [];
  var tail = longestPiece(text, exact, false, start, hi);
  if (tail) ends.push(tail.at + tail.piece.length);
  // without the element to search in, only both ends of the quote are evidence enough
  if (region) {
    var post = suffix ? longestPiece(text, suffix, true, Math.max(start, headEnd), text.length) : null;
    if (post) {
      var e = post.at;
      while (e > start && text.charCodeAt(e - 1) === 32) e--;
      if (e <= hi) ends.push(e);
    }
    ends.push(hi);
    if (headEnd > 0) ends.push(headEnd);
  }
  for (var i = 0; i < ends.length; i++) {
    if (ends[i] > start && ends[i] >= headEnd && ends[i] - start <= maxLen) return [start, ends[i]];
  }
  return null;
}

/** Normalised text of one element, script/style skipped (server: `elementText`). */
export function elementText(el, skip) {
  return buildIndex(el, skip).text;
}
