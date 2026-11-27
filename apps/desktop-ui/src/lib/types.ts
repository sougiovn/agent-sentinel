export type AgentKind = "agy" | "opencode" | "codex" | "claude";
export type RuntimeKind = "acp" | "pty_tui" | "mux";
export type SessionStatus =
  | "starting"
  | "idle"
  | "running"
  | "waiting_approval"
  | "error"
  | "exited";

export interface AgentAvailability {
  agent: AgentKind;
  command: string;
  available: boolean;
  acp_supported: boolean;
}

export interface DaemonStatus {
  version: string;
  pid: number;
  started_at_ms: number;
  sentinel_home: string;
  sessions: number;
  terminals: number;
  available_agents: AgentAvailability[];
}

export interface SessionSummary {
  id: string;
  agent: AgentKind;
  runtime_kind: RuntimeKind;
  cwd: string;
  title: string;
  status: SessionStatus;
  native_session_id: string | null;
  terminal_id: string | null;
  created_at_ms: number;
  updated_at_ms: number;
  last_error: string | null;
  pending_approvals: number;
}

export interface PermissionOptionDto {
  option_id: string;
  name: string;
  kind: string;
}

export interface PendingApproval {
  request_id: string;
  session_id: string;
  tool_call_id: string;
  title: string;
  raw_input: unknown;
  options: PermissionOptionDto[];
  created_at_ms: number;
}

export type TimelineItem =
  | { type: "user_message"; id: string; text: string; ts_ms: number }
  | { type: "agent_message"; id: string; text: string; ts_ms: number }
  | { type: "agent_thought"; id: string; text: string; ts_ms: number }
  | {
      type: "tool_call";
      tool_call_id: string;
      title: string;
      kind: string;
      status: string;
      raw_input: unknown;
      raw_output: unknown;
      ts_ms: number;
    }
  | {
      type: "permission_request";
      request_id: string;
      tool_call_id: string;
      title: string;
      options: PermissionOptionDto[];
      resolved_option_id: string | null;
      cancelled: boolean;
      ts_ms: number;
    }
  | { type: "turn_finished"; stop_reason: string; ts_ms: number }
  | { type: "error"; message: string; ts_ms: number };

export interface SessionDetail {
  session: SessionSummary;
  timeline: TimelineItem[];
  approvals: PendingApproval[];
}

export interface TerminalSummary {
  id: string;
  session_id: string | null;
  cwd: string;
  title: string;
  cols: number;
  rows: number;
  running: boolean;
  exit_code: number | null;
  created_at_ms: number;
}

export type DaemonEvent =
  | { type: "hello"; version: string; pid: number; started_at_ms: number; sentinel_home: string }
  | { type: "session_updated"; session: SessionSummary }
  | { type: "session_removed"; session_id: string }
  | { type: "timeline_item"; session_id: string; item: TimelineItem }
  | {
      type: "message_delta";
      session_id: string;
      message_id: string;
      kind: "agent_message" | "agent_thought";
      delta: string;
      ts_ms: number;
    }
  | { type: "approval_requested"; approval: PendingApproval }
  | { type: "approval_resolved"; session_id: string; request_id: string; option_id: string | null }
  | { type: "terminal_updated"; terminal: TerminalSummary }
  | { type: "terminal_removed"; terminal_id: string };

export type TerminalServerMsg =
  | {
      type: "snapshot";
      data_b64: string;
      plain_preview: string;
      cols: number;
      rows: number;
      title: string;
    }
  | { type: "output"; data_b64: string }
  | { type: "title"; title: string }
  | { type: "exited"; exit_code: number | null };
