import { describe, expect, test } from "vitest";
import type { DaemonEvent, RoomDetail, RoomSummary, SessionTodos, TimelineItem } from "../src/daemon/generated/protocol";
import { isReplayable, reduceDaemonEvent } from "../src/daemon/reducer";
import { initialDaemonState, type DaemonState } from "../src/daemon/state";
import { approval, room, roomMessage, session, terminal } from "./fixtures";

type EventOf<T extends DaemonEvent["type"]> = Extract<DaemonEvent, { type: T }>;

function withRoomDetail(s: DaemonState, roomId: string): RoomDetail {
  const detail: RoomDetail = { room: room(roomId), messages: [], approvals: [], elicitations: [], artifacts: [] };
  s.rooms.push(detail.room);
  s.roomDetails[roomId] = detail;
  return detail;
}

// Keyed by every event type, so a new Rust event fails typecheck until it has a test here.
const cases: { [K in DaemonEvent["type"]]: () => void } = {
  hello() {
    const s = initialDaemonState();
    const ev: EventOf<"hello"> = { type: "hello", version: "0.2.0", pid: 1, started_at_ms: 0, leash_home: "/h" };
    expect(reduceDaemonEvent(s, ev)).toEqual([]);
    expect(s).toEqual(initialDaemonState());
  },

  session_updated() {
    const s = initialDaemonState();
    reduceDaemonEvent(s, { type: "session_updated", session: session("a") });
    reduceDaemonEvent(s, { type: "session_updated", session: session("b") });
    reduceDaemonEvent(s, { type: "session_updated", session: session("a", { title: "renamed" }) });
    expect(s.sessions.map((x) => [x.id, x.title])).toEqual([
      ["a", "renamed"],
      ["b", "b"],
    ]);
  },

  session_todos_updated() {
    const s = initialDaemonState();
    const todos: SessionTodos = {
      items: [{ title: "Inspect the code", status: "in_progress" }],
      total: 1,
      completed: 0,
      current: "Inspect the code",
      finished: false,
    };
    reduceDaemonEvent(s, { type: "session_todos_updated", session_id: "a", todos });
    expect(s.todos.a).toEqual(todos);
    reduceDaemonEvent(s, { type: "session_todos_updated", session_id: "a", todos: null });
    expect(s.todos.a).toBeNull();
  },

  session_removed() {
    const s = initialDaemonState();
    s.sessions = [session("a"), session("b")];
    s.timelines.a = [];
    s.loadedSessions.a = true;
    s.approvals.a = [approval("a", "r1")];
    s.todos.a = null;
    s.queues.a = [];
    reduceDaemonEvent(s, { type: "session_removed", session_id: "a" });
    expect(s.sessions.map((x) => x.id)).toEqual(["b"]);
    expect(s.timelines.a).toBeUndefined();
    expect(s.loadedSessions.a).toBeUndefined();
    expect(s.approvals.a).toBeUndefined();
    expect(s.todos.a).toBeUndefined();
    expect(s.queues.a).toBeUndefined();
  },

  timeline_item() {
    const s = initialDaemonState();
    const call = (status: string): TimelineItem => ({
      type: "tool_call",
      tool_call_id: "t1",
      title: "Edit",
      kind: "edit",
      status,
      raw_input: null,
      raw_output: null,
      ts_ms: 1,
    });
    reduceDaemonEvent(s, { type: "timeline_item", session_id: "a", item: { type: "user_message", id: "u1", text: "hi", ts_ms: 0 } });
    reduceDaemonEvent(s, { type: "timeline_item", session_id: "a", item: call("pending") });
    // A tool call update replaces the earlier entry instead of appending.
    reduceDaemonEvent(s, { type: "timeline_item", session_id: "a", item: call("completed") });
    expect(s.timelines.a).toHaveLength(2);
    expect(s.timelines.a![1]).toMatchObject({ type: "tool_call", status: "completed" });
  },

  message_delta() {
    const s = initialDaemonState();
    const delta = (kind: "agent_message" | "agent_thought", id: string, text: string): EventOf<"message_delta"> => ({
      type: "message_delta",
      session_id: "a",
      message_id: id,
      kind,
      delta: text,
      ts_ms: 5,
    });
    reduceDaemonEvent(s, delta("agent_message", "m1", "Hel"));
    reduceDaemonEvent(s, delta("agent_message", "m1", "lo"));
    // Same id but a thought: a separate item.
    reduceDaemonEvent(s, delta("agent_thought", "m1", "hmm"));
    reduceDaemonEvent(s, delta("agent_message", "m2", "Bye"));
    expect(s.timelines.a).toEqual([
      { type: "agent_message", id: "m1", text: "Hello", ts_ms: 5 },
      { type: "agent_thought", id: "m1", text: "hmm", ts_ms: 5 },
      { type: "agent_message", id: "m2", text: "Bye", ts_ms: 5 },
    ]);
  },

  approval_requested() {
    const s = initialDaemonState();
    reduceDaemonEvent(s, { type: "approval_requested", approval: approval("a", "r1") });
    reduceDaemonEvent(s, { type: "approval_requested", approval: approval("a", "r1") });
    reduceDaemonEvent(s, { type: "approval_requested", approval: approval("a", "r2") });
    expect(s.approvals.a!.map((x) => x.request_id)).toEqual(["r1", "r2"]);
  },

  elicitation_requested() {
    const s = initialDaemonState();
    const question = {
      request_id: "q1",
      session_id: "a",
      message: "Pick one",
      requested_schema: { type: "object", properties: {} },
      created_at_ms: 0,
    };
    reduceDaemonEvent(s, { type: "elicitation_requested", elicitation: question });
    reduceDaemonEvent(s, { type: "elicitation_requested", elicitation: question });
    expect(s.elicitations.a!.map((x) => x.request_id)).toEqual(["q1"]);
  },

  elicitation_resolved() {
    const s = initialDaemonState();
    s.elicitations.a = [
      {
        request_id: "q1",
        session_id: "a",
        message: "Pick one",
        requested_schema: { type: "object", properties: {} },
        created_at_ms: 0,
      },
    ];
    s.timelines.a = [
      {
        type: "elicitation_request",
        request_id: "q1",
        message: "Pick one",
        requested_schema: { type: "object", properties: {} },
        resolved_action: null,
        ts_ms: 0,
      },
    ];
    reduceDaemonEvent(s, {
      type: "elicitation_resolved",
      session_id: "a",
      request_id: "q1",
      action: "accept",
      content: { q0: "Red" },
    });
    expect(s.elicitations.a).toEqual([]);
    expect(s.timelines.a).toMatchObject([
      { type: "elicitation_request", resolved_action: "accept", resolved_content: { q0: "Red" } },
    ]);
  },

  approval_resolved() {
    const s = initialDaemonState();
    s.approvals.a = [approval("a", "r1"), approval("a", "r2")];
    const request = (id: string): TimelineItem => ({
      type: "permission_request",
      request_id: id,
      tool_call_id: "t",
      title: "Run",
      options: [],
      resolved_option_id: null,
      cancelled: false,
      ts_ms: 0,
    });
    s.timelines.a = [request("r1"), request("r2")];
    reduceDaemonEvent(s, { type: "approval_resolved", session_id: "a", request_id: "r1", option_id: "allow" });
    reduceDaemonEvent(s, { type: "approval_resolved", session_id: "a", request_id: "r2", option_id: null });
    expect(s.approvals.a).toEqual([]);
    expect(s.timelines.a).toMatchObject([
      { resolved_option_id: "allow", cancelled: false },
      { resolved_option_id: null, cancelled: true },
    ]);
  },

  queue_updated() {
    const s = initialDaemonState();
    const queue = [{ id: "q1", text: "next", created_at_ms: 0 }];
    reduceDaemonEvent(s, { type: "queue_updated", session_id: "a", queue });
    expect(s.queues.a).toEqual(queue);
  },

  terminal_updated() {
    const s = initialDaemonState();
    reduceDaemonEvent(s, { type: "terminal_updated", terminal: terminal("t1") });
    reduceDaemonEvent(s, { type: "terminal_updated", terminal: terminal("t1", { running: false }) });
    expect(s.terminals).toEqual([terminal("t1", { running: false })]);
  },

  terminal_removed() {
    const s = initialDaemonState();
    s.terminals = [terminal("t1"), terminal("t2")];
    reduceDaemonEvent(s, { type: "terminal_removed", terminal_id: "t1" });
    expect(s.terminals.map((t) => t.id)).toEqual(["t2"]);
  },

  prs_changed() {
    expect(reduceDaemonEvent(initialDaemonState(), { type: "prs_changed" })).toEqual([
      { type: "refresh", target: "prs" },
      { type: "refresh", target: "status" },
      { type: "refresh", target: "projects" },
    ]);
  },

  projects_changed() {
    const s = initialDaemonState();
    expect(reduceDaemonEvent(s, { type: "projects_changed" })).toEqual([
      { type: "refresh", target: "projects" },
    ]);
  },

  routines_changed() {
    expect(reduceDaemonEvent(initialDaemonState(), { type: "routines_changed" })).toEqual([
      { type: "refresh", target: "routines" },
      { type: "refresh", target: "status" },
    ]);
  },

  notification() {
    const effects = reduceDaemonEvent(initialDaemonState(), {
      type: "notification",
      event: "turn_finished",
      title: "Done",
      body: "Session a finished",
      session_id: "a",
      url: null,
      link: "session/a",
    });
    expect(effects).toEqual([
      {
        type: "notify",
        event: "turn_finished",
        title: "Done",
        body: "Session a finished",
        sessionId: "a",
        url: null,
        link: "session/a",
      },
    ]);
  },

  bots_changed() {
    expect(reduceDaemonEvent(initialDaemonState(), { type: "bots_changed" })).toEqual([
      { type: "refresh", target: "bots" },
    ]);
  },

  plugins_changed() {
    expect(reduceDaemonEvent(initialDaemonState(), { type: "plugins_changed" })).toEqual([]);
  },

  agent_catalogs_changed() {
    expect(reduceDaemonEvent(initialDaemonState(), { type: "agent_catalogs_changed" })).toEqual([
      { type: "refresh", target: "agentCatalogs" },
    ]);
  },

  artifacts_changed() {
    const s = initialDaemonState();
    const ev: DaemonEvent = { type: "artifacts_changed" };
    expect(reduceDaemonEvent(s, ev)).toEqual([{ type: "refresh", target: "artifacts" }]);
    expect(isReplayable(ev)).toBe(true);
    expect(s).toEqual(initialDaemonState());
  },

  room_updated() {
    const s = initialDaemonState();
    s.rooms = [room("old")];
    const detail = withRoomDetail(s, "r1");
    s.roomStreams.r1 = { handle: "bot", sessionId: "s", messageId: "m", text: "x", thought: "", latestToolTitle: null, tsMs: 0 };
    reduceDaemonEvent(s, { type: "room_updated", room: room("r1", { title: "Renamed", active_handle: null }) });
    expect(detail.room.title).toBe("Renamed");
    // No active bot any more: its live preview is gone.
    expect(s.roomStreams.r1).toBeNull();
    reduceDaemonEvent(s, { type: "room_updated", room: room("new") });
    expect(s.rooms[0]!.id).toBe("new");
  },

  room_removed() {
    const s = initialDaemonState();
    withRoomDetail(s, "r1");
    reduceDaemonEvent(s, { type: "room_removed", room_id: "r1" });
    expect(s.rooms).toEqual([]);
    expect(s.roomDetails.r1).toBeUndefined();
    expect(s.roomStreams.r1).toBeNull();
  },

  room_message_added() {
    const s = initialDaemonState();
    const detail = withRoomDetail(s, "r1");
    s.roomStreams.r1 = { handle: "bot", sessionId: "s", messageId: "m", text: "x", thought: "", latestToolTitle: null, tsMs: 0 };
    reduceDaemonEvent(s, { type: "room_message_added", room_id: "r1", message: roomMessage("r1", "m1", "human") });
    reduceDaemonEvent(s, { type: "room_message_added", room_id: "r1", message: roomMessage("r1", "m1", "human") });
    expect(detail.messages).toHaveLength(1);
    expect(s.roomStreams.r1).not.toBeNull();
    reduceDaemonEvent(s, { type: "room_message_added", room_id: "r1", message: roomMessage("r1", "m2", "bot") });
    expect(detail.messages.map((m) => m.id)).toEqual(["m1", "m2"]);
    expect(s.roomStreams.r1).toBeNull();
  },

  room_bot_stream() {
    const s = initialDaemonState();
    const ev = (kind: "agent_message" | "agent_thought", messageId: string, delta: string, handle = "bot"): EventOf<"room_bot_stream"> => ({
      type: "room_bot_stream",
      room_id: "r1",
      handle,
      session_id: `s-${handle}`,
      message_id: messageId,
      kind,
      delta,
      ts_ms: 9,
    });
    reduceDaemonEvent(s, ev("agent_thought", "m1", "think"));
    reduceDaemonEvent(s, ev("agent_message", "m1", "Hel"));
    reduceDaemonEvent(s, ev("agent_message", "m1", "lo"));
    reduceDaemonEvent(s, ev("agent_message", "m2", "Next"));
    expect(s.roomStreams.r1).toMatchObject({ handle: "bot", messageId: "m2", text: "Hello\n\nNext", thought: "think" });
    // Another bot takes over: a fresh stream.
    reduceDaemonEvent(s, ev("agent_message", "m3", "Hi", "other"));
    expect(s.roomStreams.r1).toMatchObject({ handle: "other", text: "Hi", thought: "", latestToolTitle: null });
  },

  room_bot_tool_call() {
    const s = initialDaemonState();
    const toolCall: TimelineItem = {
      type: "tool_call",
      tool_call_id: "t",
      title: "",
      kind: "read",
      status: "pending",
      raw_input: null,
      raw_output: null,
      ts_ms: 3,
    };
    expect(reduceDaemonEvent(s, { type: "room_bot_tool_call", room_id: "r1", handle: "bot", session_id: "s", item: toolCall })).toEqual([]);
    expect(s.roomStreams.r1).toMatchObject({ handle: "bot", latestToolTitle: "read", text: "" });

    const permission: TimelineItem = {
      type: "permission_request",
      request_id: "p",
      tool_call_id: "t",
      title: "Run",
      options: [],
      resolved_option_id: null,
      cancelled: false,
      ts_ms: 4,
    };
    const ev: EventOf<"room_bot_tool_call"> = { type: "room_bot_tool_call", room_id: "r1", handle: "bot", session_id: "s", item: permission };
    // Not loaded: nothing to refresh.
    expect(reduceDaemonEvent(s, ev)).toEqual([]);
    withRoomDetail(s, "r1");
    expect(reduceDaemonEvent(s, ev)).toEqual([{ type: "refresh_room", roomId: "r1" }]);
  },

  room_handoff_paused() {
    const s = initialDaemonState();
    const detail = withRoomDetail(s, "r1");
    const pause = { trigger_seq: 3, hop_count: 4, pending_handles: ["bot"] };
    reduceDaemonEvent(s, { type: "room_handoff_paused", room_id: "r1", pause });
    expect(s.rooms[0]!.handoff_paused).toEqual(pause);
    expect(detail.room.handoff_paused).toEqual(pause);
  },
};

describe("room member sessions stay out of the session list", () => {
  const member = { session_id: "bot" } as RoomSummary["members"][number];

  test("session_updated for a working room bot does not list it, while other sessions still update", () => {
    const s = initialDaemonState();
    s.rooms = [room("r1", { members: [member] })];
    reduceDaemonEvent(s, { type: "session_updated", session: session("bot", { status: "running" }) });
    reduceDaemonEvent(s, { type: "session_updated", session: session("solo", { status: "running" }) });
    expect(s.sessions.map((x) => x.id)).toEqual(["solo"]);
  });

  test("room_updated removes a member session that was already listed", () => {
    const s = initialDaemonState();
    s.sessions = [session("bot"), session("solo")];
    reduceDaemonEvent(s, { type: "room_updated", room: room("r1", { members: [member] }) });
    expect(s.sessions.map((x) => x.id)).toEqual(["solo"]);
  });
});

describe("reduceDaemonEvent", () => {
  for (const [type, run] of Object.entries(cases)) test(type, run);

  test("ignores an event type this UI doesn't know", () => {
    const s = initialDaemonState();
    expect(reduceDaemonEvent(s, { type: "from_the_future" } as unknown as DaemonEvent)).toEqual([]);
    expect(s).toEqual(initialDaemonState());
  });

  test("removal and late update events keep archived project details read-only", () => {
    const s = initialDaemonState();
    s.archivedSessions.a = session("a", { archived_at: 12345, status: "exited" });
    s.timelines.a = [{ type: "user_message", id: "u1", text: "history", ts_ms: 1 }];
    s.loadedSessions.a = true;

    reduceDaemonEvent(s, { type: "session_removed", session_id: "a" });
    expect(s.archivedSessions.a?.archived_at).toBe(12345);
    expect(s.timelines.a).toHaveLength(1);
    expect(s.loadedSessions.a).toBe(true);

    reduceDaemonEvent(s, { type: "session_updated", session: session("a") });
    expect(s.sessions).toEqual([]);
    expect(s.archivedSessions.a?.archived_at).toBe(12345);

    const archivedRoom = room("r", { archived_at: 67890 });
    s.roomDetails.r = {
      room: archivedRoom,
      messages: [roomMessage("r", "m1", "human")],
      approvals: [],
      elicitations: [],
      artifacts: [],
    };
    reduceDaemonEvent(s, { type: "room_removed", room_id: "r" });
    expect(s.rooms).toEqual([]);
    expect(s.roomDetails.r?.room.archived_at).toBe(67890);
    expect(s.roomDetails.r?.messages).toHaveLength(1);
  });
});

describe("replay after a refresh", () => {
  test("replayable events give the same state when applied twice", () => {
    const events: DaemonEvent[] = [
      { type: "session_updated", session: session("a") },
      { type: "approval_requested", approval: approval("a", "r1") },
      {
        type: "session_todos_updated",
        session_id: "a",
        todos: {
          items: [{ title: "Inspect the code", status: "in_progress" }],
          total: 1,
          completed: 0,
          current: "Inspect the code",
          finished: false,
        },
      },
      { type: "terminal_updated", terminal: terminal("t") },
      { type: "room_updated", room: room("r") },
      { type: "session_removed", session_id: "b" },
    ];
    for (const ev of events) expect(isReplayable(ev)).toBe(true);
    const once = initialDaemonState();
    const twice = initialDaemonState();
    for (const ev of events) reduceDaemonEvent(once, ev);
    for (const ev of [...events, ...events]) reduceDaemonEvent(twice, ev);
    expect(twice).toEqual(once);
  });

  test("streaming deltas are not replayed, since a refresh keeps timelines", () => {
    expect(isReplayable({ type: "message_delta" } as DaemonEvent)).toBe(false);
    expect(isReplayable({ type: "timeline_item" } as DaemonEvent)).toBe(false);
  });
});
