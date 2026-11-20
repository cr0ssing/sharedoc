/*
 * Text-anchor matching for the bridge — the same algorithm as the server's `matchText` /
 * `contextScore` / `findOccurrences` in apps/server/src/anchors.ts (keep them in sync). Inlined into
 * bridge.js at injection time (frame-html.ts strips the `export` keywords and exposes the exported
 * functions as `TM`) and unit-tested as a module (text-match.test.ts): both sides run
 * packages/shared/fixtures/text-anchors.json so they cannot drift.
 *
 * ES5 only (it runs inside arbitrary documents), no imports, only `export function` declarations.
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
  var range = selectorEl ? elementRange(idx, selectorEl) : null;
  var m = matchText(
    idx.text,
    exact,
    anchor.prefix ? normalize(anchor.prefix) : "",
    anchor.suffix ? normalize(anchor.suffix) : "",
    range,
  );
  return m.count > 0 && m.unique ? [m.start, m.end] : null;
}

/** Normalised text of one element, script/style skipped (server: `elementText`). */
export function elementText(el, skip) {
  return buildIndex(el, skip).text;
}
