import { describe, expect, test } from "vitest";
import {
  applyMentionAutocomplete,
  ensureMentionPrefix,
  findActiveMentionToken,
  splitMentionText,
} from "../../src/lib/mentions";

describe("room mention autocomplete and swipe-to-reply helpers", () => {
  test("detects active @token at cursor and ignores emails", () => {
    expect(findActiveMentionToken("@ar", 3)).toEqual({ start: 0, end: 3, query: "ar" });
    expect(findActiveMentionToken("hello @", 7)).toEqual({ start: 6, end: 7, query: "" });
    expect(findActiveMentionToken("email alice@example.com", 20)).toBeNull();
    expect(findActiveMentionToken("@arch done", 10)).toBeNull();
  });

  test("applies mention autocomplete cleanly", () => {
    const token = findActiveMentionToken("ask @ru to check", 7)!;
    const res = applyMentionAutocomplete("ask @ru to check", token, "rust");
    expect(res.text).toBe("ask @rust to check");
    expect(res.cursorPos).toBe(10);
  });

  test("auto-tags handle once without duplicating existing mention", () => {
    expect(ensureMentionPrefix("", "rust")).toBe("@rust ");
    expect(ensureMentionPrefix("fix tests", "rust")).toBe("@rust fix tests");
    expect(ensureMentionPrefix("@rust fix tests", "rust")).toBe("@rust fix tests");
    expect(ensureMentionPrefix("please @RUST check", "rust")).toBe("please @RUST check");
  });

  test("splits known mention handles case-insensitively and ignores emails and unknown handles", () => {
    expect(splitMentionText("hi @Architect, a@rust.dev @nobody @rust!", ["architect", "rust"])).toEqual([
      { text: "hi " },
      { text: "@Architect", handle: "architect" },
      { text: ", a@rust.dev @nobody " },
      { text: "@rust", handle: "rust" },
      { text: "!" },
    ]);
  });

  test("recognizes mentions containing zero-width characters after @ or inside handles", () => {
    expect(splitMentionText("hi @\u200Bg-brainstormer and @rust\u200C-bot!", ["g-brainstormer", "rust-bot"])).toEqual([
      { text: "hi " },
      { text: "@\u200Bg-brainstormer", handle: "g-brainstormer" },
      { text: " and " },
      { text: "@rust\u200C-bot", handle: "rust-bot" },
      { text: "!" },
    ]);
    expect(ensureMentionPrefix("@\u200Brust check", "rust")).toBe("@\u200Brust check");
  });
});
