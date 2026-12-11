import { describe, expect, it } from "vitest";
import { agentBrand } from "./agent-brands";

const key = (name: string) => agentBrand(name)?.key;

describe("agentBrand", () => {
  it("recognises the products by name, in any case", () => {
    expect(key("Claude")).toBe("claude");
    expect(key("Codex")).toBe("codex");
    expect(key("ChatGPT")).toBe("chatgpt");
    expect(key("Antigravity")).toBe("antigravity");
    expect(key("Grok")).toBe("grok");
    expect(key("Gemini")).toBe("gemini");
    expect(key("GitHub Copilot")).toBe("copilot");
    expect(key("Cursor")).toBe("cursor");
    expect(key("CLAUDE")).toBe("claude");
  });

  it("matches whole words inside longer names and MCP client names", () => {
    expect(key("Claude Code")).toBe("claude");
    expect(key("claude-ai")).toBe("claude");
    expect(key("claude_code")).toBe("claude");
    expect(key("Claude (reviewer)")).toBe("claude");
    expect(key("codex-mcp-client")).toBe("codex");
    expect(key("openai-mcp")).toBe("chatgpt");
    expect(key("GPT-6.1 Sol")).toBe("chatgpt");
    expect(key("gemini-cli-mcp-client")).toBe("gemini");
    expect(key("Grok4")).toBe("grok");
    expect(key("gpt4o")).toBe("chatgpt");
    expect(key("Assistant·Claude")).toBe("claude");
    expect(key("Review bot (Gemini)")).toBe("gemini");
  });

  it("does not match a product word inside another word", () => {
    expect(key("Claudette")).toBeUndefined();
    expect(key("MetaGPT")).toBeUndefined();
    expect(key("Groker")).toBeUndefined();
    expect(key("éClaude")).toBeUndefined();
    expect(key("Claudeé")).toBeUndefined();
    expect(key("4Claude")).toBeUndefined();
    expect(key("Agent")).toBeUndefined();
    expect(key("")).toBeUndefined();
  });

  it("takes the first product a name mentions", () => {
    expect(key("Codex (GPT-6)")).toBe("codex");
    expect(key("Claude in Cursor")).toBe("claude");
    expect(key("Cursor with Claude")).toBe("cursor");
  });
});
