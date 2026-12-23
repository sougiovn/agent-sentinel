use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use agent_client_protocol::schema::{MaybeUndefined, ProtocolVersion};
use agent_client_protocol::v1::ConnectionTo;
use agent_client_protocol::v1::schema::{
    AvailableCommand, AvailableCommandInput, CancelNotification, ClientCapabilities, ContentBlock,
    CreateElicitationRequest, CreateElicitationResponse, ElicitationAcceptAction,
    ElicitationAction as AcpElicitationAction, ElicitationCapabilities, ElicitationContentValue,
    ElicitationFormCapabilities, ElicitationMode, ElicitationSchema, ElicitationScope,
    ImageContent, InitializeRequest, ListSessionsRequest, LoadSessionRequest, Meta,
    NewSessionRequest, PromptRequest, RequestPermissionOutcome, RequestPermissionRequest,
    RequestPermissionResponse, SelectedPermissionOutcome, SessionConfigKind,
    SessionConfigOption as AcpConfigOption, SessionConfigOptionCategory,
    SessionConfigSelectOptions, SessionId as AcpSessionId, SessionInfo as AcpSessionInfo,
    SessionNotification, SessionUpdate, SetSessionConfigOptionRequest as AcpSetConfigOptionRequest,
    TextContent, Usage as AcpUsage, UsageUpdate,
};
use agent_client_protocol::{AcpAgent, Agent};
use anyhow::{Result, anyhow};
use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use leash_core::config::{LeashConfig, agent_pref};
use leash_core::db::Store;
use leash_core::timeline_cursor::{TimelinePageQuery, UNKNOWN_TIMELINE_CURSOR, slice_timeline, timeline_item_cursor};
use leash_core::worktrees::{Worktree, detect_added_worktree, list_worktrees};
use leash_protocol::{
    AgentAvailability, AgentCommandInfo, AgentCommandKind, AgentKind, DaemonEvent, DeltaKind,
    ElicitationAction, PendingApproval, PendingElicitation, PermissionOptionDto, ProjectOrigin,
    PromptFile, PromptImage, PromptSource, QueuedPrompt, RuntimeKind, SendPromptResult,
    SessionConfigChoice, SessionConfigOptionInfo, SessionDetail, SessionStatus, SessionSummary,
    SessionTodos, SessionUsage, TimelineItem, TitleSource, TodoStatus,
};
use tokio::sync::{Mutex, RwLock, broadcast, mpsc, oneshot};
use tracing::{error, info, warn};
use uuid::Uuid;

use crate::agent_skills;
use crate::catalog::{CatalogProber, ProbeResult};
use crate::notify::{emit_notification, session_route};
use crate::todos::{self, TodoState};
use crate::traits::{AgentRuntime, EvalPromptRequest, EvalPromptResponse, SessionTimelineQuery};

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

pub fn resolve_agent_command(agent: AgentKind, cfg: &LeashConfig) -> Vec<String> {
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
                vec![
                    "npx".into(),
                    "-y".into(),
                    "@agentclientprotocol/codex-acp".into(),
                ]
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

pub fn detect_available_agents(cfg: &LeashConfig) -> Vec<AgentAvailability> {
    [
        AgentKind::Agy,
        AgentKind::Claude,
        AgentKind::Codex,
        AgentKind::Opencode,
    ]
    .into_iter()
    .map(|agent| {
        let cmd = resolve_agent_command(agent, cfg);
        let available = match agent {
            AgentKind::Agy => find_on_path("agy"),
            AgentKind::Opencode => find_on_path("opencode"),
            AgentKind::Codex => {
                find_on_path("codex-acp") || (find_on_path("codex") && find_on_path("npx"))
            }
            AgentKind::Claude => {
                find_on_path("claude-agent-acp") || (find_on_path("claude") && find_on_path("npx"))
            }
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

struct ElicitationSlot {
    elicitation: PendingElicitation,
    responder_tx: Option<oneshot::Sender<ElicitationReply>>,
}

struct ElicitationReply {
    action: ElicitationAction,
    content: Option<serde_json::Value>,
}

struct SessionState {
    summary: SessionSummary,
    timeline: Vec<TimelineItem>,
    /// Timeline items already stored in `acp_events` (a prefix of `timeline`).
    persisted_len: usize,
    /// Cursors of stored items whose in-memory payload changed since the last sync.
    dirty_cursors: HashSet<String>,
    approvals: HashMap<String, ApprovalSlot>,
    elicitations: HashMap<String, ElicitationSlot>,
    prompt_queue: VecDeque<QueuedPrompt>,
    turn_active: bool,
    replaying_load: bool,
    active_message_id: Option<String>,
    active_thought_id: Option<String>,
    todos: TodoState,
    /// A user prompt armed the one-shot reminder for a list created during that turn.
    todo_nudge_allowed: bool,
    /// The agent created a todo list during the current turn.
    todo_created_this_turn: bool,
}

struct ManagedSession {
    state: Arc<Mutex<SessionState>>,
    cmd_tx: mpsc::UnboundedSender<SessionCommand>,
}

impl SessionState {
    /// Marks a stored item as changed in memory, so the next sync rewrites just that row.
    fn mark_dirty_cursor(&mut self, cursor: String) {
        self.dirty_cursors.insert(cursor);
    }
}

/// Persists what changed in the timeline since the last sync: new items are appended and
/// mutated items are updated in place. A failed write keeps the bookkeeping, so the next
/// checkpoint retries instead of dropping events.
fn persist_timeline(store: &Store, session_id: &str, st: &mut SessionState) {
    if st.persisted_len >= st.timeline.len() && st.dirty_cursors.is_empty() {
        return;
    }
    let updated: Vec<(String, String)> = st
        .dirty_cursors
        .iter()
        .filter_map(|cursor| {
            st.timeline
                .iter()
                .rev()
                .find(|item| timeline_item_cursor(item) == *cursor)
                .and_then(|item| serde_json::to_string(item).ok())
                .map(|payload| (cursor.clone(), payload))
        })
        .collect();
    let appended = &st.timeline[st.persisted_len..];
    match store.sync_acp_timeline(session_id, appended, &updated) {
        Ok(()) => {
            st.persisted_len = st.timeline.len();
            st.dirty_cursors.clear();
        }
        Err(err) => {
            tracing::warn!(session_id, error = %err, "failed to persist timeline increment");
        }
    }
}

#[derive(Clone)]
struct RoutedSession {
    leash_session_id: String,
    state: Arc<Mutex<SessionState>>,
}

struct PooledAcpAgent {
    cx: ConnectionTo<Agent>,
    supports_images: bool,
    supports_load_session: bool,
    supports_list_sessions: bool,
    routes: Arc<RwLock<HashMap<String, RoutedSession>>>,
    /// Commands that arrived before `session/new` returned and the route existed.
    pending_commands: Arc<Mutex<HashMap<String, Vec<AgentCommandInfo>>>>,
    /// Ephemeral notification sinks for throwaway ACP evaluation sessions.
    eval_routes: Arc<RwLock<HashMap<String, mpsc::UnboundedSender<SessionUpdate>>>>,
}

/// Multiplexes multiple ACP sessions (including multi-bot Room members) over one shared
/// child process per `(AgentKind, cmd_args)` pair, drastically cutting RAM for multi-bot rooms.
type AcpPoolKey = (AgentKind, Vec<String>);

struct AcpProcessPool {
    entries: Mutex<HashMap<AcpPoolKey, Arc<PooledAcpAgent>>>,
}

impl AcpProcessPool {
    fn new() -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
        }
    }

    async fn get_or_spawn(
        &self,
        agent: AgentKind,
        cmd_args: Vec<String>,
        store: Store,
        events: broadcast::Sender<DaemonEvent>,
    ) -> Result<Arc<PooledAcpAgent>> {
        let key = (agent, cmd_args.clone());
        let mut guard = self.entries.lock().await;
        if let Some(existing) = guard.get(&key)
            && existing.cx.termination().is_none()
        {
            return Ok(Arc::clone(existing));
        }

        info!(?agent, cmd = ?cmd_args, "spawning shared multiplexed ACP agent process");
        let acp_agent = AcpAgent::from_args(cmd_args)
            .map_err(|err| anyhow!("failed to build ACP command: {err}"))?;

        let routes: Arc<RwLock<HashMap<String, RoutedSession>>> =
            Arc::new(RwLock::new(HashMap::new()));
        let eval_routes: Arc<RwLock<HashMap<String, mpsc::UnboundedSender<SessionUpdate>>>> =
            Arc::new(RwLock::new(HashMap::new()));
        let notif_routes = Arc::clone(&routes);
        let notif_eval_routes = Arc::clone(&eval_routes);
        let notif_store = store.clone();
        let notif_events = events.clone();
        let pending_commands: Arc<Mutex<HashMap<String, Vec<AgentCommandInfo>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let notif_pending = Arc::clone(&pending_commands);

        let perm_routes = Arc::clone(&routes);
        let perm_store = store.clone();
        let perm_events = events.clone();

        let elicit_routes = Arc::clone(&routes);
        let elicit_store = store.clone();
        let elicit_events = events.clone();

        let init_routes = Arc::clone(&routes);
        let init_eval_routes = Arc::clone(&eval_routes);
        let (ready_tx, ready_rx) = oneshot::channel::<Result<Arc<PooledAcpAgent>>>();
        let ready_tx = Arc::new(Mutex::new(Some(ready_tx)));
        let ready_tx_err = Arc::clone(&ready_tx);

        tokio::spawn(async move {
            let res = agent_client_protocol::Client
                .v1()
                .name("leash")
                .on_receive_notification(
                    async move |notification: SessionNotification, _cx| {
                        let native_id = notification.session_id.0.as_ref();
                        let routed = notif_routes.read().await.get(native_id).cloned();
                        if let Some(target) = routed {
                            handle_session_update(
                                &target.leash_session_id,
                                notification.update,
                                &target.state,
                                &notif_store,
                                &notif_events,
                            )
                            .await;
                        } else if let Some(eval_tx) =
                            notif_eval_routes.read().await.get(native_id).cloned()
                        {
                            let _ = eval_tx.send(notification.update);
                        } else if let SessionUpdate::AvailableCommandsUpdate(upd) =
                            notification.update
                        {
                            // `session/new` responses and their follow-up notifications race:
                            // keep the first command list until the route exists.
                            notif_pending.lock().await.insert(
                                native_id.to_string(),
                                convert_available_commands(upd.available_commands),
                            );
                        }
                        Ok(())
                    },
                    agent_client_protocol::on_receive_notification!(),
                )
                .on_receive_request(
                    async move |request: RequestPermissionRequest, responder, _cx| {
                        let native_id = request.session_id.0.as_ref();
                        let routed = perm_routes.read().await.get(native_id).cloned();
                        let Some(target) = routed else {
                            let _ = responder.respond(RequestPermissionResponse::new(
                                RequestPermissionOutcome::Cancelled,
                            ));
                            return Ok(());
                        };
                        handle_permission_request(
                            target,
                            request,
                            responder,
                            &perm_store,
                            &perm_events,
                        )
                        .await;
                        Ok(())
                    },
                    agent_client_protocol::on_receive_request!(),
                )
                .on_receive_request(
                    async move |request: CreateElicitationRequest, responder, _cx| {
                        let ElicitationMode::Form(form) = request.mode else {
                            // Leash advertises form elicitation only.
                            let _ = responder.respond(CreateElicitationResponse::new(
                                AcpElicitationAction::Decline,
                            ));
                            return Ok(());
                        };
                        let (native_id, tool_call_id) = match form.scope {
                            ElicitationScope::Session(scope) => (
                                scope.session_id.0.to_string(),
                                scope.tool_call_id.map(|id| id.0.to_string()),
                            ),
                            _ => {
                                let _ = responder.respond(CreateElicitationResponse::new(
                                    AcpElicitationAction::Cancel,
                                ));
                                return Ok(());
                            }
                        };
                        let routed = elicit_routes.read().await.get(&native_id).cloned();
                        let Some(target) = routed else {
                            let _ = responder.respond(CreateElicitationResponse::new(
                                AcpElicitationAction::Cancel,
                            ));
                            return Ok(());
                        };
                        handle_elicitation_request(
                            target,
                            request.message,
                            request.meta.as_ref(),
                            form.requested_schema,
                            tool_call_id,
                            responder,
                            &elicit_store,
                            &elicit_events,
                        )
                        .await;
                        Ok(())
                    },
                    agent_client_protocol::on_receive_request!(),
                )
                .connect_with(acp_agent, move |cx: ConnectionTo<Agent>| async move {
                    let capabilities = ClientCapabilities::new().elicitation(
                        ElicitationCapabilities::new().form(ElicitationFormCapabilities::new()),
                    );
                    let init = cx
                        .send_request(
                            InitializeRequest::new(ProtocolVersion::V1)
                                .client_capabilities(capabilities),
                        )
                        .block_task()
                        .await?;
                    let supports_images = init.agent_capabilities.prompt_capabilities.image;
                    let supports_load_session = init.agent_capabilities.load_session;
                    let supports_list_sessions =
                        init.agent_capabilities.session_capabilities.list.is_some();
                    info!(
                        ?agent,
                        agent_info = ?init.agent_info,
                        supports_images,
                        supports_load_session,
                        supports_list_sessions,
                        "multiplexed ACP agent initialized"
                    );
                    let pooled = Arc::new(PooledAcpAgent {
                        cx: cx.clone(),
                        supports_images,
                        supports_load_session,
                        supports_list_sessions,
                        routes: init_routes,
                        pending_commands,
                        eval_routes: init_eval_routes,
                    });
                    if let Some(tx) = ready_tx.lock().await.take() {
                        let _ = tx.send(Ok(pooled));
                    }
                    // Keep the shared ACP process alive until its transport terminates.
                    let term = cx.terminated().await;
                    warn!(?agent, ?term, "shared ACP agent process terminated");
                    Ok(())
                })
                .await;

            if let Err(err) = res {
                error!(?agent, %err, "shared ACP agent process failed");
                if let Some(tx) = ready_tx_err.lock().await.take() {
                    let _ = tx.send(Err(anyhow!("ACP process failed during init: {err}")));
                }
            }
        });

        let pooled = ready_rx
            .await
            .map_err(|_| anyhow!("ACP agent process exited before completing initialize"))??;
        guard.insert(key, Arc::clone(&pooled));
        Ok(pooled)
    }
}

/// Default `AgentRuntime` implementation speaking ACP (JSON-RPC 2.0 over stdio),
/// backed by SQLite (`Store`) so sessions and timelines persist across daemon restarts.
pub struct AcpRuntimeManager {
    sessions: Arc<RwLock<HashMap<String, ManagedSession>>>,
    pool: Arc<AcpProcessPool>,
    store: Store,
    config: Arc<RwLock<LeashConfig>>,
    daemon_events: broadcast::Sender<DaemonEvent>,
}

impl AcpRuntimeManager {
    pub fn new(
        store: Store,
        config: Arc<RwLock<LeashConfig>>,
        daemon_events: broadcast::Sender<DaemonEvent>,
    ) -> Self {
        Self {
            sessions: Arc::new(RwLock::new(HashMap::new())),
            pool: Arc::new(AcpProcessPool::new()),
            store,
            config,
            daemon_events,
        }
    }

    fn ensure_session_active(&self, id: &str) -> Result<()> {
        if self.store.is_session_archived(id)? {
            anyhow::bail!("session '{id}' is archived");
        }
        Ok(())
    }

    /// Ensures a persisted session is alive (spawning its ACP worker if it was restored from SQLite).
    async fn ensure_worker(
        &self,
        id: &str,
    ) -> Result<(
        Arc<Mutex<SessionState>>,
        mpsc::UnboundedSender<SessionCommand>,
    )> {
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
    ) -> Result<(
        Arc<Mutex<SessionState>>,
        mpsc::UnboundedSender<SessionCommand>,
    )> {
        summary.status = SessionStatus::Starting;
        summary.queued_prompts = 0;
        summary.updated_at_ms = now_ms();
        let summary = with_skills(summary);

        let todos = todos::rebuild(summary.agent, &timeline);
        let state = Arc::new(Mutex::new(SessionState {
            summary: summary.clone(),
            persisted_len: timeline.len(),
            timeline,
            dirty_cursors: HashSet::new(),
            approvals: HashMap::new(),
            elicitations: HashMap::new(),
            prompt_queue: VecDeque::new(),
            turn_active: false,
            replaying_load: false,
            active_message_id: None,
            active_thought_id: None,
            todos,
            todo_nudge_allowed: false,
            todo_created_this_turn: false,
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
        let events = self.daemon_events.clone();
        let store = self.store.clone();
        let pool = Arc::clone(&self.pool);
        let sessions_map = Arc::clone(&self.sessions);
        let session_id = summary.id.clone();
        let agent = summary.agent;
        let cwd = summary.cwd.clone();
        let worker_state = Arc::clone(&state);

        tokio::spawn(async move {
            run_acp_session(
                session_id,
                agent,
                cmd_args,
                cwd,
                worker_state,
                cmd_rx,
                pool,
                sessions_map,
                store,
                events,
            )
            .await;
        });

        Ok((state, cmd_tx))
    }

    async fn enqueue_prompt(
        &self,
        id: &str,
        text: String,
        images: Vec<PromptImage>,
        files: Vec<PromptFile>,
        source: PromptSource,
        front: bool,
    ) -> Result<SendPromptResult> {
        self.ensure_session_active(id)?;
        let (state_arc, tx) = self.ensure_worker(id).await?;
        let queue_id = Uuid::new_v4().to_string();
        let created_at_ms = now_ms();

        let (queued, queue_snapshot, summary_snapshot) = {
            let mut st = state_arc.lock().await;
            let queued = st.turn_active
                || !st.prompt_queue.is_empty()
                || st.summary.status == SessionStatus::Starting;
            let entry = QueuedPrompt {
                id: queue_id.clone(),
                text,
                images,
                files,
                source,
                created_at_ms,
            };
            if front {
                st.prompt_queue.push_front(entry);
            } else {
                st.prompt_queue.push_back(entry);
            }
            st.summary.queued_prompts = st.prompt_queue.len();
            st.summary.updated_at_ms = created_at_ms;
            let q: Vec<QueuedPrompt> = st.prompt_queue.iter().cloned().collect();
            (queued, q, st.summary.clone())
        };

        if tx.send(SessionCommand::DrainQueue).is_err() {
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
}

/// A whole probe (spawning the adapter included) gives up after this long.
const PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(90);

#[async_trait]
impl CatalogProber for AcpRuntimeManager {
    /// Opens a throwaway session on the agent's shared ACP process, reads its model and thinking
    /// level options, and switches through every model to learn each one's thinking levels. The
    /// session isn't routed, so nothing it sends reaches a Leash session. ACP has no close
    /// request, so it stays in the adapter until the process ends, in a fixed temp directory so
    /// agents that keep history per project keep it in one place.
    async fn probe(&self, agent: AgentKind) -> Result<ProbeResult> {
        let cfg = self.config.read().await.clone();
        let cmd_args = resolve_agent_command(agent, &cfg);
        let dir = std::env::temp_dir().join("leash-agent-probe");
        std::fs::create_dir_all(&dir)?;
        let pool = Arc::clone(&self.pool);
        let store = self.store.clone();
        let events = self.daemon_events.clone();
        tokio::time::timeout(PROBE_TIMEOUT, async move {
            let pooled = pool.get_or_spawn(agent, cmd_args, store, events).await?;
            let cx = pooled.cx.clone();
            let new_sess = cx
                .send_request(NewSessionRequest::new(dir))
                .block_task()
                .await
                .map_err(|err| anyhow!("ACP session/new failed: {err}"))?;
            let options =
                convert_acp_config_options(new_sess.config_options.as_deref().unwrap_or(&[]));
            let mut efforts_by_model = BTreeMap::new();
            let Some(model_opt) = options
                .iter()
                .find(|o| is_config_category(o, "model"))
                .cloned()
            else {
                return Ok(ProbeResult {
                    options,
                    efforts_by_model,
                });
            };
            let efforts_of = |opts: &[SessionConfigOptionInfo]| {
                opts.iter()
                    .find(|o| is_config_category(o, "thought_level"))
                    .map(|o| o.options.clone())
                    .unwrap_or_default()
            };
            efforts_by_model.insert(model_opt.current_value.clone(), efforts_of(&options));
            for choice in &model_opt.options {
                if efforts_by_model.contains_key(&choice.value) {
                    continue;
                }
                match cx
                    .send_request(AcpSetConfigOptionRequest::new(
                        new_sess.session_id.clone(),
                        model_opt.id.clone(),
                        choice.value.as_str(),
                    ))
                    .block_task()
                    .await
                {
                    Ok(resp) => {
                        let opts = convert_acp_config_options(&resp.config_options);
                        efforts_by_model.insert(choice.value.clone(), efforts_of(&opts));
                    }
                    Err(err) => {
                        warn!(?agent, model = %choice.value, %err, "probe could not switch model")
                    }
                }
            }
            Ok(ProbeResult {
                options,
                efforts_by_model,
            })
        })
        .await
        .map_err(|_| anyhow!("probe timed out after {}s", PROBE_TIMEOUT.as_secs()))?
    }
}

/// The model and effort for a new session: the caller's choice, else the agent's configured default.
fn session_defaults(
    cfg: &LeashConfig,
    agent: AgentKind,
    model: Option<String>,
    effort: Option<String>,
) -> (Option<String>, Option<String>) {
    let slot = cfg.agents.for_agent(agent);
    (
        model.or_else(|| agent_pref(&slot.model)),
        effort.or_else(|| agent_pref(&slot.effort)),
    )
}

#[async_trait]
impl AgentRuntime for AcpRuntimeManager {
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
    ) -> Result<SessionSummary> {
        // "default" (or blank) means no explicit choice, so the agent's configured default applies.
        let model = model.and_then(|v| agent_pref(&v));
        let effort = effort.and_then(|v| agent_pref(&v));
        // A resumed session keeps the model and effort it already had; only a new one takes the
        // agent's configured defaults.
        let existing = match session_id.as_deref() {
            Some(id) => self.store.get_session(id)?,
            None => None,
        };
        let (model, effort) = match existing {
            Some(stored) => (model.or(stored.model), effort.or(stored.effort)),
            None => {
                let cfg = self.config.read().await;
                session_defaults(&cfg, agent, model, effort)
            }
        };

        let id = session_id.unwrap_or_else(|| Uuid::new_v4().to_string());
        let now = now_ms();
        let explicit_title = title.is_some();
        let resolved_title = title.unwrap_or_else(|| {
            let dir_name = PathBuf::from(&cwd)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(&cwd)
                .to_string();
            format!("{} · {dir_name}", agent.display_name())
        });

        self.store.upsert_session_titled(
            &id,
            agent,
            RuntimeKind::Acp,
            &cwd,
            Some(&resolved_title),
            if explicit_title {
                TitleSource::Explicit
            } else {
                TitleSource::Default
            },
            mode.as_deref(),
            model.as_deref(),
            effort.as_deref(),
            worktree_path.as_deref(),
            worktree_branch.as_deref(),
            manual,
            now,
        )?;
        // An existing session keeps the title the agent or the user gave it.
        let (title, title_source) = match self.store.get_session(&id)? {
            Some(stored) => (stored.title, stored.title_source),
            None => (resolved_title, TitleSource::Default),
        };

        let summary = SessionSummary {
            id: id.clone(),
            agent,
            runtime_kind: RuntimeKind::Acp,
            cwd,
            title,
            title_source,
            status: SessionStatus::Starting,
            paused: false,
            manual,
            mode,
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
            pending_elicitations: 0,
            queued_prompts: 0,
            usage: None,
            config_options: Vec::new(),
            available_commands: Vec::new(),
            project_id: None,
            project_origin: None,
            archived_at: None,
        };

        self.spawn_worker(summary.clone(), Vec::new()).await?;
        Ok(with_skills(summary))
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

    async fn list_all_elicitations(&self) -> Vec<PendingElicitation> {
        let map = self.sessions.read().await;
        let mut all = Vec::new();
        for managed in map.values() {
            let st = managed.state.lock().await;
            for slot in st.elicitations.values() {
                all.push(slot.elicitation.clone());
            }
        }
        all.sort_by_key(|a| a.created_at_ms);
        all
    }

    async fn set_config_option(
        &self,
        id: &str,
        config_id: String,
        value: String,
    ) -> Result<SessionSummary> {
        self.ensure_session_active(id)?;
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
        drop(map);

        let mut out: Vec<SessionSummary> = by_id.into_values().collect();
        let catalog = agent_skills::global_skill_catalog();
        for session in &mut out {
            catalog.apply(session);
        }
        out.sort_by_key(|a| std::cmp::Reverse(a.updated_at_ms));
        out
    }

    async fn get_session(&self, id: &str) -> Option<SessionDetail> {
        self.get_session_page(id, SessionTimelineQuery::Full)
            .await
            .ok()
            .flatten()
    }

    async fn get_session_page(
        &self,
        id: &str,
        query: SessionTimelineQuery,
    ) -> std::result::Result<Option<SessionDetail>, String> {
        let live_state = {
            let map = self.sessions.read().await;
            map.get(id).map(|s| Arc::clone(&s.state))
        };
        if let Some(state_arc) = live_state {
            let artifacts = crate::artifacts::summaries_from_rows(
                self.store
                    .list_artifacts_for_session(id)
                    .unwrap_or_default(),
            );
            let mut detail = {
                let st = state_arc.lock().await;
                let (timeline, timeline_older_offset, timeline_newer_offset) =
                    match query.page_query() {
                        Some(page_query) => {
                            let page = slice_timeline(&st.timeline, &page_query)
                                .ok_or_else(|| UNKNOWN_TIMELINE_CURSOR.to_string())?;
                            (page.items, page.older_offset, page.newer_offset)
                        }
                        None => (st.timeline.clone(), None, None),
                    };
                let mut approvals: Vec<PendingApproval> = st
                    .approvals
                    .values()
                    .map(|slot| slot.approval.clone())
                    .collect();
                approvals.sort_by_key(|a| a.created_at_ms);
                let mut elicitations: Vec<PendingElicitation> = st
                    .elicitations
                    .values()
                    .map(|slot| slot.elicitation.clone())
                    .collect();
                elicitations.sort_by_key(|a| a.created_at_ms);
                SessionDetail {
                    session: st.summary.clone(),
                    timeline,
                    approvals,
                    elicitations,
                    queued_prompts: st.prompt_queue.iter().cloned().collect(),
                    todos: st.todos.snapshot(),
                    artifacts,
                    timeline_older_offset,
                    timeline_newer_offset,
                }
            };
            detail.session = with_skills(detail.session);
            return Ok(Some(detail));
        }
        let Some(persisted) = self.store.get_session(id).ok().flatten() else {
            return Ok(None);
        };
        let persisted = with_skills(persisted);
        let artifacts = crate::artifacts::summaries_from_rows(
            self.store
                .list_artifacts_for_session(&persisted.id)
                .unwrap_or_default(),
        );
        let page_query = query.page_query();
        let rebuild_todos = match &page_query {
            None => false,
            Some(TimelinePageQuery::Latest { limit })
            | Some(TimelinePageQuery::Around { limit, .. }) => *limit > 0,
            Some(TimelinePageQuery::Before { .. } | TimelinePageQuery::After { .. }) => false,
        };
        let (timeline, timeline_older_offset, timeline_newer_offset, todos) = match page_query {
            None => {
                let timeline = self.store.load_acp_timeline(id).unwrap_or_default();
                let todos = todos::rebuild(persisted.agent, &timeline).snapshot();
                (timeline, None, None, todos)
            }
            Some(page_query) => {
                let page = self
                    .store
                    .load_acp_timeline_page(id, &page_query)
                    .map_err(|err| err.to_string())?
                    .ok_or_else(|| UNKNOWN_TIMELINE_CURSOR.to_string())?;
                let todos = if rebuild_todos {
                    let full_timeline = self.store.load_acp_timeline(id).unwrap_or_default();
                    todos::rebuild(persisted.agent, &full_timeline).snapshot()
                } else {
                    None
                };
                (
                    page.items,
                    page.older_offset,
                    page.newer_offset,
                    todos,
                )
            }
        };
        Ok(Some(SessionDetail {
            session: persisted,
            timeline,
            approvals: Vec::new(),
            elicitations: Vec::new(),
            queued_prompts: Vec::new(),
            todos,
            artifacts,
            timeline_older_offset,
            timeline_newer_offset,
        }))
    }

    async fn refresh_commands(&self, id: &str) -> Result<SessionSummary> {
        self.ensure_session_active(id)?;
        let (state, _tx) = self.ensure_worker(id).await?;
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(8);
        loop {
            let summary = state.lock().await.summary.clone();
            let starting = summary.status == SessionStatus::Starting;
            if !starting
                || !summary.available_commands.is_empty()
                || tokio::time::Instant::now() >= deadline
            {
                return Ok(summary);
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    }

    async fn send_prompt(
        &self,
        id: &str,
        text: String,
        images: Vec<PromptImage>,
        files: Vec<PromptFile>,
        source: PromptSource,
    ) -> Result<SendPromptResult> {
        self.enqueue_prompt(id, text, images, files, source, false)
            .await
    }

    async fn send_prompt_front(
        &self,
        id: &str,
        text: String,
        images: Vec<PromptImage>,
        files: Vec<PromptFile>,
        source: PromptSource,
    ) -> Result<SendPromptResult> {
        self.enqueue_prompt(id, text, images, files, source, true)
            .await
    }

    async fn remove_queued_prompt(&self, session_id: &str, queue_id: &str) -> Result<bool> {
        self.ensure_session_active(session_id)?;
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
        self.ensure_session_active(session_id)?;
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
        self.ensure_session_active(session_id)?;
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
        self.ensure_session_active(id)?;
        let tx = {
            let map = self.sessions.read().await;
            map.get(id)
                .map(|s| s.cmd_tx.clone())
                .ok_or_else(|| anyhow!("session not active: {id}"))?
        };
        tx.send(SessionCommand::Cancel)
            .map_err(|_| anyhow!("session worker is no longer running"))
    }

    async fn rename_session(&self, id: &str, title: String) -> Result<Option<SessionSummary>> {
        self.ensure_session_active(id)?;
        let now = now_ms();
        if !self.store.rename_session(id, &title, now)? {
            return Ok(None);
        }
        let summary = if let Some(managed) = self.sessions.read().await.get(id) {
            let mut st = managed.state.lock().await;
            st.summary.title = title;
            st.summary.title_source = TitleSource::Explicit;
            st.summary.updated_at_ms = now;
            st.summary.clone()
        } else {
            match self.store.get_session(id)? {
                Some(summary) => summary,
                None => return Ok(None),
            }
        };
        let summary = with_skills(summary);
        let _ = self.daemon_events.send(DaemonEvent::SessionUpdated {
            session: summary.clone(),
        });
        Ok(Some(summary))
    }

    async fn clear_worktree(&self, id: &str) -> Result<Option<SessionSummary>> {
        self.ensure_session_active(id)?;
        self.store.clear_session_worktree(id)?;
        let summary = if let Some(managed) = self.sessions.read().await.get(id) {
            let mut st = managed.state.lock().await;
            st.summary.worktree_path = None;
            st.summary.worktree_branch = None;
            st.summary.updated_at_ms = now_ms();
            Some(st.summary.clone())
        } else {
            self.store.get_session(id)?
        };
        let summary = summary.map(with_skills);
        if let Some(ref s) = summary {
            let _ = self
                .daemon_events
                .send(DaemonEvent::SessionUpdated { session: s.clone() });
        }
        Ok(summary)
    }

    async fn set_paused(&self, id: &str, paused: bool) -> Result<()> {
        self.ensure_session_active(id)?;
        self.store.set_session_paused(id, paused)?;
        if let Some(managed) = self.sessions.read().await.get(id) {
            let mut st = managed.state.lock().await;
            st.summary.paused = paused;
            st.summary.updated_at_ms = now_ms();
            let _ = self.daemon_events.send(DaemonEvent::SessionUpdated {
                session: st.summary.clone(),
            });
        } else if let Some(summary) = self.store.get_session(id)? {
            let summary = with_skills(summary);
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
        self.ensure_session_active(session_id)?;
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
            st.mark_dirty_cursor(format!("perm:{request_id}"));

            st.summary.pending_approvals = st.approvals.len();
            if st.approvals.is_empty() && st.summary.status == SessionStatus::WaitingApproval {
                st.summary.status = SessionStatus::Running;
            }
            st.summary.updated_at_ms = now;
            persist_timeline(&self.store, session_id, &mut st);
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

    async fn resolve_elicitation(
        &self,
        session_id: &str,
        request_id: &str,
        action: ElicitationAction,
        content: Option<serde_json::Value>,
    ) -> Result<()> {
        self.ensure_session_active(session_id)?;
        let state_arc = {
            let map = self.sessions.read().await;
            map.get(session_id)
                .map(|s| Arc::clone(&s.state))
                .ok_or_else(|| anyhow!("session not found: {session_id}"))?
        };

        let now = now_ms();
        let (tx, updated_summary, stored_content) = {
            let mut st = state_arc.lock().await;
            let slot = st
                .elicitations
                .remove(request_id)
                .ok_or_else(|| anyhow!("elicitation request not found: {request_id}"))?;
            let stored_content = if action == ElicitationAction::Accept {
                content
                    .clone()
                    .map(|c| redact_secret_answers(&slot.elicitation.requested_schema, c))
            } else {
                None
            };

            for item in st.timeline.iter_mut().rev() {
                if let TimelineItem::ElicitationRequest {
                    request_id: rid,
                    resolved_action,
                    resolved_content,
                    ..
                } = item
                    && rid == request_id
                {
                    *resolved_action = Some(action);
                    *resolved_content = stored_content.clone();
                    break;
                }
            }
            st.mark_dirty_cursor(format!("ask:{request_id}"));

            st.summary.pending_elicitations = st.elicitations.len();
            st.summary.updated_at_ms = now;
            persist_timeline(&self.store, session_id, &mut st);
            (slot.responder_tx, st.summary.clone(), stored_content)
        };

        if let Some(tx) = tx {
            let _ = tx.send(ElicitationReply {
                action,
                content: if action == ElicitationAction::Accept {
                    content
                } else {
                    None
                },
            });
        }

        let _ = self.daemon_events.send(DaemonEvent::ElicitationResolved {
            session_id: session_id.to_string(),
            request_id: request_id.to_string(),
            action,
            content: stored_content,
        });
        let _ = self.daemon_events.send(DaemonEvent::SessionUpdated {
            session: updated_summary,
        });
        Ok(())
    }

    async fn set_session_project(
        &self,
        id: &str,
        project_id: Option<&str>,
        origin: Option<ProjectOrigin>,
        now_ms: i64,
    ) -> Result<Option<SessionSummary>> {
        if !self
            .store
            .set_session_project(id, project_id, origin, now_ms)?
        {
            return Ok(None);
        }
        let summary = if let Some(state_arc) = self
            .sessions
            .read()
            .await
            .get(id)
            .map(|m| Arc::clone(&m.state))
        {
            let mut st = state_arc.lock().await;
            st.summary.project_id = project_id.map(str::to_string);
            st.summary.project_origin = if project_id.is_some() { origin } else { None };
            st.summary.updated_at_ms = now_ms;
            Some(st.summary.clone())
        } else {
            self.store.get_session(id)?
        };
        let summary = summary.map(with_skills);
        if let Some(ref session) = summary {
            let _ = self.daemon_events.send(DaemonEvent::SessionUpdated {
                session: session.clone(),
            });
        }
        Ok(summary)
    }

    async fn stop_session(&self, id: &str) -> Result<bool> {
        let belongs_to_project = self.store.project_of_session(id)?.is_some();
        if belongs_to_project {
            let removed = {
                let mut map = self.sessions.write().await;
                map.remove(id)
            };
            if let Some(session) = removed {
                cancel_pending_approvals(&session.state, &self.store, &self.daemon_events).await;
                cancel_pending_elicitations(&session.state, &self.store, &self.daemon_events).await;
                let _ = session.cmd_tx.send(SessionCommand::Cancel);
                let _ = session.cmd_tx.send(SessionCommand::Stop);
            }
            let archived = self.store.archive_session(id)?;
            let _ = self.daemon_events.send(DaemonEvent::SessionRemoved {
                session_id: id.to_string(),
            });
            let _ = self.daemon_events.send(DaemonEvent::PrsChanged);
            let _ = self.daemon_events.send(DaemonEvent::ProjectsChanged);
            return Ok(archived);
        }
        let removed = {
            let mut map = self.sessions.write().await;
            map.remove(id)
        };
        let db_removed = self.store.delete_session(id)?;
        if let Some(ref session) = removed {
            let _ = session.cmd_tx.send(SessionCommand::Stop);
        }
        let _ = self.daemon_events.send(DaemonEvent::SessionRemoved {
            session_id: id.to_string(),
        });
        Ok(removed.is_some() || db_removed)
    }

    async fn run_eval_prompt(&self, req: EvalPromptRequest) -> Result<EvalPromptResponse> {
        const EVAL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(120);
        std::fs::create_dir_all(&req.eval_cwd)?;
        let cfg = self.config.read().await.clone();
        let cmd_args = resolve_agent_command(req.agent, &cfg);
        let pooled = self
            .pool
            .get_or_spawn(
                req.agent,
                cmd_args,
                self.store.clone(),
                self.daemon_events.clone(),
            )
            .await?;
        let cx = pooled.cx.clone();
        let new_sess = tokio::time::timeout(
            EVAL_TIMEOUT,
            cx.send_request(NewSessionRequest::new(req.eval_cwd))
                .block_task(),
        )
        .await
        .map_err(|_| anyhow!("evaluator session/new timed out"))?
        .map_err(|err| anyhow!("evaluator ACP session/new failed: {err}"))?;

        let native_sid = new_sess.session_id;
        let native_str = native_sid.0.to_string();
        let mut opts =
            convert_acp_config_options(new_sess.config_options.as_deref().unwrap_or(&[]));

        if let Some(ref req_model) = req.model
            && let Some((cfg_id, target_val)) =
                find_matching_config_value(&opts, "model", req_model)
            && let Ok(resp) = cx
                .send_request(AcpSetConfigOptionRequest::new(
                    native_sid.clone(),
                    cfg_id,
                    target_val.as_str(),
                ))
                .block_task()
                .await
        {
            opts = convert_acp_config_options(&resp.config_options);
        }
        if let Some(ref req_effort) = req.effort
            && let Some((cfg_id, target_val)) =
                find_matching_config_value(&opts, "thought_level", req_effort)
            && let Ok(resp) = cx
                .send_request(AcpSetConfigOptionRequest::new(
                    native_sid.clone(),
                    cfg_id,
                    target_val.as_str(),
                ))
                .block_task()
                .await
        {
            let _ = convert_acp_config_options(&resp.config_options);
        }

        let (tx, mut rx) = mpsc::unbounded_channel::<SessionUpdate>();
        pooled
            .eval_routes
            .write()
            .await
            .insert(native_str.clone(), tx);

        let cancel_cx = cx.clone();
        let cancel_sid = native_sid.clone();
        let max_budget_usd = req.max_budget_usd;
        let collector = tokio::spawn(async move {
            let mut acc = EvalTurnAccumulator::new(max_budget_usd);
            let mut cancelled = false;
            while let Some(upd) = rx.recv().await {
                if acc.apply(upd) && !cancelled {
                    cancelled = true;
                    let _ =
                        cancel_cx.send_notification(CancelNotification::new(cancel_sid.clone()));
                }
            }
            acc
        });

        let prompt_res = tokio::time::timeout(
            EVAL_TIMEOUT,
            cx.send_request(PromptRequest::new(
                native_sid.clone(),
                vec![ContentBlock::Text(TextContent::new(req.prompt))],
            ))
            .block_task(),
        )
        .await;

        // Always unregister the throwaway route so the collector terminates and nothing leaks.
        pooled.eval_routes.write().await.remove(&native_str);

        if prompt_res.is_err() {
            let _ = cx.send_notification(CancelNotification::new(native_sid));
        }

        let acc = collector
            .await
            .map_err(|err| anyhow!("evaluator update collector failed: {err}"))?;

        if acc.budget_exceeded {
            return Ok(EvalPromptResponse {
                text: acc.text,
                cost_usd: acc.cost_usd,
                budget_exceeded: true,
            });
        }

        match prompt_res {
            Err(_) => anyhow::bail!("evaluator timed out after {}s", EVAL_TIMEOUT.as_secs()),
            Ok(Err(err)) => anyhow::bail!("evaluator ACP prompt failed: {err}"),
            Ok(Ok(_resp)) => Ok(EvalPromptResponse {
                text: acc.text,
                cost_usd: acc.cost_usd,
                budget_exceeded: acc.budget_exceeded,
            }),
        }
    }
}

/// Accumulates text chunks and enforces `max_budget_usd` for a throwaway ACP evaluation turn.
#[derive(Debug, Default)]
struct EvalTurnAccumulator {
    text: String,
    cost_usd: Option<f64>,
    max_budget_usd: f64,
    budget_exceeded: bool,
}

impl EvalTurnAccumulator {
    fn new(max_budget_usd: f64) -> Self {
        Self {
            text: String::new(),
            cost_usd: None,
            max_budget_usd,
            budget_exceeded: false,
        }
    }

    /// Processes one ACP `SessionUpdate`. Returns `true` when `max_budget_usd` is exceeded.
    fn apply(&mut self, update: SessionUpdate) -> bool {
        match update {
            SessionUpdate::AgentMessageChunk(chunk) => {
                if let Some(delta) = extract_text(&chunk.content) {
                    self.text.push_str(&delta);
                }
            }
            SessionUpdate::UsageUpdate(upd) => {
                if let Some(cost) = upd.cost
                    && cost.currency.eq_ignore_ascii_case("USD")
                {
                    self.cost_usd = Some(cost.amount);
                    if self.max_budget_usd > 0.0 && cost.amount > self.max_budget_usd {
                        self.budget_exceeded = true;
                        return true;
                    }
                }
            }
            _ => {}
        }
        false
    }
}

async fn handle_permission_request(
    target: RoutedSession,
    request: RequestPermissionRequest,
    responder: agent_client_protocol::Responder<
        RequestPermissionResponse,
        agent_client_protocol::V1,
    >,
    store: &Store,
    events: &broadcast::Sender<DaemonEvent>,
) {
    // The agent's own permission mode decides when it asks; every request it sends is the user's.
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
        session_id: target.leash_session_id.clone(),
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
        let mut st = target.state.lock().await;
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
        persist_timeline(store, &target.leash_session_id, &mut st);
        st.summary.clone()
    };

    let _ = store.save_approval(&approval);
    let _ = store.update_session_runtime_state(
        &target.leash_session_id,
        "waiting_approval",
        true,
        None,
        None,
        ts,
    );

    let _ = events.send(DaemonEvent::TimelineItem {
        session_id: target.leash_session_id.clone(),
        item: timeline_item,
    });
    let _ = events.send(DaemonEvent::ApprovalRequested {
        approval: approval.clone(),
    });
    let _ = events.send(DaemonEvent::SessionUpdated {
        session: updated_summary.clone(),
    });
    emit_notification(
        events,
        "approvalNeeded",
        format!("Approval needed · {}", updated_summary.title),
        approval.title.clone(),
        Some(target.leash_session_id.clone()),
        Some(session_route(&target.leash_session_id)),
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
}

#[allow(clippy::too_many_arguments)]
async fn handle_elicitation_request(
    target: RoutedSession,
    message: String,
    request_meta: Option<&Meta>,
    requested_schema: ElicitationSchema,
    tool_call_id: Option<String>,
    responder: agent_client_protocol::Responder<
        CreateElicitationResponse,
        agent_client_protocol::V1,
    >,
    store: &Store,
    events: &broadcast::Sender<DaemonEvent>,
) {
    let req_id = Uuid::new_v4().to_string();
    let ts = now_ms();
    let schema_value = serde_json::to_value(&requested_schema)
        .unwrap_or_else(|_| serde_json::json!({ "type": "object", "properties": {} }));

    let elicitation = PendingElicitation {
        request_id: req_id.clone(),
        session_id: target.leash_session_id.clone(),
        tool_call_id: tool_call_id.clone(),
        message: message.clone(),
        requested_schema: schema_value.clone(),
        created_at_ms: ts,
        expires_at_ms: elicitation_deadline(request_meta, ts),
    };
    let expires_at_ms = elicitation.expires_at_ms;

    let timeline_item = TimelineItem::ElicitationRequest {
        request_id: req_id.clone(),
        tool_call_id,
        message: message.clone(),
        requested_schema: schema_value,
        resolved_action: None,
        resolved_content: None,
        ts_ms: ts,
    };

    let (reply_tx, reply_rx) = oneshot::channel::<ElicitationReply>();

    let updated_summary = {
        let mut st = target.state.lock().await;
        st.elicitations.insert(
            req_id.clone(),
            ElicitationSlot {
                elicitation: elicitation.clone(),
                responder_tx: Some(reply_tx),
            },
        );
        st.timeline.push(timeline_item.clone());
        st.summary.pending_elicitations = st.elicitations.len();
        st.summary.updated_at_ms = ts;
        persist_timeline(store, &target.leash_session_id, &mut st);
        st.summary.clone()
    };

    let _ = events.send(DaemonEvent::TimelineItem {
        session_id: target.leash_session_id.clone(),
        item: timeline_item,
    });
    let _ = events.send(DaemonEvent::ElicitationRequested {
        elicitation: elicitation.clone(),
    });
    let _ = events.send(DaemonEvent::SessionUpdated {
        session: updated_summary.clone(),
    });

    let preview: String = message.chars().take(160).collect();
    emit_notification(
        events,
        "elicitationNeeded",
        format!("Input needed · {}", updated_summary.title),
        preview,
        Some(target.leash_session_id.clone()),
        Some(session_route(&target.leash_session_id)),
    );

    let cancellation = responder.cancellation();
    let state = Arc::clone(&target.state);
    let store = store.clone();
    let events = events.clone();
    tokio::spawn(async move {
        let expiry = async move {
            match expires_at_ms {
                Some(at) => {
                    let wait = u64::try_from(at - now_ms()).unwrap_or(0);
                    tokio::time::sleep(std::time::Duration::from_millis(wait)).await;
                }
                None => std::future::pending().await,
            }
        };
        let reply = tokio::select! {
            reply = reply_rx => reply.ok(),
            _ = cancellation.cancelled() => {
                // Dropping the responder answers the agent's `$/cancel_request`.
                withdraw_elicitation(&state, &store, &events, &req_id).await;
                return;
            }
            _ = expiry => {
                withdraw_elicitation(&state, &store, &events, &req_id).await;
                None
            }
        };
        let action = match reply {
            Some(ElicitationReply {
                action: ElicitationAction::Accept,
                content,
            }) => {
                let content: BTreeMap<String, ElicitationContentValue> = content
                    .and_then(|value| value.as_object().cloned())
                    .map(|object| {
                        object
                            .into_iter()
                            .filter_map(|(key, value)| {
                                elicitation_content_value(value).map(|value| (key, value))
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                AcpElicitationAction::Accept(ElicitationAcceptAction::new().content(Some(content)))
            }
            Some(ElicitationReply {
                action: ElicitationAction::Decline,
                ..
            }) => AcpElicitationAction::Decline,
            _ => AcpElicitationAction::Cancel,
        };
        if let Err(err) = responder.respond(CreateElicitationResponse::new(action)) {
            warn!(%err, "failed to respond to ACP elicitation request");
        }
    });
}

fn elicitation_content_value(value: serde_json::Value) -> Option<ElicitationContentValue> {
    match value {
        serde_json::Value::String(value) => Some(ElicitationContentValue::String(value)),
        serde_json::Value::Bool(value) => Some(ElicitationContentValue::Boolean(value)),
        serde_json::Value::Number(value) => {
            if let Some(integer) = value.as_i64() {
                Some(ElicitationContentValue::Integer(integer))
            } else {
                value.as_f64().map(ElicitationContentValue::Number)
            }
        }
        serde_json::Value::Array(items) => {
            let mut strings = Vec::with_capacity(items.len());
            for item in items {
                match item {
                    serde_json::Value::String(value) => strings.push(value),
                    _ => return None,
                }
            }
            Some(ElicitationContentValue::StringArray(strings))
        }
        _ => None,
    }
}

/// Cancels every pending permission request in a session (e.g. when the session is archived).
async fn cancel_pending_approvals(
    state: &Arc<Mutex<SessionState>>,
    store: &Store,
    events: &broadcast::Sender<DaemonEvent>,
) {
    let now = now_ms();
    let (session_id, summary, entries) = {
        let mut st = state.lock().await;
        if st.approvals.is_empty() {
            return;
        }
        let drained: Vec<(String, ApprovalSlot)> = st.approvals.drain().collect();
        let request_ids: HashSet<String> = drained.iter().map(|(id, _)| id.clone()).collect();
        for item in st.timeline.iter_mut().rev() {
            if let TimelineItem::PermissionRequest {
                request_id,
                resolved_option_id,
                cancelled,
                ..
            } = item
                && request_ids.contains(request_id)
                && resolved_option_id.is_none()
            {
                *cancelled = true;
            }
        }
        st.summary.pending_approvals = 0;
        if st.summary.status == SessionStatus::WaitingApproval {
            st.summary.status = SessionStatus::Running;
        }
        st.summary.updated_at_ms = now;
        let session_id = st.summary.id.clone();
        for request_id in &request_ids {
            st.mark_dirty_cursor(format!("perm:{request_id}"));
        }
        persist_timeline(store, &session_id, &mut st);
        let summary = st.summary.clone();
        let entries: Vec<(String, Option<oneshot::Sender<Option<String>>>)> = drained
            .into_iter()
            .map(|(request_id, slot)| (request_id, slot.responder_tx))
            .collect();
        (session_id, summary, entries)
    };

    for (request_id, tx) in entries {
        let _ = store.mark_approval_resolved(&request_id, None, now);
        if let Some(tx) = tx {
            let _ = tx.send(None);
        }
        let _ = events.send(DaemonEvent::ApprovalResolved {
            session_id: session_id.clone(),
            request_id,
            option_id: None,
        });
    }
    let _ = events.send(DaemonEvent::SessionUpdated { session: summary });
}

/// Cancels every unanswered question in a session, e.g. when its turn is cancelled.
async fn cancel_pending_elicitations(
    state: &Arc<Mutex<SessionState>>,
    store: &Store,
    events: &broadcast::Sender<DaemonEvent>,
) {
    let now = now_ms();
    let (session_id, summary, request_ids, senders) = {
        let mut st = state.lock().await;
        if st.elicitations.is_empty() {
            return;
        }
        let drained: Vec<_> = st.elicitations.drain().collect();
        for item in st.timeline.iter_mut().rev() {
            if let TimelineItem::ElicitationRequest {
                resolved_action, ..
            } = item
                && resolved_action.is_none()
            {
                *resolved_action = Some(ElicitationAction::Cancel);
            }
        }
        st.summary.pending_elicitations = 0;
        st.summary.updated_at_ms = now;
        let session_id = st.summary.id.clone();
        for (request_id, _) in &drained {
            st.mark_dirty_cursor(format!("ask:{request_id}"));
        }
        persist_timeline(store, &session_id, &mut st);
        let summary = st.summary.clone();
        let mut request_ids = Vec::with_capacity(drained.len());
        let mut senders = Vec::with_capacity(drained.len());
        for (request_id, slot) in drained {
            request_ids.push(request_id);
            if let Some(tx) = slot.responder_tx {
                senders.push(tx);
            }
        }
        (session_id, summary, request_ids, senders)
    };

    for tx in senders {
        let _ = tx.send(ElicitationReply {
            action: ElicitationAction::Cancel,
            content: None,
        });
    }
    for request_id in request_ids {
        let _ = events.send(DaemonEvent::ElicitationResolved {
            session_id: session_id.clone(),
            request_id,
            action: ElicitationAction::Cancel,
            content: None,
        });
    }
    let _ = events.send(DaemonEvent::SessionUpdated { session: summary });
}

/// Drops a question the agent stopped waiting for (it cancelled the request or its deadline
/// passed) and marks it `cancel` on the timeline. A question already answered is left alone.
async fn withdraw_elicitation(
    state: &Arc<Mutex<SessionState>>,
    store: &Store,
    events: &broadcast::Sender<DaemonEvent>,
    request_id: &str,
) {
    let now = now_ms();
    let (session_id, summary) = {
        let mut st = state.lock().await;
        if st.elicitations.remove(request_id).is_none() {
            return;
        }
        for item in st.timeline.iter_mut().rev() {
            if let TimelineItem::ElicitationRequest {
                request_id: rid,
                resolved_action,
                ..
            } = item
                && rid == request_id
            {
                *resolved_action = Some(ElicitationAction::Cancel);
                break;
            }
        }
        st.summary.pending_elicitations = st.elicitations.len();
        st.summary.updated_at_ms = now;
        let session_id = st.summary.id.clone();
        st.mark_dirty_cursor(format!("ask:{request_id}"));
        persist_timeline(store, &session_id, &mut st);
        (session_id, st.summary.clone())
    };
    let _ = events.send(DaemonEvent::ElicitationResolved {
        session_id,
        request_id: request_id.to_string(),
        action: ElicitationAction::Cancel,
        content: None,
    });
    let _ = events.send(DaemonEvent::SessionUpdated { session: summary });
}

const SECRET_ANSWER_MASK: &str = "••••••";

/// Replaces answers to fields Codex marks `_meta.codex.isSecret`, so they never reach the
/// timeline, the database or other clients. The agent still gets the real answer.
fn redact_secret_answers(
    schema: &serde_json::Value,
    content: serde_json::Value,
) -> serde_json::Value {
    let serde_json::Value::Object(mut answers) = content else {
        return content;
    };
    if let Some(properties) = schema.get("properties").and_then(|p| p.as_object()) {
        for (key, field) in properties {
            let secret = field
                .pointer("/_meta/codex/isSecret")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            if secret && let Some(answer) = answers.get_mut(key) {
                *answer = serde_json::Value::String(SECRET_ANSWER_MASK.into());
            }
        }
    }
    serde_json::Value::Object(answers)
}

/// Codex sends `_meta.codex.autoResolutionMs` on questions it stops waiting for after a while.
fn elicitation_deadline(meta: Option<&Meta>, created_at_ms: i64) -> Option<i64> {
    let wait = meta?.get("codex")?.get("autoResolutionMs")?.as_f64()?;
    (wait.is_finite() && wait >= 0.0).then(|| created_at_ms + wait as i64)
}

#[allow(clippy::too_many_arguments)]
async fn run_acp_session(
    session_id: String,
    agent: AgentKind,
    cmd_args: Vec<String>,
    cwd: String,
    state: Arc<Mutex<SessionState>>,
    mut cmd_rx: mpsc::UnboundedReceiver<SessionCommand>,
    pool: Arc<AcpProcessPool>,
    sessions_map: Arc<RwLock<HashMap<String, ManagedSession>>>,
    store: Store,
    events: broadcast::Sender<DaemonEvent>,
) {
    let pooled = match pool
        .get_or_spawn(agent, cmd_args, store.clone(), events.clone())
        .await
    {
        Ok(p) => p,
        Err(err) => {
            mark_error(&session_id, &state, &store, &events, err.to_string()).await;
            sessions_map.write().await.remove(&session_id);
            return;
        }
    };
    let room_member = store
        .get_room_member_by_session(&session_id)
        .ok()
        .flatten()
        .is_some();

    let cx = pooled.cx.clone();
    let supports_images = pooled.supports_images;
    let supports_list_sessions = pooled.supports_list_sessions;
    let conn_state = Arc::clone(&state);
    let conn_store = store.clone();
    let conn_events = events.clone();
    let conn_sid = session_id.clone();
    let conn_cwd = cwd.clone();

    let persisted_native = conn_state.lock().await.summary.native_session_id.clone();
    let routed_entry = RoutedSession {
        leash_session_id: conn_sid.clone(),
        state: Arc::clone(&conn_state),
    };

    // Phase 3: Attempt `session/load` when resuming an existing native ACP session.
    // Fall back seamlessly to `session/new` (resetting room cursor so history rehydrates).
    let mut loaded_result: Option<(AcpSessionId, Vec<SessionConfigOptionInfo>)> = None;
    if let Some(existing_native) = persisted_native.as_deref()
        && !existing_native.trim().is_empty()
        && pooled.supports_load_session
    {
        {
            let mut st = conn_state.lock().await;
            st.replaying_load = true;
        }
        pooled
            .routes
            .write()
            .await
            .insert(existing_native.to_string(), routed_entry.clone());

        match cx
            .send_request(LoadSessionRequest::new(
                AcpSessionId::new(existing_native),
                PathBuf::from(&conn_cwd),
            ))
            .block_task()
            .await
        {
            Ok(load_resp) => {
                {
                    let mut st = conn_state.lock().await;
                    st.replaying_load = false;
                }
                let opts =
                    convert_acp_config_options(load_resp.config_options.as_deref().unwrap_or(&[]));
                info!(
                    session = %conn_sid,
                    native = %existing_native,
                    "resumed existing ACP session via session/load"
                );
                loaded_result = Some((AcpSessionId::new(existing_native), opts));
            }
            Err(err) => {
                {
                    let mut st = conn_state.lock().await;
                    st.replaying_load = false;
                }
                pooled.routes.write().await.remove(existing_native);
                warn!(
                    session = %conn_sid,
                    native = %existing_native,
                    %err,
                    "ACP session/load failed; falling back to session/new"
                );
                // If this session is a Room bot member, reset its cursor so the next turn
                // automatically rehydrates the fresh ACP session from room_messages.
                if let Ok(Some(member)) = conn_store.get_room_member_by_session(&conn_sid) {
                    let _ =
                        conn_store.update_room_member_cursor(&member.room_id, &member.handle, 0);
                }
            }
        }
    }

    let (native_sid, mut resolved_config_opts) = match loaded_result {
        Some((sid, opts)) => (sid, opts),
        None => {
            let new_sess = match cx
                .send_request(NewSessionRequest::new(PathBuf::from(&conn_cwd)))
                .block_task()
                .await
            {
                Ok(r) => r,
                Err(err) => {
                    mark_error(
                        &conn_sid,
                        &conn_state,
                        &conn_store,
                        &conn_events,
                        format!("ACP session/new failed: {err}"),
                    )
                    .await;
                    sessions_map.write().await.remove(&conn_sid);
                    return;
                }
            };
            let sid = new_sess.session_id;
            let native_str = sid.0.to_string();
            pooled
                .routes
                .write()
                .await
                .insert(native_str.clone(), routed_entry);
            info!(session = %conn_sid, native = %native_str, "ACP session created");
            if let Some(commands) = pooled.pending_commands.lock().await.remove(&native_str) {
                apply_available_commands(
                    &conn_sid,
                    commands,
                    &conn_state,
                    &conn_store,
                    &conn_events,
                )
                .await;
            }
            let opts =
                convert_acp_config_options(new_sess.config_options.as_deref().unwrap_or(&[]));
            (sid, opts)
        }
    };
    let native_str = native_sid.0.to_string();

    // If the session was created with an explicit model/effort preference that differs
    // from the agent's default, apply it via ACP session/set_config_option right away.
    let (requested_model, requested_effort, requested_mode) = {
        let st = conn_state.lock().await;
        (
            st.summary.model.clone(),
            st.summary.effort.clone(),
            st.summary.mode.clone(),
        )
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
    if let Some(req_mode) = requested_mode
        && let Some((cfg_id, target_val)) =
            find_matching_config_value(&resolved_config_opts, "mode", &req_mode)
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
        let opts_snap = st.summary.config_options.clone();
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
        if !opts_snap.is_empty() {
            let _ = conn_store.update_session_config_options(&conn_sid, &opts_snap, ts);
        }
        let _ = conn_store.set_session_mode(&conn_sid, st.summary.mode.as_deref());
        let _ = conn_events.send(DaemonEvent::SessionUpdated {
            session: st.summary.clone(),
        });
    }

    if agent == AgentKind::Opencode
        && let Some(updated) = fill_opencode_title_from_list(
            supports_list_sessions,
            &cx,
            &native_sid,
            &conn_sid,
            &conn_cwd,
            &conn_state,
            &conn_store,
        )
        .await
    {
        let _ = conn_events.send(DaemonEvent::SessionUpdated { session: updated });
    }

    let mut terminated_by_transport = false;
    let mut stopped_by_delete = false;
    'cmd_loop: loop {
        let cmd = tokio::select! {
            maybe = cmd_rx.recv() => match maybe {
                Some(c) => c,
                None => {
                    stopped_by_delete = true;
                    break 'cmd_loop;
                }
            },
            _ = cx.terminated() => {
                terminated_by_transport = true;
                break 'cmd_loop;
            }
        };
        match cmd {
            SessionCommand::Stop => {
                stopped_by_delete = true;
                break;
            }
            SessionCommand::Cancel => {
                cancel_pending_elicitations(&conn_state, &conn_store, &conn_events).await;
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
                            let q: Vec<QueuedPrompt> = st.prompt_queue.iter().cloned().collect();
                            Some((item, q))
                        } else {
                            None
                        }
                    };

                    let Some((queued_item, remaining_queue)) = next_prompt else {
                        break;
                    };
                    let turn_is_todo_reminder = queued_item.source == PromptSource::TodoReminder;

                    let _ = conn_events.send(DaemonEvent::QueueUpdated {
                        session_id: conn_sid.clone(),
                        queue: remaining_queue,
                    });

                    let text = queued_item.text;
                    let images = queued_item.images;
                    let files = queued_item.files;
                    let ts = now_ms();
                    let user_item = TimelineItem::UserMessage {
                        id: Uuid::new_v4().to_string(),
                        text: text.clone(),
                        images: images.clone(),
                        files: files
                            .iter()
                            .map(|file| PromptFile {
                                data_b64: String::new(),
                                mime_type: file.mime_type.clone(),
                                name: file.name.clone(),
                                size: file.size,
                            })
                            .collect(),
                        source: queued_item.source,
                        ts_ms: ts,
                    };
                    let updated_summary = {
                        let mut st = conn_state.lock().await;
                        st.active_message_id = None;
                        st.active_thought_id = None;
                        st.timeline.push(user_item.clone());
                        if queued_item.source.is_user() {
                            st.todo_nudge_allowed = true;
                        }
                        st.todo_created_this_turn = false;
                        st.summary.status = SessionStatus::Running;
                        st.summary.last_error = None;
                        st.summary.updated_at_ms = ts;
                        persist_timeline(&conn_store, &conn_sid, &mut st);
                        st.summary.clone()
                    };
                    let _ = conn_store
                        .update_session_runtime_state(&conn_sid, "busy", true, None, None, ts);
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
                            "This agent does not advertise ACP image input support.".to_string();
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
                            persist_timeline(&conn_store, &conn_sid, &mut st);
                            st.summary.clone()
                        };
                        let _ = conn_store.update_session_runtime_state(
                            &conn_sid, "idle", true, None, None, err_ts,
                        );
                        let _ = conn_events.send(DaemonEvent::TimelineItem {
                            session_id: conn_sid.clone(),
                            item: err_item,
                        });
                        let _ = conn_events.send(DaemonEvent::SessionUpdated { session: updated });
                        // Pause queue drain after error so user can review remaining items
                        while let Ok(pending) = cmd_rx.try_recv() {
                            if matches!(pending, SessionCommand::Stop) {
                                stopped_by_delete = true;
                                break 'cmd_loop;
                            }
                        }
                        break;
                    }

                    let mut blocks: Vec<ContentBlock> =
                        Vec::with_capacity(images.len() + files.len() + 1);
                    if !text.trim().is_empty() || (images.is_empty() && files.is_empty()) {
                        blocks.push(ContentBlock::Text(TextContent::new(text)));
                    }
                    for file in files {
                        let decoded = BASE64.decode(file.data_b64.as_bytes()).unwrap_or_default();
                        let content = String::from_utf8_lossy(&decoded);
                        blocks.push(ContentBlock::Text(TextContent::new(format!(
                            "Attached file: {} ({})\n\n{}",
                            file.name, file.mime_type, content
                        ))));
                    }
                    for img in images {
                        blocks.push(ContentBlock::Image(ImageContent::new(
                            img.data_b64,
                            img.mime_type,
                        )));
                    }

                    let pre_turn_wt_start = {
                        let st = conn_state.lock().await;
                        st.summary
                            .worktree_path
                            .is_none()
                            .then_some(st.timeline.len())
                    };
                    let pre_turn_worktrees = match pre_turn_wt_start {
                        Some(start) => Some((start, list_worktrees(&conn_cwd).await)),
                        None => None,
                    };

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
                        stopped_by_delete = true;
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
                                let (mut updated, has_more_queued) = {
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
                                        let _ =
                                            conn_store.update_session_usage(&conn_sid, usage, ts);
                                    }
                                    let todos = st.todos.snapshot();
                                    let finished =
                                        todos.as_ref().is_none_or(|todos| todos.finished);
                                    let should_nudge = should_send_todo_nudge(
                                        was_cancelled,
                                        st.todo_nudge_allowed,
                                        st.todo_created_this_turn,
                                        !st.prompt_queue.is_empty(),
                                        !st.approvals.is_empty() || !st.elicitations.is_empty(),
                                        room_member,
                                        finished,
                                    );
                                    st.todo_nudge_allowed = false;
                                    st.todo_created_this_turn = false;
                                    if should_nudge && let Some(todos) = todos {
                                        st.prompt_queue.push_back(QueuedPrompt {
                                            id: Uuid::new_v4().to_string(),
                                            text: todo_nudge_prompt(&todos),
                                            images: Vec::new(),
                                            files: Vec::new(),
                                            source: PromptSource::TodoReminder,
                                            created_at_ms: ts,
                                        });
                                    }
                                    let has_more = !st.prompt_queue.is_empty();
                                    st.summary.status = if !was_cancelled && has_more {
                                        SessionStatus::Running
                                    } else {
                                        SessionStatus::Idle
                                    };
                                    st.summary.queued_prompts = st.prompt_queue.len();
                                    st.summary.updated_at_ms = ts;
                                    persist_timeline(&conn_store, &conn_sid, &mut st);
                                    (st.summary.clone(), has_more)
                                };

                                if let Some(fresh) = detect_and_record_adhoc_worktree(
                                    pre_turn_worktrees,
                                    &conn_sid,
                                    &conn_cwd,
                                    &conn_state,
                                    &conn_store,
                                    ts,
                                )
                                .await
                                {
                                    updated = fresh;
                                }

                                if !was_cancelled
                                    && agent == AgentKind::Opencode
                                    && let Some(fresh) = fill_opencode_title_from_list(
                                        supports_list_sessions,
                                        &cx,
                                        &native_sid,
                                        &conn_sid,
                                        &conn_cwd,
                                        &conn_state,
                                        &conn_store,
                                    )
                                    .await
                                {
                                    updated = fresh;
                                }

                                // OpenCode generates the title shortly after the first prompt,
                                // so the first `session/list` can still show its placeholder.
                                if !was_cancelled && agent == AgentKind::Opencode {
                                    let cx = cx.clone();
                                    let native_sid = native_sid.clone();
                                    let session_id = conn_sid.clone();
                                    let cwd = conn_cwd.clone();
                                    let state = Arc::clone(&conn_state);
                                    let store = conn_store.clone();
                                    let events = conn_events.clone();
                                    tokio::spawn(async move {
                                        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                                        if let Some(updated) = fill_opencode_title_from_list(
                                            supports_list_sessions,
                                            &cx,
                                            &native_sid,
                                            &session_id,
                                            &cwd,
                                            &state,
                                            &store,
                                        )
                                        .await
                                        {
                                            let _ = events.send(DaemonEvent::SessionUpdated {
                                                session: updated,
                                            });
                                        }
                                    });
                                }

                                let _ = conn_events.send(DaemonEvent::TimelineItem {
                                    session_id: conn_sid.clone(),
                                    item: done_item,
                                });

                                if !was_cancelled && has_more_queued {
                                    let _ = conn_events
                                        .send(DaemonEvent::SessionUpdated { session: updated });
                                    continue;
                                }

                                let _ = conn_store.update_session_runtime_state(
                                    &conn_sid, "idle", true, None, None, ts,
                                );
                                let _ = conn_events.send(DaemonEvent::SessionUpdated {
                                    session: updated.clone(),
                                });
                                if !was_cancelled && !turn_is_todo_reminder {
                                    emit_notification(
                                        &conn_events,
                                        "turnFinished",
                                        format!("Agent finished · {}", updated.title),
                                        format!("Stop reason: {:?}", resp.stop_reason),
                                        Some(conn_sid.clone()),
                                        Some(session_route(&conn_sid)),
                                    );
                                } else if was_cancelled {
                                    // Drop any stale DrainQueue wakeups queued prior to cancel
                                    while let Ok(pending) = cmd_rx.try_recv() {
                                        if matches!(pending, SessionCommand::Stop) {
                                            stopped_by_delete = true;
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
                                let mut updated = {
                                    let mut st = conn_state.lock().await;
                                    st.turn_active = false;
                                    st.active_message_id = None;
                                    st.active_thought_id = None;
                                    st.todo_nudge_allowed = false;
                                    st.todo_created_this_turn = false;
                                    st.timeline.push(err_item.clone());
                                    st.summary.status = SessionStatus::Error;
                                    st.summary.last_error = Some(err_msg.clone());
                                    st.summary.queued_prompts = st.prompt_queue.len();
                                    st.summary.updated_at_ms = ts;
                                    persist_timeline(&conn_store, &conn_sid, &mut st);
                                    st.summary.clone()
                                };
                                if let Some(fresh) = detect_and_record_adhoc_worktree(
                                    pre_turn_worktrees,
                                    &conn_sid,
                                    &conn_cwd,
                                    &conn_state,
                                    &conn_store,
                                    ts,
                                )
                                .await
                                {
                                    updated = fresh;
                                }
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
                                let _ = conn_events
                                    .send(DaemonEvent::SessionUpdated { session: updated });
                                // Keep remaining queued prompts paused until user resumes
                                while let Ok(pending) = cmd_rx.try_recv() {
                                    if matches!(pending, SessionCommand::Stop) {
                                        stopped_by_delete = true;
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

    pooled.routes.write().await.remove(&native_str);
    sessions_map.write().await.remove(&conn_sid);

    finalize_worker_exit(
        &conn_sid,
        terminated_by_transport,
        stopped_by_delete,
        &conn_state,
        &conn_store,
        &conn_events,
    )
    .await;
}

async fn finalize_worker_exit(
    session_id: &str,
    terminated_by_transport: bool,
    stopped_by_delete: bool,
    state: &Arc<Mutex<SessionState>>,
    store: &Store,
    events: &broadcast::Sender<DaemonEvent>,
) {
    // Never emit a trailing SessionUpdated after the session was deleted; doing so would
    // resurrect it in connected UIs as an "exited" ghost row.
    if stopped_by_delete || store.get_session(session_id).ok().flatten().is_none() {
        return;
    }

    let ts = now_ms();
    if terminated_by_transport {
        // Shared ACP process exited unexpectedly; return session to idle so next prompt respawns cleanly.
        let updated = {
            let mut st = state.lock().await;
            st.turn_active = false;
            st.summary.status = SessionStatus::Idle;
            st.summary.updated_at_ms = ts;
            st.summary.clone()
        };
        let _ = store.update_session_runtime_state(session_id, "idle", false, None, None, ts);
        let _ = events.send(DaemonEvent::SessionUpdated { session: updated });
    } else {
        let updated = {
            let mut st = state.lock().await;
            st.summary.status = SessionStatus::Exited;
            st.summary.updated_at_ms = ts;
            st.summary.clone()
        };
        let _ = store.update_session_runtime_state(session_id, "exited", false, None, None, ts);
        let _ = events.send(DaemonEvent::SessionUpdated { session: updated });
    }
}

async fn detect_and_record_adhoc_worktree(
    pre_turn: Option<(usize, Vec<Worktree>)>,
    session_id: &str,
    cwd: &str,
    state: &Arc<Mutex<SessionState>>,
    store: &Store,
    ts: i64,
) -> Option<SessionSummary> {
    let (timeline_start, before) = pre_turn?;
    {
        let st = state.lock().await;
        if st.summary.worktree_path.is_some() {
            return None;
        }
    }
    let after = list_worktrees(cwd).await;
    let claimed: HashSet<PathBuf> = store
        .list_sessions()
        .unwrap_or_default()
        .into_iter()
        .filter(|s| s.id != session_id)
        .filter_map(|s| s.worktree_path.map(PathBuf::from))
        .collect();
    let turn_text: Vec<String> = {
        let st = state.lock().await;
        let slice = st.timeline.get(timeline_start..).unwrap_or(&[]);
        collect_turn_text(slice)
    };
    let detected = detect_added_worktree(&before, &after, cwd, &claimed, &turn_text)?;
    let _ = store.set_session_worktree(session_id, &detected.path, detected.branch.as_deref(), ts);
    let mut st = state.lock().await;
    if st.summary.worktree_path.is_some() {
        return None;
    }
    st.summary.worktree_path = Some(detected.path);
    st.summary.worktree_branch = detected.branch;
    st.summary.updated_at_ms = ts;
    Some(st.summary.clone())
}

fn collect_turn_text(items: &[TimelineItem]) -> Vec<String> {
    let mut out = Vec::new();
    for item in items {
        match item {
            TimelineItem::ToolCall {
                title,
                raw_input,
                raw_output,
                ..
            } => {
                if !title.is_empty() {
                    out.push(title.clone());
                }
                if let Some(v) = raw_input {
                    out.push(v.to_string());
                }
                if let Some(v) = raw_output {
                    out.push(v.to_string());
                }
            }
            TimelineItem::AgentMessage { text, .. } if !text.is_empty() => {
                out.push(text.clone());
            }
            _ => {}
        }
    }
    out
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
        persist_timeline(store, session_id, &mut st);
        st.summary.clone()
    };
    let _ =
        store.update_session_runtime_state(session_id, "error", false, None, Some(&message), ts);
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
    keys.iter()
        .find_map(|k| map.get(*k).and_then(|v| v.as_u64()))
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
    if let Some(v) = read_u64_keys(
        obj,
        &[
            "contextSize",
            "context_size",
            "contextWindow",
            "context_window",
        ],
    ) {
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
        read_u64_keys(
            obj,
            &[
                "inputTokens",
                "input_tokens",
                "promptTokens",
                "prompt_tokens",
            ],
        ),
        &mut changed,
    );
    apply_tok(
        &mut target.output_tokens,
        read_u64_keys(
            obj,
            &[
                "outputTokens",
                "output_tokens",
                "completionTokens",
                "completion_tokens",
            ],
        ),
        &mut changed,
    );
    apply_tok(
        &mut target.thought_tokens,
        read_u64_keys(
            obj,
            &[
                "thoughtTokens",
                "thought_tokens",
                "reasoningTokens",
                "reasoning_tokens",
            ],
        ),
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
    // During ACP `session/load`, agents may replay historical message/tool chunks that are
    // already persisted in SQLite `acp_events`. Ignore replayed content chunks while still
    // capturing `ConfigOptionUpdate` and `UsageUpdate`.
    let is_replaying = state.lock().await.replaying_load;
    match update {
        SessionUpdate::AgentMessageChunk(chunk) => {
            if is_replaying {
                return;
            }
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
                        st.mark_dirty_cursor(format!("agent:{id}"));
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
            if is_replaying {
                return;
            }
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
                        st.mark_dirty_cursor(format!("thought:{id}"));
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
            if is_replaying {
                return;
            }
            let (cwd, worktree) = {
                let st = state.lock().await;
                (st.summary.cwd.clone(), st.summary.worktree_path.clone())
            };
            let images = crate::tool_images::from_tool_call(
                tc.raw_input.as_ref(),
                tc.raw_output.as_ref(),
                &cwd,
                worktree.as_deref(),
            );
            let item = TimelineItem::ToolCall {
                tool_call_id: tc.tool_call_id.0.to_string(),
                title: tc.title,
                kind: format!("{:?}", tc.kind).to_lowercase(),
                status: format!("{:?}", tc.status).to_lowercase(),
                raw_input: tc.raw_input,
                raw_output: tc.raw_output,
                images,
                ts_ms: ts,
            };
            let (change, todo_snapshot, title) = {
                let mut st = state.lock().await;
                st.active_message_id = None;
                st.active_thought_id = None;
                st.timeline.push(item.clone());
                let agent = st.summary.agent;
                let change = todos::observe_item(&mut st.todos, agent, &item, ts);
                if change.created {
                    st.todo_created_this_turn = true;
                }
                let snapshot = if change.changed {
                    st.todos.snapshot()
                } else {
                    None
                };
                (change, snapshot, st.summary.title.clone())
            };
            let _ = events.send(DaemonEvent::TimelineItem {
                session_id: session_id.to_string(),
                item,
            });
            if change.changed {
                let _ = events.send(DaemonEvent::SessionTodosUpdated {
                    session_id: session_id.to_string(),
                    todos: todo_snapshot.clone(),
                });
            }
            if change.newly_finished
                && let Some(todos) = todo_snapshot.as_ref()
            {
                emit_todos_completed(events, session_id, &title, todos);
            }
        }
        SessionUpdate::ToolCallUpdate(upd) => {
            if is_replaying {
                return;
            }
            let tc_id = upd.tool_call_id.0.to_string();
            let mut updated_item = {
                let mut st = state.lock().await;
                st.active_message_id = None;
                st.active_thought_id = None;
                let out = if let Some(existing) = st.timeline.iter_mut().rev().find(|i| {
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
                        tool_call_id: tc_id.clone(),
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
                        images: Vec::new(),
                        ts_ms: ts,
                    };
                    st.timeline.push(item.clone());
                    item
                };
                st.mark_dirty_cursor(format!("tool:{tc_id}"));
                out
            };

            if let TimelineItem::ToolCall {
                raw_input,
                raw_output,
                images,
                ..
            } = &mut updated_item
            {
                let (cwd, worktree) = {
                    let st = state.lock().await;
                    (st.summary.cwd.clone(), st.summary.worktree_path.clone())
                };
                let found = crate::tool_images::from_tool_call(
                    raw_input.as_ref(),
                    raw_output.as_ref(),
                    &cwd,
                    worktree.as_deref(),
                );
                if !found.is_empty() {
                    *images = found.clone();
                    let mut st = state.lock().await;
                    if let Some(TimelineItem::ToolCall { images: stored, .. }) =
                        st.timeline.iter_mut().rev().find(|item| {
                            matches!(item, TimelineItem::ToolCall { tool_call_id, .. } if *tool_call_id == tc_id)
                        })
                    {
                        *stored = found;
                    }
                    st.mark_dirty_cursor(format!("tool:{tc_id}"));
                }
            }

            let (change, todo_snapshot, title) = {
                let mut st = state.lock().await;
                let agent = st.summary.agent;
                let change = todos::observe_item(&mut st.todos, agent, &updated_item, ts);
                if change.created {
                    st.todo_created_this_turn = true;
                }
                let snapshot = if change.changed {
                    st.todos.snapshot()
                } else {
                    None
                };
                (change, snapshot, st.summary.title.clone())
            };

            let _ = events.send(DaemonEvent::TimelineItem {
                session_id: session_id.to_string(),
                item: updated_item,
            });
            if change.changed {
                let _ = events.send(DaemonEvent::SessionTodosUpdated {
                    session_id: session_id.to_string(),
                    todos: todo_snapshot.clone(),
                });
            }
            if change.newly_finished
                && let Some(todos) = todo_snapshot.as_ref()
            {
                emit_todos_completed(events, session_id, &title, todos);
            }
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
            let (updated, model_snap, effort_snap, opts_snap) = {
                let mut st = state.lock().await;
                apply_config_options_to_summary(&mut st.summary, opts);
                st.summary.updated_at_ms = ts;
                (
                    st.summary.clone(),
                    st.summary.model.clone(),
                    st.summary.effort.clone(),
                    st.summary.config_options.clone(),
                )
            };
            let _ = store.update_session_model_and_effort(
                session_id,
                model_snap.as_deref(),
                effort_snap.as_deref(),
                ts,
            );
            if !opts_snap.is_empty() {
                let _ = store.update_session_config_options(session_id, &opts_snap, ts);
            }
            let _ = store.set_session_mode(session_id, updated.mode.as_deref());
            let _ = events.send(DaemonEvent::SessionUpdated { session: updated });
        }
        SessionUpdate::AvailableCommandsUpdate(upd) => {
            apply_available_commands(
                session_id,
                convert_available_commands(upd.available_commands),
                state,
                store,
                events,
            )
            .await;
        }
        // The agent names its session (Claude Code from the first prompt, Codex its thread name,
        // also on `session/load`). A null title clears nothing: the current one stays.
        SessionUpdate::SessionInfoUpdate(info) => {
            let MaybeUndefined::Value(raw) = info.title else {
                return;
            };
            let Some(title) = clean_agent_title(&raw) else {
                return;
            };
            if !matches!(store.set_agent_session_title(session_id, &title), Ok(true)) {
                return;
            }
            let updated = {
                let mut st = state.lock().await;
                st.summary.title = title;
                st.summary.title_source = TitleSource::Agent;
                st.summary.updated_at_ms = ts;
                st.summary.clone()
            };
            let _ = events.send(DaemonEvent::SessionUpdated { session: updated });
        }
        _ => {}
    }
}

fn todo_status_label(status: TodoStatus) -> &'static str {
    match status {
        TodoStatus::Pending => "pending",
        TodoStatus::InProgress => "in_progress",
        TodoStatus::Completed => "completed",
        TodoStatus::Skipped => "skipped",
        TodoStatus::Failed => "failed",
        TodoStatus::Cancelled => "cancelled",
    }
}

/// A single reminder after a user turn creates a todo list that is still open when the turn ends.
#[allow(clippy::too_many_arguments)]
fn should_send_todo_nudge(
    was_cancelled: bool,
    allowed: bool,
    created_this_turn: bool,
    has_queued_prompts: bool,
    has_pending_asks: bool,
    room_member: bool,
    finished: bool,
) -> bool {
    !was_cancelled
        && allowed
        && created_this_turn
        && !has_queued_prompts
        && !has_pending_asks
        && !room_member
        && !finished
}

fn todo_nudge_prompt(todos: &SessionTodos) -> String {
    let mut items = String::new();
    for item in todos.items.iter().take(20) {
        items.push_str(&format!(
            "- [{}] {}\n",
            todo_status_label(item.status),
            item.title
        ));
    }
    if todos.items.len() > 20 {
        items.push_str(&format!("- … and {} more\n", todos.items.len() - 20));
    }
    format!(
        "Leash todo reminder: you created a todo list this turn, but it is still open.\n\n{items}\nUpdate the todo list now to match reality: mark completed, skipped, failed or cancelled items, and leave at most one item in progress. Do not continue working on the task; update the list and stop."
    )
}

fn emit_todos_completed(
    events: &broadcast::Sender<DaemonEvent>,
    session_id: &str,
    title: &str,
    todos: &SessionTodos,
) {
    let reached_all = todos.completed == todos.total;
    let body = if todos.total == 1 && reached_all {
        "Task done".to_string()
    } else if reached_all {
        format!("All {} tasks done", todos.total)
    } else {
        format!("{} of {} tasks done", todos.completed, todos.total)
    };
    emit_notification(
        events,
        "todosCompleted",
        format!(
            "{} · {title}",
            if reached_all {
                "Tasks done"
            } else {
                "Tasks finished"
            }
        ),
        body,
        Some(session_id.to_string()),
        Some(session_route(session_id)),
    );
}

const MAX_AGENT_TITLE_CHARS: usize = 120;

/// One line, whitespace collapsed, at most [`MAX_AGENT_TITLE_CHARS`]; `None` when empty.
fn clean_agent_title(raw: &str) -> Option<String> {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }
    if collapsed.chars().count() <= MAX_AGENT_TITLE_CHARS {
        return Some(collapsed);
    }
    let cut: String = collapsed.chars().take(MAX_AGENT_TITLE_CHARS - 1).collect();
    Some(format!("{}…", cut.trim_end()))
}

/// OpenCode's ACP adapter lists a generated title through `session/list` instead of sending
/// `SessionInfoUpdate.title`. Only a default title is filled: a rename, or a title the agent
/// already reported, wins.
fn listed_opencode_title(
    agent: AgentKind,
    title_source: TitleSource,
    sessions: &[AcpSessionInfo],
    native_session_id: &str,
) -> Option<String> {
    if agent != AgentKind::Opencode || title_source != TitleSource::Default {
        return None;
    }
    let listed = sessions
        .iter()
        .find(|s| s.session_id.0.as_ref() == native_session_id)?;
    let title = clean_agent_title(listed.title.as_deref()?)?;
    // OpenCode creates sessions with this placeholder and replaces it shortly after the first
    // prompt; taking it would make the placeholder look agent-named and block the real title.
    if title.starts_with("New session - ") {
        return None;
    }
    Some(title)
}

/// Fills an OpenCode session's default title from `session/list` and returns the updated summary.
async fn fill_opencode_title_from_list(
    supports_list_sessions: bool,
    cx: &ConnectionTo<Agent>,
    native_sid: &AcpSessionId,
    session_id: &str,
    cwd: &str,
    state: &Arc<Mutex<SessionState>>,
    store: &Store,
) -> Option<SessionSummary> {
    if !supports_list_sessions {
        return None;
    }
    let title_source = state.lock().await.summary.title_source;
    if title_source != TitleSource::Default {
        return None;
    }
    let request = ListSessionsRequest::new().cwd(PathBuf::from(cwd));
    let response = match tokio::time::timeout(
        std::time::Duration::from_secs(5),
        cx.send_request(request).block_task(),
    )
    .await
    {
        Ok(Ok(response)) => response,
        Ok(Err(err)) => {
            warn!(session = %session_id, %err, "could not list OpenCode sessions for a title");
            return None;
        }
        Err(_) => {
            warn!(session = %session_id, "listing OpenCode sessions timed out");
            return None;
        }
    };
    let title = listed_opencode_title(
        AgentKind::Opencode,
        title_source,
        &response.sessions,
        native_sid.0.as_ref(),
    )?;
    let mut st = state.lock().await;
    // A title notification may have arrived while `session/list` was in flight.
    if st.summary.title_source != TitleSource::Default {
        return None;
    }
    if !matches!(store.set_agent_session_title(session_id, &title), Ok(true)) {
        return None;
    }
    st.summary.title = title;
    st.summary.title_source = TitleSource::Agent;
    st.summary.updated_at_ms = now_ms();
    Some(st.summary.clone())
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

/// ACP advertises skills as ordinary commands, so the list contains both. Providers mark them
/// differently; names are also classified against the global skill directories later.
fn convert_available_commands(commands: Vec<AvailableCommand>) -> Vec<AgentCommandInfo> {
    commands
        .into_iter()
        .map(|cmd| {
            let kind = available_command_kind(&cmd);
            AgentCommandInfo {
                name: cmd.name,
                description: cmd.description,
                input_hint: cmd.input.and_then(|input| match input {
                    AvailableCommandInput::Unstructured(text) => Some(text.hint),
                    _ => None,
                }),
                kind,
            }
        })
        .collect()
}

fn available_command_kind(cmd: &AvailableCommand) -> AgentCommandKind {
    if cmd.name.starts_with('$') || cmd.name.starts_with("skill:") {
        return AgentCommandKind::Skill;
    }
    let Some(meta) = cmd.meta.as_ref() else {
        return AgentCommandKind::Command;
    };
    if meta.get("commandType").and_then(|value| value.as_str()) == Some("Skill") {
        return AgentCommandKind::Skill;
    }
    if meta
        .get("jetbrains")
        .and_then(|value| value.get("air"))
        .and_then(|value| value.get("kind"))
        .and_then(|value| value.as_str())
        == Some("skill")
    {
        return AgentCommandKind::Skill;
    }
    AgentCommandKind::Command
}

/// Classifies known skills and, for OpenCode, appends the global skills its adapter doesn't list.
fn with_skills(mut summary: SessionSummary) -> SessionSummary {
    agent_skills::apply_skill_metadata(&mut summary);
    summary
}

async fn apply_available_commands(
    session_id: &str,
    commands: Vec<AgentCommandInfo>,
    state: &Arc<Mutex<SessionState>>,
    store: &Store,
    events: &broadcast::Sender<DaemonEvent>,
) {
    let ts = now_ms();
    let agent = state.lock().await.summary.agent;
    let catalog = agent_skills::global_skill_catalog();
    // Persist only what the agent advertised; OpenCode's global skills are added again on read
    // and on every update, so edits on disk stay visible and stale skills fall away.
    let mut stored = commands;
    catalog.classify(&mut stored);
    let stored = agent_skills::dedupe_commands(stored);
    let display = if agent == AgentKind::Opencode {
        agent_skills::merge_skill_commands(stored.clone(), catalog.opencode_skills().to_vec())
    } else {
        stored.clone()
    };
    let updated = {
        let mut st = state.lock().await;
        st.summary.available_commands = display;
        st.summary.updated_at_ms = ts;
        st.summary.clone()
    };
    let _ = store.update_session_available_commands(session_id, &stored, ts);
    let _ = events.send(DaemonEvent::SessionUpdated { session: updated });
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
    // The value, not the label: forms and the status line match it against the mode choices.
    if let Some(mode_opt) = opts.iter().find(|o| is_config_category(o, "mode")) {
        summary.mode = Some(mode_opt.current_value.clone());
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
    let (updated, model_snap, effort_snap, opts_snap) = {
        let mut st = state.lock().await;
        apply_config_options_to_summary(&mut st.summary, opts);
        st.summary.updated_at_ms = ts;
        (
            st.summary.clone(),
            st.summary.model.clone(),
            st.summary.effort.clone(),
            st.summary.config_options.clone(),
        )
    };
    let _ = store.update_session_model_and_effort(
        session_id,
        model_snap.as_deref(),
        effort_snap.as_deref(),
        ts,
    );
    if !opts_snap.is_empty() {
        let _ = store.update_session_config_options(session_id, &opts_snap, ts);
    }
    let _ = store.set_session_mode(session_id, updated.mode.as_deref());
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
    fn session_defaults_come_from_the_agent_config() {
        let mut cfg = LeashConfig::default();
        cfg.agents.codex.model = "gpt-5".into();
        cfg.agents.codex.effort = "high".into();

        assert_eq!(
            session_defaults(&cfg, AgentKind::Codex, None, None),
            (Some("gpt-5".into()), Some("high".into()))
        );
        assert_eq!(
            session_defaults(
                &cfg,
                AgentKind::Codex,
                Some("gpt-5-mini".into()),
                Some("low".into())
            ),
            (Some("gpt-5-mini".into()), Some("low".into()))
        );
        assert_eq!(
            session_defaults(&cfg, AgentKind::Claude, None, None),
            (None, None)
        );
    }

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
    fn eval_accumulator_collects_text_and_enforces_usd_budget() {
        use agent_client_protocol::v1::schema::{ContentChunk, Cost};

        let mut acc = EvalTurnAccumulator::new(0.05);
        assert!(
            !acc.apply(SessionUpdate::AgentMessageChunk(ContentChunk::new(
                ContentBlock::Text(TextContent::new(r#"{"shouldFix":true,"#)),
            )))
        );
        assert!(!acc.apply(SessionUpdate::UsageUpdate(
            UsageUpdate::new(1000, 200_000).cost(Cost::new(0.02, "USD")),
        )));
        assert_eq!(acc.cost_usd, Some(0.02));
        assert!(!acc.budget_exceeded);

        assert!(
            !acc.apply(SessionUpdate::AgentMessageChunk(ContentChunk::new(
                ContentBlock::Text(TextContent::new(r#""reason":"ok","items":[]}"#)),
            )))
        );
        assert!(acc.apply(SessionUpdate::UsageUpdate(
            UsageUpdate::new(4000, 200_000).cost(Cost::new(0.08, "USD")),
        )));
        assert!(acc.budget_exceeded);
        assert_eq!(acc.cost_usd, Some(0.08));
        assert_eq!(acc.text, r#"{"shouldFix":true,"reason":"ok","items":[]}"#);

        // Zero budget disables the cap.
        let mut unlimited = EvalTurnAccumulator::new(0.0);
        assert!(!unlimited.apply(SessionUpdate::UsageUpdate(
            UsageUpdate::new(4000, 200_000).cost(Cost::new(9.99, "USD")),
        )));
        assert!(!unlimited.budget_exceeded);
    }

    #[test]
    fn cleans_agent_titles() {
        assert_eq!(
            clean_agent_title("  Fix\n the   login "),
            Some("Fix the login".into())
        );
        assert_eq!(clean_agent_title(" \n "), None);
        let long = clean_agent_title(&"word ".repeat(60)).unwrap();
        assert_eq!(long.chars().count(), MAX_AGENT_TITLE_CHARS);
        assert!(long.ends_with('…'));
    }

    #[test]
    fn takes_an_opencode_title_from_session_list_only_for_a_default_title() {
        let sessions = vec![
            AcpSessionInfo::new(AcpSessionId::new("other"), "/tmp").title("Other session"),
            AcpSessionInfo::new(AcpSessionId::new("native"), "/tmp").title("  Fix\n the login "),
            AcpSessionInfo::new(AcpSessionId::new("placeholder"), "/tmp")
                .title("New session - 2026-12-02T23:48:10.158Z"),
            AcpSessionInfo::new(AcpSessionId::new("untitled"), "/tmp"),
        ];
        let listed = |agent, source, id| listed_opencode_title(agent, source, &sessions, id);

        assert_eq!(
            listed(AgentKind::Opencode, TitleSource::Default, "native"),
            Some("Fix the login".into())
        );
        assert_eq!(
            listed(AgentKind::Opencode, TitleSource::Default, "placeholder"),
            None
        );
        assert_eq!(
            listed(AgentKind::Opencode, TitleSource::Default, "untitled"),
            None
        );
        assert_eq!(
            listed(AgentKind::Opencode, TitleSource::Default, "missing"),
            None
        );
        assert_eq!(
            listed(AgentKind::Claude, TitleSource::Default, "native"),
            None
        );
        assert_eq!(
            listed(AgentKind::Opencode, TitleSource::Explicit, "native"),
            None
        );
        assert_eq!(
            listed(AgentKind::Opencode, TitleSource::Agent, "native"),
            None
        );
    }

    #[tokio::test]
    async fn takes_the_agents_title_unless_named_explicitly() {
        use agent_client_protocol::v1::schema::SessionInfoUpdate;

        let store = Store::open_in_memory().unwrap();
        for (id, title, source) in [
            ("auto", "Claude Code · tmp", TitleSource::Default),
            ("watch", "web#42", TitleSource::Explicit),
        ] {
            store
                .upsert_session_titled(
                    id,
                    AgentKind::Claude,
                    RuntimeKind::Acp,
                    "/tmp",
                    Some(title),
                    source,
                    None,
                    None,
                    None,
                    None,
                    None,
                    true,
                    1,
                )
                .unwrap();
        }
        let (events, mut rx) = broadcast::channel(8);
        let state_for = |id: &str| {
            Arc::new(Mutex::new(SessionState {
                summary: store.get_session(id).unwrap().unwrap(),
                timeline: Vec::new(),
                persisted_len: 0,
                dirty_cursors: HashSet::new(),
                approvals: HashMap::new(),
                elicitations: HashMap::new(),
                prompt_queue: VecDeque::new(),
                turn_active: false,
                replaying_load: false,
                active_message_id: None,
                active_thought_id: None,
                todos: Default::default(),
                todo_nudge_allowed: false,
                todo_created_this_turn: false,
            }))
        };
        let titled = |title: &str| {
            SessionUpdate::SessionInfoUpdate(SessionInfoUpdate::new().title(title.to_string()))
        };

        let auto = state_for("auto");
        handle_session_update("auto", titled(" Fix flaky\nlogin "), &auto, &store, &events).await;
        assert_eq!(auto.lock().await.summary.title, "Fix flaky login");
        assert_eq!(auto.lock().await.summary.title_source, TitleSource::Agent);
        assert_eq!(
            store.get_session("auto").unwrap().unwrap().title,
            "Fix flaky login"
        );
        match rx.try_recv().unwrap() {
            DaemonEvent::SessionUpdated { session } => assert_eq!(session.title, "Fix flaky login"),
            other => panic!("unexpected event {other:?}"),
        }
        // A cleared title keeps the current one.
        let cleared = SessionUpdate::SessionInfoUpdate(SessionInfoUpdate::new().title(None));
        handle_session_update("auto", cleared, &auto, &store, &events).await;
        assert_eq!(auto.lock().await.summary.title, "Fix flaky login");

        let watch = state_for("watch");
        handle_session_update("watch", titled("Something else"), &watch, &store, &events).await;
        assert_eq!(watch.lock().await.summary.title, "web#42");
        assert_eq!(store.get_session("watch").unwrap().unwrap().title, "web#42");
        assert!(rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn stores_the_available_commands_the_agent_advertises() {
        use agent_client_protocol::v1::schema::{
            AvailableCommand, AvailableCommandsUpdate, UnstructuredCommandInput,
        };

        let store = Store::open_in_memory().unwrap();
        store
            .upsert_session_titled(
                "s1",
                AgentKind::Agy,
                RuntimeKind::Acp,
                "/tmp",
                Some("Commands"),
                TitleSource::Explicit,
                None,
                None,
                None,
                None,
                None,
                true,
                1,
            )
            .unwrap();
        let state = Arc::new(Mutex::new(SessionState {
            summary: store.get_session("s1").unwrap().unwrap(),
            timeline: Vec::new(),
            persisted_len: 0,
            dirty_cursors: HashSet::new(),
            approvals: HashMap::new(),
            elicitations: HashMap::new(),
            prompt_queue: VecDeque::new(),
            turn_active: false,
            replaying_load: false,
            active_message_id: None,
            active_thought_id: None,
            todos: Default::default(),
            todo_nudge_allowed: false,
            todo_created_this_turn: false,
        }));
        let (events, mut rx) = broadcast::channel(8);

        let update = SessionUpdate::AvailableCommandsUpdate(AvailableCommandsUpdate::new(vec![
            AvailableCommand::new("deploy", "Deploy the app").input(
                AvailableCommandInput::Unstructured(UnstructuredCommandInput::new("environment")),
            ),
            AvailableCommand::new("status", "Show status"),
        ]));
        handle_session_update("s1", update, &state, &store, &events).await;

        let expected = vec![
            AgentCommandInfo {
                name: "deploy".into(),
                description: "Deploy the app".into(),
                input_hint: Some("environment".into()),
                kind: AgentCommandKind::Command,
            },
            AgentCommandInfo {
                name: "status".into(),
                description: "Show status".into(),
                input_hint: None,
                kind: AgentCommandKind::Command,
            },
        ];
        assert_eq!(state.lock().await.summary.available_commands, expected);
        assert_eq!(
            store.get_session("s1").unwrap().unwrap().available_commands,
            expected
        );
        match rx.try_recv().unwrap() {
            DaemonEvent::SessionUpdated { session } => {
                assert_eq!(session.available_commands, expected)
            }
            other => panic!("unexpected event {other:?}"),
        }
    }

    #[test]
    fn recognizes_provider_skill_markers() {
        assert_eq!(
            available_command_kind(&AvailableCommand::new("review", "Review")),
            AgentCommandKind::Command
        );
        assert_eq!(
            available_command_kind(&AvailableCommand::new("$pdf", "PDF")),
            AgentCommandKind::Skill
        );
        assert_eq!(
            available_command_kind(&AvailableCommand::new("skill:pdf", "PDF")),
            AgentCommandKind::Skill
        );
        let mut meta = Meta::new();
        meta.insert("commandType".into(), serde_json::json!("Skill"));
        assert_eq!(
            available_command_kind(&AvailableCommand::new("pdf", "PDF").meta(meta)),
            AgentCommandKind::Skill
        );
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
            title_source: TitleSource::Default,
            status: SessionStatus::Idle,
            paused: false,
            manual: false,
            mode: None,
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
            pending_elicitations: 0,
            queued_prompts: 0,
            usage: None,
            config_options: Vec::new(),
            available_commands: Vec::new(),
            project_id: None,
            project_origin: None,
            archived_at: None,
        };
        apply_config_options_to_summary(&mut summary, converted);
        assert_eq!(summary.model.as_deref(), Some("Gemini 4 Neon"));
        assert_eq!(summary.effort.as_deref(), Some("High"));
        assert_eq!(summary.config_options.len(), 2);
    }

    #[test]
    fn nudges_only_new_unfinished_lists_from_armed_user_turns() {
        let nudge = |cancelled, allowed, created, queued, asks, room_member, finished| {
            should_send_todo_nudge(
                cancelled,
                allowed,
                created,
                queued,
                asks,
                room_member,
                finished,
            )
        };
        assert!(nudge(false, true, true, false, false, false, false));
        assert!(!nudge(true, true, true, false, false, false, false));
        assert!(!nudge(false, false, true, false, false, false, false));
        assert!(!nudge(false, true, false, false, false, false, false));
        assert!(!nudge(false, true, true, true, false, false, false));
        assert!(!nudge(false, true, true, false, true, false, false));
        assert!(!nudge(false, true, true, false, false, true, false));
        assert!(!nudge(false, true, true, false, false, false, true));
    }

    #[test]
    fn formats_a_todo_nudge_with_the_open_items() {
        use leash_protocol::{SessionTodo, TodoStatus};

        let text = todo_nudge_prompt(&SessionTodos {
            items: vec![
                SessionTodo {
                    title: "Inspect the code".into(),
                    status: TodoStatus::InProgress,
                },
                SessionTodo {
                    title: "Run the tests".into(),
                    status: TodoStatus::Pending,
                },
            ],
            total: 2,
            completed: 0,
            current: Some("Inspect the code".into()),
            finished: false,
            completed_at_ms: None,
        });
        assert!(text.contains("[in_progress] Inspect the code"));
        assert!(text.contains("[pending] Run the tests"));
        assert!(text.contains("Do not continue working"));
    }

    #[tokio::test]
    async fn emits_todos_completed_with_a_session_link() {
        use leash_protocol::{SessionTodo, TodoStatus};

        let (events, mut rx) = broadcast::channel(4);
        let todos = SessionTodos {
            items: vec![SessionTodo {
                title: "Ship it".into(),
                status: TodoStatus::Completed,
            }],
            total: 1,
            completed: 1,
            current: None,
            finished: true,
            completed_at_ms: Some(1),
        };
        emit_todos_completed(&events, "s1", "My session", &todos);
        match rx.recv().await.unwrap() {
            DaemonEvent::Notification {
                event,
                title,
                body,
                link,
                ..
            } => {
                assert_eq!(event, "todosCompleted");
                assert_eq!(title, "Tasks done · My session");
                assert_eq!(body, "Task done");
                assert_eq!(link.as_deref(), Some("session/s1"));
            }
            other => panic!("expected a notification, got {other:?}"),
        }
    }

    #[test]
    fn advertises_form_elicitation_capability() {
        let capabilities = ClientCapabilities::new()
            .elicitation(ElicitationCapabilities::new().form(ElicitationFormCapabilities::new()));
        let request = InitializeRequest::new(ProtocolVersion::V1).client_capabilities(capabilities);
        let json = serde_json::to_value(&request).unwrap();
        assert_eq!(
            json["clientCapabilities"]["elicitation"]["form"],
            serde_json::json!({})
        );
    }

    #[test]
    fn elicitation_values_round_trip_flat_json_types() {
        assert_eq!(
            elicitation_content_value(serde_json::json!("blue")),
            Some(ElicitationContentValue::String("blue".into()))
        );
        assert_eq!(
            elicitation_content_value(serde_json::json!(3)),
            Some(ElicitationContentValue::Integer(3))
        );
        assert_eq!(
            elicitation_content_value(serde_json::json!(1.5)),
            Some(ElicitationContentValue::Number(1.5))
        );
        assert_eq!(
            elicitation_content_value(serde_json::json!(true)),
            Some(ElicitationContentValue::Boolean(true))
        );
        assert_eq!(
            elicitation_content_value(serde_json::json!(["a", "b"])),
            Some(ElicitationContentValue::StringArray(vec![
                "a".into(),
                "b".into()
            ]))
        );
        assert_eq!(
            elicitation_content_value(serde_json::json!({ "nested": 1 })),
            None
        );
        assert_eq!(elicitation_content_value(serde_json::json!([1, 2])), None);
    }

    #[test]
    fn redacts_secret_answers_before_storing() {
        let schema = serde_json::json!({
            "type": "object",
            "properties": {
                "token": { "type": "string", "_meta": { "codex": { "isSecret": true } } },
                "token_note": { "type": "string", "_meta": { "codex": { "isSecret": true } } },
                "env": { "type": "string", "_meta": { "codex": { "isSecret": false } } }
            }
        });
        let stored = redact_secret_answers(
            &schema,
            serde_json::json!({ "token": "s3cret", "env": "Staging" }),
        );
        assert_eq!(
            stored,
            serde_json::json!({ "token": SECRET_ANSWER_MASK, "env": "Staging" })
        );
    }

    #[test]
    fn reads_codex_question_deadline() {
        let meta = |value: serde_json::Value| value.as_object().cloned().unwrap();
        assert_eq!(
            elicitation_deadline(
                Some(&meta(
                    serde_json::json!({ "codex": { "autoResolutionMs": 30000 } })
                )),
                1_000
            ),
            Some(31_000)
        );
        assert_eq!(
            elicitation_deadline(
                Some(&meta(
                    serde_json::json!({ "codex": { "autoResolutionMs": null } })
                )),
                1_000
            ),
            None
        );
        assert_eq!(
            elicitation_deadline(
                Some(&meta(
                    serde_json::json!({ "codex": { "delivery": "async" } })
                )),
                1_000
            ),
            None
        );
        assert_eq!(elicitation_deadline(None, 1_000), None);
    }

    #[tokio::test]
    async fn withdraws_a_question_the_agent_stopped_waiting_for() {
        let store = Store::open_in_memory().unwrap();
        store
            .upsert_session_titled(
                "s1",
                AgentKind::Codex,
                RuntimeKind::Acp,
                "/tmp",
                Some("Codex"),
                TitleSource::Default,
                None,
                None,
                None,
                None,
                None,
                true,
                1,
            )
            .unwrap();
        let question = |request_id: &str| PendingElicitation {
            request_id: request_id.into(),
            session_id: "s1".into(),
            tool_call_id: None,
            message: "Pick one".into(),
            requested_schema: serde_json::json!({ "type": "object", "properties": {} }),
            created_at_ms: 1,
            expires_at_ms: Some(2),
        };
        let timeline_item = |request_id: &str| TimelineItem::ElicitationRequest {
            request_id: request_id.into(),
            tool_call_id: None,
            message: "Pick one".into(),
            requested_schema: serde_json::json!({ "type": "object", "properties": {} }),
            resolved_action: None,
            resolved_content: None,
            ts_ms: 1,
        };
        let mut summary = store.get_session("s1").unwrap().unwrap();
        summary.pending_elicitations = 2;
        let state = Arc::new(Mutex::new(SessionState {
            summary,
            timeline: vec![timeline_item("q1"), timeline_item("q2")],
            persisted_len: 0,
            dirty_cursors: HashSet::new(),
            approvals: HashMap::new(),
            elicitations: ["q1", "q2"]
                .into_iter()
                .map(|id| {
                    (
                        id.to_string(),
                        ElicitationSlot {
                            elicitation: question(id),
                            responder_tx: None,
                        },
                    )
                })
                .collect(),
            prompt_queue: VecDeque::new(),
            turn_active: false,
            replaying_load: false,
            active_message_id: None,
            active_thought_id: None,
            todos: Default::default(),
            todo_nudge_allowed: false,
            todo_created_this_turn: false,
        }));
        let (events, mut rx) = broadcast::channel(8);

        withdraw_elicitation(&state, &store, &events, "q1").await;

        {
            let st = state.lock().await;
            assert!(!st.elicitations.contains_key("q1"));
            assert!(st.elicitations.contains_key("q2"));
            assert_eq!(st.summary.pending_elicitations, 1);
            let actions: Vec<_> = st
                .timeline
                .iter()
                .map(|item| match item {
                    TimelineItem::ElicitationRequest {
                        resolved_action, ..
                    } => *resolved_action,
                    _ => unreachable!(),
                })
                .collect();
            assert_eq!(actions, vec![Some(ElicitationAction::Cancel), None]);
        }
        // The resolution reached SQLite without duplicating the already-persisted items.
        assert_eq!(store.load_acp_timeline("s1").unwrap().len(), 2);
        match rx.try_recv().unwrap() {
            DaemonEvent::ElicitationResolved {
                request_id, action, ..
            } => {
                assert_eq!(request_id, "q1");
                assert_eq!(action, ElicitationAction::Cancel);
            }
            other => panic!("unexpected event {other:?}"),
        }
        assert!(matches!(
            rx.try_recv().unwrap(),
            DaemonEvent::SessionUpdated { .. }
        ));

        // A question that was answered meanwhile is not touched again.
        withdraw_elicitation(&state, &store, &events, "q1").await;
        assert!(rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn records_adhoc_worktree_detected_after_turn() {
        let tmp = std::env::temp_dir().join(format!("leash-acp-wt-test-{}", Uuid::new_v4()));
        let repo = tmp.join("repo");
        let adhoc = tmp.join("agent-wt");
        std::fs::create_dir_all(&repo).unwrap();

        let run_git = |args: &[&str]| {
            let status = std::process::Command::new("git")
                .current_dir(&repo)
                .args(args)
                .status()
                .unwrap();
            assert!(status.success(), "git {args:?} failed");
        };
        run_git(&["init"]);
        run_git(&["config", "user.email", "test@leash.dev"]);
        run_git(&["config", "user.name", "Leash Test"]);
        std::fs::write(repo.join("README.md"), "hello\n").unwrap();
        run_git(&["add", "README.md"]);
        run_git(&["commit", "-m", "init"]);

        let repo_str = repo.display().to_string();
        let store = Store::open_in_memory().unwrap();
        store
            .upsert_session_titled(
                "s-wt",
                AgentKind::Claude,
                RuntimeKind::Acp,
                &repo_str,
                Some("Claude Code · repo"),
                TitleSource::Default,
                None,
                None,
                None,
                None,
                None,
                true,
                1,
            )
            .unwrap();
        let summary = store.get_session("s-wt").unwrap().unwrap();

        let before = list_worktrees(&repo_str).await;
        let state = Arc::new(Mutex::new(SessionState {
            summary,
            timeline: vec![TimelineItem::ToolCall {
                tool_call_id: "tc1".into(),
                title: "git worktree add".into(),
                kind: "execute".into(),
                status: "completed".into(),
                raw_input: Some(
                    serde_json::json!({ "command": "git worktree add -b feat/agent-wt ../agent-wt" }),
                ),
                raw_output: None,
                images: Vec::new(),
                ts_ms: 2,
            }],
            persisted_len: 0,
            dirty_cursors: HashSet::new(),
            approvals: HashMap::new(),
            elicitations: HashMap::new(),
            prompt_queue: VecDeque::new(),
            turn_active: false,
            replaying_load: false,
            active_message_id: None,
            active_thought_id: None,
            todos: Default::default(),
            todo_nudge_allowed: false,
            todo_created_this_turn: false,
        }));

        run_git(&[
            "worktree",
            "add",
            "-b",
            "feat/agent-wt",
            &adhoc.display().to_string(),
        ]);

        let updated = detect_and_record_adhoc_worktree(
            Some((0, before)),
            "s-wt",
            &repo_str,
            &state,
            &store,
            10,
        )
        .await
        .expect("should record ad-hoc worktree");

        assert!(updated.worktree_path.is_some());
        assert_eq!(updated.worktree_branch.as_deref(), Some("feat/agent-wt"));

        let stored = store.get_session("s-wt").unwrap().unwrap();
        assert_eq!(stored.worktree_path, updated.worktree_path);
        assert_eq!(stored.worktree_branch.as_deref(), Some("feat/agent-wt"));

        leash_core::worktrees::remove_isolated_worktree(updated.worktree_path.as_deref().unwrap())
            .await
            .unwrap();
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn finalize_worker_exit_does_not_resurrect_deleted_session() {
        let store = Store::open_in_memory().unwrap();
        store
            .upsert_session_titled(
                "s-del",
                AgentKind::Opencode,
                RuntimeKind::Acp,
                "/tmp",
                Some("Test session"),
                TitleSource::Default,
                None,
                None,
                None,
                None,
                None,
                true,
                1,
            )
            .unwrap();
        let summary = store.get_session("s-del").unwrap().unwrap();
        let state = Arc::new(Mutex::new(SessionState {
            summary,
            timeline: Vec::new(),
            persisted_len: 0,
            dirty_cursors: HashSet::new(),
            approvals: HashMap::new(),
            elicitations: HashMap::new(),
            prompt_queue: VecDeque::new(),
            turn_active: false,
            replaying_load: false,
            active_message_id: None,
            active_thought_id: None,
            todos: Default::default(),
            todo_nudge_allowed: false,
            todo_created_this_turn: false,
        }));
        let (events, mut rx) = broadcast::channel(8);

        // Deleted from store -> finalize must not emit a trailing SessionUpdated("exited")
        assert!(store.delete_session("s-del").unwrap());
        finalize_worker_exit("s-del", false, true, &state, &store, &events).await;
        assert!(rx.try_recv().is_err());

        // Even if stopped_by_delete were false (e.g. transport drop racing delete), missing DB row suppresses it
        finalize_worker_exit("s-del", true, false, &state, &store, &events).await;
        assert!(rx.try_recv().is_err());

        // Non-deleted session with transport exit still transitions to idle and emits SessionUpdated
        store
            .upsert_session_titled(
                "s-live",
                AgentKind::Opencode,
                RuntimeKind::Acp,
                "/tmp",
                Some("Live session"),
                TitleSource::Default,
                None,
                None,
                None,
                None,
                None,
                true,
                2,
            )
            .unwrap();
        let live_summary = store.get_session("s-live").unwrap().unwrap();
        let live_state = Arc::new(Mutex::new(SessionState {
            summary: live_summary,
            timeline: Vec::new(),
            persisted_len: 0,
            dirty_cursors: HashSet::new(),
            approvals: HashMap::new(),
            elicitations: HashMap::new(),
            prompt_queue: VecDeque::new(),
            turn_active: true,
            replaying_load: false,
            active_message_id: None,
            active_thought_id: None,
            todos: Default::default(),
            todo_nudge_allowed: false,
            todo_created_this_turn: false,
        }));
        finalize_worker_exit("s-live", true, false, &live_state, &store, &events).await;
        match rx.try_recv().unwrap() {
            DaemonEvent::SessionUpdated { session } => {
                assert_eq!(session.id, "s-live");
                assert_eq!(session.status, SessionStatus::Idle);
            }
            other => panic!("unexpected event {other:?}"),
        }
    }

    #[tokio::test]
    async fn pages_live_and_persisted_sessions_with_shared_cursors() {
        let store = Store::open_in_memory().unwrap();
        for id in ["persisted", "live"] {
            store
                .upsert_session_titled(
                    id,
                    AgentKind::Claude,
                    RuntimeKind::Acp,
                    "/tmp",
                    Some(id),
                    TitleSource::Default,
                    None,
                    None,
                    None,
                    None,
                    None,
                    true,
                    1,
                )
                .unwrap();
        }
        let make_timeline = |prefix: &str, count: usize| -> Vec<TimelineItem> {
            (0..count)
                .map(|i| TimelineItem::AgentMessage {
                    id: format!("{prefix}{i}"),
                    text: format!("msg {i}"),
                    ts_ms: i as i64 + 1,
                })
                .collect()
        };
        for (i, item) in make_timeline("m", 6).iter().enumerate() {
            store.append_acp_event("persisted", item, i as i64).unwrap();
        }
        let ids = |items: &[TimelineItem]| -> Vec<String> {
            items
                .iter()
                .map(|item| match item {
                    TimelineItem::AgentMessage { id, .. } => id.clone(),
                    other => panic!("unexpected timeline item {other:?}"),
                })
                .collect()
        };

        let config = Arc::new(RwLock::new(LeashConfig::default()));
        let (events, _events_rx) = broadcast::channel(8);
        let manager = AcpRuntimeManager::new(store.clone(), config, events);

        // Persisted session: Latest, Before, After, Around and Full.
        let latest = manager
            .get_session_page("persisted", SessionTimelineQuery::Latest { limit: 3 })
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ids(&latest.timeline), vec!["m3", "m4", "m5"]);
        assert_eq!(latest.timeline_older_offset.as_deref(), Some("agent:m3"));
        assert_eq!(latest.timeline_newer_offset, None);

        let before = manager
            .get_session_page(
                "persisted",
                SessionTimelineQuery::Before {
                    cursor: "agent:m3".into(),
                    limit: 2,
                },
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ids(&before.timeline), vec!["m1", "m2"]);
        assert_eq!(before.timeline_older_offset.as_deref(), Some("agent:m1"));
        assert_eq!(before.timeline_newer_offset.as_deref(), Some("agent:m2"));
        assert!(before.todos.is_none());

        let after = manager
            .get_session_page(
                "persisted",
                SessionTimelineQuery::After {
                    cursor: "agent:m3".into(),
                    limit: 2,
                },
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ids(&after.timeline), vec!["m4", "m5"]);
        assert_eq!(after.timeline_older_offset.as_deref(), Some("agent:m4"));
        assert_eq!(after.timeline_newer_offset, None);

        let around = manager
            .get_session_page(
                "persisted",
                SessionTimelineQuery::Around {
                    cursor: "agent:m2".into(),
                    limit: 3,
                },
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ids(&around.timeline), vec!["m1", "m2", "m3"]);
        assert_eq!(around.timeline_older_offset.as_deref(), Some("agent:m1"));
        assert_eq!(around.timeline_newer_offset.as_deref(), Some("agent:m3"));

        let empty = manager
            .get_session_page("persisted", SessionTimelineQuery::Latest { limit: 0 })
            .await
            .unwrap()
            .unwrap();
        assert!(empty.timeline.is_empty());
        assert_eq!(empty.timeline_older_offset, None);
        assert_eq!(empty.timeline_newer_offset, None);

        let full = manager
            .get_session_page("persisted", SessionTimelineQuery::Full)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ids(&full.timeline).len(), 6);
        assert_eq!(full.timeline_older_offset, None);
        assert_eq!(full.timeline_newer_offset, None);

        assert!(
            manager
                .get_session_page(
                    "persisted",
                    SessionTimelineQuery::Before {
                        cursor: "agent:nope".into(),
                        limit: 2,
                    },
                )
                .await
                .is_err()
        );
        assert!(
            manager
                .get_session_page("missing", SessionTimelineQuery::Full)
                .await
                .unwrap()
                .is_none()
        );

        // Live session: slices the in-memory timeline without mutating it.
        let live_summary = store.get_session("live").unwrap().unwrap();
        let live_timeline = make_timeline("live-m", 6);
        let state = Arc::new(Mutex::new(SessionState {
            summary: live_summary,
            timeline: live_timeline,
            persisted_len: 0,
            dirty_cursors: HashSet::new(),
            approvals: HashMap::new(),
            elicitations: HashMap::new(),
            prompt_queue: VecDeque::new(),
            turn_active: false,
            replaying_load: false,
            active_message_id: None,
            active_thought_id: None,
            todos: Default::default(),
            todo_nudge_allowed: false,
            todo_created_this_turn: false,
        }));
        let (cmd_tx, _cmd_rx) = mpsc::unbounded_channel();
        manager.sessions.write().await.insert(
            "live".into(),
            ManagedSession {
                state: Arc::clone(&state),
                cmd_tx,
            },
        );

        let live_latest = manager
            .get_session_page("live", SessionTimelineQuery::Latest { limit: 3 })
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            ids(&live_latest.timeline),
            vec!["live-m3", "live-m4", "live-m5"]
        );
        assert_eq!(
            live_latest.timeline_older_offset.as_deref(),
            Some("agent:live-m3")
        );
        assert_eq!(live_latest.timeline_newer_offset, None);

        let live_around = manager
            .get_session_page(
                "live",
                SessionTimelineQuery::Around {
                    cursor: "agent:live-m2".into(),
                    limit: 3,
                },
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            ids(&live_around.timeline),
            vec!["live-m1", "live-m2", "live-m3"]
        );
        assert_eq!(
            live_around.timeline_older_offset.as_deref(),
            Some("agent:live-m1")
        );
        assert_eq!(
            live_around.timeline_newer_offset.as_deref(),
            Some("agent:live-m3")
        );

        let live_empty = manager
            .get_session_page("live", SessionTimelineQuery::Latest { limit: 0 })
            .await
            .unwrap()
            .unwrap();
        assert!(live_empty.timeline.is_empty());
        assert_eq!(live_empty.timeline_older_offset, None);
        assert_eq!(live_empty.timeline_newer_offset, None);

        let live_full = manager
            .get_session_page("live", SessionTimelineQuery::Full)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(ids(&live_full.timeline).len(), 6);
        assert_eq!(live_full.timeline_older_offset, None);
        assert_eq!(live_full.timeline_newer_offset, None);

        assert!(
            manager
                .get_session_page(
                    "live",
                    SessionTimelineQuery::After {
                        cursor: "agent:nope".into(),
                        limit: 2,
                    },
                )
                .await
                .is_err()
        );
        assert_eq!(state.lock().await.timeline.len(), 6);
        assert_eq!(UNKNOWN_TIMELINE_CURSOR, "unknown timeline cursor");
    }

    #[test]
    fn persist_timeline_writes_only_new_and_changed_rows() {
        let store = Store::open_in_memory().unwrap();
        store
            .upsert_session_titled(
                "s1",
                AgentKind::Claude,
                RuntimeKind::Acp,
                "/tmp",
                Some("t"),
                TitleSource::Default,
                None,
                None,
                None,
                None,
                None,
                true,
                1,
            )
            .unwrap();
        let summary = store.get_session("s1").unwrap().unwrap();
        let mut st = SessionState {
            summary,
            timeline: vec![TimelineItem::AgentMessage {
                id: "m1".into(),
                text: "one".into(),
                ts_ms: 1,
            }],
            persisted_len: 0,
            dirty_cursors: HashSet::new(),
            approvals: HashMap::new(),
            elicitations: HashMap::new(),
            prompt_queue: VecDeque::new(),
            turn_active: false,
            replaying_load: false,
            active_message_id: None,
            active_thought_id: None,
            todos: Default::default(),
            todo_nudge_allowed: false,
            todo_created_this_turn: false,
        };

        persist_timeline(&store, "s1", &mut st);
        assert_eq!(st.persisted_len, 1);
        assert!(st.dirty_cursors.is_empty());
        assert_eq!(store.load_acp_timeline("s1").unwrap().len(), 1);

        // A streamed update to the stored item, then a new item.
        if let TimelineItem::AgentMessage { text, .. } = &mut st.timeline[0] {
            text.push_str(" more");
        }
        st.mark_dirty_cursor("agent:m1".into());
        st.timeline.push(TimelineItem::AgentMessage {
            id: "m2".into(),
            text: "two".into(),
            ts_ms: 2,
        });
        persist_timeline(&store, "s1", &mut st);

        let loaded = store.load_acp_timeline("s1").unwrap();
        assert_eq!(loaded.len(), 2, "the stored item is updated, not inserted again");
        assert!(matches!(
            &loaded[0],
            TimelineItem::AgentMessage { id, text, .. } if id == "m1" && text == "one more"
        ));
        assert!(matches!(&loaded[1], TimelineItem::AgentMessage { id, .. } if id == "m2"));
        assert_eq!(st.persisted_len, 2);
        assert!(st.dirty_cursors.is_empty());

        // Nothing changed: no work, no rows.
        persist_timeline(&store, "s1", &mut st);
        assert_eq!(store.load_acp_timeline("s1").unwrap().len(), 2);
    }
}
