use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentKind {
    Agy,
    Opencode,
    Codex,
    Claude,
}

impl AgentKind {
    pub fn display_name(self) -> &'static str {
        match self {
            Self::Agy => "Antigravity (agy)",
            Self::Opencode => "OpenCode",
            Self::Codex => "Codex",
            Self::Claude => "Claude Code",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeKind {
    #[default]
    Acp,
    PtyTui,
    Mux,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionStatus {
    Starting,
    Idle,
    Running,
    WaitingApproval,
    Error,
    Exited,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateSessionRequest {
    pub agent: AgentKind,
    pub cwd: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub runtime_kind: RuntimeKind,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionSummary {
    pub id: String,
    pub agent: AgentKind,
    pub runtime_kind: RuntimeKind,
    pub cwd: String,
    pub title: String,
    pub status: SessionStatus,
    pub native_session_id: Option<String>,
    pub terminal_id: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub last_error: Option<String>,
    pub pending_approvals: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionDetail {
    pub session: SessionSummary,
    pub timeline: Vec<TimelineItem>,
    pub approvals: Vec<PendingApproval>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PromptRequest {
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PermissionOptionDto {
    pub option_id: String,
    pub name: String,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PendingApproval {
    pub request_id: String,
    pub session_id: String,
    pub tool_call_id: String,
    pub title: String,
    pub raw_input: Option<serde_json::Value>,
    pub options: Vec<PermissionOptionDto>,
    pub created_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResolveApprovalRequest {
    /// `None` rejects/cancels the permission request.
    pub option_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeltaKind {
    AgentMessage,
    AgentThought,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum TimelineItem {
    UserMessage {
        id: String,
        text: String,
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
    TurnFinished {
        stop_reason: String,
        ts_ms: i64,
    },
    Error {
        message: String,
        ts_ms: i64,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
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

#[derive(Debug, Clone, Serialize, Deserialize)]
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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DaemonStatus {
    pub version: String,
    pub pid: u32,
    pub started_at_ms: i64,
    pub sentinel_home: String,
    pub sessions: usize,
    pub terminals: usize,
    pub available_agents: Vec<AgentAvailability>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentAvailability {
    pub agent: AgentKind,
    pub command: String,
    pub available: bool,
    pub acp_supported: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum DaemonEvent {
    Hello {
        version: String,
        pid: u32,
        started_at_ms: i64,
        sentinel_home: String,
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
    TerminalUpdated {
        terminal: TerminalSummary,
    },
    TerminalRemoved {
        terminal_id: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum TerminalClientMsg {
    Input { data_b64: String },
    Resize { cols: u16, rows: u16 },
}
