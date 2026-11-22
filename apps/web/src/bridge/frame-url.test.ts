import { describe, expect, it } from "vitest";
import { frameUrl, htmlDataUrl, isAppleMobile } from "./frame-url";

const nav = (userAgent: string, maxTouchPoints = 0) => ({ userAgent, maxTouchPoints });

describe("isAppleMobile", () => {
  it("is true for every iOS browser and for iPadOS asking for desktop sites", () => {
    expect(
      isAppleMobile(
        nav(
          "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/146.0 Mobile/15E148 Safari/605.1.15",
          5,
        ),
      ),
    ).toBe(true);
    expect(
      isAppleMobile(nav("Mozilla/5.0 (iPad; CPU OS 18_1 like Mac OS X) CriOS/131.0 Mobile/15E148", 5)),
    ).toBe(true);
    expect(
      isAppleMobile(
        nav(
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.1 Safari/605.1.15",
          5,
        ),
      ),
    ).toBe(true);
  });
  it("is false for desktop Macs, Android and Windows", () => {
    expect(
      isAppleMobile(
        nav(
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.1 Safari/605.1.15",
          0,
        ),
      ),
    ).toBe(false);
    expect(
      isAppleMobile(nav("Mozilla/5.0 (Linux; Android 15; Pixel 9) Chrome/131.0 Mobile Safari/537.36", 5)),
    ).toBe(false);
    expect(isAppleMobile(nav("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Firefox/133.0", 10))).toBe(false);
  });
});

describe("htmlDataUrl", () => {
  it("round-trips UTF-8 and large documents", () => {
    const html = `<!doctype html><p>Grüße — 漢字 🎉</p>${"x".repeat(200_000)}`;
    const url = htmlDataUrl(html);
    expect(url.startsWith("data:text/html;charset=utf-8;base64,")).toBe(true);
    const b64 = url.slice(url.indexOf(",") + 1);
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    expect(new TextDecoder().decode(bytes)).toBe(html);
  });
});

describe("frameUrl", () => {
  it("uses data: on iOS and blob: elsewhere", () => {
    expect(frameUrl("<p>a</p>", true).url.startsWith("data:text/html")).toBe(true);
    const blob = frameUrl("<p>a</p>", false);
    expect(blob.url.startsWith("blob:")).toBe(true);
    blob.release();
  });
});
