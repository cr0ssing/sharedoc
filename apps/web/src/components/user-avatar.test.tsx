import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Comment } from "@sharedoc/shared";
import { AuthorAvatar } from "@/viewer/thread-card";
import { UserAvatar } from "./user-avatar";

const brandOf = (html: string) => /data-agent-brand="([^"]+)"/.exec(html)?.[1];

describe("UserAvatar product logos", () => {
  it("gives an agent named after a product its logo", () => {
    const html = renderToStaticMarkup(
      <UserAvatar id="agent-0001abcd" name="Claude (reviewer)" kind="agent" />,
    );
    expect(brandOf(html)).toBe("claude");
    expect(html).toContain("<path");
  });

  it("keeps the bot icon for other agents", () => {
    const html = renderToStaticMarkup(<UserAvatar id="agent-0001abcd" name="Agent" kind="agent" />);
    expect(brandOf(html)).toBeUndefined();
    expect(html).toContain("lucide-bot");
  });

  it("never gives a human a logo", () => {
    const html = renderToStaticMarkup(<UserAvatar id="human-0001abcd" name="Claude Monet" />);
    expect(brandOf(html)).toBeUndefined();
    expect(html).toContain(">CM<");
  });

  it("keeps the account badge on an agent acting for an account", () => {
    const author = {
      id: "agent-0001abcd",
      name: "Codex",
      kind: "agent",
      account: { id: "user-1", name: "Ana Example", avatarUrl: null },
    } as Comment["author"];
    const html = renderToStaticMarkup(<AuthorAvatar author={author} />);
    expect(html).toContain('data-testid="agent-for-account"');
    expect(brandOf(html)).toBe("codex");
    expect(html).toContain(">AE<");
  });
});
