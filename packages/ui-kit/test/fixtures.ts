import type {
  PendingApproval,
  RoomMessage,
  RoomSummary,
  SessionSummary,
  TerminalSummary,
} from "../src/daemon/generated/protocol";

// Only the fields the UI logic reads; the casts keep fixtures short.

export function session(id: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return { id, title: id, cwd: "/tmp", status: "idle", pending_approvals: 0, ...extra } as SessionSummary;
}

export function terminal(id: string, extra: Partial<TerminalSummary> = {}): TerminalSummary {
  return { id, cwd: "/tmp", title: id, cols: 80, rows: 24, running: true, created_at_ms: 0, ...extra } as TerminalSummary;
}

export function approval(sessionId: string, requestId: string, createdAt = 0): PendingApproval {
  return {
    request_id: requestId,
    session_id: sessionId,
    tool_call_id: `tc-${requestId}`,
    title: requestId,
    options: [],
    created_at_ms: createdAt,
  } as PendingApproval;
}

export function room(id: string, extra: Partial<RoomSummary> = {}): RoomSummary {
  return { id, title: id, cwd: "/tmp", members: [], queued_handles: [], paused: false, ...extra } as RoomSummary;
}

export function roomMessage(roomId: string, id: string, senderKind: RoomMessage["sender_kind"]): RoomMessage {
  return { room_id: roomId, id, seq: 1, sender_kind: senderKind, mentions: [], text: id, hop_count: 0, ts_ms: 0 } as RoomMessage;
}
