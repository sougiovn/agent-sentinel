import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import "../../../apps/desktop-ui/src/index.css";
import type { SessionSummary, TimelineItem } from "../src/daemon/generated/protocol";
import { LeashUi } from "../src/features/LeashUi";
import { COMPOSER_DRAFTS_STORAGE_KEY, clearAllInMemoryDraftAttachments } from "../src/lib/composer-drafts";
import { writeSessionBookmark } from "../src/lib/session-bookmarks";
import { timelineItemCursor } from "../src/lib/timeline";
import { FakeWebSocket, fakeConnection, fakePlatform, type FakeDaemonOptions, type FakeRequest } from "./fake-daemon";
import { session } from "./fixtures";

let container: HTMLDivElement;
let dispose: (() => void) | undefined;
let requests: FakeRequest[];

const $ = (selector: string, root: ParentNode = document) => root.querySelector<HTMLElement>(selector);
const sessionRequests = () => requests.filter((r) => r.method === "GET" && r.path === "/api/sessions/s1");

function makeTimeline(count: number): TimelineItem[] {
  const items: TimelineItem[] = [];
  for (let i = 0; i < count; i++) {
    if (i % 2 === 0) items.push({ type: "user_message", id: `u-${i / 2}`, text: `Prompt ${i}`, ts_ms: i + 1 });
    else items.push({ type: "agent_message", id: `m-${Math.floor(i / 2)}`, text: `Answer ${i}`, ts_ms: i + 1 });
  }
  return items;
}

function mount(options: FakeDaemonOptions) {
  requests = [];
  const platform = fakePlatform();
  const connection = fakeConnection(platform, { requests, ...options });
  dispose = render(() => <LeashUi platform={platform} connection={connection} />, container);
}

async function openChat(): Promise<{ chat: HTMLElement; scroll: HTMLElement }> {
  const chat = await vi.waitFor(() => {
    const el = $('[data-session-chat="s1"]');
    expect(el).not.toBeNull();
    return el!;
  });
  const scroll = await vi.waitFor(() => {
    const entry = $("[data-timeline-entry-cursor]", chat);
    expect(entry).not.toBeNull();
    const el = entry!.closest<HTMLElement>(".scroll-touch");
    expect(el).not.toBeNull();
    return el!;
  });
  return { chat, scroll };
}

function scrollTo(el: HTMLElement, top: number) {
  el.scrollTop = top;
  el.dispatchEvent(new Event("scroll"));
  flush();
}

beforeEach(() => {
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
  localStorage.clear();
  clearAllInMemoryDraftAttachments();
  container = document.createElement("div");
  container.style.width = "100vw";
  container.style.height = "100vh";
  document.body.style.margin = "0";
  document.body.appendChild(container);
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  container.remove();
  vi.unstubAllGlobals();
  localStorage.removeItem(COMPOSER_DRAFTS_STORAGE_KEY);
  clearAllInMemoryDraftAttachments();
  history.replaceState(null, "", location.pathname + location.search);
});

describe("chat timeline pagination", () => {
  test("opens the latest page and prepends older pages on scroll-up without losing the viewport", async () => {
    const timeline = makeTimeline(120);
    const s1: SessionSummary = session("s1", { title: "Paged chat" });
    history.replaceState(null, "", "#/session/s1");
    mount({ sessions: [s1], timeline });

    const { chat, scroll } = await openChat();
    expect(sessionRequests()[0]!.query.get("limit")).toBe("50");
    expect(sessionRequests()[0]!.query.get("around")).toBeNull();
    expect(chat.querySelectorAll("[data-timeline-entry-cursor]")).toHaveLength(50);

    scrollTo(scroll, 0);
    await vi.waitFor(() => {
      const before = sessionRequests().filter((r) => r.query.get("before") !== null);
      expect(before).toHaveLength(1);
      expect(before[0]!.query.get("before")).toBe(timelineItemCursor(timeline[70]!));
    });
    await vi.waitFor(() => expect(chat.querySelectorAll("[data-timeline-entry-cursor]")).toHaveLength(100));
    // The visible message stays where it was: the prepended height is added to scrollTop.
    expect(scroll.scrollTop).toBeGreaterThan(0);
  });

  test("resumes at the bookmarked item near the top and pages forward without jumping", async () => {
    const timeline = makeTimeline(120);
    const bookmark = timelineItemCursor(timeline[60]!);
    writeSessionBookmark("local", "s1", bookmark);
    const s1: SessionSummary = session("s1", { title: "Bookmarked chat" });
    history.replaceState(null, "", "#/session/s1");
    mount({ sessions: [s1], timeline });

    const { chat, scroll } = await openChat();
    const first = sessionRequests()[0]!;
    expect(first.query.get("around")).toBe(bookmark);
    expect(first.query.get("limit")).toBe("50");

    // The bookmarked entry is positioned at the top of the viewport instead of the bottom.
    await vi.waitFor(() => expect(scroll.scrollTop).toBeGreaterThan(0));
    const anchor = [...chat.querySelectorAll<HTMLElement>("[data-timeline-entry-cursor]")].find(
      (el) => el.dataset.timelineEntryCursor === bookmark,
    )!;
    expect(anchor).toBeDefined();
    const offset = anchor.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
    expect(offset).toBeGreaterThan(-4);
    expect(offset).toBeLessThan(120);

    // Scrolling to the end of the loaded window fetches the newer page with the `after` cursor.
    scrollTo(scroll, scroll.scrollHeight);
    await vi.waitFor(() => {
      const after = sessionRequests().filter((r) => r.query.get("after") !== null);
      expect(after).toHaveLength(1);
      expect(after[0]!.query.get("after")).toBe(timelineItemCursor(timeline[84]!));
    });
    await vi.waitFor(() =>
      expect(chat.querySelectorAll("[data-timeline-entry-cursor]").length).toBeGreaterThan(50),
    );
  });
});
