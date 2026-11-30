import { describe, expect, test } from "vitest";
import { parseInline, parseMarkdown, type InlineToken } from "../../src/lib/markdown";

function findTokens(
  tokens: InlineToken[],
  predicate: (t: InlineToken) => boolean,
): InlineToken[] {
  const results: InlineToken[] = [];
  for (const tok of tokens) {
    if (predicate(tok)) results.push(tok);
    if ("children" in tok && Array.isArray(tok.children)) {
      results.push(...findTokens(tok.children, predicate));
    }
  }
  return results;
}

describe("markdown inline link parsing", () => {
  test("parses standard markdown links", () => {
    const tokens = parseInline("Check [GitHub](https://github.com/org/repo) now.");
    const links = findTokens(tokens, (t) => t.type === "link");
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({
      type: "link",
      href: "https://github.com/org/repo",
      children: [{ type: "text", text: "GitHub" }],
    });
  });

  test("parses links inside bold, italic, and strikethrough", () => {
    const tokens = parseInline(
      "See **[PR #42](https://github.com/org/repo/pull/42)**, *[docs](https://example.com/docs)*, and ~~[old](https://old.example.com)~~.",
    );
    const links = findTokens(tokens, (t) => t.type === "link");
    expect(links).toHaveLength(3);
    expect(links.map((l) => (l.type === "link" ? l.href : ""))).toEqual([
      "https://github.com/org/repo/pull/42",
      "https://example.com/docs",
      "https://old.example.com",
    ]);
  });

  test("parses formatted labels inside links (code, bold, nested brackets)", () => {
    const tokens = parseInline(
      "Open [`SessionChatView.tsx`](https://github.com/a/b/SessionChatView.tsx) and [**PR [WIP] #12**](https://github.com/a/b/pull/12)",
    );
    const links = findTokens(tokens, (t) => t.type === "link");
    expect(links).toHaveLength(2);
    expect(links[0]).toMatchObject({
      type: "link",
      href: "https://github.com/a/b/SessionChatView.tsx",
      children: [{ type: "code", text: "SessionChatView.tsx" }],
    });
    expect(links[1]).toMatchObject({
      type: "link",
      href: "https://github.com/a/b/pull/12",
      children: [{ type: "bold", children: [{ type: "text", text: "PR [WIP] #12" }] }],
    });
  });

  test("does not break links when snake_case identifiers appear on the same line", () => {
    const tokens = parseInline(
      "Updated session_id in [my_repo_pr](https://github.com/org/my_repo/pull/7) and tool_call_id.",
    );
    const links = findTokens(tokens, (t) => t.type === "link");
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({
      type: "link",
      href: "https://github.com/org/my_repo/pull/7",
      children: [{ type: "text", text: "my_repo_pr" }],
    });
    const italics = findTokens(tokens, (t) => t.type === "italic");
    expect(italics).toHaveLength(0);
  });

  test("handles parentheses in URLs, angle brackets, and optional titles", () => {
    const tokens = parseInline(
      `Read [Rust](https://en.wikipedia.org/wiki/Rust_(programming_language)) and [Guide](https://example.com/guide "Full Guide") and [Spaces](<https://example.com/my page>).`,
    );
    const links = findTokens(tokens, (t) => t.type === "link");
    expect(links).toHaveLength(3);
    expect(links[0]).toMatchObject({
      href: "https://en.wikipedia.org/wiki/Rust_(programming_language)",
    });
    expect(links[1]).toMatchObject({
      href: "https://example.com/guide",
      title: "Full Guide",
    });
    expect(links[2]).toMatchObject({
      href: "https://example.com/my page",
    });
  });

  test("parses file:// links and relative file links cleanly without raw markdown", () => {
    const tokens = parseInline(
      "Edited [SessionChatView.tsx](file:///home/user/repos/agent-sentinel/apps/pwa-ui/src/components/SessionChatView.tsx#L10-L25) and [`README.md`](./README.md).",
    );
    const fileLinks = findTokens(tokens, (t) => t.type === "file_link");
    expect(fileLinks).toHaveLength(2);
    expect(fileLinks[0]).toMatchObject({
      type: "file_link",
      path: "/home/user/repos/agent-sentinel/apps/pwa-ui/src/components/SessionChatView.tsx",
      lineRef: "10-25",
      children: [{ type: "text", text: "SessionChatView.tsx" }],
    });
    expect(fileLinks[1]).toMatchObject({
      type: "file_link",
      path: "./README.md",
      children: [{ type: "code", text: "README.md" }],
    });
  });

  test("parses autolinks and bare URLs without swallowing trailing punctuation", () => {
    const tokens = parseInline(
      "Visit <https://example.com/auto>, (https://example.com/in-parens), and https://example.com/end.",
    );
    const links = findTokens(tokens, (t) => t.type === "link");
    expect(links.map((l) => (l.type === "link" ? l.href : ""))).toEqual([
      "https://example.com/auto",
      "https://example.com/in-parens",
      "https://example.com/end",
    ]);
  });

  test("parses reference-style links and strips reference definitions", () => {
    const md = [
      "See [the docs][docs] and [Home][].",
      "",
      '[docs]: https://example.com/docs "Docs"',
      "[home]: https://example.com",
    ].join("\n");
    const blocks = parseMarkdown(md);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.type).toBe("paragraph");
    const links =
      blocks[0]?.type === "paragraph"
        ? findTokens(blocks[0].tokens, (t) => t.type === "link")
        : [];
    expect(links).toHaveLength(2);
    expect(links[0]).toMatchObject({
      href: "https://example.com/docs",
      title: "Docs",
    });
    expect(links[1]).toMatchObject({
      href: "https://example.com",
    });
  });

  test("neutralizes unsafe javascript: and data: links safely", () => {
    const tokens = parseInline("Do not click [bad](javascript:alert(1)) or [img](data:text/html,hi).");
    const links = findTokens(tokens, (t) => t.type === "link" || t.type === "file_link");
    expect(links).toHaveLength(0);
    expect(tokens.map((t) => (t.type === "text" ? t.text : "")).join("")).toBe(
      "Do not click bad or img.",
    );
  });

  test("parses links inside markdown tables", () => {
    const md = [
      "| File | Link |",
      "| --- | --- |",
      "| App | [Open](https://example.com/app) |",
    ].join("\n");
    const blocks = parseMarkdown(md);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.type).toBe("table");
    if (blocks[0]?.type === "table") {
      const cellLinks = findTokens(blocks[0].rows[0]![1]!, (t) => t.type === "link");
      expect(cellLinks).toHaveLength(1);
      expect(cellLinks[0]).toMatchObject({ href: "https://example.com/app" });
    }
  });
});
