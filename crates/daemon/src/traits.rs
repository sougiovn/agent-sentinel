use std::path::PathBuf;

use anyhow::Result;
use async_trait::async_trait;
use leash_protocol::{
    AgentKind, CreateTerminalRequest, ElicitationAction, MultiplexerSessionInfo, PendingApproval,
    PendingElicitation, ProjectOrigin, PromptFile, PromptImage, PromptSource, SendPromptResult,
    SessionDetail, SessionSummary, TerminalSummary,
};
use tokio::sync::broadcast;

/// Snapshot returned by a `TerminalBackend` when a UI client attaches or reconnects.
#[derive(Debug, Clone)]
pub struct TerminalSnapshot {
    pub vt_bytes: Vec<u8>,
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

/// One-shot evaluation prompt sent over a throwaway ACP session.
#[derive(Debug, Clone)]
pub struct EvalPromptRequest {
    pub agent: AgentKind,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub max_budget_usd: f64,
    pub eval_cwd: PathBuf,
    pub prompt: String,
}

/// Output of a throwaway ACP evaluation turn.
#[derive(Debug, Clone)]
pub struct EvalPromptResponse {
    pub text: String,
    pub cost_usd: Option<f64>,
    pub budget_exceeded: bool,
}

/// 2-way door trait for managing coding agent sessions.
#[async_trait]
pub trait AgentRuntime: Send + Sync {
    #[allow(clippy::too_many_arguments)]
    async fn create_session(
        &self,
        session_id: Option<String>,
        agent: AgentKind,
        cwd: String,
        title: Option<String>,
        mode: Option<String>,
        model: Option<String>,
        effort: Option<String>,
        worktree_path: Option<String>,
        worktree_branch: Option<String>,
        manual: bool,
    ) -> Result<SessionSummary>;
    async fn list_sessions(&self) -> Vec<SessionSummary>;
    async fn get_session(&self, id: &str) -> Option<SessionDetail>;
    /// Starts the session's worker if needed, then returns the summary once the agent has
    /// announced its slash commands or finished starting (bounded wait).
    async fn refresh_commands(&self, id: &str) -> Result<SessionSummary>;
    async fn list_all_approvals(&self) -> Vec<PendingApproval>;
    async fn list_all_elicitations(&self) -> Vec<PendingElicitation>;
    async fn send_prompt(
        &self,
        id: &str,
        text: String,
        images: Vec<PromptImage>,
        files: Vec<PromptFile>,
        source: PromptSource,
    ) -> Result<SendPromptResult>;
    /// Enqueues a prompt ahead of waiting prompts (e.g. retrying a stopped turn before draining).
    async fn send_prompt_front(
        &self,
        id: &str,
        text: String,
        images: Vec<PromptImage>,
        files: Vec<PromptFile>,
        source: PromptSource,
    ) -> Result<SendPromptResult> {
        self.send_prompt(id, text, images, files, source).await
    }
    async fn remove_queued_prompt(&self, session_id: &str, queue_id: &str) -> Result<bool>;
    async fn clear_prompt_queue(&self, session_id: &str) -> Result<usize>;
    async fn drain_prompt_queue(&self, session_id: &str) -> Result<bool>;
    async fn cancel_turn(&self, id: &str) -> Result<()>;
    async fn set_paused(&self, id: &str, paused: bool) -> Result<()>;
    /// Clears the stored worktree metadata on a session after cleanup.
    async fn clear_worktree(&self, _id: &str) -> Result<Option<SessionSummary>> {
        Ok(None)
    }
    /// The user's title; `None` when the session doesn't exist.
    async fn rename_session(&self, id: &str, title: String) -> Result<Option<SessionSummary>>;
    async fn set_config_option(
        &self,
        id: &str,
        config_id: String,
        value: String,
    ) -> Result<SessionSummary>;
    async fn resolve_approval(
        &self,
        session_id: &str,
        request_id: &str,
        option_id: Option<String>,
    ) -> Result<()>;
    async fn resolve_elicitation(
        &self,
        session_id: &str,
        request_id: &str,
        action: ElicitationAction,
        content: Option<serde_json::Value>,
    ) -> Result<()>;
    /// Updates the session's project membership and synchronizes the live summary.
    async fn set_session_project(
        &self,
        _id: &str,
        _project_id: Option<&str>,
        _origin: Option<ProjectOrigin>,
        _now_ms: i64,
    ) -> Result<Option<SessionSummary>> {
        Ok(None)
    }
    async fn stop_session(&self, id: &str) -> Result<bool>;
    /// Runs a single throwaway evaluation turn over ACP without creating a persisted session.
    async fn run_eval_prompt(&self, _req: EvalPromptRequest) -> Result<EvalPromptResponse> {
        anyhow::bail!("ACP evaluation is not supported by this runtime")
    }
}

/// Extensibility trait for optional external multiplexer power-ups (Rex, Herdr, `hc`, tmux).
#[async_trait]
pub trait MultiplexerPowerUp: Send + Sync {
    fn name(&self) -> &'static str;
    fn supports_embed_attach(&self) -> bool;
    async fn inspect(&self) -> (bool, String, Vec<MultiplexerSessionInfo>);
    async fn attach_command(&self, target: Option<&str>) -> Result<Vec<String>>;
}
