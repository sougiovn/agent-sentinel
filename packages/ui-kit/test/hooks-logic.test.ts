import { describe, expect, test } from "vitest";
import { breakpointFor, breakpointQuery } from "../src/hooks/breakpoints";
import { matchesHotkey, parseHotkey, type HotkeyEvent } from "../src/hooks/hotkey";

const key = (k: string, mods: Partial<Omit<HotkeyEvent, "key">> = {}): HotkeyEvent => ({
  key: k,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  ...mods,
});

describe("hotkeys", () => {
  test("mod is Cmd on Apple platforms and Ctrl elsewhere", () => {
    expect(matchesHotkey(key("k", { metaKey: true }), "mod+k", true)).toBe(true);
    expect(matchesHotkey(key("k", { ctrlKey: true }), "mod+k", true)).toBe(false);
    expect(matchesHotkey(key("k", { ctrlKey: true }), "mod+k", false)).toBe(true);
    expect(matchesHotkey(key("k", { metaKey: true }), "mod+k", false)).toBe(false);
  });

  test("extra modifiers don't match", () => {
    expect(matchesHotkey(key("K", { metaKey: true, shiftKey: true }), "mod+k", true)).toBe(false);
    expect(matchesHotkey(key("K", { metaKey: true, shiftKey: true }), "mod+shift+k", true)).toBe(true);
    expect(matchesHotkey(key("k", { metaKey: true, altKey: true }), "mod+k", true)).toBe(false);
    expect(matchesHotkey(key("k"), "mod+k", true)).toBe(false);
  });

  test("symbols ignore Shift, aliases resolve, and mod+/ stays distinct from mod+shift+/", () => {
    expect(matchesHotkey(key("?", { shiftKey: true }), "?", false)).toBe(true);
    expect(matchesHotkey(key("Escape"), "esc", false)).toBe(true);
    expect(parseHotkey("mod++")).toMatchObject({ key: "+", mod: true });

    expect(matchesHotkey(key("/", { metaKey: true }), "mod+/", true)).toBe(true);
    expect(matchesHotkey(key("/", { metaKey: true, shiftKey: true }), "mod+/", true)).toBe(false);
    expect(matchesHotkey(key("?", { metaKey: true, shiftKey: true, code: "Slash" }), "mod+/", true)).toBe(false);
    expect(matchesHotkey(key("?", { metaKey: true, shiftKey: true, code: "Slash" }), "mod+shift+/", true)).toBe(true);
    expect(matchesHotkey(key("/", { ctrlKey: true, shiftKey: true, code: "Slash" }), "mod+shift+/", false)).toBe(true);
    expect(matchesHotkey(key("/", { metaKey: true }), "mod+shift+/", true)).toBe(false);
  });
});

describe("breakpoints", () => {
  test("match Tailwind's defaults", () => {
    expect(breakpointQuery("lg")).toBe("(min-width: 64rem)");
    expect(breakpointFor(390)).toBe("base");
    expect(breakpointFor(640)).toBe("sm");
    expect(breakpointFor(1023)).toBe("md");
    expect(breakpointFor(1024)).toBe("lg");
    expect(breakpointFor(1280)).toBe("xl");
  });
});
