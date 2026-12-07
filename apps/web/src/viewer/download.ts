import { newChannelToken } from "@/bridge/frame-html";
import { frameUrl } from "@/bridge/frame-url";
import { buildPrintHtml, buildSnapshotHtml } from "@/bridge/print-html";
import { api } from "@/lib/api";
import type { PageKind } from "@sharedoc/shared";

/** File name for a downloaded page: its own file name, or the doc title for a generic `index.*`. */
export function downloadName(pagePath: string, docTitle: string): string {
  const base = pagePath.split("/").pop() || pagePath;
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const own = dot > 0 ? base.slice(dot + 1) : "";
  const slug = docTitle
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  const name = stem === "index" && slug ? slug : stem;
  return own ? `${name}.${own}` : name;
}

/**
 * The file name a Content-Disposition gives (`filename*=UTF-8''…` first, else `filename="…"`), as a
 * plain base name, or null.
 */
export function dispositionName(header: string | null): string | null {
  if (!header) return null;
  let name: string | null = null;
  const star = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (star) {
    try {
      name = decodeURIComponent(star[1]!.trim());
    } catch {
      name = null;
    }
  }
  name ??= /filename="([^"]*)"/i.exec(header)?.[1] ?? null;
  // a name, never a path
  const base = name?.split(/[\\/]/).pop()?.trim();
  return base ? base : null;
}

export function sourceLabel(kind: PageKind | undefined) {
  return kind === "markdown" ? "Markdown" : kind === "pdf" ? "Original PDF" : "HTML";
}

function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Revoke after the browser picked the download up.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Download the original uploaded source (Markdown, HTML or PDF) of one page of one version. */
export async function downloadSource(
  docId: string,
  pagePath: string,
  version: number,
  docTitle: string,
  kind?: PageKind,
) {
  if (kind === "pdf") {
    // a PDF keeps its page path across versions; the file is named as it was uploaded in that version
    const { blob, disposition } = await api.getSourceFile(docId, pagePath, version);
    saveBlob(blob, dispositionName(disposition) ?? downloadName(pagePath, docTitle));
    return;
  }
  const source = await api.getSource(docId, version);
  const file = source.files.find((f) => f.path === pagePath);
  if (!file) throw new Error(`${pagePath} is not part of version ${version}.`);
  const type = /\.(md|markdown)$/i.test(file.path) ? "text/markdown" : "text/html";
  saveBlob(new Blob([file.content], { type: `${type};charset=utf-8` }), downloadName(file.path, docTitle));
}

/** Messages from a throwaway frame: `{__sd: token, type, data}`. */
interface FrameControls<T> {
  /** Post to the frame (same message shape). */
  post(type: string): void;
  /** Replace the watchdog: `onTimeout` runs after `ms` unless replaced or cleared first. */
  watch(ms: number, onTimeout: () => void): void;
  clearWatch(): void;
  resolve(value: T | null): void;
  reject(err: Error): void;
}

interface FrameSession<T> {
  /** The frame's result; null when cancelled. */
  promise: Promise<T | null>;
  cancel(): void;
}

/**
 * Load `html` into an off-screen, opaque-origin iframe (a blob: URL like the viewer frame, `data:` on
 * iOS, see `frameUrl`; not srcdoc, whose base URL would be the secret share link) and route its messages to `onMessage` until it
 * resolves, rejects or is cancelled; the frame, listener and URL are released in every case.
 */
function hiddenFrame<T>(
  html: string,
  sandbox: string,
  token: string,
  onMessage: (type: string, data: unknown, ctl: FrameControls<T>) => void,
): FrameSession<T> {
  const iframe = document.createElement("iframe");
  iframe.setAttribute("sandbox", sandbox);
  iframe.setAttribute("referrerpolicy", "no-referrer");
  iframe.setAttribute("aria-hidden", "true");
  iframe.tabIndex = -1;
  iframe.title = "Print preview";
  // Off-screen but laid out (a display:none frame may not render), in light mode.
  Object.assign(iframe.style, {
    position: "fixed",
    left: "-10000px",
    top: "0",
    width: "1024px",
    height: "768px",
    border: "0",
    opacity: "0",
    pointerEvents: "none",
    colorScheme: "light",
  });
  const doc = frameUrl(html);

  let settle: { resolve: (v: T | null) => void; reject: (e: Error) => void } | null = null;
  const promise = new Promise<T | null>((resolve, reject) => (settle = { resolve, reject }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const close = () => {
    if (closed) return false;
    closed = true;
    clearTimeout(timer);
    window.removeEventListener("message", listener);
    iframe.remove();
    doc.release();
    return true;
  };
  const ctl: FrameControls<T> = {
    post: (type) => iframe.contentWindow?.postMessage({ __sd: token, type, data: null }, "*"),
    watch: (ms, onTimeout) => {
      clearTimeout(timer);
      timer = setTimeout(onTimeout, ms);
    },
    clearWatch: () => clearTimeout(timer),
    resolve: (value) => {
      if (close()) settle!.resolve(value);
    },
    reject: (err) => {
      if (close()) settle!.reject(err);
    },
  };
  function listener(e: MessageEvent) {
    if (closed || e.source !== iframe.contentWindow) return;
    const d = e.data as { __sd?: unknown; type?: unknown; data?: unknown } | null;
    if (!d || d.__sd !== token || typeof d.type !== "string") return;
    onMessage(d.type, d.data, ctl);
  }

  ctl.watch(30_000, () => ctl.reject(new Error("The page took too long to load for printing.")));
  window.addEventListener("message", listener);
  document.body.appendChild(iframe);
  iframe.contentWindow?.location.replace(doc.url);
  return { promise, cancel: () => ctl.resolve(null) };
}

interface Snapshot {
  html: string;
  standards: boolean;
}
const MAX_SNAPSHOT_CHARS = 32 * 1024 * 1024;

function isSnapshot(data: unknown): data is Snapshot {
  const d = data as Partial<Snapshot> | null;
  return (
    !!d &&
    typeof d.html === "string" &&
    d.html.length <= MAX_SNAPSHOT_CHARS &&
    typeof d.standards === "boolean"
  );
}

/** After the print command: ask the frame where it is if nothing was heard by then. */
const PRINT_PROBE_MS = 15_000;
/** Longest a print dialog is waited for before the frame is released anyway. */
const MAX_DIALOG_MS = 30 * 60_000;
const PAGE_TIMEOUT_MS = 30_000;

let printSeq = 0;
let cancelActivePrint: (() => void) | null = null;

/** Cancel the print request in progress (if any): it settles as cancelled and its frames go away. */
export function cancelPrint() {
  cancelActivePrint?.();
}

/**
 * Open the browser's print dialog for one page of one version (the user saves it as PDF there).
 * The page is rendered with its scripts in the viewer's sandbox, snapshotted, and the snapshot is
 * printed from a frame whose CSP lets only the app's helper run (see `print-html.ts`); no bridge,
 * so the printout has no comment highlights or cursors. `onReady` runs just before the dialog
 * opens (which can block this window until it closes). Resolves when the dialog closed, or when
 * the request was cancelled or superseded by a newer one (at any stage, also mid-fetch).
 */
export async function printPage(
  docId: string,
  pagePath: string,
  version: number,
  onReady: () => void,
): Promise<void> {
  const seq = ++printSeq;
  cancelActivePrint?.();
  const current = () => seq === printSeq && !cancelled;

  let cancelled = false;
  let stage: FrameSession<unknown> | null = null;
  let abortFetch: () => void = () => {};
  const cancel = () => {
    cancelled = true;
    abortFetch();
    stage?.cancel();
  };
  cancelActivePrint = cancel;
  let fetchTimer: ReturnType<typeof setTimeout> | undefined;

  try {
    const content = await Promise.race([
      api.getPage(docId, pagePath, version),
      new Promise<null>((resolve) => (abortFetch = () => resolve(null))),
      new Promise<never>((_, reject) => {
        fetchTimer = setTimeout(
          () => reject(new Error("The page took too long to load for printing.")),
          PAGE_TIMEOUT_MS,
        );
      }),
    ]);
    clearTimeout(fetchTimer);
    if (!content || !current()) return;

    const snapToken = newChannelToken();
    const snap = hiddenFrame<Snapshot>(
      buildSnapshotHtml(content, snapToken),
      "allow-scripts",
      snapToken,
      (type, data, ctl) => {
        if (type === "snapshot" && isSnapshot(data)) ctl.resolve(data);
        else if (type === "snapshot" || type === "failed")
          ctl.reject(new Error("The page could not be captured for printing."));
      },
    );
    stage = snap;
    const snapshot = await snap.promise;
    if (!snapshot || !current()) return;

    const token = newChannelToken();
    let asked = false;
    const notOpened = () => new Error("The browser did not open the print dialog.");
    const print = hiddenFrame<true>(
      buildPrintHtml(snapshot, token),
      "allow-scripts allow-modals",
      token,
      (type, _data, ctl) => {
        if (type === "ready" && !asked) {
          asked = true;
          onReady();
          ctl.clearWatch();
          // A timer, not requestAnimationFrame (which never runs in a background tab): lets the
          // hint paint before print() possibly blocks this window.
          setTimeout(() => {
            ctl.post("print");
            ctl.watch(PRINT_PROBE_MS, () => {
              // Its answer settles it (printed / failed / idle) or keeps waiting (dialog open).
              // A frame blocked in a dialog cannot answer: then the overall limit applies.
              ctl.post("status");
              ctl.watch(MAX_DIALOG_MS, () => ctl.resolve(true));
            });
          }, 100);
        } else if (type === "printed") ctl.resolve(true);
        else if (type === "failed" || type === "idle") ctl.reject(notOpened());
      },
    );
    stage = print;
    await print.promise;
  } finally {
    clearTimeout(fetchTimer);
    if (cancelActivePrint === cancel) cancelActivePrint = null;
  }
}
