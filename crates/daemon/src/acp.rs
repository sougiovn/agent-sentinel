use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use agent_client_protocol::schema::ProtocolVersion;
use agent_client_protocol::v1::ConnectionTo;
use agent_client_protocol::v1::schema::{
    CancelNotification, ContentBlock, InitializeRequest, NewSessionRequest, PromptRequest,
    RequestPermissionOutcome, RequestPermissionRequest, RequestPermissionResponse,
    SelectedPermissionOutcome, SessionNotification, SessionUpdate, TextContent,
};
use agent_client_protocol::{AcpAgent, Agent};
use anyhow::{Result, anyhow};
use async_trait::async_trait;
use sentinel_protocol::{
    AgentAvailability, AgentKind, DaemonEvent, DeltaKind, PendingApproval, PermissionOptionDto,
    RuntimeKind, SessionDetail, SessionStatus, SessionSummary, TimelineItem,
};
use tokio::sync::{Mutex, RwLock, broadcast, mpsc, oneshot};
use tracing::{error, info, warn};
use uuid::Uuid;

use crate::traits::AgentRuntime;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn agent_command(agent: AgentKind) -> Vec<String> {
    match agent {
        AgentKind::Agy => vec!["agy".into(), "acp".into()],
        AgentKind::Opencode => vec!["opencode".into(), "acp".into()],
        AgentKind::Codex => vec!["codex-acp".into()],
        AgentKind::Claude => vec!["claude-agent-acp".into()],
    }
}

pub fn detect_available_agents() -> Vec<AgentAvailability> {
    let path_var = std::env::var_os("PATH").unwrap_or_default();
    let paths: Vec<PathBuf> = std::env::split_paths(&path_var).collect();

    [
        AgentKind::Agy,
        AgentKind::Opencode,
        AgentKind::Codex,
        AgentKind::Claude,
    ]
    .into_iter()
    .map(|agent| {
        let cmd = agent_command(agent);
        let bin = &cmd[0];
        let available = paths.iter().any(|dir| {
            let candidate = dir.join(bin);
            candidate.is_file()
        });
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
    Prompt(String),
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
    active_message_id: Option<String>,
    active_thought_id: Option<String>,
}

struct ManagedSession {
    state: Arc<Mutex<SessionState>>,
    cmd_tx: mpsc::UnboundedSender<SessionCommand>,
}

/// Default `AgentRuntime` implementation speaking ACP (JSON-RPC 2.0 over stdio).
pub struct AcpRuntimeManager {
    sessions: Arc<RwLock<HashMap<String, ManagedSession>>>,
    daemon_events: broadcast::Sender<DaemonEvent>,
}

impl AcpRuntimeManager {
    pub fn new(daemon_events: broadcast::Sender<DaemonEvent>) -> Self {
        Self {
            sessions: Arc::new(RwLock::new(HashMap::new())),
            daemon_events,
        }
    }
}

#[async_trait]
impl AgentRuntime for AcpRuntimeManager {
    async fn create_session(
        &self,
        agent: AgentKind,
        cwd: String,
        title: Option<String>,
    ) -> Result<SessionSummary> {
        let id = Uuid::new_v4().to_string();
        let now = now_ms();
        let default_title = title.unwrap_or_else(|| {
            let dir_name = PathBuf::from(&cwd)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(&cwd)
                .to_string();
            format!("{} · {dir_name}", agent.display_name())
        });

        let summary = SessionSummary {
            id: id.clone(),
            agent,
            runtime_kind: RuntimeKind::Acp,
            cwd: cwd.clone(),
            title: default_title,
            status: SessionStatus::Starting,
            native_session_id: None,
            terminal_id: None,
            created_at_ms: now,
            updated_at_ms: now,
            last_error: None,
            pending_approvals: 0,
        };

        let state = Arc::new(Mutex::new(SessionState {
            summary: summary.clone(),
            timeline: Vec::new(),
            approvals: HashMap::new(),
            active_message_id: None,
            active_thought_id: None,
        }));

        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();

        {
            let mut map = self.sessions.write().await;
            map.insert(
                id.clone(),
                ManagedSession {
                    state: Arc::clone(&state),
                    cmd_tx,
                },
            );
        }

        let _ = self.daemon_events.send(DaemonEvent::SessionUpdated {
            session: summary.clone(),
        });

        let events = self.daemon_events.clone();
        let session_id = id.clone();
        tokio::spawn(async move {
            run_acp_session(session_id, agent, cwd, state, cmd_rx, events).await;
        });

        Ok(summary)
    }

    async fn list_sessions(&self) -> Vec<SessionSummary> {
        let map = self.sessions.read().await;
        let mut out = Vec::with_capacity(map.len());
        for s in map.values() {
            let st = s.state.lock().await;
            out.push(st.summary.clone());
        }
        out.sort_by_key(|s| s.created_at_ms);
        out
    }

    async fn get_session(&self, id: &str) -> Option<SessionDetail> {
        let state_arc = {
            let map = self.sessions.read().await;
            map.get(id).map(|s| Arc::clone(&s.state))
        }?;
        let st = state_arc.lock().await;
        let mut approvals: Vec<PendingApproval> = st
            .approvals
            .values()
            .map(|slot| slot.approval.clone())
            .collect();
        approvals.sort_by_key(|a| a.created_at_ms);
        Some(SessionDetail {
            session: st.summary.clone(),
            timeline: st.timeline.clone(),
            approvals,
        })
    }

    async fn send_prompt(&self, id: &str, text: String) -> Result<()> {
        let tx = {
            let map = self.sessions.read().await;
            map.get(id)
                .map(|s| s.cmd_tx.clone())
                .ok_or_else(|| anyhow!("session not found: {id}"))?
        };
        tx.send(SessionCommand::Prompt(text))
            .map_err(|_| anyhow!("session worker is no longer running"))
    }

    async fn cancel_turn(&self, id: &str) -> Result<()> {
        let tx = {
            let map = self.sessions.read().await;
            map.get(id)
                .map(|s| s.cmd_tx.clone())
                .ok_or_else(|| anyhow!("session not found: {id}"))?
        };
        tx.send(SessionCommand::Cancel)
            .map_err(|_| anyhow!("session worker is no longer running"))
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
            st.summary.updated_at_ms = now_ms();
            (slot.responder_tx, st.summary.clone())
        };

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
        if let Some(session) = removed {
            let _ = session.cmd_tx.send(SessionCommand::Stop);
            let _ = self.daemon_events.send(DaemonEvent::SessionRemoved {
                session_id: id.to_string(),
            });
            Ok(true)
        } else {
            Ok(false)
        }
    }
}

async fn run_acp_session(
    session_id: String,
    agent_kind: AgentKind,
    cwd: String,
    state: Arc<Mutex<SessionState>>,
    mut cmd_rx: mpsc::UnboundedReceiver<SessionCommand>,
    events: broadcast::Sender<DaemonEvent>,
) {
    let args = agent_command(agent_kind);
    info!(session = %session_id, cmd = ?args, %cwd, "starting ACP agent process");

    let acp_agent = match AcpAgent::from_args(args) {
        Ok(a) => a,
        Err(err) => {
            mark_error(&session_id, &state, &events, format!("failed to build ACP command: {err}")).await;
            return;
        }
    };

    let notif_state = Arc::clone(&state);
    let notif_events = events.clone();
    let notif_sid = session_id.clone();

    let perm_state = Arc::clone(&state);
    let perm_events = events.clone();
    let perm_sid = session_id.clone();

    let conn_state = Arc::clone(&state);
    let conn_events = events.clone();
    let conn_sid = session_id.clone();
    let conn_cwd = cwd.clone();

    let result = agent_client_protocol::Client
        .v1()
        .name("agent-sentinel")
        .on_receive_notification(
            async move |notification: SessionNotification, _cx| {
                handle_session_update(&notif_sid, notification.update, &notif_state, &notif_events)
                    .await;
                Ok(())
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .on_receive_request(
            async move |request: RequestPermissionRequest, responder, _cx| {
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

                let _ = perm_events.send(DaemonEvent::TimelineItem {
                    session_id: perm_sid.clone(),
                    item: timeline_item,
                });
                let _ = perm_events.send(DaemonEvent::ApprovalRequested { approval });
                let _ = perm_events.send(DaemonEvent::SessionUpdated {
                    session: updated_summary,
                });

                // Wait for user approval in a spawned task so we never block the ACP message loop.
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
            info!(session = %conn_sid, agent_info = ?init.agent_info, "ACP initialized");

            let new_sess = cx
                .send_request(NewSessionRequest::new(PathBuf::from(&conn_cwd)))
                .block_task()
                .await?;
            let native_sid = new_sess.session_id;
            info!(session = %conn_sid, native = %native_sid.0, "ACP session created");

            {
                let mut st = conn_state.lock().await;
                st.summary.native_session_id = Some(native_sid.0.to_string());
                st.summary.status = SessionStatus::Idle;
                st.summary.updated_at_ms = now_ms();
                let _ = conn_events.send(DaemonEvent::SessionUpdated {
                    session: st.summary.clone(),
                });
            }

            // Main command loop: drive turns while still handling Cancel/Stop cleanly.
            while let Some(cmd) = cmd_rx.recv().await {
                match cmd {
                    SessionCommand::Stop => break,
                    SessionCommand::Cancel => {
                        let _ = cx.send_notification(CancelNotification::new(native_sid.clone()));
                    }
                    SessionCommand::Prompt(text) => {
                        let ts = now_ms();
                        let user_item = TimelineItem::UserMessage {
                            id: Uuid::new_v4().to_string(),
                            text: text.clone(),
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
                        let _ = conn_events.send(DaemonEvent::TimelineItem {
                            session_id: conn_sid.clone(),
                            item: user_item,
                        });
                        let _ = conn_events.send(DaemonEvent::SessionUpdated {
                            session: updated_summary,
                        });

                        let prompt_fut = cx
                            .send_request(PromptRequest::new(
                                native_sid.clone(),
                                vec![ContentBlock::Text(TextContent::new(text))],
                            ))
                            .block_task();
                        tokio::pin!(prompt_fut);

                        let mut should_stop = false;
                        let prompt_res = loop {
                            tokio::select! {
                                res = &mut prompt_fut => break Some(res),
                                maybe_cmd = cmd_rx.recv() => {
                                    match maybe_cmd {
                                        Some(SessionCommand::Cancel) => {
                                            let _ = cx.send_notification(CancelNotification::new(native_sid.clone()));
                                        }
                                        Some(SessionCommand::Stop) | None => {
                                            let _ = cx.send_notification(CancelNotification::new(native_sid.clone()));
                                            should_stop = true;
                                            break None;
                                        }
                                        Some(SessionCommand::Prompt(_)) => {
                                            warn!(session = %conn_sid, "ignored concurrent prompt while turn is active");
                                        }
                                    }
                                }
                            }
                        };

                        if should_stop {
                            break;
                        }

                        if let Some(res) = prompt_res {
                            let ts = now_ms();
                            match res {
                                Ok(resp) => {
                                    let done_item = TimelineItem::TurnFinished {
                                        stop_reason: format!("{:?}", resp.stop_reason),
                                        ts_ms: ts,
                                    };
                                    let updated = {
                                        let mut st = conn_state.lock().await;
                                        st.active_message_id = None;
                                        st.active_thought_id = None;
                                        st.timeline.push(done_item.clone());
                                        st.summary.status = SessionStatus::Idle;
                                        st.summary.updated_at_ms = ts;
                                        st.summary.clone()
                                    };
                                    let _ = conn_events.send(DaemonEvent::TimelineItem {
                                        session_id: conn_sid.clone(),
                                        item: done_item,
                                    });
                                    let _ = conn_events.send(DaemonEvent::SessionUpdated {
                                        session: updated,
                                    });
                                }
                                Err(err) => {
                                    let err_msg = err.to_string();
                                    let err_item = TimelineItem::Error {
                                        message: err_msg.clone(),
                                        ts_ms: ts,
                                    };
                                    let updated = {
                                        let mut st = conn_state.lock().await;
                                        st.active_message_id = None;
                                        st.active_thought_id = None;
                                        st.timeline.push(err_item.clone());
                                        st.summary.status = SessionStatus::Error;
                                        st.summary.last_error = Some(err_msg);
                                        st.summary.updated_at_ms = ts;
                                        st.summary.clone()
                                    };
                                    let _ = conn_events.send(DaemonEvent::TimelineItem {
                                        session_id: conn_sid.clone(),
                                        item: err_item,
                                    });
                                    let _ = conn_events.send(DaemonEvent::SessionUpdated {
                                        session: updated,
                                    });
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
            let mut st = state.lock().await;
            st.summary.status = SessionStatus::Exited;
            st.summary.updated_at_ms = now_ms();
            let _ = events.send(DaemonEvent::SessionUpdated {
                session: st.summary.clone(),
            });
        }
        Err(err) => {
            error!(session = %session_id, %err, "ACP session terminated with error");
            mark_error(&session_id, &state, &events, err.to_string()).await;
        }
    }
}

async fn mark_error(
    session_id: &str,
    state: &Arc<Mutex<SessionState>>,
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
        st.summary.last_error = Some(message);
        st.summary.updated_at_ms = ts;
        st.summary.clone()
    };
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

async fn handle_session_update(
    session_id: &str,
    update: SessionUpdate,
    state: &Arc<Mutex<SessionState>>,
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
        _ => {}
    }
}
