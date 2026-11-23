/*
 * A picture of an area of the document, reconstructed inside the document frame: the picture stored
 * with a region or drawing comment (docs/concept-snapshot-previews.md, source "S1"; measured in
 * docs/spike-snapshot-capture.md). The bridge carries it only in frames that can be commented on
 * (`BridgeConfig.capture`). Everything it sends is untrusted for the app (the document's scripts share
 * this realm).
 *
 * How: walk the rendered tree (flat tree: shadow roots the bridge can identify, slots), and write
 * every box and every line of text as an absolutely positioned element at the place the live page
 * reports (`getBoundingClientRect`, `Range.getClientRects`), with its paint properties inlined.
 * Nothing is laid out a second time: a fallback font changes glyph shapes, not positions. The
 * result is a string (never a live DOM: no custom element is upgraded, no callback runs), wrapped
 * in SVG <foreignObject>, loaded as a `data:` image, drawn to a canvas and exported as JPEG.
 *
 * Plain ES5 and only `export function` declarations (see `inlineModule` in frame-html.ts).
 */

var XHTML = "http://www.w3.org/1999/xhtml";
/** The walk yields to the event loop after this long (input stays responsive). */
var SLICE_MS = 8;
var MAX_VISITED = 40000;
var MAX_EMITTED = 6000;
var MAX_SVG_NODES = 3000;
/** Embedded `data:` fonts are copied up to this many characters of CSS. */
var MAX_FONT_CSS = 2000000;
var IMAGE_WAIT_MS = 1500;
/** Longest wait for web fonts that are still loading when a capture starts. */
var FONT_WAIT_MS = 1500;
/** Non-reproducible parts may cover at most this share of the crop (and never the mark). */
var MAX_SHARE = 0.25;
var MAX_BYTES = 300 * 1024;

var SKIP = {
  script: 1,
  style: 1,
  link: 1,
  meta: 1,
  head: 1,
  title: 1,
  template: 1,
  noscript: 1,
  base: 1,
  br: 1,
  wbr: 1,
  option: 1,
  optgroup: 1,
  datalist: 1,
  source: 1,
  track: 1,
  area: 1,
  map: 1,
  param: 1,
  col: 1,
  colgroup: 1,
};
var BASE_CSS =
  ".r{position:relative;overflow:hidden;margin:0;padding:0;font:16px sans-serif;line-height:normal;text-align:left}" +
  ".b{position:absolute;box-sizing:border-box;margin:0;padding:0;border:0 solid transparent}" +
  ".t{position:absolute;display:block;white-space:pre;margin:0;padding:0;text-align:left}" +
  ".w{position:absolute;left:0;top:0;width:0;height:0}" +
  ".i{position:absolute;display:block;max-width:none;max-height:none;margin:0;padding:0;border:0}" +
  ".p{position:absolute;box-sizing:border-box;background:repeating-linear-gradient(45deg,#e5e7eb 0,#e5e7eb 8px,#f3f4f6 8px,#f3f4f6 16px);border:1px solid #d1d5db}";
var SVG_PROPS = [
  "fill",
  "fill-opacity",
  "fill-rule",
  "stroke",
  "stroke-width",
  "stroke-opacity",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-miterlimit",
  "opacity",
  "color",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "text-anchor",
  "dominant-baseline",
  "letter-spacing",
  "visibility",
  "stop-color",
  "stop-opacity",
  "paint-order",
  "clip-rule",
];

function now() {
  return typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
}
function num(v) {
  var n = parseFloat(v);
  return isFinite(n) ? n : 0;
}
function r2(n) {
  return Math.round(n * 100) / 100;
}
function px(n) {
  return r2(n) + "px";
}
function clean(s) {
  return (
    String(s)
      // eslint-disable-next-line no-control-regex -- characters XML does not allow
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "")
      .replace(/([\uD800-\uDBFF][\uDC00-\uDFFF])|[\uD800-\uDFFF]/g, function (m, pair) {
        return pair || "�";
      })
  );
}
function escText(s) {
  return clean(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function escAttr(s) {
  return escText(s).replace(/"/g, "&quot;");
}
function transparent(c) {
  return (
    !c ||
    c === "transparent" ||
    /^rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*0(\.0+)?\s*\)$/.test(c) ||
    /\/\s*0(\.0+)?%?\s*\)$/.test(c)
  );
}
function hit(r, c) {
  return r.right > c.x && r.left < c.x + c.w && r.bottom > c.y && r.top < c.y + c.h;
}
function clampN(n, lo, hi) {
  return n < lo ? lo : n > hi ? hi : n;
}

/**
 * The crop for an anchor whose bounds are `mark` (viewport px): what is visible of it, grown by
 * 25 % + 24 px per side, at least 320×120 and at most 1200×800, kept inside the page where the page
 * is large enough. `page` is the scrollable area in viewport coordinates.
 */
export function cropFor(mark, vw, vh, page) {
  var l = Math.max(mark.x, 0);
  var t = Math.max(mark.y, 0);
  var r = Math.min(mark.x + mark.w, vw);
  var b = Math.min(mark.y + mark.h, vh);
  if (r - l < 1 || b - t < 1) {
    // nothing of it is in the viewport: take it where it is
    l = mark.x;
    t = mark.y;
    r = mark.x + mark.w;
    b = mark.y + mark.h;
  }
  var w = clampN(Math.round((r - l) * 1.5 + 48), 320, 1200);
  var h = clampN(Math.round((b - t) * 1.5 + 48), 120, 800);
  if (page) {
    // no wider or taller than the page itself (down to the minimum size)
    w = Math.min(w, Math.max(320, Math.round(page.w)));
    h = Math.min(h, Math.max(120, Math.round(page.h)));
  }
  var x = (l + r) / 2 - w / 2;
  var y = (t + b) / 2 - h / 2;
  if (page) {
    x = page.w >= w ? clampN(x, page.x, page.x + page.w - w) : page.x + (page.w - w) / 2;
    y = page.h >= h ? clampN(y, page.y, page.y + page.h - h) : page.y;
  }
  return { x: Math.round(x), y: Math.round(y), w: w, h: h };
}

/** Output px per CSS px: the device's ratio, at most 2, and so that the longest side stays ≤ 1600 px. */
export function scaleFor(crop, dpr) {
  var s = Math.min(dpr > 0 ? dpr : 1, 2);
  var longest = Math.max(crop.w, crop.h);
  if (longest * s > 1600) s = 1600 / longest;
  return s;
}

/**
 * Runs before every document script (the bridge is the first script of the page). Records closed
 * shadow roots made through `attachShadow`, and notes what makes a document an unsupported class:
 * shadow content that can arise without a call seen here (see the concept, §3 step 2).
 */
export function installRecorder(win) {
  var state = { roots: typeof WeakMap === "function" ? new WeakMap() : null, unsupported: null };
  function note(reason) {
    if (!state.unsupported) state.unsupported = reason;
  }
  function wrapHtml(obj, name) {
    if (!obj || typeof obj[name] !== "function") return;
    var orig = obj[name];
    obj[name] = function () {
      try {
        for (var i = 0; i < arguments.length; i++)
          if (typeof arguments[i] === "string" && /shadowrootmode/i.test(arguments[i]))
            note("declarative shadow root (script)");
      } catch {
        /* ignore */
      }
      return orig.apply(this, arguments);
    };
  }
  try {
    var EP = win.Element && win.Element.prototype;
    var attach = EP && EP.attachShadow;
    if (attach) {
      EP.attachShadow = function (init) {
        var root = attach.apply(this, arguments);
        try {
          if (init && init.mode === "closed") {
            if (init.clonable) note("clonable closed shadow root");
            else if (state.roots) state.roots.set(this, root);
            else note("closed shadow root");
          }
        } catch {
          /* ignore */
        }
        return root;
      };
    }
    wrapHtml(EP, "setHTMLUnsafe");
    wrapHtml(win.ShadowRoot && win.ShadowRoot.prototype, "setHTMLUnsafe");
    wrapHtml(win.Document, "parseHTMLUnsafe");
    wrapHtml(win.Document && win.Document.prototype, "write");
    wrapHtml(win.Document && win.Document.prototype, "writeln");
  } catch {
    /* ignore */
  }
  return state;
}

/**
 * Capture `opts.crop` (viewport px) of `opts.doc`.
 * opts: { win, doc, crop, mark, scale, isOurs(node), recorder, sourceShadow, force, probes }
 * done(result): { ok, refused?, error?, bytes?, mime?, width?, height?, report, timing, probes? }
 */
export function capture(opts, done) {
  var win = opts.win;
  var doc = opts.doc;
  var crop = opts.crop;
  var mark = opts.mark || crop;
  var rec = opts.recorder;
  var t0 = now();
  var out = [];
  var classes = {};
  var classCss = [];
  var classFonts = [];
  var underMark = {};
  var cover = [];
  var flags = {};
  var images = [];
  var stats = { visited: 0, emitted: 0, lines: 0, slices: 0, maxSlice: 0 };
  var timing = {};
  var aborted = null;
  var lastError = null;
  var finished = false;
  var range = doc.createRange();
  /**
   * How the picture is brought to its output size (`timing.scaling`). Never by SVG (WebKit does not
   * apply a viewBox to foreign content), but inside the foreign object:
   *  - "transform": a scale transform on the root. Keeps the page's text metrics exactly. WebKit
   *    paints blurred shadows under it as solid bands, or not at all (WebKitGTK and iPadOS alike).
   *  - "zoom": CSS zoom on the root, which WebKit paints correctly. But text laid out at the zoomed
   *    size is not the page's text scaled up: on iPadOS the system font is spaced tighter at larger
   *    sizes, and lines ended up to 20 px short. So every line of text is taken out of the zoom
   *    (zoom 1/z: it is laid out at the page's own font size) and scaled as a whole by a transform.
   *  - "zoom-fit": zoom on the root, and each line fitted to the measured width by letter spacing.
   * WebKit gets "zoom", the others "transform"; `opts.scaling` forces one to compare them on a device.
   */
  var apple = false;
  var mode = "transform";
  try {
    apple = /Apple/.test(win.navigator.vendor || "");
    var wanted = opts.scaling || (apple ? "zoom" : "transform");
    if (wanted !== "transform" && win.CSS && win.CSS.supports && win.CSS.supports("zoom", "2")) mode = wanted;
  } catch {
    mode = "transform";
  }
  var byZoom = mode !== "transform";
  var pw = Math.max(1, Math.round(crop.w * opts.scale));
  var ph = Math.max(1, Math.round(crop.h * opts.scale));
  var zoom = pw / crop.w;
  /** Where a line of text goes (see `mode`). */
  function linePos(g, width) {
    var k = mode === "zoom" ? zoom : 1;
    var s = "left:" + px(g.x * k) + ";top:" + px(g.y * k) + ";height:" + px(g.h) + ";line-height:" + px(g.h);
    return width ? s + ";width:" + px(g.w) : s;
  }
  var tsCache = typeof WeakMap === "function" ? new WeakMap() : null;
  var scratch = null;

  function flag(name) {
    flags[name] = (flags[name] || 0) + 1;
  }
  /** The page's web fonts: which families are loaded, and the rules of those embedded as `data:`. */
  var faces = null;
  function readFaces() {
    var web = {};
    var data = {};
    try {
      if (doc.fonts && doc.fonts.forEach)
        doc.fonts.forEach(function (ff) {
          if (ff.status === "loaded") web[normFamily(ff.family)] = 1;
        });
    } catch {
      /* ignore */
    }
    function scan(rules) {
      for (var k = 0; rules && k < rules.length; k++) {
        var rule = rules[k];
        if (rule.type === 5) {
          var fam = normFamily(rule.style.getPropertyValue("font-family"));
          if (/url\(\s*["']?data:/i.test(rule.style.getPropertyValue("src")))
            (data[fam] = data[fam] || []).push(rule.cssText);
        } else if (rule.cssRules) scan(rule.cssRules);
      }
    }
    for (var s = 0; s < doc.styleSheets.length; s++) {
      try {
        scan(doc.styleSheets[s].cssRules);
      } catch {
        /* a stylesheet from another origin cannot be read */
      }
    }
    return { web: web, data: data };
  }
  function count() {
    if (++stats.emitted > MAX_EMITTED && !aborted) aborted = "node-bound";
  }
  function finish(result) {
    if (finished) return;
    finished = true;
    timing.total = r2(now() - t0);
    result.timing = timing;
    result.report = report();
    if (lastError) result.report.lastError = lastError;
    done(result);
  }

  // ───────── geometry ─────────

  /** A viewport rect in the coordinates of a container (`ctx`: padding-box origin + scale). */
  function toLocal(r, ctx) {
    var x0 = (r.left - ctx.ox) / ctx.sx;
    var x1 = (r.right - ctx.ox) / ctx.sx;
    var y0 = (r.top - ctx.oy) / ctx.sy;
    var y1 = (r.bottom - ctx.oy) / ctx.sy;
    return { x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.abs(y1 - y0) };
  }
  function geo(g) {
    return "left:" + px(g.x) + ";top:" + px(g.y) + ";width:" + px(g.w) + ";height:" + px(g.h) + ";";
  }
  function parseMatrix(t) {
    var m = /^matrix\(([^)]+)\)$/.exec(t);
    var v;
    if (m) {
      v = m[1].split(",").map(parseFloat);
      return v.length === 6 ? { a: v[0], b: v[1], c: v[2], d: v[3] } : null;
    }
    m = /^matrix3d\(([^)]+)\)$/.exec(t);
    if (!m) return null;
    v = m[1].split(",").map(parseFloat);
    if (v.length !== 16) return null;
    // only a matrix that is really 2D
    if (v[2] || v[3] || v[6] || v[7] || v[8] || v[9] || v[11] || v[10] !== 1 || v[15] !== 1) return null;
    return { a: v[0], b: v[1], c: v[4], d: v[5] };
  }
  /** The element's own scale {kx, ky} (may be negative: a flip); null when it rotates or skews. */
  function transformOf(cs) {
    var kx = 1;
    var ky = 1;
    var t = cs.transform;
    if (t && t !== "none") {
      var m = parseMatrix(t);
      if (!m || Math.abs(m.b) > 1e-4 || Math.abs(m.c) > 1e-4 || !m.a || !m.d) return null;
      kx *= m.a;
      ky *= m.d;
    }
    var rot = cs.rotate;
    if (rot && rot !== "none" && !/^0(deg|rad|turn|grad)?$/.test(rot)) return null;
    var sc = cs.scale;
    if (sc && sc !== "none") {
      var parts = sc.split(/\s+/);
      var x = parseFloat(parts[0]) / (/%$/.test(parts[0]) ? 100 : 1);
      var y = parts[1] ? parseFloat(parts[1]) / (/%$/.test(parts[1]) ? 100 : 1) : x;
      if (!x || !y || !isFinite(x) || !isFinite(y)) return null;
      kx *= x;
      ky *= y;
    }
    var z = cs.zoom;
    if (z && z !== "1" && z !== "normal") {
      var zf = parseFloat(z);
      if (zf > 0 && isFinite(zf)) {
        kx *= zf;
        ky *= zf;
      }
    }
    return { kx: kx, ky: ky };
  }

  // ───────── paint properties ─────────

  function remoteUrl(v) {
    var re = /url\(\s*(["']?)([^"')]*)\1\s*\)/g;
    var m;
    while ((m = re.exec(v))) if (!/^data:/i.test(m[2])) return true;
    return false;
  }
  function hasPaint(cs) {
    return (
      !transparent(cs.backgroundColor) ||
      (cs.backgroundImage && cs.backgroundImage !== "none") ||
      (cs.boxShadow && cs.boxShadow !== "none") ||
      num(cs.borderTopWidth) > 0 ||
      num(cs.borderRightWidth) > 0 ||
      num(cs.borderBottomWidth) > 0 ||
      num(cs.borderLeftWidth) > 0
    );
  }
  function borderCss(cs, k) {
    var s = "";
    var sides = ["Top", "Right", "Bottom", "Left"];
    for (var i = 0; i < 4; i++) {
      var w = num(cs["border" + sides[i] + "Width"]) * k;
      var st = cs["border" + sides[i] + "Style"];
      if (w > 0 && st && st !== "none" && st !== "hidden")
        s +=
          "border-" +
          sides[i].toLowerCase() +
          ":" +
          px(w) +
          " " +
          st +
          " " +
          cs["border" + sides[i] + "Color"] +
          ";";
    }
    return s;
  }
  function radiusCss(cs) {
    var a = cs.borderTopLeftRadius;
    var b = cs.borderTopRightRadius;
    var c = cs.borderBottomRightRadius;
    var d = cs.borderBottomLeftRadius;
    if ((!a || a === "0px") && (!b || b === "0px") && (!c || c === "0px") && (!d || d === "0px")) return "";
    return (
      "border-top-left-radius:" +
      a +
      ";border-top-right-radius:" +
      b +
      ";border-bottom-right-radius:" +
      c +
      ";border-bottom-left-radius:" +
      d +
      ";"
    );
  }
  function backgroundCss(cs, r) {
    var s = "";
    if (!transparent(cs.backgroundColor)) s += "background-color:" + cs.backgroundColor + ";";
    var bi = cs.backgroundImage;
    if (bi && bi !== "none") {
      var clip = cs.backgroundClip || cs.webkitBackgroundClip;
      if (remoteUrl(bi)) {
        flag("backgroundRemote");
        if (r) cover.push({ kind: "background", r: r });
      } else if (clip === "text") {
        flag("backgroundClipText");
      } else {
        s +=
          "background-image:" +
          bi +
          ";background-size:" +
          cs.backgroundSize +
          ";background-position:" +
          cs.backgroundPosition +
          ";background-repeat:" +
          cs.backgroundRepeat +
          ";background-origin:" +
          cs.backgroundOrigin +
          ";background-clip:" +
          clip +
          ";";
      }
    }
    return s;
  }
  /** Everything a box paints by itself. `k`: border width factor (0.5 for cells of a collapsed table). */
  function boxCss(cs, r, k, noBorder, noShadow) {
    var s = backgroundCss(cs, r);
    if (!noBorder) s += borderCss(cs, k);
    s += radiusCss(cs);
    if (cs.boxShadow && cs.boxShadow !== "none") {
      if (noShadow) flag("shadowDropped");
      else s += "box-shadow:" + cs.boxShadow + ";";
    }
    if (cs.outlineStyle && cs.outlineStyle !== "none" && num(cs.outlineWidth) > 0)
      s +=
        "outline:" +
        cs.outlineWidth +
        " " +
        (cs.outlineStyle === "auto" ? "solid" : cs.outlineStyle) +
        " " +
        cs.outlineColor +
        ";outline-offset:" +
        cs.outlineOffset +
        ";";
    return s;
  }
  /** What applies to a box and its content as a group (kept even when the box itself is hidden). */
  function groupCss(cs) {
    var s = "";
    if (cs.opacity && cs.opacity !== "1") s += "opacity:" + cs.opacity + ";";
    if (cs.filter && cs.filter !== "none" && !/url\(/.test(cs.filter)) s += "filter:" + cs.filter + ";";
    if (cs.mixBlendMode && cs.mixBlendMode !== "normal") s += "mix-blend-mode:" + cs.mixBlendMode + ";";
    if (cs.clipPath && cs.clipPath !== "none" && !/url\(/.test(cs.clipPath))
      s += "clip-path:" + cs.clipPath + ";";
    var z = cs.zIndex;
    var n = z && z !== "auto" ? parseInt(z, 10) : NaN;
    // every clone is positioned, so what the page paints as a positioned layer is lifted above its
    // in-flow neighbours here (authored z-indexes move up by one to stay above those)
    if (isFinite(n)) s += "z-index:" + (n >= 0 ? n + 1 : n) + ";";
    else if (
      cs.position !== "static" ||
      (cs.opacity && cs.opacity !== "1") ||
      (cs.transform && cs.transform !== "none") ||
      (cs.filter && cs.filter !== "none")
    )
      s += "z-index:1;";
    return s;
  }

  // ───────── text ─────────

  function normFamily(f) {
    return String(f)
      .replace(/^\s*["']?|["']?\s*$/g, "")
      .toLowerCase();
  }
  function fontCss(cs) {
    var s =
      "color:" +
      cs.color +
      ";font-family:" +
      cs.fontFamily +
      ";font-size:" +
      cs.fontSize +
      ";font-weight:" +
      cs.fontWeight +
      ";font-style:" +
      cs.fontStyle +
      ";";
    function add(prop, v, skip) {
      if (v && v !== skip && v !== "normal") s += prop + ":" + v + ";";
    }
    add("font-stretch", cs.fontStretch, "100%");
    add("letter-spacing", cs.letterSpacing, "0px");
    add("word-spacing", cs.wordSpacing, "0px");
    add("text-transform", cs.textTransform, "none");
    add("text-shadow", cs.textShadow, "none");
    add("font-variant-caps", cs.fontVariantCaps);
    add("font-variant-numeric", cs.fontVariantNumeric);
    add("font-feature-settings", cs.fontFeatureSettings);
    add("font-variation-settings", cs.fontVariationSettings);
    add("font-kerning", cs.fontKerning, "auto");
    add("tab-size", cs.tabSize, "8");
    add("direction", cs.direction, "ltr");
    add("unicode-bidi", cs.unicodeBidi);
    var fill = cs.webkitTextFillColor;
    if (fill && fill !== cs.color) s += "-webkit-text-fill-color:" + fill + ";";
    return s;
  }
  /** The decoration lines that reach text inside `el` (they propagate from ancestors). */
  function decorationCss(el) {
    var node = el;
    for (var i = 0; node && node.nodeType === 1 && i < 8; i++) {
      var cs = win.getComputedStyle(node);
      var line = cs.textDecorationLine;
      if (line && line !== "none") {
        var s = "text-decoration-line:" + line + ";text-decoration-color:" + cs.textDecorationColor + ";";
        if (cs.textDecorationStyle && cs.textDecorationStyle !== "solid")
          s += "text-decoration-style:" + cs.textDecorationStyle + ";";
        if (cs.textDecorationThickness && cs.textDecorationThickness !== "auto")
          s += "text-decoration-thickness:" + cs.textDecorationThickness + ";";
        if (cs.textUnderlineOffset && cs.textUnderlineOffset !== "auto")
          s += "text-underline-offset:" + cs.textUnderlineOffset + ";";
        return s;
      }
      if (cs.display !== "inline") break;
      node = node.parentElement;
    }
    return "";
  }
  function classFor(css, family) {
    var c = classes[css];
    if (c) return c;
    c = "t" + classCss.length;
    classes[css] = c;
    classCss.push("." + c + "{" + css + "}");
    classFonts.push(family);
    return c;
  }
  function textStyle(el) {
    var c = tsCache ? tsCache.get(el) : null;
    if (c) return c;
    var cs = win.getComputedStyle(el);
    var ws = cs.whiteSpace || "";
    var wsc = cs.whiteSpaceCollapse || "";
    c = {
      cls: classFor(fontCss(cs) + decorationCss(el), cs.fontFamily),
      visible: cs.visibility === "visible",
      preserve:
        /^(pre|pre-wrap|break-spaces)$/.test(ws) || /^(preserve|break-spaces|preserve-spaces)$/.test(wsc),
      justify: cs.textAlign === "justify",
      rtl: cs.direction === "rtl",
      vertical: !!cs.writingMode && cs.writingMode !== "horizontal-tb",
      fit: null,
      fontPre: cs.fontStyle + " " + cs.fontWeight + " ",
      family: cs.fontFamily,
      spacing: num(cs.letterSpacing),
      size: num(cs.fontSize),
      transform: cs.textTransform,
    };
    // A web font whose bytes are out of reach falls back in the picture. The fallback has other
    // advance widths, so each line is fitted to the width the page measured (see `visitText`).
    var list = String(cs.fontFamily).split(",");
    for (var i = 0; i < list.length; i++) {
      var fam = normFamily(list[i]);
      if (!faces.web[fam]) continue;
      if (!faces.data[fam]) {
        var rest = [];
        for (var j = 0; j < list.length; j++)
          if (!faces.web[normFamily(list[j])] || faces.data[normFamily(list[j])]) rest.push(list[j]);
        c.fit = rest.join(",") || "serif";
      }
      break;
    }
    if (tsCache) tsCache.set(el, c);
    return c;
  }
  function groupLines(rects) {
    var lines = [];
    for (var i = 0; i < rects.length; i++) {
      var r = rects[i];
      if (r.width < 0.01 || r.height < 0.01) continue;
      var mid = r.top + r.height / 2;
      var L = lines.length ? lines[lines.length - 1] : null;
      if (L && mid > L.top - 0.5 && mid < L.bottom + 0.5) {
        L.left = Math.min(L.left, r.left);
        L.right = Math.max(L.right, r.right);
        L.top = Math.min(L.top, r.top);
        L.bottom = Math.max(L.bottom, r.bottom);
      } else lines.push({ left: r.left, right: r.right, top: r.top, bottom: r.bottom });
    }
    return lines;
  }
  /** The line (index into `lines`) the character at `o` is on; -1 when it has no box. */
  function lineOf(node, o, lines) {
    range.setStart(node, o);
    range.setEnd(node, o + 1);
    var rs = range.getClientRects();
    for (var j = 0; j < rs.length; j++) {
      if (rs[j].height < 0.01) continue;
      var mid = rs[j].top + rs[j].height / 2;
      for (var k = 0; k < lines.length; k++)
        if (mid > lines[k].top - 0.5 && mid < lines[k].bottom + 0.5) return k;
    }
    return -1;
  }
  function lineOfFrom(node, o, end, lines) {
    for (var i = o; i < end && i < o + 32; i++) {
      var l = lineOf(node, i, lines);
      if (l >= 0) return l;
    }
    return -1;
  }
  function rendered(node, a, b) {
    if (b <= a) return false;
    range.setStart(node, a);
    range.setEnd(node, b);
    var rs = range.getClientRects();
    for (var j = 0; j < rs.length; j++) if (rs[j].width > 0.2) return true;
    return false;
  }
  /** The text of `node` between `a` and `b` as its line shows it (white space collapsed where the page does). */
  function lineText(node, a, b, preserve) {
    var raw = node.data.substring(a, b);
    if (preserve) return raw.replace(/[\r\n]/g, "");
    var lead = /^[ \t\r\n\f]+/.exec(raw);
    var trail = /[ \t\r\n\f]+$/.exec(raw);
    var s = raw.replace(/[ \t\r\n\f]+/g, " ");
    if (lead && lead[0].length < raw.length && !rendered(node, a, a + lead[0].length)) s = s.substring(1);
    if (trail && trail[0].length < raw.length && !rendered(node, b - trail[0].length, b))
      s = s.substring(0, s.length - 1);
    return s;
  }
  function visitText(node, f) {
    // text of an element that lies outside the crop is taken to lie outside it too
    if (!f.hit) return;
    var d = node.data;
    if (!d || !/[^ \t\r\n\f]/.test(d)) return;
    var el = node.assignedSlot || node.parentElement || (node.parentNode && node.parentNode.host);
    if (!el || el.nodeType !== 1) return;
    range.selectNodeContents(node);
    var rects = range.getClientRects();
    if (!rects.length) return;
    var bounds = range.getBoundingClientRect();
    if (!hit(bounds, crop)) return;
    var ts = textStyle(el);
    if (!ts.visible) return;
    if (ts.vertical) return placeholder(f, bounds, "vertical-text");
    var lines = groupLines(rects);
    if (!lines.length) return;
    var pc = resolve(f);
    if (!pc) return;
    // where each line starts in the text; found only for the lines that are needed
    var known = { 0: 0 };
    known[lines.length] = d.length;
    function breakAt(k) {
      if (known[k] !== undefined) return known[k];
      var lo = 0;
      var hi = d.length;
      var q;
      for (q = k - 1; q > 0; q--)
        if (known[q] !== undefined) {
          lo = known[q];
          break;
        }
      for (q = k + 1; q < lines.length; q++)
        if (known[q] !== undefined) {
          hi = known[q];
          break;
        }
      while (hi - lo > 1) {
        var m = (lo + hi) >> 1;
        var l = lineOfFrom(node, m, hi, lines);
        if (l === -1 || l >= k) hi = m;
        else lo = m;
      }
      known[k] = hi;
      return hi;
    }
    for (var i = 0; i < lines.length; i++) {
      var L = lines[i];
      var box = { left: L.left, right: L.right, top: L.top, bottom: L.bottom };
      if (!hit(box, crop)) continue;
      var s = lineText(node, breakAt(i), breakAt(i + 1), ts.preserve);
      if (!s) continue;
      var g = toLocal(box, pc);
      var wide = ts.rtl || (ts.justify && i < lines.length - 1);
      var style = linePos(g, wide);
      if (ts.rtl) style += ";text-align:right";
      else if (wide) style += ";white-space:pre-wrap;text-align:justify;text-align-last:justify";
      else if ((ts.fit || mode === "zoom-fit") && s.length > 1 && !/[\u0590-\u08FF\u0900-\u0DFF]/.test(s)) {
        // spread the difference between the width the picture's font gives the line and the width
        // the page measured over the line (a fallback font; or the same font at the zoomed size)
        var shown =
          ts.transform === "uppercase" ? s.toUpperCase() : ts.transform === "lowercase" ? s.toLowerCase() : s;
        var k = mode === "zoom-fit" ? zoom : 1;
        var extra = ts.spacing * s.length;
        var natural =
          measureWith(shown, ts.fontPre + ts.size * k + "px " + (ts.fit || ts.family)) / k + extra;
        if (!ts.fit) {
          // the same font: what the canvas measures at the page's size calibrates the estimate
          var own = measureWith(shown, ts.fontPre + ts.size + "px " + ts.family) + extra;
          if (own > 1) natural *= g.w / own;
        }
        if (Math.abs(g.w - natural) > 0.5) {
          var delta = clampN((g.w - natural) / s.length, -0.2 * ts.size, 0.2 * ts.size);
          style += ";letter-spacing:" + px(ts.spacing + delta);
          flag("fontFit");
        }
      }
      emit(f, '<span class="t ' + ts.cls + '" style="' + style + '">' + escText(s) + "</span>");
      stats.lines++;
      count();
      if (hit(box, mark)) underMark[ts.cls] = 1;
    }
  }

  // ───────── boxes ─────────

  function placeholder(f, r, kind) {
    var pc = resolve(f);
    if (!pc) return;
    var g = toLocal(r, pc);
    emit(f, '<div class="p" style="' + geo(g) + '"></div>');
    cover.push({ kind: kind, r: r });
    flag(kind);
    count();
  }
  /** Where an element's box is in its container, and the coordinates its own content is placed in. */
  function boxOf(cs, r, pc) {
    var tf = transformOf(cs);
    if (!tf) return null;
    var sx = pc.sx * tf.kx;
    var sy = pc.sy * tf.ky;
    // the corner the element's own (0,0) lands on, in viewport px
    var cornerX = sx > 0 ? r.left : r.right;
    var cornerY = sy > 0 ? r.top : r.bottom;
    var bl = num(cs.borderLeftWidth);
    var bt = num(cs.borderTopWidth);
    var g = {
      x: (cornerX - pc.ox) / pc.sx,
      y: (cornerY - pc.oy) / pc.sy,
      w: r.width / Math.abs(sx),
      h: r.height / Math.abs(sy),
    };
    var style = geo(g);
    if (tf.kx !== 1 || tf.ky !== 1)
      style += "transform:scale(" + tf.kx + "," + tf.ky + ");transform-origin:0 0;";
    return {
      g: g,
      bl: bl,
      bt: bt,
      style: style,
      scaled: tf.kx !== 1 || tf.ky !== 1,
      ctx: { ox: cornerX + bl * sx, oy: cornerY + bt * sy, sx: sx, sy: sy },
    };
  }
  /**
   * The coordinates of a frame's content; null when they cannot be given (a rotated ancestor).
   * A frame whose element lies outside the crop gets its box only here, when something inside it
   * turns out to show: most elements of a large page never need one.
   */
  function resolve(f) {
    if (f.ctx !== undefined) return f.ctx;
    var pc = resolve(f.parent);
    if (f.share) return (f.ctx = pc);
    var m = pc ? boxOf(f.lazy.cs, f.lazy.r, pc) : null;
    f.ctx = m ? m.ctx : null;
    f.open = m ? '<div class="b" style="' + escAttr(m.style + groupCss(f.lazy.cs)) + '">' : "";
    if (!m) f.close = "";
    f.lazy = null;
    return f.ctx;
  }
  function flush(f) {
    if (!f || f.opened) return;
    flush(f.parent);
    if (f.ctx === undefined) resolve(f);
    f.opened = true;
    if (f.open) out.push(f.open);
  }
  function emit(f, s) {
    flush(f);
    out.push(s);
  }
  function childrenOf(el) {
    var root = el.shadowRoot || (rec && rec.roots && rec.roots.get(el)) || null;
    if (root) return root.childNodes;
    if (el.localName === "slot" && el.assignedNodes) {
      var a = el.assignedNodes({ flatten: true });
      if (a.length) return a;
    }
    return el.childNodes;
  }

  function markerText(el, type) {
    if (type === "disc") return "•";
    if (type === "circle") return "◦";
    if (type === "square") return "▪";
    var parent = el.parentElement;
    var n =
      parent && parent.localName === "ol" && parent.hasAttribute("start")
        ? parseInt(parent.getAttribute("start"), 10) || 1
        : 1;
    if (parent) {
      for (var c = parent.firstElementChild; c && c !== el; c = c.nextElementSibling) {
        if (c.localName !== "li") continue;
        if (c.hasAttribute("value")) n = parseInt(c.getAttribute("value"), 10) || n;
        n++;
      }
    }
    if (el.hasAttribute("value")) n = parseInt(el.getAttribute("value"), 10) || n;
    if (type === "decimal") return n + ".";
    if (type === "decimal-leading-zero") return (n < 10 ? "0" : "") + n + ".";
    if (
      type === "lower-alpha" ||
      type === "lower-latin" ||
      type === "upper-alpha" ||
      type === "upper-latin"
    ) {
      var s = "";
      for (var v = n; v > 0; v = Math.floor((v - 1) / 26)) s = String.fromCharCode(97 + ((v - 1) % 26)) + s;
      return (/^upper/.test(type) ? s.toUpperCase() : s) + ".";
    }
    if (type === "lower-roman" || type === "upper-roman") {
      var vals = [1000, 900, 500, 400, 100, 90, 50, 40, 10, 9, 5, 4, 1];
      var syms = ["m", "cm", "d", "cd", "c", "xc", "l", "xl", "x", "ix", "v", "iv", "i"];
      var out2 = "";
      for (var i = 0, rest = n; i < vals.length && rest > 0; i++)
        while (rest >= vals[i]) {
          out2 += syms[i];
          rest -= vals[i];
        }
      return (type === "upper-roman" ? out2.toUpperCase() : out2) + ".";
    }
    return null;
  }
  function listMarker(el, cs, r, ctx) {
    var type = cs.listStyleType;
    if (!type || type === "none" || cs.listStylePosition === "inside") return "";
    var text = markerText(el, type);
    if (text === null) {
      flag("listMarker");
      return "";
    }
    range.selectNodeContents(el);
    var rs = range.getClientRects();
    var first = null;
    for (var i = 0; i < rs.length && !first; i++) if (rs[i].height > 0.5) first = rs[i];
    var fs = num(cs.fontSize);
    var top = first ? first.top : r.top;
    var h = first ? first.height : fs * 1.2 * Math.abs(ctx.sy);
    var gap = (/\.$/.test(text) ? 0.3 : 0.5) * fs * Math.abs(ctx.sx);
    var rtl = cs.direction === "rtl";
    var W = 80 * Math.abs(ctx.sx);
    var box = rtl
      ? { left: r.right + gap, right: r.right + gap + W, top: top, bottom: top + h }
      : { left: r.left - gap - W, right: r.left - gap, top: top, bottom: top + h };
    if (!hit(box, crop)) return "";
    var g = toLocal(box, ctx);
    var ts = textStyle(el);
    count();
    return (
      '<span class="t ' +
      ts.cls +
      '" style="' +
      linePos(g, true) +
      ";text-align:" +
      (rtl ? "left" : "right") +
      '">' +
      escText(text) +
      "</span>"
    );
  }

  function unescapeCss(s) {
    return s.replace(/\\([0-9a-fA-F]{1,6})\s?|\\([\s\S])/g, function (m, hex, ch) {
      if (!hex) return ch;
      var cp = parseInt(hex, 16);
      if (!(cp > 0) || cp > 0x10ffff) return "�";
      if (cp < 0x10000) return String.fromCharCode(cp);
      cp -= 0x10000;
      return String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    });
  }
  /** The text of a `content` value; null when it is not text this prototype can resolve. */
  function contentText(content, el) {
    var text = "";
    var rest = content;
    while (rest) {
      rest = rest.replace(/^\s+/, "");
      if (!rest) break;
      var m;
      if ((m = /^"((?:[^"\\]|\\[\s\S])*)"/.exec(rest)) || (m = /^'((?:[^'\\]|\\[\s\S])*)'/.exec(rest)))
        text += unescapeCss(m[1]);
      else if ((m = /^attr\(\s*([\w-]+)\s*\)/.exec(rest))) text += el.getAttribute(m[1]) || "";
      else if ((m = /^open-quote/.exec(rest))) text += "“";
      else if ((m = /^close-quote/.exec(rest))) text += "”";
      else if (!(m = /^no-(open|close)-quote/.exec(rest)) && !(m = /^\/\s*("[^"]*"|'[^']*')/.exec(rest)))
        return null;
      rest = rest.substring(m[0].length);
    }
    return text;
  }
  function measureWith(text, font) {
    try {
      if (!scratch) scratch = doc.createElement("canvas").getContext("2d");
      scratch.font = font;
      return scratch.measureText(text).width;
    } catch {
      return text.length * 8;
    }
  }
  function measure(text, cs) {
    return measureWith(text, cs.fontStyle + " " + cs.fontWeight + " " + cs.fontSize + " " + cs.fontFamily);
  }
  /** The padding box (viewport px) an absolutely positioned child of `el` is placed in. */
  function containingBlock(el, fixed) {
    if (!fixed) {
      for (var n = el; n && n.nodeType === 1; n = n.parentElement) {
        var cs = win.getComputedStyle(n);
        if (cs.position !== "static" || (cs.transform && cs.transform !== "none")) {
          var r = n.getBoundingClientRect();
          var bl = num(cs.borderLeftWidth);
          var bt = num(cs.borderTopWidth);
          return {
            left: r.left + bl,
            top: r.top + bt,
            right: r.right - num(cs.borderRightWidth),
            bottom: r.bottom - num(cs.borderBottomWidth),
          };
        }
      }
      var root = doc.documentElement.getBoundingClientRect();
      return {
        left: root.left,
        top: root.top,
        right: root.left + win.innerWidth,
        bottom: root.top + win.innerHeight,
      };
    }
    return { left: 0, top: 0, right: win.innerWidth, bottom: win.innerHeight };
  }
  /** `::before` / `::after` of `el`: no API measures them, so their box is derived from their computed style. */
  function pseudo(el, which, cs, r, ctx, own) {
    var ps;
    try {
      ps = win.getComputedStyle(el, which);
    } catch {
      return "";
    }
    var content = ps.content;
    if (!content || content === "none" || content === "normal" || ps.display === "none") return "";
    var text = contentText(content, el);
    if (text === null) {
      flag("pseudoContent");
      text = "";
    }
    if (text === "" && !hasPaint(ps)) return "";
    if (ps.visibility !== "visible") return "";
    var sx = Math.abs(ctx.sx);
    var sy = Math.abs(ctx.sy);
    var pad = {
      l: num(ps.paddingLeft),
      r: num(ps.paddingRight),
      t: num(ps.paddingTop),
      b: num(ps.paddingBottom),
    };
    var bw = {
      l: num(ps.borderLeftWidth),
      r: num(ps.borderRightWidth),
      t: num(ps.borderTopWidth),
      b: num(ps.borderBottomWidth),
    };
    var mg = { l: num(ps.marginLeft), r: num(ps.marginRight), t: num(ps.marginTop), b: num(ps.marginBottom) };
    var borderBox = ps.boxSizing === "border-box";
    var autoW = !/px$/.test(ps.width);
    var autoH = !/px$/.test(ps.height);
    var extraW = pad.l + pad.r + bw.l + bw.r;
    var extraH = pad.t + pad.b + bw.t + bw.b;
    var w = autoW ? measure(text, ps) + extraW : num(ps.width) + (borderBox ? 0 : extraW);
    var h = autoH ? (text ? num(ps.fontSize) * 1.25 : 0) + extraH : num(ps.height) + (borderBox ? 0 : extraH);
    var cx0 = r.left + (num(cs.borderLeftWidth) + num(cs.paddingLeft)) * sx;
    var cy0 = r.top + (num(cs.borderTopWidth) + num(cs.paddingTop)) * sy;
    var cx1 = r.right - (num(cs.borderRightWidth) + num(cs.paddingRight)) * sx;
    var cy1 = r.bottom - (num(cs.borderBottomWidth) + num(cs.paddingBottom)) * sy;
    var left;
    var top;
    var before = which === "::before";
    var pos = ps.position;
    var inlineLevel = /^inline/.test(ps.display);
    var anchorRight = false;
    if (pos === "absolute" || pos === "fixed") {
      var cb = containingBlock(el, pos === "fixed");
      if (/px$/.test(ps.left)) left = cb.left + (num(ps.left) + mg.l) * sx;
      else if (/px$/.test(ps.right)) left = cb.right - (num(ps.right) + mg.r + w) * sx;
      else left = cx0;
      if (/px$/.test(ps.top)) top = cb.top + (num(ps.top) + mg.t) * sy;
      else if (/px$/.test(ps.bottom)) top = cb.bottom - (num(ps.bottom) + mg.b + h) * sy;
      else top = cy0;
    } else if (inlineLevel) {
      range.selectNodeContents(el);
      var rs = range.getClientRects();
      var edge = null;
      for (var i = 0; i < rs.length; i++) {
        var q = rs[before ? i : rs.length - 1 - i];
        if (q.width > 0.01 && q.height > 0.01) {
          edge = q;
          break;
        }
      }
      var mid;
      if (edge) {
        mid = edge.top + edge.height / 2;
        if (before) {
          left = edge.left - (mg.r + w) * sx;
          anchorRight = autoW && own;
        } else left = edge.right + mg.l * sx;
      } else {
        mid = (cy0 + cy1) / 2;
        left = cx0 + mg.l * sx;
      }
      top = mid - (h * sy) / 2;
    } else {
      var row = /flex/.test(cs.display) && /^row/.test(cs.flexDirection || "row");
      if (autoW) w = Math.max(0, (cx1 - cx0) / sx - mg.l - mg.r);
      if (autoH && row) h = (cy1 - cy0) / sy - mg.t - mg.b;
      if (before || !row) left = cx0 + mg.l * sx;
      else left = cx1 - (w + mg.r) * sx;
      top = before || row ? cy0 + mg.t * sy : cy1 - (h + mg.b) * sy;
    }
    var box = { left: left, top: top, right: left + w * sx, bottom: top + h * sy };
    var g = toLocal(box, ctx);
    var style = "top:" + px(g.y) + ";height:" + px(g.h) + ";";
    // the edge next to the element's text stays put when a fallback font is wider or narrower
    if (anchorRight)
      style +=
        "left:auto;right:" +
        px((r.right - r.left) / sx - num(cs.borderLeftWidth) - num(cs.borderRightWidth) - (g.x + g.w)) +
        ";white-space:pre;";
    else
      style +=
        "left:" +
        px(g.x) +
        ";" +
        (autoW && inlineLevel
          ? "white-space:pre;"
          : "width:" + px(g.w) + ";white-space:" + (ps.whiteSpace || "normal") + ";");
    style += boxCss(ps, null, 1) + groupCss(ps) + fontCss(ps);
    style += "padding:" + px(pad.t) + " " + px(pad.r) + " " + px(pad.b) + " " + px(pad.l) + ";";
    style +=
      "line-height:" +
      (ps.lineHeight === "normal" ? "normal" : ps.lineHeight) +
      ";text-align:" +
      ps.textAlign +
      ";";
    if (/flex|grid/.test(ps.display))
      style += "display:flex;align-items:" + ps.alignItems + ";justify-content:" + ps.justifyContent + ";";
    if (ps.transform && ps.transform !== "none")
      style += "transform:" + ps.transform + ";transform-origin:" + ps.transformOrigin + ";";
    if (ps.overflow && ps.overflow !== "visible") style += "overflow:hidden;";
    count();
    if (text) {
      classFonts.push(ps.fontFamily);
      classCss.push("");
    }
    return '<div class="b" style="' + escAttr(style) + '">' + escText(text) + "</div>";
  }

  // ───────── replaced elements ─────────

  function contentBox(cs, g) {
    var bl = num(cs.borderLeftWidth);
    var bt = num(cs.borderTopWidth);
    var pl = num(cs.paddingLeft);
    var pt = num(cs.paddingTop);
    return {
      x: pl,
      y: pt,
      w: Math.max(0, g.w - bl - num(cs.borderRightWidth) - pl - num(cs.paddingRight)),
      h: Math.max(0, g.h - bt - num(cs.borderBottomWidth) - pt - num(cs.paddingBottom)),
    };
  }
  function rasterise(source, pw, ph, jpeg) {
    try {
      var nw = source.naturalWidth || source.videoWidth || source.width;
      var nh = source.naturalHeight || source.videoHeight || source.height;
      if (!nw || !nh) return null;
      var k = Math.min(1, Math.max(pw / nw, ph / nh));
      var c = doc.createElement("canvas");
      c.width = Math.max(1, Math.round(nw * k));
      c.height = Math.max(1, Math.round(nh * k));
      var g = c.getContext("2d");
      g.drawImage(source, 0, 0, c.width, c.height);
      return jpeg ? c.toDataURL("image/jpeg", 0.85) : c.toDataURL("image/png");
    } catch {
      return null;
    }
  }
  /** Bring the pixels of an image into the picture; `e.data` stays null when they are out of reach. */
  function resolveImage(e, cb) {
    var src = e.src;
    var jpeg = /^data:image\/jpe?g/i.test(src) || /\.jpe?g(\?|#|$)/i.test(src);
    var pw = e.g.w * e.scale;
    var ph = e.g.h * e.scale;
    if (/^data:/i.test(src) && src.length < 40000) {
      e.data = src;
      return cb();
    }
    var d = rasterise(e.el, pw, ph, jpeg);
    if (d) {
      e.data = d;
      return cb();
    }
    if (/^data:/i.test(src)) {
      e.data = src;
      return cb();
    }
    if (!/^https:/i.test(src)) return cb();
    // the page's own copy is cross-origin without CORS: ask for one with it
    var im = new win.Image();
    var settled = false;
    function end(ok) {
      if (settled) return;
      settled = true;
      if (ok) {
        e.data = rasterise(im, pw, ph, jpeg);
        if (e.data) flag("imageCors");
      }
      cb();
    }
    im.crossOrigin = "anonymous";
    im.referrerPolicy = "no-referrer";
    im.onload = function () {
      end(true);
    };
    im.onerror = function () {
      end(false);
    };
    win.setTimeout(function () {
      end(false);
    }, IMAGE_WAIT_MS);
    im.src = src;
  }
  function imageHtml(e) {
    if (!e.data) {
      cover.push({ kind: "image", r: e.r });
      flag("image");
      return '<div class="p" style="' + geo(e.g) + '"></div>';
    }
    return (
      '<img class="i" alt="" style="' +
      geo(e.g) +
      "object-fit:" +
      e.fit +
      ";object-position:" +
      escAttr(e.pos) +
      '" src="' +
      escAttr(e.data) +
      '"/>'
    );
  }
  function svgHtml(el, g) {
    var clone;
    var n = 0;
    var ok = true;
    try {
      clone = el.cloneNode(true);
    } catch {
      return null;
    }
    function walk(src, dst) {
      if (++n > MAX_SVG_NODES) {
        ok = false;
        return;
      }
      var cs = win.getComputedStyle(src);
      var s = "";
      for (var i = 0; i < SVG_PROPS.length; i++) {
        var v = cs.getPropertyValue(SVG_PROPS[i]);
        // references into the page become references into the picture
        if (v)
          s += SVG_PROPS[i] + ":" + v.replace(/url\(\s*["']?[^"')]*#([^"')]+)["']?\s*\)/g, "url(#$1)") + ";";
      }
      dst.setAttribute("style", s);
      for (var a = dst.attributes.length - 1; a >= 0; a--)
        if (/^on/i.test(dst.attributes[a].name)) dst.removeAttribute(dst.attributes[a].name);
      var sc = src.children;
      var dc = dst.children;
      for (var j = 0; ok && j < sc.length && j < dc.length; j++) walk(sc[j], dc[j]);
    }
    try {
      walk(el, clone);
      if (!ok) return null;
      var bad = clone.querySelectorAll("script,foreignObject,iframe,a[href]");
      for (var b = 0; b < bad.length; b++)
        if (bad[b].localName === "a") bad[b].removeAttribute("href");
        else bad[b].parentNode.removeChild(bad[b]);
      var imgs = clone.querySelectorAll("image,use");
      for (var k = 0; k < imgs.length; k++) {
        var href = imgs[k].getAttribute("href") || imgs[k].getAttribute("xlink:href") || "";
        if (
          imgs[k].localName === "image"
            ? !/^data:/i.test(href)
            : !/^#/.test(href) || !clone.querySelector(href)
        ) {
          flag(imgs[k].localName === "image" ? "svgImage" : "svgUse");
          imgs[k].parentNode.removeChild(imgs[k]);
        }
      }
      clone.setAttribute("width", r2(g.w));
      clone.setAttribute("height", r2(g.h));
      clone.setAttribute(
        "style",
        (clone.getAttribute("style") || "") + "position:absolute;display:block;margin:0;" + geo(g),
      );
      return new win.XMLSerializer().serializeToString(clone);
    } catch {
      return null;
    }
  }

  // ───────── the walk ─────────

  function visitElement(el, f) {
    if (opts.isOurs && opts.isOurs(el)) return;
    var tag = el.localName;
    if (SKIP[tag]) return;
    if (++stats.visited > MAX_VISITED) {
      aborted = "node-bound";
      return;
    }
    var cs = win.getComputedStyle(el);
    var display = cs.display;
    if (display === "none") return;
    if (display === "contents") {
      stack.push({
        nodes: childrenOf(el),
        i: 0,
        share: true,
        parent: f,
        opened: false,
        open: "",
        close: "",
        hit: f.hit,
      });
      return;
    }
    if (/^table-column/.test(display)) return;
    var r = el.getBoundingClientRect();
    var inCrop = hit(r, crop);
    if (inCrop && el.checkVisibility && !el.checkVisibility()) return;
    var isSvg = tag === "svg" && el.namespaceURI !== XHTML;
    var replaced =
      isSvg ||
      tag === "img" ||
      tag === "canvas" ||
      tag === "video" ||
      tag === "audio" ||
      tag === "iframe" ||
      tag === "object" ||
      tag === "embed" ||
      tag === "input" ||
      tag === "textarea" ||
      tag === "select" ||
      tag === "progress" ||
      tag === "meter";
    var visible = cs.visibility === "visible";

    if (display === "inline" && !replaced) {
      var grouped = (cs.opacity && cs.opacity !== "1") || (cs.filter && cs.filter !== "none");
      var fr = {
        nodes: childrenOf(el),
        i: 0,
        share: true,
        parent: f,
        opened: false,
        hit: inCrop,
        open: grouped ? '<div class="w" style="' + escAttr(groupCss(cs)) + '">' : "",
        close: grouped ? "</div>" : "",
      };
      var ic = inCrop && visible ? resolve(f) : null;
      if (ic) {
        var paints = hasPaint(cs);
        if (paints) {
          var frags = el.getClientRects();
          var deco = boxCss(cs, r, 1, true);
          for (var i = 0; i < frags.length; i++) {
            if (!hit(frags[i], crop) || frags[i].width < 0.01) continue;
            var edges = "";
            // an inline box that wraps keeps its start border on the first and its end border on the last line
            var sides = borderCss(cs, 1).split(";");
            for (var b = 0; b < sides.length; b++) {
              if (!sides[b]) continue;
              if (/^border-left/.test(sides[b]) && i > 0) continue;
              if (/^border-right/.test(sides[b]) && i < frags.length - 1) continue;
              edges += sides[b] + ";";
            }
            emit(
              fr,
              '<div class="b" style="' + escAttr(geo(toLocal(frags[i], ic)) + deco + edges) + '"></div>',
            );
            count();
          }
        }
        var pb = pseudo(el, "::before", cs, r, ic, false);
        if (pb) emit(fr, pb);
        fr.after = pseudo(el, "::after", cs, r, ic, false);
      }
      stack.push(fr);
      return;
    }

    var clips =
      tag !== "html" && tag !== "body" && (cs.overflowX !== "visible" || cs.overflowY !== "visible");
    if (!inCrop && (clips || replaced)) return;
    if (!inCrop) {
      // nothing of the element itself shows: its box is made only if something inside it does
      stack.push({
        nodes: childrenOf(el),
        i: 0,
        parent: f,
        opened: false,
        hit: false,
        close: "</div>",
        after: "",
        lazy: { cs: cs, r: r },
      });
      return;
    }
    var pc = resolve(f);
    if (!pc) return;
    var m = boxOf(cs, r, pc);
    if (!m) return placeholder(f, r, "transform");
    var g = m.g;
    var bl = m.bl;
    var bt = m.bt;
    var ctx = m.ctx;
    var style = m.style;
    var collapsed = cs.borderCollapse === "collapse";
    var cell = display === "table-cell";
    // borders of a collapsed table belong to the grid: rows and groups paint theirs over their cells
    var gridPart = collapsed && /^table-(row|row-group|header-group|footer-group)$/.test(display);
    // A control the page did not restyle: its computed border and background do not describe what
    // the engine paints, so an empty control of the same kind is put into the box instead.
    var nativeLook =
      (tag === "button" || tag === "input") &&
      cs.appearance !== "none" &&
      /inset|outset/.test(cs.borderTopStyle || "");
    if (visible && nativeLook)
      style +=
        "border-width:" +
        px(bt) +
        " " +
        cs.borderRightWidth +
        " " +
        cs.borderBottomWidth +
        " " +
        px(bl) +
        ";";
    // (a shadow under the element's own scale: WebKit would paint a band, see `byZoom`)
    else if (visible) style += boxCss(cs, r, cell && collapsed ? 0.5 : 1, gridPart, apple && m.scaled);
    style += groupCss(cs);
    if (clips) style += "overflow:hidden;";
    var open = '<div class="b" style="' + escAttr(style) + '">';
    var frame = {
      nodes: [],
      i: 0,
      ctx: ctx,
      parent: f,
      opened: false,
      open: open,
      close: "</div>",
      after: "",
      hit: inCrop,
    };

    var nativeBox =
      "position:absolute;left:" +
      px(-bl) +
      ";top:" +
      px(-bt) +
      ";margin:0;width:" +
      px(g.w) +
      ";height:" +
      px(g.h) +
      ";";
    if (replaced) {
      flush(frame);
      count();
      if (visible && nativeLook) {
        var kind = (el.getAttribute("type") || "text").toLowerCase();
        var label = kind === "submit" || kind === "button" || kind === "reset";
        // never the value of a field: only the label of a button
        if (kind === "checkbox" || kind === "radio") replacedContent(el, tag, isSvg, cs, r, g, ctx);
        else
          out.push(
            '<input type="' +
              (label ? "button" : kind === "password" || kind === "search" ? "text" : escAttr(kind)) +
              '"' +
              (label ? ' value="' + escAttr(el.value || "") + '"' : "") +
              ' style="' +
              escAttr(nativeBox + fontCss(cs)) +
              '"/>',
          );
      } else if (visible) replacedContent(el, tag, isSvg, cs, r, g, ctx);
      out.push("</div>");
      return;
    }
    frame.nodes = childrenOf(el);
    {
      flush(frame);
      count();
      if (visible && nativeLook) out.push('<button style="' + escAttr(nativeBox) + '"></button>');
      if (visible) {
        if (display === "list-item") {
          var mk = listMarker(el, cs, r, ctx);
          if (mk) out.push(mk);
        }
        var before = pseudo(el, "::before", cs, r, ctx, true);
        if (before) out.push(before);
        frame.after = pseudo(el, "::after", cs, r, ctx, true);
        if (gridPart) {
          var edge = borderCss(cs, 1);
          if (edge)
            frame.after +=
              '<div class="b" style="' +
              escAttr(
                "left:" +
                  px(-bl) +
                  ";top:" +
                  px(-bt) +
                  ";width:" +
                  px(g.w) +
                  ";height:" +
                  px(g.h) +
                  ";" +
                  edge,
              ) +
              '"></div>';
        }
      }
    }
    stack.push(frame);
  }

  /** A checkbox or radio button of `g`'s size, in the page's accent colour when checked. */
  function checkHtml(radio, checked, cs, g) {
    var accent = cs.accentColor && cs.accentColor !== "auto" ? cs.accentColor : "#0a66d8";
    var size = Math.max(6, Math.min(g.w, g.h) - 2);
    var box =
      "position:absolute;box-sizing:border-box;left:" +
      px((g.w - size) / 2) +
      ";top:" +
      px((g.h - size) / 2) +
      ";width:" +
      px(size) +
      ";height:" +
      px(size) +
      ";border-radius:" +
      (radio ? "50%" : px(size * 0.22)) +
      ";";
    if (!checked)
      return '<div style="' + escAttr(box + "border:1px solid #8a8f98;background:#fff") + '"></div>';
    var mark = radio
      ? '<div style="position:absolute;left:28%;top:28%;width:44%;height:44%;border-radius:50%;background:#fff"></div>'
      : '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" style="position:absolute;left:0;top:0;width:100%;height:100%"><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="#fff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    return '<div style="' + escAttr(box + "background:" + accent) + '">' + mark + "</div>";
  }

  /** What a replaced element shows, inside its (already open) box. */
  function replacedContent(el, tag, isSvg, cs, r, g, ctx) {
    var c = contentBox(cs, g);
    var ts;
    if (isSvg) {
      var s = svgHtml(el, c);
      if (s) out.push(s);
      else {
        out.push('<div class="p" style="' + geo(c) + '"></div>');
        cover.push({ kind: "svg", r: r });
        flag("svg");
      }
    } else if (tag === "img") {
      var src = el.currentSrc || el.src || "";
      if (!el.complete || !el.naturalWidth || !src) return;
      var e = {
        el: el,
        src: src,
        g: c,
        r: r,
        scale: opts.scale * Math.abs(ctx.sx),
        fit: cs.objectFit || "fill",
        pos: cs.objectPosition || "50% 50%",
        data: null,
      };
      images.push(e);
      out.push(e);
    } else if (tag === "canvas") {
      var data;
      try {
        data = el.width && el.height ? el.toDataURL("image/png") : null;
      } catch {
        data = null;
      }
      if (data) out.push('<img class="i" alt="" style="' + geo(c) + '" src="' + escAttr(data) + '"/>');
      else if (el.width && el.height) {
        out.push('<div class="p" style="' + geo(c) + '"></div>');
        cover.push({ kind: "canvas", r: r });
        flag("canvas");
      }
    } else if (
      tag === "video" ||
      tag === "audio" ||
      tag === "iframe" ||
      tag === "object" ||
      tag === "embed"
    ) {
      out.push('<div class="p" style="' + geo(c) + '"></div>');
      cover.push({ kind: tag === "video" ? "video" : "embed", r: r });
      flag(tag === "video" ? "video" : "embed");
    } else if (tag === "input") {
      var type = (el.getAttribute("type") || "text").toLowerCase();
      var native = cs.appearance !== "none" && cs.webkitAppearance !== "none";
      if ((type === "checkbox" || type === "radio") && native) {
        // The state of a control is copied (it is part of the layout); what was typed never is. Drawn
        // by hand: Firefox paints no native checkbox inside an SVG picture.
        out.push(checkHtml(type === "radio", el.checked, cs, g));
      } else if (type === "submit" || type === "button" || type === "reset") {
        ts = textStyle(el);
        out.push(
          '<div class="b" style="' +
            geo(c) +
            'display:flex;align-items:center;justify-content:center;white-space:pre"><span class="' +
            ts.cls +
            '">' +
            escText(el.value || "") +
            "</span></div>",
        );
      }
    } else if (tag === "select") {
      var opt = el.selectedOptions && el.selectedOptions[0];
      if (opt && !el.multiple) {
        ts = textStyle(el);
        out.push(
          '<div class="b" style="' +
            geo(c) +
            'display:flex;align-items:center;white-space:pre;overflow:hidden"><span class="' +
            ts.cls +
            '">' +
            escText(opt.label || opt.textContent || "") +
            "</span></div>",
        );
      }
    } else if (tag === "progress" || tag === "meter") {
      out.push(
        "<" +
          tag +
          ' value="' +
          escAttr(el.getAttribute("value") || "0") +
          '" max="' +
          escAttr(el.getAttribute("max") || "1") +
          '" style="position:absolute;left:0;top:0;margin:0;width:' +
          px(g.w) +
          ";height:" +
          px(g.h) +
          ';"></' +
          tag +
          ">",
      );
    }
    // text inputs and textareas: the box only
  }

  var stack = [];
  function step() {
    var t = now();
    var n = 0;
    while (stack.length && !aborted) {
      var f = stack[stack.length - 1];
      if (f.i >= f.nodes.length) {
        stack.pop();
        if (f.after) emit(f, f.after);
        if (f.opened && f.close) out.push(f.close);
        continue;
      }
      var node = f.nodes[f.i++];
      try {
        if (node.nodeType === 1) visitElement(node, f);
        else if (node.nodeType === 3) visitText(node, f);
      } catch (err) {
        flag("errors");
        lastError = String(err);
      }
      if ((++n & 7) === 0 && now() - t > SLICE_MS) break;
    }
    var took = now() - t;
    stats.slices++;
    if (took > stats.maxSlice) stats.maxSlice = r2(took);
    if (stack.length && !aborted) return schedule(step);
    walked();
  }
  var channel = null;
  function schedule(fn) {
    if (typeof MessageChannel !== "function") return void win.setTimeout(fn, 0);
    if (!channel) {
      channel = new MessageChannel();
      channel.port1.onmessage = function () {
        var cb = channel.next;
        channel.next = null;
        if (cb) cb();
      };
    }
    channel.next = fn;
    channel.port2.postMessage(0);
  }

  // ───────── after the walk ─────────

  function walked() {
    timing.walk = r2(now() - t0);
    if (aborted) return finish({ ok: false, refused: aborted });
    var pending = images.length;
    if (!pending) return composed();
    var doneImages = false;
    function one() {
      if (--pending === 0 && !doneImages) {
        doneImages = true;
        timing.images = r2(now() - t0 - timing.walk);
        composed();
      }
    }
    for (var i = 0; i < images.length; i++) resolveImage(images[i], one);
  }

  /** Fonts: which web fonts the text uses, which of them are embedded in the page as `data:` and travel along. */
  function fonts() {
    var web = faces.web;
    var embedded = {};
    var css = "";
    var used = {};
    var usedUnderMark = {};
    for (var i = 0; i < classFonts.length; i++) {
      var list = String(classFonts[i] || "").split(",");
      for (var j = 0; j < list.length; j++) {
        var fam = normFamily(list[j]);
        if (web[fam]) {
          used[fam] = 1;
          if (underMark["t" + i]) usedUnderMark[fam] = 1;
          break;
        }
      }
    }
    for (var f in used) {
      var rules = faces.data[f];
      if (!rules) continue;
      var all = rules.join("");
      if (css.length + all.length > MAX_FONT_CSS) continue;
      css += all;
      embedded[f] = 1;
    }
    var fell = [];
    var fellUnderMark = false;
    for (var name in used)
      if (!embedded[name]) {
        fell.push(name);
        if (usedUnderMark[name]) fellUnderMark = true;
      }
    return { css: css, fell: fell, fellUnderMark: fellUnderMark, embedded: Object.keys(embedded) };
  }

  var fontInfo = null;
  var coverage = null;
  function area(r) {
    var l = Math.max(r.left, crop.x);
    var t = Math.max(r.top, crop.y);
    var rr = Math.min(r.right, crop.x + crop.w);
    var b = Math.min(r.bottom, crop.y + crop.h);
    return rr > l && b > t ? (rr - l) * (b - t) : 0;
  }
  function report() {
    return {
      visited: stats.visited,
      emitted: stats.emitted,
      lines: stats.lines,
      slices: stats.slices,
      maxSlice: stats.maxSlice,
      flags: flags,
      missing: coverage ? coverage.list : [],
      share: coverage ? coverage.share : 0,
      underMark: coverage ? coverage.underMark : false,
      fontsFellBack: fontInfo ? fontInfo.fell : [],
      fontFallbackUnderMark: fontInfo ? fontInfo.fellUnderMark : false,
      fontsEmbedded: fontInfo ? fontInfo.embedded : [],
      unsupported:
        (rec && rec.unsupported) || (opts.sourceShadow ? "declarative shadow root (source)" : null),
    };
  }

  function composed() {
    var body;
    try {
      var parts = [];
      for (var i = 0; i < out.length; i++)
        parts.push(typeof out[i] === "string" ? out[i] : imageHtml(out[i]));
      body = parts.join("");
    } catch (err) {
      return finish({ ok: false, error: "compose: " + err });
    }
    fontInfo = fonts();
    var total = 0;
    var under = false;
    var list = [];
    for (var c = 0; c < cover.length; c++) {
      var a = area(cover[c].r);
      if (!a) continue;
      total += a;
      var um = hit(cover[c].r, mark);
      if (um) under = true;
      list.push({
        kind: cover[c].kind,
        x: r2(cover[c].r.left - crop.x),
        y: r2(cover[c].r.top - crop.y),
        w: r2(cover[c].r.width),
        h: r2(cover[c].r.height),
        underMark: um,
      });
    }
    coverage = {
      list: list.slice(0, 40),
      share: r2(Math.min(1, total / (crop.w * crop.h))),
      underMark: under,
    };
    var refused =
      (rec && rec.unsupported) || opts.sourceShadow
        ? "unsupported-class"
        : under
          ? "under-mark"
          : coverage.share > MAX_SHARE
            ? "share"
            : null;
    if (refused && !opts.force) return finish({ ok: false, refused: refused });

    var hcs = win.getComputedStyle(doc.documentElement);
    var bcs = doc.body ? win.getComputedStyle(doc.body) : null;
    var bg = !transparent(hcs.backgroundColor)
      ? hcs.backgroundColor
      : bcs && !transparent(bcs.backgroundColor)
        ? bcs.backgroundColor
        : "Canvas";
    var scheme =
      hcs.colorScheme && hcs.colorScheme !== "normal" ? "color-scheme:" + hcs.colorScheme + ";" : "";
    var css = BASE_CSS + classCss.join("") + fontInfo.css;
    if (mode === "zoom")
      css += ".t{zoom:" + 1 / zoom + ";transform:scale(" + zoom + ");transform-origin:0 0}";
    var scaling = byZoom
      ? "zoom:" + pw / crop.w + ";"
      : "transform:scale(" + pw / crop.w + "," + ph / crop.h + ");transform-origin:0 0;";
    timing.scaling = mode;
    var svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="' +
      pw +
      '" height="' +
      ph +
      '">' +
      '<foreignObject x="0" y="0" width="' +
      pw +
      '" height="' +
      ph +
      '">' +
      '<div xmlns="' +
      XHTML +
      '" class="r" style="' +
      escAttr(
        "width:" + crop.w + "px;height:" + crop.h + "px;" + scaling + "background:" + bg + ";" + scheme,
      ) +
      '"><style>' +
      escText(css) +
      "</style>" +
      body +
      "</div></foreignObject></svg>";
    timing.compose = r2(now() - t0 - timing.walk - (timing.images || 0));
    timing.svgChars = svg.length;
    raster(svg, pw, ph, refused);
  }

  function raster(svg, pw, ph, refused) {
    var tr = now();
    var url;
    try {
      url = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
    } catch (err) {
      return finish({ ok: false, error: "encode: " + err });
    }
    var img = new win.Image();
    var settled = false;
    function fail(why) {
      if (settled) return;
      settled = true;
      finish({ ok: false, error: why });
    }
    img.onerror = function () {
      fail("the picture did not load");
    };
    // Engines decode images and fonts inside an SVG picture lazily: a first draw can miss them
    // (WebKit did, for a large embedded image). So with such content the picture is drawn again
    // until two draws in a row give the same pixels.
    var settles = /<img |url\(|@font-face/.test(svg);
    var fixed = opts.draws > 0;
    var maxDraws = fixed ? opts.draws : settles ? 6 : 1;
    var minDraws = fixed ? opts.draws : settles ? 2 : 1;
    function signature(canvas) {
      try {
        var c = doc.createElement("canvas");
        c.width = 64;
        c.height = 64;
        var g = c.getContext("2d");
        g.drawImage(canvas, 0, 0, 64, 64);
        var d = g.getImageData(0, 0, 64, 64).data;
        var sig = "";
        for (var i = 0; i < d.length; i += 4)
          sig += String.fromCharCode(d[i] >> 2, d[i + 1] >> 2, d[i + 2] >> 2);
        return sig;
      } catch {
        return "";
      }
    }
    img.onload = function () {
      if (settled) return;
      function draw(n, before) {
        var td = now();
        var canvas;
        try {
          canvas = doc.createElement("canvas");
          canvas.width = pw;
          canvas.height = ph;
          var g = canvas.getContext("2d");
          g.fillStyle = "#fff";
          g.fillRect(0, 0, pw, ph);
          g.drawImage(img, 0, 0);
        } catch (err) {
          return fail("draw: " + err);
        }
        timing.draw = r2(Math.max(timing.draw || 0, now() - td));
        var sig = maxDraws > 1 && !fixed ? signature(canvas) : "";
        if (n < maxDraws && (n < minDraws || sig !== before))
          return void win.setTimeout(function () {
            draw(n + 1, sig);
          }, 50);
        timing.draws = n;
        timing.settled = fixed || maxDraws === 1 || sig === before;
        timing.raster = r2(now() - tr);
        exportCanvas(canvas, pw, ph, refused);
      }
      draw(1, null);
    };
    win.setTimeout(function () {
      fail("timeout");
    }, 8000);
    img.src = url;
  }

  function exportCanvas(canvas, pw, ph, refused) {
    var te = now();
    var qualities = [0.85, 0.7, 0.55, 0.4];
    function attempt(i) {
      var cb = function (blob) {
        if (!blob) return finish({ ok: false, error: "no blob" });
        if (blob.size > MAX_BYTES && i + 1 < qualities.length) return attempt(i + 1);
        var fr = new win.FileReader();
        fr.onerror = function () {
          finish({ ok: false, error: "read" });
        };
        fr.onload = function () {
          timing.encode = r2(now() - te);
          var result = {
            ok: true,
            bytes: fr.result,
            mime: blob.type,
            width: pw,
            height: ph,
            quality: qualities[i],
          };
          if (refused) result.wouldRefuse = refused;
          if (opts.probes) result.probes = probes();
          finish(result);
        };
        fr.readAsArrayBuffer(blob);
      };
      try {
        canvas.toBlob(cb, "image/jpeg", qualities[i]);
      } catch (err) {
        finish({ ok: false, error: "export: " + err });
      }
    }
    attempt(0);
  }

  /** Spike only: where the fixture's reference points are (elements with `data-probe`), relative to the crop. */
  function probes() {
    var list = [];
    function collect(root) {
      var els = root.querySelectorAll("[data-probe]");
      for (var i = 0; i < els.length && list.length < 20; i++) {
        var r = els[i].getBoundingClientRect();
        list.push({
          name: String(els[i].getAttribute("data-probe")).slice(0, 20),
          kind: els[i].getAttribute("data-probe-kind") === "text" ? "text" : "box",
          x: r2(r.left - crop.x),
          y: r2(r.top - crop.y),
          w: r2(r.width),
          h: r2(r.height),
        });
      }
    }
    try {
      collect(doc);
    } catch {
      /* ignore */
    }
    return list;
  }

  function begin() {
    faces = readFaces();
    stack.push({
      nodes: [doc.documentElement],
      i: 0,
      ctx: { ox: crop.x, oy: crop.y, sx: 1, sy: 1 },
      parent: null,
      hit: true,
      opened: true,
      open: "",
      close: "",
    });
    step();
  }
  // Web fonts still loading would be captured as their fallback while the page is about to change:
  // wait for them first (but not for long: a font that never arrives is reported as a fallback).
  var started = false;
  function go() {
    if (started) return;
    started = true;
    timing.fontWait = r2(now() - t0);
    try {
      begin();
    } catch (err) {
      finish({ ok: false, error: String(err) });
    }
  }
  try {
    if (doc.fonts && doc.fonts.status === "loading" && doc.fonts.ready) {
      doc.fonts.ready.then(go, go);
      win.setTimeout(go, FONT_WAIT_MS);
    } else go();
  } catch {
    go();
  }
}
