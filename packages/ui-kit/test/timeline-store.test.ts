import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { flush } from "solid-js";
import type { SessionDetail, TimelineItem } from "../src/daemon/generated/protocol";
import { createDaemonStore } from "../src/daemon/store";
import { SESSION_BOOKMARKS_STORAGE_KEY, sessionBookmarkKey } from "../src/lib/session-bookmarks";
import { timelineItemCursor } from "../src/lib/timeline";
import {
  fakeConnection,
  fakeDaemonFetch,
  fakePlatform,
  type FakeDaemonOptions,
  type FakeRequest,
} from "./fake-daemon";
import { session } from "./fixtures";

function makeTimeline(count: number): TimelineItem[] {
  const items: TimelineItem[] = [];
  for (let i = 0; i < count; i++) {
    if (i % 2 === 0) {
      items.push({ type: "user_message", id: `u-${i / 2}`, text: `Prompt ${i}`, ts_ms: i + 1 });
    } else {
      items.push({ type: "agent_message", id: `m-${Math.floor(i / 2)}`, text: `Answer ${i}`, ts_ms: i + 1 });
    }
  }
  return items;
}

function setup(
  options: FakeDaemonOptions = {},
  timeline = makeTimeline(120),
): {
  store: ReturnType<typeof createDaemonStore>;
  conn: ReturnType<typeof fakeConnection>;
  requests: FakeRequest[];
  timeline: TimelineItem[];
} {
  const requests: FakeRequest[] = [];
  const fullOptions: FakeDaemonOptions = { sessions: [session("s1")], timeline, requests, ...options };
  const conn = fakeConnection(fakePlatform(), fullOptions);
  const store = createDaemonStore(conn);
  return { store, conn, requests, timeline };
}

function sessionRequests(requests: FakeRequest[]): FakeRequest[] {
  return requests.filter((r) => r.method === "GET" && r.path === "/api/sessions/s1");
}

function bookmark(hostId: string, sessionId: string, cursor: string): void {
  localStorage.setItem(
    SESSION_BOOKMARKS_STORAGE_KEY,
    JSON.stringify({ [sessionBookmarkKey(hostId, sessionId)]: cursor }),
  );
}

function readBookmarks(): Record<string, string> {
  const raw = localStorage.getItem(SESSION_BOOKMARKS_STORAGE_KEY);
  return raw ? (JSON.parse(raw) as Record<string, string>) : {};
}

beforeEach(() => {
  localStorage.removeItem(SESSION_BOOKMARKS_STORAGE_KEY);
});

afterEach(() => {
  localStorage.removeItem(SESSION_BOOKMARKS_STORAGE_KEY);
});

describe("session timeline pagination store", () => {
  test("initial load fetches the latest page and records offsets; legacy daemons load fully", async () => {
    const timeline = makeTimeline(120);
    const { store, requests } = setup({}, timeline);
    await store.loadSession("s1");

    expect(sessionRequests(requests)).toHaveLength(1);
    expect(sessionRequests(requests)[0]!.query.get("limit")).toBe("50");
    expect(sessionRequests(requests)[0]!.query.get("around")).toBeNull();
    expect(store.state.timelines.s1).toHaveLength(50);
    expect(store.state.timelines.s1?.[0]).toMatchObject({ id: "u-35" });
    expect(store.state.timelines.s1?.[49]).toMatchObject({ id: "m-59" });
    expect(store.state.timelinePages.s1).toMatchObject({
      olderOffset: timelineItemCursor(timeline[70]!),
      newerOffset: null,
      anchorCursor: null,
    });

    // An older daemon ignores query params and omits offsets: the full timeline is loaded.
    const legacyTimeline = makeTimeline(12);
    const legacy = setup(
      {
        handle: (req) =>
          req.method === "GET" && req.path === "/api/sessions/s1"
            ? {
                session: session("s1"),
                timeline: legacyTimeline,
                approvals: [],
                elicitations: [],
                queued_prompts: [],
                todos: null,
                artifacts: [],
              }
            : undefined,
      },
      legacyTimeline,
    );
    await legacy.store.loadSession("s1");
    expect(legacy.store.state.timelines.s1).toHaveLength(12);
    expect(legacy.store.state.timelinePages.s1?.olderOffset).toBeNull();
    expect(legacy.store.state.timelinePages.s1?.newerOffset).toBeNull();
  });

  test("a saved bookmark loads around it and records the anchor", async () => {
    const timeline = makeTimeline(120);
    const cursor = timelineItemCursor(timeline[60]!);
    bookmark("local", "s1", cursor);
    const { store, requests } = setup({}, timeline);
    await store.loadSession("s1");

    const req = sessionRequests(requests)[0]!;
    expect(req.query.get("limit")).toBe("50");
    expect(req.query.get("around")).toBe(cursor);
    expect(store.state.timelines.s1).toHaveLength(50);
    expect(store.state.timelines.s1?.some((item) => timelineItemCursor(item) === cursor)).toBe(true);
    expect(store.state.timelinePages.s1?.anchorCursor).toBe(cursor);
    expect(store.state.timelinePages.s1?.olderOffset).toBe(timelineItemCursor(timeline[35]!));
    expect(store.state.timelinePages.s1?.newerOffset).toBe(timelineItemCursor(timeline[84]!));
  });

  test("an invalid bookmark is cleared and falls back to the latest page", async () => {
    const timeline = makeTimeline(120);
    bookmark("local", "s1", "user:missing");
    const { store, requests } = setup({}, timeline);
    await store.loadSession("s1");

    const reqs = sessionRequests(requests);
    expect(reqs).toHaveLength(2);
    expect(reqs[0]!.query.get("around")).toBe("user:missing");
    expect(reqs[1]!.query.get("around")).toBeNull();
    expect(reqs[1]!.query.get("limit")).toBe("50");
    expect(readBookmarks()).toEqual({});
    expect(store.state.timelines.s1).toHaveLength(50);
    expect(store.state.timelines.s1?.[0]).toMatchObject({ id: "u-35" });
    expect(store.state.timelinePages.s1?.anchorCursor).toBeNull();
  });

  test("loadOlder prepends pages, preserves live changes, and isolates errors", async () => {
    const timeline = makeTimeline(120);
    const { store, conn, requests } = setup({}, timeline);
    await store.loadSession("s1");

    // Gate the older request so a live event can land while it is in flight.
    const original = conn.api.getSession.bind(conn.api);
    let release!: () => void;
    conn.api.getSession = ((id: string, query?: Parameters<typeof original>[1]) => {
      if (id === "s1" && query?.before) {
        return new Promise<SessionDetail>((resolve, reject) => {
          release = () => original(id, query).then(resolve, reject);
        });
      }
      return original(id, query);
    }) as typeof conn.api.getSession;

    const loadingOlder = store.loadOlder("s1");
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(store.state.timelinePages.s1?.loadingOlder).toBe(true);
    // Concurrent calls are guarded.
    await store.loadOlder("s1");

    store.applyEvent({
      type: "timeline_item",
      session_id: "s1",
      item: { type: "user_message", id: "u-35", text: "Edited live", ts_ms: 71 },
    });
    store.applyEvent({
      type: "timeline_item",
      session_id: "s1",
      item: { type: "user_message", id: "u-live", text: "Live tail", ts_ms: 999 },
    });
    release();
    await loadingOlder;

    const beforeReqs = sessionRequests(requests).filter((r) => r.query.get("before") !== null);
    expect(beforeReqs).toHaveLength(1);
    expect(beforeReqs[0]!.query.get("limit")).toBe("50");
    expect(beforeReqs[0]!.query.get("before")).toBe(timelineItemCursor(timeline[70]!));
    expect(store.state.timelines.s1).toHaveLength(101);
    expect(store.state.timelines.s1?.[0]).toMatchObject({ id: "u-10" });
    expect(store.state.timelines.s1?.[50]).toMatchObject({ id: "u-35", text: "Edited live" });
    expect(store.state.timelines.s1?.[100]).toMatchObject({ id: "u-live" });
    expect(store.state.timelinePages.s1?.olderOffset).toBe(timelineItemCursor(timeline[20]!));
    expect(store.state.timelinePages.s1?.newerOffset).toBeNull();

    // Now make older fail: the timeline stays, the error is separate and retry clears it.
    conn.api.getSession = ((id: string, query?: Parameters<typeof original>[1]) => {
      if (id === "s1" && query?.before) return Promise.reject(new Error("older boom"));
      return original(id, query);
    }) as typeof conn.api.getSession;
    await store.loadOlder("s1");
    expect(store.state.timelines.s1).toHaveLength(101);
    expect(store.state.timelinePages.s1?.loadingOlder).toBe(false);
    expect(store.state.timelinePages.s1?.olderError).toBe("older boom");

    conn.api.getSession = original as typeof conn.api.getSession;
    await store.loadOlder("s1");
    expect(store.state.timelinePages.s1?.olderError).toBeNull();
    expect(store.state.timelines.s1?.[0]).toMatchObject({ id: "u-0" });
    expect(store.state.timelinePages.s1?.olderOffset).toBeNull();
    expect(store.state.timelines.s1).toHaveLength(121); // 0..119 plus the live tail item
  });

  test("loadNewer appends pages, keeps the older offset, and isolates errors", async () => {
    const timeline = makeTimeline(120);
    const cursor = timelineItemCursor(timeline[60]!);
    bookmark("local", "s1", cursor);
    const { store, conn, requests } = setup({}, timeline);
    await store.loadSession("s1");
    expect(store.state.timelines.s1).toHaveLength(50);

    const original = conn.api.getSession.bind(conn.api);
    conn.api.getSession = ((id: string, query?: Parameters<typeof original>[1]) => {
      if (id === "s1" && query?.after) return Promise.reject(new Error("newer boom"));
      return original(id, query);
    }) as typeof conn.api.getSession;
    await store.loadNewer("s1");
    expect(store.state.timelines.s1).toHaveLength(50);
    expect(store.state.timelinePages.s1?.newerError).toBe("newer boom");
    expect(store.state.timelinePages.s1?.olderOffset).toBe(timelineItemCursor(timeline[35]!));

    conn.api.getSession = original as typeof conn.api.getSession;
    await store.loadNewer("s1");
    const afterReqs = sessionRequests(requests).filter((r) => r.query.get("after") !== null);
    // The rejected attempt never reached the fake daemon, so only the successful one is recorded.
    expect(afterReqs).toHaveLength(1);
    expect(afterReqs[0]!.query.get("after")).toBe(timelineItemCursor(timeline[84]!));
    expect(store.state.timelines.s1).toHaveLength(85);
    expect(store.state.timelines.s1?.[0]).toMatchObject({ id: "m-17" });
    expect(store.state.timelines.s1?.[84]).toMatchObject({ id: "m-59" });
    expect(store.state.timelines.s1?.[34]).toMatchObject({ id: "m-34" });
    expect(store.state.timelinePages.s1?.olderOffset).toBe(timelineItemCursor(timeline[35]!));
    expect(store.state.timelinePages.s1?.newerOffset).toBeNull();
    expect(store.state.timelinePages.s1?.newerError).toBeNull();
  });

  test("live events never splice across a gap, update loaded items, and reconcile at the tail", async () => {
    const timeline = makeTimeline(120);
    const cursor = timelineItemCursor(timeline[60]!);
    bookmark("local", "s1", cursor);
    const { store, conn } = setup({}, timeline);
    await store.loadSession("s1");
    expect(store.state.timelinePages.s1?.newerOffset).not.toBeNull();

    // Approvals/todos/queue still update while a gap exists.
    store.applyEvent({
      type: "approval_requested",
      approval: {
        request_id: "r1",
        session_id: "s1",
        tool_call_id: "tc",
        title: "Allow?",
        options: [],
        created_at_ms: 1,
      },
    });
    flush();
    expect(store.state.approvals.s1).toHaveLength(1);

    // Existing loaded message updates, new timeline item is deferred rather than spliced.
    store.applyEvent({
      type: "message_delta",
      session_id: "s1",
      message_id: "m-17",
      kind: "agent_message",
      delta: " +live",
      ts_ms: 1000,
    });
    store.applyEvent({
      type: "timeline_item",
      session_id: "s1",
      item: { type: "user_message", id: "u-live", text: "Live", ts_ms: 1001 },
    });
    flush();
    expect(store.state.timelines.s1?.some((item) => item.type === "agent_message" && item.id === "m-17" && item.text.endsWith(" +live"))).toBe(true);
    expect(store.state.timelines.s1?.some((item) => item.type === "user_message" && item.id === "u-live")).toBe(false);
    expect(store.state.timelines.s1).toHaveLength(50);

    // Gate loadNewer and deliver a live item while it is in flight, then reach the tail.
    const original = conn.api.getSession.bind(conn.api);
    let release!: () => void;
    conn.api.getSession = ((id: string, query?: Parameters<typeof original>[1]) => {
      if (id === "s1" && query?.after) {
        return new Promise<SessionDetail>((resolve, reject) => {
          const request = original(id, query);
          request.then((detail) => {
            release = () => resolve(detail);
          }, reject);
        });
      }
      return original(id, query);
    }) as typeof conn.api.getSession;
    const loadingNewer = store.loadNewer("s1");
    await vi.waitFor(() => expect(release).toBeDefined());
    store.applyEvent({
      type: "timeline_item",
      session_id: "s1",
      item: { type: "agent_message", id: "m-live", text: "During request", ts_ms: 1002 },
    });
    flush();
    expect(store.state.timelines.s1?.some((item) => item.type === "agent_message" && item.id === "m-live")).toBe(false);
    release();
    await loadingNewer;

    expect(store.state.timelinePages.s1?.newerOffset).toBeNull();
    const ids = store.state.timelines.s1?.map((item) =>
      item.type === "user_message" || item.type === "agent_message" ? `${item.type}:${item.id}` : item.type,
    );
    expect(ids).toContain("user_message:u-live");
    expect(ids).toContain("agent_message:m-live");
    expect(ids?.length).toBe(new Set(ids).size);
  });

  test("a deferred event already present in the fetched page is not duplicated", async () => {
    const timeline = makeTimeline(120);
    bookmark("local", "s1", timelineItemCursor(timeline[60]!));
    const { store } = setup({}, timeline);
    await store.loadSession("s1");
    const live: TimelineItem = { type: "user_message", id: "u-live", text: "Live", ts_ms: 1001 };
    timeline.push(live);
    store.applyEvent({ type: "timeline_item", session_id: "s1", item: live });
    expect(store.state.timelines.s1?.some((item) => item.type === "user_message" && item.id === "u-live")).toBe(false);
    await store.loadNewer("s1");
    const matches = store.state.timelines.s1?.filter((item) => item.type === "user_message" && item.id === "u-live");
    expect(matches).toHaveLength(1);
  });

  test("jumpToLatest replaces the window with the live tail and flushes deferred events", async () => {
    const timeline = makeTimeline(120);
    bookmark("local", "s1", timelineItemCursor(timeline[60]!));
    const { store, requests } = setup({}, timeline);
    await store.loadSession("s1");
    store.applyEvent({
      type: "timeline_item",
      session_id: "s1",
      item: { type: "user_message", id: "u-live", text: "Live", ts_ms: 1001 },
    });
    await store.jumpToLatest("s1");

    const reqs = sessionRequests(requests);
    const last = reqs[reqs.length - 1]!;
    expect(last.query.get("limit")).toBe("50");
    expect(last.query.get("around")).toBeNull();
    expect(last.query.get("before")).toBeNull();
    expect(last.query.get("after")).toBeNull();
    expect(store.state.timelines.s1?.[0]).toMatchObject({ id: "u-35" });
    expect(store.state.timelines.s1?.some((item) => item.type === "user_message" && item.id === "u-live")).toBe(true);
    expect(store.state.timelinePages.s1).toMatchObject({
      olderOffset: timelineItemCursor(timeline[70]!),
      newerOffset: null,
      anchorCursor: null,
      loadingOlder: false,
      loadingNewer: false,
    });
  });

  test("reconnect at the tail catches up with after, keeping loaded history", async () => {
    const timeline = makeTimeline(120);
    const { store, requests } = setup({}, timeline);
    const unwatch = store.watchSession("s1");
    await vi.waitFor(() => expect(store.state.loadedSessions.s1).toBe(true));
    await vi.waitFor(() => expect(store.sessionLoad("s1")?.loading).toBe(false));
    expect(store.state.timelines.s1).toHaveLength(50);

    const lastBefore = timeline[timeline.length - 1]!;
    timeline.push({ type: "user_message", id: "u-new", text: "Missed live", ts_ms: 9999 });
    const beforeCount = sessionRequests(requests).length;
    await store.refreshAll();
    await vi.waitFor(() =>
      expect(store.state.timelines.s1?.some((item) => item.type === "user_message" && item.id === "u-new")).toBe(true),
    );

    const newReqs = sessionRequests(requests).slice(beforeCount);
    expect(newReqs.some((r) => r.query.get("limit") === "50" && r.query.get("after") === timelineItemCursor(lastBefore))).toBe(
      true,
    );
    expect(store.state.timelines.s1).toHaveLength(51);
    expect(store.state.timelines.s1?.[0]).toMatchObject({ id: "u-35" });
    expect(store.state.timelinePages.s1?.olderOffset).toBe(timelineItemCursor(timeline[70]!));
    expect(store.state.timelinePages.s1?.newerOffset).toBeNull();
    unwatch();
  });

  test("reconnect at a bookmarked window refreshes metadata with limit=0 and keeps the window", async () => {
    const timeline = makeTimeline(120);
    const cursor = timelineItemCursor(timeline[60]!);
    bookmark("local", "s1", cursor);
    const { store, requests } = setup({}, timeline);
    const unwatch = store.watchSession("s1");
    await vi.waitFor(() => expect(store.state.loadedSessions.s1).toBe(true));
    await vi.waitFor(() => expect(store.sessionLoad("s1")?.loading).toBe(false));
    expect(store.state.timelines.s1).toHaveLength(50);
    expect(store.state.timelinePages.s1?.anchorCursor).toBe(cursor);

    const beforeCount = sessionRequests(requests).length;
    await store.refreshAll();
    await vi.waitFor(() =>
      expect(sessionRequests(requests).slice(beforeCount).some((r) => r.query.get("limit") === "0")).toBe(true),
    );
    const newReqs = sessionRequests(requests).slice(beforeCount);
    expect(newReqs.every((r) => r.query.get("limit") === "0")).toBe(true);
    expect(store.state.timelines.s1).toHaveLength(50);
    expect(store.state.timelines.s1?.[0]).toMatchObject({ id: "m-17" });
    expect(store.state.timelinePages.s1).toMatchObject({
      olderOffset: timelineItemCursor(timeline[35]!),
      newerOffset: timelineItemCursor(timeline[84]!),
      anchorCursor: cursor,
    });
    unwatch();
  });

  test("concurrent initial loads are deduplicated and explicit reload still refetches", async () => {
    const timeline = makeTimeline(120);
    const { store, conn, requests } = setup({}, timeline);
    const original = conn.api.getSession.bind(conn.api);
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    conn.api.getSession = (async (id: string, query?: Parameters<typeof original>[1]) => {
      calls++;
      await gate;
      return original(id, query);
    }) as typeof conn.api.getSession;

    const first = store.loadSession("s1");
    const second = store.loadSession("s1");
    expect(first).toBe(second);
    expect(calls).toBe(1);
    release();
    await first;
    expect(store.state.timelines.s1).toHaveLength(50);
    expect(sessionRequests(requests)).toHaveLength(1);

    conn.api.getSession = original as typeof conn.api.getSession;
    timeline.push({ type: "user_message", id: "u-new", text: "New", ts_ms: 9999 });
    await store.reloadSession("s1");
    expect(sessionRequests(requests).length).toBeGreaterThanOrEqual(2);
    expect(store.state.timelines.s1?.some((item) => item.type === "user_message" && item.id === "u-new")).toBe(true);
  });
});
