import { describe, expect, test } from "vitest";
import type { TimelineItem } from "../src/daemon/generated/protocol";
import {
  fnv1a64Hex,
  groupTimelineItems,
  timelineEntryContainsCursor,
  timelineEntryCursor,
  timelineItemCursor,
} from "../src/lib/timeline";

describe("FNV-1a 64-bit cursor hash", () => {
  test("matches standard 64-bit vectors in lowercase 16-char hex", () => {
    expect(fnv1a64Hex("")).toBe("cbf29ce484222325");
    expect(fnv1a64Hex("a")).toBe("af63dc4c8601ec8c");
    expect(fnv1a64Hex("hello")).toBe("a430d84680aabd0b");
    expect(fnv1a64Hex("boom")).toBe("cd2fd39bc6b0130a");
    expect(fnv1a64Hex("Permission denied")).toBe("d9f98b1e0625d3a5");
  });

  test("hashes UTF-8 bytes", () => {
    expect(fnv1a64Hex("héllo")).toBe("a35ff71f960240e0");
    expect(fnv1a64Hex("🚀")).toBe("ff06d33875097bda");
  });
});

describe("timelineItemCursor", () => {
  test("matches the daemon cursor for every timeline item type", () => {
    const cases: Array<[TimelineItem, string]> = [
      [{ type: "user_message", id: "u1", text: "hi", ts_ms: 1 }, "user:u1"],
      [{ type: "agent_message", id: "m1", text: "hi", ts_ms: 2 }, "agent:m1"],
      [{ type: "agent_thought", id: "th1", text: "hmm", ts_ms: 3 }, "thought:th1"],
      [
        {
          type: "tool_call",
          tool_call_id: "tc1",
          title: "Read",
          kind: "read",
          status: "completed",
          raw_input: null,
          raw_output: null,
          ts_ms: 4,
        },
        "tool:tc1",
      ],
      [
        {
          type: "permission_request",
          request_id: "r1",
          tool_call_id: "tc1",
          title: "Allow?",
          options: [],
          resolved_option_id: null,
          cancelled: false,
          ts_ms: 5,
        },
        "perm:r1",
      ],
      [
        {
          type: "elicitation_request",
          request_id: "q1",
          message: "Pick",
          requested_schema: {},
          resolved_action: null,
          ts_ms: 6,
        },
        "ask:q1",
      ],
      [{ type: "turn_finished", stop_reason: "end_turn", ts_ms: 7 }, "done:7:end_turn"],
      [{ type: "error", message: "boom", ts_ms: 8 }, "err:8:cd2fd39bc6b0130a"],
    ];
    for (const [item, expected] of cases) expect(timelineItemCursor(item)).toBe(expected);
  });
});

describe("timeline display keys and bookmark cursors", () => {
  test("turn and error keys stay stable when older items prepend", () => {
    const older: TimelineItem[] = [
      { type: "user_message", id: "u0", text: "before", ts_ms: 0 },
      { type: "error", message: "boom", ts_ms: 1 },
      { type: "turn_finished", stop_reason: "end_turn", ts_ms: 2 },
    ];
    const current: TimelineItem[] = [
      { type: "error", message: "boom", ts_ms: 10 },
      { type: "turn_finished", stop_reason: "end_turn", ts_ms: 20 },
      { type: "agent_message", id: "m1", text: "done", ts_ms: 21 },
    ];
    const before = groupTimelineItems(current);
    const after = groupTimelineItems([...older, ...current]);
    const beforeIds = before.map((entry) => entry.id);
    const afterIds = after.map((entry) => entry.id);
    expect(afterIds.slice(-beforeIds.length)).toEqual(beforeIds);
  });

  test("maps display entries to a concrete raw item cursor", () => {
    const timeline: TimelineItem[] = [
      { type: "user_message", id: "u1", text: "go", ts_ms: 1 },
      {
        type: "tool_call",
        tool_call_id: "tc1",
        title: "Read",
        kind: "read",
        status: "completed",
        raw_input: null,
        raw_output: null,
        ts_ms: 2,
      },
      {
        type: "agent_thought",
        id: "th1",
        text: "hmm",
        ts_ms: 3,
      },
    ];
    const entries = groupTimelineItems(timeline);
    expect(entries[0]?.type).toBe("item");
    expect(timelineEntryCursor(entries[0]!)).toBe("user:u1");
    expect(entries[1]?.type).toBe("activity_group");
    expect(timelineEntryCursor(entries[1]!)).toBe("thought:th1");
    expect(timelineEntryContainsCursor(entries[1]!, "tool:tc1")).toBe(true);
    expect(timelineEntryContainsCursor(entries[1]!, "thought:th1")).toBe(true);
    expect(timelineEntryContainsCursor(entries[1]!, "user:u1")).toBe(false);
  });
});
