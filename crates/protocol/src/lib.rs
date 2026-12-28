use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Bump on any change a client built against the previous version could break on: a removed or
/// renamed field, endpoint or event, or a changed meaning. The UI compares it with the version it
/// was generated from and warns when the daemon is out of sync.
pub const PROTOCOL_VERSION: u32 = 5;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum AgentKind {
    Agy,
    Opencode,
    Codex,
    Claude,
}

impl AgentKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Agy => "agy",
            Self::Opencode => "opencode",
            Self::Codex => "codex",
            Self::Claude => "claude",
        }
    }

    pub fn from_str_loose(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "agy" | "antigravity" => Some(Self::Agy),
            "opencode" => Some(Self::Opencode),
            "codex" => Some(Self::Codex),
            "claude" | "claude-code" => Some(Self::Claude),
            _ => None,
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            Self::Agy => "Antigravity (agy)",
            Self::Opencode => "OpenCode",
            Self::Codex => "Codex",
            Self::Claude => "Claude Code",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeKind {
    #[default]
    Acp,
    PtyTui,
    Mux,
}

impl RuntimeKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Acp => "acp",
            Self::PtyTui => "pty_tui",
            Self::Mux => "mux",
        }
    }

    pub fn from_str_loose(s: &str) -> Self {
        match s {
            "pty_tui" => Self::PtyTui,
            "mux" => Self::Mux,
            _ => Self::Acp,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ProjectStatus {
    #[default]
    Open,
    Completed,
    Canceled,
}

impl ProjectStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Completed => "completed",
            Self::Canceled => "canceled",
        }
    }

    #[allow(clippy::should_implement_trait)]
    pub fn from_str(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "open" => Some(Self::Open),
            "completed" => Some(Self::Completed),
            "canceled" | "cancelled" => Some(Self::Canceled),
            _ => None,
        }
    }

    pub fn from_str_loose(s: &str) -> Self {
        Self::from_str(s).unwrap_or(Self::Open)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ProjectOrigin {
    Created,
    Attached,
}

impl ProjectOrigin {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Created => "created",
            Self::Attached => "attached",
        }
    }

    #[allow(clippy::should_implement_trait)]
    pub fn from_str(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "created" => Some(Self::Created),
            "attached" => Some(Self::Attached),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum PrLifecycle {
    #[default]
    Open,
    Merged,
    Closed,
}

impl PrLifecycle {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Merged => "merged",
            Self::Closed => "closed",
        }
    }

    #[allow(clippy::should_implement_trait)]
    pub fn from_str(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "open" => Some(Self::Open),
            "merged" => Some(Self::Merged),
            "closed" => Some(Self::Closed),
            _ => None,
        }
    }

    pub fn from_str_loose(s: &str) -> Self {
        Self::from_str(s).unwrap_or(Self::Open)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum PrScope {
    #[default]
    Active,
    Paused,
    Closed,
    All,
}

impl PrScope {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Paused => "paused",
            Self::Closed => "closed",
            Self::All => "all",
        }
    }

    #[allow(clippy::should_implement_trait)]
    pub fn from_str(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "active" => Some(Self::Active),
            "paused" => Some(Self::Paused),
            "closed" => Some(Self::Closed),
            "all" => Some(Self::All),
            _ => None,
        }
    }

    pub fn from_str_loose(s: &str) -> Self {
        Self::from_str(s).unwrap_or(Self::Active)
    }
}

/// The agent mode that replaces one of Leash's former permission modes (`ask`, `auto_edit`,
/// `auto_all`), for bot files and rows written before agents' own modes were used.
pub fn agent_mode_from_legacy_permission_mode(value: &str) -> Option<&'static str> {
    match value.trim() {
        "auto_edit" => Some("acceptEdits"),
        "auto_all" => Some("auto"),
        _ => None,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum SessionStatus {
    Starting,
    Idle,
    Running,
    WaitingApproval,
    Error,
    Exited,
}

/// Who named the session. The agent's own title (ACP `session_info_update`) replaces only a
/// `default` or an earlier `agent` title; an `explicit` one (Leash's `repo#123`, a ticket or
/// routine title, a room member, or the user's rename) stays.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum TitleSource {
    #[default]
    Default,
    Agent,
    Explicit,
}

impl TitleSource {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Default => "default",
            Self::Agent => "agent",
            Self::Explicit => "explicit",
        }
    }

    pub fn from_str_loose(s: &str) -> Self {
        match s {
            "agent" => Self::Agent,
            "explicit" => Self::Explicit,
            _ => Self::Default,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct RenameSessionRequest {
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct CreateSessionRequest {
    pub agent: AgentKind,
    pub cwd: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    #[ts(optional, as = "Option<RuntimeKind>")]
    pub runtime_kind: RuntimeKind,
    #[serde(default)]
    /// The agent's own permission mode (an ACP `mode` option value); `None` keeps its default.
    pub mode: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub isolate_worktree: bool,
    #[serde(default)]
    pub worktree_branch: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub reopen_project: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct SetSessionConfigOptionRequest {
    pub config_id: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, PartialEq, Eq)]
#[ts(optional_fields = nullable)]
pub struct SessionConfigChoice {
    pub value: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, PartialEq, Eq)]
#[ts(optional_fields = nullable)]
pub struct SessionConfigOptionInfo {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    pub current_value: String,
    #[serde(default)]
    pub options: Vec<SessionConfigChoice>,
}

/// Whether an advertised slash command is an ACP command or an Agent Skill. ACP v1 does not
/// type skills, so the daemon marks them from provider metadata or the global skill directories.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, TS, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AgentCommandKind {
    #[default]
    Command,
    Skill,
}

impl AgentCommandKind {
    pub fn is_command(&self) -> bool {
        matches!(self, Self::Command)
    }
}

/// A slash command the agent advertises for a session (ACP `available_commands_update`).
/// Skills are ordinary commands in ACP, so they show up here too.
#[derive(Debug, Clone, Default, Serialize, Deserialize, TS, PartialEq, Eq)]
#[ts(optional_fields = nullable)]
pub struct AgentCommandInfo {
    /// The command name without the leading `/`.
    pub name: String,
    pub description: String,
    /// ACP's hint for the text that follows the command, when it takes input.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, as = "Option<String>")]
    pub input_hint: Option<String>,
    /// Skills can be mentioned inline, unlike ACP commands.
    #[serde(default, skip_serializing_if = "AgentCommandKind::is_command")]
    #[ts(optional, as = "Option<AgentCommandKind>")]
    pub kind: AgentCommandKind,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS, PartialEq)]
#[ts(optional_fields = nullable)]
pub struct SessionUsage {
    /// Tokens currently occupying the active context window (from ACP `UsageUpdate.used`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_used: Option<u64>,
    /// Maximum context window size in tokens (from ACP `UsageUpdate.size`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_size: Option<u64>,
    /// Cumulative session cost reported by ACP `UsageUpdate.cost`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_amount: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_currency: Option<String>,
    /// Cumulative token counts reported by ACP `PromptResponse.usage` (or `_meta`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thought_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cached_read_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cached_write_tokens: Option<u64>,
}

impl SessionUsage {
    pub fn is_empty(&self) -> bool {
        self.context_used.is_none()
            && self.context_size.is_none()
            && self.cost_amount.is_none()
            && self.total_tokens.is_none()
            && self.input_tokens.is_none()
            && self.output_tokens.is_none()
            && self.thought_tokens.is_none()
            && self.cached_read_tokens.is_none()
            && self.cached_write_tokens.is_none()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct SessionSummary {
    pub id: String,
    pub agent: AgentKind,
    pub runtime_kind: RuntimeKind,
    pub cwd: String,
    pub title: String,
    pub title_source: TitleSource,
    pub status: SessionStatus,
    pub paused: bool,
    /// Started by the user (New Session, or a room's bot) rather than by Leash for a PR,
    /// ticket or routine.
    #[serde(default)]
    pub manual: bool,
    /// The agent's permission mode: the current `mode` option value once the session runs, the
    /// requested one before. `None`: the agent's default (or it has no modes).
    pub mode: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub native_session_id: Option<String>,
    pub terminal_id: Option<String>,
    pub worktree_path: Option<String>,
    pub worktree_branch: Option<String>,
    pub eval_cost_usd: f64,
    pub eval_count: i64,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub last_error: Option<String>,
    pub pending_approvals: usize,
    #[serde(default)]
    pub pending_elicitations: usize,
    #[serde(default)]
    pub queued_prompts: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<SessionUsage>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional, as = "Option<Vec<SessionConfigOptionInfo>>")]
    pub config_options: Vec<SessionConfigOptionInfo>,
    /// Slash commands (skills included) the agent advertised for this session.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional, as = "Option<Vec<AgentCommandInfo>>")]
    pub available_commands: Vec<AgentCommandInfo>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub project_origin: Option<ProjectOrigin>,
    #[serde(default)]
    pub archived_at: Option<i64>,
}

/// Who wrote a prompt: the user, or Leash itself and why. Prompts stored before this field
/// existed read as `user`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum PromptSource {
    #[default]
    User,
    /// The intro prompt of a session created to take over a PR.
    PrHandoff,
    /// New review comments or failing checks on a watched PR.
    PrFix,
    /// A prompt sent by a routine (legacy `"ticket"` rows deserialize as `routine`).
    #[serde(alias = "ticket")]
    Routine,
    /// A room message forwarded to a bot's session.
    Room,
    /// A one-shot reminder to reconcile an unfinished agent-owned todo list.
    TodoReminder,
}

impl PromptSource {
    pub fn is_user(&self) -> bool {
        *self == Self::User
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, PartialEq, Eq)]
#[ts(optional_fields = nullable)]
pub struct QueuedPrompt {
    pub id: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional, as = "Option<Vec<PromptImage>>")]
    pub images: Vec<PromptImage>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional, as = "Option<Vec<PromptFile>>")]
    pub files: Vec<PromptFile>,
    #[serde(default, skip_serializing_if = "PromptSource::is_user")]
    #[ts(optional, as = "Option<PromptSource>")]
    pub source: PromptSource,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct SendPromptResult {
    pub ok: bool,
    pub queued: bool,
    pub queue_id: String,
    pub queued_prompts: usize,
}

/// The status of one item in an agent-owned task list, normalized across agents.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum TodoStatus {
    Pending,
    InProgress,
    Completed,
    Skipped,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct SessionTodo {
    pub title: String,
    pub status: TodoStatus,
}

/// The task list an agent maintains through its own todo tool, normalized by the daemon.
///
/// OpenCode uses `todowrite`; Antigravity uses `update_steps` plus `update_focus`. The counts,
/// current item and finished flag are computed in the daemon so the UI only renders them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct SessionTodos {
    pub items: Vec<SessionTodo>,
    pub total: usize,
    pub completed: usize,
    /// The agent's finer-grained current activity (Antigravity's `update_focus`), or the first
    /// item in progress when it reports none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current: Option<String>,
    /// No item is pending or in progress.
    pub finished: bool,
    /// When the list reached its terminal state; `None` while work remains. The UI keeps the
    /// finished list visible for five seconds after this instant.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct SessionDetail {
    pub session: SessionSummary,
    pub timeline: Vec<TimelineItem>,
    pub approvals: Vec<PendingApproval>,
    #[serde(default)]
    pub elicitations: Vec<PendingElicitation>,
    #[serde(default)]
    pub queued_prompts: Vec<QueuedPrompt>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub todos: Option<SessionTodos>,
    #[serde(default)]
    pub artifacts: Vec<ArtifactSummary>,
    /// Cursor of the oldest returned timeline item when at least one older item exists.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeline_older_offset: Option<String>,
    /// Cursor of the newest returned timeline item when at least one newer item exists.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeline_newer_offset: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, PartialEq, Eq)]
#[ts(optional_fields = nullable)]
pub struct PromptImage {
    /// Raw base64-encoded image bytes (without a `data:` URI prefix).
    pub data_b64: String,
    /// Image MIME type (e.g. `image/png`, `image/jpeg`, `image/webp`, `image/gif`).
    pub mime_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// A text file attached to a prompt. The daemon embeds its contents as text context for the
/// agent; images keep their own `PromptImage` path.
#[derive(Debug, Clone, Serialize, Deserialize, TS, PartialEq, Eq)]
#[ts(optional_fields = nullable)]
pub struct PromptFile {
    /// Raw base64-encoded UTF-8 bytes (without a `data:` URI prefix). Empty on timeline items,
    /// which only need the file's name, type and size for display.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    #[ts(optional, as = "Option<String>")]
    pub data_b64: String,
    /// File MIME type (e.g. `text/plain`, `application/json`).
    pub mime_type: String,
    /// The name shown in the composer, timeline and room log.
    pub name: String,
    /// Decoded size in bytes.
    #[serde(default)]
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct PromptRequest {
    #[serde(default)]
    #[ts(optional, as = "Option<String>")]
    pub text: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional, as = "Option<Vec<PromptImage>>")]
    pub images: Vec<PromptImage>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional, as = "Option<Vec<PromptFile>>")]
    pub files: Vec<PromptFile>,
    /// When true, enqueue ahead of waiting prompts (used to retry a stopped turn before
    /// draining the rest of the queue).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<bool>")]
    pub front: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct PermissionOptionDto {
    pub option_id: String,
    pub name: String,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct PendingApproval {
    pub request_id: String,
    pub session_id: String,
    pub tool_call_id: String,
    pub title: String,
    pub raw_input: Option<serde_json::Value>,
    pub options: Vec<PermissionOptionDto>,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct ResolveApprovalRequest {
    /// `None` rejects/cancels the permission request.
    pub option_id: Option<String>,
}

/// A question an agent asked through ACP form elicitation and is waiting on.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct PendingElicitation {
    pub request_id: String,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    /// The prompt shown above the form.
    pub message: String,
    /// The flat JSON Schema describing the form fields.
    pub requested_schema: serde_json::Value,
    pub created_at_ms: i64,
    /// When the agent stops waiting and withdraws the question (Codex's `autoResolutionMs`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ElicitationAction {
    Accept,
    Decline,
    Cancel,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct ResolveElicitationRequest {
    pub action: ElicitationAction,
    /// The form values for `accept`; must match the requested schema.
    #[serde(default)]
    pub content: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum DeltaKind {
    AgentMessage,
    AgentThought,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum TimelineItem {
    UserMessage {
        id: String,
        text: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(optional, as = "Option<Vec<PromptImage>>")]
        images: Vec<PromptImage>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(optional, as = "Option<Vec<PromptFile>>")]
        files: Vec<PromptFile>,
        #[serde(default, skip_serializing_if = "PromptSource::is_user")]
        #[ts(optional, as = "Option<PromptSource>")]
        source: PromptSource,
        ts_ms: i64,
    },
    AgentMessage {
        id: String,
        text: String,
        ts_ms: i64,
    },
    AgentThought {
        id: String,
        text: String,
        ts_ms: i64,
    },
    ToolCall {
        tool_call_id: String,
        title: String,
        kind: String,
        status: String,
        raw_input: Option<serde_json::Value>,
        raw_output: Option<serde_json::Value>,
        /// Local image files the tool returned (for example a Playwright screenshot), read by
        /// the daemon and kept with the timeline item.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[ts(optional, as = "Option<Vec<PromptImage>>")]
        images: Vec<PromptImage>,
        ts_ms: i64,
    },
    PermissionRequest {
        request_id: String,
        tool_call_id: String,
        title: String,
        options: Vec<PermissionOptionDto>,
        resolved_option_id: Option<String>,
        cancelled: bool,
        ts_ms: i64,
    },
    /// An ACP form elicitation (an agent's question). `resolved_action` is `None` while it is
    /// waiting for an answer; a daemon restart marks unanswered questions `cancel`. On accept,
    /// `resolved_content` keeps the answers so the timeline can show them later.
    ElicitationRequest {
        request_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool_call_id: Option<String>,
        message: String,
        requested_schema: serde_json::Value,
        resolved_action: Option<ElicitationAction>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        resolved_content: Option<serde_json::Value>,
        ts_ms: i64,
    },
    TurnFinished {
        stop_reason: String,
        ts_ms: i64,
    },
    Error {
        message: String,
        ts_ms: i64,
    },
}

// ============================================================
// Terminal types
// ============================================================

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct CreateTerminalRequest {
    pub cwd: String,
    #[serde(default = "default_cols")]
    pub cols: u16,
    #[serde(default = "default_rows")]
    pub rows: u16,
    #[serde(default)]
    pub command: Option<Vec<String>>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
}

fn default_cols() -> u16 {
    120
}

fn default_rows() -> u16 {
    34
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct TerminalSummary {
    pub id: String,
    pub session_id: Option<String>,
    pub cwd: String,
    pub title: String,
    pub cols: u16,
    pub rows: u16,
    pub running: bool,
    pub exit_code: Option<i32>,
    pub created_at_ms: i64,
}

// ============================================================
// Leash v1 Parity Domain Types (PRs, Tickets, Routines, Repos)
// ============================================================

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ItemKind {
    InlineComment,
    ConversationComment,
    Review,
    Check,
    MergeConflict,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(optional_fields = nullable)]
pub struct ActivityItem {
    pub id: String,
    pub kind: ItemKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conclusion: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub log_tail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_ref: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct PrRow {
    pub id: String,
    pub url: String,
    pub agent: String,
    pub session_id: String,
    pub cwd: String,
    pub registered_at: i64,
    pub last_checked_at: Option<i64>,
    pub last_status: String,
    pub last_reason: Option<String>,
    pub title: Option<String>,
    pub mergeable: Option<String>,
    pub base_ref: Option<String>,
    pub eval_cost_usd: f64,
    pub eval_count: i64,
    #[serde(default)]
    pub pr_lifecycle: PrLifecycle,
    #[serde(default)]
    pub watch_paused: bool,
    #[serde(default)]
    pub closed_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct PrListEntry {
    #[serde(flatten)]
    pub pr: PrRow,
    pub human_open: i64,
    pub session_status: Option<String>,
    pub session_paused: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct WatchPrRequest {
    pub prs: Vec<String>,
    pub agent: AgentKind,
    pub session_id: Option<String>,
    pub cwd: String,
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub include_existing: bool,
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub start_now: bool,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    /// The new session's permission mode (an agent `mode` value); `None` keeps the agent's default.
    #[serde(default)]
    pub mode: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct WatchPrResult {
    pub input: String,
    pub ok: bool,
    pub pr_id: Option<String>,
    pub session_id: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct MyPr {
    pub id: String,
    pub host: String,
    pub owner: String,
    pub repo: String,
    pub number: u64,
    pub title: String,
    pub url: String,
    pub is_draft: bool,
    pub updated_at: String,
    pub watched: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct HumanCommentRow {
    pub pr_id: String,
    pub item_id: String,
    pub kind: String,
    pub author: Option<String>,
    pub body: String,
    pub url: Option<String>,
    pub path: Option<String>,
    pub line: Option<i64>,
    pub created_at: Option<String>,
    pub first_seen_at: i64,
    pub gh_resolved: bool,
    pub resolved_at: Option<i64>,
    pub delivered_at: Option<i64>,
    pub delivered_session: Option<String>,
    pub draft_requested_at: Option<i64>,
    pub draft_summary: Option<String>,
    pub draft_change: Option<String>,
    pub draft_reply: Option<String>,
    pub draft_at: Option<i64>,
    pub draft_by: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct DraftRequest {
    pub pr: String,
    pub item: String,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub change: Option<String>,
    #[serde(default)]
    pub reply: Option<String>,
    #[serde(default)]
    pub by: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct ResolveCommentRequest {
    pub item: String,
    pub resolved: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct PrEventRow {
    pub id: i64,
    pub pr_id: String,
    pub ts: i64,
    pub kind: String,
    pub detail: Option<serde_json::Value>,
}

/// How a routine is defined on disk.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum RoutineKind {
    Markdown,
    Script,
}

/// Event declared in a routine's `[emits]` table.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct RoutineEmitDef {
    pub name: String,
    pub description: String,
}

/// A structured item tracked by a scripted routine (e.g., a Jira ticket or on-call incident).
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct RoutineItemRow {
    pub routine_id: String,
    pub item_key: String,
    pub title: String,
    pub url: Option<String>,
    pub status: String,
    pub reason: Option<String>,
    pub session_id: Option<String>,
    pub pr_id: Option<String>,
    pub cwd: Option<String>,
    pub metadata: Option<serde_json::Value>,
    pub created_at: i64,
    pub updated_at: i64,
    pub dismissed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct RoutineRunRow {
    pub id: i64,
    pub routine_id: String,
    pub slot: i64,
    pub manual: bool,
    pub trigger: String,
    pub session_id: Option<String>,
    #[serde(default)]
    pub session_ids: Vec<String>,
    pub started_at: i64,
    pub status: String,
    pub reason: Option<String>,
    #[serde(default)]
    pub logs: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct RoutineListEntry {
    pub id: String,
    pub dir: String,
    pub name: String,
    pub description: String,
    pub kind: RoutineKind,
    pub schedule: Option<String>,
    pub interval_sec: Option<u64>,
    pub timeout_sec: Option<u64>,
    pub cwd: Option<String>,
    pub enabled: bool,
    pub valid: bool,
    pub error: Option<String>,
    pub status: String,
    pub reason: Option<String>,
    pub session_id: Option<String>,
    pub last_run_at: Option<i64>,
    pub next_run_at: Option<i64>,
    #[serde(default)]
    pub events: Vec<String>,
    #[serde(default)]
    pub emits: Vec<RoutineEmitDef>,
    #[serde(default)]
    pub items: Vec<RoutineItemRow>,
    pub recent_runs: Vec<RoutineRunRow>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct RunRoutineResult {
    pub ok: bool,
    pub session_id: Option<String>,
    #[serde(default)]
    pub session_ids: Vec<String>,
    #[serde(default)]
    pub logs: Vec<String>,
    #[serde(default)]
    pub emitted_events: Vec<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct WorktreeEntry {
    pub path: String,
    pub branch: Option<String>,
    pub head: Option<String>,
    pub main: bool,
    pub locked: bool,
    pub prunable: bool,
    pub prs: Vec<String>,
    pub items: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct RepoEntry {
    pub path: String,
    pub root: String,
    pub remote: Option<String>,
    pub worktrees: Vec<WorktreeEntry>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct RepoView {
    pub roots: Vec<String>,
    pub repos: Vec<RepoEntry>,
}

/// One subdirectory in the New Session folder browser.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct DirEntryInfo {
    pub name: String,
    pub path: String,
    /// Starts with `.`; the picker hides it unless "Show hidden" is on.
    pub hidden: bool,
    /// Contains `.git` (a checkout or a worktree).
    pub git: bool,
}

/// A directory and its immediate subdirectories, for the New Session folder browser.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct DirListing {
    /// Canonical absolute path with `~` expanded.
    pub path: String,
    pub parent: Option<String>,
    pub home: String,
    pub entries: Vec<DirEntryInfo>,
    /// More than `MAX_DIR_ENTRIES` subdirectories; only the first sorted ones are listed.
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct CreateDirectoryRequest {
    /// Absolute path (or `~`-relative) of the directory to create.
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct RefreshResult {
    pub accepted: bool,
    pub error: Option<String>,
    pub retry_after_sec: Option<i64>,
    pub checked: Vec<String>,
    pub next_poll_at: Option<i64>,
}

// ============================================================
// Daemon Status & Events
// ============================================================

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct AgentAvailability {
    pub agent: AgentKind,
    pub command: String,
    pub available: bool,
    pub acp_supported: bool,
}

/// Where an agent's model list came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum AgentCatalogSource {
    /// The daemon asked the agent (a throwaway ACP session), at most once a day.
    Probe,
    /// The options the agent's latest session reported; used until a probe succeeds.
    Session,
    /// Nothing known yet: pickers offer only the agent's default.
    None,
}

/// The models an agent offers and each model's thinking levels, so forms can offer valid
/// choices before a session exists. Values are ACP config option values.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct AgentModelCatalog {
    pub agent: AgentKind,
    pub models: Vec<SessionConfigChoice>,
    /// The model a new session starts on (a `value` from `models`).
    pub default_model: Option<String>,
    /// Thinking levels per model `value`; a model missing here offers `efforts`.
    #[serde(default)]
    pub efforts_by_model: BTreeMap<String, Vec<SessionConfigChoice>>,
    pub efforts: Vec<SessionConfigChoice>,
    pub default_effort: Option<String>,
    /// The agent's permission modes (its ACP `mode` option), and the one a session starts in.
    #[serde(default)]
    pub modes: Vec<SessionConfigChoice>,
    pub default_mode: Option<String>,
    pub source: AgentCatalogSource,
    pub updated_at_ms: Option<i64>,
    /// A probe is running; an `agent_catalogs_changed` event follows when it ends.
    #[serde(default)]
    pub probing: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct RoutinesStatusInfo {
    pub enabled: bool,
    pub dir: String,
    pub total: usize,
    pub invalid: usize,
    pub next_run_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct DaemonStatus {
    pub version: String,
    pub protocol_version: u32,
    pub pid: u32,
    pub started_at_ms: i64,
    pub leash_home: String,
    #[serde(default)]
    pub home: String,
    pub runtime: String,
    pub poll_interval_sec: u64,
    pub next_poll_at: Option<i64>,
    pub poll_in_progress: bool,
    pub config_error: Option<String>,
    pub sessions: usize,
    pub terminals: usize,
    pub prs: usize,
    pub routines: RoutinesStatusInfo,
    pub available_agents: Vec<AgentAvailability>,
    /// Whether the daemon resolved a built PWA bundle (`static_dir`) to serve over HTTP/Tailscale.
    #[serde(default)]
    pub pwa_ready: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
#[allow(clippy::large_enum_variant)]
pub enum DaemonEvent {
    Hello {
        version: String,
        pid: u32,
        started_at_ms: i64,
        leash_home: String,
    },
    SessionUpdated {
        session: SessionSummary,
    },
    SessionRemoved {
        session_id: String,
    },
    TimelineItem {
        session_id: String,
        item: TimelineItem,
    },
    /// The daemon-normalized task list changed, or disappeared when `todos` is `None`.
    SessionTodosUpdated {
        session_id: String,
        todos: Option<SessionTodos>,
    },
    MessageDelta {
        session_id: String,
        message_id: String,
        kind: DeltaKind,
        delta: String,
        ts_ms: i64,
    },
    ApprovalRequested {
        approval: PendingApproval,
    },
    ApprovalResolved {
        session_id: String,
        request_id: String,
        option_id: Option<String>,
    },
    ElicitationRequested {
        elicitation: PendingElicitation,
    },
    ElicitationResolved {
        session_id: String,
        request_id: String,
        action: ElicitationAction,
        /// The accepted answers, so an open timeline can show them without a refetch.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        content: Option<serde_json::Value>,
    },
    QueueUpdated {
        session_id: String,
        queue: Vec<QueuedPrompt>,
    },
    TerminalUpdated {
        terminal: TerminalSummary,
    },
    TerminalRemoved {
        terminal_id: String,
    },
    PrsChanged,
    ProjectsChanged,
    RoutinesChanged,
    ArtifactsChanged,
    /// An agent's model catalog changed (a probe finished); refetch `/api/agents/catalog`.
    AgentCatalogsChanged,
    /// Sidecar plugin installation or runtime status changed (e.g. Tailscale auth URL or connected URL).
    PluginsChanged,
    Notification {
        event: String,
        title: String,
        body: String,
        session_id: Option<String>,
        /// An external page (e.g. a PR on GitHub); in-app targets use `link`.
        url: Option<String>,
        /// The in-app route the notification opens, without a leading `#/`: `session/{id}`,
        /// `room/{id}`, `prs/{id}`, `routines/{id}`, ids percent-encoded. The
        /// OS notification opens it as `leash://{link}`, the UI as `#/{link}`.
        link: Option<String>,
    },
    BotsChanged,
    RoomUpdated {
        room: RoomSummary,
    },
    RoomRemoved {
        room_id: String,
    },
    RoomMessageAdded {
        room_id: String,
        message: RoomMessage,
    },
    RoomBotStream {
        room_id: String,
        handle: String,
        session_id: String,
        message_id: String,
        kind: DeltaKind,
        delta: String,
        ts_ms: i64,
    },
    RoomBotToolCall {
        room_id: String,
        handle: String,
        session_id: String,
        item: TimelineItem,
    },
    RoomHandoffPaused {
        room_id: String,
        pause: RoomHandoffPause,
    },
}

// ============================================================
// Phase 1B: Agent Diagnostics & Multiplexer Power-Ups
// ============================================================

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct AgentDiagnostic {
    pub agent: AgentKind,
    pub display_name: String,
    pub cli_command: String,
    pub cli_found: bool,
    pub cli_path: Option<String>,
    pub cli_version: Option<String>,
    pub acp_command: Vec<String>,
    pub acp_ready: bool,
    pub adapter_bin: Option<String>,
    pub adapter_installed: bool,
    pub can_auto_install: bool,
    pub install_hint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct UpdateAgentConfigRequest {
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub acp_command: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct InstallAdapterResult {
    pub ok: bool,
    pub command: String,
    pub output: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct MultiplexerSessionInfo {
    pub id: String,
    pub label: String,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct MultiplexerInfo {
    pub name: String,
    pub available: bool,
    pub detail: String,
    pub supports_embed_attach: bool,
    pub sessions: Vec<MultiplexerSessionInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct AttachMultiplexerRequest {
    #[serde(default)]
    pub target: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
}

// ============================================================
// Phase 2: Remote Hosts & Rich Git Diff Viewer
// ============================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum RemoteTransport {
    #[default]
    Http,
    SshTunnel,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(optional_fields = nullable)]
pub struct RemoteHostConfig {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub transport: RemoteTransport,
    /// Direct HTTP/HTTPS URL (e.g. Tailscale Serve URL or loopback URL) for `http` transport.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// SSH destination (e.g. `me@my-server`) for `ssh_tunnel` transport.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh_target: Option<String>,
    /// Remote loopback port on the SSH host (default 47821).
    #[serde(default = "default_remote_port")]
    pub remote_port: u16,
    /// Optional Bearer token (stored in local config; prefer `tokenEnv` when possible).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    /// Optional environment variable name holding the Bearer token.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token_env: Option<String>,
}

fn default_remote_port() -> u16 {
    47821
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct RemoteHostStatus {
    pub id: String,
    pub name: String,
    pub transport: RemoteTransport,
    pub connected: bool,
    pub effective_url: Option<String>,
    pub local_tunnel_port: Option<u16>,
    pub ssh_target: Option<String>,
    pub remote_port: u16,
    pub has_token: bool,
    pub daemon_version: Option<String>,
    pub sessions: usize,
    pub terminals: usize,
    pub prs: usize,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum DiffScope {
    #[default]
    Working,
    Staged,
    Branch,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct DiffFileSummary {
    pub path: String,
    pub old_path: Option<String>,
    pub status: String,
    pub staged: bool,
    pub unstaged: bool,
    pub additions: u32,
    pub deletions: u32,
    pub binary: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct DiffLine {
    pub kind: String,
    pub old_line: Option<u32>,
    pub new_line: Option<u32>,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct DiffHunk {
    pub header: String,
    pub old_start: u32,
    pub old_lines: u32,
    pub new_start: u32,
    pub new_lines: u32,
    pub lines: Vec<DiffLine>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct FileDiffDetail {
    pub file: DiffFileSummary,
    pub hunks: Vec<DiffHunk>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct SessionDiffSummary {
    pub cwd: String,
    pub scope: DiffScope,
    pub branch: Option<String>,
    pub base_ref: Option<String>,
    pub files: Vec<DiffFileSummary>,
    pub total_additions: u32,
    pub total_deletions: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct StageFileRequest {
    pub cwd: String,
    pub path: String,
}

// ============================================================
// Web Push (W3C VAPID — PWA / iOS 16.4+ / Desktop)
// ============================================================

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct PushVapidInfo {
    pub enabled: bool,
    pub public_key: String,
    pub subscription_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct PushSubscribeRequest {
    pub endpoint: String,
    pub p256dh: String,
    pub auth: String,
    #[serde(default)]
    pub label: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct PushUnsubscribeRequest {
    pub endpoint: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct PushTestResult {
    pub sent: usize,
    pub failed: usize,
    pub pruned: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum TerminalServerMsg {
    Snapshot {
        data_b64: String,
        plain_preview: String,
        cols: u16,
        rows: u16,
        title: String,
    },
    Output {
        data_b64: String,
    },
    Title {
        title: String,
    },
    Exited {
        exit_code: Option<i32>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum TerminalClientMsg {
    Input { data_b64: String },
    Resize { cols: u16, rows: u16 },
}

/// What a UI sends on the `/ws` event stream. Unknown or malformed messages are ignored.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum EventsClientMsg {
    /// Whether the UI's window is focused. While any connected UI says so, the daemon skips OS
    /// notifications (the UI shows its own toast). Forgotten when the connection closes.
    ClientState { focused: bool },
}

// ============================================================
// Multi-Agent Rooms & Bot Personas (v2 Rooms)
// ============================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum RoomConcurrencyMode {
    #[default]
    Serial,
    ParallelReadonly,
    IsolatedWorktrees,
}

impl RoomConcurrencyMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Serial => "serial",
            Self::ParallelReadonly => "parallel_readonly",
            Self::IsolatedWorktrees => "isolated_worktrees",
        }
    }

    pub fn from_str_loose(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "parallel_readonly" => Self::ParallelReadonly,
            "isolated_worktrees" => Self::IsolatedWorktrees,
            _ => Self::Serial,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum RoomSenderKind {
    Human,
    Bot,
    System,
}

impl RoomSenderKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Human => "human",
            Self::Bot => "bot",
            Self::System => "system",
        }
    }

    pub fn from_str_loose(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "bot" => Self::Bot,
            "system" => Self::System,
            _ => Self::Human,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, PartialEq, Eq)]
#[ts(optional_fields = nullable)]
pub struct BotProfile {
    pub id: String,
    pub slug: String,
    pub name: String,
    pub avatar: String,
    pub color: String,
    pub agent: AgentKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    /// The agent's own permission mode (an ACP `mode` option value); `None` keeps its default.
    pub mode: Option<String>,
    #[serde(default)]
    pub role: String,
    #[serde(default = "default_true")]
    pub can_edit: bool,
    #[serde(default)]
    pub instructions_md: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instructions_path: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

fn default_true() -> bool {
    true
}

fn default_bot_avatar() -> String {
    "🤖".to_string()
}

fn default_bot_color() -> String {
    "emerald".to_string()
}

fn default_max_bot_hops() -> u32 {
    6
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct CreateBotRequest {
    pub slug: String,
    pub name: String,
    #[serde(default = "default_bot_avatar")]
    pub avatar: String,
    #[serde(default = "default_bot_color")]
    pub color: String,
    pub agent: AgentKind,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    #[serde(default)]
    /// The agent's own permission mode (an ACP `mode` option value); `None` keeps its default.
    pub mode: Option<String>,
    #[serde(default)]
    #[ts(optional, as = "Option<String>")]
    pub role: String,
    #[serde(default = "default_true")]
    pub can_edit: bool,
    #[serde(default)]
    #[ts(optional, as = "Option<String>")]
    pub instructions_md: String,
    #[serde(default)]
    pub instructions_path: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct UpdateBotRequest {
    #[serde(default)]
    pub slug: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub avatar: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub agent: Option<AgentKind>,
    #[serde(default)]
    pub model: Option<Option<String>>,
    #[serde(default)]
    pub effort: Option<Option<String>>,
    #[serde(default)]
    pub mode: Option<Option<String>>,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub can_edit: Option<bool>,
    #[serde(default)]
    pub instructions_md: Option<String>,
    #[serde(default)]
    pub instructions_path: Option<Option<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct SyncBotFilesRequest {
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub overwrite_existing: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct SyncBotFilesResult {
    pub imported: usize,
    pub updated: usize,
    pub skipped: usize,
    pub bots: Vec<BotProfile>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct RoomMemberSummary {
    pub room_id: String,
    pub bot_id: String,
    pub handle: String,
    pub name: String,
    pub avatar: String,
    pub color: String,
    pub role: String,
    pub agent: AgentKind,
    pub session_id: String,
    pub last_seen_seq: i64,
    pub joined_at_ms: i64,
    pub status: SessionStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<SessionUsage>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional, as = "Option<Vec<SessionConfigOptionInfo>>")]
    pub config_options: Vec<SessionConfigOptionInfo>,
    #[serde(default)]
    pub pending_approvals: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, PartialEq, Eq)]
#[ts(optional_fields = nullable)]
pub struct RoomMessage {
    pub room_id: String,
    pub seq: i64,
    pub id: String,
    pub sender_kind: RoomSenderKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_handle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to_msg_id: Option<String>,
    #[serde(default)]
    pub mentions: Vec<String>,
    pub text: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional, as = "Option<Vec<PromptImage>>")]
    pub images: Vec<PromptImage>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional, as = "Option<Vec<PromptFile>>")]
    pub files: Vec<PromptFile>,
    #[serde(default)]
    pub hop_count: i64,
    pub ts_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS, PartialEq, Eq)]
#[ts(optional_fields = nullable)]
pub struct RoomHandoffPause {
    pub trigger_seq: i64,
    pub hop_count: i64,
    pub pending_handles: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct RoomSummary {
    pub id: String,
    pub title: String,
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_branch: Option<String>,
    #[serde(default)]
    pub concurrency_mode: RoomConcurrencyMode,
    #[serde(default = "default_max_bot_hops")]
    pub max_bot_hops: u32,
    #[serde(default)]
    pub paused: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_handle: Option<String>,
    #[serde(default)]
    pub queued_handles: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handoff_paused: Option<RoomHandoffPause>,
    #[serde(default)]
    pub members: Vec<RoomMemberSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_message_preview: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_message_sender: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_message_ts_ms: Option<i64>,
    #[serde(default)]
    pub pending_approvals: usize,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub project_origin: Option<ProjectOrigin>,
    #[serde(default)]
    pub archived_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct RoomDetail {
    pub room: RoomSummary,
    pub messages: Vec<RoomMessage>,
    #[serde(default)]
    pub approvals: Vec<PendingApproval>,
    #[serde(default)]
    pub elicitations: Vec<PendingElicitation>,
    #[serde(default)]
    pub artifacts: Vec<ArtifactSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct CreateRoomRequest {
    #[serde(default)]
    pub title: Option<String>,
    pub cwd: String,
    #[serde(default)]
    #[ts(optional, as = "Option<Vec<String>>")]
    pub bot_ids: Vec<String>,
    #[serde(default)]
    #[ts(optional, as = "Option<RoomConcurrencyMode>")]
    pub concurrency_mode: RoomConcurrencyMode,
    #[serde(default = "default_max_bot_hops")]
    pub max_bot_hops: u32,
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub isolate_worktree: bool,
    #[serde(default)]
    pub worktree_branch: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub reopen_project: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct UpdateRoomRequest {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub concurrency_mode: Option<RoomConcurrencyMode>,
    #[serde(default)]
    pub max_bot_hops: Option<u32>,
    #[serde(default)]
    pub paused: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct AddRoomMemberRequest {
    pub bot_id: String,
    #[serde(default)]
    pub handle: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct SendRoomMessageRequest {
    #[serde(default)]
    #[ts(optional, as = "Option<String>")]
    pub text: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional, as = "Option<Vec<PromptImage>>")]
    pub images: Vec<PromptImage>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional, as = "Option<Vec<PromptFile>>")]
    pub files: Vec<PromptFile>,
    #[serde(default)]
    pub reply_to_msg_id: Option<String>,
    #[serde(default)]
    #[ts(optional, as = "Option<Vec<String>>")]
    pub target_handles: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct SendRoomMessageResult {
    pub message: RoomMessage,
    pub dispatched_handles: Vec<String>,
    pub passive: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct PromoteSessionToRoomRequest {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub existing_bot_handle: Option<String>,
    #[serde(default)]
    #[ts(optional, as = "Option<Vec<String>>")]
    pub additional_bot_ids: Vec<String>,
    #[serde(default)]
    pub max_bot_hops: Option<u32>,
}

// ============================================================
// Artifacts (agent-published documents and media)
// ============================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ArtifactKind {
    Html,
    Markdown,
    Image,
    Video,
    File,
}

impl ArtifactKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Html => "html",
            Self::Markdown => "markdown",
            Self::Image => "image",
            Self::Video => "video",
            Self::File => "file",
        }
    }

    /// Parses a kind/format token (`html`/`htm`, `markdown`/`md`, `image`/`img`, `video`, `file`).
    pub fn from_str_loose(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "html" | "htm" => Some(Self::Html),
            "markdown" | "md" => Some(Self::Markdown),
            "image" | "img" => Some(Self::Image),
            "video" => Some(Self::Video),
            "file" => Some(Self::File),
            _ => None,
        }
    }

    /// Canonical file extension used inside `$LEASH_HOME/artifacts/<id>.<ext>`.
    pub fn default_extension(self) -> &'static str {
        match self {
            Self::Html => "html",
            Self::Markdown => "md",
            Self::Image => "png",
            Self::Video => "mp4",
            Self::File => "bin",
        }
    }

    /// Default MIME type served for this kind.
    pub fn default_mime_type(self) -> &'static str {
        match self {
            Self::Html | Self::Markdown => "text/html; charset=utf-8",
            Self::Image => "image/png",
            Self::Video => "video/mp4",
            Self::File => "application/octet-stream",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct ArtifactSummary {
    pub id: String,
    pub title: String,
    pub kind: ArtifactKind,
    pub mime_type: String,
    pub original_filename: Option<String>,
    pub size_bytes: i64,
    pub sha256: String,
    pub agent: String,
    pub session_id: Option<String>,
    pub room_id: Option<String>,
    pub project_id: Option<String>,
    pub external_session_id: Option<String>,
    pub session_title: Option<String>,
    pub room_title: Option<String>,
    pub created_at: i64,
    /// Relative `/artifacts/{id}` or an absolute URL populated by the daemon.
    pub url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct ArtifactListResponse {
    pub artifacts: Vec<ArtifactSummary>,
    pub total_bytes: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct PublishArtifactResponse {
    pub artifact: ArtifactSummary,
    pub url: String,
}

// ============================================================
// Projects (v1 Local-first)
// ============================================================

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct ProjectSummary {
    pub id: String,
    pub title: String,
    pub description: String,
    pub status: ProjectStatus,
    pub session_count: usize,
    pub active_session_count: usize,
    pub pr_open_count: usize,
    pub pr_merged_count: usize,
    pub pr_closed_count: usize,
    pub repo_count: usize,
    pub attention_count: usize,
    #[serde(default)]
    pub artifact_count: usize,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Alias kept for callers that refer to the summary as a project row.
pub type ProjectRow = ProjectSummary;

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct ProjectSessionNode {
    pub session_id: String,
    pub agent: AgentKind,
    pub title: Option<String>,
    pub cwd: String,
    pub worktree_path: Option<String>,
    pub worktree_branch: Option<String>,
    pub status: SessionStatus,
    pub project_origin: ProjectOrigin,
    pub archived_at: Option<i64>,
    #[serde(default)]
    pub repo_keys: Vec<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct ProjectRoomNode {
    pub room_id: String,
    pub name: String,
    pub cwd: String,
    pub member_count: usize,
    pub project_origin: ProjectOrigin,
    pub archived_at: Option<i64>,
    #[serde(default)]
    pub repo_keys: Vec<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct ProjectPrNode {
    pub pr: PrListEntry,
    #[serde(default)]
    pub session_ids: Vec<String>,
    pub repo_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct ProjectRepoSummary {
    pub repo_key: String,
    pub label: String,
    #[serde(default)]
    pub local_paths: Vec<String>,
    #[serde(default)]
    pub session_ids: Vec<String>,
    #[serde(default)]
    pub room_ids: Vec<String>,
    #[serde(default)]
    pub pr_ids: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ProjectAttentionKind {
    Approval,
    Elicitation,
    HumanComment,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct ProjectAttentionItem {
    pub kind: ProjectAttentionKind,
    pub id: String,
    pub title: String,
    pub detail: Option<String>,
    pub session_id: Option<String>,
    pub room_id: Option<String>,
    pub pr_id: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct ProjectDetail {
    pub project: ProjectSummary,
    #[serde(default)]
    pub sessions: Vec<ProjectSessionNode>,
    #[serde(default)]
    pub rooms: Vec<ProjectRoomNode>,
    #[serde(default)]
    pub prs: Vec<ProjectPrNode>,
    #[serde(default)]
    pub repos: Vec<ProjectRepoSummary>,
    #[serde(default)]
    pub attention: Vec<ProjectAttentionItem>,
    #[serde(default)]
    pub artifacts: Vec<ArtifactSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct ProjectDetachPreview {
    pub can_detach: bool,
    pub reason: Option<String>,
    #[serde(default)]
    pub affected_prs: Vec<PrListEntry>,
    #[serde(default)]
    pub affected_artifacts: Vec<ArtifactSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct CreateProjectRequest {
    pub title: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub from_session_id: Option<String>,
    #[serde(default)]
    pub from_room_id: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct UpdateProjectRequest {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub status: Option<ProjectStatus>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct ProjectAttachRequest {
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub room_id: Option<String>,
    #[serde(default)]
    pub reopen_project: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct ProjectDetachRequest {
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub room_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct ResumePrRequest {
    pub pr_id: String,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub include_existing: Option<bool>,
}

// ============================================================
// Opt-in Sidecar Plugins & Tailscale Device Integration
// ============================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum PluginInstallSource {
    #[default]
    NotInstalled,
    /// Installed under `$LEASH_HOME/plugins/<id>/`.
    Managed,
    /// Discovered via `LEASH_PLUGIN_DIR`, sibling binary, or `PATH`.
    Path,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct PluginInfo {
    pub id: String,
    pub name: String,
    pub description: String,
    pub binary_name: String,
    pub installed: bool,
    pub install_source: PluginInstallSource,
    pub binary_path: Option<String>,
    pub version: Option<String>,
    pub enabled: bool,
    pub running: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct PluginInstallResult {
    pub plugin: PluginInfo,
    pub downloaded_from: Option<String>,
    pub sha256: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum TailscaleState {
    #[default]
    Stopped,
    Starting,
    NeedsLogin,
    Running,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct TailscaleStatus {
    pub installed: bool,
    pub install_source: PluginInstallSource,
    pub binary_path: Option<String>,
    pub version: Option<String>,
    pub enabled: bool,
    pub state: TailscaleState,
    pub hostname: String,
    #[serde(default)]
    pub allowed_users: Vec<String>,
    pub fqdn: Option<String>,
    pub url: Option<String>,
    pub tailnet_name: Option<String>,
    pub owner_login: Option<String>,
    pub auth_url: Option<String>,
    pub error: Option<String>,
    /// Whether the daemon has a PWA static bundle ready to serve at the Tailscale URL.
    pub pwa_ready: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct TailscaleConnectRequest {
    /// Required if `plugins.tailscale.hostname` is not set yet; updates `config.json` when provided.
    #[serde(default)]
    pub hostname: Option<String>,
    /// Optional one-off Tailscale auth key (`tskey-auth-...`); passed in memory to the sidecar, never persisted to `config.json`.
    #[serde(default)]
    pub auth_key: Option<String>,
    /// Optional replacement list for `plugins.tailscale.allowedUsers`.
    #[serde(default)]
    pub allowed_users: Option<Vec<String>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
#[ts(optional_fields = nullable)]
pub struct TailscaleDisconnectRequest {
    /// Also delete `$LEASH_HOME/plugins/tailscale/state` so the next connect re-authenticates.
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub clear_state: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prompt_request_and_user_message_remain_backwards_compatible() {
        let req: PromptRequest = serde_json::from_str(r#"{"text":"hello"}"#).unwrap();
        assert_eq!(req.text, "hello");
        assert!(req.images.is_empty());
        assert!(req.files.is_empty());

        let img_only: PromptRequest = serde_json::from_str(
            r#"{"images":[{"data_b64":"AQID","mime_type":"image/png","name":"shot.png"}]}"#,
        )
        .unwrap();
        assert_eq!(img_only.text, "");
        assert_eq!(img_only.images.len(), 1);
        assert_eq!(img_only.images[0].mime_type, "image/png");

        let file_only: PromptRequest = serde_json::from_str(
            r#"{"files":[{"data_b64":"aGVsbG8=","mime_type":"text/plain","name":"notes.txt","size":5}]}"#,
        )
        .unwrap();
        assert_eq!(file_only.text, "");
        assert_eq!(file_only.files.len(), 1);
        assert_eq!(file_only.files[0].name, "notes.txt");
        assert_eq!(file_only.files[0].size, 5);

        let legacy_item: TimelineItem = serde_json::from_str(
            r#"{"type":"user_message","id":"u1","text":"legacy","ts_ms":123}"#,
        )
        .unwrap();
        match legacy_item {
            TimelineItem::UserMessage {
                id,
                text,
                images,
                files,
                source,
                ts_ms,
            } => {
                assert_eq!(id, "u1");
                assert_eq!(text, "legacy");
                assert!(images.is_empty());
                assert!(files.is_empty());
                assert_eq!(source, PromptSource::User);
                assert_eq!(ts_ms, 123);
            }
            _ => panic!("expected UserMessage"),
        }
    }

    #[test]
    fn prompt_source_is_omitted_for_user_and_round_trips_for_leash() {
        let user = TimelineItem::UserMessage {
            id: "u1".into(),
            text: "hi".into(),
            images: vec![],
            files: vec![],
            source: PromptSource::User,
            ts_ms: 1,
        };
        assert!(!serde_json::to_string(&user).unwrap().contains("source"));

        let leash = TimelineItem::UserMessage {
            id: "u2".into(),
            text: "Fix the review comments".into(),
            images: vec![],
            files: vec![],
            source: PromptSource::PrFix,
            ts_ms: 2,
        };
        let raw = serde_json::to_string(&leash).unwrap();
        assert!(raw.contains(r#""source":"pr_fix""#));
        match serde_json::from_str::<TimelineItem>(&raw).unwrap() {
            TimelineItem::UserMessage { source, .. } => assert_eq!(source, PromptSource::PrFix),
            _ => panic!("expected UserMessage"),
        }
    }

    #[test]
    fn queued_prompt_and_queue_updated_event_round_trip() {
        let ev = DaemonEvent::QueueUpdated {
            session_id: "sess-1".into(),
            queue: vec![QueuedPrompt {
                id: "q-1".into(),
                text: "follow up".into(),
                images: vec![],
                files: vec![PromptFile {
                    data_b64: "aGVsbG8=".into(),
                    mime_type: "text/plain".into(),
                    name: "notes.txt".into(),
                    size: 5,
                }],
                source: PromptSource::Routine,
                created_at_ms: 42,
            }],
        };
        let raw = serde_json::to_string(&ev).unwrap();
        assert!(raw.contains(r#""type":"queue_updated""#));
        let parsed: DaemonEvent = serde_json::from_str(&raw).unwrap();
        match parsed {
            DaemonEvent::QueueUpdated { session_id, queue } => {
                assert_eq!(session_id, "sess-1");
                assert_eq!(queue.len(), 1);
                assert_eq!(queue[0].id, "q-1");
                assert_eq!(queue[0].text, "follow up");
                assert_eq!(queue[0].files[0].name, "notes.txt");
                assert_eq!(queue[0].source, PromptSource::Routine);
            }
            _ => panic!("expected QueueUpdated"),
        }
    }
}
