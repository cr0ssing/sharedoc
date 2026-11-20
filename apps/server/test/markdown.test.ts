import { describe, expect, it } from "vitest";
import { renderMarkdown } from "@sharedoc/shared/markdown";
import { checkHtml } from "../src/policy.ts";
import { processUpload, htmlTitle, contentHash } from "../src/upload.ts";

describe("markdown rendering", () => {
  const md = [
    "# Release *notes*",
    "",
    "## Install & run",
    "",
    "- [x] done",
    "- [ ] todo",
    "",
    "| a | b |",
    "|:--|--:|",
    "| 1 | 2 |",
    "",
    "> quoted",
    "",
    "```ts",
    "const x = 1 < 2;",
    "```",
    "",
    '<script>alert(1)</script><img src="x" onerror="alert(2)"><a href="javascript:alert(3)">bad</a>',
    "<details><summary>More</summary>hidden</details>",
  ].join("\n");
  const { html, h1 } = renderMarkdown(md, "notes");

  it("produces a full document with title, viewport, light/dark stylesheet", () => {
    expect(html).toMatch(/^<!doctype html>/);
    expect(html).toContain("<title>Release notes</title>");
    expect(html).toContain('name="viewport"');
    expect(html).toContain("prefers-color-scheme: dark");
    expect(html).toContain("max-width: 760px");
    expect(h1).toBe("Release notes");
  });

  it("renders GFM with heading ids, task lists, tables, code", () => {
    expect(html).toContain('<h1 id="release-notes">');
    expect(html).toContain('<h2 id="install--run">');
    expect(html).toMatch(/<input type="checkbox" disabled checked \/?>/);
    expect(html).toContain("<table>");
    expect(html).toContain('class="language-ts"');
    expect(html).toContain("const x = 1 &lt; 2;");
    expect(html).toContain("<blockquote>");
    expect(html).toContain("<details><summary>More</summary>");
  });

  it("sanitises raw HTML", () => {
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("onerror");
    expect(html).not.toContain("javascript:");
    expect(checkHtml(html, "x.md")).toEqual([]);
  });

  it("falls back to the file name for the title", () => {
    expect(renderMarkdown("no heading", "readme").html).toContain("<title>readme</title>");
  });
});

describe("upload processing", () => {
  it("derives titles: <title>, then h1, then file name", () => {
    expect(htmlTitle("<title> A  b </title><h1>c</h1>")).toBe("A b");
    expect(htmlTitle("<h1>Head <b>line</b></h1>")).toBe("Head line");
    expect(htmlTitle("<p>none</p>")).toBeNull();
    const r = processUpload([{ path: "docs/plain.html", content: "<p>x</p>" }]);
    expect(r.pages[0]?.title).toBe("plain");
    expect(r.entry).toBe("docs/plain.html");
  });

  it("needs an index for multi-page uploads and puts the entry first", () => {
    expect(
      processUpload([
        { path: "a.md", content: "a" },
        { path: "b.md", content: "b" },
      ]).issues.map((i) => i.code),
    ).toEqual(["missing-index"]);
    const ok = processUpload([
      { path: "a.md", content: "a" },
      { path: "index.md", content: "# Home" },
    ]);
    expect(ok.issues).toEqual([]);
    expect(ok.entry).toBe("index.md");
    expect(ok.pages.map((p) => p.path)).toEqual(["index.md", "a.md"]);
  });

  it("enforces the byte limit and rejects duplicate paths", () => {
    const big = "x".repeat(4 * 1024 * 1024 + 1);
    expect(processUpload([{ path: "index.html", content: big }]).issues.map((i) => i.code)).toContain(
      "too-large",
    );
    expect(
      processUpload([
        { path: "index.html", content: "" },
        { path: "INDEX.html", content: "" },
      ]).issues.map((i) => i.code),
    ).toContain("duplicate-path");
  });

  it("hashes content independent of file order", () => {
    const a = [
      { path: "index.md", content: "a" },
      { path: "b.md", content: "b" },
    ];
    expect(contentHash(a)).toBe(contentHash([...a].reverse()));
    expect(contentHash(a)).not.toBe(
      contentHash([
        { path: "index.md", content: "a" },
        { path: "b.md", content: "c" },
      ]),
    );
  });
});
