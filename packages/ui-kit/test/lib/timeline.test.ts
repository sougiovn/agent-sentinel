import { describe, expect, test } from "vitest";
import type { TimelineItem } from "../../src/daemon/generated/protocol";
import { formatActivityGroupSummary, groupTimelineItems, sentinelPromptLabel } from "../../src/lib/timeline";

describe("sentinel prompt label", () => {
  test("is null for the user's own prompts, including ones stored without a source", () => {
    expect(sentinelPromptLabel("user")).toBeNull();
    expect(sentinelPromptLabel(undefined)).toBeNull();
    expect(sentinelPromptLabel(null)).toBeNull();
  });

  test("names why Sentinel sent the prompt", () => {
    expect(sentinelPromptLabel("pr_fix")).toBe("PR fix");
    expect(sentinelPromptLabel("pr_handoff")).toBe("PR handoff");
    expect(sentinelPromptLabel("ticket")).toBe("Ticket");
    expect(sentinelPromptLabel("routine")).toBe("Routine");
    expect(sentinelPromptLabel("room")).toBe("Room");
  });
});

describe("timeline grouping", () => {
  test("groups consecutive thoughts and tool calls between user and agent messages", () => {
    const timeline: TimelineItem[] = [
      { type: "user_message", id: "u1", text: "Fix the bug", ts_ms: 1000 },
      { type: "agent_thought", id: "th1", text: "Let me inspect files", ts_ms: 1100 },
      {
        type: "tool_call",
        tool_call_id: "tc1",
        title: "read_file",
        kind: "read",
        status: "completed",
        raw_input: { path: "a.ts" },
        raw_output: "ok",
        ts_ms: 1200,
      },
      {
        type: "tool_call",
        tool_call_id: "tc2",
        title: "edit_file",
        kind: "edit",
        status: "completed",
        raw_input: { path: "a.ts" },
        raw_output: "done",
        ts_ms: 1300,
      },
      { type: "agent_thought", id: "th2", text: "Looks good", ts_ms: 1400 },
      { type: "agent_message", id: "m1", text: "I fixed the bug!", ts_ms: 1500 },
      { type: "turn_finished", stop_reason: "end_turn", ts_ms: 1600 },
    ];

    const entries = groupTimelineItems(timeline);
    expect(entries).toHaveLength(4);
    expect(entries[0]).toMatchObject({ type: "item", item: { type: "user_message" } });
    expect(entries[1]).toMatchObject({
      type: "activity_group",
      id: "group:thought:th1",
      thoughtCount: 2,
      toolCallCount: 2,
      permissionCount: 0,
      runningToolCount: 0,
      failedToolCount: 0,
      firstTsMs: 1100,
      lastTsMs: 1400,
    });
    if (entries[1]?.type === "activity_group") {
      expect(entries[1].items).toHaveLength(4);
      expect(formatActivityGroupSummary(entries[1])).toBe("2 tool calls · 2 thoughts");
    }
    expect(entries[2]).toMatchObject({ type: "item", item: { type: "agent_message" } });
    expect(entries[3]).toMatchObject({ type: "item", item: { type: "turn_finished" } });
  });

  test("absorbs empty agent messages and in-between permission requests without splitting groups", () => {
    const timeline: TimelineItem[] = [
      {
        type: "tool_call",
        tool_call_id: "tc1",
        title: "run_command",
        kind: "exec",
        status: "completed",
        raw_input: null,
        raw_output: null,
        ts_ms: 100,
      },
      {
        type: "permission_request",
        request_id: "pr1",
        tool_call_id: "tc1",
        title: "Allow bash?",
        options: [],
        resolved_option_id: "allow",
        cancelled: false,
        ts_ms: 150,
      },
      { type: "agent_message", id: "empty", text: "   \n  ", ts_ms: 175 },
      {
        type: "tool_call",
        tool_call_id: "tc2",
        title: "run_tests",
        kind: "exec",
        status: "running",
        raw_input: null,
        raw_output: null,
        ts_ms: 200,
      },
    ];

    const entries = groupTimelineItems(timeline);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      type: "activity_group",
      toolCallCount: 2,
      thoughtCount: 0,
      permissionCount: 1,
      runningToolCount: 1,
      latestActiveTitle: "run_tests",
    });
  });

  test("keeps separate groups when non-empty agent messages appear between tool runs", () => {
    const timeline: TimelineItem[] = [
      { type: "agent_thought", id: "t1", text: "Step 1", ts_ms: 100 },
      { type: "agent_message", id: "m1", text: "Interim update", ts_ms: 200 },
      {
        type: "tool_call",
        tool_call_id: "tc1",
        title: "check",
        kind: "read",
        status: "failed",
        raw_input: null,
        raw_output: null,
        ts_ms: 300,
      },
      { type: "agent_message", id: "m2", text: "Final answer", ts_ms: 400 },
    ];

    const entries = groupTimelineItems(timeline);
    expect(entries).toHaveLength(4);
    expect(entries[0]?.type).toBe("activity_group");
    expect(entries[1]).toMatchObject({ type: "item", item: { type: "agent_message", id: "m1" } });
    expect(entries[2]).toMatchObject({
      type: "activity_group",
      toolCallCount: 1,
      failedToolCount: 1,
    });
    expect(entries[3]).toMatchObject({ type: "item", item: { type: "agent_message", id: "m2" } });
  });

  test("breaks a tool call's images out into their own chat message", () => {
    const timeline: TimelineItem[] = [
      { type: "agent_thought", id: "t1", text: "Take a screenshot", ts_ms: 1 },
      {
        type: "tool_call",
        tool_call_id: "tc-shot",
        title: "browser_take_screenshot",
        kind: "other",
        status: "completed",
        raw_input: null,
        raw_output: null,
        images: [{ data_b64: "AA==", mime_type: "image/png", name: "shot.png" }],
        ts_ms: 2,
      },
      {
        type: "tool_call",
        tool_call_id: "tc-next",
        title: "read_file",
        kind: "read",
        status: "completed",
        raw_input: null,
        raw_output: null,
        ts_ms: 3,
      },
      { type: "agent_message", id: "m1", text: "Done", ts_ms: 4 },
    ];

    const entries = groupTimelineItems(timeline);
    expect(entries).toHaveLength(4);
    expect(entries[0]).toMatchObject({ type: "activity_group", toolCallCount: 1, thoughtCount: 1 });
    expect(entries[1]).toMatchObject({
      type: "tool_images",
      toolCallId: "tc-shot",
      images: [{ name: "shot.png" }],
    });
    expect(entries[2]).toMatchObject({ type: "activity_group", toolCallCount: 1 });
    expect(entries[3]).toMatchObject({ type: "item", item: { type: "agent_message", id: "m1" } });
  });

  test("shows the same image once when a later tool reads the same file", () => {
    const image = { data_b64: "AA==", mime_type: "image/png", name: "shot.png" };
    const timeline: TimelineItem[] = [
      {
        type: "tool_call",
        tool_call_id: "tc-shot",
        title: "browser_take_screenshot",
        kind: "other",
        status: "completed",
        raw_input: null,
        raw_output: null,
        images: [image],
        ts_ms: 1,
      },
      {
        type: "tool_call",
        tool_call_id: "tc-read",
        title: "read",
        kind: "read",
        status: "completed",
        raw_input: null,
        raw_output: null,
        images: [image],
        ts_ms: 2,
      },
    ];

    const entries = groupTimelineItems(timeline);
    expect(entries.filter((entry) => entry.type === "tool_images")).toHaveLength(1);
  });

  test("keeps standalone permission requests visible when no thoughts or tool calls are adjacent", () => {
    const timeline: TimelineItem[] = [
      {
        type: "permission_request",
        request_id: "pr1",
        tool_call_id: "tc1",
        title: "Allow write?",
        options: [],
        resolved_option_id: null,
        cancelled: false,
        ts_ms: 500,
      },
    ];

    const entries = groupTimelineItems(timeline);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      type: "item",
      item: { type: "permission_request", request_id: "pr1" },
    });
  });
});
