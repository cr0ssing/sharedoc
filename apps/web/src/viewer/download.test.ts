import { describe, expect, it } from "vitest";
import { downloadName, sourceLabel } from "./download";

describe("download names and labels", () => {
  it("keeps a page's own file name and extension, a PDF's too", () => {
    expect(downloadName("report.pdf", "Quarterly Field Report")).toBe("report.pdf");
    expect(downloadName("index.md", "Quarterly Field Report")).toBe("quarterly-field-report.md");
  });

  it("offers a PDF's original under its own label", () => {
    expect(sourceLabel("pdf")).toBe("Original PDF");
    expect(sourceLabel("markdown")).toBe("Markdown");
    expect(sourceLabel("html")).toBe("HTML");
  });
});
