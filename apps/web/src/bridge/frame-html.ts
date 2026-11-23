import type { PageContent } from "@sharedoc/shared";
import bridgeSource from "./bridge.js?raw";
import captureSource from "./capture.js?raw";
import drawSource from "./draw.js?raw";
import textMatchSource from "./text-match.js?raw";

export interface BridgeConfig {
  token: string;
  page: string;
  /** Whether Alt-hold element picking is allowed (false on read-only old versions). */
  canPick: boolean;
  /** An old version: comment anchors (which describe the latest version) must match exactly. */
  historical: boolean;
  /**
   * A miniature of the page for a thumbnail: no input, no reports but `ready` and `thumb`, only the
   * given anchors drawn (without pins), media paused, the first anchor kept in the middle.
   */
  thumb?: boolean;
  /** Post `inputLog` diagnostics (the viewer's `?debug=input`). */
  debugInput?: boolean;
  /**
   * Carry capture.js and answer `capture` requests with a picture of an area (the composer's picture,
   * docs/concept-snapshot-previews.md). Frames that can be commented on; never miniatures or print.
   */
  capture?: boolean;
  /** Set by `buildFrameHtml` with `capture`: the page source names a declarative shadow root. */
  captureSourceShadow?: boolean;
}

export function scriptJson(value: unknown) {
  // Safe inside a <script>: no `</script`, `<!--` or line separators can break out.
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/** An ES5 module of `export function`s (text-match.js, draw.js) as an expression that evaluates to its exports. */
function inlineModule(source: string) {
  const names = Array.from(source.matchAll(/^export function (\w+)/gm), (m) => m[1]!);
  const body = source.replace(/^export function /gm, "function ");
  return `(function () {\n${body}\nreturn { ${names.map((n) => `${n}: ${n}`).join(", ")} };\n})()`;
}

const TEXT_MATCH = inlineModule(textMatchSource);
const DRAW = inlineModule(drawSource);
const CAPTURE = inlineModule(captureSource);

function bridgeTag(config: BridgeConfig) {
  const configMarker = '"__SD_CONFIG__"';
  const textMatchMarker = '"__SD_TEXT_MATCH__"';
  const drawMarker = '"__SD_DRAW__"';
  const captureMarker = '"__SD_CAPTURE__"';
  if (![configMarker, textMatchMarker, drawMarker, captureMarker].every((m) => bridgeSource.includes(m)))
    throw new Error("bridge markers missing");
  const code = bridgeSource
    .replace(configMarker, () => scriptJson(config))
    .replace(textMatchMarker, () => TEXT_MATCH)
    .replace(drawMarker, () => DRAW)
    .replace(captureMarker, () => (config.capture ? CAPTURE : "null"));
  return `<script data-sharedoc>${code.replace(/<\/script/gi, "<\\/script")}</script>`;
}

/**
 * The document the frame loads: the page HTML with the bridge in place of the server's bridge marker.
 * The server put the marker right after the CSP meta (first element of <head>), located with a real
 * HTML parser, and guarantees it occurs exactly once; its random part cannot occur in, or be forged
 * by, the document. So the bridge runs before every document script, under the CSP — and no pattern
 * matching on untrusted HTML is needed here. Anything else is refused.
 */
export function buildFrameHtml(
  page: Pick<PageContent, "html" | "bridgeMarker">,
  config: BridgeConfig,
): string {
  if (!hasBridgeMarker(page)) throw new Error("The page could not be prepared for viewing.");
  const [before, after] = page.html.split(page.bridgeMarker);
  // a declarative shadow root is made by the parser, where no script sees it: the source says so
  const withSource = config.capture
    ? { ...config, captureSourceShadow: /shadowrootmode/i.test(page.html) }
    : config;
  return `${before}${bridgeTag(withSource)}${after}`;
}

/** The page has a well-formed bridge marker that occurs exactly once (checked before rendering). */
export function hasBridgeMarker(page: Pick<PageContent, "html" | "bridgeMarker">): boolean {
  return (
    typeof page.bridgeMarker === "string" &&
    /^<script id="sd-bridge-[0-9a-f]{32}"><\/script>$/.test(page.bridgeMarker) &&
    page.html.split(page.bridgeMarker).length === 2
  );
}

export function newChannelToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
