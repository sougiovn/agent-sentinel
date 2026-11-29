use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use agent_client_protocol::schema::ProtocolVersion;
use agent_client_protocol::v1::ConnectionTo;
use agent_client_protocol::v1::schema::{
    CancelNotification, ContentBlock, ImageContent, InitializeRequest, Meta, NewSessionRequest,
    PermissionOptionKind, PromptRequest, RequestPermissionOutcome, RequestPermissionRequest,
    RequestPermissionResponse, SelectedPermissionOutcome, SessionConfigKind,
    SessionConfigOption as AcpConfigOption, SessionConfigOptionCategory,
    SessionConfigSelectOptions, SessionNotification, SessionUpdate,
    SetSessionConfigOptionRequest as AcpSetConfigOptionRequest, TextContent, Usage as AcpUsage,
    UsageUpdate,
};
use agent_client_protocol::{AcpAgent, Agent};
use anyhow::{Result, anyhow};
use async_trait::async_trait;
use sentinel_core::config::SentinelConfig;
use sentinel_core::db::Store;
use sentinel_protocol::{
    AgentAvailability, AgentKind, DaemonEvent, DeltaKind, PendingApproval, PermissionMode,
    PermissionOptionDto, PromptImage, QueuedPrompt, RuntimeKind, SendPromptResult,
    SessionConfigChoice, SessionConfigOptionInfo, SessionDetail, SessionStatus, SessionSummary,
    SessionUsage, TimelineItem,
};
use tokio::sync::{Mutex, RwLock, broadcast, mpsc, oneshot};
use tracing::{error, info, warn};
use uuid::Uuid;

use crate::notify::emit_notification;
use crate::traits::AgentRuntime;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn find_on_path(bin: &str) -> bool {
    let path_var = std::env::var_os("PATH").unwrap_or_default();
    std::env::split_paths(&path_var).any(|dir| dir.join(bin).is_file())
}

pub fn resolve_agent_command(agent: AgentKind, cfg: &SentinelConfig) -> Vec<String> {
    let custom = match agent {
        AgentKind::Agy => cfg.agents.agy.acp_command.as_ref(),
        AgentKind::Opencode => cfg.agents.opencode.acp_command.as_ref(),
        AgentKind::Codex => cfg.agents.codex.acp_command.as_ref(),
        AgentKind::Claude => cfg.agents.claude.acp_command.as_ref(),
    };
    if let Some(cmd) = custom
        && !cmd.is_empty()
    {
        return cmd.clone();
    }

    match agent {
        AgentKind::Agy => vec!["agy".into(), "acp".into()],
        AgentKind::Opencode => vec!["opencode".into(), "acp".into()],
        AgentKind::Codex => {
            if find_on_path("codex-acp") {
                vec!["codex-acp".into()]
            } else {
                vec!["npx".into(), "-y".into(), "@agentclientprotocol/codex-acp".into()]
            }
        }
        AgentKind::Claude => {
            if find_on_path("claude-agent-acp") {
                vec!["claude-agent-acp".into()]
            } else {
                vec![
                    "npx".into(),
                    "-y".into(),
                    "@agentclientprotocol/claude-agent-acp".into(),
                ]
            }
        }
    }
}

pub fn detect_available_agents(cfg: &SentinelConfig) -> Vec<AgentAvailability> {
    [
        AgentKind::Agy,
        AgentKind::Opencode,
        AgentKind::Codex,
        AgentKind::Claude,
    ]
    .into_iter()
    .map(|agent| {
        let cmd = resolve_agent_command(agent, cfg);
        let available = match agent {
            AgentKind::Agy => find_on_path("agy"),
            AgentKind::Opencode => find_on_path("opencode"),
            AgentKind::Codex => find_on_path("codex-acp") || (find_on_path("codex") && find_on_path("npx")),
            AgentKind::Claude => find_on_path("claude-agent-acp") || (find_on_path("claude") && find_on_path("npx")),
        };
        AgentAvailability {
            agent,
            command: cmd.join(" "),
            available,
            acp_supported: true,
        }
    })
    .collect()
}

enum SessionCommand {
    DrainQueue,
    SetConfigOption {
        config_id: String,
        value: String,
        reply: oneshot::Sender<Result<SessionSummary>>,
    },
    Cancel,
    Stop,
}

struct ApprovalSlot {
    approval: PendingApproval,
    responder_tx: Option<oneshot::Sender<Option<String>>>,
}

struct SessionState {
    summary: SessionSummary,
    timeline: Vec<TimelineItem>,
    approvals: HashMap<String, ApprovalSlot>,
    prompt_queue: VecDeque<QueuedPrompt>,
    turn_active: bool,
    active_message_id: Option<String>,
    active_thought_id: Option<String>,
}

struct ManagedSession {
    state: Arc<Mutex<SessionState>>,
    cmd_tx: mpsc::UnboundedSender<SessionCommand>,
}

/// Default `AgentRuntime` implementation speaking ACP (JSON-RPC 2.0 over stdio),
/// backed by SQLite (`Store`) so sessions and timelines persist across daemon restarts.
pub struct AcpRuntimeManager {
    sessions: Arc<RwLock<HashMap<String, ManagedSession>>>,
    store: Store,
    config: Arc<RwLock<SentinelConfig>>,
    daemon_events: broadcast::Sender<DaemonEvent>,
}

impl AcpRuntimeManager {
    pub fn new(
        store: Store,
        config: Arc<RwLock<SentinelConfig>>,
        daemon_events: broadcast::Sender<DaemonEvent>,
    ) -> Self {
        Self {
            sessions: Arc::new(RwLock::new(HashMap::new())),
            store,
            config,
            daemon_events,
        }
    }

    /// Ensures a persisted session is alive (spawning its ACP worker if it was restored from SQLite).
    async fn ensure_worker(
        &self,
        id: &str,
    ) -> Result<(Arc<Mutex<SessionState>>, mpsc::UnboundedSender<SessionCommand>)> {
        if let Some(handle) = self
            .sessions
            .read()
            .await
            .get(id)
            .map(|s| (Arc::clone(&s.state), s.cmd_tx.clone()))
        {
            return Ok(handle);
        }
        let persisted = self
            .store
            .get_session(id)?
            .ok_or_else(|| anyhow!("session not found: {id}"))?;
        let timeline = self.store.load_acp_timeline(id).unwrap_or_default();
        self.spawn_worker(persisted, timeline).await
    }

    async fn spawn_worker(
        &self,
        mut summary: SessionSummary,
        timeline: Vec<TimelineItem>,
    ) -> Result<(Arc<Mutex<SessionState>>, mpsc::UnboundedSender<SessionCommand>)> {
        summary.status = SessionStatus::Starting;
        summary.queued_prompts = 0;
        summary.updated_at_ms = now_ms();

        let state = Arc::new(Mutex::new(SessionState {
            summary: summary.clone(),
            timeline,
            approvals: HashMap::new(),
            prompt_queue: VecDeque::new(),
            turn_active: false,
            active_message_id: None,
            active_thought_id: None,
        }));
        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();

        {
            let mut map = self.sessions.write().await;
            map.insert(
                summary.id.clone(),
                ManagedSession {
                    state: Arc::clone(&state),
                    cmd_tx: cmd_tx.clone(),
                },
            );
        }

        let _ = self.daemon_events.send(DaemonEvent::SessionUpdated {
            session: summary.clone(),
        });

        let cfg = self.config.read().await.clone();
        let cmd_args = resolve_agent_command(summary.agent, &cfg);
        let notif_cfg = cfg.notifications.clone();
        let events = self.daemon_events.clone();
        let store = self.store.clone();
        let session_id = summary.id.clone();
        let cwd = summary.cwd.clone();
        let worker_state = Arc::clone(&state);

        tokio::spawn(async move {
            run_acp_session(
                session_id,
                cmd_args,
                cwd,
                worker_state,
                cmd_rx,
                store,
                notif_cfg,
                events,
            )
            .await;
        });

        Ok((state, cmd_tx))
    }
}

#[async_trait]
impl AgentRuntime for AcpRuntimeManager {
    async fn create_session(
        &self,
        session_id: Option<String>,
        agent: AgentKind,
        cwd: String,
        title: Option<String>,
        permission_mode: PermissionMode,
        model: Option<String>,
        effort: Option<String>,
        worktree_path: Option<String>,
        worktree_branch: Option<String>,
        manual: bool,
    ) -> Result<SessionSummary> {
        let id = session_id.unwrap_or_else(|| Uuid::new_v4().to_string());
        let now = now_ms();
        let resolved_title = title.unwrap_or_else(|| {
            let dir_name = PathBuf::from(&cwd)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(&cwd)
                .to_string();
            format!("{} · {dir_name}", agent.display_name())
        });

        self.store.upsert_session(
            &id,
            agent,
            RuntimeKind::Acp,
            &cwd,
            Some(&resolved_title),
            permission_mode,
            model.as_deref(),
            effort.as_deref(),
            worktree_path.as_deref(),
            worktree_branch.as_deref(),
            manual,
            now,
        )?;

        let summary = SessionSummary {
            id: id.clone(),
            agent,
            runtime_kind: RuntimeKind::Acp,
            cwd,
            title: resolved_title,
            status: SessionStatus::Starting,
            paused: false,
            permission_mode,
            model,
            effort,
            native_session_id: None,
            terminal_id: None,
            worktree_path,
            worktree_branch,
            eval_cost_usd: 0.0,
            eval_count: 0,
            created_at_ms: now,
            updated_at_ms: now,
            last_error: None,
            pending_approvals: 0,
            queued_prompts: 0,
            usage: None,
            config_options: Vec::new(),
        };

        self.spawn_worker(summary.clone(), Vec::new()).await?;
        Ok(summary)
    }

    async fn list_all_approvals(&self) -> Vec<PendingApproval> {
        let map = self.sessions.read().await;
        let mut all = Vec::new();
        for managed in map.values() {
            let st = managed.state.lock().await;
            for slot in st.approvals.values() {
                all.push(slot.approval.clone());
            }
        }
        all.sort_by_key(|a| a.created_at_ms);
        all
    }

    async fn set_permission_mode(&self, id: &str, mode: PermissionMode) -> Result<()> {
        self.store.set_session_permission_mode(id, mode)?;
        if let Some(managed) = self.sessions.read().await.get(id) {
            let mut st = managed.state.lock().await;
            st.summary.permission_mode = mode;
            st.summary.updated_at_ms = now_ms();
            let _ = self.daemon_events.send(DaemonEvent::SessionUpdated {
                session: st.summary.clone(),
            });
        } else if let Some(summary) = self.store.get_session(id)? {
            let _ = self
                .daemon_events
                .send(DaemonEvent::SessionUpdated { session: summary });
        }
        Ok(())
    }

    async fn set_config_option(
        &self,
        id: &str,
        config_id: String,
        value: String,
    ) -> Result<SessionSummary> {
        let (_state_arc, tx) = self.ensure_worker(id).await?;
        let (reply_tx, reply_rx) = oneshot::channel();
        tx.send(SessionCommand::SetConfigOption {
            config_id,
            value,
            reply: reply_tx,
        })
        .map_err(|_| anyhow!("session worker is no longer running"))?;
        reply_rx
            .await
            .map_err(|_| anyhow!("session worker dropped config option response"))?
    }

    async fn list_sessions(&self) -> Vec<SessionSummary> {
        let mut by_id: HashMap<String, SessionSummary> = self
            .store
            .list_sessions()
            .unwrap_or_default()
            .into_iter()
            .map(|s| (s.id.clone(), s))
            .collect();

        let map = self.sessions.read().await;
        for (id, managed) in map.iter() {
            let live = managed.state.lock().await.summary.clone();
            by_id.insert(id.clone(), live);
        }

        let mut out: Vec<SessionSummary> = by_id.into_values().collect();
        out.sort_by(|a, b| b.updated_at_ms.cmp(&a.updated_at_ms));
        out
    }

    async fn get_session(&self, id: &str) -> Option<SessionDetail> {
        let live_state = {
            let map = self.sessions.read().await;
            map.get(id).map(|s| Arc::clone(&s.state))
        };
        if let Some(state_arc) = live_state {
            let st = state_arc.lock().await;
            let mut approvals: Vec<PendingApproval> = st
                .approvals
                .values()
                .map(|slot| slot.approval.clone())
                .collect();
            approvals.sort_by_key(|a| a.created_at_ms);
            return Some(SessionDetail {
                session: st.summary.clone(),
                timeline: st.timeline.clone(),
                approvals,
                queued_prompts: st.prompt_queue.iter().cloned().collect(),
            });
        }
        let persisted = self.store.get_session(id).ok()??;
        let timeline = self.store.load_acp_timeline(id).unwrap_or_default();
        Some(SessionDetail {
            session: persisted,
            timeline,
            approvals: Vec::new(),
            queued_prompts: Vec::new(),
        })
    }

    async fn send_prompt(
        &self,
        id: &str,
        text: String,
        images: Vec<PromptImage>,
    ) -> Result<SendPromptResult> {
        let (state_arc, tx) = self.ensure_worker(id).await?;
        let queue_id = Uuid::new_v4().to_string();
        let created_at_ms = now_ms();

        let (queued, queue_snapshot, summary_snapshot) = {
            let mut st = state_arc.lock().await;
            let queued = st.turn_active
                || !st.prompt_queue.is_empty()
                || st.summary.status == SessionStatus::Starting;
            st.prompt_queue.push_back(QueuedPrompt {
                id: queue_id.clone(),
                text,
                images,
                created_at_ms,
            });
            st.summary.queued_prompts = st.prompt_queue.len();
            st.summary.updated_at_ms = created_at_ms;
            let q: Vec<QueuedPrompt> = st.prompt_queue.iter().cloned().collect();
            (queued, q, st.summary.clone())
        };

        if let Err(_) = tx.send(SessionCommand::DrainQueue) {
            let mut st = state_arc.lock().await;
            st.prompt_queue.retain(|p| p.id != queue_id);
            st.summary.queued_prompts = st.prompt_queue.len();
            return Err(anyhow!("session worker is no longer running"));
        }

        let queued_prompts = queue_snapshot.len();
        if queued {
            let _ = self.daemon_events.send(DaemonEvent::QueueUpdated {
                session_id: id.to_string(),
                queue: queue_snapshot,
            });
            let _ = self.daemon_events.send(DaemonEvent::SessionUpdated {
                session: summary_snapshot,
            });
        }

        Ok(SendPromptResult {
            ok: true,
            queued,
            queue_id,
            queued_prompts,
        })
    }

    async fn remove_queued_prompt(&self, session_id: &str, queue_id: &str) -> Result<bool> {
        let state_arc = {
            let map = self.sessions.read().await;
            map.get(session_id).map(|s| Arc::clone(&s.state))
        };
        let Some(state_arc) = state_arc else {
            return Ok(false);
        };

        let (removed, queue_snapshot, summary_snapshot) = {
            let mut st = state_arc.lock().await;
            let before = st.prompt_queue.len();
            st.prompt_queue.retain(|p| p.id != queue_id);
            let removed = st.prompt_queue.len() < before;
            if removed {
                st.summary.queued_prompts = st.prompt_queue.len();
                st.summary.updated_at_ms = now_ms();
            }
            let q: Vec<QueuedPrompt> = st.prompt_queue.iter().cloned().collect();
            (removed, q, st.summary.clone())
        };

        if removed {
            let _ = self.daemon_events.send(DaemonEvent::QueueUpdated {
                session_id: session_id.to_string(),
                queue: queue_snapshot,
            });
            let _ = self.daemon_events.send(DaemonEvent::SessionUpdated {
                session: summary_snapshot,
            });
        }

        Ok(removed)
    }

    async fn clear_prompt_queue(&self, session_id: &str) -> Result<usize> {
        let state_arc = {
            let map = self.sessions.read().await;
            map.get(session_id).map(|s| Arc::clone(&s.state))
        };
        let Some(state_arc) = state_arc else {
            return Ok(0);
        };

        let (cleared, summary_snapshot) = {
            let mut st = state_arc.lock().await;
            let count = st.prompt_queue.len();
            if count > 0 {
                st.prompt_queue.clear();
                st.summary.queued_prompts = 0;
                st.summary.updated_at_ms = now_ms();
            }
            (count, st.summary.clone())
        };

        if cleared > 0 {
            let _ = self.daemon_events.send(DaemonEvent::QueueUpdated {
                session_id: session_id.to_string(),
                queue: Vec::new(),
            });
            let _ = self.daemon_events.send(DaemonEvent::SessionUpdated {
                session: summary_snapshot,
            });
        }

        Ok(cleared)
    }

    async fn drain_prompt_queue(&self, session_id: &str) -> Result<bool> {
        let (state_arc, tx) = self.ensure_worker(session_id).await?;
        let should_drain = {
            let st = state_arc.lock().await;
            !st.turn_active && !st.prompt_queue.is_empty()
        };
        if !should_drain {
            return Ok(false);
        }
        tx.send(SessionCommand::DrainQueue)
            .map_err(|_| anyhow!("session worker is no longer running"))?;
        Ok(true)
    }

    async fn cancel_turn(&self, id: &str) -> Result<()> {
        let tx = {
            let map = self.sessions.read().await;
            map.get(id)
                .map(|s| s.cmd_tx.clone())
                .ok_or_else(|| anyhow!("session not active: {id}"))?
        };
        tx.send(SessionCommand::Cancel)
            .map_err(|_| anyhow!("session worker is no longer running"))
    }

    async fn set_paused(&self, id: &str, paused: bool) -> Result<()> {
        self.store.set_session_paused(id, paused)?;
        if let Some(managed) = self.sessions.read().await.get(id) {
            let mut st = managed.state.lock().await;
            st.summary.paused = paused;
            st.summary.updated_at_ms = now_ms();
            let _ = self.daemon_events.send(DaemonEvent::SessionUpdated {
                session: st.summary.clone(),
            });
        } else if let Some(summary) = self.store.get_session(id)? {
            let _ = self
                .daemon_events
                .send(DaemonEvent::SessionUpdated { session: summary });
        }
        Ok(())
    }

    async fn resolve_approval(
        &self,
        session_id: &str,
        request_id: &str,
        option_id: Option<String>,
    ) -> Result<()> {
        let state_arc = {
            let map = self.sessions.read().await;
            map.get(session_id)
                .map(|s| Arc::clone(&s.state))
                .ok_or_else(|| anyhow!("session not found: {session_id}"))?
        };

        let now = now_ms();
        let (tx, updated_summary) = {
            let mut st = state_arc.lock().await;
            let slot = st
                .approvals
                .remove(request_id)
                .ok_or_else(|| anyhow!("approval request not found: {request_id}"))?;

            for item in st.timeline.iter_mut().rev() {
                if let TimelineItem::PermissionRequest {
                    request_id: rid,
                    resolved_option_id,
                    cancelled,
                    ..
                } = item
                    && rid == request_id
                {
                    *resolved_option_id = option_id.clone();
                    *cancelled = option_id.is_none();
                    break;
                }
            }

            st.summary.pending_approvals = st.approvals.len();
            if st.approvals.is_empty() && st.summary.status == SessionStatus::WaitingApproval {
                st.summary.status = SessionStatus::Running;
            }
            st.summary.updated_at_ms = now;
            let _ = self.store.replace_acp_timeline(session_id, &st.timeline);
            (slot.responder_tx, st.summary.clone())
        };

        let _ = self
            .store
            .mark_approval_resolved(request_id, option_id.as_deref(), now);

        if let Some(tx) = tx {
            let _ = tx.send(option_id.clone());
        }

        let _ = self.daemon_events.send(DaemonEvent::ApprovalResolved {
            session_id: session_id.to_string(),
            request_id: request_id.to_string(),
            option_id,
        });
        let _ = self.daemon_events.send(DaemonEvent::SessionUpdated {
            session: updated_summary,
        });
        Ok(())
    }

    async fn stop_session(&self, id: &str) -> Result<bool> {
        let removed = {
            let mut map = self.sessions.write().await;
            map.remove(id)
        };
        if let Some(ref session) = removed {
            let _ = session.cmd_tx.send(SessionCommand::Stop);
        }
        let db_removed = self.store.delete_session(id)?;
        let _ = self.daemon_events.send(DaemonEvent::SessionRemoved {
            session_id: id.to_string(),
        });
        Ok(removed.is_some() || db_removed)
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_acp_session(
    session_id: String,
    cmd_args: Vec<String>,
    cwd: String,
    state: Arc<Mutex<SessionState>>,
    mut cmd_rx: mpsc::UnboundedReceiver<SessionCommand>,
    store: Store,
    notif_cfg: sentinel_core::config::NotificationsConfig,
    events: broadcast::Sender<DaemonEvent>,
) {
    info!(session = %session_id, cmd = ?cmd_args, %cwd, "starting ACP agent process");

    let acp_agent = match AcpAgent::from_args(cmd_args) {
        Ok(a) => a,
        Err(err) => {
            mark_error(
                &session_id,
                &state,
                &store,
                &events,
                format!("failed to build ACP command: {err}"),
            )
            .await;
            return;
        }
    };

    let notif_state = Arc::clone(&state);
    let notif_store = store.clone();
    let notif_events = events.clone();
    let notif_sid = session_id.clone();

    let perm_state = Arc::clone(&state);
    let perm_store = store.clone();
    let perm_events = events.clone();
    let perm_notif_cfg = notif_cfg.clone();
    let perm_sid = session_id.clone();

    let conn_state = Arc::clone(&state);
    let conn_store = store.clone();
    let conn_events = events.clone();
    let conn_notif_cfg = notif_cfg.clone();
    let conn_sid = session_id.clone();
    let conn_cwd = cwd.clone();

    let result = agent_client_protocol::Client
        .v1()
        .name("agent-sentinel")
        .on_receive_notification(
            async move |notification: SessionNotification, _cx| {
                handle_session_update(
                    &notif_sid,
                    notification.update,
                    &notif_state,
                    &notif_store,
                    &notif_events,
                )
                .await;
                Ok(())
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .on_receive_request(
            async move |request: RequestPermissionRequest, responder, _cx| {
                let perm_mode = perm_state.lock().await.summary.permission_mode;

                // Honor per-session permission policy (`AutoAll` / `AutoEdit`) automatically.
                let auto_approve = match perm_mode {
                    PermissionMode::AutoAll => true,
                    PermissionMode::AutoEdit => {
                        let kind_dbg = format!("{:?}", request.tool_call.fields.kind).to_lowercase();
                        kind_dbg.contains("edit") || kind_dbg.contains("read")
                    }
                    PermissionMode::Ask => false,
                };

                if auto_approve {
                    let chosen = [
                        PermissionOptionKind::AllowOnce,
                        PermissionOptionKind::AllowAlways,
                    ]
                    .iter()
                    .find_map(|kind| {
                        request
                            .options
                            .iter()
                            .find(|opt| opt.kind == *kind)
                            .map(|opt| opt.option_id.clone())
                    });
                    let outcome = match chosen {
                        Some(id) => RequestPermissionOutcome::Selected(
                            SelectedPermissionOutcome::new(id),
                        ),
                        None => RequestPermissionOutcome::Cancelled,
                    };
                    let _ = responder.respond(RequestPermissionResponse::new(outcome));
                    return Ok(());
                }

                let req_id = Uuid::new_v4().to_string();
                let ts = now_ms();
                let options: Vec<PermissionOptionDto> = request
                    .options
                    .iter()
                    .map(|opt| PermissionOptionDto {
                        option_id: opt.option_id.0.to_string(),
                        name: opt.name.clone(),
                        kind: format!("{:?}", opt.kind).to_lowercase(),
                    })
                    .collect();

                let tool_call_id = request.tool_call.tool_call_id.0.to_string();
                let title = request
                    .tool_call
                    .fields
                    .title
                    .clone()
                    .unwrap_or_else(|| "Tool permission request".to_string());
                let raw_input = request.tool_call.fields.raw_input.clone();

                let approval = PendingApproval {
                    request_id: req_id.clone(),
                    session_id: perm_sid.clone(),
                    tool_call_id: tool_call_id.clone(),
                    title: title.clone(),
                    raw_input,
                    options: options.clone(),
                    created_at_ms: ts,
                };

                let timeline_item = TimelineItem::PermissionRequest {
                    request_id: req_id.clone(),
                    tool_call_id,
                    title,
                    options,
                    resolved_option_id: None,
                    cancelled: false,
                    ts_ms: ts,
                };

                let (reply_tx, reply_rx) = oneshot::channel::<Option<String>>();

                let updated_summary = {
                    let mut st = perm_state.lock().await;
                    st.approvals.insert(
                        req_id.clone(),
                        ApprovalSlot {
                            approval: approval.clone(),
                            responder_tx: Some(reply_tx),
                        },
                    );
                    st.timeline.push(timeline_item.clone());
                    st.summary.pending_approvals = st.approvals.len();
                    st.summary.status = SessionStatus::WaitingApproval;
                    st.summary.updated_at_ms = ts;
                    st.summary.clone()
                };

                let _ = perm_store.save_approval(&approval);
                let _ = perm_store.append_acp_event(&perm_sid, &timeline_item, ts);
                let _ = perm_store.update_session_runtime_state(
                    &perm_sid,
                    "waiting_approval",
                    true,
                    None,
                    None,
                    ts,
                );

                let _ = perm_events.send(DaemonEvent::TimelineItem {
                    session_id: perm_sid.clone(),
                    item: timeline_item,
                });
                let _ = perm_events.send(DaemonEvent::ApprovalRequested {
                    approval: approval.clone(),
                });
                let _ = perm_events.send(DaemonEvent::SessionUpdated {
                    session: updated_summary.clone(),
                });
                emit_notification(
                    &perm_notif_cfg,
                    &perm_events,
                    "approvalNeeded",
                    format!("Approval needed · {}", updated_summary.title),
                    approval.title.clone(),
                    Some(perm_sid.clone()),
                    None,
                );

                tokio::spawn(async move {
                    let outcome = match reply_rx.await {
                        Ok(Some(chosen_id)) => {
                            if let Some(opt) = request
                                .options
                                .into_iter()
                                .find(|o| o.option_id.0.as_ref() == chosen_id)
                            {
                                RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(
                                    opt.option_id,
                                ))
                            } else {
                                RequestPermissionOutcome::Cancelled
                            }
                        }
                        _ => RequestPermissionOutcome::Cancelled,
                    };
                    if let Err(err) = responder.respond(RequestPermissionResponse::new(outcome)) {
                        warn!(%err, "failed to respond to ACP permission request");
                    }
                });

                Ok(())
            },
            agent_client_protocol::on_receive_request!(),
        )
        .connect_with(acp_agent, move |cx: ConnectionTo<Agent>| async move {
            let init = cx
                .send_request(InitializeRequest::new(ProtocolVersion::V1))
                .block_task()
                .await?;
            let supports_images = init.agent_capabilities.prompt_capabilities.image;
            info!(
                session = %conn_sid,
                agent_info = ?init.agent_info,
                supports_images,
                "ACP initialized"
            );

            let new_sess = cx
                .send_request(NewSessionRequest::new(PathBuf::from(&conn_cwd)))
                .block_task()
                .await?;
            let native_sid = new_sess.session_id;
            let native_str = native_sid.0.to_string();
            info!(session = %conn_sid, native = %native_str, "ACP session created");

            let mut resolved_config_opts =
                convert_acp_config_options(new_sess.config_options.as_deref().unwrap_or(&[]));

            // If the session was created with an explicit model/effort preference that differs
            // from the agent's default, apply it via ACP session/set_config_option right away.
            let (requested_model, requested_effort) = {
                let st = conn_state.lock().await;
                (st.summary.model.clone(), st.summary.effort.clone())
            };
            if let Some(req_model) = requested_model
                && let Some((cfg_id, target_val)) =
                    find_matching_config_value(&resolved_config_opts, "model", &req_model)
                && let Ok(resp) = cx
                    .send_request(AcpSetConfigOptionRequest::new(
                        native_sid.clone(),
                        cfg_id,
                        target_val.as_str(),
                    ))
                    .block_task()
                    .await
            {
                resolved_config_opts = convert_acp_config_options(&resp.config_options);
            }
            if let Some(req_effort) = requested_effort
                && let Some((cfg_id, target_val)) =
                    find_matching_config_value(&resolved_config_opts, "thought_level", &req_effort)
                && let Ok(resp) = cx
                    .send_request(AcpSetConfigOptionRequest::new(
                        native_sid.clone(),
                        cfg_id,
                        target_val.as_str(),
                    ))
                    .block_task()
                    .await
            {
                resolved_config_opts = convert_acp_config_options(&resp.config_options);
            }

            {
                let ts = now_ms();
                let mut st = conn_state.lock().await;
                st.summary.native_session_id = Some(native_str.clone());
                st.summary.status = SessionStatus::Idle;
                st.summary.updated_at_ms = ts;
                if !resolved_config_opts.is_empty() {
                    apply_config_options_to_summary(&mut st.summary, resolved_config_opts);
                }
                let model_snap = st.summary.model.clone();
                let effort_snap = st.summary.effort.clone();
                let _ = conn_store.update_session_runtime_state(
                    &conn_sid,
                    "idle",
                    true,
                    Some(&native_str),
                    None,
                    ts,
                );
                let _ = conn_store.update_session_model_and_effort(
                    &conn_sid,
                    model_snap.as_deref(),
                    effort_snap.as_deref(),
                    ts,
                );
                let _ = conn_events.send(DaemonEvent::SessionUpdated {
                    session: st.summary.clone(),
                });
            }

            'cmd_loop: while let Some(cmd) = cmd_rx.recv().await {
                match cmd {
                    SessionCommand::Stop => break,
                    SessionCommand::Cancel => {
                        let _ = cx.send_notification(CancelNotification::new(native_sid.clone()));
                    }
                    SessionCommand::SetConfigOption {
                        config_id,
                        value,
                        reply,
                    } => {
                        let res = execute_set_config_option(
                            &cx,
                            &native_sid,
                            &conn_sid,
                            config_id,
                            value,
                            &conn_state,
                            &conn_store,
                            &conn_events,
                        )
                        .await;
                        let _ = reply.send(res);
                    }
                    SessionCommand::DrainQueue => {
                        loop {
                            let next_prompt = {
                                let mut st = conn_state.lock().await;
                                if let Some(item) = st.prompt_queue.pop_front() {
                                    st.turn_active = true;
                                    st.summary.queued_prompts = st.prompt_queue.len();
                                    let q: Vec<QueuedPrompt> =
                                        st.prompt_queue.iter().cloned().collect();
                                    Some((item, q))
                                } else {
                                    None
                                }
                            };

                            let Some((queued_item, remaining_queue)) = next_prompt else {
                                break;
                            };

                            let _ = conn_events.send(DaemonEvent::QueueUpdated {
                                session_id: conn_sid.clone(),
                                queue: remaining_queue,
                            });

                            let text = queued_item.text;
                            let images = queued_item.images;
                            let ts = now_ms();
                            let user_item = TimelineItem::UserMessage {
                                id: Uuid::new_v4().to_string(),
                                text: text.clone(),
                                images: images.clone(),
                                ts_ms: ts,
                            };
                            let updated_summary = {
                                let mut st = conn_state.lock().await;
                                st.active_message_id = None;
                                st.active_thought_id = None;
                                st.timeline.push(user_item.clone());
                                st.summary.status = SessionStatus::Running;
                                st.summary.last_error = None;
                                st.summary.updated_at_ms = ts;
                                st.summary.clone()
                            };
                            let _ = conn_store.append_acp_event(&conn_sid, &user_item, ts);
                            let _ = conn_store.update_session_runtime_state(
                                &conn_sid, "busy", true, None, None, ts,
                            );
                            let _ = conn_events.send(DaemonEvent::TimelineItem {
                                session_id: conn_sid.clone(),
                                item: user_item,
                            });
                            let _ = conn_events.send(DaemonEvent::SessionUpdated {
                                session: updated_summary,
                            });

                            if !images.is_empty() && !supports_images {
                                let err_ts = now_ms();
                                let msg =
                                    "This agent does not advertise ACP image input support."
                                        .to_string();
                                let err_item = TimelineItem::Error {
                                    message: msg.clone(),
                                    ts_ms: err_ts,
                                };
                                let updated = {
                                    let mut st = conn_state.lock().await;
                                    st.turn_active = false;
                                    st.timeline.push(err_item.clone());
                                    st.summary.status = SessionStatus::Idle;
                                    st.summary.last_error = Some(msg);
                                    st.summary.updated_at_ms = err_ts;
                                    let _ =
                                        conn_store.replace_acp_timeline(&conn_sid, &st.timeline);
                                    st.summary.clone()
                                };
                                let _ = conn_store.update_session_runtime_state(
                                    &conn_sid, "idle", true, None, None, err_ts,
                                );
                                let _ = conn_events.send(DaemonEvent::TimelineItem {
                                    session_id: conn_sid.clone(),
                                    item: err_item,
                                });
                                let _ = conn_events.send(DaemonEvent::SessionUpdated {
                                    session: updated,
                                });
                                // Pause queue drain after error so user can review remaining items
                                while let Ok(pending) = cmd_rx.try_recv() {
                                    if matches!(pending, SessionCommand::Stop) {
                                        break 'cmd_loop;
                                    }
                                }
                                break;
                            }

                            let mut blocks: Vec<ContentBlock> =
                                Vec::with_capacity(images.len() + 1);
                            if !text.trim().is_empty() || images.is_empty() {
                                blocks.push(ContentBlock::Text(TextContent::new(text)));
                            }
                            for img in images {
                                blocks.push(ContentBlock::Image(ImageContent::new(
                                    img.data_b64,
                                    img.mime_type,
                                )));
                            }

                            let prompt_fut = cx
                                .send_request(PromptRequest::new(native_sid.clone(), blocks))
                                .block_task();
                            tokio::pin!(prompt_fut);

                            let mut should_stop = false;
                            let mut turn_cancelled = false;
                            let prompt_res = loop {
                                tokio::select! {
                                    res = &mut prompt_fut => break Some(res),
                                    maybe_cmd = cmd_rx.recv() => {
                                        match maybe_cmd {
                                            Some(SessionCommand::Cancel) => {
                                                turn_cancelled = true;
                                                let _ = cx.send_notification(CancelNotification::new(native_sid.clone()));
                                            }
                                            Some(SessionCommand::Stop) | None => {
                                                let _ = cx.send_notification(CancelNotification::new(native_sid.clone()));
                                                should_stop = true;
                                                break None;
                                            }
                                            Some(SessionCommand::SetConfigOption {
                                                config_id,
                                                value,
                                                reply,
                                            }) => {
                                                let cx_clone = cx.clone();
                                                let nsid = native_sid.clone();
                                                let sid = conn_sid.clone();
                                                let st_arc = Arc::clone(&conn_state);
                                                let st_store = conn_store.clone();
                                                let ev_tx = conn_events.clone();
                                                tokio::spawn(async move {
                                                    let res = execute_set_config_option(
                                                        &cx_clone,
                                                        &nsid,
                                                        &sid,
                                                        config_id,
                                                        value,
                                                        &st_arc,
                                                        &st_store,
                                                        &ev_tx,
                                                    )
                                                    .await;
                                                    let _ = reply.send(res);
                                                });
                                            }
                                            Some(SessionCommand::DrainQueue) => {
                                                // Already actively draining; newly queued prompts
                                                // remain in SessionState::prompt_queue and will
                                                // run right after this turn finishes.
                                            }
                                        }
                                    }
                                }
                            };

                            if should_stop {
                                conn_state.lock().await.turn_active = false;
                                break 'cmd_loop;
                            }

                            if let Some(res) = prompt_res {
                                let ts = now_ms();
                                match res {
                                    Ok(resp) => {
                                        let stop_reason_str = format!("{:?}", resp.stop_reason);
                                        let was_cancelled = turn_cancelled
                                            || stop_reason_str.to_lowercase().contains("cancel");
                                        let done_item = TimelineItem::TurnFinished {
                                            stop_reason: stop_reason_str,
                                            ts_ms: ts,
                                        };
                                        let (updated, has_more_queued) = {
                                            let mut st = conn_state.lock().await;
                                            st.turn_active = false;
                                            st.active_message_id = None;
                                            st.active_thought_id = None;
                                            st.timeline.push(done_item.clone());
                                            if merge_turn_usage(
                                                &mut st.summary.usage,
                                                resp.usage.as_ref(),
                                                resp.meta.as_ref(),
                                            ) && let Some(ref usage) = st.summary.usage
                                            {
                                                let _ = conn_store
                                                    .update_session_usage(&conn_sid, usage, ts);
                                            }
                                            let has_more = !st.prompt_queue.is_empty();
                                            st.summary.status = if !was_cancelled && has_more {
                                                SessionStatus::Running
                                            } else {
                                                SessionStatus::Idle
                                            };
                                            st.summary.queued_prompts = st.prompt_queue.len();
                                            st.summary.updated_at_ms = ts;
                                            let _ = conn_store
                                                .replace_acp_timeline(&conn_sid, &st.timeline);
                                            (st.summary.clone(), has_more)
                                        };

                                        let _ = conn_events.send(DaemonEvent::TimelineItem {
                                            session_id: conn_sid.clone(),
                                            item: done_item,
                                        });

                                        if !was_cancelled && has_more_queued {
                                            let _ =
                                                conn_events.send(DaemonEvent::SessionUpdated {
                                                    session: updated,
                                                });
                                            continue;
                                        }

                                        let _ = conn_store.update_session_runtime_state(
                                            &conn_sid, "idle", true, None, None, ts,
                                        );
                                        let _ = conn_events.send(DaemonEvent::SessionUpdated {
                                            session: updated.clone(),
                                        });
                                        if !was_cancelled {
                                            emit_notification(
                                                &conn_notif_cfg,
                                                &conn_events,
                                                "turnFinished",
                                                format!("Agent finished · {}", updated.title),
                                                format!("Stop reason: {:?}", resp.stop_reason),
                                                Some(conn_sid.clone()),
                                                None,
                                            );
                                        } else {
                                            // Drop any stale DrainQueue wakeups queued prior to cancel
                                            while let Ok(pending) = cmd_rx.try_recv() {
                                                if matches!(pending, SessionCommand::Stop) {
                                                    break 'cmd_loop;
                                                }
                                            }
                                        }
                                        break;
                                    }
                                    Err(err) => {
                                        let err_msg = err.to_string();
                                        let err_item = TimelineItem::Error {
                                            message: err_msg.clone(),
                                            ts_ms: ts,
                                        };
                                        let updated = {
                                            let mut st = conn_state.lock().await;
                                            st.turn_active = false;
                                            st.active_message_id = None;
                                            st.active_thought_id = None;
                                            st.timeline.push(err_item.clone());
                                            st.summary.status = SessionStatus::Error;
                                            st.summary.last_error = Some(err_msg.clone());
                                            st.summary.queued_prompts = st.prompt_queue.len();
                                            st.summary.updated_at_ms = ts;
                                            let _ = conn_store
                                                .replace_acp_timeline(&conn_sid, &st.timeline);
                                            st.summary.clone()
                                        };
                                        let _ = conn_store.update_session_runtime_state(
                                            &conn_sid,
                                            "error",
                                            true,
                                            None,
                                            Some(&err_msg),
                                            ts,
                                        );
                                        let _ = conn_events.send(DaemonEvent::TimelineItem {
                                            session_id: conn_sid.clone(),
                                            item: err_item,
                                        });
                                        let _ = conn_events.send(DaemonEvent::SessionUpdated {
                                            session: updated,
                                        });
                                        // Keep remaining queued prompts paused until user resumes
                                        while let Ok(pending) = cmd_rx.try_recv() {
                                            if matches!(pending, SessionCommand::Stop) {
                                                break 'cmd_loop;
                                            }
                                        }
                                        break;
                                    }
                                }
                            }
                        }
                    }
                }
            }

            Ok(())
        })
        .await;

    match result {
        Ok(()) => {
            let ts = now_ms();
            let mut st = state.lock().await;
            st.summary.status = SessionStatus::Exited;
            st.summary.updated_at_ms = ts;
            let _ = store.update_session_runtime_state(&session_id, "exited", false, None, None, ts);
            let _ = events.send(DaemonEvent::SessionUpdated {
                session: st.summary.clone(),
            });
        }
        Err(err) => {
            error!(session = %session_id, %err, "ACP session terminated with error");
            mark_error(&session_id, &state, &store, &events, err.to_string()).await;
        }
    }
}

async fn mark_error(
    session_id: &str,
    state: &Arc<Mutex<SessionState>>,
    store: &Store,
    events: &broadcast::Sender<DaemonEvent>,
    message: String,
) {
    let ts = now_ms();
    let err_item = TimelineItem::Error {
        message: message.clone(),
        ts_ms: ts,
    };
    let updated = {
        let mut st = state.lock().await;
        st.timeline.push(err_item.clone());
        st.summary.status = SessionStatus::Error;
        st.summary.last_error = Some(message.clone());
        st.summary.updated_at_ms = ts;
        st.summary.clone()
    };
    let _ = store.append_acp_event(session_id, &err_item, ts);
    let _ = store.update_session_runtime_state(session_id, "error", false, None, Some(&message), ts);
    let _ = events.send(DaemonEvent::TimelineItem {
        session_id: session_id.to_string(),
        item: err_item,
    });
    let _ = events.send(DaemonEvent::SessionUpdated { session: updated });
}

fn extract_text(block: &ContentBlock) -> Option<String> {
    match block {
        ContentBlock::Text(t) => Some(t.text.clone()),
        _ => serde_json::to_string(block).ok(),
    }
}

fn add_opt_u64(slot: &mut Option<u64>, delta: Option<u64>) {
    if let Some(d) = delta {
        *slot = Some(slot.unwrap_or(0).saturating_add(d));
    }
}

fn read_u64_keys(map: &serde_json::Map<String, serde_json::Value>, keys: &[&str]) -> Option<u64> {
    keys.iter().find_map(|k| map.get(*k).and_then(|v| v.as_u64()))
}

fn apply_meta_usage(
    target: &mut SessionUsage,
    meta: Option<&Meta>,
    accumulate_tokens: bool,
) -> bool {
    let Some(meta_map) = meta else {
        return false;
    };
    let obj = meta_map
        .get("usage")
        .and_then(|v| v.as_object())
        .unwrap_or(meta_map);

    let mut changed = false;

    if let Some(v) = read_u64_keys(obj, &["contextUsed", "context_used"]) {
        target.context_used = Some(v);
        changed = true;
    }
    if let Some(v) = read_u64_keys(obj, &["contextSize", "context_size", "contextWindow", "context_window"]) {
        target.context_size = Some(v);
        changed = true;
    }

    let apply_tok = |slot: &mut Option<u64>, val: Option<u64>, changed: &mut bool| {
        if let Some(v) = val {
            if accumulate_tokens {
                *slot = Some(slot.unwrap_or(0).saturating_add(v));
            } else {
                *slot = Some(v);
            }
            *changed = true;
        }
    };

    apply_tok(
        &mut target.total_tokens,
        read_u64_keys(obj, &["totalTokens", "total_tokens"]),
        &mut changed,
    );
    apply_tok(
        &mut target.input_tokens,
        read_u64_keys(obj, &["inputTokens", "input_tokens", "promptTokens", "prompt_tokens"]),
        &mut changed,
    );
    apply_tok(
        &mut target.output_tokens,
        read_u64_keys(obj, &["outputTokens", "output_tokens", "completionTokens", "completion_tokens"]),
        &mut changed,
    );
    apply_tok(
        &mut target.thought_tokens,
        read_u64_keys(obj, &["thoughtTokens", "thought_tokens", "reasoningTokens", "reasoning_tokens"]),
        &mut changed,
    );
    apply_tok(
        &mut target.cached_read_tokens,
        read_u64_keys(
            obj,
            &[
                "cachedReadTokens",
                "cached_read_tokens",
                "cacheReadTokens",
                "cache_read_tokens",
                "cacheReadInputTokens",
                "cache_read_input_tokens",
            ],
        ),
        &mut changed,
    );
    apply_tok(
        &mut target.cached_write_tokens,
        read_u64_keys(
            obj,
            &[
                "cachedWriteTokens",
                "cached_write_tokens",
                "cacheWriteTokens",
                "cache_write_tokens",
                "cacheCreationInputTokens",
                "cache_creation_input_tokens",
            ],
        ),
        &mut changed,
    );

    changed
}

fn merge_usage_update(slot: &mut Option<SessionUsage>, upd: &UsageUpdate) {
    let target = slot.get_or_insert_with(SessionUsage::default);
    target.context_used = Some(upd.used);
    target.context_size = Some(upd.size);
    if let Some(ref cost) = upd.cost {
        target.cost_amount = Some(cost.amount);
        target.cost_currency = Some(cost.currency.clone());
    }
    apply_meta_usage(target, upd.meta.as_ref(), false);
}

fn merge_turn_usage(
    slot: &mut Option<SessionUsage>,
    usage: Option<&AcpUsage>,
    meta: Option<&Meta>,
) -> bool {
    let mut changed = false;
    if let Some(u) = usage {
        let target = slot.get_or_insert_with(SessionUsage::default);
        add_opt_u64(&mut target.total_tokens, Some(u.total_tokens));
        add_opt_u64(&mut target.input_tokens, Some(u.input_tokens));
        add_opt_u64(&mut target.output_tokens, Some(u.output_tokens));
        add_opt_u64(&mut target.thought_tokens, u.thought_tokens);
        add_opt_u64(&mut target.cached_read_tokens, u.cached_read_tokens);
        add_opt_u64(&mut target.cached_write_tokens, u.cached_write_tokens);
        apply_meta_usage(target, u.meta.as_ref(), false);
        changed = true;
    } else if let Some(m) = meta {
        let mut candidate = slot.clone().unwrap_or_default();
        if apply_meta_usage(&mut candidate, Some(m), true) {
            *slot = Some(candidate);
            changed = true;
        }
    }
    changed
}

async fn handle_session_update(
    session_id: &str,
    update: SessionUpdate,
    state: &Arc<Mutex<SessionState>>,
    store: &Store,
    events: &broadcast::Sender<DaemonEvent>,
) {
    let ts = now_ms();
    match update {
        SessionUpdate::AgentMessageChunk(chunk) => {
            if let Some(delta) = extract_text(&chunk.content) {
                let msg_id = {
                    let mut st = state.lock().await;
                    st.active_thought_id = None;
                    if let Some(id) = st.active_message_id.clone() {
                        if let Some(TimelineItem::AgentMessage { text, .. }) =
                            st.timeline.iter_mut().rev().find(|i| {
                                matches!(i, TimelineItem::AgentMessage { id: mid, .. } if *mid == id)
                            })
                        {
                            text.push_str(&delta);
                        }
                        id
                    } else {
                        let id = Uuid::new_v4().to_string();
                        st.active_message_id = Some(id.clone());
                        st.timeline.push(TimelineItem::AgentMessage {
                            id: id.clone(),
                            text: delta.clone(),
                            ts_ms: ts,
                        });
                        id
                    }
                };
                let _ = events.send(DaemonEvent::MessageDelta {
                    session_id: session_id.to_string(),
                    message_id: msg_id,
                    kind: DeltaKind::AgentMessage,
                    delta,
                    ts_ms: ts,
                });
            }
        }
        SessionUpdate::AgentThoughtChunk(chunk) => {
            if let Some(delta) = extract_text(&chunk.content) {
                let thought_id = {
                    let mut st = state.lock().await;
                    st.active_message_id = None;
                    if let Some(id) = st.active_thought_id.clone() {
                        if let Some(TimelineItem::AgentThought { text, .. }) =
                            st.timeline.iter_mut().rev().find(|i| {
                                matches!(i, TimelineItem::AgentThought { id: tid, .. } if *tid == id)
                            })
                        {
                            text.push_str(&delta);
                        }
                        id
                    } else {
                        let id = Uuid::new_v4().to_string();
                        st.active_thought_id = Some(id.clone());
                        st.timeline.push(TimelineItem::AgentThought {
                            id: id.clone(),
                            text: delta.clone(),
                            ts_ms: ts,
                        });
                        id
                    }
                };
                let _ = events.send(DaemonEvent::MessageDelta {
                    session_id: session_id.to_string(),
                    message_id: thought_id,
                    kind: DeltaKind::AgentThought,
                    delta,
                    ts_ms: ts,
                });
            }
        }
        SessionUpdate::ToolCall(tc) => {
            let item = TimelineItem::ToolCall {
                tool_call_id: tc.tool_call_id.0.to_string(),
                title: tc.title,
                kind: format!("{:?}", tc.kind).to_lowercase(),
                status: format!("{:?}", tc.status).to_lowercase(),
                raw_input: tc.raw_input,
                raw_output: tc.raw_output,
                ts_ms: ts,
            };
            {
                let mut st = state.lock().await;
                st.active_message_id = None;
                st.active_thought_id = None;
                st.timeline.push(item.clone());
            }
            let _ = events.send(DaemonEvent::TimelineItem {
                session_id: session_id.to_string(),
                item,
            });
        }
        SessionUpdate::ToolCallUpdate(upd) => {
            let tc_id = upd.tool_call_id.0.to_string();
            let updated_item = {
                let mut st = state.lock().await;
                st.active_message_id = None;
                st.active_thought_id = None;
                if let Some(existing) = st.timeline.iter_mut().rev().find(|i| {
                    matches!(i, TimelineItem::ToolCall { tool_call_id, .. } if *tool_call_id == tc_id)
                }) {
                    if let TimelineItem::ToolCall {
                        title,
                        kind,
                        status,
                        raw_input,
                        raw_output,
                        ..
                    } = existing
                    {
                        if let Some(t) = upd.fields.title {
                            *title = t;
                        }
                        if let Some(k) = upd.fields.kind {
                            *kind = format!("{k:?}").to_lowercase();
                        }
                        if let Some(s) = upd.fields.status {
                            *status = format!("{s:?}").to_lowercase();
                        }
                        if let Some(inp) = upd.fields.raw_input {
                            *raw_input = Some(inp);
                        }
                        if let Some(out) = upd.fields.raw_output {
                            *raw_output = Some(out);
                        }
                    }
                    existing.clone()
                } else {
                    let item = TimelineItem::ToolCall {
                        tool_call_id: tc_id,
                        title: upd.fields.title.unwrap_or_else(|| "Tool call".into()),
                        kind: upd
                            .fields
                            .kind
                            .map(|k| format!("{k:?}").to_lowercase())
                            .unwrap_or_else(|| "other".into()),
                        status: upd
                            .fields
                            .status
                            .map(|s| format!("{s:?}").to_lowercase())
                            .unwrap_or_else(|| "in_progress".into()),
                        raw_input: upd.fields.raw_input,
                        raw_output: upd.fields.raw_output,
                        ts_ms: ts,
                    };
                    st.timeline.push(item.clone());
                    item
                }
            };
            let _ = events.send(DaemonEvent::TimelineItem {
                session_id: session_id.to_string(),
                item: updated_item,
            });
        }
        SessionUpdate::UsageUpdate(upd) => {
            let (updated, usage_snapshot) = {
                let mut st = state.lock().await;
                merge_usage_update(&mut st.summary.usage, &upd);
                st.summary.updated_at_ms = ts;
                (st.summary.clone(), st.summary.usage.clone())
            };
            if let Some(ref usage) = usage_snapshot {
                let _ = store.update_session_usage(session_id, usage, ts);
            }
            let _ = events.send(DaemonEvent::SessionUpdated { session: updated });
        }
        SessionUpdate::ConfigOptionUpdate(upd) => {
            let opts = convert_acp_config_options(&upd.config_options);
            let (updated, model_snap, effort_snap) = {
                let mut st = state.lock().await;
                apply_config_options_to_summary(&mut st.summary, opts);
                st.summary.updated_at_ms = ts;
                (
                    st.summary.clone(),
                    st.summary.model.clone(),
                    st.summary.effort.clone(),
                )
            };
            let _ = store.update_session_model_and_effort(
                session_id,
                model_snap.as_deref(),
                effort_snap.as_deref(),
                ts,
            );
            let _ = events.send(DaemonEvent::SessionUpdated { session: updated });
        }
        _ => {}
    }
}

fn config_category_str(cat: &SessionConfigOptionCategory) -> String {
    match cat {
        SessionConfigOptionCategory::Mode => "mode".into(),
        SessionConfigOptionCategory::Model => "model".into(),
        SessionConfigOptionCategory::ModelConfig => "model_config".into(),
        SessionConfigOptionCategory::ThoughtLevel => "thought_level".into(),
        SessionConfigOptionCategory::Other(s) => s.clone(),
        other => format!("{other:?}").to_lowercase(),
    }
}

fn convert_acp_config_options(opts: &[AcpConfigOption]) -> Vec<SessionConfigOptionInfo> {
    let mut out = Vec::new();
    for opt in opts {
        let SessionConfigKind::Select(sel) = &opt.kind else {
            continue;
        };
        let mut choices = Vec::new();
        match &sel.options {
            SessionConfigSelectOptions::Ungrouped(items) => {
                for item in items {
                    choices.push(SessionConfigChoice {
                        value: item.value.0.to_string(),
                        name: item.name.clone(),
                        description: item.description.clone(),
                        group: None,
                    });
                }
            }
            SessionConfigSelectOptions::Grouped(groups) => {
                for grp in groups {
                    for item in &grp.options {
                        choices.push(SessionConfigChoice {
                            value: item.value.0.to_string(),
                            name: item.name.clone(),
                            description: item.description.clone(),
                            group: Some(grp.name.clone()),
                        });
                    }
                }
            }
            _ => {}
        }
        out.push(SessionConfigOptionInfo {
            id: opt.id.0.to_string(),
            name: opt.name.clone(),
            description: opt.description.clone(),
            category: opt.category.as_ref().map(config_category_str),
            current_value: sel.current_value.0.to_string(),
            options: choices,
        });
    }
    out
}

fn is_config_category(opt: &SessionConfigOptionInfo, target: &str) -> bool {
    opt.category
        .as_deref()
        .is_some_and(|c| c.eq_ignore_ascii_case(target))
        || opt.id.eq_ignore_ascii_case(target)
}

fn selected_choice_label(opt: &SessionConfigOptionInfo) -> String {
    opt.options
        .iter()
        .find(|c| c.value == opt.current_value)
        .map(|c| c.name.clone())
        .unwrap_or_else(|| opt.current_value.clone())
}

fn find_matching_config_value(
    opts: &[SessionConfigOptionInfo],
    category: &str,
    requested: &str,
) -> Option<(String, String)> {
    let req_trimmed = requested.trim();
    if req_trimmed.is_empty() {
        return None;
    }
    let opt = opts.iter().find(|o| is_config_category(o, category))?;
    let matched = opt.options.iter().find(|c| {
        c.value.eq_ignore_ascii_case(req_trimmed) || c.name.eq_ignore_ascii_case(req_trimmed)
    })?;
    if matched.value == opt.current_value {
        return None;
    }
    Some((opt.id.clone(), matched.value.clone()))
}

fn apply_config_options_to_summary(
    summary: &mut SessionSummary,
    opts: Vec<SessionConfigOptionInfo>,
) {
    if let Some(model_opt) = opts.iter().find(|o| is_config_category(o, "model")) {
        summary.model = Some(selected_choice_label(model_opt));
    }
    if let Some(effort_opt) = opts.iter().find(|o| is_config_category(o, "thought_level")) {
        summary.effort = Some(selected_choice_label(effort_opt));
    }
    summary.config_options = opts;
}

#[allow(clippy::too_many_arguments)]
async fn execute_set_config_option(
    cx: &ConnectionTo<Agent>,
    native_sid: &agent_client_protocol::v1::schema::SessionId,
    session_id: &str,
    config_id: String,
    value: String,
    state: &Arc<Mutex<SessionState>>,
    store: &Store,
    events: &broadcast::Sender<DaemonEvent>,
) -> Result<SessionSummary> {
    let resp = cx
        .send_request(AcpSetConfigOptionRequest::new(
            native_sid.clone(),
            config_id,
            value.as_str(),
        ))
        .block_task()
        .await
        .map_err(|err| anyhow!("failed to set session config option: {err}"))?;

    let opts = convert_acp_config_options(&resp.config_options);
    let ts = now_ms();
    let (updated, model_snap, effort_snap) = {
        let mut st = state.lock().await;
        apply_config_options_to_summary(&mut st.summary, opts);
        st.summary.updated_at_ms = ts;
        (
            st.summary.clone(),
            st.summary.model.clone(),
            st.summary.effort.clone(),
        )
    };
    let _ = store.update_session_model_and_effort(
        session_id,
        model_snap.as_deref(),
        effort_snap.as_deref(),
        ts,
    );
    let _ = events.send(DaemonEvent::SessionUpdated {
        session: updated.clone(),
    });
    Ok(updated)
}

#[cfg(test)]
mod tests {
    use super::*;
    use agent_client_protocol::v1::schema::Cost;

    #[test]
    fn merges_acp_usage_update_and_turn_tokens() {
        let mut slot: Option<SessionUsage> = None;

        let upd = UsageUpdate::new(48_000, 200_000).cost(Cost::new(0.042, "USD"));
        merge_usage_update(&mut slot, &upd);
        let u = slot.as_ref().unwrap();
        assert_eq!(u.context_used, Some(48_000));
        assert_eq!(u.context_size, Some(200_000));
        assert_eq!(u.cost_amount, Some(0.042));
        assert_eq!(u.cost_currency.as_deref(), Some("USD"));

        let turn1 = AcpUsage::new(15_000, 12_000, 3_000)
            .cached_read_tokens(8_000)
            .cached_write_tokens(1_500)
            .thought_tokens(500);
        assert!(merge_turn_usage(&mut slot, Some(&turn1), None));

        let turn2 = AcpUsage::new(10_000, 8_000, 2_000)
            .cached_read_tokens(6_000)
            .thought_tokens(300);
        assert!(merge_turn_usage(&mut slot, Some(&turn2), None));

        let u = slot.as_ref().unwrap();
        assert_eq!(u.total_tokens, Some(25_000));
        assert_eq!(u.input_tokens, Some(20_000));
        assert_eq!(u.output_tokens, Some(5_000));
        assert_eq!(u.cached_read_tokens, Some(14_000));
        assert_eq!(u.cached_write_tokens, Some(1_500));
        assert_eq!(u.thought_tokens, Some(800));
        // Context update replaces rather than accumulates
        let upd2 = UsageUpdate::new(62_000, 200_000);
        merge_usage_update(&mut slot, &upd2);
        assert_eq!(slot.as_ref().unwrap().context_used, Some(62_000));
    }

    #[test]
    fn converts_and_applies_acp_config_options() {
        use agent_client_protocol::v1::schema::{
            SessionConfigSelect, SessionConfigSelectGroup, SessionConfigSelectOption,
        };

        let model_opt = AcpConfigOption::new(
            "model",
            "Model",
            SessionConfigKind::Select(SessionConfigSelect::new(
                "gemini-4-neon",
                vec![
                    SessionConfigSelectOption::new("gemini-4-neon", "Gemini 4 Neon"),
                    SessionConfigSelectOption::new("claude-opus-5-5", "Claude Opus 5.5"),
                ],
            )),
        )
        .category(SessionConfigOptionCategory::Model);

        let grouped_effort = AcpConfigOption::new(
            "thought_level",
            "Thinking Level",
            SessionConfigKind::Select(SessionConfigSelect::new(
                "high",
                vec![SessionConfigSelectGroup::new(
                    "reasoning",
                    "Reasoning",
                    vec![
                        SessionConfigSelectOption::new("low", "Low"),
                        SessionConfigSelectOption::new("high", "High"),
                    ],
                )],
            )),
        )
        .category(SessionConfigOptionCategory::ThoughtLevel);

        let converted = convert_acp_config_options(&[model_opt, grouped_effort]);
        assert_eq!(converted.len(), 2);
        assert_eq!(converted[0].category.as_deref(), Some("model"));
        assert_eq!(converted[0].options.len(), 2);
        assert_eq!(converted[1].options[1].group.as_deref(), Some("Reasoning"));

        assert_eq!(
            find_matching_config_value(&converted, "model", "Claude Opus 5.5"),
            Some(("model".to_string(), "claude-opus-5-5".to_string()))
        );
        assert_eq!(
            find_matching_config_value(&converted, "model", "gemini-4-neon"),
            None
        );

        let mut summary = SessionSummary {
            id: "s1".into(),
            agent: AgentKind::Agy,
            runtime_kind: RuntimeKind::Acp,
            cwd: "/tmp".into(),
            title: "Test".into(),
            status: SessionStatus::Idle,
            paused: false,
            permission_mode: PermissionMode::Ask,
            model: None,
            effort: None,
            native_session_id: None,
            terminal_id: None,
            worktree_path: None,
            worktree_branch: None,
            eval_cost_usd: 0.0,
            eval_count: 0,
            created_at_ms: 0,
            updated_at_ms: 0,
            last_error: None,
            pending_approvals: 0,
            queued_prompts: 0,
            usage: None,
            config_options: Vec::new(),
        };
        apply_config_options_to_summary(&mut summary, converted);
        assert_eq!(summary.model.as_deref(), Some("Gemini 4 Neon"));
        assert_eq!(summary.effort.as_deref(), Some("High"));
        assert_eq!(summary.config_options.len(), 2);
    }
}
