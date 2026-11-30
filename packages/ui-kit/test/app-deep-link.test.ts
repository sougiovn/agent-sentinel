import { describe, expect, test } from "vitest";
import { parseDeepLink, selectionHash, viewHash } from "../src/app/deep-link";

describe("parseDeepLink", () => {
  test("push notification targets", () => {
    expect(parseDeepLink("#/session/abc")).toEqual({ kind: "session", sessionId: "abc" });
    expect(parseDeepLink("/rooms/r%201")).toEqual({ kind: "room", roomId: "r 1" });
    expect(parseDeepLink("https://host/app/#/sessions/s1")).toEqual({ kind: "session", sessionId: "s1" });
  });

  test("views, with the rest of the path", () => {
    expect(parseDeepLink("#/prs")).toEqual({ kind: "view", view: "prs", rest: [] });
    expect(parseDeepLink("#settings")).toEqual({ kind: "view", view: "settings", rest: [] });
    expect(parseDeepLink("#/more/settings?x=1")).toEqual({ kind: "view", view: "more", rest: ["settings"] });
    // A bare "sessions" is the list, not a session.
    expect(parseDeepLink("#/sessions")).toEqual({ kind: "view", view: "sessions", rest: [] });
  });

  test("external URLs and empty input", () => {
    expect(parseDeepLink("https://github.com/o/r/pull/1")).toEqual({
      kind: "external",
      url: "https://github.com/o/r/pull/1",
    });
    expect(parseDeepLink("")).toBeNull();
    expect(parseDeepLink("#")).toBeNull();
    expect(parseDeepLink(null)).toBeNull();
  });

  test("viewHash round-trips", () => {
    expect(viewHash("prs")).toBe("#/prs");
    expect(parseDeepLink(viewHash("agents"))).toEqual({ kind: "view", view: "agents", rest: [] });
  });

  test("selectionHash round-trips", () => {
    expect(selectionHash({ kind: "session", id: "a b" })).toBe("#/session/a%20b");
    expect(parseDeepLink(selectionHash({ kind: "session", id: "a b" }))).toEqual({ kind: "session", sessionId: "a b" });
    expect(parseDeepLink(selectionHash({ kind: "room", id: "r1" }))).toEqual({ kind: "room", roomId: "r1" });
  });
});
