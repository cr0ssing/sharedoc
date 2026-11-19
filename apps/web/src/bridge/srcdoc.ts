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

/** Inject the bridge as the first script of the document so it runs before the document's own scripts. */
export function buildSrcdoc(html: string, config: BridgeConfig): string {
  const marker = 'var CONFIG = "__SD_CONFIG__";';
  if (!bridgeSource.includes(marker)) throw new Error("bridge config marker missing");
  const code = bridgeSource.replace(marker, () => `var CONFIG = ${scriptJson(config)};`);
  const tag = `<script data-sharedoc>${code.replace(/<\/script/gi, "<\\/script")}</script>`;
  const head = /<head\b[^>]*>/i.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + tag + html.slice(head.index + head[0].length);
  const root = /<html\b[^>]*>/i.exec(html);
  if (root) return html.slice(0, root.index + root[0].length) + `<head>${tag}</head>` + html.slice(root.index + root[0].length);
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  if (doctype) return doctype[0] + tag + html.slice(doctype[0].length);
  return `<!doctype html>${tag}${html}`;
}

export function newChannelToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
