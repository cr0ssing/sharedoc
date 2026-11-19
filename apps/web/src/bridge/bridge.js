/*
 * sharedoc bridge — injected into the sandboxed document iframe (srcdoc, opaque origin).
 *
 * Self-contained: no imports, no globals besides one closure. It talks to the viewer app only via
 * postMessage, tagging every message with a per-load random channel token. The parent treats all
 * data from here as untrusted. The CONFIG placeholder below is replaced with a JSON object at injection time.
 *
 * Responsibilities: text selection → TextAnchor, element picking → ElementAnchor, CSS-path
 * selectors, resolving + highlighting comment anchors, cursor / viewport sharing, remote peers'
 * cursors + selections, follow mode, link interception.
 */
(function () {
  "use strict";

  var CONFIG = "__SD_CONFIG__";
  var TOKEN = CONFIG.token;
  var parentWin = window.parent;
  if (!parentWin || parentWin === window) return;
  var postToParent = parentWin.postMessage.bind(parentWin);

  function post(type, data) {
    try {
      postToParent({ __sd: TOKEN, type: type, data: data === undefined ? null : data }, "*");
    } catch {
      /* ignore */
    }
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

  function isWs(c) {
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

  /** Same as shared normalizeText(): whitespace runs → one space, trimmed. */
  function normalize(s) {
    return String(s).replace(/\s+/g, " ").trim();
  }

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

  var SKIP_TAGS = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1 };
  var index = null; // { text, nodes, nodeStart, mapNode, mapOff, nodeIdx: Map }

  function getIndex() {
    if (index) return index;
    var body = document.body;
    var nodes = [];
    var nodeStart = [];
    var mapNode = [];
    var mapOff = [];
    var out = [];
    if (body) {
      var walker = document.createTreeWalker(body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
        acceptNode: function (n) {
          if (n.nodeType === 1)
            return SKIP_TAGS[n.nodeName] || isOurs(n) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
          return NodeFilter.FILTER_ACCEPT;
        },
      });
      var pendNode = -1;
      var pendOff = 0;
      var t;
      while ((t = walker.nextNode())) {
        var k = nodes.length;
        nodes.push(t);
        nodeStart.push(out.length);
        var data = t.data;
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
      }
    }
    var nodeIdx = new Map();
    for (var j = 0; j < nodes.length; j++) nodeIdx.set(nodes[j], j);
    index = {
      text: out.join(""),
      nodes: nodes,
      nodeStart: nodeStart,
      mapNode: mapNode,
      mapOff: mapOff,
      nodeIdx: nodeIdx,
    };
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

  function commonSuffixLen(a, b) {
    var n = 0;
    while (n < a.length && n < b.length && a.charCodeAt(a.length - 1 - n) === b.charCodeAt(b.length - 1 - n))
      n++;
    return n;
  }
  function commonPrefixLen(a, b) {
    var n = 0;
    while (n < a.length && n < b.length && a.charCodeAt(n) === b.charCodeAt(n)) n++;
    return n;
  }

  function resolveText(anchor) {
    var idx = getIndex();
    var exact = normalize(anchor.exact || "");
    if (!exact) return null;
    var text = idx.text;
    var hint = anchor.selector ? query(anchor.selector) : null;
    var best = -1;
    var bestScore = -1;
    var count = 0;
    var from = 0;
    while (count < 2000) {
      var at = text.indexOf(exact, from);
      if (at < 0) break;
      count++;
      var score = 0;
      if (anchor.prefix)
        score += commonSuffixLen(text.slice(Math.max(0, at - anchor.prefix.length), at), anchor.prefix);
      if (anchor.suffix)
        score += commonPrefixLen(
          text.slice(at + exact.length, at + exact.length + anchor.suffix.length),
          anchor.suffix,
        );
      if (hint) {
        var node = idx.nodes[idx.mapNode[at]];
        if (node && hint.contains(node)) score += 8;
      }
      if (score > bestScore) {
        bestScore = score;
        best = at;
      }
      from = at + 1;
    }
    if (best < 0) return null;
    return rangeFromIndex(idx, best, best + exact.length);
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
    var txt = normalize(el.textContent || "").slice(0, 120);
    var a = { type: "element", page: CONFIG.page, selector: sel, tag: el.localName.slice(0, 40) };
    if (txt) a.text = txt;
    return a;
  }

  function resolveAnchor(anchor) {
    if (!anchor || typeof anchor !== "object") return null;
    if (anchor.type === "text") {
      var r = resolveText(anchor);
      return r ? { kind: "text", range: r } : null;
    }
    if (anchor.type === "element") {
      var el = query(anchor.selector);
      return el ? { kind: "element", el: el } : null;
    }
    return null;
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
    if (!target.el.isConnected) return [];
    return [target.el.getBoundingClientRect()];
  }

  function targetBounds(target) {
    if (!target) return null;
    if (target.kind === "text") return target.range.getBoundingClientRect();
    return target.el.isConnected ? target.el.getBoundingClientRect() : null;
  }

  function rectData(r) {
    return r ? { x: r.left, y: r.top, w: r.width, h: r.height } : null;
  }

  // ───────────────────────────── overlay layer ─────────────────────────────

  var host = null;
  var shadow = null;
  var layer = {};
  var docStyle = null;
  var peerStyle = null;

  var LAYER_CSS =
    ":host{all:initial}" +
    "*{box-sizing:border-box}" +
    ".root{position:fixed;inset:0;pointer-events:none;overflow:hidden;z-index:2147483647;font:500 11px/1.2 ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif}" +
    ".mark{position:fixed;border-radius:3px;pointer-events:none}" +
    ".mark.text{background:rgba(250,204,21,.32);mix-blend-mode:multiply}" +
    ".mark.text.active{background:rgba(245,158,11,.5)}" +
    ".mark.text.resolved{background:rgba(148,163,184,.25)}" +
    ".mark.text.pending{background:rgba(99,102,241,.28)}" +
    ".mark.el{outline:2px dashed rgba(234,179,8,.9);outline-offset:2px;border-radius:4px}" +
    ".mark.el.active{outline:2px solid rgba(245,158,11,1);background:rgba(245,158,11,.08)}" +
    ".mark.el.resolved{outline:1px dashed rgba(148,163,184,.8)}" +
    ".mark.el.pending{outline:2px solid rgba(99,102,241,.95);background:rgba(99,102,241,.06)}" +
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

  var DOC_CSS =
    "::highlight(sd-c){background-color:rgba(250,204,21,.34);color:inherit}" +
    "::highlight(sd-c-active){background-color:rgba(245,158,11,.55);color:inherit;text-decoration:underline 2px rgba(217,119,6,.9);text-underline-offset:3px}" +
    "::highlight(sd-c-resolved){background-color:rgba(148,163,184,.28);color:inherit}" +
    "::highlight(sd-pending){background-color:rgba(99,102,241,.3);color:inherit}" +
    "html.sd-picking,html.sd-picking *{cursor:crosshair!important}" +
    "html.sd-picking ::selection{background:transparent}";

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
      ["marks", "peers", "pick", "flash"].forEach(function (k) {
        var d = document.createElement("div");
        root.appendChild(d);
        layer[k] = d;
      });
    }
    if (!host.isConnected) document.documentElement.appendChild(host);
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

  // ───────────────────────────── state ─────────────────────────────

  var anchors = []; // [{id, anchor, resolved:boolean}]
  var showResolved = false;
  var activeId = null;
  var pendingAnchor = null;
  var targets = new Map(); // id -> target
  var pendingTarget = null;
  var peers = []; // [{connId,name,color,cursor,selection}]
  var peerTargets = new Map(); // connId -> target (selection)
  var peerNodes = new Map(); // connId -> {cursor}
  var pickMode = false;
  var altHeld = false;
  var hoverPickEl = null;
  var lastHoverId = null;
  var mouseDown = false;
  var currentSel = null; // {anchor, range}

  function picking() {
    return pickMode || altHeld;
  }

  // ───────────────────────────── resolve & highlight ─────────────────────────────

  function resolveAll() {
    index = null;
    targets = new Map();
    var results = [];
    var scrollY = window.scrollY || 0;
    for (var i = 0; i < anchors.length; i++) {
      var a = anchors[i];
      var t = resolveAnchor(a.anchor);
      if (t) {
        targets.set(a.id, t);
        var b = targetBounds(t);
        results.push({ id: a.id, ok: true, top: b ? b.top + scrollY : 0 });
      } else {
        results.push({ id: a.id, ok: false, top: 0 });
      }
    }
    pendingTarget = pendingAnchor ? resolveAnchor(pendingAnchor) : null;
    peerTargets = new Map();
    for (var j = 0; j < peers.length; j++) {
      var p = peers[j];
      if (p.selection) {
        var pt = resolveAnchor(p.selection);
        if (pt) peerTargets.set(p.connId, pt);
      }
    }
    post("anchors", { results: results });
    applyHighlights();
    scheduleRender();
  }

  function visible(a) {
    return !a.resolved || showResolved;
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
    var marks = document.createDocumentFragment();
    var vh = window.innerHeight;
    var vw = window.innerWidth;
    function onScreen(r) {
      return r.bottom > -50 && r.top < vh + 50 && r.right > -50 && r.left < vw + 50;
    }
    for (var i = 0; i < anchors.length; i++) {
      var a = anchors[i];
      var t = targets.get(a.id);
      if (!t || !visible(a)) continue;
      var state = a.id === activeId ? " active" : a.resolved ? " resolved" : "";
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
      } else {
        var r = t.el.isConnected ? t.el.getBoundingClientRect() : null;
        if (!r || !onScreen(r)) continue;
        var o = el("div", "mark el" + state);
        place(o, r);
        marks.appendChild(o);
        var pin = el("div", "pin" + state);
        pin.innerHTML = PIN_SVG;
        pin.style.cssText = "left:" + Math.min(vw - 12, r.right) + "px;top:" + Math.max(12, r.top) + "px";
        pin.setAttribute("data-id", a.id);
        pin.addEventListener("click", onPinClick);
        pin.addEventListener("mouseenter", onPinEnter);
        pin.addEventListener("mouseleave", onPinLeave);
        marks.appendChild(pin);
      }
    }
    if (pendingTarget) {
      if (pendingTarget.kind === "element") {
        var pr = targetBounds(pendingTarget);
        if (pr) {
          var po = el("div", "mark el pending");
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
    renderPeers();
    renderPick();
    if (currentSel) reportSelection(false);
  }

  function onPinClick(e) {
    e.preventDefault();
    e.stopPropagation();
    var id = e.currentTarget.getAttribute("data-id");
    if (id) post("focusThread", { id: id });
  }
  function onPinEnter(e) {
    var id = e.currentTarget.getAttribute("data-id");
    setHover(id);
  }
  function onPinLeave() {
    setHover(null);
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
        if (t.kind === "element") {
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
            (first.top - (t.kind === "element" ? 3 : 0)) +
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

  function flash(target) {
    var rects = targetRects(target);
    ensureLayer();
    for (var i = 0; i < rects.length && i < 40; i++) {
      var f = el("div", "flash");
      place(f, rects[i]);
      layer.flash.appendChild(f);
    }
    setTimeout(function () {
      layer.flash.replaceChildren();
    }, 1500);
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

  function hitTest(x, y) {
    var best = null;
    for (var i = anchors.length - 1; i >= 0; i--) {
      var a = anchors[i];
      if (!visible(a)) continue;
      var t = targets.get(a.id);
      if (!t || t.kind !== "text") continue;
      var rs = targetRects(t);
      for (var j = 0; j < rs.length; j++) {
        var r = rs[j];
        if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
          if (a.id === activeId) return a.id;
          if (!best) best = a.id;
        }
      }
    }
    return best;
  }

  function setHover(id) {
    if (id === lastHoverId) return;
    lastHoverId = id;
    post("hoverThread", { id: id });
  }

  var hoverCheck = throttle(function (x, y) {
    if (picking()) return;
    setHover(hitTest(x, y));
  }, 60);

  window.addEventListener(
    "mousemove",
    function (e) {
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
        hoverCheck(e.clientX, e.clientY);
      }
    },
    true,
  );

  document.addEventListener("mouseleave", function () {
    sendCursor(null);
  });
  window.addEventListener("blur", function () {
    mouseDown = false;
    if (altHeld) setAlt(false);
  });

  function blockWhilePicking(e) {
    if (!picking()) return;
    if (e.target && isOurs(e.target)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }
  [
    "mousedown",
    "mouseup",
    "pointerdown",
    "pointerup",
    "dblclick",
    "auxclick",
    "contextmenu",
    "submit",
    "touchstart",
  ].forEach(function (type) {
    window.addEventListener(type, blockWhilePicking, { capture: true, passive: false });
  });

  window.addEventListener(
    "mousedown",
    function (e) {
      if (picking()) return;
      mouseDown = true;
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
    function () {
      if (!mouseDown) return;
      mouseDown = false;
      setTimeout(updateSelection, 0);
    },
    true,
  );

  window.addEventListener(
    "click",
    function (e) {
      if (picking()) {
        e.preventDefault();
        e.stopImmediatePropagation();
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
      var id = hitTest(e.clientX, e.clientY);
      if (id) post("focusThread", { id: id });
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
    document.documentElement.classList.toggle("sd-picking", picking());
    if (!picking()) {
      hoverPickEl = null;
      renderPick();
      post("pickHover", null);
    }
    post("altPick", { on: on });
  }

  window.addEventListener(
    "keydown",
    function (e) {
      if (e.key === "Alt" && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        if (CONFIG.canPick) setAlt(true);
        return;
      }
      if (e.key === "Escape") {
        post("escape", null);
        return;
      }
      var tag = e.target && e.target.nodeName;
      if (tag === "INPUT" || tag === "TEXTAREA" || (e.target && e.target.isContentEditable)) return;
      if (SCROLL_KEYS[e.key]) userScrolled();
    },
    true,
  );
  window.addEventListener(
    "keyup",
    function (e) {
      if (e.key === "Alt") setAlt(false);
    },
    true,
  );

  // ───────────────────────────── scroll / viewport ─────────────────────────────

  var userScrolled = throttle(function () {
    post("userScroll", null);
  }, 250);

  window.addEventListener("wheel", userScrolled, { capture: true, passive: true });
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
    for (var dy = 4; dy < 80 && !probeEl; dy += 12) {
      var hit = document.elementFromPoint(x, dy);
      if (hit && !isOurs(hit) && hit !== document.documentElement && hit !== document.body) probeEl = hit;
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

  var sendViewport = throttle(function () {
    post("viewport", computeViewport());
  }, 100);

  window.addEventListener(
    "scroll",
    function () {
      scheduleRender();
      sendViewport();
    },
    { capture: true, passive: true },
  );

  function applyViewport(vp, smooth) {
    if (!vp) return;
    var se = scroller();
    var top = null;
    var target = vp.selector ? query(vp.selector) : null;
    if (target) {
      var r = target.getBoundingClientRect();
      top = se.scrollTop + r.top + clamp01(vp.offset) * r.height;
    } else if (typeof vp.ratio === "number") {
      top = clamp01(vp.ratio) * (se.scrollHeight - se.clientHeight);
    }
    if (top === null || !isFinite(top)) return;
    window.scrollTo({ top: Math.max(0, top), behavior: smooth ? "smooth" : "auto" });
  }

  function scrollToTarget(target, doFlash) {
    var b = targetBounds(target);
    if (!b) return;
    var se = scroller();
    var top = se.scrollTop + b.top - Math.max(60, window.innerHeight * 0.28);
    window.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
    if (doFlash) {
      setTimeout(function () {
        flash(target);
      }, 350);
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
        showResolved = !!d.showResolved;
        resolveAll();
        break;
      case "setActive":
        activeId = typeof d.id === "string" ? d.id : null;
        applyHighlights();
        scheduleRender();
        break;
      case "setPending":
        pendingAnchor = d.anchor || null;
        pendingTarget = pendingAnchor ? resolveAnchor(pendingAnchor) : null;
        applyHighlights();
        scheduleRender();
        break;
      case "scrollTo": {
        var t = d.id ? targets.get(d.id) : d.anchor ? resolveAnchor(d.anchor) : null;
        if (t) scrollToTarget(t, d.flash !== false);
        break;
      }
      case "setPickMode":
        pickMode = !!d.on;
        document.documentElement.classList.toggle("sd-picking", picking());
        if (!picking()) {
          hoverPickEl = null;
          renderPick();
        } else {
          currentSel = null;
          var s = window.getSelection();
          if (s) s.removeAllRanges();
        }
        break;
      case "setPeers":
        peers = Array.isArray(d.peers) ? d.peers.slice(0, 32) : [];
        peerTargets = new Map();
        for (var i = 0; i < peers.length; i++) {
          if (peers[i].selection) {
            var pt = resolveAnchor(peers[i].selection);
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
    }
  });

  // ───────────────────────────── DOM changes ─────────────────────────────

  var reresolve = debounce(resolveAll, 250);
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
          return;
        }
      }
    });
    if (document.body) mo.observe(document.body, { childList: true, subtree: true, characterData: true });
    // keep our layer attached even if the document rewrites itself
    new MutationObserver(function () {
      if (host && !host.isConnected) ensureLayer();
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
    post("ready", {
      title: (document.title || "").slice(0, 500),
      height: scroller().scrollHeight,
      highlights: hasHighlights,
    });
    if (location.hash && location.hash.length > 1) scrollToHash(location.hash.slice(1));
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
  // fonts/images can shift layout after load
  window.addEventListener("load", function () {
    resolveAll();
    reportHeight();
  });
})();
