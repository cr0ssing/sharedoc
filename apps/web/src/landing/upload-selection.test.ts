import { describe, expect, it } from "vitest";
import type { UploadFile } from "@sharedoc/shared";
import { FileSelection, isMixedPdf, MIXED_MESSAGE, uploadPath } from "./upload-selection";

/** A picked file; `rel`: its path in a dropped folder (`webkitRelativePath`). */
function file(name: string, rel?: string): File {
  const f = new File(["x"], name);
  if (rel) Object.defineProperty(f, "webkitRelativePath", { value: rel });
  return f;
}

/** A reader whose reads finish only when released, in any order. */
function slowReader() {
  const pending: (() => void)[] = [];
  const read = (picked: File[]) =>
    new Promise<UploadFile[]>((resolve) =>
      pending.push(() => resolve(picked.map((f) => ({ path: uploadPath(f), content: "x" })))),
    );
  const releaseAll = async () => {
    for (let i = 0; i < 10; i++) {
      while (pending.length) pending.shift()!();
      await new Promise((r) => setTimeout(r, 0));
    }
  };
  return { read, releaseAll, pending };
}

describe("upload panel selection", () => {
  it("checks a pick made while an earlier one is still being read against the list it will join", async () => {
    const r = slowReader();
    const seen: string[][] = [];
    const sel = new FileSelection((f) => seen.push(f.map((x) => x.path)), r.read);
    const first = sel.add([file("notes.html")]);
    const second = sel.add([file("report.pdf")]); // picked before notes.html was read
    await r.releaseAll();
    expect(await first).toEqual({ ok: true });
    expect(await second).toEqual({ ok: false, message: MIXED_MESSAGE });
    expect(sel.files.map((f) => f.path)).toEqual(["notes.html"]);
    expect(seen).toEqual([["notes.html"]]);
  });

  it("compares the paths files are uploaded under, folder picks included", async () => {
    const r = slowReader();
    const sel = new FileSelection(() => {}, r.read);
    const a = sel.add([file("report.pdf")]);
    await r.releaseAll();
    expect(await a).toEqual({ ok: true });
    // the same base name from a folder is another path: a second file next to the PDF
    const b = sel.add([file("report.pdf", "folder/sub/report.pdf")]);
    await r.releaseAll();
    expect(await b).toEqual({ ok: false, message: MIXED_MESSAGE });
    expect(sel.files.map((f) => f.path)).toEqual(["report.pdf"]);
    // the same path again replaces the file: still one PDF
    const c = sel.add([file("report.pdf")]);
    await r.releaseAll();
    expect(await c).toEqual({ ok: true });
    expect(isMixedPdf(sel.files.map((f) => f.path))).toBe(false);
  });

  it("applies removals made during a read before checking the final list", async () => {
    const r = slowReader();
    const sel = new FileSelection(() => {}, r.read);
    const a = sel.add([file("index.html"), file("b.html")]);
    await r.releaseAll();
    await a;
    const b = sel.add([file("c.html")]);
    sel.remove("b.html");
    await r.releaseAll();
    expect(await b).toEqual({ ok: true });
    expect(sel.files.map((f) => f.path)).toEqual(["index.html", "c.html"]);
  });

  it("reports a read that fails and keeps going with the next pick", async () => {
    let fail = true;
    const sel = new FileSelection(
      () => {},
      async (picked) => {
        if (fail) throw new Error("Could not read a.html");
        return picked.map((f) => ({ path: f.name, content: "x" }));
      },
    );
    expect(await sel.add([file("a.html")])).toEqual({ ok: false, message: "Could not read a.html" });
    fail = false;
    expect(await sel.add([file("a.html")])).toEqual({ ok: true });
  });
});
