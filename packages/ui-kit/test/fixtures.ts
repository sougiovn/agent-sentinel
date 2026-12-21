import type {
  AgentKind,
  AgentModelCatalog,
  ArtifactSummary,
  PendingApproval,
  PrListEntry,
  ProjectAttentionItem,
  ProjectDetail,
  ProjectPrNode,
  ProjectRepoSummary,
  ProjectRoomNode,
  ProjectSessionNode,
  ProjectSummary,
  RoomMessage,
  RoomSummary,
  SessionSummary,
  TerminalSummary,
} from "../src/daemon/generated/protocol";

// Only the fields the UI logic reads; the casts keep fixtures short.

export function session(id: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return { id, title: id, cwd: "/tmp", status: "idle", pending_approvals: 0, manual: false, ...extra } as SessionSummary;
}

/** A probed catalog: `models` maps each model value to the thinking levels it offers. */
export function agentCatalog(agent: AgentKind, models: Record<string, string[]>, extra: Partial<AgentModelCatalog> = {}): AgentModelCatalog {
  const choice = (v: string) => ({ value: v, name: v.toUpperCase() });
  const values = Object.keys(models);
  return {
    agent,
    models: values.map(choice),
    default_model: values[0] ?? null,
    efforts_by_model: Object.fromEntries(values.map((m) => [m, models[m]!.map(choice)])),
    efforts: (models[values[0] ?? ""] ?? []).map(choice),
    default_effort: models[values[0] ?? ""]?.[0] ?? null,
    modes: [],
    default_mode: null,
    source: "probe",
    updated_at_ms: 1,
    probing: false,
    ...extra,
  };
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

export function artifact(id: string, extra: Partial<ArtifactSummary> = {}): ArtifactSummary {
  return {
    id,
    title: `Artifact ${id}`,
    kind: "html",
    mime_type: "text/html; charset=utf-8",
    original_filename: null,
    size_bytes: 1024,
    sha256: "0".repeat(64),
    agent: "claude",
    session_id: null,
    room_id: null,
    project_id: null,
    external_session_id: null,
    session_title: null,
    room_title: null,
    created_at: 1_700_000_000_000,
    url: `/artifacts/${id}`,
    ...extra,
  } as ArtifactSummary;
}

export function projectSummary(id: string, extra: Partial<ProjectSummary> = {}): ProjectSummary {
  return {
    id,
    title: `Project ${id}`,
    description: "",
    status: "open",
    session_count: 0,
    active_session_count: 0,
    pr_open_count: 0,
    pr_merged_count: 0,
    pr_closed_count: 0,
    repo_count: 0,
    attention_count: 0,
    artifact_count: 0,
    created_at: 0,
    updated_at: 0,
    ...extra,
  } as ProjectSummary;
}

export function projectDetail(project: ProjectSummary, extra: Partial<ProjectDetail> = {}): ProjectDetail {
  return { project, sessions: [], rooms: [], prs: [], repos: [], attention: [], artifacts: [], ...extra };
}

export function projectSessionNode(sessionId: string, extra: Partial<ProjectSessionNode> = {}): ProjectSessionNode {
  return {
    session_id: sessionId,
    agent: "claude",
    title: sessionId,
    cwd: "/work/api",
    worktree_path: null,
    worktree_branch: null,
    status: "idle",
    project_origin: "attached",
    archived_at: null,
    repo_keys: [],
    created_at: 0,
    updated_at: 0,
    ...extra,
  } as ProjectSessionNode;
}

export function projectRoomNode(roomId: string, extra: Partial<ProjectRoomNode> = {}): ProjectRoomNode {
  return {
    room_id: roomId,
    name: roomId,
    cwd: "/work/api",
    member_count: 2,
    project_origin: "attached",
    archived_at: null,
    repo_keys: [],
    created_at: 0,
    updated_at: 0,
    ...extra,
  } as ProjectRoomNode;
}

export function projectPrNode(pr: PrListEntry, extra: Partial<ProjectPrNode> = {}): ProjectPrNode {
  return { pr, session_ids: [], repo_key: "github.com/acme/api", ...extra } as ProjectPrNode;
}

export function projectRepo(repoKey: string, extra: Partial<ProjectRepoSummary> = {}): ProjectRepoSummary {
  return {
    repo_key: repoKey,
    label: repoKey,
    local_paths: [],
    session_ids: [],
    room_ids: [],
    pr_ids: [],
    ...extra,
  } as ProjectRepoSummary;
}

export function attentionItem(
  kind: ProjectAttentionItem["kind"],
  id: string,
  extra: Partial<ProjectAttentionItem> = {},
): ProjectAttentionItem {
  return {
    kind,
    id,
    title: `Attention ${id}`,
    detail: null,
    session_id: null,
    room_id: null,
    pr_id: null,
    created_at: 0,
    ...extra,
  } as ProjectAttentionItem;
}
