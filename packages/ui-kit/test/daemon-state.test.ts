import { describe, expect, test } from "vitest";
import type { DaemonStatus, RepoView, RoomSummary } from "../src/daemon/generated/protocol";
import {
  allApprovals,
  applyRoomDetail,
  applySessionDetail,
  applySnapshot,
  archiveRoomLocally,
  archiveSessionLocally,
  initialDaemonState,
  pendingApprovalCount,
  resetDaemonState,
  restoreRoomLocally,
  restoreSessionLocally,
  upsertSession,
  upsertTerminal,
} from "../src/daemon/state";
import { approval, room, roomMessage, session, terminal } from "./fixtures";

describe("daemon state", () => {
  test("a snapshot replaces the lists and groups approvals by session", () => {
    const s = initialDaemonState();
    s.timelines.a = [];
    expect(s.loaded).toBe(false);
    applySnapshot(s, {
      status: { pid: 1 } as DaemonStatus,
      sessions: [session("a")],
      approvals: [approval("a", "r1"), approval("b", "r2"), approval("a", "r3")],
      elicitations: [],
      terminals: [terminal("t")],
      prs: [],
      routines: [],
      repoView: {} as RepoView,
      rooms: [room("r")],
      bots: [],
    });
    expect(s.loaded).toBe(true);
    expect(Object.keys(s.approvals).sort()).toEqual(["a", "b"]);
    expect(s.approvals.a!.map((x) => x.request_id)).toEqual(["r1", "r3"]);
    // Loaded timelines survive a snapshot; only details refetch them.
    expect(s.timelines.a).toEqual([]);
  });

  test("session detail fills timeline, approvals, queue and marks it loaded", () => {
    const s = initialDaemonState();
    applySessionDetail(s, {
      session: session("a", { title: "t" }),
      timeline: [{ type: "turn_finished", stop_reason: "end_turn", ts_ms: 0 }],
      approvals: [approval("a", "r1")],
      elicitations: [],
      queued_prompts: [],
      todos: {
        items: [{ title: "Inspect the code", status: "in_progress" }],
        total: 1,
        completed: 0,
        current: "Inspect the code",
        finished: false,
      },
      artifacts: [],
    });
    expect(s.sessions).toHaveLength(1);
    expect(s.loadedSessions.a).toBe(true);
    expect(s.timelines.a).toHaveLength(1);
    expect(s.approvals.a).toHaveLength(1);
    expect(s.todos.a?.current).toBe("Inspect the code");
    expect(s.queues.a).toEqual([]);
  });

  test("upserts can prepend", () => {
    const s = initialDaemonState();
    upsertSession(s, session("a"));
    upsertSession(s, session("b"), "start");
    upsertTerminal(s, terminal("t1"));
    upsertTerminal(s, terminal("t2"), "start");
    expect(s.sessions.map((x) => x.id)).toEqual(["b", "a"]);
    expect(s.terminals.map((x) => x.id)).toEqual(["t2", "t1"]);
  });

  test("room detail upserts the room too", () => {
    const s = initialDaemonState();
    applyRoomDetail(s, { room: room("r"), messages: [], approvals: [], elicitations: [], artifacts: [] });
    expect(s.rooms.map((r) => r.id)).toEqual(["r"]);
    expect(s.roomDetails.r).toBeDefined();
  });

  test("archived session and room details stay out of active lists", () => {
    const s = initialDaemonState();
    s.sessions = [session("a")];
    s.rooms = [room("r")];

    applySessionDetail(s, {
      session: session("a", { archived_at: 12345 }),
      timeline: [{ type: "user_message", id: "u1", text: "history", ts_ms: 1 }],
      approvals: [],
      elicitations: [],
      queued_prompts: [],
      todos: null,
      artifacts: [],
    });
    expect(s.sessions).toEqual([]);
    expect(s.archivedSessions.a?.archived_at).toBe(12345);
    expect(s.timelines.a).toHaveLength(1);

    applyRoomDetail(s, {
      room: room("r", { archived_at: 67890 }),
      messages: [],
      approvals: [],
      elicitations: [],
      artifacts: [],
    });
    expect(s.rooms).toEqual([]);
    expect(s.roomDetails.r?.room.archived_at).toBe(67890);
  });

  test("optimistic archive keeps loaded read-only chat state and can be restored", () => {
    const s = initialDaemonState();
    const activeSession = session("a");
    s.sessions = [activeSession];
    s.timelines.a = [{ type: "user_message", id: "u1", text: "history", ts_ms: 1 }];
    s.loadedSessions.a = true;

    archiveSessionLocally(s, "a", 12345);
    expect(s.sessions).toEqual([]);
    expect(s.archivedSessions.a?.archived_at).toBe(12345);
    expect(s.archivedSessions.a?.status).toBe("exited");
    expect(s.timelines.a).toHaveLength(1);
    expect(s.loadedSessions.a).toBe(true);

    restoreSessionLocally(s, activeSession);
    expect(s.sessions.map((x) => x.id)).toEqual(["a"]);
    expect(s.archivedSessions.a).toBeUndefined();
    expect(s.timelines.a).toHaveLength(1);

    const activeRoom = room("r");
    s.rooms = [activeRoom];
    s.roomDetails.r = {
      room: activeRoom,
      messages: [roomMessage("r", "m1", "human")],
      approvals: [],
      elicitations: [],
      artifacts: [],
    };
    archiveRoomLocally(s, "r", 67890);
    expect(s.rooms).toEqual([]);
    expect(s.roomDetails.r?.room.archived_at).toBe(67890);
    expect(s.roomDetails.r?.messages).toHaveLength(1);

    restoreRoomLocally(s, activeRoom);
    expect(s.rooms.map((r) => r.id)).toEqual(["r"]);
    expect(s.roomDetails.r?.room.archived_at).toBeUndefined();
    expect(s.roomDetails.r?.messages).toHaveLength(1);
  });

  test("approvals: oldest first, and the badge count takes the larger source", () => {
    const s = initialDaemonState();
    s.approvals = { a: [approval("a", "late", 20)], b: [approval("b", "early", 10)] };
    expect(allApprovals(s).map((x) => x.request_id)).toEqual(["early", "late"]);
    expect(pendingApprovalCount(s)).toBe(2);
    s.sessions = [session("a", { pending_approvals: 3 })];
    expect(pendingApprovalCount(s)).toBe(3);
  });

  test("snapshot drops sessions that back room members", () => {
    const s = initialDaemonState();
    applySnapshot(s, {
      status: { pid: 1 } as DaemonStatus,
      sessions: [session("bot"), session("solo")],
      approvals: [],
      elicitations: [],
      terminals: [],
      prs: [],
      routines: [],
      repoView: {} as RepoView,
      rooms: [room("r", { members: [{ session_id: "bot" } as RoomSummary["members"][number]] })],
      bots: [],
    });
    expect(s.sessions.map((x) => x.id)).toEqual(["solo"]);
  });

  test("reset clears everything for a host switch", () => {
    const s = initialDaemonState();
    s.sessions = [session("a")];
    s.roomStreams.r = null;
    s.loaded = true;
    resetDaemonState(s);
    expect(s).toEqual(initialDaemonState());
  });
});
