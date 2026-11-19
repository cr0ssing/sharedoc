import { describe, expect, it } from "vitest";
import { checkHtml } from "../src/policy.ts";

const codes = (html: string) => checkHtml(html, "index.html").map((i) => i.code);

describe("HTML policy", () => {
  it("allows inline scripts, handlers, https stylesheets, icons and preconnect", () => {
    const html = `<!doctype html><html><head>
      <link rel="stylesheet" href="https://cdn.example.com/a.css">
      <link rel="icon" href="data:image/png;base64,AAAA">
      <link rel="preconnect" href="https://fonts.gstatic.com">
      <style>body{color:red}</style><script>console.log(1)</script></head>
      <body onload="x()"><button onclick="go()">Go</button><a href="https://x.dev">x</a><img src="https://x/y.png"></body></html>`;
    expect(checkHtml(html, "index.html")).toEqual([]);
  });

  it("rejects each forbidden construct with a stable code and line", () => {
    const html = [
      "<html><head>",
      '<script src="https://evil.example/x.js"></script>',
      '<meta http-equiv="Refresh" content="0;url=https://x">',
      '<base href="https://x/">',
      '<link rel="stylesheet" href="http://insecure/a.css">',
      '<link rel="prefetch" href="https://x/next">',
      "</head><body>",
      '<form action="/x"><input></form>',
      '<iframe src="https://x"></iframe><embed src="a.swf"><object data="a"></object>',
      '<a href=" JaVa\tScRiPt:alert(1)">x</a>',
      "</body></html>",
    ].join("\n");
    const issues = checkHtml(html, "index.html");
    expect(issues.map((i) => [i.code, i.line])).toEqual([
      ["external-script", 2],
      ["meta-refresh", 3],
      ["base", 4],
      ["disallowed-link", 5],
      ["disallowed-link", 6],
      ["form", 8],
      ["iframe", 9],
      ["embed", 9],
      ["object", 9],
      ["javascript-url", 10],
    ]);
    expect(issues.every((i) => i.path === "index.html")).toBe(true);
  });

  it("checks inside <template> and svg script hrefs", () => {
    expect(codes('<template><form></form></template>')).toEqual(["form"]);
    expect(codes('<svg><script href="https://x/y.js"></script></svg>')).toEqual(["external-script"]);
  });
});
