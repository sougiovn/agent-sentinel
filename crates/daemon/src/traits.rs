use anyhow::Result;
use async_trait::async_trait;
use sentinel_protocol::{
    AgentKind, CreateTerminalRequest, SessionDetail, SessionSummary, TerminalSummary,
};
use tokio::sync::broadcast;

/// Snapshot returned by a `TerminalBackend` when a UI client attaches or reconnects.
#[derive(Debug, Clone)]
pub struct TerminalSnapshot {
    /// Raw VT sequence stream formatted from `libghostty-vt` preserving colors, cursor, modes.
    pub vt_bytes: Vec<u8>,
    /// Plain-text render of the screen for background inspection / status previews.
    pub plain_preview: String,
    pub cols: u16,
    pub rows: u16,
    pub title: String,
}

/// Live terminal event emitted by a `TerminalBackend`.
#[derive(Debug, Clone)]
pub enum TerminalStreamEvent {
    Output(Vec<u8>),
    Title(String),
    Exited(Option<i32>),
}

/// 2-way door trait for managing interactive terminal instances.
///
/// Default implementation: `EmbeddedGhosttyBackend` (`portable-pty` + `libghostty-vt`).
/// Future implementations may delegate to or wrap external multiplexers (`rex`, `herdr`, `hc`).
#[async_trait]
pub trait TerminalBackend: Send + Sync {
    async fn spawn(&self, req: CreateTerminalRequest) -> Result<TerminalSummary>;
    async fn list(&self) -> Vec<TerminalSummary>;
    async fn get(&self, id: &str) -> Option<TerminalSummary>;
    async fn snapshot(&self, id: &str) -> Result<TerminalSnapshot>;
    async fn subscribe(&self, id: &str) -> Result<broadcast::Receiver<TerminalStreamEvent>>;
    async fn write_input(&self, id: &str, data: Vec<u8>) -> Result<()>;
    async fn resize(&self, id: &str, cols: u16, rows: u16) -> Result<()>;
    async fn kill(&self, id: &str) -> Result<bool>;
}

/// 2-way door trait for managing coding agent sessions.
///
/// Default implementation: `AcpRuntimeManager` (ACP JSON-RPC over stdio for `agy`, `opencode`,
/// `codex-acp`, `claude-agent-acp`).
/// Alternative implementations: `PtyTuiRuntime` or multiplexer-backed sessions.
#[async_trait]
pub trait AgentRuntime: Send + Sync {
    async fn create_session(
        &self,
        agent: AgentKind,
        cwd: String,
        title: Option<String>,
    ) -> Result<SessionSummary>;
    async fn list_sessions(&self) -> Vec<SessionSummary>;
    async fn get_session(&self, id: &str) -> Option<SessionDetail>;
    async fn send_prompt(&self, id: &str, text: String) -> Result<()>;
    async fn cancel_turn(&self, id: &str) -> Result<()>;
    async fn resolve_approval(
        &self,
        session_id: &str,
        request_id: &str,
        option_id: Option<String>,
    ) -> Result<()>;
    async fn stop_session(&self, id: &str) -> Result<bool>;
}

/// Extensibility trait for optional external multiplexer power-ups (Rex, Herdr, `hc`, tmux).
///
/// Multiplexers are power-ups rather than replacements for `embedded`: they can also return
/// an `attach_command` to be rendered inside `EmbeddedGhosttyBackend` for unified visibility.
#[async_trait]
#[allow(dead_code)]
pub trait MultiplexerPowerUp: Send + Sync {
    fn name(&self) -> &'static str;
    async fn is_available(&self) -> bool;
    async fn attach_command(&self, target: &str) -> Result<Vec<String>>;
}
