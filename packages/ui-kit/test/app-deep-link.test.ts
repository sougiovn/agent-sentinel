import { describe, expect, test } from "vitest";
import { appLinkToHash, notificationTarget, parseDeepLink, selectionHash, viewHash } from "../src/app/deep-link";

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
    expect(parseDeepLink("#/projects")).toEqual({ kind: "view", view: "projects", rest: [] });
    expect(parseDeepLink("#/projects/p%201")).toEqual({ kind: "view", view: "projects", rest: ["p 1"] });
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

describe("appLinkToHash", () => {
  test("maps leash:// links to the app's hash routes", () => {
    expect(appLinkToHash("leash://session/abc")).toBe("#/session/abc");
    expect(appLinkToHash("leash://room/r%201/")).toBe("#/room/r%201");
    expect(appLinkToHash("LEASH:///tickets/PROJ-1?x=1")).toBe("#/tickets/PROJ-1");
    expect(appLinkToHash("leash://#/routines/daily")).toBe("#/routines/daily");
    expect(parseDeepLink(appLinkToHash("leash://prs/o%2Fr%231"))).toEqual({
      kind: "view",
      view: "prs",
      rest: ["o/r#1"],
    });
    expect(parseDeepLink(appLinkToHash("leash://projects/p-42"))).toEqual({
      kind: "view",
      view: "projects",
      rest: ["p-42"],
    });
  });

  test("ignores other URLs and empty routes", () => {
    expect(appLinkToHash("https://example.com/session/abc")).toBeNull();
    expect(appLinkToHash("leash://")).toBeNull();
    expect(appLinkToHash("")).toBeNull();
    expect(appLinkToHash(null)).toBeNull();
  });
});

describe("notificationTarget", () => {
  test("prefers the link, then the session, then the URL", () => {
    expect(notificationTarget({ link: "room/r1", sessionId: "s1", url: null })).toEqual({ kind: "room", roomId: "r1" });
    expect(notificationTarget({ link: null, sessionId: "s1", url: "/rooms/r1" })).toEqual({
      kind: "session",
      sessionId: "s1",
    });
    expect(notificationTarget({ link: null, sessionId: null, url: "https://github.com/o/r/pull/1" })).toEqual({
      kind: "external",
      url: "https://github.com/o/r/pull/1",
    });
    expect(notificationTarget({ link: null, sessionId: null, url: null })).toBeNull();
  });
});
