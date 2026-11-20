import type { PageContent } from "@sharedoc/shared";
import { hasBridgeMarker, newChannelToken, scriptJson } from "./frame-html";

/**
 * Printing (Download → PDF) runs in two throwaway frames:
 *
 * 1. Snapshot: the page with a small helper in place of the bridge, in the viewer's sandbox
 *    (`allow-scripts` only, document CSP). The document's scripts run as usual; once it settled, the
 *    helper serialises the rendered DOM (canvases → images, form state → attributes, scripts and
 *    handlers dropped) and posts it.
 * 2. Print: the snapshot behind a trusted prefix — a nonce-only CSP `<meta>` and the print helper —
 *    in a sandbox that also has `allow-modals` (`print()` needs it). The snapshot is document-
 *    controlled (its scripts could have shaped it), so the CSP is what keeps any of it from running:
 *    only the app's own nonce'd helper can open dialogs. The app never parses the snapshot itself —
 *    untrusted markup is only ever parsed inside the opaque-origin frames.
 */

/** The snapshot helper: posts `{type:"snapshot", data:{html, standards}}` once the page settled. */
export function buildSnapshotHtml(page: Pick<PageContent, "html" | "bridgeMarker">, token: string): string {
  if (!hasBridgeMarker(page)) throw new Error("The page could not be prepared for printing.");
  const code = `(function () {
  var token = ${scriptJson(token)};
  var parentWin = window.parent;
  var me = document.currentScript;
  if (me && me.parentNode) me.parentNode.removeChild(me);
  function toArray(list) { return Array.prototype.slice.call(list); }
  function snapshot() {
    var clone = document.documentElement.cloneNode(true);
    var live = toArray(document.getElementsByTagName("canvas"));
    toArray(clone.getElementsByTagName("canvas")).forEach(function (copy, i) {
      var src = live[i];
      if (!src) return;
      try {
        var img = document.createElement("img");
        img.src = src.toDataURL("image/png");
        for (var a = 0; a < copy.attributes.length; a++) img.setAttribute(copy.attributes[a].name, copy.attributes[a].value);
        img.setAttribute("width", String(src.width));
        img.setAttribute("height", String(src.height));
        var box = src.getBoundingClientRect();
        if (!img.style.width) img.style.width = box.width + "px";
        if (!img.style.height) img.style.height = box.height + "px";
        copy.parentNode.replaceChild(img, copy);
      } catch (e) { /* tainted canvas: keep it blank */ }
    });
    var liveFields = toArray(document.querySelectorAll("input, textarea, select"));
    toArray(clone.querySelectorAll("input, textarea, select")).forEach(function (copy, i) {
      var src = liveFields[i];
      if (!src) return;
      if (src.tagName === "TEXTAREA") copy.textContent = src.value;
      else if (src.tagName === "SELECT") {
        toArray(copy.options).forEach(function (o, j) {
          if (src.options[j] && src.options[j].selected) o.setAttribute("selected", "");
          else o.removeAttribute("selected");
        });
      } else if (src.type === "checkbox" || src.type === "radio") {
        if (src.checked) copy.setAttribute("checked", ""); else copy.removeAttribute("checked");
      } else copy.setAttribute("value", src.value);
    });
    // Not a security boundary (the print frame's CSP is): keeps the printout free of CSP noise.
    toArray(clone.querySelectorAll("script, iframe, frame, frameset, object, embed, base, meta[http-equiv], meta[name=referrer]"))
      .forEach(function (el) { el.parentNode.removeChild(el); });
    toArray(clone.querySelectorAll("*")).forEach(function (el) {
      toArray(el.attributes).forEach(function (attr) {
        if (/^on/i.test(attr.name)) el.removeAttribute(attr.name);
      });
      // Off-screen lazy images would never load before printing.
      if (el.localName === "img") el.removeAttribute("loading");
    });
    return { html: clone.outerHTML, standards: document.compatMode === "CSS1Compat" };
  }
  window.addEventListener("load", function () {
    // Let the document's own scripts finish rendering (charts, highlighting, entry animations).
    setTimeout(function () {
      var data = null;
      try { data = snapshot(); } catch (e) { /* reported as failure below */ }
      parentWin.postMessage({ __sd: token, type: data ? "snapshot" : "failed", data: data }, "*");
    }, 800);
  });
})();`;
  const [before, after] = page.html.split(page.bridgeMarker);
  return `${before}<script data-sharedoc>${code.replace(/<\/script/gi, "<\\/script")}</script>${after}`;
}

/**
 * The print frame's CSP: the document CSP (see the server's `DOC_CSP`), except that scripts run
 * only with the nonce of the app's print helper — no document scripts, handlers, eval or
 * `javascript:` URLs.
 */
function printCsp(nonce: string) {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    "style-src 'unsafe-inline' https:",
    "img-src https: data:",
    "font-src https: data:",
    "media-src https: data:",
    "connect-src 'none'",
    "worker-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join("; ");
}

/**
 * The print document: a trusted prefix, then the snapshot as is. The prefix comes first in the
 * byte stream, so the parser puts the CSP `<meta>` and the helper at the start of <head> before
 * any snapshot markup (whose own `<html>`/`<head>` tags merely merge into the open elements), and
 * the CSP governs all of it.
 *
 * The helper reports `ready` once loaded (fonts included), opens the dialog when the parent sends
 * `print`, and from then on reports `printing` (dialog opened), `printed` (closed) or `failed` (the
 * browser declined); print events before `print` (e.g. the whole app tab being printed) are
 * ignored. `status` asks it to report where it is: `idle`, `waiting` (dialog open), or the final
 * `printed` / `failed` again.
 */
export function buildPrintHtml(snapshot: { html: string; standards: boolean }, token: string): string {
  const nonce = newChannelToken();
  const helper = `(function () {
  var token = ${scriptJson(token)};
  var parentWin = window.parent;
  var fonts = document.fonts;
  var started = false, opened = false, result = null;
  function post(type) { parentWin.postMessage({ __sd: token, type: type, data: null }, "*"); }
  function finish(type) { if (!result) { result = type; post(type); } }
  window.addEventListener("beforeprint", function () {
    if (started && !opened) { opened = true; post("printing"); }
  });
  window.addEventListener("afterprint", function () { if (opened) finish("printed"); });
  window.addEventListener("message", function (e) {
    var d = e.data;
    if (e.source !== parentWin || !d || d.__sd !== token) return;
    if (d.type === "status") {
      post(result || (opened ? "waiting" : started ? "starting" : "idle"));
      return;
    }
    if (d.type !== "print" || started) return;
    started = true;
    try { window.print(); } catch (err) { finish("failed"); return; }
    // No beforeprint shortly after print(): the browser declined to print (blocked or disabled).
    setTimeout(function () { if (!opened) finish("failed"); }, 1000);
  });
  window.addEventListener("load", function () {
    var ready = fonts && fonts.ready;
    (ready && ready.then ? ready.then(null, function () {}) : Promise.resolve()).then(function () { post("ready"); });
  });
})();`;
  const prefix =
    `<meta http-equiv="Content-Security-Policy" content="${printCsp(nonce)}">` +
    `<meta name="referrer" content="no-referrer">` +
    `<script nonce="${nonce}">${helper.replace(/<\/script/gi, "<\\/script")}</script>`;
  return `${snapshot.standards ? "<!doctype html>" : ""}${prefix}${snapshot.html}`;
}
