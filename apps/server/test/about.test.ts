import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_SOURCE_URL } from "@sharedoc/shared";
import { buildApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import type { Services } from "../src/services.ts";

const IMPRESS = {
  IMPRESS_NAME: " Erika Mustermann ",
  IMPRESS_ADDRESS: "Musterstraße 1\\n12345 Musterstadt",
  IMPRESS_EMAIL: "erika@example.org",
};

describe("imprint and source code config", () => {
  it("needs all three IMPRESS_* variables", () => {
    expect(loadConfig({}).imprint).toBeNull();
    expect(loadConfig({ ...IMPRESS, IMPRESS_EMAIL: " " }).imprint).toBeNull();
    expect(loadConfig(IMPRESS).imprint).toEqual({
      name: "Erika Mustermann",
      address: "Musterstraße 1\n12345 Musterstadt",
      email: "erika@example.org",
    });
  });

  it("defaults the source code to the upstream repository", () => {
    expect(loadConfig({}).sourceUrl).toBe(DEFAULT_SOURCE_URL);
    expect(loadConfig({ SOURCE_URL: "https://git.example/fork" }).sourceUrl).toBe("https://git.example/fork");
    expect(loadConfig({ SOURCE_URL: "javascript:alert(1)" }).sourceUrl).toBe(DEFAULT_SOURCE_URL);
  });
});

describe("GET /api/about and the legal pages", () => {
  const dist = mkdtempSync(join(tmpdir(), "sharedoc-about-"));
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, "index.html"), "<!doctype html><div id=root></div>");
  afterAll(() => rmSync(dist, { recursive: true, force: true }));
  const app = buildApp({ config: { ...loadConfig(IMPRESS), webDist: dist } } as unknown as Services);

  it("returns the operator and the source code", async () => {
    const res = await app.request("/api/about");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      imprint: {
        name: "Erika Mustermann",
        address: "Musterstraße 1\n12345 Musterstadt",
        email: "erika@example.org",
      },
      sourceUrl: DEFAULT_SOURCE_URL,
      auth: null,
      // MCP is on by default; without login there is no account endpoint
      mcp: { url: "http://localhost:4747/mcp", accountUrl: null },
    });
  });

  it("serves the web app at /imprint, /privacy and /authorize (MCP login consent)", async () => {
    for (const path of ["/imprint", "/privacy", "/privacy/", "/authorize"]) {
      const res = await app.request(path);
      expect(res.status, path).toBe(200);
      expect(await res.text()).toContain("id=root");
    }
  });
});
