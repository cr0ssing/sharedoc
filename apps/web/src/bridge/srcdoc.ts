import bridgeSource from "./bridge.js?raw";

export interface BridgeConfig {
  token: string;
  page: string;
  /** Whether Alt-hold element picking is allowed (false on read-only old versions). */
  canPick: boolean;
}

function scriptJson(value: unknown) {
  // Safe inside a <script>: no `</script`, `<!--` or line separators can break out.
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/**
 * The server serves page HTML with the document CSP as the first child of <head>
 * (`<meta http-equiv="Content-Security-Policy" …>`, explicit or implied head). Only a BOM, doctype,
 * comments, whitespace and the `<html>`/`<head>` start tags can precede it.
 */
const LEADING_CSP_META =
  /^\uFEFF?(?:\s+|<!doctype\b[^>]*>|<!--[\s\S]*?-->|<html\b[^>]*>|<head\b[^>]*>)*<meta\s+http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/i;

/**
 * Inject the bridge as the first script of the document so it runs before the document's own scripts —
 * but after the server's CSP meta, which must stay the first element of <head>. The bridge itself is
 * one inline script that only creates inline styles, so it runs under that CSP.
 */
export function buildSrcdoc(html: string, config: BridgeConfig): string {
  const marker = 'var CONFIG = "__SD_CONFIG__";';
  if (!bridgeSource.includes(marker)) throw new Error("bridge config marker missing");
  const code = bridgeSource.replace(marker, () => `var CONFIG = ${scriptJson(config)};`);
  const tag = `<script data-sharedoc>${code.replace(/<\/script/gi, "<\\/script")}</script>`;
  const csp = LEADING_CSP_META.exec(html);
  if (csp) return insertAt(html, csp[0].length, tag);
  const head = /<head\b[^>]*>/i.exec(html);
  if (head) return insertAt(html, head.index + head[0].length, tag);
  const root = /<html\b[^>]*>/i.exec(html);
  if (root) return insertAt(html, root.index + root[0].length, `<head>${tag}</head>`);
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  if (doctype) return insertAt(html, doctype[0].length, tag);
  return `<!doctype html>${tag}${html}`;
}

function insertAt(html: string, at: number, insert: string) {
  return html.slice(0, at) + insert + html.slice(at);
}

export function newChannelToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
