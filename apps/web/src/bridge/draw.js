/*
 * Drawing shapes → SVG, shared by the bridge (inlined into the document frame by frame-html.ts) and
 * the app (thumbnails in thread cards and previews), so a sketch looks the same in both.
 *
 * Plain ES5 and only `export function` declarations (see `inlineModule` in frame-html.ts); pure: no DOM.
 *
 * Shapes are stored in units of 1/UNITS of their base element's box (see `DRAW_UNITS` in
 * @sharedoc/shared). Everything here takes a `box` {w, h}: the size in px that box has where the
 * shape is rendered, and returns px relative to the box's top-left corner.
 */

var UNITS = 10000;
var COLORS = {
  red: "#e03131",
  orange: "#f08c00",
  green: "#2f9e44",
  blue: "#1971c2",
  purple: "#9c36b5",
  black: "#1e1e1e",
};
var WIDTHS = [0, 2, 4, 7];
var FONTS = [0, 14, 18, 26];

/** Hex colour of a palette name (red for anything unknown). */
export function colorOf(name) {
  return COLORS[name] || COLORS.red;
}

/** Stroke width in px for size 1 | 2 | 3 at `scale` (default 1). */
export function strokeWidthOf(size, scale) {
  return (WIDTHS[size] || WIDTHS[2]) * (scale || 1);
}

/** Font size in px of a text label of size 1 | 2 | 3 at `scale` (default 1). */
export function fontSizeOf(size, scale) {
  return (FONTS[size] || FONTS[2]) * (scale || 1);
}

/**
 * How much stroke widths and labels scale when a sketch made on a box of size `madeOn` is rendered
 * on `box`: the geometric mean of both axes, kept within 0.5..2 so ink never vanishes or floods.
 */
export function drawScale(madeOn, box) {
  if (!madeOn || !box || !(madeOn.w > 0) || !(madeOn.h > 0)) return 1;
  var s = Math.sqrt((box.w / madeOn.w) * (box.h / madeOn.h));
  if (!isFinite(s) || s <= 0) return 1;
  return s < 0.5 ? 0.5 : s > 2 ? 2 : s;
}

/** Units → px along an axis of `extent` px. */
export function toPx(units, extent) {
  return (units / UNITS) * extent;
}

/** px along an axis of `extent` px → units (rounded; 0 for an empty axis). */
export function toUnits(px, extent) {
  return extent > 0 ? Math.round((px / extent) * UNITS) : 0;
}

function num(n) {
  return Math.round(n * 100) / 100;
}

/** Smooth path through `pts` ([x0,y0,x1,y1,…] in px): quadratic curves through the midpoints. */
function smoothPath(pts) {
  var n = pts.length / 2;
  if (n < 1) return "";
  var d = "M" + num(pts[0]) + " " + num(pts[1]);
  if (n === 1) return d + "l0.01 0";
  if (n === 2) return d + "L" + num(pts[2]) + " " + num(pts[3]);
  for (var i = 1; i < n - 1; i++) {
    var mx = (pts[2 * i] + pts[2 * i + 2]) / 2;
    var my = (pts[2 * i + 1] + pts[2 * i + 3]) / 2;
    d += "Q" + num(pts[2 * i]) + " " + num(pts[2 * i + 1]) + " " + num(mx) + " " + num(my);
  }
  return d + "L" + num(pts[2 * n - 2]) + " " + num(pts[2 * n - 1]);
}

/**
 * The SVG nodes that draw `shape` on a box of `box` px, in px relative to the box's top-left:
 *   { type: "path", d, stroke, strokeWidth, fill }   (stroke or fill may be "none")
 *   { type: "text", x, y, text, fill, fontSize }      (x = left edge, y = alphabetic baseline)
 * Callers draw paths with round caps and joins and labels in a sans-serif of weight 600.
 */
export function shapeNodes(shape, box, scale) {
  var color = colorOf(shape.color);
  var sw = strokeWidthOf(shape.size, scale);
  var w = box.w;
  var h = box.h;
  if (shape.kind === "path") {
    var pts = [];
    for (var i = 0; i + 1 < shape.points.length; i += 2) {
      pts.push(toPx(shape.points[i], w), toPx(shape.points[i + 1], h));
    }
    return [{ type: "path", d: smoothPath(pts), stroke: color, strokeWidth: sw, fill: "none" }];
  }
  if (shape.kind === "line" || shape.kind === "arrow") {
    var x1 = toPx(shape.x1, w);
    var y1 = toPx(shape.y1, h);
    var x2 = toPx(shape.x2, w);
    var y2 = toPx(shape.y2, h);
    var d = "M" + num(x1) + " " + num(y1) + "L" + num(x2) + " " + num(y2);
    if (shape.kind === "arrow") {
      var len = Math.sqrt((x2 - x1) * (x2 - x1) + (y2 - y1) * (y2 - y1));
      if (len > 0.5) {
        var head = Math.min(len * 0.45, 6 + sw * 3);
        var a = Math.atan2(y2 - y1, x2 - x1);
        var spread = 0.5;
        d +=
          "M" +
          num(x2 - head * Math.cos(a - spread)) +
          " " +
          num(y2 - head * Math.sin(a - spread)) +
          "L" +
          num(x2) +
          " " +
          num(y2) +
          "L" +
          num(x2 - head * Math.cos(a + spread)) +
          " " +
          num(y2 - head * Math.sin(a + spread));
      }
    }
    return [{ type: "path", d: d, stroke: color, strokeWidth: sw, fill: "none" }];
  }
  if (shape.kind === "rect" || shape.kind === "ellipse") {
    var x = toPx(shape.x, w);
    var y = toPx(shape.y, h);
    var bw = toPx(shape.w, w);
    var bh = toPx(shape.h, h);
    var bd;
    if (shape.kind === "rect") {
      var r = Math.min(6 * (scale || 1), bw / 4, bh / 4);
      bd =
        "M" +
        num(x + r) +
        " " +
        num(y) +
        "h" +
        num(bw - 2 * r) +
        "q" +
        num(r) +
        " 0 " +
        num(r) +
        " " +
        num(r) +
        "v" +
        num(bh - 2 * r) +
        "q0 " +
        num(r) +
        " " +
        num(-r) +
        " " +
        num(r) +
        "h" +
        num(-(bw - 2 * r)) +
        "q" +
        num(-r) +
        " 0 " +
        num(-r) +
        " " +
        num(-r) +
        "v" +
        num(-(bh - 2 * r)) +
        "q0 " +
        num(-r) +
        " " +
        num(r) +
        " " +
        num(-r) +
        "z";
    } else {
      var rx = bw / 2;
      var ry = bh / 2;
      bd =
        "M" +
        num(x) +
        " " +
        num(y + ry) +
        "a" +
        num(rx) +
        " " +
        num(ry) +
        " 0 1 0 " +
        num(bw) +
        " 0a" +
        num(rx) +
        " " +
        num(ry) +
        " 0 1 0 " +
        num(-bw) +
        " 0z";
    }
    return [{ type: "path", d: bd, stroke: color, strokeWidth: sw, fill: "none" }];
  }
  if (shape.kind === "text") {
    var fs = fontSizeOf(shape.size, scale);
    return [
      {
        type: "text",
        x: toPx(shape.x, w),
        y: toPx(shape.y, h) + fs * 0.82,
        text: String(shape.text),
        fill: color,
        fontSize: fs,
      },
    ];
  }
  return [];
}

/** Bounding box {x, y, w, h} in px of `shape` on a box of `box` px, stroke width included. */
export function shapeBounds(shape, box, scale) {
  var w = box.w;
  var h = box.h;
  var pad = strokeWidthOf(shape.size, scale) / 2;
  var minX = Infinity;
  var minY = Infinity;
  var maxX = -Infinity;
  var maxY = -Infinity;
  function add(x, y) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  if (shape.kind === "path") {
    for (var i = 0; i + 1 < shape.points.length; i += 2)
      add(toPx(shape.points[i], w), toPx(shape.points[i + 1], h));
  } else if (shape.kind === "line" || shape.kind === "arrow") {
    add(toPx(shape.x1, w), toPx(shape.y1, h));
    add(toPx(shape.x2, w), toPx(shape.y2, h));
    if (shape.kind === "arrow") pad += 3 + pad * 3;
  } else if (shape.kind === "rect" || shape.kind === "ellipse") {
    add(toPx(shape.x, w), toPx(shape.y, h));
    add(toPx(shape.x + shape.w, w), toPx(shape.y + shape.h, h));
  } else if (shape.kind === "text") {
    var fs = fontSizeOf(shape.size, scale);
    var tx = toPx(shape.x, w);
    var ty = toPx(shape.y, h);
    add(tx, ty);
    // an estimate: the real width depends on the font the label is drawn in
    add(tx + String(shape.text).length * fs * 0.6, ty + fs * 1.2);
    pad = 0;
  }
  if (minX === Infinity) return null;
  return { x: minX - pad, y: minY - pad, w: maxX - minX + 2 * pad, h: maxY - minY + 2 * pad };
}

/** Bounding box of all `shapes` (see `shapeBounds`), null when there are none. */
export function shapesBounds(shapes, box, scale) {
  var out = null;
  for (var i = 0; i < shapes.length; i++) {
    var b = shapeBounds(shapes[i], box, scale);
    if (!b) continue;
    if (!out) {
      out = b;
      continue;
    }
    var x2 = Math.max(out.x + out.w, b.x + b.w);
    var y2 = Math.max(out.y + out.h, b.y + b.h);
    out.x = Math.min(out.x, b.x);
    out.y = Math.min(out.y, b.y);
    out.w = x2 - out.x;
    out.h = y2 - out.y;
  }
  return out;
}
