import type { ReactNode } from "react";

/**
 * Safe, lightweight Markdown for comment bodies. Everything is rendered as React text nodes
 * (so it is escaped); only a fixed set of elements is produced: paragraphs, line breaks,
 * code blocks, bullet lists, inline code, bold, italic and autolinked http(s) URLs.
 *
 * React keys are derived from source positions (line numbers and character offsets), which
 * identify each node for a given body — the same content always yields the same keys.
 */
export function renderMarkdown(src: string): ReactNode {
  return parseBlocks(src).map(renderBlock);
}

/** A source line together with its 0-based line number (its stable identity). */
interface Line {
  n: number;
  text: string;
}

type Block =
  { kind: "p"; lines: Line[] } | { kind: "ul"; items: Line[] } | { kind: "pre"; start: number; code: string };

function parseBlocks(src: string): Block[] {
  const blocks: Block[] = [];
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  let para: Line[] = [];
  let list: Line[] = [];
  const flushPara = () => {
    if (para.length) blocks.push({ kind: "p", lines: para });
    para = [];
  };
  const flushList = () => {
    if (list.length) blocks.push({ kind: "ul", items: list });
    list = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) {
      flushPara();
      flushList();
      const start = i;
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i]!)) code.push(lines[i++]!);
      blocks.push({ kind: "pre", start, code: code.join("\n") });
      continue;
    }
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    if (bullet) {
      flushPara();
      list.push({ n: i, text: bullet[1]! });
      continue;
    }
    if (!line.trim()) {
      flushPara();
      flushList();
      continue;
    }
    flushList();
    para.push({ n: i, text: line });
  }
  flushPara();
  flushList();
  return blocks;
}

function renderBlock(block: Block): ReactNode {
  switch (block.kind) {
    case "pre":
      return (
        <pre key={`pre${block.start}`}>
          <code>{block.code}</code>
        </pre>
      );
    case "ul":
      return (
        <ul key={`ul${block.items[0]!.n}`}>
          {block.items.map((item) => (
            <li key={item.n}>{inline(item.text, `l${item.n}`)}</li>
          ))}
        </ul>
      );
    case "p":
      return (
        <p key={`p${block.lines[0]!.n}`}>
          {block.lines.map((line, i) => (
            <span key={line.n}>
              {i > 0 && <br />}
              {inline(line.text, `l${line.n}`)}
            </span>
          ))}
        </p>
      );
  }
}

const URL_RE = /\bhttps?:\/\/[^\s<>"'`]+[^\s<>"'`.,;:!?)\]}]/g;
const CODE_RE = /`[^`]+`/g;
const EMPHASIS_RE =
  /\*\*([^*]+?)\*\*|__([^_]+?)__|\*([^*\s][^*]*?)\*|(?<![A-Za-z0-9])_([^_\s][^_]*?)_(?![A-Za-z0-9])/g;

/** Inline code spans; the rest gets emphasis + links. Keys: `<prefix>@<offset in the line>`. */
function inline(text: string, keyBase: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(CODE_RE)) {
    const at = m.index;
    if (at > last) out.push(...emphasis(text.slice(last, at), keyBase, last));
    out.push(<code key={`${keyBase}@c${at}`}>{m[0].slice(1, -1)}</code>);
    last = at + m[0].length;
  }
  if (last < text.length) out.push(...emphasis(text.slice(last), keyBase, last));
  return out;
}

function emphasis(text: string, keyBase: string, offset: number): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(EMPHASIS_RE)) {
    const at = m.index;
    if (at > last) out.push(...links(text.slice(last, at), keyBase, offset + last));
    const strong = m[1] ?? m[2];
    const key = `${keyBase}@e${offset + at}`;
    if (strong !== undefined) out.push(<strong key={key}>{links(strong, key, 0)}</strong>);
    else out.push(<em key={key}>{links((m[3] ?? m[4])!, key, 0)}</em>);
    last = at + m[0].length;
  }
  if (last < text.length) out.push(...links(text.slice(last), keyBase, offset + last));
  return out;
}

function links(text: string, keyBase: string, offset: number): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    const at = m.index;
    if (at > last) out.push(text.slice(last, at));
    const href = m[0];
    out.push(
      <a key={`${keyBase}@a${offset + at}`} href={href} target="_blank" rel="noopener noreferrer nofollow">
        {href}
      </a>,
    );
    last = at + href.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
