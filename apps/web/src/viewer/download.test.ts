import { describe, expect, it } from "vitest";
import { dispositionName, downloadName, sourceLabel } from "./download";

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

  it("names a PDF as the server's Content-Disposition does (the file as uploaded in that version)", () => {
    expect(
      dispositionName(
        `attachment; filename="Report final _v2_.pdf"; filename*=UTF-8''Report%20final%20(v2).pdf`,
      ),
    ).toBe("Report final (v2).pdf");
    expect(dispositionName(`attachment; filename="report.pdf"`)).toBe("report.pdf");
    expect(dispositionName(`attachment; filename*=UTF-8''..%2F..%2Fetc%2Fevil.pdf`)).toBe("evil.pdf");
    expect(dispositionName(`attachment; filename*=UTF-8''%E0%A4%A.pdf`)).toBeNull();
    expect(dispositionName(null)).toBeNull();
  });
});
