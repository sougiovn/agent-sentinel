import { describe, expect, test } from "vitest";
import {
  applyMentionAutocomplete,
  ensureMentionPrefix,
  findActiveMentionToken,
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
});
