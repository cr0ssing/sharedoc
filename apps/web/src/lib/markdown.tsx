import type { ReactNode } from "react";

/**
 * Safe, lightweight Markdown for comment bodies. Everything is rendered as React text nodes
 * (so it is escaped); only a fixed set of elements is produced: paragraphs, line breaks,
 * code blocks, bullet lists, inline code, bold, italic and autolinked http(s) URLs.
 */
export function renderMarkdown(src: string): ReactNode {
  const blocks: ReactNode[] = [];
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  let para: string[] = [];
  let list: string[] = [];
  let key = 0;

  const flushPara = () => {
    if (para.length) {
      const k = key++;
      blocks.push(
        <p key={k}>
          {para.map((l, i) => (
            <span key={i}>
              {i > 0 && <br />}
              {inline(l, `${k}-${i}`)}
            </span>
          ))}
        </p>,
      );
      para = [];
    }
  };
  const flushList = () => {
    if (list.length) {
      const k = key++;
      blocks.push(
        <ul key={k}>
          {list.map((l, i) => (
            <li key={i}>{inline(l, `${k}-${i}`)}</li>
          ))}
        </ul>,
      );
      list = [];
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = /^\s*```/.exec(line);
    if (fence) {
      flushPara();
      flushList();
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i]!)) code.push(lines[i++]!);
      blocks.push(
        <pre key={key++}>
          <code>{code.join("\n")}</code>
        </pre>,
      );
      continue;
    }
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    if (bullet) {
      flushPara();
      list.push(bullet[1]!);
      continue;
    }
    if (!line.trim()) {
      flushPara();
      flushList();
      continue;
    }
    flushList();
    para.push(line);
  }
  flushPara();
  flushList();
  return blocks;
}

const URL_RE = /\bhttps?:\/\/[^\s<>"'`]+[^\s<>"'`.,;:!?)\]}]/g;

function inline(text: string, keyBase: string): ReactNode[] {
  const out: ReactNode[] = [];
  // 1. inline code spans
  const parts = text.split(/(`[^`]+`)/g);
  parts.forEach((part, i) => {
    if (part.length > 2 && part.startsWith("`") && part.endsWith("`")) {
      out.push(<code key={`${keyBase}-c${i}`}>{part.slice(1, -1)}</code>);
    } else if (part) {
      out.push(...emphasis(part, `${keyBase}-t${i}`));
    }
  });
  return out;
}

function emphasis(text: string, keyBase: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /\*\*([^*]+?)\*\*|__([^_]+?)__|\*([^*\s][^*]*?)\*|(?<![A-Za-z0-9])_([^_\s][^_]*?)_(?![A-Za-z0-9])/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let n = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(...links(text.slice(last, m.index), `${keyBase}-${n++}`));
    const strong = m[1] ?? m[2];
    if (strong !== undefined) out.push(<strong key={`${keyBase}-${n++}`}>{links(strong, `${keyBase}-s${n}`)}</strong>);
    else out.push(<em key={`${keyBase}-${n++}`}>{links((m[3] ?? m[4])!, `${keyBase}-e${n}`)}</em>);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(...links(text.slice(last), `${keyBase}-${n++}`));
  return out;
}

function links(text: string, keyBase: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let n = 0;
  for (const m of text.matchAll(URL_RE)) {
    const idx = m.index ?? 0;
    if (idx > last) out.push(text.slice(last, idx));
    const href = m[0];
    out.push(
      <a key={`${keyBase}-${n++}`} href={href} target="_blank" rel="noopener noreferrer nofollow">
        {href}
      </a>,
    );
    last = idx + href.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
