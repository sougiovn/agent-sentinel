import type {
  AgentModelCatalog,
  ArtifactSummary,
  BotProfile,
  DaemonStatus,
  PendingApproval,
  PendingElicitation,
  PrListEntry,
  ProjectSummary,
  QueuedPrompt,
  RepoView,
  RoomDetail,
  RoomSummary,
  RoutineListEntry,
  SessionDetail,
  SessionSummary,
  SessionTodos,
  TerminalSummary,
  TimelineItem,
} from "./generated/protocol";
import { timelineItemCursor } from "../lib/timeline";

/** Pagination window state for one session's timeline. */
export interface TimelinePageState {
  /** Cursor to pass as `before` for the next older page, or null when the start is loaded. */
  olderOffset: string | null;
  /** Cursor to pass as `after` for the next newer page, or null when the live tail is loaded. */
  newerOffset: string | null;
  loadingOlder: boolean;
  loadingNewer: boolean;
  olderError: string | null;
  newerError: string | null;
  /** Cursor a window was opened around, so the UI can position it. */
  anchorCursor: string | null;
}

function emptyTimelinePage(anchorCursor: string | null = null): TimelinePageState {
  return {
    olderOffset: null,
    newerOffset: null,
    loadingOlder: false,
    loadingNewer: false,
    olderError: null,
    newerError: null,
    anchorCursor,
  };
}

/** The pagination fields the daemon adds to SessionDetail; older daemons omit them. */
export interface SessionDetailPaginationFields {
  timeline_older_offset?: string | null;
  timeline_newer_offset?: string | null;
}

export function sessionDetailPageOffsets(detail: SessionDetail): {
  olderOffset: string | null;
  newerOffset: string | null;
} {
  const fields = detail as SessionDetail & SessionDetailPaginationFields;
  return {
    olderOffset: fields.timeline_older_offset ?? null,
    newerOffset: fields.timeline_newer_offset ?? null,
  };
}

/** What a room's active bot is saying right now, before its reply lands as a room message. */
export interface LiveRoomBotStream {
  handle: string;
  sessionId: string;
  messageId: string;
  text: string;
  thought: string;
  latestToolTitle: string | null;
  tsMs: number;
}

/**
 * Everything the UI mirrors from the active host. The helpers below mutate it in place, so they
 * work on a Solid store draft and on a plain object in tests.
 */
export interface DaemonState {
  /** The first snapshot from this host has landed; until then the lists are unknown, not empty. */
  loaded: boolean;
  status: DaemonStatus | null;
  sessions: SessionSummary[];
  /** Archived sessions loaded on demand (e.g. from a Project) without polluting `sessions`. */
  archivedSessions: Record<string, SessionSummary>;
  /** Filled by session detail loads and by streamed timeline events. */
  timelines: Record<string, TimelineItem[]>;
  /** Pagination window per loaded session timeline. */
  timelinePages: Record<string, TimelinePageState>;
  /** Sessions whose full detail has been fetched at least once. */
  loadedSessions: Record<string, boolean>;
  queues: Record<string, QueuedPrompt[]>;
  approvals: Record<string, PendingApproval[]>;
  elicitations: Record<string, PendingElicitation[]>;
  /** Daemon-normalized task lists, one per session; `null` when the agent has none. */
  todos: Record<string, SessionTodos | null>;
  terminals: TerminalSummary[];
  prs: PrListEntry[];
  artifacts: ArtifactSummary[];
  /** Sum of artifact sizes on disk (all artifacts matching the list, not just the loaded page). */
  artifactsTotalBytes: number;
  projects: ProjectSummary[];
  routines: RoutineListEntry[];
  repoView: RepoView | null;
  rooms: RoomSummary[];
  roomDetails: Record<string, RoomDetail>;
  roomStreams: Record<string, LiveRoomBotStream | null>;
  bots: BotProfile[];
  /** Models and thinking levels per agent, for the pickers; empty until fetched. */
  agentCatalogs: AgentModelCatalog[];
}

export function initialDaemonState(): DaemonState {
  return {
    loaded: false,
    status: null,
    sessions: [],
    archivedSessions: {},
    timelines: {},
    timelinePages: {},
    loadedSessions: {},
    queues: {},
    approvals: {},
    elicitations: {},
    todos: {},
    terminals: [],
    prs: [],
    artifacts: [],
    artifactsTotalBytes: 0,
    projects: [],
    routines: [],
    repoView: null,
    rooms: [],
    roomDetails: {},
    roomStreams: {},
    bots: [],
    agentCatalogs: [],
  };
}

/** Clears everything that belongs to a host, in place (switching hosts). */
export function resetDaemonState(s: DaemonState): void {
  Object.assign(s, initialDaemonState());
}

export interface DaemonSnapshot {
  status: DaemonStatus;
  sessions: SessionSummary[];
  approvals: PendingApproval[];
  elicitations: PendingElicitation[];
  terminals: TerminalSummary[];
  prs: PrListEntry[];
  artifacts?: ArtifactSummary[];
  artifactsTotalBytes?: number;
  projects?: ProjectSummary[];
  routines: RoutineListEntry[];
  repoView: RepoView;
  rooms: RoomSummary[];
  bots: BotProfile[];
}

export function groupApprovals(list: PendingApproval[]): Record<string, PendingApproval[]> {
  const bySession: Record<string, PendingApproval[]> = {};
  for (const a of list) (bySession[a.session_id] ??= []).push(a);
  return bySession;
}

export function groupElicitations(list: PendingElicitation[]): Record<string, PendingElicitation[]> {
  const bySession: Record<string, PendingElicitation[]> = {};
  for (const e of list) (bySession[e.session_id] ??= []).push(e);
  return bySession;
}

/** True when the session backs a room member, which lives in its room instead of the session list. */
export function isRoomMemberSession(s: Pick<DaemonState, "rooms">, sessionId: string): boolean {
  return s.rooms.some((room) => room.members.some((m) => m.session_id === sessionId));
}

/** Drops any listed session a room owns; member sessions belong in the room, not the session list. */
export function hideRoomMemberSessions(s: DaemonState, room: RoomSummary): void {
  if (room.members.length === 0) return;
  const ids = new Set(room.members.map((m) => m.session_id));
  s.sessions = s.sessions.filter((x) => !ids.has(x.id));
}

export function applySnapshot(s: DaemonState, snap: DaemonSnapshot): void {
  s.status = snap.status;
  s.rooms = snap.rooms;
  s.sessions = snap.sessions.filter((x) => !isRoomMemberSession(s, x.id));
  s.approvals = groupApprovals(snap.approvals);
  s.elicitations = groupElicitations(snap.elicitations);
  s.terminals = snap.terminals;
  s.prs = snap.prs;
  s.artifacts = snap.artifacts ?? [];
  s.artifactsTotalBytes = snap.artifactsTotalBytes ?? 0;
  s.projects = snap.projects ?? [];
  s.routines = snap.routines;
  s.repoView = snap.repoView;
  s.bots = snap.bots;
  s.loaded = true;
}

export function upsertSession(s: DaemonState, session: SessionSummary, where: "start" | "end" = "end"): void {
  const idx = s.sessions.findIndex((x) => x.id === session.id);
  if (idx >= 0) s.sessions[idx] = session;
  else if (where === "start") s.sessions.unshift(session);
  else s.sessions.push(session);
}

export function removeSession(s: DaemonState, sessionId: string): void {
  s.sessions = s.sessions.filter((x) => x.id !== sessionId);
  delete s.archivedSessions[sessionId];
  delete s.timelines[sessionId];
  delete s.timelinePages[sessionId];
  delete s.loadedSessions[sessionId];
  delete s.approvals[sessionId];
  delete s.elicitations[sessionId];
  delete s.todos[sessionId];
  delete s.queues[sessionId];
}

/** Moves a session into the archived map immediately, keeping its loaded timeline for read-only chat. */
export function archiveSessionLocally(s: DaemonState, sessionId: string, archivedAt: number): void {
  const base = s.sessions.find((x) => x.id === sessionId) ?? s.archivedSessions[sessionId];
  if (!base) return;
  s.archivedSessions[sessionId] = {
    ...base,
    archived_at: base.archived_at ?? archivedAt,
    status: "exited",
    pending_approvals: 0,
    pending_elicitations: 0,
  };
  s.sessions = s.sessions.filter((x) => x.id !== sessionId);
}

/** Undoes an optimistic archive when the request fails. */
export function restoreSessionLocally(s: DaemonState, session: SessionSummary): void {
  delete s.archivedSessions[session.id];
  upsertSession(s, session);
}

/** Moves a room into its loaded detail as archived immediately, keeping messages for read-only chat. */
export function archiveRoomLocally(s: DaemonState, roomId: string, archivedAt: number): void {
  const detail = s.roomDetails[roomId];
  const base = s.rooms.find((r) => r.id === roomId) ?? detail?.room;
  if (!base) return;
  const archived = { ...base, archived_at: base.archived_at ?? archivedAt };
  s.rooms = s.rooms.filter((r) => r.id !== roomId);
  if (detail) detail.room = archived;
  s.roomStreams[roomId] = null;
}

/** Undoes an optimistic archive when the request fails. */
export function restoreRoomLocally(s: DaemonState, room: RoomSummary): void {
  upsertRoom(s, room);
}

/** Applies the non-timeline part of a session detail response, preserving any loaded window. */
export function applySessionMetadata(s: DaemonState, detail: SessionDetail): void {
  const sid = detail.session.id;
  if (detail.session.archived_at != null) {
    s.archivedSessions[sid] = detail.session;
    s.sessions = s.sessions.filter((x) => x.id !== sid);
  } else {
    delete s.archivedSessions[sid];
    upsertSession(s, detail.session);
  }
  s.approvals[sid] = detail.approvals;
  s.elicitations[sid] = detail.elicitations ?? [];
  s.todos[sid] = detail.todos ?? null;
  s.queues[sid] = detail.queued_prompts ?? [];
}

export function applySessionDetail(
  s: DaemonState,
  detail: SessionDetail,
  options: { anchorCursor?: string | null } = {},
): void {
  const sid = detail.session.id;
  applySessionMetadata(s, detail);
  const offsets = sessionDetailPageOffsets(detail);
  s.timelines[sid] = detail.timeline;
  s.loadedSessions[sid] = true;
  s.timelinePages[sid] = {
    ...emptyTimelinePage(options.anchorCursor ?? null),
    olderOffset: offsets.olderOffset,
    newerOffset: offsets.newerOffset,
  };
}

/** True while the loaded window stops before the live tail. */
export function isTimelineGap(s: Pick<DaemonState, "timelinePages">, sessionId: string): boolean {
  return s.timelinePages[sessionId]?.newerOffset != null;
}

export function findTimelineItemIndex(list: TimelineItem[], item: TimelineItem): number {
  const cursor = timelineItemCursor(item);
  return list.findIndex((existing) => timelineItemCursor(existing) === cursor);
}

/** Replaces the item with the same cursor in place, or appends it. */
export function upsertTimelineItem(list: TimelineItem[], item: TimelineItem): void {
  const idx = findTimelineItemIndex(list, item);
  if (idx >= 0) list[idx] = item;
  else list.push(item);
}

/** Prepend an older page without overwriting live changes to items already in the window. */
export function applyOlderTimelinePage(s: DaemonState, sessionId: string, detail: SessionDetail): void {
  const existing = s.timelines[sessionId] ?? [];
  const seen = new Set(existing.map(timelineItemCursor));
  const fresh: TimelineItem[] = [];
  for (const item of detail.timeline) {
    const cursor = timelineItemCursor(item);
    if (seen.has(cursor)) continue;
    seen.add(cursor);
    fresh.push(item);
  }
  s.timelines[sessionId] = [...fresh, ...existing];
  const offsets = sessionDetailPageOffsets(detail);
  const page = s.timelinePages[sessionId];
  if (page) {
    page.olderOffset = offsets.olderOffset;
    page.loadingOlder = false;
    page.olderError = null;
  } else {
    s.timelinePages[sessionId] = {
      ...emptyTimelinePage(),
      olderOffset: offsets.olderOffset,
      newerOffset: offsets.newerOffset,
    };
  }
}

/** Append a newer page, keeping the older boundary and any live updates to loaded items. */
export function applyNewerTimelinePage(s: DaemonState, sessionId: string, detail: SessionDetail): void {
  const existing = s.timelines[sessionId] ?? [];
  const seen = new Set(existing.map(timelineItemCursor));
  const appended: TimelineItem[] = [];
  for (const item of detail.timeline) {
    const cursor = timelineItemCursor(item);
    if (seen.has(cursor)) continue;
    seen.add(cursor);
    appended.push(item);
  }
  s.timelines[sessionId] = [...existing, ...appended];
  const offsets = sessionDetailPageOffsets(detail);
  const page = s.timelinePages[sessionId];
  if (page) {
    page.newerOffset = offsets.newerOffset;
    page.loadingNewer = false;
    page.newerError = null;
  } else {
    s.timelinePages[sessionId] = {
      ...emptyTimelinePage(),
      olderOffset: offsets.olderOffset,
      newerOffset: offsets.newerOffset,
    };
  }
}

/**
 * Merge a latest window into already loaded history (catch-up fallback): existing items update
 * in place and new items append, so older scrolled pages are not dropped.
 */
export function mergeLatestTimelinePage(s: DaemonState, sessionId: string, detail: SessionDetail): void {
  const existing = s.timelines[sessionId] ?? [];
  const hadItems = existing.length > 0;
  for (const item of detail.timeline) upsertTimelineItem(existing, item);
  s.timelines[sessionId] = existing;
  const offsets = sessionDetailPageOffsets(detail);
  const page = s.timelinePages[sessionId];
  if (page) {
    if (!hadItems) page.olderOffset = offsets.olderOffset;
    page.newerOffset = offsets.newerOffset;
    page.loadingNewer = false;
    page.newerError = null;
  } else {
    s.timelinePages[sessionId] = {
      ...emptyTimelinePage(),
      olderOffset: offsets.olderOffset,
      newerOffset: offsets.newerOffset,
    };
  }
}

/** Applies a live timeline item: updates loaded items, never splices across a gap. */
export function applyLiveTimelineItem(s: DaemonState, sessionId: string, item: TimelineItem): void {
  if (isTimelineGap(s, sessionId)) {
    const list = s.timelines[sessionId];
    if (!list) return;
    const idx = findTimelineItemIndex(list, item);
    if (idx >= 0) list[idx] = item;
    return;
  }
  const list = (s.timelines[sessionId] ??= []);
  upsertTimelineItem(list, item);
}

/** Applies a live message delta: updates loaded messages, never splices across a gap. */
export function applyLiveMessageDelta(
  s: DaemonState,
  sessionId: string,
  delta: { kind: "agent_message" | "agent_thought"; message_id: string; delta: string; ts_ms: number },
): void {
  const list = s.timelines[sessionId];
  const existing = list?.find(
    (x) => (x.type === "agent_message" || x.type === "agent_thought") && x.type === delta.kind && x.id === delta.message_id,
  );
  if (existing?.type === "agent_message" || existing?.type === "agent_thought") {
    existing.text += delta.delta;
    return;
  }
  if (isTimelineGap(s, sessionId)) return;
  (s.timelines[sessionId] ??= []).push({
    type: delta.kind,
    id: delta.message_id,
    text: delta.delta,
    ts_ms: delta.ts_ms,
  });
}

/** True when a live timeline event refers to an item/message already present in the window. */
export function timelineEventMatchesLoaded(
  s: DaemonState,
  sessionId: string,
  event:
    | { type: "timeline_item"; item: TimelineItem }
    | { type: "message_delta"; kind: "agent_message" | "agent_thought"; message_id: string },
): boolean {
  const list = s.timelines[sessionId];
  if (!list) return false;
  if (event.type === "timeline_item") return findTimelineItemIndex(list, event.item) >= 0;
  return list.some(
    (x) =>
      (x.type === "agent_message" || x.type === "agent_thought") &&
      x.type === event.kind &&
      x.id === event.message_id,
  );
}

/**
 * Applies deferred deltas after their message was fetched with a page. A page snapshot may
 * already contain some or all of the streamed text, so avoid duplicating what is there.
 */
export function applyReconciledMessageDelta(
  s: DaemonState,
  sessionId: string,
  delta: { kind: "agent_message" | "agent_thought"; message_id: string; delta: string; ts_ms: number },
): void {
  const list = (s.timelines[sessionId] ??= []);
  const existing = list.find(
    (x) => (x.type === "agent_message" || x.type === "agent_thought") && x.type === delta.kind && x.id === delta.message_id,
  );
  if (existing?.type === "agent_message" || existing?.type === "agent_thought") {
    if (!delta.delta) return;
    if (existing.text.endsWith(delta.delta)) return;
    if (delta.delta.startsWith(existing.text)) {
      existing.text = delta.delta;
      return;
    }
    existing.text += delta.delta;
    return;
  }
  list.push({ type: delta.kind, id: delta.message_id, text: delta.delta, ts_ms: delta.ts_ms });
}

export function upsertTerminal(s: DaemonState, terminal: TerminalSummary, where: "start" | "end" = "end"): void {
  const idx = s.terminals.findIndex((t) => t.id === terminal.id);
  if (idx >= 0) s.terminals[idx] = terminal;
  else if (where === "start") s.terminals.unshift(terminal);
  else s.terminals.push(terminal);
}

export function removeTerminal(s: DaemonState, terminalId: string): void {
  s.terminals = s.terminals.filter((t) => t.id !== terminalId);
}

/** Drops a deleted artifact and subtracts it from the total disk usage. */
export function removeArtifact(s: DaemonState, artifactId: string): void {
  const found = s.artifacts.find((a) => a.id === artifactId);
  if (!found) return;
  s.artifacts = s.artifacts.filter((a) => a.id !== artifactId);
  s.artifactsTotalBytes = Math.max(0, s.artifactsTotalBytes - Math.max(0, found.size_bytes));
}

/** New rooms go first, matching the daemon's newest-first list. */
export function upsertRoom(s: DaemonState, room: RoomSummary): void {
  const idx = s.rooms.findIndex((r) => r.id === room.id);
  if (idx >= 0) s.rooms[idx] = room;
  else s.rooms.unshift(room);
  const detail = s.roomDetails[room.id];
  if (detail) detail.room = room;
  hideRoomMemberSessions(s, room);
}

export function removeRoom(s: DaemonState, roomId: string): void {
  s.rooms = s.rooms.filter((r) => r.id !== roomId);
  delete s.roomDetails[roomId];
  s.roomStreams[roomId] = null;
}

export function applyRoomDetail(s: DaemonState, detail: RoomDetail): void {
  if (detail.room.archived_at != null) {
    s.rooms = s.rooms.filter((r) => r.id !== detail.room.id);
  } else {
    upsertRoom(s, detail.room);
  }
  s.roomDetails[detail.room.id] = detail;
}

/** Every pending approval, oldest first. */
export function allApprovals(s: Pick<DaemonState, "approvals">): PendingApproval[] {
  const list: PendingApproval[] = [];
  for (const arr of Object.values(s.approvals)) if (arr) list.push(...arr);
  list.sort((a, b) => a.created_at_ms - b.created_at_ms);
  return list;
}

/** Every pending question, oldest first. */
export function allElicitations(s: Pick<DaemonState, "elicitations">): PendingElicitation[] {
  const list: PendingElicitation[] = [];
  for (const arr of Object.values(s.elicitations)) if (arr) list.push(...arr);
  list.sort((a, b) => a.created_at_ms - b.created_at_ms);
  return list;
}

/**
 * The attention count to badge. Session summaries can count requests the UI has not loaded yet,
 * so take the larger of the two, over approvals and questions together.
 */
export function pendingApprovalCount(s: Pick<DaemonState, "approvals" | "elicitations" | "sessions">): number {
  let loaded = 0;
  for (const arr of Object.values(s.approvals)) loaded += arr?.length ?? 0;
  for (const arr of Object.values(s.elicitations)) loaded += arr?.length ?? 0;
  const summarized = s.sessions.reduce(
    (acc, x) => acc + x.pending_approvals + (x.pending_elicitations ?? 0),
    0,
  );
  return Math.max(loaded, summarized);
}
