/**
 * The URL a sandboxed frame (document, miniature, print) loads its prepared HTML from.
 *
 * Normally a `blob:` URL: short, and inside the document `location`, `baseURI` and `URL` are
 * `blob:<app origin>/<uuid>`, so the document never learns the share link (as it would from
 * `srcdoc`, whose base URL is the viewer's URL).
 *
 * On iOS and iPadOS a `data:` URL instead. Every browser there is WebKit inside an app, and the app
 * decides about each navigation: Firefox for iOS cancels every `blob:` navigation, in any frame, and
 * hands it to its downloader (`handleWebURLNavigation` in firefox-ios' BrowserViewController+
 * WebViewDelegates.swift), so the frame stayed empty and the page was downloaded. It lets `data:`
 * through in subframes (it filters `data:` only for the main frame), and so does Safari. Other
 * platforms keep `blob:`: Chromium refuses URLs longer than 2 MB, and a page can be larger.
 * A `data:` document is just as isolated: an opaque origin, its own URL (the page itself, never the
 * share link), no referrer.
 */
export interface FrameUrl {
  url: string;
  /** Free the URL once the frame no longer needs it (a no-op for `data:`). */
  release(): void;
}

/** iOS / iPadOS (iPadOS asks for desktop sites with a Mac user agent; it has a touch screen). */
export function isAppleMobile(nav: Pick<Navigator, "userAgent" | "maxTouchPoints"> = navigator): boolean {
  return (
    /\b(iPhone|iPad|iPod)\b/.test(nav.userAgent) ||
    (/\bMacintosh\b/.test(nav.userAgent) && nav.maxTouchPoints > 1)
  );
}

/** `html` as a `data:text/html` URL (UTF-8, base64). */
export function htmlDataUrl(html: string): string {
  const bytes = new TextEncoder().encode(html);
  let binary = "";
  const CHUNK = 0x8000; // String.fromCharCode's argument count stays well below engine limits
  for (let i = 0; i < bytes.length; i += CHUNK)
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return `data:text/html;charset=utf-8;base64,${btoa(binary)}`;
}

export function frameUrl(html: string, useData = isAppleMobile()): FrameUrl {
  if (useData) return { url: htmlDataUrl(html), release: () => {} };
  const url = URL.createObjectURL(new Blob([html], { type: "text/html;charset=utf-8" }));
  return { url, release: () => URL.revokeObjectURL(url) };
}
