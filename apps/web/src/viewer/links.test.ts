import type { PageInfo } from "@sharedoc/shared";
import { describe, expect, it } from "vitest";
import { findPage, resolveDocLink } from "./links";

const pages: PageInfo[] = ["index.md", "notes/details.html", "notes/index.html", "guide/setup.md"].map(
  (path) => ({ path, kind: path.endsWith(".md") ? "markdown" : "html", title: path, bytes: 1 }),
);

describe("document links", () => {
  it("resolve against the page's own path, keeping the #fragment", () => {
    expect(resolveDocLink("../guide/setup.md#install", "notes/details.html")).toEqual({
      path: "guide/setup.md",
      hash: "install",
    });
    expect(resolveDocLink("#top", "notes/details.html")).toEqual({ path: "notes/details.html", hash: "top" });
    expect(resolveDocLink("https://example.com/", "index.md")).toBeNull();
  });

  it("directories and the root go to their index page", () => {
    const up = resolveDocLink("../", "notes/details.html")!;
    expect(up.path).toBe("");
    expect(findPage(pages, up.path)?.path).toBe("index.md");
    expect(findPage(pages, resolveDocLink("./", "notes/details.html")!.path)?.path).toBe("notes/index.html");
    expect(findPage(pages, resolveDocLink("/notes", "index.md")!.path)?.path).toBe("notes/index.html");
    expect(findPage(pages, "guide/")).toBeUndefined(); // no index there → the caller falls back to the entry
    expect(findPage(pages, "guide/setup.html")?.path).toBe("guide/setup.md");
  });
});
