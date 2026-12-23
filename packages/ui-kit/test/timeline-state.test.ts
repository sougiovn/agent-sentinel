import { describe, expect, test } from "vitest";
import type { SessionDetail } from "../src/daemon/generated/protocol";
import {
  applyLiveMessageDelta,
  applyLiveTimelineItem,
  applyNewerTimelinePage,
  applyOlderTimelinePage,
  applySessionDetail,
  applySessionMetadata,
  initialDaemonState,
  mergeLatestTimelinePage,
  removeSession,
} from "../src/daemon/state";
import { session } from "./fixtures";
import { timelineItemCursor } from "../src/lib/timeline";

type PagedDetail = SessionDetail & {
  timeline_older_offset?: string | null;
  timeline_newer_offset?: string | null;
};

function detail(
  id: string,
  timeline: SessionDetail["timeline"],
  offsets: { older?: string | null; newer?: string | null } = {},
): PagedDetail {
  const result: PagedDetail = {
    session: session(id),
    timeline,
    approvals: [],
    elicitations: [],
    queued_prompts: [],
    todos: null,
    artifacts: [],
  };
  if (offsets.older !== undefined) result.timeline_older_offset = offsets.older;
  if (offsets.newer !== undefined) result.timeline_newer_offset = offsets.newer;
  return result;
}

const u = (id: string, text = id, ts_ms = 0) => ({ type: "user_message" as const, id, text, ts_ms });

describe("timeline pagination state", () => {
  test("initial detail records offsets and defaults missing offsets to null", () => {
    const s = initialDaemonState();
    const items = [u("u1"), u("u2")];
    applySessionDetail(s, detail("a", items, { older: "user:u1", newer: "user:u2" }), { anchorCursor: "user:u2" });
    expect(s.timelines.a).toEqual(items);
    expect(s.timelinePages.a).toEqual({
      olderOffset: "user:u1",
      newerOffset: "user:u2",
      loadingOlder: false,
      loadingNewer: false,
      olderError: null,
      newerError: null,
      anchorCursor: "user:u2",
    });

    // Older daemons omit the fields: treat as a full timeline with no more pages.
    applySessionDetail(s, detail("b", [u("u3")]));
    expect(s.timelinePages.b?.olderOffset).toBeNull();
    expect(s.timelinePages.b?.newerOffset).toBeNull();
  });

  test("prepends older pages without overwriting live updates or newer state", () => {
    const s = initialDaemonState();
    const mid = u("u3", "middle");
    applySessionDetail(s, detail("s", [mid, u("u4")], { older: "user:u3", newer: "user:u4" }));
    // A live update landed on u3 while the older page was in flight.
    mid.text = "updated";
    s.timelinePages.s!.loadingOlder = true;
    s.timelinePages.s!.olderError = "stale";
    applyOlderTimelinePage(
      s,
      "s",
      detail("s", [u("u1"), u("u2"), u("u3", "server old")], { older: "user:u1", newer: "user:u1" }),
    );
    expect(s.timelines.s?.map((x) => x.type === "user_message" && x.text)).toEqual([
      "u1",
      "u2",
      "updated",
      "u4",
    ]);
    expect(s.timelinePages.s?.olderOffset).toBe("user:u1");
    expect(s.timelinePages.s?.newerOffset).toBe("user:u4");
    expect(s.timelinePages.s?.loadingOlder).toBe(false);
    expect(s.timelinePages.s?.olderError).toBeNull();
  });

  test("appends newer pages keeping the older boundary and skipping duplicates", () => {
    const s = initialDaemonState();
    applySessionDetail(s, detail("s", [u("u1"), u("u2")], { older: "user:u1", newer: "user:u2" }));
    s.timelinePages.s!.loadingNewer = true;
    s.timelinePages.s!.newerError = "stale";
    applyNewerTimelinePage(s, "s", detail("s", [u("u2"), u("u3"), u("u4")], { older: "user:u2", newer: "user:u4" }));
    expect(s.timelines.s?.map((x) => x.type === "user_message" && x.id)).toEqual(["u1", "u2", "u3", "u4"]);
    expect(s.timelinePages.s?.olderOffset).toBe("user:u1");
    expect(s.timelinePages.s?.newerOffset).toBe("user:u4");
    expect(s.timelinePages.s?.loadingNewer).toBe(false);
    expect(s.timelinePages.s?.newerError).toBeNull();
  });

  test("merges a latest fallback page into already loaded history", () => {
    const s = initialDaemonState();
    applySessionDetail(s, detail("s", [u("u1"), u("u2")], { older: "user:u1", newer: "user:u2" }));
    mergeLatestTimelinePage(s, "s", detail("s", [u("u2", "server u2"), u("u3")], { older: null, newer: null }));
    expect(s.timelines.s?.map((x) => x.type === "user_message" && [x.id, x.text])).toEqual([
      ["u1", "u1"],
      ["u2", "server u2"],
      ["u3", "u3"],
    ]);
    // Merging the latest page keeps the loaded older boundary.
    expect(s.timelinePages.s?.olderOffset).toBe("user:u1");
    expect(s.timelinePages.s?.newerOffset).toBeNull();
  });

  test("live events only touch loaded items while a gap exists", () => {
    const s = initialDaemonState();
    applySessionDetail(s, detail("s", [u("u1"), u("u2")], { older: "user:u1", newer: "user:u2" }));
    applyLiveTimelineItem(s, "s", u("u1", "live updated"));
    applyLiveTimelineItem(s, "s", u("future"));
    expect(s.timelines.s?.map((x) => x.type === "user_message" && x.id)).toEqual(["u1", "u2"]);
    expect(s.timelines.s?.[0]).toMatchObject({ id: "u1", text: "live updated" });

    applyLiveMessageDelta(s, "s", {
      kind: "agent_message",
      message_id: "m1",
      delta: "future",
      ts_ms: 1,
    });
    expect(s.timelines.s).toHaveLength(2);
    expect(s.timelines.s?.some((x) => x.type === "agent_message")).toBe(false);
  });

  test("prepend/append live items behave normally at the tail", () => {
    const s = initialDaemonState();
    applySessionDetail(s, detail("s", [u("u1")]));
    applyLiveTimelineItem(s, "s", u("u2"));
    applyLiveTimelineItem(s, "s", u("u1", "edited"));
    applyLiveMessageDelta(s, "s", {
      kind: "agent_message",
      message_id: "m1",
      delta: "Hel",
      ts_ms: 1,
    });
    applyLiveMessageDelta(s, "s", {
      kind: "agent_message",
      message_id: "m1",
      delta: "lo",
      ts_ms: 2,
    });
    expect(s.timelines.s).toMatchObject([
      { type: "user_message", id: "u1", text: "edited" },
      { type: "user_message", id: "u2" },
      { type: "agent_message", id: "m1", text: "Hello" },
    ]);
  });

  test("metadata refresh preserves the loaded timeline and pagination", () => {
    const s = initialDaemonState();
    applySessionDetail(s, detail("s", [u("u1"), u("u2")], { older: "user:u1", newer: "user:u2" }));
    applySessionMetadata(s, detail("s", [u("u9")]));
    expect(s.timelines.s?.map((x) => x.type === "user_message" && x.id)).toEqual(["u1", "u2"]);
    expect(s.timelinePages.s?.olderOffset).toBe("user:u1");
    expect(s.timelinePages.s?.newerOffset).toBe("user:u2");
  });

  test("removing a session drops its pagination state", () => {
    const s = initialDaemonState();
    s.timelines.s = [u("u1")];
    s.timelinePages.s = {
      olderOffset: timelineItemCursor(u("u1")),
      newerOffset: null,
      loadingOlder: false,
      loadingNewer: false,
      olderError: null,
      newerError: null,
      anchorCursor: null,
    };
    s.loadedSessions.s = true;
    removeSession(s, "s");
    expect(s.timelinePages.s).toBeUndefined();
  });
});
