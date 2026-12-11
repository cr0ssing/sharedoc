/*
 * sharedoc bridge — injected into the sandboxed document iframe (blob: or, on iOS, data: URL; opaque origin).
 *
 * Self-contained: no imports, no globals besides one closure. It talks to the viewer app only via
 * postMessage, tagging every message with a per-load random channel token. The parent treats all
 * data from here as untrusted. The CONFIG placeholder below is replaced with a JSON object at injection time.
 *
 * Responsibilities: text selection → TextAnchor, element picking → ElementAnchor, the annotate
 * tools (region → RegionAnchor; draw / erase → the unsent sketch, a DrawingAnchor), mouse / touch /
 * stylus input, CSS-path selectors, resolving + highlighting comment anchors (text, element, region,
 * drawing) and hit-testing them, cursor / viewport sharing, remote peers' cursors + selections,
 * follow mode, link interception, the page's outline (headings, the section being read).
 */
(function () {
  "use strict";

  var CONFIG = "__SD_CONFIG__";
  /** text-match.js (shared text-anchor algorithm, same as the server's), inlined by frame-html.ts. */
  var TM = "__SD_TEXT_MATCH__";
  /** draw.js (drawing shapes → SVG, same as the app's thumbnails), inlined by frame-html.ts. */
  var DR = "__SD_DRAW__";
  /**
   * capture.js (pictures of an area for the composer, docs/concept-snapshot-previews.md), inlined by
   * frame-html.ts only when the app asks for it (`CONFIG.capture`); otherwise null. Its recorder must
   * see every `attachShadow` of the document, so it is installed here, before any document script runs.
   */
  var CP = "__SD_CAPTURE__";
  var captureRecorder = CP ? CP.installRecorder(window) : null;
  var TOKEN = CONFIG.token;
  var parentWin = window.parent;
  if (!parentWin || parentWin === window) return;
  var postToParent = parentWin.postMessage.bind(parentWin);
  /**
   * Thumbnail mode (`CONFIG.thumb`): a live miniature of the page for the app's thread cards. No input
   * at all, no reports but `ready` and `thumb`; only the given anchors are drawn (no pins, no active
   * look); media is paused and muted; the first anchor is kept in the middle of the viewport.
   */
  var THUMB = CONFIG.thumb === true;
  if (THUMB) {
    // first in line (before the bridge's and the document's own listeners): swallow all input
    var swallow = function (e) {
      e.stopImmediatePropagation();
      if (e.cancelable) e.preventDefault();
    };
    var INPUT = [
      "pointerdown",
      "pointermove",
      "pointerup",
      "pointerover",
      "pointerenter",
      "pointerleave",
      "mousedown",
      "mousemove",
      "mouseup",
      "mouseover",
      "click",
      "dblclick",
      "contextmenu",
      "auxclick",
      "touchstart",
      "touchmove",
      "touchend",
      "wheel",
      "keydown",
      "keyup",
      "keypress",
      "focusin",
    ];
    for (var ii = 0; ii < INPUT.length; ii++)
      window.addEventListener(INPUT[ii], swallow, { capture: true, passive: false });
  }

  function post(type, data, transfer) {
    if (THUMB && type !== "ready" && type !== "thumb" && type !== "captured") return;
    try {
      var msg = { __sd: TOKEN, type: type, data: data === undefined ? null : data };
      if (transfer) postToParent(msg, "*", transfer);
      else postToParent(msg, "*");
    } catch {
      /* ignore */
    }
  }

  // ───────────────────────────── input diagnostics (`?debug=input`) ─────────────────────────────

  /**
   * Off unless the app enables it (`CONFIG.debugInput`): the last input events as the bridge saw them —
   * type, pointer type, `touchType`, whether cancelable and whether cancelled (read after dispatch),
   * the tool, the scroll position before and a frame after — posted as `inputLog`. Registered before
   * every other listener, so it sees each event first.
   */
  if (CONFIG.debugInput === true && !THUMB) {
    var inputLog = [];
    var logTool = function () {
      return (typeof tool !== "undefined" && tool && tool.tool) || "?";
    };
    var logPending = [];
    var logFrame = false;
    /** One post per animation frame: settle the pending rows (cancelled? scrolled?), then send. */
    var flushLog = function () {
      logFrame = false;
      for (var i = 0; i < logPending.length; i++) {
        var p = logPending[i];
        p.entry.cancelled = p.entry.cancelled || p.event.defaultPrevented;
        p.entry.sy1 = Math.round(window.scrollY);
        if (p.pane) p.entry.py1 = Math.round(p.pane.scrollTop);
      }
      logPending = [];
      post("inputLog", { events: inputLog.slice(-40) });
    };
    var onInput = function (e) {
      var t0 = e.changedTouches && e.changedTouches[0] ? e.changedTouches[0] : null;
      var tt = t0 ? t0.touchType || "" : "";
      var px = t0 ? t0.clientX : e.clientX;
      var py = t0 ? t0.clientY : e.clientY;
      // the scrolling pane under the contact, if any (its scrolling shows as py0 → py1)
      var pane = typeof px === "number" && typeof scrollableAt === "function" ? scrollableAt(px, py) : null;
      var entry = {
        t: Math.round(performance.now()),
        type: String(e.type).slice(0, 16),
        pointer: String(e.pointerType || (e.changedTouches ? "touch" : "")).slice(0, 8),
        touchType: String(tt).slice(0, 8),
        touches: e.touches ? e.touches.length : 0,
        cancelable: !!e.cancelable,
        cancelled: false,
        tool: String(logTool()).slice(0, 8),
        sy0: Math.round(window.scrollY),
        sy1: Math.round(window.scrollY),
        n: 1,
      };
      if (pane) {
        entry.py0 = Math.round(pane.scrollTop);
        entry.py1 = entry.py0;
      }
      var last = inputLog[inputLog.length - 1];
      // runs of moves fold into one row (n counts them)
      if (last && /move$/.test(entry.type) && last.type === entry.type && last.pointer === entry.pointer) {
        last.n++;
        entry = last;
      } else {
        inputLog.push(entry);
        if (inputLog.length > 60) inputLog.shift();
      }
      logPending.push({ entry: entry, event: e, pane: pane });
      if (!logFrame) {
        logFrame = true;
        requestAnimationFrame(flushLog);
      }
    };
    [
      "pointerdown",
      "pointermove",
      "pointerup",
      "pointercancel",
      "touchstart",
      "touchmove",
      "touchend",
      "touchcancel",
    ].forEach(function (type) {
      window.addEventListener(type, onInput, { capture: true, passive: true });
    });
  }

  // ───────────────────────────── utilities ─────────────────────────────

  var hasHighlights = typeof CSS !== "undefined" && !!CSS.highlights && typeof Highlight === "function";

  function now() {
    return Date.now();
  }

  function throttle(fn, ms) {
    var last = 0;
    var timer = null;
    var lastArgs = null;
    return function () {
      lastArgs = arguments;
      var t = now();
      var wait = ms - (t - last);
      if (wait <= 0) {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        last = t;
        fn.apply(null, lastArgs);
      } else if (!timer) {
        timer = setTimeout(function () {
          timer = null;
          last = now();
          fn.apply(null, lastArgs);
        }, wait);
      }
    };
  }

  function debounce(fn, ms) {
    var timer = null;
    return function () {
      var args = arguments;
      if (timer) clearTimeout(timer);
      timer = setTimeout(function () {
        timer = null;
        fn.apply(null, args);
      }, ms);
    };
  }

  function clamp01(n) {
    return n < 0 ? 0 : n > 1 ? 1 : n;
  }

  /**
   * While Region, Draw or Erase is active, a transparent element covering the viewport (just under our
   * overlay) catches every touch, pen and mouse contact. Its `touch-action: none` decides, before any
   * event is dispatched and independent of `preventDefault`, that the browser neither pans nor zooms:
   * a touch's allowed behaviour is computed from the element it starts on (and its ancestors), and
   * every touch starts on this one. Scrolling inside a tool is done by the bridge (`pan`).
   */
  var surface = null;
  var locked = false;
  var SURFACE_STYLE =
    "all:initial!important;display:block!important;position:fixed!important;inset:0!important;" +
    "z-index:2147483646!important;touch-action:none!important;pointer-events:auto!important;" +
    "background:transparent!important;cursor:inherit!important;-webkit-user-select:none!important;" +
    "user-select:none!important;-webkit-touch-callout:none!important;-webkit-tap-highlight-color:transparent!important;";

  function isOurs(node) {
    return (
      !!node &&
      (node === host || (node.nodeType === 1 && node.hasAttribute && node.hasAttribute("data-sharedoc")))
    );
  }

  // ───────────────────────────── selectors ─────────────────────────────

  /**
   * CSS path: `#id` when the id is unique in the document (path starts there), otherwise
   * `tag:nth-of-type(n)` steps from `body`. Resolved with document.querySelector().
   * Must stay in sync with the server's implementation.
   */
  function cssPath(el) {
    if (!el || el.nodeType !== 1) return "";
    var body = document.body;
    if (el === document.documentElement) return "html";
    if (el === body) return "body";
    var steps = [];
    var cur = el;
    while (cur && cur.nodeType === 1 && cur !== body && cur !== document.documentElement) {
      // Only "simple" ids (same rule as the server) so both sides build identical selectors.
      if (cur.id && /^[A-Za-z][\w-]*$/.test(cur.id)) {
        var idSel = "#" + cur.id;
        var matches;
        try {
          matches = document.querySelectorAll(idSel);
        } catch {
          matches = [];
        }
        if (matches.length === 1 && matches[0] === cur) {
          steps.unshift(idSel);
          return steps.join(" > ");
        }
      }
      var tag = cur.localName;
      var n = 1;
      var sib = cur.previousElementSibling;
      while (sib) {
        if (sib.localName === tag) n++;
        sib = sib.previousElementSibling;
      }
      steps.unshift(tag + ":nth-of-type(" + n + ")");
      cur = cur.parentElement;
    }
    if (cur !== body) return ""; // element not inside body
    steps.unshift("body");
    return steps.join(" > ");
  }

  var MAX_SELECTOR = 1000; // contract limit (shared schemas)

  /** cssPath of el or of its closest ancestor whose path fits the contract's length limit. */
  function boundedPath(el) {
    var cur = el;
    while (cur && cur.nodeType === 1) {
      var p = cssPath(cur);
      if (p && p.length <= MAX_SELECTOR) return { el: cur, path: p };
      cur = cur.parentElement;
    }
    return null;
  }

  function query(selector) {
    if (!selector || typeof selector !== "string") return null;
    try {
      var el = document.querySelector(selector);
      return el && !isOurs(el) ? el : null;
    } catch {
      return null;
    }
  }

  // ───────────────────────────── text index ─────────────────────────────

  var index = null; // TM.buildIndex() result + nodeIdx: Map(text node → index)

  function getIndex() {
    if (index) return index;
    index = TM.buildIndex(document.body, isOurs);
    var nodeIdx = new Map();
    for (var j = 0; j < index.nodes.length; j++) nodeIdx.set(index.nodes[j], j);
    index.nodeIdx = nodeIdx;
    return index;
  }

  /** First normalised char index at/after DOM boundary point (container, offset). */
  function boundaryToIndex(idx, container, offset) {
    var k;
    var off;
    if (container.nodeType === 3 && idx.nodeIdx.has(container)) {
      k = idx.nodeIdx.get(container);
      off = offset;
    } else {
      // find first indexed text node whose end is at/after the boundary (binary search)
      var probe = document.createRange();
      try {
        probe.setStart(container, offset);
      } catch {
        return -1;
      }
      probe.collapse(true);
      var lo = 0;
      var hi = idx.nodes.length;
      while (lo < hi) {
        var mid = (lo + hi) >> 1;
        var n = idx.nodes[mid];
        var cmp;
        try {
          cmp = probe.comparePoint(n, n.length);
        } catch {
          cmp = 1;
        }
        // cmp === -1: end of node is before the boundary
        if (cmp < 0) lo = mid + 1;
        else hi = mid;
      }
      k = lo;
      off = 0;
      if (k >= idx.nodes.length) return idx.text.length;
      // the boundary might be inside the node only when container is the node itself (handled above)
    }
    var j = idx.nodeStart[k];
    var N = idx.mapNode.length;
    while (j < N && (idx.mapNode[j] < k || (idx.mapNode[j] === k && idx.mapOff[j] < off))) j++;
    return j;
  }

  function rangeFromIndex(idx, s, e) {
    if (s < 0 || e <= s || e > idx.text.length) return null;
    var r = document.createRange();
    try {
      r.setStart(idx.nodes[idx.mapNode[s]], idx.mapOff[s]);
      r.setEnd(idx.nodes[idx.mapNode[e - 1]], idx.mapOff[e - 1] + 1);
    } catch {
      return null;
    }
    return r;
  }

  /**
   * The range a text anchor means — same candidate filtering (selector), context scoring, tie rule and
   * bounds as the server (TM = text-match.js). Null when the quote is missing or cannot be singled out:
   * an unresolved anchor is better than a highlight on the wrong occurrence.
   */
  function resolveText(anchor, loose) {
    var idx = getIndex();
    var hint = null;
    if (anchor.selector && typeof anchor.selector === "string") {
      try {
        var all = document.querySelectorAll(anchor.selector);
        if (all.length === 1 && !isOurs(all[0])) hint = all[0];
      } catch {
        hint = null;
      }
    }
    var r = TM.resolveText(idx, anchor, hint);
    // a peer's live selection is a hint: where its text changed since, show the closest match
    if (!r && loose) r = TM.approxText(idx, anchor, hint);
    return r ? rangeFromIndex(idx, r[0], r[1]) : null;
  }

  /** Turn a live DOM range (the user's selection) into a TextAnchor. */
  function anchorFromRange(range) {
    var body = document.body;
    if (!body || !body.contains(range.commonAncestorContainer)) return null;
    var idx = getIndex();
    var s = boundaryToIndex(idx, range.startContainer, range.startOffset);
    var e = boundaryToIndex(idx, range.endContainer, range.endOffset);
    if (s < 0 || e <= s) return null;
    var text = idx.text;
    while (s < e && text.charCodeAt(s) === 32) s++;
    while (e > s && text.charCodeAt(e - 1) === 32) e--;
    if (e <= s) return null;
    if (e - s > 2000) e = s + 2000;
    var exact = text.slice(s, e);
    var container = range.commonAncestorContainer;
    if (container.nodeType !== 1) container = container.parentElement;
    var anchor = {
      type: "text",
      page: CONFIG.page,
      exact: exact,
      prefix: text.slice(Math.max(0, s - 32), s),
      suffix: text.slice(e, e + 32),
    };
    var sel = container ? cssPath(container) : "";
    if (sel && sel.length <= MAX_SELECTOR) anchor.selector = sel;
    return anchor;
  }

  function elementAnchor(el) {
    var bp = boundedPath(el);
    if (!bp) return null;
    el = bp.el;
    var sel = bp.path;
    var txt = TM.elementText(el, isOurs).slice(0, 120);
    var a = { type: "element", page: CONFIG.page, selector: sel, tag: el.localName.slice(0, 40) };
    if (txt) a.text = txt;
    return a;
  }

  // ───────────────────────────── area anchors (regions, drawings) ─────────────────────────────

  var UNITS = 10000; // DRAW_UNITS in @sharedoc/shared
  var MAX_SHAPES = 100; // LIMITS.maxDrawingShapes
  var MAX_STROKE = 1000; // LIMITS.maxStrokePoints
  var MAX_POINTS = 5000; // LIMITS.maxDrawingPoints
  var MAX_LABEL = 200; // LIMITS.maxDrawingTextLength
  /** A box on which units are px: shapes in viewport px go through DR with this box. */
  var IDENT = { w: UNITS, h: UNITS };
  var COLOR_NAMES = { red: 1, orange: 1, green: 1, blue: 1, purple: 1, black: 1 };

  function fin(n) {
    return typeof n === "number" && isFinite(n);
  }
  function clampN(n, lo, hi) {
    return n < lo ? lo : n > hi ? hi : n;
  }
  function coord(n) {
    return clampN(Math.round(n), -UNITS, 2 * UNITS);
  }
  function extent(n) {
    return clampN(Math.round(n), 0, 3 * UNITS);
  }

  /** A shape from outside (an anchor), reduced to known fields with finite, bounded numbers; null if unusable. */
  function cleanShape(s) {
    if (!s || typeof s !== "object") return null;
    var o = {
      kind: s.kind,
      color: COLOR_NAMES[s.color] === 1 ? s.color : "red",
      size: s.size === 1 || s.size === 3 ? s.size : 2,
    };
    if (s.kind === "path") {
      var p = s.points;
      if (!Array.isArray(p) || p.length < 2 || p.length % 2 || p.length > 2 * MAX_STROKE) return null;
      o.points = [];
      for (var i = 0; i < p.length; i++) {
        if (!fin(p[i])) return null;
        o.points.push(coord(p[i]));
      }
      var pr = s.pressure;
      if (Array.isArray(pr) && pr.length * 2 === p.length) {
        o.pressure = [];
        for (var j = 0; j < pr.length; j++)
          o.pressure.push(fin(pr[j]) ? clampN(Math.round(pr[j]), 0, 100) : 50);
      }
      return o;
    }
    if (s.kind === "line" || s.kind === "arrow") {
      if (!fin(s.x1) || !fin(s.y1) || !fin(s.x2) || !fin(s.y2)) return null;
      o.x1 = coord(s.x1);
      o.y1 = coord(s.y1);
      o.x2 = coord(s.x2);
      o.y2 = coord(s.y2);
      return o;
    }
    if (s.kind === "rect" || s.kind === "ellipse") {
      if (!fin(s.x) || !fin(s.y) || !fin(s.w) || !fin(s.h)) return null;
      o.x = coord(s.x);
      o.y = coord(s.y);
      o.w = extent(s.w);
      o.h = extent(s.h);
      return o;
    }
    if (s.kind === "text") {
      if (!fin(s.x) || !fin(s.y) || typeof s.text !== "string" || !s.text) return null;
      o.x = coord(s.x);
      o.y = coord(s.y);
      o.text = s.text.slice(0, MAX_LABEL);
      return o;
    }
    return null;
  }

  function pointCount(shapes) {
    var n = 0;
    for (var i = 0; i < shapes.length; i++) if (shapes[i].kind === "path") n += shapes[i].points.length / 2;
    return n;
  }

  function cleanBox(b) {
    if (!b || !fin(b.w) || !fin(b.h) || b.w < 1 || b.h < 1) return undefined;
    return { w: Math.min(b.w, 100000), h: Math.min(b.h, 100000) };
  }

  /** A region or drawing anchor from outside, cleaned (see cleanShape); null if unusable. */
  function cleanArea(a) {
    if (!a || typeof a !== "object" || typeof a.selector !== "string" || !a.selector) return null;
    var o = { type: a.type, page: a.page, selector: a.selector };
    if (typeof a.tag === "string" && a.tag) o.tag = a.tag;
    if (typeof a.text === "string") o.text = a.text;
    o.box = cleanBox(a.box);
    if (a.type === "region") {
      var r = a.rect;
      if (!r || !fin(r.x) || !fin(r.y) || !fin(r.w) || !fin(r.h) || r.w <= 0 || r.h <= 0) return null;
      o.rect = { x: coord(r.x), y: coord(r.y), w: Math.max(1, extent(r.w)), h: Math.max(1, extent(r.h)) };
      return o;
    }
    if (a.type === "drawing") {
      if (!Array.isArray(a.shapes)) return null;
      o.shapes = [];
      var pts = 0;
      for (var i = 0; i < a.shapes.length && o.shapes.length < MAX_SHAPES; i++) {
        var s = cleanShape(a.shapes[i]);
        if (!s) continue;
        if (s.kind === "path") {
          if (pts + s.points.length / 2 > MAX_POINTS) continue;
          pts += s.points.length / 2;
        }
        o.shapes.push(s);
      }
      if (!o.shapes.length) return null;
      o.pen = a.pen === true;
      return o;
    }
    return null;
  }

  /** The element an element / area anchor names: same kind of element, and on an old version the same text. */
  function resolveBase(anchor) {
    var el = query(anchor.selector);
    if (!el) return null;
    // the selector must still name the same kind of element…
    if (typeof anchor.tag === "string" && anchor.tag && el.localName !== anchor.tag) return null;
    // …and on an old version (anchors describe the latest one) the same element: exact text
    if (
      CONFIG.historical &&
      typeof anchor.text === "string" &&
      TM.elementText(el, isOurs).slice(0, 120) !== TM.normalize(anchor.text)
    )
      return null;
    return el;
  }

  /**
   * `loose`: a peer's selection — approximate text matches are fine (see TM.approxText).
   * Targets: {kind:"text", range} | {kind:"element", el} | {kind:"area", el, anchor (cleaned), raw}.
   */
  function resolveAnchor(anchor, loose) {
    if (!anchor || typeof anchor !== "object") return null;
    if (anchor.type === "text") {
      var r = resolveText(anchor, loose);
      return r ? { kind: "text", range: r } : null;
    }
    if (anchor.type === "element") {
      var el = resolveBase(anchor);
      return el ? { kind: "element", el: el } : null;
    }
    if (anchor.type === "region" || anchor.type === "drawing") {
      var a = cleanArea(anchor);
      var base = a ? resolveBase(a) : null;
      return base ? { kind: "area", el: base, anchor: a, raw: anchor, cache: null } : null;
    }
    return null;
  }

  function mkRect(x, y, w, h) {
    return new DOMRect(x, y, w, h);
  }

  /** Where an area target's base element is now: {rect, box, scale}; null when it is gone. */
  function areaGeom(t) {
    if (!t.el.isConnected) return null;
    var r = t.el.getBoundingClientRect();
    var box = { w: r.width, h: r.height };
    return { rect: r, box: box, scale: DR.drawScale(t.anchor.box, box) };
  }

  /** Viewport rect of an area target (a region's box, a drawing's ink bounds). */
  function areaBounds(t) {
    var g = areaGeom(t);
    if (!g) return null;
    var key = g.box.w + "x" + g.box.h;
    if (!t.cache || t.cache.key !== key) {
      var b;
      if (t.anchor.type === "region") {
        var a = t.anchor.rect;
        b = {
          x: DR.toPx(a.x, g.box.w),
          y: DR.toPx(a.y, g.box.h),
          w: DR.toPx(a.w, g.box.w),
          h: DR.toPx(a.h, g.box.h),
        };
      } else {
        b = DR.shapesBounds(t.anchor.shapes, g.box, g.scale);
      }
      t.cache = { key: key, b: b };
    }
    var c = t.cache.b;
    return c ? mkRect(g.rect.left + c.x, g.rect.top + c.y, c.w, c.h) : null;
  }

  function targetRects(target) {
    if (!target) return [];
    if (target.kind === "text") {
      var list = target.range.getClientRects();
      var out = [];
      for (var i = 0; i < list.length; i++)
        if (list[i].width > 0.5 && list[i].height > 0.5) out.push(list[i]);
      return out;
    }
    if (target.kind === "area") {
      var b = areaBounds(target);
      return b ? [b] : [];
    }
    if (!target.el.isConnected) return [];
    return [target.el.getBoundingClientRect()];
  }

  function targetBounds(target) {
    if (!target) return null;
    if (target.kind === "text") return target.range.getBoundingClientRect();
    if (target.kind === "area") return areaBounds(target);
    return target.el.isConnected ? target.el.getBoundingClientRect() : null;
  }

  function rectData(r) {
    return r ? { x: r.left, y: r.top, w: r.width, h: r.height } : null;
  }

  // ── geometry conversions: viewport px ↔ units of a base element ──

  /** `shape` with every x mapped by fx, y by fy, width by fw, height by fh. */
  function mapShape(s, fx, fy, fw, fh) {
    var o = { kind: s.kind, color: s.color, size: s.size };
    if (s.kind === "path") {
      o.points = [];
      for (var i = 0; i + 1 < s.points.length; i += 2) o.points.push(fx(s.points[i]), fy(s.points[i + 1]));
      if (s.pressure) o.pressure = s.pressure.slice();
    } else if (s.kind === "line" || s.kind === "arrow") {
      o.x1 = fx(s.x1);
      o.y1 = fy(s.y1);
      o.x2 = fx(s.x2);
      o.y2 = fy(s.y2);
    } else if (s.kind === "rect" || s.kind === "ellipse") {
      o.x = fx(s.x);
      o.y = fy(s.y);
      o.w = fw(s.w);
      o.h = fh(s.h);
    } else {
      o.x = fx(s.x);
      o.y = fy(s.y);
      o.text = s.text;
    }
    return o;
  }

  /** A shape in units of the box `r` (a DOMRect) → viewport px. */
  function unitsToClient(s, r) {
    return mapShape(
      s,
      function (u) {
        return r.left + DR.toPx(u, r.width);
      },
      function (u) {
        return r.top + DR.toPx(u, r.height);
      },
      function (u) {
        return DR.toPx(u, r.width);
      },
      function (u) {
        return DR.toPx(u, r.height);
      },
    );
  }

  /** A shape in viewport px → units of the box `r`, rounded and within the contract's bounds. */
  function clientToUnits(s, r) {
    var w = Math.max(1, r.width);
    var h = Math.max(1, r.height);
    return mapShape(
      s,
      function (px) {
        return coord(((px - r.left) / w) * UNITS);
      },
      function (px) {
        return coord(((px - r.top) / h) * UNITS);
      },
      function (px) {
        return extent((px / w) * UNITS);
      },
      function (px) {
        return extent((px / h) * UNITS);
      },
    );
  }

  function boxOf(r) {
    return {
      w: clampN(Math.round(r.width), 1, 100000),
      h: clampN(Math.round(r.height), 1, 100000),
    };
  }

  /**
   * The base element for an area at viewport rect `r` ({x,y,w,h}): the smallest block element that
   * contains it (not pinned: a fixed header does not scroll with the page), `body` as a last resort.
   * Candidates: everything under the area's centre, and `prefer` with its ancestors.
   */
  function containingBase(r, prefer) {
    var body = document.body;
    var best = null;
    var bestArea = Infinity;
    function consider(cand) {
      if (!cand || cand.nodeType !== 1 || isOurs(cand) || cand === body) return;
      if (cand === document.documentElement || !body.contains(cand)) return;
      var b = cand.getBoundingClientRect();
      if (b.width < 1 || b.height < 1) return;
      if (b.left > r.x + 0.5 || b.top > r.y + 0.5 || b.right < r.x + r.w - 0.5 || b.bottom < r.y + r.h - 0.5)
        return;
      var area = b.width * b.height;
      if (area >= bestArea) return;
      var cs = getComputedStyle(cand);
      if (cs.display === "inline" || cs.display === "contents" || cs.display === "none") return;
      if (isPinned(cand)) return;
      best = cand;
      bestArea = area;
    }
    var cx = r.x + r.w / 2;
    var cy = r.y + r.h / 2;
    if (
      document.elementsFromPoint &&
      cx >= 0 &&
      cy >= 0 &&
      cx < window.innerWidth &&
      cy < window.innerHeight
    ) {
      var stack = document.elementsFromPoint(cx, cy);
      for (var i = 0; i < stack.length; i++) consider(stack[i]);
    }
    for (var p = prefer; p; p = p.parentElement) consider(p);
    return best || body;
  }

  /** {el, selector, tag, text} of an area's base element (selector within the contract's limit). */
  function baseInfo(cand) {
    var bp = boundedPath(cand) || { el: document.body, path: "body" };
    var info = { el: bp.el, selector: bp.path, tag: bp.el.localName.slice(0, 40) };
    var txt = TM.elementText(bp.el, isOurs).slice(0, 120);
    if (txt) info.text = txt;
    return info;
  }

  /** A region anchor for viewport rect `cr` ({x,y,w,h}) on base `info`. */
  function regionAnchor(info, cr) {
    var r = info.el.getBoundingClientRect();
    var w = Math.max(1, r.width);
    var h = Math.max(1, r.height);
    var a = {
      type: "region",
      page: CONFIG.page,
      selector: info.selector,
      tag: info.tag,
      rect: {
        x: coord(((cr.x - r.left) / w) * UNITS),
        y: coord(((cr.y - r.top) / h) * UNITS),
        w: Math.max(1, extent((cr.w / w) * UNITS)),
        h: Math.max(1, extent((cr.h / h) * UNITS)),
      },
      box: boxOf(r),
    };
    if (info.text) a.text = info.text;
    return a;
  }

  // ───────────────────────────── overlay layer ─────────────────────────────

  var host = null;
  var shadow = null;
  var layer = {};
  var docStyle = null;
  var peerStyle = null;

  var SANS = "ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif";

  var LAYER_CSS =
    ":host{all:initial}" +
    "*{box-sizing:border-box}" +
    ".root{position:fixed;inset:0;pointer-events:none;overflow:hidden;z-index:2147483647;font:500 11px/1.2 " +
    SANS +
    "}" +
    ".mark{position:fixed;border-radius:3px;pointer-events:none}" +
    ".mark.text{background:rgba(250,204,21,.32);mix-blend-mode:multiply}" +
    ".mark.text.active{background:rgba(245,158,11,.5)}" +
    ".mark.text.resolved{background:rgba(148,163,184,.25)}" +
    ".mark.text.pending{background:rgba(99,102,241,.28)}" +
    ".mark.el{outline:2px dashed rgba(234,179,8,.9);outline-offset:2px;border-radius:4px}" +
    ".mark.el.active{outline:2px solid rgba(245,158,11,1);background:rgba(245,158,11,.08)}" +
    ".mark.el.resolved{outline:1px dashed rgba(148,163,184,.8)}" +
    ".mark.el.pending{outline:2px solid rgba(99,102,241,.95);background:rgba(99,102,241,.06)}" +
    ".mark.rg{border:1.5px solid rgba(234,179,8,.9);background:rgba(250,204,21,.12);border-radius:5px}" +
    ".mark.rg.active{border:2px solid #f59e0b;background:rgba(245,158,11,.18);box-shadow:0 0 0 4px rgba(245,158,11,.16)}" +
    ".mark.rg.resolved{border:1.5px dashed rgba(148,163,184,.85);background:rgba(148,163,184,.07)}" +
    ".mark.rg.pending{border:2px solid rgba(99,102,241,.95);background:rgba(99,102,241,.1)}" +
    ".dw{position:fixed;left:0;top:0;overflow:visible;pointer-events:none;will-change:transform}" +
    ".dw text{font-family:" +
    SANS +
    ";font-weight:600;white-space:pre}" +
    ".dw.active{filter:drop-shadow(0 0 1.5px rgba(245,158,11,.95)) drop-shadow(0 0 5px rgba(245,158,11,.6))}" +
    ".dw.resolved{opacity:.42;filter:grayscale(1)}" +
    ".dbox{position:fixed;border:1px dashed rgba(99,102,241,.6);border-radius:6px}" +
    ".band{position:fixed;border:1.5px solid #6366f1;background:rgba(99,102,241,.1);border-radius:3px}" +
    ".txt{position:fixed;pointer-events:auto;border:0;margin:0;padding:0;background:transparent;font-family:" +
    SANS +
    ";font-weight:600;outline:1px dashed rgba(99,102,241,.7);outline-offset:4px;border-radius:1px;min-width:3ch}" +
    ".txt::placeholder{color:currentColor;opacity:.4}" +
    ".pin{position:fixed;width:20px;height:20px;margin:-10px 0 0 -10px;border-radius:10px 10px 10px 2px;background:#f59e0b;color:#fff;display:flex;align-items:center;justify-content:center;pointer-events:auto;cursor:pointer;box-shadow:0 1px 3px rgba(0,0,0,.25);font-size:10px;font-weight:700}" +
    ".pin.active{background:#d97706;transform:scale(1.12)}" +
    ".pin.resolved{background:#94a3b8}" +
    ".pick{position:fixed;outline:2px solid #6366f1;background:rgba(99,102,241,.08);border-radius:3px;transition:all 60ms ease-out}" +
    ".pick-tag{position:fixed;background:#6366f1;color:#fff;padding:2px 6px;border-radius:4px;font:600 11px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap;transform:translateY(-100%);margin-top:-4px}" +
    ".flash{position:fixed;border-radius:4px;pointer-events:none;animation:sdflash 1.4s ease-out forwards}" +
    "@keyframes sdflash{0%{box-shadow:0 0 0 0 rgba(245,158,11,.0);background:rgba(245,158,11,.45)}30%{box-shadow:0 0 0 6px rgba(245,158,11,.35)}100%{box-shadow:0 0 0 14px rgba(245,158,11,0);background:rgba(245,158,11,0)}}" +
    ".cursor{position:fixed;left:0;top:0;transition:transform 110ms linear,opacity .2s;will-change:transform}" +
    ".cursor svg{display:block;filter:drop-shadow(0 1px 1px rgba(0,0,0,.3))}" +
    ".cursor .name{position:absolute;left:14px;top:16px;color:#fff;padding:2px 7px;border-radius:999px;white-space:nowrap;box-shadow:0 1px 2px rgba(0,0,0,.2)}" +
    ".psel{position:fixed;border-radius:2px;opacity:.28}" +
    ".pel{position:fixed;border-radius:4px;outline-offset:2px}" +
    ".ptag{position:fixed;color:#fff;padding:1px 6px;border-radius:4px 4px 4px 0;white-space:nowrap;transform:translateY(-100%);font-size:10px}";

  var ERASER_CURSOR =
    "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='20' height='20'%3E%3Ccircle cx='10' cy='10' r='7' fill='white' fill-opacity='.7' stroke='%231e1e1e' stroke-width='1.5'/%3E%3C/svg%3E\") 10 10,crosshair";

  var DOC_CSS =
    // A drawing tool locks native panning / zooming on every element. In a cascade layer declared
    // before any of the document's: a layered !important beats every unlayered !important.
    "@layer sharedoc-lock{html.sd-lock,html.sd-lock *,html.sd-lock *::before,html.sd-lock *::after{touch-action:none!important;overscroll-behavior:none!important}}" +
    "::highlight(sd-c){background-color:rgba(250,204,21,.34);color:inherit}" +
    "::highlight(sd-c-active){background-color:rgba(245,158,11,.55);color:inherit;text-decoration:underline 2px rgba(217,119,6,.9);text-underline-offset:3px}" +
    "::highlight(sd-c-resolved){background-color:rgba(148,163,184,.28);color:inherit}" +
    "::highlight(sd-pending){background-color:rgba(99,102,241,.3);color:inherit}" +
    "html.sd-picking,html.sd-picking *{cursor:crosshair!important}" +
    "html.sd-picking ::selection{background:transparent}" +
    // region / draw / erase, and any gesture in progress: no text selection, no callouts
    "html.sd-tool,html.sd-tool *,html.sd-gesture,html.sd-gesture *{-webkit-user-select:none!important;user-select:none!important;-webkit-touch-callout:none!important}" +
    "html.sd-tool-region,html.sd-tool-region *,html.sd-tool-draw,html.sd-tool-draw *{cursor:crosshair!important}" +
    "html.sd-tool-text,html.sd-tool-text *{cursor:text!important}" +
    "html.sd-tool-erase,html.sd-tool-erase *{cursor:" +
    ERASER_CURSOR +
    "!important}";

  function ensureLayer() {
    if (!host) {
      host = document.createElement("sharedoc-layer");
      host.setAttribute("data-sharedoc", "");
      shadow = host.attachShadow({ mode: "closed" });
      var st = document.createElement("style");
      st.textContent = LAYER_CSS;
      shadow.appendChild(st);
      var root = document.createElement("div");
      root.className = "root";
      shadow.appendChild(root);
      // bottom to top: area / element marks, posted drawings, the sketch, the gesture in progress, pins, …
      ["marks", "draw", "draft", "live", "pins", "peers", "pick", "flash", "ui"].forEach(function (k) {
        var d = document.createElement("div");
        root.appendChild(d);
        layer[k] = d;
      });
    }
    if (!host.isConnected) document.documentElement.appendChild(host);
    if (!surface) {
      // The capture surface (see `setLock`): light DOM so events from it count as the document's,
      // styled inline with !important (document CSS cannot override that).
      surface = document.createElement("sharedoc-surface");
      surface.setAttribute("data-sharedoc", "");
      surface.setAttribute("aria-hidden", "true");
    }
    surface.setAttribute("style", SURFACE_STYLE + (locked ? "" : "display:none!important;"));
    if (surface.parentNode !== document.documentElement || surface.nextSibling !== host)
      document.documentElement.insertBefore(surface, host);
    if (!docStyle) {
      docStyle = document.createElement("style");
      docStyle.setAttribute("data-sharedoc", "");
      docStyle.textContent = DOC_CSS;
      peerStyle = document.createElement("style");
      peerStyle.setAttribute("data-sharedoc", "");
    }
    var head = document.head || document.documentElement;
    if (!docStyle.isConnected) head.appendChild(docStyle);
    if (!peerStyle.isConnected) head.appendChild(peerStyle);
  }

  function el(tag, cls) {
    var d = document.createElement(tag);
    if (cls) d.className = cls;
    return d;
  }

  function place(node, r) {
    node.style.cssText =
      "left:" + r.left + "px;top:" + r.top + "px;width:" + r.width + "px;height:" + r.height + "px";
  }

  // ── drawings (SVG) ──

  var SVGNS = "http://www.w3.org/2000/svg";

  function svgEl(tag) {
    return document.createElementNS(SVGNS, tag);
  }

  /** One DR node → an SVG element. Colours come from DR.colorOf; label text goes in as a text node. */
  function svgNode(n) {
    if (n.type === "text") {
      var t = svgEl("text");
      t.setAttribute("x", String(n.x));
      t.setAttribute("y", String(n.y));
      t.setAttribute("fill", n.fill);
      t.setAttribute("font-size", String(n.fontSize));
      t.textContent = n.text;
      return t;
    }
    var p = svgEl("path");
    p.setAttribute("d", n.d);
    p.setAttribute("fill", n.fill);
    p.setAttribute("stroke", n.stroke);
    p.setAttribute("stroke-width", String(n.strokeWidth));
    p.setAttribute("stroke-linecap", "round");
    p.setAttribute("stroke-linejoin", "round");
    return p;
  }

  /** Draw `shapes` (units of `box`) into SVG group `g`; shapes whose index is in `faded` are dimmed. */
  function paintShapes(g, shapes, box, scale, faded) {
    var frag = document.createDocumentFragment();
    for (var i = 0; i < shapes.length; i++) {
      var nodes = DR.shapeNodes(shapes[i], box, scale);
      var parent = frag;
      if (faded && faded[i]) {
        parent = svgEl("g");
        parent.setAttribute("opacity", "0.2");
        frag.appendChild(parent);
      }
      for (var j = 0; j < nodes.length; j++) parent.appendChild(svgNode(nodes[j]));
    }
    g.replaceChildren(frag);
  }

  function newView(cls) {
    var svg = svgEl("svg");
    svg.setAttribute("class", cls);
    svg.setAttribute("width", "1");
    svg.setAttribute("height", "1");
    var g = svgEl("g");
    svg.appendChild(g);
    return { svg: svg, g: g, key: "", cls: cls, bounds: null, target: null };
  }

  function setViewClass(v, cls) {
    if (v.cls === cls) return;
    v.cls = cls;
    v.svg.setAttribute("class", cls);
  }

  /**
   * Show a drawing on its base element (viewport rect `r`): the SVG nodes are rebuilt only when the
   * base box changed size or `stamp` changed; otherwise the SVG is just moved. Returns the ink's
   * viewport bounds (null when there is no ink), and hides the SVG while it is off screen.
   */
  function placeView(v, shapes, madeOn, r, stamp, faded) {
    var box = { w: r.width, h: r.height };
    var key = box.w + "x" + box.h + "|" + stamp;
    if (v.key !== key) {
      var scale = DR.drawScale(madeOn, box);
      paintShapes(v.g, shapes, box, scale, faded);
      v.bounds = DR.shapesBounds(shapes, box, scale);
      v.key = key;
    }
    var b = v.bounds ? mkRect(r.left + v.bounds.x, r.top + v.bounds.y, v.bounds.w, v.bounds.h) : null;
    var on =
      !!b &&
      b.bottom > -50 &&
      b.top < window.innerHeight + 50 &&
      b.right > -50 &&
      b.left < window.innerWidth + 50;
    v.svg.style.display = on ? "" : "none";
    if (on) v.svg.style.transform = "translate(" + r.left + "px," + r.top + "px)";
    return b;
  }

  // ───────────────────────────── state ─────────────────────────────

  var anchors = []; // [{id, anchor, resolved:boolean}]
  var show = "open"; // which threads are highlighted: "open" | "resolved" | "all"
  var activeId = null;
  var pendingAnchor = null;
  var targets = new Map(); // id -> target
  var pendingTarget = null;
  var peers = []; // [{connId,name,color,cursor,selection}]
  var peerTargets = new Map(); // connId -> target (selection)
  var peerNodes = new Map(); // connId -> {cursor}
  var drawViews = new Map(); // id -> view of a posted drawing
  var pickMode = false;
  var altHeld = false;
  var hoverPickEl = null;
  var lastHoverId = null;
  var mouseDown = false;
  var currentSel = null; // {anchor, range}

  /** The input mode (ToolState in protocol.ts). */
  var tool = { tool: "pointer", shape: "path", color: "red", size: 2, penDraws: true };
  var GESTURE_TOOLS = { region: 1, draw: 1, erase: 1 };
  var TOOL_NAMES = { pointer: 1, select: 1, region: 1, draw: 1, erase: 1 };
  var SHAPE_NAMES = { path: 1, line: 1, arrow: 1, rect: 1, ellipse: 1, text: 1 };

  function picking() {
    return pickMode || altHeld;
  }

  // ───────────────────────────── resolve & highlight ─────────────────────────────

  function resolveAll() {
    index = null;
    // the headings first: each anchor reports the outline section it is in
    collectOutline();
    var prev = targets;
    targets = new Map();
    var results = [];
    var scrollY = window.scrollY || 0;
    for (var i = 0; i < anchors.length; i++) {
      var a = anchors[i];
      var t = resolveAnchor(a.anchor);
      // the same anchor on the same element: keep the target (and its drawing, which need not be rebuilt)
      var old = prev.get(a.id);
      if (t && old && old.kind === "area" && t.kind === "area" && old.raw === t.raw && old.el === t.el)
        t = old;
      if (t) {
        targets.set(a.id, t);
        var b = targetBounds(t);
        results.push({ id: a.id, ok: true, top: b ? b.top + scrollY : 0, heading: targetSection(t) });
      } else {
        results.push({ id: a.id, ok: false, top: 0, heading: 0 });
      }
    }
    pendingTarget = resolvePending();
    peerTargets = new Map();
    for (var j = 0; j < peers.length; j++) {
      var p = peers[j];
      if (p.selection) {
        var pt = resolveAnchor(p.selection, true);
        if (pt) peerTargets.set(p.connId, pt);
      }
    }
    post("anchors", { results: results });
    applyHighlights();
    scheduleRender();
    if (THUMB) scheduleThumb();
  }

  /** The composer's anchor; a drawing is the sketch, which is drawn anyway. */
  function resolvePending() {
    if (!pendingAnchor || pendingAnchor.type === "drawing") return null;
    return resolveAnchor(pendingAnchor);
  }

  function visible(a) {
    return show === "all" || (show === "resolved") === !!a.resolved;
  }

  /** Whether thread `id` is currently highlighted (known and passing the filter). */
  function shownId(id) {
    for (var i = 0; i < anchors.length; i++) if (anchors[i].id === id) return visible(anchors[i]);
    return false;
  }

  function applyHighlights() {
    if (!hasHighlights) return;
    var normal = [];
    var active = [];
    var resolved = [];
    for (var i = 0; i < anchors.length; i++) {
      var a = anchors[i];
      var t = targets.get(a.id);
      if (!t || t.kind !== "text" || !visible(a)) continue;
      if (a.id === activeId) active.push(t.range);
      else if (a.resolved) resolved.push(t.range);
      else normal.push(t.range);
    }
    setHL("sd-c-resolved", resolved, 0);
    setHL("sd-c", normal, 1);
    setHL("sd-c-active", active, 3);
    setHL("sd-pending", pendingTarget && pendingTarget.kind === "text" ? [pendingTarget.range] : [], 4);
    for (var j = 0; j < peers.length; j++) {
      var pt = peerTargets.get(peers[j].connId);
      setHL("sd-peer-" + j, pt && pt.kind === "text" ? [pt.range] : [], 2);
    }
    for (var k = peers.length; k < 32; k++) CSS.highlights.delete("sd-peer-" + k);
  }

  function setHL(name, ranges, priority) {
    if (!ranges.length) {
      CSS.highlights.delete(name);
      return;
    }
    var h = new Highlight();
    for (var i = 0; i < ranges.length; i++) h.add(ranges[i]);
    h.priority = priority;
    CSS.highlights.set(name, h);
  }

  function updatePeerStyle() {
    if (!peerStyle) return;
    var css = "";
    for (var i = 0; i < peers.length; i++)
      css += "::highlight(sd-peer-" + i + "){background-color:" + peers[i].color + "40;color:inherit}";
    peerStyle.textContent = css;
  }

  // ───────────────────────────── render overlay ─────────────────────────────

  var renderQueued = false;
  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(function () {
      renderQueued = false;
      render();
    });
  }

  function render() {
    ensureLayer();
    // thumbnail mode: the page only — the app draws the ink / region itself, over the miniature
    if (THUMB) return;
    var marks = document.createDocumentFragment();
    var pins = document.createDocumentFragment();
    var vh = window.innerHeight;
    var vw = window.innerWidth;
    function onScreen(r) {
      return r.bottom > -50 && r.top < vh + 50 && r.right > -50 && r.left < vw + 50;
    }
    var seenViews = new Set();
    for (var i = 0; i < anchors.length; i++) {
      var a = anchors[i];
      var t = targets.get(a.id);
      if (!t || !visible(a)) continue;
      var state = THUMB ? "" : a.id === activeId ? " active" : a.resolved ? " resolved" : "";
      if (t.kind === "text") {
        if (!hasHighlights) {
          var rs = targetRects(t);
          for (var j = 0; j < rs.length; j++) {
            if (!onScreen(rs[j])) continue;
            var m = el("div", "mark text" + state);
            place(m, rs[j]);
            marks.appendChild(m);
          }
        }
        continue;
      }
      var r;
      if (t.kind === "element") {
        r = t.el.isConnected ? t.el.getBoundingClientRect() : null;
        if (!r || !onScreen(r)) continue;
        var o = el("div", "mark el" + state);
        place(o, r);
        marks.appendChild(o);
      } else if (t.anchor.type === "region") {
        r = areaBounds(t);
        if (!r || !onScreen(r)) continue;
        var rg = el("div", "mark rg" + state);
        place(rg, r);
        marks.appendChild(rg);
      } else {
        var g = areaGeom(t);
        if (!g) continue;
        var v = drawViews.get(a.id);
        if (!v || v.target !== t) {
          if (v) v.svg.remove();
          v = newView("dw");
          v.target = t;
          drawViews.set(a.id, v);
          layer.draw.appendChild(v.svg);
        }
        seenViews.add(a.id);
        setViewClass(v, "dw" + state);
        r = placeView(v, t.anchor.shapes, t.anchor.box, g.rect, "", null);
        if (!r || !onScreen(r)) continue;
      }
      if (!THUMB) pins.appendChild(makePin(a.id, state, Math.min(vw - 12, r.right), Math.max(12, r.top)));
    }
    drawViews.forEach(function (v, id) {
      if (!seenViews.has(id)) {
        v.svg.remove();
        drawViews.delete(id);
      }
    });
    if (pendingTarget) {
      if (pendingTarget.kind === "element" || pendingTarget.kind === "area") {
        var pr = targetBounds(pendingTarget);
        if (pr) {
          var po = el("div", pendingTarget.kind === "area" ? "mark rg pending" : "mark el pending");
          place(po, pr);
          marks.appendChild(po);
        }
      } else if (!hasHighlights) {
        var prs = targetRects(pendingTarget);
        for (var q = 0; q < prs.length; q++) {
          var pm = el("div", "mark text pending");
          place(pm, prs[q]);
          marks.appendChild(pm);
        }
      }
    }
    layer.marks.replaceChildren(marks);
    layer.pins.replaceChildren(pins);
    renderDraft();
    renderLive();
    renderPeers();
    renderPick();
    if (currentSel) reportSelection(false);
  }

  function makePin(id, state, x, y) {
    var pin = el("div", "pin" + state);
    pin.innerHTML = PIN_SVG;
    pin.style.cssText = "left:" + x + "px;top:" + y + "px";
    pin.setAttribute("data-id", id);
    pin.addEventListener("click", onPinClick);
    pin.addEventListener("mouseenter", onPinEnter);
    pin.addEventListener("mouseleave", onPinLeave);
    return pin;
  }

  function onPinClick(e) {
    e.preventDefault();
    e.stopPropagation();
    var id = e.currentTarget.getAttribute("data-id");
    if (!id) return;
    var t = targets.get(id);
    post("focusThread", { id: id, rect: rectData(t ? targetBounds(t) : null), pointer: lastDownKind });
  }
  function onPinEnter(e) {
    var id = e.currentTarget.getAttribute("data-id");
    var t = id ? targets.get(id) : null;
    var b = t ? targetBounds(t) : null;
    setHoverHits(id && b ? [{ id: id, rect: b }] : []);
  }
  function onPinLeave() {
    setHoverHits([]);
  }

  var PIN_SVG =
    '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>';

  var CURSOR_SVG =
    '<svg width="18" height="22" viewBox="0 0 18 22" fill="none"><path d="M1.5 1.5v16.2l4.6-4.3 2.9 6.8 3-1.3-2.9-6.6h6.4L1.5 1.5z" fill="COLOR" stroke="#fff" stroke-width="1.4" stroke-linejoin="round"/></svg>';

  function renderPeers() {
    var seen = new Set();
    var frag = document.createDocumentFragment();
    for (var i = 0; i < peers.length; i++) {
      var p = peers[i];
      seen.add(p.connId);
      var nodes = peerNodes.get(p.connId);
      if (!nodes) {
        var c = el("div", "cursor");
        c.innerHTML = CURSOR_SVG;
        var label = el("div", "name");
        c.appendChild(label);
        nodes = { cursor: c, label: label, color: "" };
        peerNodes.set(p.connId, nodes);
        layer.peers.appendChild(c);
      }
      if (nodes.color !== p.color) {
        nodes.color = p.color;
        var path = nodes.cursor.querySelector("path");
        if (path) path.setAttribute("fill", p.color);
        nodes.label.style.background = p.color;
      }
      if (nodes.label.textContent !== p.name) nodes.label.textContent = p.name;
      var pos = null;
      if (p.cursor) {
        var target = query(p.cursor.selector);
        if (target) {
          var r = target.getBoundingClientRect();
          pos = { x: r.left + clamp01(p.cursor.fx) * r.width, y: r.top + clamp01(p.cursor.fy) * r.height };
        }
      }
      if (pos) {
        nodes.cursor.style.opacity = "1";
        nodes.cursor.style.transform = "translate(" + pos.x + "px," + pos.y + "px)";
      } else {
        nodes.cursor.style.opacity = "0";
      }
      // selection
      var t = peerTargets.get(p.connId);
      if (t) {
        var rects = targetRects(t);
        if (t.kind !== "text") {
          var b = rects[0];
          if (b) {
            var o = el("div", "pel");
            place(o, b);
            o.style.outline = "2px solid " + p.color;
            frag.appendChild(o);
          }
        } else if (!hasHighlights) {
          for (var j = 0; j < rects.length; j++) {
            var s = el("div", "psel");
            place(s, rects[j]);
            s.style.background = p.color;
            frag.appendChild(s);
          }
        }
        if (rects.length) {
          var first = rects[0];
          var tag = el("div", "ptag");
          tag.textContent = p.name;
          tag.style.cssText =
            "background:" +
            p.color +
            ";left:" +
            first.left +
            "px;top:" +
            (first.top - (t.kind !== "text" ? 3 : 0)) +
            "px";
          frag.appendChild(tag);
        }
      }
    }
    peerNodes.forEach(function (nodes, id) {
      if (!seen.has(id)) {
        nodes.cursor.remove();
        peerNodes.delete(id);
      }
    });
    // selection marks live in their own container (rebuilt each frame); cursors persist for transitions
    var selBox = layer.peerSel;
    if (!selBox) {
      selBox = el("div");
      layer.peers.parentNode.insertBefore(selBox, layer.peers);
      layer.peerSel = selBox;
    }
    selBox.replaceChildren(frag);
  }

  function renderPick() {
    var box = layer.pick;
    if (!picking() || !hoverPickEl || !hoverPickEl.isConnected) {
      if (box.firstChild) box.replaceChildren();
      return;
    }
    var r = hoverPickEl.getBoundingClientRect();
    var o = box.querySelector(".pick");
    var tag = box.querySelector(".pick-tag");
    if (!o) {
      o = el("div", "pick");
      tag = el("div", "pick-tag");
      box.appendChild(o);
      box.appendChild(tag);
    }
    place(o, r);
    tag.textContent = "<" + hoverPickEl.localName + ">";
    tag.style.cssText = "left:" + r.left + "px;top:" + Math.max(18, r.top) + "px";
  }

  var flashId = null; // thread whose flash is showing, if any

  function clearFlash() {
    flashId = null;
    if (layer.flash) layer.flash.replaceChildren();
  }

  function flash(target, id) {
    var rects = targetRects(target);
    ensureLayer();
    flashId = id || null;
    for (var i = 0; i < rects.length && i < 40; i++) {
      var f = el("div", "flash");
      place(f, rects[i]);
      layer.flash.appendChild(f);
    }
    setTimeout(clearFlash, 1500);
  }

  // ───────────────────────────── the unsent sketch (draft) ─────────────────────────────

  /**
   * The sketch the user is drawing: {el, selector, tag, text, box, shapes, pen} — shapes in units of
   * the base element (the smallest element containing the whole sketch), so it follows that element
   * through scrolling, resizing and reflow exactly like a posted drawing does. Immutable: every
   * change makes a new object, and `past` / `future` hold the previous ones (undo / redo).
   */
  var draft = null;
  var past = [];
  var future = [];
  var draftVersion = 0;
  var draftView = null;
  var draftBox = null; // dashed frame around the sketch
  var draftRect = null; // its ink bounds on screen (last render)
  var lastDraftRect = null; // … as last reported
  var HISTORY = 200;

  function draftShapes() {
    return draft ? draft.shapes : [];
  }

  /** The sketch's base element, re-found by its selector when the document replaced it. */
  function draftEl() {
    if (!draft) return null;
    if (draft.el && draft.el.isConnected) return draft.el;
    var found = resolveBase(draft);
    if (found) draft.el = found;
    return found;
  }

  function setDraftState(next) {
    past.push(draft);
    if (past.length > HISTORY) past.shift();
    future = [];
    draft = next;
    draftChanged();
  }

  function draftChanged() {
    draftVersion++;
    postDraft();
    scheduleRender();
  }

  function undo() {
    if (!past.length || tool.locked) return;
    future.push(draft);
    draft = past.pop();
    draftChanged();
  }

  function redo() {
    if (!future.length || tool.locked) return;
    past.push(draft);
    draft = future.pop();
    draftChanged();
  }

  function clearDraft() {
    if (gesture && gesture.action === "erase") cancelGesture();
    draft = null;
    past = [];
    future = [];
    draftChanged();
  }

  function hasSketch() {
    return draftShapes().length > 0 || past.length > 0 || future.length > 0;
  }

  /** Whether the sketch can take another freehand stroke / shape. */
  function draftFull(path) {
    var shapes = draftShapes();
    if (shapes.length >= MAX_SHAPES) return true;
    return !!path && pointCount(shapes) >= MAX_POINTS;
  }

  /**
   * Add a shape drawn in viewport px. The base element becomes the smallest one that contains the
   * whole sketch; when that changes, the earlier shapes move over to it.
   */
  function addShape(cs, pen) {
    if (tool.locked) return; // the sketch is being posted
    var cur = draft && draft.shapes.length ? draft : null;
    var curEl = cur ? draftEl() : null;
    if (cur && !curEl) cur = null; // the base is gone: start a new sketch
    if (cur && cur.shapes.length >= MAX_SHAPES) return;
    var all = [];
    var r0 = curEl ? curEl.getBoundingClientRect() : null;
    if (cur) for (var i = 0; i < cur.shapes.length; i++) all.push(unitsToClient(cur.shapes[i], r0));
    all.push(cs);
    var b = DR.shapesBounds(all, IDENT, 1);
    if (!b) return;
    var info = baseInfo(containingBase(b, curEl));
    var r = info.el.getBoundingClientRect();
    var same = !!cur && info.el === curEl;
    var shapes = same
      ? cur.shapes.concat([clientToUnits(cs, r)])
      : all.map(function (s) {
          return clientToUnits(s, r);
        });
    setDraftState({
      el: info.el,
      selector: info.selector,
      tag: info.tag,
      text: info.text,
      box: same ? cur.box : boxOf(r),
      shapes: shapes,
      pen: !!pen,
    });
  }

  /** The `draft` message (see protocol.ts). */
  function draftPayload() {
    var data = {
      anchor: null,
      region: null,
      rect: null,
      canUndo: past.length > 0,
      canRedo: future.length > 0,
      pen: !!(draft && draft.pen),
    };
    if (!draft || !draft.shapes.length) return data;
    var anchor = {
      type: "drawing",
      page: CONFIG.page,
      selector: draft.selector,
      tag: draft.tag,
      box: draft.box,
      shapes: draft.shapes,
    };
    if (draft.text) anchor.text = draft.text;
    if (draft.pen) anchor.pen = true;
    data.anchor = anchor;
    var base = draftEl();
    if (base) {
      var r = base.getBoundingClientRect();
      var box = { w: r.width, h: r.height };
      var b = DR.shapesBounds(draft.shapes, box, DR.drawScale(draft.box, box));
      if (b) {
        var cr = { x: r.left + b.x, y: r.top + b.y, w: b.w, h: b.h };
        data.rect = cr;
        data.region = regionAnchor(
          { el: base, selector: draft.selector, tag: draft.tag, text: draft.text },
          cr,
        );
      }
    }
    return data;
  }

  function postDraft() {
    var data = draftPayload();
    lastDraftRect = data.rect;
    post("draft", data);
  }

  var postDraftMoved = throttle(postDraft, 80);

  function renderDraft() {
    var shapes = draftShapes();
    var base = shapes.length ? draftEl() : null;
    if (!draftView) {
      draftView = newView("dw draft");
      draftBox = el("div", "dbox");
      layer.draft.appendChild(draftBox);
      layer.draft.appendChild(draftView.svg);
    }
    if (!base) {
      draftView.svg.style.display = "none";
      draftBox.style.display = "none";
      draftRect = null;
    } else {
      var faded = gesture && gesture.action === "erase" ? gesture.hits : null;
      var stamp = draftVersion + (faded ? "|e" + gesture.nHits : "");
      draftRect = placeView(draftView, shapes, draft.box, base.getBoundingClientRect(), stamp, faded);
      if (draftRect) {
        place(
          draftBox,
          mkRect(draftRect.left - 6, draftRect.top - 6, draftRect.width + 12, draftRect.height + 12),
        );
        draftBox.style.display = "";
      } else {
        draftBox.style.display = "none";
      }
    }
    // the sketch moved on screen (scroll, resize, reflow): tell the app where it is now
    var a = draftRect;
    var b = lastDraftRect;
    var moved =
      !a !== !b ||
      (a &&
        (Math.abs(a.left - b.x) > 0.5 ||
          Math.abs(a.top - b.y) > 0.5 ||
          Math.abs(a.width - b.w) > 0.5 ||
          Math.abs(a.height - b.h) > 0.5));
    if (moved && shapes.length) postDraftMoved();
  }

  /**
   * Similarity of two normalised snippets in [0,1], as the server's `textSimilarity`
   * (apps/server/src/anchors.ts): the better of shared prefix / longer length and the Dice
   * coefficient of their lower-cased word sets.
   */
  function textSimilarity(a, b) {
    if (a === b) return 1;
    if (!a || !b) return 0;
    var n = 0;
    while (n < a.length && n < b.length && a.charCodeAt(n) === b.charCodeAt(n)) n++;
    var prefix = n / Math.max(a.length, b.length);
    var split;
    try {
      split = new RegExp("[^\\p{L}\\p{N}]+", "u");
    } catch {
      split = /[^A-Za-z0-9\u00C0-\uFFFF]+/;
    }
    function words(s) {
      var out = new Set();
      var parts = s.toLowerCase().split(split);
      for (var i = 0; i < parts.length; i++) if (parts[i]) out.add(parts[i]);
      return out;
    }
    var wa = words(a);
    var wb = words(b);
    var shared = 0;
    wa.forEach(function (w) {
      if (wb.has(w)) shared++;
    });
    var dice = wa.size + wb.size ? (2 * shared) / (wa.size + wb.size) : 0;
    return Math.max(prefix, dice);
  }

  /**
   * The base element of a sketch being restored (after a reload: a new version, a 409), by the
   * server's identity rules for element anchors (`findElement`): the selector's element counts only
   * when it has the stored tag and the selector ends in an `#id` step, it is <body>, or its text is
   * the stored text or similar enough; otherwise the unique element with that tag and exactly that
   * text (the sketch is rebased onto it); otherwise none. Returns {el, selector} or null.
   */
  function identifyBase(a) {
    var snippetOf = function (el) {
      return TM.elementText(el, isOurs).slice(0, 120);
    };
    var snippet = typeof a.text === "string" ? TM.normalize(a.text) : "";
    var matches = [];
    try {
      var all = document.querySelectorAll(a.selector);
      for (var i = 0; i < all.length; i++) if (!isOurs(all[i])) matches.push(all[i]);
    } catch {
      return null;
    }
    var direct = matches.length === 1 ? matches[0] : null;
    if (direct && (!a.tag || direct.localName === a.tag)) {
      if (
        /#[A-Za-z][\w-]*$/.test(a.selector.trim()) ||
        direct.localName === "body" ||
        typeof a.text !== "string" ||
        textSimilarity(snippetOf(direct), snippet) >= 0.6
      )
        return { el: direct, selector: a.selector };
    }
    if (a.tag && snippet) {
      var hits = [];
      var byTag = document.getElementsByTagName(a.tag);
      for (var j = 0; j < byTag.length; j++)
        if (!isOurs(byTag[j]) && snippetOf(byTag[j]) === snippet) hits.push(byTag[j]);
      if (hits.length === 1) {
        var bp = boundedPath(hits[0]);
        if (bp && bp.el === hits[0]) return { el: hits[0], selector: bp.path };
      }
    }
    return null;
  }

  /** The id of the `setDraft` being answered. */
  var draftRequest;

  /** `setDraft`: load a drawing anchor as the sketch (empty history), on the same element only. */
  function loadDraft(anchor) {
    var a = cleanArea(anchor);
    var found = a && a.type === "drawing" && !tool.locked ? identifyBase(a) : null;
    if (!found) {
      post("restored", { ok: false, id: draftRequest });
      postDraft();
      return;
    }
    var base = found.el;
    if (gesture) cancelGesture();
    draft = {
      el: base,
      selector: found.selector,
      tag: a.tag || base.localName,
      text: TM.elementText(base, isOurs).slice(0, 120) || a.text,
      box: a.box || boxOf(base.getBoundingClientRect()),
      shapes: a.shapes,
      pen: !!a.pen,
    };
    past = [];
    future = [];
    post("restored", { ok: true, id: draftRequest });
    draftChanged();
  }

  // ───────────────────────────── gestures (region, draw, erase) ─────────────────────────────

  /**
   * The tool gesture in progress: {action: "region" | "draw" | "erase" | "text", pointerId, kind,
   * touch, pen, shape, color, size, x0, y0, x, y (page px), pts, pr, hits, …}. One at a time.
   */
  var gesture = null;
  var liveView = null;
  var band = null;
  var MAX_RAW = 20000; // raw freehand points kept while drawing (the stored stroke is simplified)

  function pageX() {
    return window.scrollX || 0;
  }
  function pageY() {
    return window.scrollY || 0;
  }

  function setGestureClass(on) {
    document.documentElement.classList.toggle("sd-gesture", on);
  }

  /** `action`: "region" | "draw" | "erase" | "ink" (a stylus in the pointer tool: freehand). */
  function startGesture(action, e) {
    var g = {
      action: action === "ink" ? "draw" : action,
      ink: action === "ink",
      pointerId: e.pointerId,
      kind: e.pointerType,
      touch: e.pointerType === "touch",
      pen: e.pointerType === "pen",
      shape: action === "draw" ? tool.shape : "path",
      color: tool.color,
      size: tool.size,
      x0: e.clientX + pageX(),
      y0: e.clientY + pageY(),
      x: e.clientX + pageX(),
      y: e.clientY + pageY(),
      t0: now(),
      moved: 0,
      shift: !!e.shiftKey,
      pts: [],
      pr: [],
      hits: {},
      nHits: 0,
    };
    if (g.action === "draw" && g.shape === "text") g.action = "text";
    if (g.action === "draw" && draftFull(g.shape === "path")) return false; // refuse more ink quietly
    gesture = g;
    if (g.action === "draw" && g.shape === "path") addPoint(g, e);
    if (g.action === "erase") eraseAt(g, g.x, g.y);
    if (g.kind === "mouse") {
      // keep receiving the drag when the mouse leaves the frame
      try {
        document.documentElement.setPointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
    }
    // the cancelled pointerdown does not move the focus: take it, so Escape, Shift and the label's
    // typing reach the frame
    if (!document.hasFocus()) {
      try {
        window.focus();
      } catch {
        /* ignore */
      }
    }
    setGestureClass(true);
    setHoverHits([]);
    scheduleRender();
    return true;
  }

  function addPoint(g, ev) {
    if (g.pts.length >= 2 * MAX_RAW) return;
    var x = ev.clientX + pageX();
    var y = ev.clientY + pageY();
    var n = g.pts.length;
    if (n && g.pts[n - 2] === x && g.pts[n - 1] === y) return;
    g.pts.push(x, y);
    var p = fin(ev.pressure) ? ev.pressure : 0.5;
    g.pr.push(clampN(p * 100, 0, 100));
  }

  /** Erase: mark every sketch shape within reach of page point (x, y). */
  function eraseAt(g, x, y) {
    var shapes = draftShapes();
    var base = shapes.length ? draftEl() : null;
    if (!base) return;
    var r = base.getBoundingClientRect();
    var box = { w: r.width, h: r.height };
    var scale = DR.drawScale(draft.box, box);
    var tol = g.touch ? 12 : 6;
    var px = x - pageX() - r.left;
    var py = y - pageY() - r.top;
    for (var i = 0; i < shapes.length; i++) {
      if (g.hits[i]) continue;
      if (DR.shapeDistance(shapes[i], box, scale, px, py) <= tol) {
        g.hits[i] = true;
        g.nHits++;
      }
    }
  }

  function gestureMove(e) {
    var g = gesture;
    var list = typeof e.getCoalescedEvents === "function" ? e.getCoalescedEvents() : null;
    if (!list || !list.length) list = [e];
    g.shift = !!e.shiftKey;
    for (var i = 0; i < list.length; i++) {
      var ev = list[i];
      var x = ev.clientX + pageX();
      var y = ev.clientY + pageY();
      if (g.action === "draw" && g.shape === "path") addPoint(g, ev);
      else if (g.action === "erase") {
        // sample the way from the last point so a fast swipe does not skip thin strokes
        var d = Math.sqrt((x - g.x) * (x - g.x) + (y - g.y) * (y - g.y));
        var steps = Math.min(50, Math.ceil(d / 4));
        for (var k = 1; k <= steps; k++)
          eraseAt(g, g.x + ((x - g.x) * k) / steps, g.y + ((y - g.y) * k) / steps);
      }
      g.x = x;
      g.y = y;
      g.moved = Math.max(g.moved, Math.sqrt((x - g.x0) * (x - g.x0) + (y - g.y0) * (y - g.y0)));
    }
    scheduleRender();
  }

  function cancelGesture() {
    if (!gesture) return;
    gesture = null;
    setGestureClass(false);
    scheduleRender();
  }

  /** The shape the gesture makes so far, in page px (null for a non-drawing gesture). */
  function gestureShape(g) {
    var s = { kind: g.shape, color: g.color, size: g.size };
    var dx = g.x - g.x0;
    var dy = g.y - g.y0;
    if (g.shape === "path") {
      s.points = g.pts;
      if (g.pen) s.pressure = g.pr;
      return s;
    }
    if (g.shape === "line" || g.shape === "arrow") {
      if (g.shift) {
        var sn = DR.snapAngle(dx, dy, 15);
        dx = sn[0];
        dy = sn[1];
      }
      s.x1 = g.x0;
      s.y1 = g.y0;
      s.x2 = g.x0 + dx;
      s.y2 = g.y0 + dy;
      return s;
    }
    if (g.shape === "rect" || g.shape === "ellipse") {
      if (g.shift) {
        var sq = DR.squareDelta(dx, dy);
        dx = sq[0];
        dy = sq[1];
      }
      s.x = Math.min(g.x0, g.x0 + dx);
      s.y = Math.min(g.y0, g.y0 + dy);
      s.w = Math.abs(dx);
      s.h = Math.abs(dy);
      return s;
    }
    return null;
  }

  /** Whether the pressures of a stroke say anything (a pen without pressure reports a constant). */
  function varies(pr) {
    for (var i = 1; i < pr.length; i++) if (Math.abs(pr[i] - pr[0]) > 1) return true;
    return false;
  }

  function finishGesture() {
    var g = gesture;
    gesture = null;
    setGestureClass(false);
    scheduleRender();
    var sx = pageX();
    var sy = pageY();
    if (g.action === "region") {
      var cr = {
        x: Math.min(g.x0, g.x) - sx,
        y: Math.min(g.y0, g.y) - sy,
        w: Math.abs(g.x - g.x0),
        h: Math.abs(g.y - g.y0),
      };
      if ((cr.w < 8 && cr.h < 8) || cr.w < 3 || cr.h < 3) return; // a click, not an area
      var info = baseInfo(containingBase(cr, null));
      post("region", { anchor: regionAnchor(info, cr), rect: cr });
      return;
    }
    if (g.action === "text") {
      openText(g.x0, g.y0, g.color, g.size, g.pen);
      return;
    }
    if (g.action === "erase") {
      if (!g.nHits || !draft) return;
      var keep = [];
      for (var i = 0; i < draft.shapes.length; i++) if (!g.hits[i]) keep.push(draft.shapes[i]);
      var next = {};
      for (var k in draft) next[k] = draft[k];
      next.shapes = keep;
      setDraftState(next);
      return;
    }
    // draw
    if (g.ink && g.moved < 3 && now() - g.t0 < 350 && tapTarget(g.x0 - sx, g.y0 - sy)) {
      // a pen tap on a link, a control or a highlight in the pointer tool is a click, not a dot
      penTap(g.x0 - sx, g.y0 - sy);
      return;
    }
    var s = gestureShape(g);
    if (!s) return;
    if (g.shape === "path") {
      var pts = [];
      for (var j = 0; j + 1 < g.pts.length; j += 2) pts.push(g.pts[j] - sx, g.pts[j + 1] - sy);
      var budget = Math.min(MAX_STROKE, MAX_POINTS - pointCount(draftShapes()));
      var fit = DR.fitStroke(pts, g.pen && varies(g.pr) ? g.pr : null, budget, g.pen ? 0.35 : 0.5);
      if (!fit) return; // no room left: refuse quietly
      var stroke = { kind: "path", color: g.color, size: g.size, points: fit.points };
      if (fit.pressure)
        stroke.pressure = fit.pressure.map(function (p) {
          return clampN(Math.round(p), 0, 100);
        });
      addShape(stroke, g.pen);
      return;
    }
    if (g.shape === "line" || g.shape === "arrow") {
      if (Math.abs(s.x2 - s.x1) < 3 && Math.abs(s.y2 - s.y1) < 3) return;
      s.x1 -= sx;
      s.x2 -= sx;
      s.y1 -= sy;
      s.y2 -= sy;
    } else {
      if (s.w < 3 && s.h < 3) return;
      s.x -= sx;
      s.y -= sy;
    }
    addShape(s, g.pen);
  }

  function renderLive() {
    if (!liveView) {
      liveView = newView("dw live");
      band = el("div", "band");
      layer.live.appendChild(liveView.svg);
      layer.live.appendChild(band);
    }
    var g = gesture;
    var sx = pageX();
    var sy = pageY();
    band.style.display = g && g.action === "region" ? "" : "none";
    if (g && g.action === "region") {
      place(
        band,
        mkRect(
          Math.min(g.x0, g.x) - sx,
          Math.min(g.y0, g.y) - sy,
          Math.abs(g.x - g.x0),
          Math.abs(g.y - g.y0),
        ),
      );
    }
    var s = g && g.action === "draw" ? gestureShape(g) : null;
    if (!s) {
      if (liveView.g.firstChild) liveView.g.replaceChildren();
      liveView.svg.style.display = "none";
    } else {
      paintShapes(liveView.g, [s], IDENT, 1, null);
      liveView.svg.style.display = "";
      liveView.svg.style.transform = "translate(" + -sx + "px," + -sy + "px)";
    }
    renderText();
  }

  // ── the text tool: a one-line input in our layer ──

  var textInput = null; // {inp, x, y (page px of the label's top-left), color, size, pen}

  function openText(x, y, color, size, pen) {
    commitText();
    var fs = DR.fontSizeOf(size, 1);
    var inp = document.createElement("input");
    inp.type = "text";
    inp.className = "txt";
    inp.maxLength = MAX_LABEL;
    inp.setAttribute("aria-label", "Label");
    inp.setAttribute("autocomplete", "off");
    inp.spellcheck = false;
    inp.style.fontSize = fs + "px";
    inp.style.color = DR.colorOf(color);
    textInput = { inp: inp, x: x, y: y - fs * 0.6, color: color, size: size, pen: !!pen, fs: fs };
    // (its keys are handled by our window listeners, which see them first: see "keyboard")
    inp.addEventListener("blur", function () {
      if (textInput && textInput.inp === inp) commitText();
    });
    ensureLayer();
    layer.ui.appendChild(inp);
    sizeText();
    renderText();
    inp.focus({ preventScroll: true });
  }

  function sizeText() {
    if (!textInput) return;
    var inp = textInput.inp;
    inp.style.width = Math.max(3, inp.value.length + 1) * textInput.fs * 0.62 + "px";
  }

  function renderText() {
    if (!textInput) return;
    var t = textInput;
    // the input's text box sits a little higher than the SVG label's (baseline at 0.82 × font size)
    t.inp.style.left = t.x - pageX() + "px";
    t.inp.style.top = t.y - pageY() - t.fs * 0.1 + "px";
    t.inp.style.height = t.fs * 1.2 + "px";
    t.inp.style.lineHeight = t.fs * 1.2 + "px";
  }

  function closeText() {
    var t = textInput;
    textInput = null;
    if (t) t.inp.remove();
    return t;
  }

  function cancelText() {
    closeText();
  }

  function commitText() {
    var t = closeText();
    if (!t) return;
    var text = t.inp.value.replace(/\s+/g, " ").trim().slice(0, MAX_LABEL);
    if (!text || draftFull(false)) return;
    addShape(
      { kind: "text", color: t.color, size: t.size, x: t.x - pageX(), y: t.y - pageY(), text: text },
      t.pen,
    );
  }

  // ───────────────────────────── selection ─────────────────────────────

  function readSelection() {
    if (picking()) return null;
    var sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
    var range = sel.getRangeAt(0);
    var anchor = anchorFromRange(range);
    return anchor ? { anchor: anchor, range: range } : null;
  }

  var lastSelKey = "";
  function reportSelection(force) {
    var cur = currentSel;
    if (!cur) {
      if (lastSelKey !== "") {
        lastSelKey = "";
        post("selection", null);
      }
      return;
    }
    var rects = cur.range.getClientRects();
    var last = rects.length ? rects[rects.length - 1] : cur.range.getBoundingClientRect();
    var bounds = cur.range.getBoundingClientRect();
    var data = { anchor: cur.anchor, rect: rectData(bounds), end: { x: last.right, y: last.bottom } };
    var key = JSON.stringify(data);
    if (!force && key === lastSelKey) return;
    lastSelKey = key;
    post("selection", data);
  }

  function updateSelection() {
    currentSel = readSelection();
    reportSelection(true);
  }
  var updateSelectionSoon = debounce(updateSelection, 120);
  /**
   * Re-read our selection after the document mutated — throttled, not debounced: a document that
   * keeps updating (a clock, an animation) must not postpone the check forever.
   */
  var recheckQueued = false;
  function recheckSelection() {
    if (recheckQueued) return;
    recheckQueued = true;
    setTimeout(function () {
      recheckQueued = false;
      if (!currentSel || mouseDown) return;
      var prev = currentSel.anchor;
      var next = readSelection();
      // the same text in the same element: keep the anchor (its prefix/suffix may contain a ticking
      // counter nearby — re-sending for that would only spam the room)
      if (next && next.anchor.exact === prev.exact && next.anchor.selector === prev.selector)
        currentSel = { anchor: prev, range: next.range };
      else currentSel = next;
      reportSelection(false); // only when something actually changed
    }, 120);
  }

  document.addEventListener("selectionchange", function () {
    if (mouseDown) return;
    var sel = window.getSelection();
    if (!sel || sel.isCollapsed) {
      if (currentSel) {
        currentSel = null;
        reportSelection(true);
      }
      return;
    }
    updateSelectionSoon();
  });

  // ───────────────────────────── hit testing, hover ─────────────────────────────

  /** How far from a highlight a pointer still hits it (px): fingers are blunt. */
  function tolFor(kind) {
    return kind === "touch" ? 16 : kind === "pen" ? 8 : 4;
  }

  function inRect(r, x, y, tol) {
    return x >= r.left - tol && x <= r.right + tol && y >= r.top - tol && y <= r.bottom + tol;
  }

  /**
   * Every highlighted thread at viewport point (x, y): [{id, rect (the part that was hit)}], best
   * first: the active thread, then text and ink (precise), then boxes (elements, regions), smaller
   * before larger — so a highlight inside a commented box wins over the box.
   */
  function hitAll(x, y, tol) {
    var hits = [];
    for (var i = 0; i < anchors.length; i++) {
      var a = anchors[i];
      if (!visible(a)) continue;
      var t = targets.get(a.id);
      if (!t) continue;
      var hit = null;
      if (t.kind === "text") {
        var rs = targetRects(t);
        for (var j = 0; j < rs.length && !hit; j++)
          if (inRect(rs[j], x, y, Math.min(tol, 6))) hit = { rect: rs[j], tier: 1 };
      } else if (t.kind === "element") {
        var er = t.el.isConnected ? t.el.getBoundingClientRect() : null;
        if (er && inRect(er, x, y, 0)) hit = { rect: er, tier: 2 };
      } else if (t.anchor.type === "region") {
        var rr = areaBounds(t);
        if (rr && inRect(rr, x, y, 0)) hit = { rect: rr, tier: 2 };
      } else {
        var b = areaBounds(t);
        var g = b && inRect(b, x, y, tol) ? areaGeom(t) : null;
        if (g) {
          var shapes = t.anchor.shapes;
          for (var k = 0; k < shapes.length; k++) {
            if (DR.shapeDistance(shapes[k], g.box, g.scale, x - g.rect.left, y - g.rect.top) <= tol) {
              hit = { rect: b, tier: 1 };
              break;
            }
          }
        }
      }
      if (!hit) continue;
      hit.id = a.id;
      hit.active = a.id === activeId ? 0 : 1;
      hit.area = hit.rect.width * hit.rect.height;
      hit.order = hits.length;
      hits.push(hit);
    }
    hits.sort(function (p, q) {
      return p.active - q.active || p.tier - q.tier || p.area - q.area || p.order - q.order;
    });
    return hits;
  }

  var lastHoverKey = "";

  function setHoverHits(hits) {
    var ids = [];
    for (var i = 0; i < hits.length && ids.length < 8; i++)
      if (ids.indexOf(hits[i].id) < 0) ids.push(hits[i].id);
    var id = ids.length ? ids[0] : null;
    var rect = hits.length ? rectData(hits[0].rect) : null;
    var key =
      ids.join(",") +
      (rect
        ? "|" +
          Math.round(rect.x) +
          "," +
          Math.round(rect.y) +
          "," +
          Math.round(rect.w) +
          "," +
          Math.round(rect.h)
        : "");
    if (key === lastHoverKey) return;
    lastHoverKey = key;
    lastHoverId = id;
    post("hoverThread", { id: id, ids: ids, rect: rect });
  }

  function setHover(id) {
    if (id === null) setHoverHits([]);
  }

  var lastPointer = null; // {x, y, kind} of the last hovering mouse / pen

  var hoverCheck = throttle(function (x, y, kind) {
    if (picking() || gesture || pan) return;
    setHoverHits(hitAll(x, y, tolFor(kind)));
  }, 60);

  // ───────────────────────────── pointer, picking, clicks ─────────────────────────────

  function pickableTarget(t) {
    if (!t || t.nodeType !== 1) return null;
    if (isOurs(t)) return null;
    if (t === document.documentElement || t === document.body) return null;
    if (!document.body || !document.body.contains(t)) return null;
    return t;
  }

  var sendCursor = throttle(function (c) {
    post("cursor", c);
  }, 50);

  var sendPickHover = throttle(function () {
    post("pickHover", hoverPickEl ? { anchor: elementAnchor(hoverPickEl) } : null);
  }, 80);

  /** A mouse or a hovering pen moved (no gesture of ours in progress). */
  function hoverMove(e) {
    if (mouseDown && !(e.buttons & 1)) endLostDrag();
    lastPointer = { x: e.clientX, y: e.clientY, kind: e.pointerType };
    var t = e.target && e.target.nodeType === 1 ? e.target : null;
    if (t && !isOurs(t) && t !== document.documentElement) {
      var bp = boundedPath(t);
      var r = bp ? bp.el.getBoundingClientRect() : null;
      var sel = bp ? bp.path : "";
      if (sel && r) {
        sendCursor({
          selector: sel,
          fx: r.width ? clamp01((e.clientX - r.left) / r.width) : 0,
          fy: r.height ? clamp01((e.clientY - r.top) / r.height) : 0,
        });
      }
    }
    if (picking()) {
      var p = pickableTarget(t);
      if (p !== hoverPickEl) {
        hoverPickEl = p;
        renderPick();
        sendPickHover();
      }
    } else {
      hoverCheck(e.clientX, e.clientY, e.pointerType);
    }
  }

  document.addEventListener("mouseleave", function () {
    sendCursor(null);
    lastPointer = null;
    if (!gesture) setHoverHits([]);
  });
  window.addEventListener("blur", function () {
    endLostDrag();
    if (altHeld) setAlt(false);
    if (gesture) cancelGesture();
  });

  // ── who is touching ──

  var pointerKind = null; // last kind reported with `input`
  var lastDownKind = "mouse"; // kind of the last pointerdown (for focusThread)
  var penSeen = false; // a stylus was used in this frame

  function noteKind(kind) {
    if (kind !== "mouse" && kind !== "touch" && kind !== "pen") return;
    if (kind === "pen") penSeen = true;
    if (kind === pointerKind) return;
    pointerKind = kind;
    post("input", { pointer: kind });
  }

  /** Fingers act as the tool (region / draw / erase) — unless a stylus is in use, then they scroll. */
  function fingersDraw() {
    return !!GESTURE_TOOLS[tool.tool] && !(tool.penDraws && (penSeen || tool.penSeen));
  }

  /** What a pointerdown does: null (the document's), "select", "region", "draw", "erase" or "ink". */
  function actionFor(e) {
    var kind = e.pointerType;
    // the sketch is being posted: nothing may change it (the stylus' eraser end included)
    if (tool.locked && kind === "pen") return null;
    if (kind === "pen" && e.buttons & 32) return "erase"; // the stylus' eraser end / button
    if (tool.locked && (tool.tool === "draw" || tool.tool === "erase")) return null;
    if (kind === "pen" && !tool.penDraws) kind = "touch";
    if (kind === "pen") {
      if (picking()) return "select";
      // a stylus in the Pointer tool asks the app for the Draw tool (whose lock makes drawing safe);
      // this contact itself draws nothing (see `penSwitch`)
      if (tool.tool === "pointer") return "pentool";
      return tool.tool;
    }
    if (kind === "touch") {
      if (picking()) return "select";
      return fingersDraw() ? tool.tool : null;
    }
    if (picking()) return "select";
    if (e.button !== 0) return null;
    return GESTURE_TOOLS[tool.tool] ? tool.tool : null;
  }

  /** While one of these holds, the document must not see pointer / mouse / touch input. */
  function blocking() {
    return picking() || !!GESTURE_TOOLS[tool.tool] || !!gesture || !!pan;
  }

  function stop(e, prevent) {
    if (prevent && e.cancelable) e.preventDefault();
    e.stopImmediatePropagation();
  }

  /** The event is meant for our own UI (pins, a label input) — not the capture surface: that is the page. */
  function ours(e) {
    return !!e.target && e.target !== surface && isOurs(e.target);
  }

  /** The document's topmost element at (x, y), looking through our surface and overlay. */
  function docAt(x, y) {
    var stack = document.elementsFromPoint
      ? document.elementsFromPoint(x, y)
      : [document.elementFromPoint(x, y)];
    for (var i = 0; i < stack.length; i++) if (stack[i] && !isOurs(stack[i])) return stack[i];
    return null;
  }

  // ── two-finger scrolling while fingers draw (the touches are ours, so we scroll ourselves) ──

  var touchIds = new Set(); // touch pointers that are down
  var pan = null; // {pending} | {x, y, n, vx, vy, t, el}
  var inertiaId = 0;

  function midpoint(touches) {
    var x = 0;
    var y = 0;
    for (var i = 0; i < touches.length; i++) {
      x += touches[i].clientX;
      y += touches[i].clientY;
    }
    return { x: x / touches.length, y: y / touches.length };
  }

  function scrollableAt(x, y) {
    var cur = docAt(x, y);
    while (cur && cur !== document.body && cur !== document.documentElement) {
      if (!isOurs(cur)) {
        var cs = getComputedStyle(cur);
        if (
          (/(auto|scroll)/.test(cs.overflowY) && cur.scrollHeight > cur.clientHeight + 1) ||
          (/(auto|scroll)/.test(cs.overflowX) && cur.scrollWidth > cur.clientWidth + 1)
        )
          return cur;
      }
      cur = cur.parentElement;
    }
    return null;
  }

  /** Scroll `target` (or the page) by (dx, dy); false when it did not move (at its bounds). */
  function scrollByOn(target, dx, dy) {
    if (target && target.isConnected) {
      var l = target.scrollLeft;
      var t = target.scrollTop;
      target.scrollLeft += dx;
      target.scrollTop += dy;
      return target.scrollLeft !== l || target.scrollTop !== t;
    }
    var x = window.scrollX;
    var y = window.scrollY;
    window.scrollBy(dx, dy);
    return window.scrollX !== x || window.scrollY !== y;
  }

  /** The finger touches of a list (never a stylus: hand scrolling and taps are fingers only). */
  function fingersOf(touches) {
    var out = [];
    for (var i = 0; i < touches.length; i++) if (touches[i].touchType !== "stylus") out.push(touches[i]);
    return out;
  }

  /** A pen is down: hand scrolling is off until the fingers start again (ink wins). */
  var penDown = false;

  /** Stop hand scrolling and its momentum (a pen went down, the tool was left). */
  function stopPan() {
    pan = null;
    inertiaId++;
    fingerTap = null;
  }

  function panStart(touches) {
    var m = midpoint(touches);
    inertiaId++;
    pan = { x: m.x, y: m.y, n: touches.length, vx: 0, vy: 0, t: now(), el: scrollableAt(m.x, m.y) };
  }

  function panMove(touches) {
    if (!touches.length) return;
    if (pan.pending || touches.length !== pan.n) {
      panStart(touches);
      return;
    }
    var m = midpoint(touches);
    var dx = m.x - pan.x;
    var dy = m.y - pan.y;
    var t = now();
    var dt = Math.max(1, t - pan.t);
    scrollByOn(pan.el, -dx, -dy);
    pan.vx = 0.7 * (dx / dt) + 0.3 * pan.vx;
    pan.vy = 0.7 * (dy / dt) + 0.3 * pan.vy;
    pan.x = m.x;
    pan.y = m.y;
    pan.t = t;
    userScrolled();
  }

  function endPan() {
    var p = pan;
    pan = null;
    if (!p || p.pending || now() - p.t > 80) return;
    // a little momentum, like a native fling
    var vx = -p.vx;
    var vy = -p.vy;
    var id = ++inertiaId;
    var last = now();
    function step() {
      if (id !== inertiaId) return;
      var t = now();
      var dt = Math.max(1, t - last);
      last = t;
      // at the bounds (or once the tool is left: `stopPan`) the fling ends
      if (!scrollByOn(p.el, vx * dt, vy * dt)) return;
      var decay = Math.pow(0.995, dt);
      vx *= decay;
      vy *= decay;
      if (Math.abs(vx) > 0.02 || Math.abs(vy) > 0.02) requestAnimationFrame(step);
    }
    if (Math.abs(vx) > 0.1 || Math.abs(vy) > 0.1) requestAnimationFrame(step);
  }

  // ── a pen tap in the pointer tool is a click ──

  var tapFallback = null; // {x, y, target}: a pen tap whose click has not arrived yet
  var suppressClickUntil = 0;

  var INTERACTIVE =
    "a[href],button,input,select,textarea,label,summary,[onclick],[role=button],[role=link],[contenteditable]";

  /** Whether a tap at (x, y) means something to the document or to us (a highlight). */
  function tapTarget(x, y) {
    var t = docAt(x, y);
    if (t && t.closest && t.closest(INTERACTIVE)) return true;
    return hitAll(x, y, tolFor("pen")).length > 0;
  }

  /** A finger tap with a tool active: what it means to the document (a click) or to us (a thread). */
  function forwardTap(x, y) {
    var t = docAt(x, y);
    var target = t && t.closest ? t.closest(INTERACTIVE) : null;
    if (target) {
      forwarding = true;
      try {
        // an editable control gets the focus a native tap would give it (the caret goes to the end)
        if (editable(target) && target.focus) target.focus();
        target.click();
      } finally {
        forwarding = false;
      }
      return;
    }
    var hits = hitAll(x, y, tolFor("touch"));
    if (hits.length) post("focusThread", { id: hits[0].id, rect: rectData(hits[0].rect), pointer: "touch" });
  }
  /** A forwarded tap's click is on its way to the document. */
  var forwarding = false;

  function penTap(x, y) {
    suppressClickUntil = 0;
    var target = docAt(x, y);
    tapFallback = { x: x, y: y, target: target };
    // the touch was ours (its touchstart was cancelled), so a browser may never send the click: send it
    setTimeout(function () {
      var t = tapFallback;
      tapFallback = null;
      if (!t || !t.target || !t.target.isConnected) return;
      t.target.dispatchEvent(
        new MouseEvent("click", {
          bubbles: true,
          cancelable: true,
          composed: true,
          view: window,
          clientX: t.x,
          clientY: t.y,
        }),
      );
    }, 350);
  }

  // ── pointer events ──

  window.addEventListener(
    "pointerdown",
    function (e) {
      noteKind(e.pointerType);
      lastDownKind = e.pointerType === "pen" || e.pointerType === "touch" ? e.pointerType : "mouse";
      inertiaId++;
      if (e.pointerType === "pen") {
        penDown = true;
        if (pan) stopPan();
        fingerTap = null;
      }
      if (ours(e)) return;
      if (textInput) {
        // a click elsewhere finishes the label (and does nothing else)
        commitText();
        if (tool.tool === "draw" && tool.shape === "text") {
          stop(e, true);
          return;
        }
      }
      if (e.pointerType === "touch") {
        touchIds.add(e.pointerId);
        if (touchIds.size > 1 && (pan || (gesture && gesture.touch) || fingersDraw())) {
          // a second finger: the stroke in progress was the start of a scroll
          if (gesture && gesture.touch) cancelGesture();
          if (!pan) pan = { pending: true };
          stop(e, true);
          return;
        }
        if (pan) {
          stop(e, true);
          return;
        }
      }
      if (gesture) {
        stop(e, true); // one gesture at a time
        return;
      }
      var action = actionFor(e);
      if (action === "pentool") {
        penSwitch = { pointerId: e.pointerId, x: e.clientX, y: e.clientY, t: now(), asked: false };
        if (!tapTarget(e.clientX, e.clientY)) askDraw();
        stop(e, true);
        return;
      }
      if (action && action !== "select") {
        startGesture(action, e);
        stop(e, true);
        return;
      }
      if (blocking()) stop(e, true);
    },
    true,
  );

  window.addEventListener(
    "pointermove",
    function (e) {
      if (penSwitch && e.pointerId === penSwitch.pointerId) {
        if (!penSwitch.asked && Math.hypot(e.clientX - penSwitch.x, e.clientY - penSwitch.y) > 6) askDraw();
        stop(e, true);
        return;
      }
      if (gesture && e.pointerId === gesture.pointerId) {
        // a mouse whose button was released outside the frame
        if (gesture.kind === "mouse" && !(e.buttons & 1)) finishGesture();
        else gestureMove(e);
        stop(e, true);
        return;
      }
      if (e.pointerType === "touch") {
        if (pan || gesture) stop(e, true);
        return;
      }
      if (gesture) {
        stop(e, false);
        return;
      }
      noteKind(e.pointerType);
      if (ours(e)) return;
      hoverMove(e);
    },
    true,
  );

  window.addEventListener(
    "pointerup",
    function (e) {
      if (e.pointerType === "pen") penDown = false;
      if (penSwitch && e.pointerId === penSwitch.pointerId) {
        var ps = penSwitch;
        penSwitch = null;
        // a tap on a link, a control or a highlight stays a click
        if (!ps.asked && now() - ps.t < 500 && tapTarget(ps.x, ps.y)) penTap(ps.x, ps.y);
        else suppressClickUntil = now() + 500;
        stop(e, true);
        return;
      }
      if (e.pointerType === "touch") touchIds.delete(e.pointerId);
      if (gesture && e.pointerId === gesture.pointerId) {
        gestureMove(e);
        suppressClickUntil = now() + 500;
        finishGesture();
        stop(e, true);
      } else if (blocking() && !ours(e)) stop(e, true);
      if (pan && touchIds.size === 0) endPan();
    },
    true,
  );

  window.addEventListener(
    "pointercancel",
    function (e) {
      if (e.pointerType === "pen") penDown = false;
      if (e.pointerType === "touch") touchIds.delete(e.pointerId);
      if (penSwitch && e.pointerId === penSwitch.pointerId) penSwitch = null;
      if (gesture && e.pointerId === gesture.pointerId) cancelGesture();
      if (pan && touchIds.size === 0) endPan();
      endLostDrag();
    },
    true,
  );

  // ── touch events: decide scrolling (it is decided before any pointer event could) ──

  /** The touch sequence belongs to us: a gesture of a finger or a stylus, or our two-finger scroll. */
  function touchClaimed() {
    return !!pan || !!penSwitch || !!(gesture && (gesture.touch || gesture.pen));
  }

  /**
   * A stylus contact in the Pointer tool: {pointerId, x, y, t, asked}. Reserved until it lifts or is
   * cancelled: it draws nothing (the page is not locked yet), it only asks the app for Draw.
   */
  var penSwitch = null;
  /**
   * The app was asked for Draw and has not answered with a tool yet: further pen contacts in the
   * Pointer tool are reserved too (no ink while unlocked) but do not ask again. Any `setTool` ends
   * it; so does a second without an answer (the app may decline), so the next contact asks again.
   */
  var awaitingDraw = 0;
  /** Ask the app for the Draw tool (freehand) once per switch: the stylus draws there, behind the lock. */
  function askDraw() {
    if (awaitingDraw && now() - awaitingDraw < 1500) return;
    awaitingDraw = now();
    if (penSwitch) penSwitch.asked = true;
    post("penTool", null);
  }

  /** A finger tap with a drawing tool active after a stylus was used: {x, y, t, moved}. */
  var fingerTap = null;
  /** Whether a finger only scrolls here: a tool is active and fingers do not draw (a pen was seen). */
  function fingerPans() {
    return locked && !fingersDraw();
  }

  window.addEventListener(
    "touchstart",
    function (e) {
      // Safari tells a stylus by its touch type
      var stylus = null;
      for (var i = 0; i < e.changedTouches.length; i++)
        if (e.changedTouches[i].touchType === "stylus") {
          noteKind("pen");
          stylus = e.changedTouches[i];
        }
      if (ours(e)) return;
      if (stylus) {
        // a pen going down ends hand scrolling and its momentum: ink wins
        penDown = true;
        if (pan) stopPan();
        fingerTap = null;
      }
      // a stylus in the Pointer tool, in case its touchstart comes before its pointerdown: claim it
      // (no ink: the app is asked for Draw, see `askDraw`), unless it is a tap on something clickable
      if (stylus && tool.tool === "pointer" && tool.penDraws && !picking()) {
        if (!tapTarget(stylus.clientX, stylus.clientY)) askDraw();
        stop(e, true);
        return;
      }
      if (pan) {
        var fs = fingersOf(e.touches);
        fingerTap = null; // another contact joined: no tap any more
        if (fs.length && (pan.pending || fs.length !== pan.n)) panStart(fs);
        stop(e, true);
        return;
      }
      if (touchClaimed()) {
        stop(e, true);
        return;
      }
      // a finger in a locked tool after a stylus: it scrolls, by hand (native panning is locked)
      var fingerList = fingersOf(e.touches);
      if (!stylus && !penDown && fingerList.length && fingerPans()) {
        var t0 = fingerList[0];
        fingerTap = e.touches.length === 1 ? { x: t0.clientX, y: t0.clientY, t: now(), moved: false } : null;
        panStart(fingerList);
        stop(e, true);
        return;
      }
      // picking: no preventDefault, or there would be no click to pick with
      if (blocking()) stop(e, false);
    },
    { capture: true, passive: false },
  );

  window.addEventListener(
    "touchmove",
    function (e) {
      if (ours(e)) return;
      if (pan) {
        var moving = fingersOf(e.touches);
        if (fingerTap && moving[0]) {
          var t1 = moving[0];
          if (Math.hypot(t1.clientX - fingerTap.x, t1.clientY - fingerTap.y) > 8) fingerTap.moved = true;
        }
        // never driven by a stylus, and not while a pen is down
        if (!penDown && moving.length) panMove(moving);
        stop(e, true);
        return;
      }
      if (touchClaimed()) {
        stop(e, true);
        return;
      }
      if (blocking()) stop(e, false);
      userScrolled();
    },
    { capture: true, passive: false },
  );

  ["touchend", "touchcancel"].forEach(function (type) {
    window.addEventListener(
      type,
      function (e) {
        if (ours(e)) return;
        var claimed = touchClaimed();
        if (pan && e.touches.length === 0) {
          touchIds.clear();
          endPan();
        }
        if (type === "touchcancel") fingerTap = null;
        // the stylus lifted (Safari reports it in touch events too)
        var stylusLeft = false;
        for (var si = 0; si < e.touches.length; si++)
          if (e.touches[si].touchType === "stylus") stylusLeft = true;
        if (!stylusLeft) {
          for (var ci = 0; ci < e.changedTouches.length; ci++)
            if (e.changedTouches[ci].touchType === "stylus") penDown = false;
        }
        // a finger that only tapped (its pan may already have ended with the pointerup): a link, a
        // control or a highlight still answers it
        if (fingerTap && e.touches.length === 0) {
          var ft = fingerTap;
          fingerTap = null;
          if (!ft.moved && type === "touchend" && now() - ft.t < 500) forwardTap(ft.x, ft.y);
        }
        if (claimed) stop(e, true);
        else if (blocking()) stop(e, false);
      },
      { capture: true, passive: false },
    );
  });

  // ── mouse events (and the compatibility events browsers derive from touches) ──

  ["dblclick", "auxclick", "contextmenu", "submit"].forEach(function (type) {
    window.addEventListener(
      type,
      function (e) {
        if (!ours(e) && blocking()) stop(e, true);
      },
      { capture: true, passive: false },
    );
  });

  window.addEventListener(
    "mousemove",
    function (e) {
      if (gesture && !ours(e)) stop(e, false);
    },
    true,
  );

  window.addEventListener(
    "mousedown",
    function (e) {
      if (ours(e)) return;
      if (blocking()) {
        stop(e, true);
        return;
      }
      // only the primary button drags a selection (a right-click's mouseup may never arrive)
      if (e.button === 0) mouseDown = true;
      // dragging the window scrollbar counts as a user scroll
      if (
        e.clientX >= document.documentElement.clientWidth ||
        e.clientY >= document.documentElement.clientHeight
      )
        userScrolled();
    },
    true,
  );
  window.addEventListener(
    "mouseup",
    function (e) {
      if (!ours(e) && blocking()) {
        stop(e, true);
        return;
      }
      if (!mouseDown) return;
      mouseDown = false;
      setTimeout(updateSelection, 0);
    },
    true,
  );
  /**
   * The mouseup can get lost (context menu, drag and drop, focus moving away…). Until we notice,
   * `selectionchange` is ignored — so end the drag on any sign it is over and report the selection.
   */
  function endLostDrag() {
    if (!mouseDown) return;
    mouseDown = false;
    updateSelectionSoon();
  }
  ["dragend", "contextmenu"].forEach(function (type) {
    window.addEventListener(type, endLostDrag, true);
  });

  window.addEventListener(
    "click",
    function (e) {
      if (ours(e)) return;
      if (e.isTrusted && tapFallback) tapFallback = null; // the browser sent the pen tap's click itself
      if (
        !forwarding &&
        (gesture || now() < suppressClickUntil || (GESTURE_TOOLS[tool.tool] && !picking()))
      ) {
        // the end of a tool gesture (or a tap while a tool is active) is not a click on the document
        stop(e, true);
        return;
      }
      if (picking()) {
        stop(e, true);
        var t = pickableTarget(e.target);
        if (!t) return;
        var anchor = elementAnchor(t);
        if (anchor) post("pick", { anchor: anchor, rect: rectData(t.getBoundingClientRect()) });
        if (altHeld) setAlt(false);
        return;
      }
      // links
      var a = e.target && e.target.closest ? e.target.closest("a[href]") : null;
      if (a && !isOurs(a)) {
        handleLink(e, a);
        return;
      }
      // click on a comment highlight → focus the thread (unless the user is selecting text)
      var sel = window.getSelection();
      if (sel && !sel.isCollapsed) return;
      var hits = hitAll(e.clientX, e.clientY, tolFor(lastDownKind));
      if (hits.length)
        post("focusThread", { id: hits[0].id, rect: rectData(hits[0].rect), pointer: lastDownKind });
    },
    true,
  );

  function handleLink(e, a) {
    var raw = (a.getAttribute("href") || "").trim();
    e.preventDefault();
    if (!raw) return;
    if (raw.charAt(0) === "#") {
      scrollToHash(raw.slice(1));
      return;
    }
    if (/^\/\//.test(raw)) raw = "https:" + raw;
    var scheme = /^([a-z][a-z0-9+.-]*):/i.exec(raw);
    if (scheme) {
      var s = scheme[1].toLowerCase();
      if (s === "http" || s === "https" || s === "mailto" || s === "tel") post("openExternal", { url: raw });
      return;
    }
    post("navigate", { href: raw });
  }

  function scrollToHash(hash) {
    var id;
    try {
      id = decodeURIComponent(hash);
    } catch {
      id = hash;
    }
    // Hash-routed pages show a section when `location.hash` changes (it is hidden until then, so a
    // scroll alone cannot reach it). A real fragment navigation is refused here: the page has an
    // opaque origin but a `blob:` URL of the app's origin, and Chromium treats `#x` as a cross-origin
    // load ("Not allowed to load local resource"). So the URL is rewritten and the events a fragment
    // navigation fires are sent by hand (`:target` does not follow a rewritten URL). `replaceState`,
    // so the frame adds no entries to the viewer's back button.
    try {
      if (location.hash !== "#" + hash) {
        var oldURL = location.href;
        history.replaceState(history.state, "", "#" + hash);
        window.dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
        window.dispatchEvent(new HashChangeEvent("hashchange", { oldURL: oldURL, newURL: location.href }));
      }
    } catch {
      /* the URL cannot be rewritten (e.g. a `data:` frame): scroll only */
    }
    if (!id) {
      window.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }
    var target = document.getElementById(id) || document.getElementsByName(id)[0];
    if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
    userScrolled();
  }

  // ───────────────────────────── keyboard ─────────────────────────────

  var SCROLL_KEYS = { ArrowUp: 1, ArrowDown: 1, PageUp: 1, PageDown: 1, Home: 1, End: 1, " ": 1 };

  function setAlt(on) {
    if (altHeld === on) return;
    altHeld = on;
    updateToolClasses();
    if (!picking()) {
      hoverPickEl = null;
      renderPick();
      post("pickHover", null);
    }
    post("altPick", { on: on });
  }

  function editable(t) {
    var tag = t && t.nodeName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || !!(t && t.isContentEditable);
  }

  window.addEventListener(
    "keydown",
    function (e) {
      if (ours(e)) {
        // typing into our label input: Enter commits, Escape cancels; the document sees none of it
        if (textInput && e.key === "Enter" && !e.isComposing) {
          e.preventDefault();
          commitText();
        } else if (textInput && e.key === "Escape") {
          e.preventDefault();
          cancelText();
        }
        e.stopImmediatePropagation();
        return;
      }
      if (e.key === "Alt" && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        if (CONFIG.canPick) setAlt(true);
        return;
      }
      if (e.key === "Escape") {
        // first what is in progress, then the app's turn
        if (gesture) {
          cancelGesture();
          stop(e, true);
          return;
        }
        if (textInput) {
          cancelText();
          stop(e, true);
          return;
        }
        post("escape", null);
        return;
      }
      if (e.key === "Shift" && gesture) {
        gesture.shift = true;
        scheduleRender();
      }
      if (editable(e.target)) return;
      var key = typeof e.key === "string" ? e.key.toLowerCase() : "";
      if ((e.ctrlKey || e.metaKey) && !e.altKey && hasSketch()) {
        if (key === "z") {
          if (e.shiftKey) redo();
          else undo();
          stop(e, true);
          return;
        }
        if (key === "y" && e.ctrlKey && !e.shiftKey) {
          redo();
          stop(e, true);
          return;
        }
      }
      if (!e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && /^[a-z0-9]$/.test(key) && !e.isComposing) {
        post("shortcut", { key: key });
      }
      if (SCROLL_KEYS[e.key]) userScrolled();
    },
    true,
  );
  ["keypress", "beforeinput", "input", "compositionstart", "compositionend"].forEach(function (type) {
    window.addEventListener(
      type,
      function (e) {
        if (!ours(e)) return;
        if (type === "input") sizeText();
        e.stopImmediatePropagation();
      },
      true,
    );
  });

  window.addEventListener(
    "keyup",
    function (e) {
      if (ours(e)) {
        e.stopImmediatePropagation();
        return;
      }
      if (e.key === "Alt") setAlt(false);
      if (e.key === "Shift" && gesture) {
        gesture.shift = false;
        scheduleRender();
      }
    },
    true,
  );

  // ───────────────────────────── scroll / viewport ─────────────────────────────

  var userScrolled = throttle(function () {
    post("userScroll", null);
  }, 250);

  window.addEventListener("wheel", userScrolled, { capture: true, passive: true });
  // Under the capture surface a wheel / trackpad would scroll the page even over a scrolling pane:
  // route it to the pane under the pointer (when that pane can move; else the page scrolls as usual).
  window.addEventListener(
    "wheel",
    function (e) {
      if (!locked || ours(e) || e.ctrlKey) return;
      var pane = scrollableAt(e.clientX, e.clientY);
      if (!pane) return;
      var k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? pane.clientHeight : 1;
      if (scrollByOn(pane, e.deltaX * k, e.deltaY * k) && e.cancelable) e.preventDefault();
    },
    { capture: true, passive: false },
  );
  window.addEventListener("touchmove", userScrolled, { capture: true, passive: true });

  function scroller() {
    return document.scrollingElement || document.documentElement;
  }

  function computeViewport() {
    var se = scroller();
    var max = se.scrollHeight - se.clientHeight;
    var ratio = max > 0 ? clamp01(se.scrollTop / max) : 0;
    var selector = "";
    var offset = 0;
    var x = Math.min(window.innerWidth / 2, 400);
    var probeEl = null;
    // The topmost content under the top edge — looking through fixed/sticky headers, whose rect never
    // moves when scrolling (a follower would apply a zero delta).
    for (var dy = 4; dy < 160 && !probeEl; dy += 12) {
      var stack = document.elementsFromPoint
        ? document.elementsFromPoint(x, dy)
        : [document.elementFromPoint(x, dy)];
      for (var i = 0; i < stack.length && !probeEl; i++) {
        var hit = stack[i];
        if (!hit || isOurs(hit) || hit === document.documentElement || hit === document.body) continue;
        if (!isPinned(hit)) probeEl = hit;
      }
    }
    // walk up to a reasonably sized block
    while (probeEl && probeEl !== document.body) {
      var r = probeEl.getBoundingClientRect();
      if (r.height >= 8 && getComputedStyle(probeEl).display !== "inline") break;
      probeEl = probeEl.parentElement;
    }
    if (probeEl && probeEl !== document.body) {
      var vb = boundedPath(probeEl);
      if (vb) {
        var rr = vb.el.getBoundingClientRect();
        selector = vb.path;
        offset = rr.height > 0 ? clamp01(-rr.top / rr.height) : 0;
      }
    }
    return { selector: selector, offset: offset, ratio: ratio };
  }

  /** el or an ancestor is position: fixed / sticky (stays put while the page scrolls). */
  function isPinned(el) {
    for (
      var cur = el;
      cur && cur.nodeType === 1 && cur !== document.documentElement;
      cur = cur.parentElement
    ) {
      var pos = getComputedStyle(cur).position;
      if (pos === "fixed" || pos === "sticky") return true;
    }
    return false;
  }

  var sendViewport = throttle(function () {
    post("viewport", computeViewport());
  }, 100);

  window.addEventListener(
    "scroll",
    function () {
      scheduleRender();
      sendViewport();
      // the page moved under a resting mouse: what it hovers may have changed
      if (lastPointer && lastPointer.kind === "mouse") hoverCheck(lastPointer.x, lastPointer.y, "mouse");
    },
    { capture: true, passive: true },
  );

  function applyViewport(vp, smooth) {
    if (!vp) return;
    var se = scroller();
    var top = null;
    var max = se.scrollHeight - se.clientHeight;
    var target = vp.selector ? query(vp.selector) : null;
    if (target && isPinned(target)) target = null; // its position says nothing about the scroll offset
    if (target) {
      var r = target.getBoundingClientRect();
      top = se.scrollTop + r.top + clamp01(vp.offset) * r.height;
      // A target that does not move with the page (e.g. inside a pinned wrapper) gives ~0 delta while
      // the leader is clearly elsewhere: use the ratio instead.
      var ratioNow = max > 0 ? se.scrollTop / max : 0;
      if (Math.abs(top - se.scrollTop) < 1 && Math.abs(ratioNow - clamp01(vp.ratio)) > 0.1) top = null;
    }
    if (top === null && typeof vp.ratio === "number") top = clamp01(vp.ratio) * max;
    if (top === null || !isFinite(top)) return;
    window.scrollTo({ top: Math.max(0, top), behavior: smooth ? "smooth" : "auto" });
  }

  function scrollToTarget(target, doFlash, id) {
    var b = targetBounds(target);
    if (!b) return;
    var se = scroller();
    var top = se.scrollTop + b.top - Math.max(60, window.innerHeight * 0.28);
    window.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
    if (doFlash) {
      setTimeout(function () {
        // the thread may have been filtered out meanwhile (e.g. the drawer closed → open threads only)
        if (!id || shownId(id)) flash(target, id);
      }, 350);
    }
  }

  // ───────────────────────────── outline ─────────────────────────────

  /**
   * The page's headings for the app's outline (`outline`), the section being read (`activeHeading`)
   * and jumping to a heading (`scrollToHeading`). Read from the live DOM: Markdown arrives as HTML, so
   * this covers both, old versions and headings made by the document's scripts. Not in thumbnail mode.
   * Headings are addressed by id (see headingId), never by position: the list can change between a
   * report and the app's answer to it.
   * Known limits: headings in shadow DOM and div-only "headings" are not found.
   */
  var HEADING_SELECTOR = "h1,h2,h3,h4,h5,h6,[role=heading][aria-level]";
  var MAX_HEADINGS = 500; // the protocol's limit
  var MAX_HEADING_TEXT = 200;
  var MAX_HEADING_ID = 2147483647; // the protocol's limit
  /** The first heading beyond `MAX_HEADINGS` (not listed): the last listed section ends there. */
  var headingsEnd = null;
  var headings = []; // heading elements, in document order
  var headingIds = new WeakMap(); // heading element → its id
  var nextHeadingId = 1;
  var outlineKey = null; // the last `outline` sent (JSON), to post only changes
  var activeHeading = -1; // the last `activeHeading` id sent (-1: none yet)
  /**
   * After `scrollToHeading`: that heading (the element) is reported while the scroll runs and until
   * the next scroll after it settled, so the outline does not flicker through the sections in between.
   * {el, settled, timer, cap}
   */
  var jump = null;
  var lastScrolled = null; // the element the last scroll event came from

  /** A heading's id: stays with the element as long as it lives (0 when the ids ran out). */
  function headingId(h) {
    var id = headingIds.get(h);
    if (!id) {
      if (nextHeadingId > MAX_HEADING_ID) return 0;
      id = nextHeadingId++;
      headingIds.set(h, id);
    }
    return id;
  }

  function headingLevel(h) {
    if (h.getAttribute("role") === "heading") {
      var n = parseInt(h.getAttribute("aria-level") || "", 10);
      if (isFinite(n)) return n < 1 ? 1 : n > 6 ? 6 : n;
    }
    var m = /^h([1-6])$/.exec(h.localName);
    return m ? Number(m[1]) : 0;
  }

  /** Rendered: has a layout box and is not hidden (visibility, content-visibility). */
  function headingShown(h) {
    if (!h.getClientRects().length) return false;
    if (typeof h.checkVisibility === "function") return h.checkVisibility({ visibilityProperty: true });
    return getComputedStyle(h).visibility !== "hidden";
  }

  /**
   * The rendered text (`innerText`: not the text of hidden descendants; empty = no heading);
   * `textContent` only where there is no `innerText` (SVG / MathML elements with role=heading).
   */
  function headingText(h) {
    var rendered = h.innerText;
    var raw = typeof rendered === "string" ? rendered : h.textContent || "";
    var t = raw.replace(/\s+/g, " ").trim();
    if (t.length > MAX_HEADING_TEXT) {
      t = t.slice(0, MAX_HEADING_TEXT);
      // do not cut a surrogate pair in half
      var last = t.charCodeAt(t.length - 1);
      if (last >= 0xd800 && last <= 0xdbff) t = t.slice(0, -1);
    }
    return t;
  }

  /** Collect the headings; post `outline` when the list changed. */
  function collectOutline() {
    if (THUMB) return;
    var found = document.querySelectorAll(HEADING_SELECTOR);
    var els = [];
    var items = [];
    headingsEnd = null;
    for (var i = 0; i < found.length; i++) {
      var h = found[i];
      if (isOurs(h) || (h.closest && h.closest("[data-sharedoc]"))) continue;
      var level = headingLevel(h);
      if (!level || !headingShown(h)) continue;
      var text = headingText(h);
      if (!text) continue;
      if (items.length >= MAX_HEADINGS) {
        headingsEnd = h;
        break;
      }
      var id = headingId(h);
      if (!id) continue;
      els.push(h);
      items.push({ id: id, level: level, text: text });
    }
    headings = els;
    // the jump's heading left the list: the jump is over
    if (jump && els.indexOf(jump.el) < 0) endJump();
    var key = JSON.stringify(items);
    if (key !== outlineKey) {
      outlineKey = key;
      post("outline", { items: items });
    }
    updateActiveHeading();
  }

  /**
   * The outline section a point of the document lies in, by document order (so it holds in
   * multi-column layouts and inner scroll containers): the id of the last heading that starts at or
   * before it; 0 before the first heading.
   */
  function sectionOf(node, offset) {
    var lo = 0;
    var hi = headings.length - 1;
    var found = -1;
    var probe = document.createRange();
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      var before;
      try {
        probe.setStart(headings[mid], 0);
        probe.collapse(true);
        before = probe.comparePoint(node, offset) >= 0;
      } catch {
        break;
      }
      if (before) {
        found = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (found < 0) return 0;
    // past the listed headings (more than MAX_HEADINGS): in a section the outline does not show
    if (found === headings.length - 1 && headingsEnd && headingsEnd.isConnected) {
      try {
        probe.setStart(headingsEnd, 0);
        probe.collapse(true);
        if (probe.comparePoint(node, offset) >= 0) return 0;
      } catch {
        /* keep the last listed section */
      }
    }
    return headingId(headings[found]);
  }

  /**
   * The section of an area (region / drawing) inside its base element: the base can be a wrapper of
   * several sections, so its start says little. The last heading inside the base whose top is at or
   * above the area's vertical centre (both in viewport px); null when there is none.
   */
  function areaSection(t) {
    var b = areaBounds(t);
    if (!b) return null;
    var cy = b.top + b.height / 2;
    var found = null;
    for (var i = 0; i < headings.length; i++) {
      var h = headings[i];
      if (!t.el.contains(h)) continue;
      if (h.getBoundingClientRect().top <= cy) found = h;
    }
    return found ? headingId(found) : null;
  }

  /** The section (heading id, 0 for none) of a resolved anchor target. */
  function targetSection(t) {
    if (!t || !headings.length) return 0;
    if (t.kind === "text") return sectionOf(t.range.startContainer, t.range.startOffset);
    if (!t.el || !t.el.isConnected) return 0;
    if (t.kind === "area") {
      var s = areaSection(t);
      if (s !== null) return s;
    }
    return sectionOf(t.el, 0);
  }

  /** How far below the top of the scrolled area a heading counts as passed (the section is being read). */
  function readingLine(height) {
    return Math.max(16, Math.min(72, height * 0.15));
  }

  /** The inner scroll pane the last scroll came from; null for the document scroller. */
  function scrollPane() {
    var s = lastScrolled;
    if (!s || !s.isConnected || s === scroller() || s === document.body) return null;
    return s;
  }

  /** Whether one of the listed headings is inside `el`. */
  function hasHeading(el) {
    for (var i = 0; i < headings.length; i++) {
      if (el.contains(headings[i])) return true;
    }
    return false;
  }

  function atScrollEnd(s) {
    var max = s.scrollHeight - s.clientHeight;
    return max > 2 && s.scrollTop >= max - 2;
  }

  /**
   * The section being read: the last heading above the reading line. At the very end of the scroll
   * range the last visible heading wins (the sections there can never reach the line). After a scroll
   * inside an inner pane both are measured in that pane's visible bounds (its rect within the
   * viewport), and only the pane's own headings count as visible.
   */
  function computeActiveHeading() {
    if (jump) return headingId(jump.el);
    var pane = scrollPane();
    var top = 0;
    var bottom = window.innerHeight;
    if (pane) {
      var pr = pane.getBoundingClientRect();
      top = Math.max(0, pr.top);
      bottom = Math.min(window.innerHeight, pr.bottom);
      if (bottom <= top) {
        pane = null;
        top = 0;
        bottom = window.innerHeight;
      }
    }
    var line = top + readingLine(bottom - top);
    var active = -1;
    var lastVisible = -1;
    for (var i = 0; i < headings.length; i++) {
      var h = headings[i];
      if (!h.isConnected) continue;
      var r = h.getBoundingClientRect();
      if (!r.width && !r.height) continue;
      if (r.top <= line) active = i;
      if (r.bottom > top && r.top < bottom && (!pane || pane.contains(h))) lastVisible = i;
    }
    if (lastVisible > active && atScrollEnd(pane || scroller())) active = lastVisible;
    // reading past the listed headings (more than MAX_HEADINGS): none of the listed sections
    if (active === headings.length - 1 && headingsEnd && headingsEnd.isConnected) {
      var er = headingsEnd.getBoundingClientRect();
      if ((er.width || er.height) && er.top <= line) active = -1;
    }
    return active < 0 ? 0 : headingId(headings[active]);
  }

  function updateActiveHeading() {
    if (THUMB) return;
    var current = computeActiveHeading();
    if (current === activeHeading) return;
    activeHeading = current;
    post("activeHeading", { id: current });
  }

  var scheduleActiveHeading = throttle(updateActiveHeading, 100);

  function endJump() {
    if (!jump) return;
    clearTimeout(jump.timer);
    clearTimeout(jump.cap);
    jump = null;
  }

  /** The jump's scroll settled: flash the heading; it stays the reported section until the next scroll. */
  function jumpSettled() {
    if (!jump || jump.settled) return;
    jump.settled = true;
    clearTimeout(jump.cap);
    var h = jump.el;
    if (h.isConnected) {
      var range = document.createRange();
      range.selectNodeContents(h);
      flash({ kind: "text", range: range }, null);
    }
  }

  /** Scroll heading `id` (of the current list; unknown ids are ignored) to the top. */
  function scrollToHeading(id) {
    if (typeof id !== "number" || id < 1) return;
    var h = null;
    for (var i = 0; i < headings.length; i++) {
      if (headingIds.get(headings[i]) === id) {
        h = headings[i];
        break;
      }
    }
    if (!h || !h.isConnected) {
      // the app highlighted that entry already: tell it again which section is being read
      activeHeading = -1;
      updateActiveHeading();
      return;
    }
    endJump();
    var reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    // `start` respects the document's own scroll-margin / scroll-padding
    h.scrollIntoView({ block: "start", behavior: reduce ? "auto" : "smooth" });
    // settled = no scroll for a moment (the first events of a smooth scroll can take a few frames)
    jump = { el: h, settled: false, timer: setTimeout(jumpSettled, 300), cap: 0 };
    jump.cap = setTimeout(jumpSettled, 2000);
    updateActiveHeading();
  }

  window.addEventListener(
    "scroll",
    function (e) {
      if (THUMB) return;
      var t = e.target;
      var pane = t && t.nodeType === 1 ? t : null;
      // an inner scroller without headings (a code block, a table) does not move the sections
      if (pane && pane !== scroller() && pane !== document.body && !hasHeading(pane)) return;
      lastScrolled = pane;
      if (jump) {
        if (jump.settled) endJump();
        else {
          clearTimeout(jump.timer);
          jump.timer = setTimeout(jumpSettled, 150);
          return;
        }
      }
      scheduleActiveHeading();
    },
    { capture: true, passive: true },
  );
  // the user takes over (wheel, touch, keys) while a jump is still scrolling
  ["wheel", "touchmove", "keydown"].forEach(function (type) {
    window.addEventListener(
      type,
      function (e) {
        if (!jump || (type === "keydown" && !SCROLL_KEYS[e.key])) return;
        endJump();
        scheduleActiveHeading();
      },
      { capture: true, passive: true },
    );
  });

  // ───────────────────────────── thumbnail mode ─────────────────────────────

  var lastThumb;
  /** Bring the first anchor to the middle of the viewport (no animation) and report its bounds. */
  /**
   * Thumbnail mode: bring the first anchor's base element into view through all its scroll
   * containers, centre the anchor in the viewport (no animation) and report where the anchor and its
   * base element are. Null when the anchor does not resolve or cannot be brought into view.
   */
  function updateThumb() {
    pauseMedia();
    var t = anchors.length ? targets.get(anchors[0].id) : null;
    var b = t ? targetBounds(t) : null;
    var baseEl = t && (t.kind === "area" || t.kind === "element") ? t.el : null;
    var panes = baseEl && baseEl.isConnected ? scrollingAncestors(baseEl) : [];
    if (b) {
      // the anchor itself (not its base element) into the middle of each pane, innermost first
      for (var i = 0; i < panes.length; i++) {
        var r = targetBounds(t);
        if (!r) break;
        var p = panes[i];
        var cb = clipBox(p);
        p.scrollTop += r.top + r.height / 2 - (cb.top + cb.height / 2);
        p.scrollLeft += r.left + r.width / 2 - (cb.left + cb.width / 2);
      }
      b = targetBounds(t);
    }
    if (b) {
      var se = scroller();
      var top = se.scrollTop + b.top + b.height / 2 - window.innerHeight / 2;
      var left = se.scrollLeft + b.left + b.width / 2 - window.innerWidth / 2;
      window.scrollTo({ top: Math.max(0, top), left: Math.max(0, left), behavior: "instant" });
      b = targetBounds(t);
    }
    // usable bounds: what is visible of the anchor through its panes and the viewport
    var vis = b ? { l: b.left, t: b.top, r: b.right, b: b.bottom } : null;
    for (var j = 0; vis && j < panes.length; j++) vis = intersectBox(vis, clipBox(panes[j]));
    if (vis)
      vis = intersectBox(vis, { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight });
    var baseRect = vis && baseEl && baseEl.isConnected ? baseEl.getBoundingClientRect() : null;
    var data = {
      rect: vis ? { x: vis.l, y: vis.t, w: vis.r - vis.l, h: vis.b - vis.t } : null,
      base: baseRect ? rectData(baseRect) : null,
    };
    if (!data.rect) data.base = null;
    var key = JSON.stringify(data);
    if (key === lastThumb) return;
    lastThumb = key;
    post("thumb", data);
  }

  /**
   * `CONFIG.capture`: a picture of the area around `d.anchor` (a region or drawing anchor),
   * answered with `captured` (the request's `id` echoed; the bytes as a transferred ArrayBuffer).
   * `base` is where the anchor's base element is in the picture, in picture px.
   */
  function runCapture(d) {
    var id = typeof d.id === "string" ? d.id.slice(0, 100) : "";
    var t = resolveAnchor(d.anchor, false);
    var b = t && t.kind === "area" ? targetBounds(t) : null;
    if (!b) return post("captured", { id: id, ok: false, error: "anchor" });
    var se = scroller();
    var page = { x: -se.scrollLeft, y: -se.scrollTop, w: se.scrollWidth, h: se.scrollHeight };
    var mark = { x: b.left, y: b.top, w: b.width, h: b.height };
    var crop = CP.cropFor(mark, window.innerWidth, window.innerHeight, page);
    var scale = CP.scaleFor(crop, window.devicePixelRatio || 1);
    var baseRect = t.el.getBoundingClientRect();
    CP.capture(
      {
        win: window,
        doc: document,
        crop: crop,
        mark: mark,
        scale: scale,
        isOurs: isOurs,
        recorder: captureRecorder,
        sourceShadow: CONFIG.captureSourceShadow === true,
      },
      function (res) {
        res.id = id;
        res.crop = crop;
        res.mark = { x: mark.x - crop.x, y: mark.y - crop.y, w: mark.w, h: mark.h };
        res.scale = scale;
        res.base = {
          x: (baseRect.left - crop.x) * scale,
          y: (baseRect.top - crop.y) * scale,
          w: baseRect.width * scale,
          h: baseRect.height * scale,
        };
        post("captured", res, res.bytes ? [res.bytes] : undefined);
      },
    );
  }

  /** The scrolling ancestors of `el` inside the document (innermost first; not the window). */
  function scrollingAncestors(el) {
    var out = [];
    var root = document.scrollingElement || document.documentElement;
    for (var p = el.parentElement; p && p !== root && p !== document.body; p = p.parentElement) {
      if (p.scrollHeight <= p.clientHeight + 1 && p.scrollWidth <= p.clientWidth + 1) continue;
      var st = getComputedStyle(p);
      if (!/(auto|scroll|overlay|hidden)/.test(st.overflowY + " " + st.overflowX)) continue;
      out.push(p);
    }
    return out;
  }

  /** The box a scrolling element clips its content to (inside its borders), in viewport px. */
  function clipBox(p) {
    var r = p.getBoundingClientRect();
    var left = r.left + p.clientLeft;
    var top = r.top + p.clientTop;
    return {
      left: left,
      top: top,
      right: left + p.clientWidth,
      bottom: top + p.clientHeight,
      width: p.clientWidth,
      height: p.clientHeight,
    };
  }

  /** {l,t,r,b} ∩ a box with left/top/right/bottom; null when they do not overlap. */
  function intersectBox(v, c) {
    var o = {
      l: Math.max(v.l, c.left),
      t: Math.max(v.t, c.top),
      r: Math.min(v.r, c.right),
      b: Math.min(v.b, c.bottom),
    };
    return o.r - o.l > 0.5 && o.b - o.t > 0.5 ? o : null;
  }

  var scheduleThumb = debounce(updateThumb, 120);

  /** A miniature never plays anything. */
  function pauseMedia() {
    var media = document.querySelectorAll("audio, video");
    for (var i = 0; i < media.length; i++) {
      var m = media[i];
      try {
        m.autoplay = false;
        m.muted = true;
        if (!m.paused) m.pause();
      } catch {
        /* ignore */
      }
    }
  }

  // ───────────────────────────── tools ─────────────────────────────

  function updateToolClasses() {
    var cl = document.documentElement.classList;
    var t = tool.tool;
    var text = t === "draw" && tool.shape === "text";
    cl.toggle("sd-picking", picking());
    cl.toggle("sd-tool", !!GESTURE_TOOLS[t]);
    cl.toggle("sd-tool-region", t === "region");
    cl.toggle("sd-tool-draw", t === "draw" && !text);
    cl.toggle("sd-tool-text", text);
    cl.toggle("sd-tool-erase", t === "erase");
    // holding Alt makes the frame Select for the time being: the surface steps aside
    setLock(!THUMB && !!GESTURE_TOOLS[t] && !picking());
  }

  /**
   * The scroll lock of the drawing tools: the capture surface (the lock), with the layered
   * `touch-action: none` on every element (`html.sd-lock`) as a backup. The document's own inline
   * styles are never touched (an inline !important there still loses to the surface on top).
   */
  function setLock(on) {
    if (on === locked) return;
    locked = on;
    document.documentElement.classList.toggle("sd-lock", on);
    if (surface) surface.setAttribute("style", SURFACE_STYLE + (on ? "" : "display:none!important;"));
    if (on) {
      // iPadOS Scribble writes into a focused field: a document field keeps no focus under the tools
      var a = document.activeElement;
      if (a && a !== document.body && !isOurs(a) && editable(a) && a.blur) a.blur();
    } else stopPan();
  }

  /** `setTool` (ToolState in protocol.ts). */
  function applyTool(d) {
    var next = {
      tool: TOOL_NAMES[d.tool] === 1 ? d.tool : "pointer",
      shape: SHAPE_NAMES[d.shape] === 1 ? d.shape : "path",
      color: COLOR_NAMES[d.color] === 1 ? d.color : "red",
      size: d.size === 1 || d.size === 3 ? d.size : 2,
      penDraws: d.penDraws !== false,
      // the app saw a stylus in this workspace (e.g. on another page): as if this frame had
      penSeen: d.penSeen === true,
      // the sketch is being posted: every change to it is refused (`ToolState.locked`)
      locked: d.locked === true,
    };
    awaitingDraw = 0;
    if (next.locked && gesture && gesture.action !== "region") cancelGesture();
    if (next.locked && textInput) cancelText();
    if (gesture && (next.tool !== tool.tool || next.shape !== tool.shape)) cancelGesture();
    if (textInput && !(next.tool === "draw" && next.shape === "text")) commitText();
    tool = next;
    pickMode = next.tool === "select";
    updateToolClasses();
    if (!picking()) {
      hoverPickEl = null;
      renderPick();
      post("pickHover", null);
    }
    if (picking() || GESTURE_TOOLS[next.tool]) {
      // no text selection while a tool is active
      if (currentSel) {
        currentSel = null;
        reportSelection(true);
      }
      var s = window.getSelection();
      if (s && !s.isCollapsed) s.removeAllRanges();
    }
  }

  // ───────────────────────────── messages from parent ─────────────────────────────

  window.addEventListener("message", function (e) {
    if (e.source !== parentWin) return;
    var msg = e.data;
    if (!msg || typeof msg !== "object" || msg.__sd !== TOKEN) return;
    var d = msg.data || {};
    switch (msg.type) {
      case "setAnchors":
        anchors = Array.isArray(d.anchors) ? d.anchors : [];
        if (THUMB) lastThumb = undefined; // answer every setAnchors (the app may have reloaded us)
        show = d.show === "resolved" || d.show === "all" ? d.show : "open";
        resolveAll();
        // drop what belongs to threads that are no longer highlighted
        if (lastHoverId && !shownId(lastHoverId)) setHover(null);
        if (flashId && !shownId(flashId)) clearFlash();
        break;
      case "setActive":
        activeId = typeof d.id === "string" ? d.id : null;
        applyHighlights();
        scheduleRender();
        break;
      case "setPending":
        pendingAnchor = d.anchor || null;
        pendingTarget = resolvePending();
        applyHighlights();
        scheduleRender();
        break;
      case "scrollTo": {
        var t = d.id ? targets.get(d.id) : d.anchor ? resolveAnchor(d.anchor) : null;
        if (t) scrollToTarget(t, d.flash !== false, d.id ? d.id : null);
        break;
      }
      case "setTool":
        applyTool(d);
        break;
      case "drawCommand":
        if (d.cmd === "undo") undo();
        else if (d.cmd === "redo") redo();
        else if (d.cmd === "clear") clearDraft();
        break;
      case "setDraft":
        // echoed in `restored` so the app can tell which request a reply answers
        draftRequest = typeof d.id === "string" ? d.id.slice(0, 100) : undefined;
        loadDraft(d.anchor);
        break;
      case "setPeers":
        peers = Array.isArray(d.peers) ? d.peers.slice(0, 32) : [];
        peerTargets = new Map();
        for (var i = 0; i < peers.length; i++) {
          if (peers[i].selection) {
            var pt = resolveAnchor(peers[i].selection, true);
            if (pt) peerTargets.set(peers[i].connId, pt);
          }
        }
        updatePeerStyle();
        applyHighlights();
        scheduleRender();
        break;
      case "applyViewport":
        applyViewport(d.viewport, !!d.smooth);
        break;
      case "clearSelection": {
        var sel = window.getSelection();
        if (sel) sel.removeAllRanges();
        currentSel = null;
        reportSelection(true);
        break;
      }
      case "scrollToHash":
        if (typeof d.hash === "string") scrollToHash(d.hash);
        break;
      case "requestViewport":
        post("viewport", computeViewport());
        break;
      case "capture":
        if (CP) runCapture(d);
        break;
      case "scrollToHeading":
        scrollToHeading(d.id);
        break;
    }
  });

  // ───────────────────────────── DOM changes ─────────────────────────────

  /**
   * Re-resolve after DOM changes: debounced (250 ms), but never postponed by more than 1 s — in a
   * document that keeps changing (a clock, a ticker) highlights would otherwise never be repaired.
   */
  var reresolveTimer = null;
  var reresolveSince = 0;
  function reresolve() {
    var now = Date.now();
    if (reresolveTimer) clearTimeout(reresolveTimer);
    else reresolveSince = now;
    reresolveTimer = setTimeout(
      function () {
        reresolveTimer = null;
        resolveAll();
      },
      Math.min(250, Math.max(0, reresolveSince + 1000 - now)),
    );
  }
  var lastHeight = 0;
  function reportHeight() {
    var h = scroller().scrollHeight;
    if (h !== lastHeight) {
      lastHeight = h;
      post("height", { height: h });
    }
  }
  var onResize = debounce(function () {
    resolveAll();
    reportHeight();
  }, 150);

  function start() {
    ensureLayer();
    var mo = new MutationObserver(function (records) {
      for (var i = 0; i < records.length; i++) {
        var t = records[i].target;
        if (!isOurs(t) && !(t.nodeType === 1 && t.closest && t.closest("[data-sharedoc]"))) {
          index = null;
          reresolve();
          // the document may have changed or removed our selected text (no selectionchange then)
          if (currentSel) recheckSelection();
          return;
        }
      }
    });
    if (document.body)
      mo.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
        // what makes an element an outline heading or hides it (not class / style: documents that
        // animate through them would re-resolve all the time)
        attributes: true,
        attributeFilter: ["aria-level", "role", "hidden"],
      });
    // keep our layer attached even if the document rewrites itself
    new MutationObserver(function () {
      if ((host && !host.isConnected) || (surface && !surface.isConnected)) ensureLayer();
    }).observe(document.documentElement, { childList: true });
    if (typeof ResizeObserver === "function") {
      var ro = new ResizeObserver(function () {
        scheduleRender();
        onResize();
      });
      ro.observe(document.documentElement);
      if (document.body) ro.observe(document.body);
    }
    window.addEventListener("resize", function () {
      scheduleRender();
      onResize();
    });
    reportHeight();
    collectOutline();
    post("ready", {
      title: (document.title || "").slice(0, 500),
      height: scroller().scrollHeight,
      highlights: hasHighlights,
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
  // fonts/images can shift layout after load
  window.addEventListener("load", function () {
    resolveAll();
    reportHeight();
  });
  if (THUMB) {
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(scheduleThumb);
    // a new document instance announces itself again once fully loaded (the app re-handshakes on
    // every load of the frame; see the miniature in the app)
    window.addEventListener("load", function () {
      // after the app has seen the iframe's own `load` event (which ends the previous handshake)
      setTimeout(function () {
        post("ready", {
          title: (document.title || "").slice(0, 500),
          height: scroller().scrollHeight,
          highlights: hasHighlights,
        });
      }, 150);
    });
    // scrolling or reflow inside the miniature moves the anchor: report again (debounced)
    window.addEventListener("scroll", scheduleThumb, { capture: true, passive: true });
    // media that starts later (autoplay, scripts) is stopped too
    document.addEventListener("play", pauseMedia, true);
  }
})();
