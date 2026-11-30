export type MobileTab = "sessions" | "approvals" | "prs" | "more";

export type MoreSection =
  | "menu"
  | "repos"
  | "tickets"
  | "routines"
  | "agents"
  | "remotes"
  | "settings";

export type AgentKind = "agy" | "opencode" | "codex" | "claude";
export type RuntimeKind = "acp" | "pty_tui" | "mux";
export type PermissionMode = "ask" | "auto_edit" | "auto_all";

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

export interface JiraStatusInfo {
  enabled: boolean;
  label: string;
  poll_interval_sec: number;
  next_poll_at: number | null;
  tickets: number;
  error: string | null;
}

export interface RoutinesStatusInfo {
  enabled: boolean;
  dir: string;
  total: number;
  invalid: number;
  next_run_at: number | null;
}

export interface DaemonStatus {
  version: string;
  pid: number;
  started_at_ms: number;
  sentinel_home: string;
  runtime: string;
  poll_interval_sec: number;
  next_poll_at: number | null;
  poll_in_progress: boolean;
  config_error: string | null;
  sessions: number;
  terminals: number;
  prs: number;
  jira: JiraStatusInfo;
  routines: RoutinesStatusInfo;
  available_agents: AgentAvailability[];
}

export interface CreateSessionRequest {
  agent: AgentKind;
  cwd: string;
  title?: string;
  runtime_kind?: RuntimeKind;
  permission_mode?: PermissionMode;
  model?: string;
  effort?: string;
  isolate_worktree?: boolean;
  worktree_branch?: string;
}

export interface SessionUsage {
  context_used?: number | null;
  context_size?: number | null;
  cost_amount?: number | null;
  cost_currency?: string | null;
  total_tokens?: number | null;
  input_tokens?: number | null;
  output_tokens?: number | null;
  thought_tokens?: number | null;
  cached_read_tokens?: number | null;
  cached_write_tokens?: number | null;
}

export interface SessionConfigChoice {
  value: string;
  name: string;
  description?: string | null;
  group?: string | null;
}

export interface SessionConfigOptionInfo {
  id: string;
  name: string;
  description?: string | null;
  category?: string | null;
  current_value: string;
  options: SessionConfigChoice[];
}

export interface SessionSummary {
  id: string;
  agent: AgentKind;
  runtime_kind: RuntimeKind;
  cwd: string;
  title: string;
  status: SessionStatus;
  paused: boolean;
  permission_mode: PermissionMode;
  model: string | null;
  effort: string | null;
  native_session_id: string | null;
  terminal_id: string | null;
  worktree_path: string | null;
  worktree_branch: string | null;
  eval_cost_usd: number;
  eval_count: number;
  created_at_ms: number;
  updated_at_ms: number;
  last_error: string | null;
  pending_approvals: number;
  queued_prompts?: number;
  usage?: SessionUsage | null;
  config_options?: SessionConfigOptionInfo[];
}

export interface QueuedPrompt {
  id: string;
  text: string;
  images?: PromptImage[];
  created_at_ms: number;
}

export interface SendPromptResult {
  ok: boolean;
  queued?: boolean;
  queue_id?: string;
  queued_prompts?: number;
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

export interface PromptImage {
  data_b64: string;
  mime_type: string;
  name?: string | null;
}

export type TimelineItem =
  | {
      type: "user_message";
      id: string;
      text: string;
      images?: PromptImage[];
      ts_ms: number;
    }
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
  queued_prompts?: QueuedPrompt[];
}

export interface CreateTerminalRequest {
  cwd: string;
  cols?: number;
  rows?: number;
  command?: string[];
  session_id?: string;
  title?: string;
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

export interface PrRow {
  id: string;
  url: string;
  agent: string;
  session_id: string;
  cwd: string;
  registered_at: number;
  last_checked_at: number | null;
  last_status: string;
  last_reason: string | null;
  title: string | null;
  mergeable: string | null;
  base_ref: string | null;
  eval_cost_usd: number;
  eval_count: number;
}

export interface PrListEntry extends PrRow {
  human_open: number;
  session_status: string | null;
  session_paused: boolean;
}

export interface HumanCommentRow {
  pr_id: string;
  item_id: string;
  kind: string;
  author: string | null;
  body: string;
  url: string | null;
  path: string | null;
  line: number | null;
  created_at: string | null;
  first_seen_at: number;
  gh_resolved: boolean;
  resolved_at: number | null;
  delivered_at: number | null;
  delivered_session: string | null;
  draft_requested_at: number | null;
  draft_summary: string | null;
  draft_change: string | null;
  draft_reply: string | null;
  draft_at: number | null;
  draft_by: string | null;
}

export interface DraftRequest {
  pr: string;
  item: string;
  summary?: string | null;
  change?: string | null;
  reply?: string | null;
  by?: string | null;
}

export interface ResolveCommentRequest {
  item: string;
  resolved: boolean;
}

export interface RefreshResult {
  accepted: boolean;
  error: string | null;
  retry_after_sec: number | null;
  checked: string[];
  tickets: string[];
  next_poll_at: number | null;
}

export interface TicketRow {
  key: string;
  url: string;
  summary: string | null;
  session_id: string;
  cwd: string;
  picked_at: number;
  last_status: string;
  last_reason: string | null;
  dismissed: boolean;
  pr_id: string | null;
}

export interface RoutineRunRow {
  id: number;
  routine_id: string;
  slot: number;
  manual: boolean;
  session_id: string | null;
  started_at: number;
  status: string;
  reason: string | null;
}

export interface RoutineListEntry {
  id: string;
  dir: string;
  name: string;
  description: string;
  schedule: string | null;
  cwd: string | null;
  enabled: boolean;
  valid: boolean;
  error: string | null;
  status: string;
  reason: string | null;
  session_id: string | null;
  last_run_at: number | null;
  next_run_at: number | null;
  recent_runs: RoutineRunRow[];
}

export interface RunRoutineResult {
  ok: boolean;
  session_id: string | null;
  error: string | null;
}

export interface WorktreeEntry {
  path: string;
  branch: string | null;
  head: string | null;
  main: boolean;
  locked: boolean;
  prunable: boolean;
  prs: string[];
  tickets: string[];
}

export interface RepoEntry {
  path: string;
  root: string;
  remote: string | null;
  worktrees: WorktreeEntry[];
  error: string | null;
}

export interface RepoView {
  roots: string[];
  repos: RepoEntry[];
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
  | { type: "queue_updated"; session_id: string; queue: QueuedPrompt[] }
  | { type: "terminal_updated"; terminal: TerminalSummary }
  | { type: "terminal_removed"; terminal_id: string }
  | { type: "prs_changed" }
  | { type: "tickets_changed" }
  | { type: "routines_changed" }
  | {
      type: "notification";
      event: string;
      title: string;
      body: string;
      session_id: string | null;
      url: string | null;
    }
  | { type: "bots_changed" }
  | { type: "room_updated"; room: RoomSummary }
  | { type: "room_removed"; room_id: string }
  | { type: "room_message_added"; room_id: string; message: RoomMessage }
  | {
      type: "room_bot_stream";
      room_id: string;
      handle: string;
      session_id: string;
      message_id: string;
      kind: "agent_message" | "agent_thought";
      delta: string;
      ts_ms: number;
    }
  | {
      type: "room_bot_tool_call";
      room_id: string;
      handle: string;
      session_id: string;
      item: TimelineItem;
    }
  | { type: "room_handoff_paused"; room_id: string; pause: RoomHandoffPause };

export interface AgentDiagnostic {
  agent: AgentKind;
  display_name: string;
  cli_command: string;
  cli_found: boolean;
  cli_path: string | null;
  cli_version: string | null;
  acp_command: string[];
  acp_ready: boolean;
  adapter_bin: string | null;
  adapter_installed: boolean;
  can_auto_install: boolean;
  install_hint: string | null;
}

export interface InstallAdapterResult {
  ok: boolean;
  command: string;
  output: string;
  error: string | null;
}

export interface MultiplexerSessionInfo {
  id: string;
  label: string;
  detail: string | null;
}

export interface MultiplexerInfo {
  name: string;
  available: boolean;
  detail: string;
  supports_embed_attach: boolean;
  sessions: MultiplexerSessionInfo[];
}

export interface AttachMultiplexerRequest {
  target?: string | null;
  cwd?: string | null;
}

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

export type RemoteTransport = "http" | "ssh_tunnel";

export interface RemoteHostConfig {
  id: string;
  name: string;
  transport: RemoteTransport;
  url?: string | null;
  sshTarget?: string | null;
  remotePort: number;
  token?: string | null;
  tokenEnv?: string | null;
}

export interface RemoteHostStatus {
  id: string;
  name: string;
  transport: RemoteTransport;
  connected: boolean;
  effective_url: string | null;
  local_tunnel_port: number | null;
  ssh_target: string | null;
  remote_port: number;
  has_token: boolean;
  daemon_version: string | null;
  sessions: number;
  terminals: number;
  prs: number;
  error: string | null;
}

export type DiffScope = "working" | "staged" | "branch";

export interface DiffFileSummary {
  path: string;
  old_path: string | null;
  status: string;
  staged: boolean;
  unstaged: boolean;
  additions: number;
  deletions: number;
  binary: boolean;
}

export interface DiffLine {
  kind: string; // "context" | "add" | "delete" | "header" (also tolerates "del" | "meta")
  old_line: number | null;
  new_line: number | null;
  content: string;
}

export interface DiffHunk {
  header: string;
  old_start: number;
  old_lines: number;
  new_start: number;
  new_lines: number;
  lines: DiffLine[];
}

export interface FileDiffDetail {
  file: DiffFileSummary;
  hunks: DiffHunk[];
  truncated: boolean;
}

export interface SessionDiffSummary {
  cwd: string;
  scope: DiffScope;
  branch: string | null;
  base_ref: string | null;
  files: DiffFileSummary[];
  total_additions: number;
  total_deletions: number;
}

// ============================================================
// Web Push (PWA)
// ============================================================

export interface PushVapidInfo {
  enabled: boolean;
  public_key: string;
  subscription_count: number;
}

export interface PushSubscribeRequest {
  endpoint: string;
  p256dh: string;
  auth: string;
  label?: string;
}

export interface PushTestResult {
  sent: number;
  failed: number;
  pruned: number;
}

// ============================================================
// Multi-Agent Rooms & Bot Personas (v2 Rooms)
// ============================================================

export type RoomConcurrencyMode = "serial" | "parallel_readonly" | "isolated_worktrees";
export type RoomSenderKind = "human" | "bot" | "system";

export interface BotProfile {
  id: string;
  slug: string;
  name: string;
  avatar: string;
  color: string;
  agent: AgentKind;
  model?: string | null;
  effort?: string | null;
  permission_mode: PermissionMode;
  role: string;
  can_edit: boolean;
  instructions_md: string;
  instructions_path?: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

export interface CreateBotRequest {
  slug: string;
  name: string;
  avatar?: string;
  color?: string;
  agent: AgentKind;
  model?: string | null;
  effort?: string | null;
  permission_mode?: PermissionMode;
  role?: string;
  can_edit?: boolean;
  instructions_md?: string;
  instructions_path?: string | null;
}

export interface UpdateBotRequest {
  slug?: string;
  name?: string;
  avatar?: string;
  color?: string;
  agent?: AgentKind;
  model?: string | null;
  effort?: string | null;
  permission_mode?: PermissionMode;
  role?: string;
  can_edit?: boolean;
  instructions_md?: string;
  instructions_path?: string | null;
}

export interface SyncBotFilesResult {
  imported: number;
  updated: number;
  skipped: number;
  bots: BotProfile[];
}

export interface RoomMemberSummary {
  room_id: string;
  bot_id: string;
  handle: string;
  name: string;
  avatar: string;
  color: string;
  role: string;
  agent: AgentKind;
  session_id: string;
  last_seen_seq: number;
  joined_at_ms: number;
  status: SessionStatus;
  permission_mode: PermissionMode;
  model?: string | null;
  effort?: string | null;
  usage?: SessionUsage | null;
  config_options?: SessionConfigOptionInfo[];
  pending_approvals: number;
}

export interface RoomMessage {
  room_id: string;
  seq: number;
  id: string;
  sender_kind: RoomSenderKind;
  sender_handle?: string | null;
  sender_name?: string | null;
  sender_session_id?: string | null;
  reply_to_msg_id?: string | null;
  mentions: string[];
  text: string;
  images?: PromptImage[];
  hop_count: number;
  ts_ms: number;
}

export interface RoomHandoffPause {
  trigger_seq: number;
  hop_count: number;
  pending_handles: string[];
}

export interface RoomSummary {
  id: string;
  title: string;
  cwd: string;
  worktree_path?: string | null;
  worktree_branch?: string | null;
  concurrency_mode: RoomConcurrencyMode;
  max_bot_hops: number;
  paused: boolean;
  active_handle?: string | null;
  queued_handles: string[];
  handoff_paused?: RoomHandoffPause | null;
  members: RoomMemberSummary[];
  last_message_preview?: string | null;
  last_message_sender?: string | null;
  last_message_ts_ms?: number | null;
  pending_approvals: number;
  created_at_ms: number;
  updated_at_ms: number;
}

export interface RoomDetail {
  room: RoomSummary;
  messages: RoomMessage[];
  approvals: PendingApproval[];
}

export interface CreateRoomRequest {
  title?: string;
  cwd: string;
  bot_ids: string[];
  concurrency_mode?: RoomConcurrencyMode;
  max_bot_hops?: number;
}

export interface UpdateRoomRequest {
  title?: string;
  concurrency_mode?: RoomConcurrencyMode;
  max_bot_hops?: number;
  paused?: boolean;
}

export interface SendRoomMessageRequest {
  text: string;
  images?: PromptImage[];
  reply_to_msg_id?: string | null;
  target_handles?: string[];
}

export interface SendRoomMessageResult {
  message: RoomMessage;
  dispatched_handles: string[];
  passive: boolean;
}

export interface PromoteSessionToRoomRequest {
  title?: string;
  existing_bot_handle?: string;
  additional_bot_ids: string[];
  max_bot_hops?: number;
}
