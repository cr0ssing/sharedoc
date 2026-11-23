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
  return Object.prototype.hasOwnProperty.call(COLORS, name) ? COLORS[name] : COLORS.red;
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
    var pts = pathPx(shape, box);
    if (hasPressure(shape)) {
      return [
        {
          type: "path",
          d: strokeOutline(pts, shape.pressure, sw),
          stroke: "none",
          strokeWidth: 0,
          fill: color,
        },
      ];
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
    if (hasPressure(shape)) pad = pressureWidth(strokeWidthOf(shape.size, scale), 100) / 2;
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

// ───────────────────────────── freehand strokes ─────────────────────────────

/** A path shape's points in px on `box` ([x0,y0,x1,y1,…]). */
function pathPx(shape, box) {
  var pts = [];
  for (var i = 0; i + 1 < shape.points.length; i += 2) {
    pts.push(toPx(shape.points[i], box.w), toPx(shape.points[i + 1], box.h));
  }
  return pts;
}

function hasPressure(shape) {
  return !!shape.pressure && shape.pressure.length > 0 && shape.pressure.length * 2 === shape.points.length;
}

/**
 * Width in px of a pen stroke of nominal width `width` at `pressure` 0..100: thin when touched
 * lightly, about `width` at medium pressure, at most 1.7 × `width`.
 */
export function pressureWidth(width, pressure) {
  var p = pressure / 100;
  if (!(p >= 0)) p = 0.5;
  if (p > 1) p = 1;
  return width * (0.3 + 1.4 * p);
}

/**
 * Smooth a freehand stroke: each inner point moves towards its neighbours (weights 1-2-1), `passes`
 * times; the end points stay. `pressure` (optional, one entry per point) is smoothed the same way.
 * Returns { points, pressure } (pressure null when none was given).
 */
export function smoothStroke(points, pressure, passes) {
  var pts = points.slice();
  var pr = pressure ? pressure.slice() : null;
  var n = pts.length / 2;
  for (var k = 0; k < (passes || 0) && n > 2; k++) {
    var next = pts.slice();
    var nextPr = pr ? pr.slice() : null;
    for (var i = 1; i < n - 1; i++) {
      next[2 * i] = (pts[2 * i - 2] + 2 * pts[2 * i] + pts[2 * i + 2]) / 4;
      next[2 * i + 1] = (pts[2 * i - 1] + 2 * pts[2 * i + 1] + pts[2 * i + 3]) / 4;
      if (pr) nextPr[i] = (pr[i - 1] + 2 * pr[i] + pr[i + 1]) / 4;
    }
    pts = next;
    pr = nextPr;
  }
  return { points: pts, pressure: pr };
}

function segDist2(px, py, ax, ay, bx, by) {
  var dx = bx - ax;
  var dy = by - ay;
  var l2 = dx * dx + dy * dy;
  var t = l2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  var qx = ax + t * dx - px;
  var qy = ay + t * dy - py;
  return qx * qx + qy * qy;
}

/**
 * Ramer–Douglas–Peucker: drop points closer than `tolerance` px to the line through their kept
 * neighbours (and exact repeats). Keeps the first and last point. Returns { points, pressure }.
 */
export function simplifyStroke(points, pressure, tolerance) {
  var n = points.length / 2;
  // drop repeated points first (a resting pen reports the same position many times)
  var idx = [];
  for (var i = 0; i < n; i++) {
    var last = idx.length ? idx[idx.length - 1] : -1;
    if (last >= 0 && points[2 * i] === points[2 * last] && points[2 * i + 1] === points[2 * last + 1]) {
      if (pressure && pressure[i] > pressure[last]) idx[idx.length - 1] = i;
      continue;
    }
    idx.push(i);
  }
  var m = idx.length;
  var keep = [];
  for (var j = 0; j < m; j++) keep.push(m <= 2);
  if (m > 2) {
    var tol2 = tolerance * tolerance;
    keep[0] = true;
    keep[m - 1] = true;
    var stack = [0, m - 1];
    while (stack.length) {
      var b = stack.pop();
      var a = stack.pop();
      var ax = points[2 * idx[a]];
      var ay = points[2 * idx[a] + 1];
      var bx = points[2 * idx[b]];
      var by = points[2 * idx[b] + 1];
      var worst = -1;
      var worstD = tol2;
      for (var k = a + 1; k < b; k++) {
        var d = segDist2(points[2 * idx[k]], points[2 * idx[k] + 1], ax, ay, bx, by);
        if (d > worstD) {
          worstD = d;
          worst = k;
        }
      }
      if (worst > 0) {
        keep[worst] = true;
        stack.push(a, worst, worst, b);
      }
    }
  }
  var outPts = [];
  var outPr = pressure ? [] : null;
  for (var q = 0; q < m; q++) {
    if (!keep[q]) continue;
    outPts.push(points[2 * idx[q]], points[2 * idx[q] + 1]);
    if (outPr) outPr.push(pressure[idx[q]]);
  }
  return { points: outPts, pressure: outPr };
}

/**
 * A raw freehand stroke (px) made ready to store: smoothed, then simplified with `tolerance` px,
 * raised until at most `maxPoints` points remain. Null when not even its end points fit.
 */
export function fitStroke(points, pressure, maxPoints, tolerance) {
  var n = points.length / 2;
  if (n < 1 || maxPoints < 1) return null;
  var s = smoothStroke(points, pressure, n > 4 ? 2 : 0);
  var tol = tolerance > 0 ? tolerance : 0.5;
  var r = simplifyStroke(s.points, s.pressure, tol);
  for (var guard = 0; r.points.length / 2 > maxPoints && guard < 40; guard++) {
    tol *= 1.6;
    r = simplifyStroke(s.points, s.pressure, tol);
  }
  if (r.points.length / 2 > maxPoints) return null;
  return r;
}

/**
 * Points along the curve `smoothPath` draws through `pts` (quadratic curves through the midpoints),
 * about every `step` px, with the pressure interpolated along it: [x, y, pressure, …].
 */
function sampleCurve(pts, pr, step) {
  var n = pts.length / 2;
  var out = [pts[0], pts[1], pr[0]];
  if (n === 1) return out;
  function seg(x0, y0, p0, cx, cy, cp, x1, y1, p1, quad) {
    var len = Math.sqrt((cx - x0) * (cx - x0) + (cy - y0) * (cy - y0));
    len += Math.sqrt((x1 - cx) * (x1 - cx) + (y1 - cy) * (y1 - cy));
    var k = Math.max(1, Math.min(24, Math.ceil(len / step)));
    for (var j = 1; j <= k; j++) {
      var t = j / k;
      var u = 1 - t;
      if (quad) {
        out.push(
          u * u * x0 + 2 * u * t * cx + t * t * x1,
          u * u * y0 + 2 * u * t * cy + t * t * y1,
          u * u * p0 + 2 * u * t * cp + t * t * p1,
        );
      } else {
        out.push(u * x0 + t * x1, u * y0 + t * y1, u * p0 + t * p1);
      }
    }
  }
  if (n === 2) {
    seg(pts[0], pts[1], pr[0], pts[0], pts[1], pr[0], pts[2], pts[3], pr[1], false);
    return out;
  }
  var x = pts[0];
  var y = pts[1];
  var p = pr[0];
  for (var i = 1; i < n - 1; i++) {
    var mx = (pts[2 * i] + pts[2 * i + 2]) / 2;
    var my = (pts[2 * i + 1] + pts[2 * i + 3]) / 2;
    var mp = (pr[i] + pr[i + 1]) / 2;
    seg(x, y, p, pts[2 * i], pts[2 * i + 1], pr[i], mx, my, mp, true);
    x = mx;
    y = my;
    p = mp;
  }
  seg(x, y, p, x, y, p, pts[2 * n - 2], pts[2 * n - 1], pr[n - 1], false);
  return out;
}

/**
 * Filled outline (SVG path data) of a pen stroke through `pts` (px) whose width follows `pressure`
 * (0..100 per point) around the nominal `width`: the same centre line as `smoothPath`, with round
 * caps at both ends.
 */
export function strokeOutline(pts, pressure, width) {
  var n = pts.length / 2;
  if (n < 1) return "";
  var pr = [];
  for (var i = 0; i < n; i++) pr.push(pressure && pressure[i] >= 0 ? pressure[i] : 50);
  var smp = sampleCurve(pts, pr, Math.max(1, width / 2));
  var m = smp.length / 3;
  if (m === 1 || (m === 2 && smp[0] === smp[3] && smp[1] === smp[4])) {
    var r0 = pressureWidth(width, smp[2]) / 2;
    return (
      "M" +
      num(smp[0] - r0) +
      " " +
      num(smp[1]) +
      "a" +
      num(r0) +
      " " +
      num(r0) +
      " 0 1 0 " +
      num(2 * r0) +
      " 0a" +
      num(r0) +
      " " +
      num(r0) +
      " 0 1 0 " +
      num(-2 * r0) +
      " 0z"
    );
  }
  var left = [];
  var right = [];
  var tx = 1;
  var ty = 0;
  var tans = [];
  for (var k = 0; k < m; k++) {
    var a = k > 0 ? k - 1 : k;
    var b = k < m - 1 ? k + 1 : k;
    var dx = smp[3 * b] - smp[3 * a];
    var dy = smp[3 * b + 1] - smp[3 * a + 1];
    var l = Math.sqrt(dx * dx + dy * dy);
    if (l > 1e-6) {
      tx = dx / l;
      ty = dy / l;
    }
    tans.push(tx, ty);
    var r = pressureWidth(width, smp[3 * k + 2]) / 2;
    left.push(smp[3 * k] - ty * r, smp[3 * k + 1] + tx * r);
    right.push(smp[3 * k] + ty * r, smp[3 * k + 1] - tx * r);
  }
  function cap(k, dir) {
    // half circle around sample k from one side to the other, bulging along dir × tangent
    var cx = smp[3 * k];
    var cy = smp[3 * k + 1];
    var r = pressureWidth(width, smp[3 * k + 2]) / 2;
    var ux = tans[2 * k] * dir;
    var uy = tans[2 * k + 1] * dir;
    // normal of the side we start on: end cap starts on the left (-ty, tx), start cap on the right
    var nx = -uy;
    var ny = ux;
    var s = "";
    for (var j = 1; j < 8; j++) {
      var th = (j / 8) * Math.PI;
      s += "L" + num(cx + r * (nx * Math.cos(th) + ux * Math.sin(th))) + " ";
      s += num(cy + r * (ny * Math.cos(th) + uy * Math.sin(th)));
    }
    return s;
  }
  var d = "M" + num(left[0]) + " " + num(left[1]);
  for (var q = 1; q < m; q++) d += "L" + num(left[2 * q]) + " " + num(left[2 * q + 1]);
  d += cap(m - 1, 1);
  for (var w = m - 1; w >= 0; w--) d += "L" + num(right[2 * w]) + " " + num(right[2 * w + 1]);
  d += cap(0, -1);
  return d + "z";
}

// ───────────────────────────── geometry helpers ─────────────────────────────

/** (dx, dy) turned to the nearest multiple of `stepDeg` degrees, same length: [dx, dy]. */
export function snapAngle(dx, dy, stepDeg) {
  var len = Math.sqrt(dx * dx + dy * dy);
  if (!(len > 0)) return [0, 0];
  var step = ((stepDeg || 15) * Math.PI) / 180;
  var a = Math.round(Math.atan2(dy, dx) / step) * step;
  var x = len * Math.cos(a);
  var y = len * Math.sin(a);
  return [Math.abs(x) < 1e-9 ? 0 : x, Math.abs(y) < 1e-9 ? 0 : y];
}

/** (dx, dy) made square (the larger side wins), keeping the direction of each axis: [dx, dy]. */
export function squareDelta(dx, dy) {
  var s = Math.max(Math.abs(dx), Math.abs(dy));
  return [dx < 0 ? -s : s, dy < 0 ? -s : s];
}

/**
 * Distance in px from (x, y) (px relative to the box's top-left) to the ink of `shape` on `box`:
 * 0 on the ink, else the gap to its edge. Rectangles and ellipses are ink only along their outline;
 * a text label counts as its whole box.
 */
export function shapeDistance(shape, box, scale, x, y) {
  var hw = strokeWidthOf(shape.size, scale) / 2;
  var best = Infinity;
  function segs(pts, closed) {
    var n = pts.length / 2;
    if (n === 1) best = Math.min(best, segDist2(x, y, pts[0], pts[1], pts[0], pts[1]));
    for (var i = 0; i + 1 < n; i++)
      best = Math.min(best, segDist2(x, y, pts[2 * i], pts[2 * i + 1], pts[2 * i + 2], pts[2 * i + 3]));
    if (closed && n > 2)
      best = Math.min(best, segDist2(x, y, pts[2 * n - 2], pts[2 * n - 1], pts[0], pts[1]));
  }
  if (shape.kind === "path") {
    if (hasPressure(shape)) hw = pressureWidth(hw * 2, 100) / 2;
    segs(pathPx(shape, box), false);
  } else if (shape.kind === "line" || shape.kind === "arrow") {
    var x1 = toPx(shape.x1, box.w);
    var y1 = toPx(shape.y1, box.h);
    var x2 = toPx(shape.x2, box.w);
    var y2 = toPx(shape.y2, box.h);
    segs([x1, y1, x2, y2], false);
    if (shape.kind === "arrow") {
      var nodes = shapeNodes(shape, box, scale);
      var m = /M[^M]*$/.exec(nodes[0].d);
      var head = m ? m[0].replace(/[ML]/g, " ").trim().split(/\s+/).map(Number) : [];
      if (head.length === 6) segs(head, false);
    }
  } else if (shape.kind === "rect") {
    var rx = toPx(shape.x, box.w);
    var ry = toPx(shape.y, box.h);
    var rw = toPx(shape.w, box.w);
    var rh = toPx(shape.h, box.h);
    segs([rx, ry, rx + rw, ry, rx + rw, ry + rh, rx, ry + rh], true);
  } else if (shape.kind === "ellipse") {
    var ex = toPx(shape.x + shape.w / 2, box.w);
    var ey = toPx(shape.y + shape.h / 2, box.h);
    var erx = toPx(shape.w, box.w) / 2;
    var ery = toPx(shape.h, box.h) / 2;
    var ring = [];
    for (var k = 0; k < 64; k++) {
      var a = (k / 64) * 2 * Math.PI;
      ring.push(ex + erx * Math.cos(a), ey + ery * Math.sin(a));
    }
    segs(ring, true);
  } else if (shape.kind === "text") {
    var b = shapeBounds(shape, box, scale);
    if (!b) return Infinity;
    var dx = Math.max(b.x - x, 0, x - (b.x + b.w));
    var dy = Math.max(b.y - y, 0, y - (b.y + b.h));
    return Math.sqrt(dx * dx + dy * dy);
  } else {
    return Infinity;
  }
  return Math.max(0, Math.sqrt(best) - hw);
}
