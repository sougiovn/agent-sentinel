use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::extract::ws::{Message, WebSocket};
use axum::extract::{DefaultBodyLimit, Path, Query, State, WebSocketUpgrade};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use futures::{SinkExt, StreamExt};
use leash_core::config::LeashConfig;
use leash_core::diff::{diff_summary, file_diff_detail, stage_file, unstage_file};
use leash_core::fs::{create_directory, list_directories};
use leash_core::pr_ref::parse_pr_ref;
use leash_core::timeline_cursor::UNKNOWN_TIMELINE_CURSOR;
use leash_core::worktrees::{create_isolated_worktree, expand_home, remove_isolated_worktree};
use leash_protocol::{
    AddRoomMemberRequest, AgentKind, AttachMultiplexerRequest, CreateBotRequest,
    CreateDirectoryRequest, CreateProjectRequest, CreateRoomRequest, CreateSessionRequest,
    CreateTerminalRequest, DaemonEvent, DaemonStatus, DiffScope, DraftRequest, EventsClientMsg,
    PrScope, ProjectAttachRequest, ProjectDetachRequest, ProjectDetail, ProjectOrigin,
    ProjectStatus, PromoteSessionToRoomRequest, PromptFile, PromptImage, PromptRequest,
    PromptSource, PushSubscribeRequest, PushUnsubscribeRequest, RemoteHostConfig,
    RenameSessionRequest, ResolveApprovalRequest, ResolveCommentRequest, ResolveElicitationRequest,
    ResumePrRequest, RuntimeKind, SendRoomMessageRequest, SetSessionConfigOptionRequest,
    StageFileRequest, SyncBotFilesRequest, TailscaleConnectRequest, TailscaleDisconnectRequest,
    TerminalClientMsg, TerminalServerMsg, UpdateAgentConfigRequest, UpdateBotRequest,
    UpdateProjectRequest, UpdateRoomRequest, WatchPrRequest,
};
use serde::Deserialize;
use tokio::sync::{broadcast, mpsc};
use tower_http::compression::CompressionLayer;
use tower_http::compression::predicate::{Predicate, SizeAbove};
use tower_http::cors::{Any, CorsLayer};
use tower_http::services::{ServeDir, ServeFile};

use crate::acp::detect_available_agents;
use crate::artifacts::{
    delete_artifact, get_artifact, get_artifact_content, list_artifacts, publish_artifact,
    serve_artifact, serve_artifact_download, serve_artifact_embed, serve_artifact_head,
};
use crate::catalog::AgentCatalogs;
use crate::diagnostics::{install_acp_adapter, run_agent_diagnostics};
use crate::engine::LeashEngine;
use crate::mux::MultiplexerRegistry;
use crate::notify::FocusTracker;
use crate::plugins::PluginManager;
use crate::push::WebPushService;
use crate::remotes::RemoteHostManager;
use crate::rooms::RoomManager;
use crate::traits::{AgentRuntime, SessionTimelineQuery, TerminalBackend, TerminalStreamEvent};

#[derive(Clone)]
pub struct AppState {
    pub version: String,
    pub pid: u32,
    pub started_at_ms: i64,
    pub leash_home: String,
    pub auth_token: Option<String>,
    pub static_dir: Option<PathBuf>,
    /// Loopback HTTP base URL (`http://127.0.0.1:<port>`) when `--listen` is active.
    pub listen_url: Option<String>,
    pub agents: Arc<dyn AgentRuntime>,
    pub catalogs: Arc<AgentCatalogs>,
    pub rooms: Arc<RoomManager>,
    pub terminals: Arc<dyn TerminalBackend>,
    pub multiplexers: Arc<MultiplexerRegistry>,
    pub remotes: Arc<RemoteHostManager>,
    pub plugins: Arc<PluginManager>,
    pub push: WebPushService,
    pub engine: Arc<LeashEngine>,
    pub events: broadcast::Sender<DaemonEvent>,
    /// UI windows that report being focused on `/ws`; OS notifications wait while any is.
    pub focus: Arc<FocusTracker>,
    pub shutdown_tx: mpsc::UnboundedSender<()>,
}

#[derive(Debug, Deserialize)]
pub struct TokenQuery {
    pub token: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct GetSessionQuery {
    pub token: Option<String>,
    pub limit: Option<usize>,
    pub before: Option<String>,
    pub after: Option<String>,
    pub around: Option<String>,
}

/// Maximum page size accepted by `GET /api/sessions/{id}`; larger limits are clamped.
pub const MAX_TIMELINE_PAGE_LIMIT: usize = 500;
const MIN_COMPRESSED_BODY_BYTES: u16 = 64;

fn compressible_response(
    status: StatusCode,
    _version: axum::http::Version,
    headers: &HeaderMap,
    _extensions: &axum::http::Extensions,
) -> bool {
    if status.is_informational()
        || status == StatusCode::NO_CONTENT
        || status == StatusCode::NOT_MODIFIED
        || status == StatusCode::PARTIAL_CONTENT
        || status == StatusCode::RANGE_NOT_SATISFIABLE
    {
        return false;
    }
    if headers.contains_key(header::CONTENT_ENCODING) || headers.contains_key(header::CONTENT_RANGE)
    {
        return false;
    }
    let Some(content_type) = headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
    else {
        return false;
    };
    let mime = content_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if mime.is_empty() || mime == "text/event-stream" {
        return false;
    }
    if mime.starts_with("text/") {
        return true;
    }
    if mime == "application/json" || mime.ends_with("+json") {
        return true;
    }
    matches!(
        mime.as_str(),
        "application/javascript"
            | "application/x-javascript"
            | "application/ecmascript"
            | "application/xhtml+xml"
            | "image/svg+xml"
            | "application/wasm"
    )
}

#[derive(Debug, Deserialize)]
pub struct ListSessionsQuery {
    token: Option<String>,
    #[serde(default)]
    include_room_members: bool,
}

#[derive(Debug, Deserialize)]
pub struct PrQuery {
    token: Option<String>,
    pr: String,
}

#[derive(Debug, Deserialize)]
pub struct ListPrsQuery {
    token: Option<String>,
    scope: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct ListProjectsQuery {
    token: Option<String>,
    status: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct ProjectDetachQuery {
    token: Option<String>,
    session_id: Option<String>,
    room_id: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct OptionalPrQuery {
    token: Option<String>,
    pr: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct DirsQuery {
    token: Option<String>,
    #[serde(default)]
    path: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct DiffQuery {
    token: Option<String>,
    #[serde(default)]
    scope: DiffScope,
    base: Option<String>,
    cwd: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct FileDiffQuery {
    token: Option<String>,
    path: String,
    #[serde(default)]
    scope: DiffScope,
    base: Option<String>,
    cwd: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ResizeBody {
    cols: u16,
    rows: u16,
}

#[derive(Debug, Deserialize)]
struct PauseBody {
    paused: bool,
}

#[derive(Debug, Deserialize)]
struct HookBody {
    session_id: String,
    signal: String,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[allow(clippy::result_large_err)]
pub(crate) fn check_auth(
    state: &AppState,
    headers: &HeaderMap,
    query_token: Option<&str>,
) -> Result<(), Response> {
    let Some(expected) = state.auth_token.as_deref() else {
        return Ok(());
    };
    if let Some(q) = query_token
        && q == expected
    {
        return Ok(());
    }
    if let Some(auth) = headers.get("authorization").and_then(|v| v.to_str().ok())
        && let Some(bearer) = auth.strip_prefix("Bearer ")
        && bearer == expected
    {
        return Ok(());
    }
    Err((
        StatusCode::UNAUTHORIZED,
        Json(serde_json::json!({ "error": "unauthorized" })),
    )
        .into_response())
}

fn mutation_error_response(err: impl std::fmt::Display) -> Response {
    let message = err.to_string();
    let status = if message.to_ascii_lowercase().contains("archived") {
        StatusCode::CONFLICT
    } else {
        StatusCode::BAD_REQUEST
    };
    (status, Json(serde_json::json!({ "error": message }))).into_response()
}

pub(crate) fn project_error_response(err: &anyhow::Error) -> Response {
    use crate::projects::ProjectAccessError;
    if let Some(access) = err.downcast_ref::<ProjectAccessError>() {
        return match access {
            ProjectAccessError::NotFound(id) => (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({
                    "error": "project not found",
                    "project_id": id,
                })),
            )
                .into_response(),
            ProjectAccessError::NotOpen { project_id, status } => (
                StatusCode::CONFLICT,
                Json(serde_json::json!({
                    "error": "project_not_open",
                    "project_id": project_id,
                    "status": status.as_str(),
                })),
            )
                .into_response(),
        };
    }
    mutation_error_response(err)
}

fn project_detail_response(status: StatusCode, detail: &ProjectDetail) -> Response {
    let mut value = serde_json::to_value(detail).unwrap_or_else(|_| serde_json::json!({}));
    if let Some(obj) = value.as_object_mut()
        && let Ok(summary) = serde_json::to_value(&detail.project)
        && let Some(summary_obj) = summary.as_object()
    {
        for (key, field) in summary_obj {
            obj.entry(key.clone()).or_insert_with(|| field.clone());
        }
    }
    (status, Json(value)).into_response()
}

async fn assign_session_project(
    state: &AppState,
    session_id: &str,
    project_id: Option<&str>,
    origin: Option<ProjectOrigin>,
    now: i64,
) {
    let _ = state
        .engine
        .store
        .set_session_project(session_id, project_id, origin, now);
    let _ = state
        .agents
        .set_session_project(session_id, project_id, origin, now)
        .await;
}

async fn project_detail_or_error(
    state: &AppState,
    project_id: &str,
    status: StatusCode,
) -> Response {
    match crate::projects::detail(&state.engine.store, state.agents.as_ref(), project_id).await {
        Ok(Some(detail)) => project_detail_response(status, &detail),
        Ok(None) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "project not found" })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

pub fn build_router(state: AppState) -> Router {
    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods(Any)
        .allow_headers(Any);
    let compression = CompressionLayer::new()
        .br(true)
        .gzip(true)
        .compress_when(compressible_response.and(SizeAbove::new(MIN_COMPRESSED_BODY_BYTES)));

    let router = Router::new()
        .route("/api/health", get(health))
        .route("/api/status", get(status))
        .route("/api/config", get(get_config).put(put_config))
        .route("/api/reload", post(reload_config))
        .route("/api/stop", post(stop_daemon))
        .route("/api/hook", post(handle_hook))
        // Sessions & Approvals
        .route("/api/approvals", get(list_all_approvals))
        .route("/api/elicitations", get(list_all_elicitations))
        .route("/api/sessions", get(list_sessions).post(create_session))
        .route(
            "/api/sessions/{id}",
            get(get_session).patch(rename_session).delete(stop_session),
        )
        .route(
            "/api/sessions/{id}/prompt",
            post(send_prompt).layer(DefaultBodyLimit::max(25 * 1024 * 1024)),
        )
        .route(
            "/api/sessions/{id}/queue",
            axum::routing::delete(clear_prompt_queue),
        )
        .route("/api/sessions/{id}/queue/drain", post(drain_prompt_queue))
        .route(
            "/api/sessions/{id}/queue/{queue_id}",
            axum::routing::delete(remove_queued_prompt),
        )
        .route("/api/sessions/{id}/cancel", post(cancel_turn))
        .route("/api/sessions/{id}/pause", post(pause_session))
        .route("/api/sessions/{id}/config", post(set_session_config_option))
        .route(
            "/api/sessions/{id}/commands/refresh",
            post(refresh_session_commands),
        )
        .route(
            "/api/sessions/{id}/cleanup-worktree",
            post(cleanup_session_worktree),
        )
        .route(
            "/api/sessions/{id}/approvals/{request_id}",
            post(resolve_approval),
        )
        .route(
            "/api/sessions/{id}/elicitations/{request_id}",
            post(resolve_elicitation),
        )
        .route(
            "/api/sessions/{id}/promote-room",
            post(promote_session_to_room),
        )
        // Multi-Agent Bots & Rooms
        .route("/api/bots", get(list_bots).post(create_bot))
        .route("/api/bots/sync-files", post(sync_bot_files))
        .route(
            "/api/bots/{id}",
            get(get_bot).patch(update_bot).delete(delete_bot),
        )
        .route("/api/rooms", get(list_rooms).post(create_room))
        .route(
            "/api/rooms/{id}",
            get(get_room).patch(update_room).delete(delete_room),
        )
        .route("/api/rooms/{id}/members", post(add_room_member))
        .route(
            "/api/rooms/{id}/members/{handle}",
            axum::routing::delete(remove_room_member),
        )
        .route(
            "/api/rooms/{id}/messages",
            post(send_room_message).layer(DefaultBodyLimit::max(25 * 1024 * 1024)),
        )
        .route("/api/rooms/{id}/stop", post(stop_room))
        .route("/api/rooms/{id}/continue", post(continue_room_handoff))
        // Agents Diagnostics & Adapter Management
        .route("/api/agents/diagnostics", get(agent_diagnostics))
        .route("/api/agents/catalog", get(agent_catalogs))
        .route("/api/agents/{agent}/config", put(update_agent_config))
        .route(
            "/api/agents/{agent}/install-adapter",
            post(install_agent_adapter),
        )
        // Multiplexer Power-Ups (Rex, Herdr, hc, tmux)
        .route("/api/multiplexers", get(list_multiplexers))
        .route("/api/multiplexers/{name}/attach", post(attach_multiplexer))
        // Phase 2: Remote Hosts (Tailscale HTTP / SSH Tunnel)
        .route("/api/remotes", get(list_remotes).post(upsert_remote))
        .route("/api/remotes/{id}", axum::routing::delete(delete_remote))
        .route("/api/remotes/{id}/connect", post(connect_remote))
        .route("/api/remotes/{id}/disconnect", post(disconnect_remote))
        .route("/api/remotes/{id}/token", get(remote_token))
        // Opt-in Sidecar Plugins & Tailscale Device Integration
        .route("/api/plugins", get(list_plugins))
        .route("/api/plugins/{id}", axum::routing::delete(uninstall_plugin))
        .route("/api/plugins/{id}/install", post(install_plugin))
        .route("/api/tailscale", get(tailscale_status))
        .route("/api/tailscale/connect", post(tailscale_connect))
        .route("/api/tailscale/disconnect", post(tailscale_disconnect))
        // Phase 2: Rich Git Diff Viewer (per session or arbitrary repo/worktree cwd)
        .route("/api/sessions/{id}/diff", get(session_diff))
        .route("/api/sessions/{id}/diff/file", get(session_file_diff))
        .route("/api/git/diff", get(git_diff))
        .route("/api/git/diff/file", get(git_file_diff))
        .route("/api/git/stage", post(git_stage))
        .route("/api/git/unstage", post(git_unstage))
        // Terminals
        .route("/api/terminals", get(list_terminals).post(create_terminal))
        .route(
            "/api/terminals/{id}",
            get(get_terminal).delete(kill_terminal),
        )
        .route("/api/terminals/{id}/snapshot", get(terminal_snapshot))
        .route("/api/terminals/{id}/resize", post(resize_terminal))
        // PR Watcher, Human Comments & Drafts
        .route("/api/prs", get(list_prs).delete(unwatch_pr))
        .route("/api/prs/watch", post(watch_prs))
        .route("/api/prs/resume", post(resume_pr))
        .route("/api/prs/my", get(list_my_prs))
        .route("/api/prs/check", post(check_prs))
        .route("/api/prs/refresh", post(refresh_all))
        .route("/api/pr-history", get(pr_history))
        .route("/api/pr-comments", get(pr_comments))
        .route("/api/pr-draft", post(save_draft))
        .route("/api/pr-resolve-comment", post(resolve_comment))
        // Routines
        .route("/api/routines", get(list_routines))
        .route("/api/routines/{id}/run", post(run_routine))
        .route(
            "/api/routines/{id}/items/{key}/dismiss",
            post(dismiss_routine_item),
        )
        // Projects (v1 Local-first)
        .route("/api/projects", get(list_projects).post(create_project))
        .route("/api/projects/{id}", get(get_project).patch(update_project))
        .route("/api/projects/{id}/attach", post(attach_project))
        .route(
            "/api/projects/{id}/detach-preview",
            get(project_detach_preview),
        )
        .route("/api/projects/{id}/detach", post(detach_project))
        // Repos & Worktrees
        .route("/api/repos", get(list_repos))
        .route("/api/fs/dirs", get(list_dirs).post(create_dir))
        // Web Push (W3C VAPID for PWA clients)
        .route("/api/push/vapid-key", get(push_vapid_key))
        .route("/api/push/subscribe", post(push_subscribe))
        .route("/api/push/unsubscribe", post(push_unsubscribe))
        .route("/api/push/test", post(push_test))
        // Artifacts: authenticated management API
        .route(
            "/api/artifacts",
            get(list_artifacts)
                .post(publish_artifact)
                .layer(DefaultBodyLimit::disable()),
        )
        .route(
            "/api/artifacts/{id}",
            get(get_artifact).delete(delete_artifact),
        )
        .route("/api/artifacts/{id}/content", get(get_artifact_content))
        // Artifacts: capability-URL routes (no daemon token; 128-bit unguessable ids).
        // Registered before the static SPA fallback so ServeDir never shadows them.
        .route(
            "/artifacts/{id}",
            get(serve_artifact).head(serve_artifact_head),
        )
        .route("/artifacts/{id}/embed", get(serve_artifact_embed))
        .route("/artifacts/{id}/download", get(serve_artifact_download))
        // WebSockets
        .route("/ws", get(ws_events))
        .route("/ws/terminals/{id}", get(ws_terminal));

    let router = if let Some(ref dir) = state.static_dir {
        let sw_path = dir.join("sw.js");
        let index_path = dir.join("index.html");
        let index_root = index_path.clone();
        let index_explicit = index_path.clone();
        let serve = ServeDir::new(dir).fallback(ServeFile::new(index_path));
        router
            .route(
                "/",
                get(move || {
                    let p = index_root.clone();
                    async move { serve_index_html(p).await }
                }),
            )
            .route(
                "/index.html",
                get(move || {
                    let p = index_explicit.clone();
                    async move { serve_index_html(p).await }
                }),
            )
            .route(
                "/sw.js",
                get(move || {
                    let sw_path = sw_path.clone();
                    async move { serve_sw_js(sw_path).await }
                }),
            )
            .fallback_service(serve)
    } else {
        router
    };

    router.layer(cors).layer(compression).with_state(state)
}

async fn serve_index_html(path: PathBuf) -> Response {
    match tokio::fs::read(&path).await {
        Ok(bytes) => {
            let mut resp = (StatusCode::OK, bytes).into_response();
            resp.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/html; charset=utf-8"),
            );
            resp.headers_mut().insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static("no-cache, no-store, must-revalidate"),
            );
            resp
        }
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn serve_sw_js(path: PathBuf) -> Response {
    match tokio::fs::read(&path).await {
        Ok(bytes) => {
            let mut resp = (StatusCode::OK, bytes).into_response();
            resp.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/javascript; charset=utf-8"),
            );
            resp.headers_mut().insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static("no-cache, no-store, must-revalidate"),
            );
            resp
        }
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn push_vapid_key(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    Json(state.push.vapid_info()).into_response()
}

async fn push_subscribe(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(body): Json<PushSubscribeRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.push.subscribe(body) {
        Ok(count) => (
            StatusCode::CREATED,
            Json(serde_json::json!({ "ok": true, "subscription_count": count })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn push_unsubscribe(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(body): Json<PushUnsubscribeRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.push.unsubscribe(&body.endpoint) {
        Ok(removed) => Json(serde_json::json!({ "removed": removed })).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn push_test(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    let res = state
        .push
        .send_to_all(
            "Leash",
            "Test push notification from your Leash daemon.",
            "leash:test",
            Some("#/settings"),
            None,
        )
        .await;
    Json(res).into_response()
}

async fn health() -> impl IntoResponse {
    Json(serde_json::json!({ "ok": true }))
}

async fn status(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    let cfg = state.engine.config.read().await.clone();
    let cfg_err = state.engine.config_error.read().await.clone();
    let (next_poll_at, poll_in_progress, routines) = state.engine.status_extras().await;
    let sessions = state.agents.list_sessions().await.len();
    let terminals = state.terminals.list().await.len();
    let prs = state.engine.store.list_prs().map(|v| v.len()).unwrap_or(0);

    Json(DaemonStatus {
        version: state.version.clone(),
        protocol_version: leash_protocol::PROTOCOL_VERSION,
        pid: state.pid,
        started_at_ms: state.started_at_ms,
        leash_home: state.leash_home.clone(),
        home: std::env::var("HOME").unwrap_or_default(),
        runtime: cfg.runtime.clone(),
        poll_interval_sec: cfg.poll_interval_sec,
        next_poll_at,
        poll_in_progress,
        config_error: cfg_err,
        sessions,
        terminals,
        prs,
        routines,
        available_agents: detect_available_agents(&cfg),
        pwa_ready: state.static_dir.is_some(),
    })
    .into_response()
}

async fn get_config(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    let cfg = state.engine.config.read().await.clone();
    Json(cfg).into_response()
}

async fn put_config(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(cfg): Json<LeashConfig>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.engine.update_config(cfg).await {
        Ok(()) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn reload_config(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.engine.reload_config().await {
        Ok(()) => Json(serde_json::json!({ "ok": true, "error": null })).into_response(),
        Err(err) => Json(serde_json::json!({ "ok": false, "error": err })).into_response(),
    }
}

async fn stop_daemon(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    let _ = state.shutdown_tx.send(());
    Json(serde_json::json!({ "ok": true })).into_response()
}

async fn handle_hook(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(body): Json<HookBody>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    let known = state
        .engine
        .store
        .get_session(&body.session_id)
        .ok()
        .flatten()
        .is_some();
    if known {
        let now = now_ms();
        let (st, running) = match body.signal.as_str() {
            "busy" => ("busy", true),
            "exit" => ("exited", false),
            _ => ("idle", true),
        };
        let _ = state.engine.store.update_session_runtime_state(
            &body.session_id,
            st,
            running,
            None,
            None,
            now,
        );
    }
    Json(serde_json::json!({ "known": known })).into_response()
}

// ---- Sessions ----

async fn list_sessions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<ListSessionsQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    let mut sessions = state.agents.list_sessions().await;
    if !q.include_room_members
        && let Ok(member_ids) = state.engine.store.list_all_room_member_session_ids()
        && !member_ids.is_empty()
    {
        sessions.retain(|s| !member_ids.contains(&s.id));
    }
    Json(sessions).into_response()
}

async fn list_all_approvals(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    Json(state.agents.list_all_approvals().await).into_response()
}

async fn list_all_elicitations(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    Json(state.agents.list_all_elicitations().await).into_response()
}

async fn create_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(mut req): Json<CreateSessionRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    req.cwd = expand_home(&req.cwd);
    let now = now_ms();
    let project_id = req
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(str::to_string);
    if let Some(ref pid) = project_id
        && let Err(err) = crate::projects::ensure_project_for_write(
            &state.engine.store,
            pid,
            req.reopen_project,
            now,
        )
    {
        return project_error_response(&err);
    }

    let (effective_cwd, wt_path, wt_branch) = if req.isolate_worktree {
        let wt_root = state.engine.leash_home.join("worktrees");
        match create_isolated_worktree(&req.cwd, &wt_root, req.worktree_branch.as_deref()).await {
            Ok(created) => (
                created.worktree_path.clone(),
                Some(created.worktree_path),
                Some(created.branch),
            ),
            Err(err) => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({ "error": err.to_string() })),
                )
                    .into_response();
            }
        }
    } else {
        (req.cwd, None, None)
    };

    if req.runtime_kind == RuntimeKind::PtyTui {
        // Pure TUI mode: launch the agent CLI directly inside an embedded libghostty-vt terminal!
        let cmd = vec![req.agent.as_str().to_string()];
        let title = req
            .title
            .unwrap_or_else(|| format!("TUI · {}", req.agent.display_name()));
        match state
            .terminals
            .spawn(CreateTerminalRequest {
                cwd: effective_cwd,
                cols: 120,
                rows: 34,
                command: Some(cmd),
                session_id: None,
                title: Some(title),
            })
            .await
        {
            Ok(term) => return (StatusCode::CREATED, Json(term)).into_response(),
            Err(err) => {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(serde_json::json!({ "error": err.to_string() })),
                )
                    .into_response();
            }
        }
    }
    match state
        .agents
        .create_session(
            None,
            req.agent,
            effective_cwd,
            req.title,
            req.mode,
            req.model,
            req.effort,
            wt_path,
            wt_branch,
            true,
        )
        .await
    {
        Ok(mut session) => {
            if let Some(ref pid) = project_id {
                assign_session_project(
                    &state,
                    &session.id,
                    Some(pid),
                    Some(ProjectOrigin::Created),
                    now,
                )
                .await;
                if let Some(updated) = state
                    .agents
                    .get_session_page(&session.id, SessionTimelineQuery::Latest { limit: 0 })
                    .await
                    .ok()
                    .flatten()
                {
                    session = updated.session;
                } else {
                    session.project_id = Some(pid.clone());
                    session.project_origin = Some(ProjectOrigin::Created);
                }
                let _ = state.events.send(DaemonEvent::ProjectsChanged);
            }
            (StatusCode::CREATED, Json(session)).into_response()
        }
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn set_session_config_option(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(body): Json<SetSessionConfigOptionRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    if body.config_id.trim().is_empty() || body.value.trim().is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "config_id and value are required" })),
        )
            .into_response();
    }
    match state
        .agents
        .set_config_option(&id, body.config_id, body.value)
        .await
    {
        Ok(summary) => Json(summary).into_response(),
        Err(err) => mutation_error_response(err),
    }
}

/// Starts a restored session's worker so its agent can announce slash commands. Bounded, so a
/// silent agent doesn't hold the composer's menu open forever.
async fn refresh_session_commands(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.agents.refresh_commands(&id).await {
        Ok(summary) => Json(summary).into_response(),
        Err(err) => {
            let message = err.to_string();
            if message.to_ascii_lowercase().contains("archived") {
                mutation_error_response(err)
            } else {
                (
                    StatusCode::NOT_FOUND,
                    Json(serde_json::json!({ "error": message })),
                )
                    .into_response()
            }
        }
    }
}

async fn cleanup_session_worktree(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    if state.engine.store.is_session_archived(&id).unwrap_or(false) {
        return mutation_error_response(format!("session '{id}' is archived"));
    }
    let Some(detail) = state
        .agents
        .get_session_page(&id, SessionTimelineQuery::Latest { limit: 0 })
        .await
        .ok()
        .flatten()
    else {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "session not found" })),
        )
            .into_response();
    };
    let Some(wt_path) = detail.session.worktree_path else {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "session has no isolated worktree" })),
        )
            .into_response();
    };
    if let Err(err) = remove_isolated_worktree(&wt_path).await {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response();
    }
    if state
        .agents
        .clear_worktree(&id)
        .await
        .ok()
        .flatten()
        .is_none()
    {
        let _ = state.engine.store.clear_session_worktree(&id);
        if let Ok(Some(mut updated)) = state.engine.store.get_session(&id) {
            crate::agent_skills::apply_skill_metadata(&mut updated);
            let _ = state
                .events
                .send(DaemonEvent::SessionUpdated { session: updated });
        }
    }
    Json(serde_json::json!({ "ok": true, "removed_path": wt_path })).into_response()
}

// ---- Agents Diagnostics & Adapter Management ----

async fn agent_diagnostics(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    let cfg = state.engine.config.read().await.clone();
    Json(run_agent_diagnostics(&cfg).await).into_response()
}

/// Each agent's models and thinking levels for the UI's pickers; stale ones are probed again.
async fn agent_catalogs(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    Json(state.catalogs.list().await).into_response()
}

async fn update_agent_config(
    State(state): State<AppState>,
    Path(agent_raw): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(body): Json<UpdateAgentConfigRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    let Some(agent) = AgentKind::from_str_loose(&agent_raw) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": format!("unknown agent `{agent_raw}`") })),
        )
            .into_response();
    };
    let mut cfg = state.engine.config.read().await.clone();
    let slot = match agent {
        AgentKind::Agy => &mut cfg.agents.agy,
        AgentKind::Opencode => &mut cfg.agents.opencode,
        AgentKind::Codex => &mut cfg.agents.codex,
        AgentKind::Claude => &mut cfg.agents.claude,
    };
    if let Some(cmd) = body.command {
        slot.command = cmd;
    }
    slot.acp_command = body.acp_command.filter(|v| !v.is_empty());
    match state.engine.update_config(cfg).await {
        Ok(()) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn install_agent_adapter(
    State(state): State<AppState>,
    Path(agent_raw): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    let Some(agent) = AgentKind::from_str_loose(&agent_raw) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": format!("unknown agent `{agent_raw}`") })),
        )
            .into_response();
    };
    Json(install_acp_adapter(agent).await).into_response()
}

// ---- Multiplexer Power-Ups ----

async fn list_multiplexers(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    Json(state.multiplexers.list_all().await).into_response()
}

async fn attach_multiplexer(
    State(state): State<AppState>,
    Path(name): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(body): Json<AttachMultiplexerRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    let cmd = match state
        .multiplexers
        .attach_command(&name, body.target.as_deref())
        .await
    {
        Ok(c) => c,
        Err(err) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": err.to_string() })),
            )
                .into_response();
        }
    };
    let cwd = body
        .cwd
        .unwrap_or_else(|| std::env::var("HOME").unwrap_or_else(|_| ".".into()));
    let title = match body.target.as_deref().filter(|t| !t.is_empty()) {
        Some(t) => format!("mux:{name} · {t}"),
        None => format!("mux:{name}"),
    };
    match state
        .terminals
        .spawn(CreateTerminalRequest {
            cwd,
            cols: 120,
            rows: 34,
            command: Some(cmd),
            session_id: None,
            title: Some(title),
        })
        .await
    {
        Ok(term) => (StatusCode::CREATED, Json(term)).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

// ---- Phase 2: Remote Hosts ----

async fn list_remotes(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    Json(state.remotes.list_statuses().await).into_response()
}

async fn upsert_remote(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(host): Json<RemoteHostConfig>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    if let Err(err) = RemoteHostManager::validate_host(&host) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response();
    }
    let mut cfg = state.engine.config.read().await.clone();
    if let Some(existing) = cfg.remotes.iter_mut().find(|r| r.id == host.id) {
        *existing = host.clone();
    } else {
        cfg.remotes.push(host.clone());
    }
    if let Err(err) = state.engine.update_config(cfg).await {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response();
    }
    match state.remotes.connect(&host.id).await {
        Ok(st) => (StatusCode::CREATED, Json(st)).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn delete_remote(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    state.remotes.disconnect(&id).await;
    let mut cfg = state.engine.config.read().await.clone();
    let before = cfg.remotes.len();
    cfg.remotes.retain(|r| r.id != id);
    let removed = cfg.remotes.len() < before;
    if let Err(err) = state.engine.update_config(cfg).await {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response();
    }
    Json(serde_json::json!({ "removed": removed })).into_response()
}

async fn connect_remote(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.remotes.connect(&id).await {
        Ok(st) => Json(st).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn disconnect_remote(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    let disconnected = state.remotes.disconnect(&id).await;
    Json(serde_json::json!({ "disconnected": disconnected })).into_response()
}

async fn remote_token(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.remotes.resolved_token_for(&id).await {
        Ok(tok) => Json(serde_json::json!({ "token": tok })).into_response(),
        Err(err) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

// ---- Phase 2: Rich Git Diff Viewer ----

async fn session_diff(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<DiffQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    let Some(detail) = state
        .agents
        .get_session_page(&id, SessionTimelineQuery::Latest { limit: 0 })
        .await
        .ok()
        .flatten()
    else {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "session not found" })),
        )
            .into_response();
    };
    match diff_summary(&detail.session.cwd, q.scope, q.base.as_deref()).await {
        Ok(summary) => Json(summary).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn session_file_diff(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<FileDiffQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    let Some(detail) = state
        .agents
        .get_session_page(&id, SessionTimelineQuery::Latest { limit: 0 })
        .await
        .ok()
        .flatten()
    else {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "session not found" })),
        )
            .into_response();
    };
    match file_diff_detail(&detail.session.cwd, &q.path, q.scope, q.base.as_deref()).await {
        Ok(diff) => Json(diff).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn git_diff(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<DiffQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    let Some(cwd) = q.cwd.as_deref().filter(|s| !s.is_empty()) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "cwd query parameter is required" })),
        )
            .into_response();
    };
    match diff_summary(cwd, q.scope, q.base.as_deref()).await {
        Ok(summary) => Json(summary).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn git_file_diff(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<FileDiffQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    let Some(cwd) = q.cwd.as_deref().filter(|s| !s.is_empty()) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "cwd query parameter is required" })),
        )
            .into_response();
    };
    match file_diff_detail(cwd, &q.path, q.scope, q.base.as_deref()).await {
        Ok(diff) => Json(diff).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn git_stage(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(body): Json<StageFileRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match stage_file(&body.cwd, &body.path).await {
        Ok(()) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn git_unstage(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(body): Json<StageFileRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match unstage_file(&body.cwd, &body.path).await {
        Ok(()) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

fn timeline_query_from_params(
    limit: Option<usize>,
    before: Option<String>,
    after: Option<String>,
    around: Option<String>,
) -> Result<SessionTimelineQuery, String> {
    let cursor_count = usize::from(before.is_some())
        + usize::from(after.is_some())
        + usize::from(around.is_some());
    if cursor_count > 1 {
        return Err("at most one of before, after, around may be specified".to_string());
    }
    let limit = limit.map(|limit| limit.min(MAX_TIMELINE_PAGE_LIMIT));
    match (before, after, around) {
        (None, None, None) => match limit {
            Some(limit) => Ok(SessionTimelineQuery::Latest { limit }),
            None => Ok(SessionTimelineQuery::Full),
        },
        (Some(cursor), None, None) => {
            let limit = limit.ok_or_else(|| {
                "limit is required when using before, after or around".to_string()
            })?;
            Ok(SessionTimelineQuery::Before { cursor, limit })
        }
        (None, Some(cursor), None) => {
            let limit = limit.ok_or_else(|| {
                "limit is required when using before, after or around".to_string()
            })?;
            Ok(SessionTimelineQuery::After { cursor, limit })
        }
        (None, None, Some(cursor)) => {
            let limit = limit.ok_or_else(|| {
                "limit is required when using before, after or around".to_string()
            })?;
            Ok(SessionTimelineQuery::Around { cursor, limit })
        }
        _ => Err("at most one of before, after, around may be specified".to_string()),
    }
}

async fn get_session(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<GetSessionQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    let query = match timeline_query_from_params(q.limit, q.before, q.after, q.around) {
        Ok(query) => query,
        Err(message) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": message })),
            )
                .into_response();
        }
    };
    match state.agents.get_session_page(&id, query).await {
        Ok(Some(detail)) => Json(detail).into_response(),
        Ok(None) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "session not found" })),
        )
            .into_response(),
        Err(err) if err == UNKNOWN_TIMELINE_CURSOR => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": UNKNOWN_TIMELINE_CURSOR })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err })),
        )
            .into_response(),
    }
}

async fn stop_session(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    let will_archive = state.engine.store.is_session_archived(&id).unwrap_or(false)
        || state
            .engine
            .store
            .project_of_session(&id)
            .ok()
            .flatten()
            .is_some();
    match state.agents.stop_session(&id).await {
        Ok(existed) => {
            let archived = existed && will_archive;
            Json(serde_json::json!({
                "ok": existed,
                "removed": existed && !archived,
                "archived": archived,
            }))
            .into_response()
        }
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

const MAX_PROMPT_IMAGES: usize = 8;
const MAX_PROMPT_IMAGE_BYTES: usize = 15 * 1024 * 1024;
const MAX_PROMPT_FILES: usize = 8;
const MAX_PROMPT_FILE_BYTES: usize = 256 * 1024;
const MAX_PROMPT_FILE_TOTAL_BYTES: usize = 1024 * 1024;

fn is_text_file(mime: &str, name: &str) -> bool {
    if mime.starts_with("text/") {
        return true;
    }
    if matches!(
        mime,
        "application/json"
            | "application/ld+json"
            | "application/xml"
            | "application/xhtml+xml"
            | "application/yaml"
            | "application/x-yaml"
            | "application/toml"
            | "application/javascript"
            | "application/typescript"
            | "application/x-sh"
            | "application/x-shellscript"
            | "application/sql"
            | "application/graphql"
    ) {
        return true;
    }
    let ext = name
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .unwrap_or_default();
    let base = name.to_ascii_lowercase();
    if matches!(
        base.as_str(),
        "dockerfile"
            | "makefile"
            | "justfile"
            | "procfile"
            | "gemfile"
            | "rakefile"
            | "readme"
            | "license"
            | "changelog"
            | "authors"
            | "notice"
    ) {
        return true;
    }
    matches!(
        ext.as_str(),
        "txt"
            | "md"
            | "markdown"
            | "mdx"
            | "log"
            | "json"
            | "jsonl"
            | "ndjson"
            | "yaml"
            | "yml"
            | "toml"
            | "csv"
            | "tsv"
            | "xml"
            | "html"
            | "htm"
            | "css"
            | "scss"
            | "less"
            | "js"
            | "jsx"
            | "mjs"
            | "cjs"
            | "ts"
            | "tsx"
            | "mts"
            | "cts"
            | "rs"
            | "py"
            | "pyi"
            | "go"
            | "java"
            | "kt"
            | "kts"
            | "c"
            | "h"
            | "cc"
            | "cpp"
            | "cxx"
            | "hpp"
            | "hh"
            | "cs"
            | "rb"
            | "php"
            | "swift"
            | "scala"
            | "sh"
            | "bash"
            | "zsh"
            | "fish"
            | "ps1"
            | "bat"
            | "cmd"
            | "sql"
            | "graphql"
            | "gql"
            | "ini"
            | "cfg"
            | "conf"
            | "env"
            | "properties"
            | "lock"
            | "dockerfile"
            | "gitignore"
            | "gitattributes"
            | "editorconfig"
            | "lua"
            | "r"
            | "pl"
            | "pm"
            | "ex"
            | "exs"
            | "erl"
            | "hrl"
            | "clj"
            | "cljs"
            | "cljc"
            | "edn"
            | "hs"
            | "lhs"
            | "ml"
            | "mli"
            | "fs"
            | "fsx"
            | "vb"
            | "asm"
            | "s"
            | "v"
            | "sv"
            | "vhd"
            | "vhdl"
            | "tex"
            | "bib"
            | "rst"
            | "adoc"
            | "org"
            | "diff"
            | "patch"
    )
}

fn validate_prompt_files(files: Vec<PromptFile>) -> Result<Vec<PromptFile>, String> {
    if files.len() > MAX_PROMPT_FILES {
        return Err(format!("too many files (max {MAX_PROMPT_FILES})"));
    }
    let mut total = 0usize;
    let mut normalized = Vec::with_capacity(files.len());
    for mut file in files {
        let name = file.name.trim().to_string();
        if name.is_empty() {
            return Err("file name is required".to_string());
        }
        let mime = file.mime_type.trim().to_ascii_lowercase();
        let mime = if mime.is_empty() {
            "text/plain".to_string()
        } else {
            mime
        };
        if !is_text_file(&mime, &name) {
            return Err(format!(
                "only text files can be attached: {} ({})",
                name, file.mime_type
            ));
        }
        let b64 = file.data_b64.trim();
        if b64.is_empty() {
            return Err(format!("empty file payload: {name}"));
        }
        let decoded = BASE64
            .decode(b64)
            .map_err(|e| format!("invalid base64 file data for {name}: {e}"))?;
        if decoded.len() > MAX_PROMPT_FILE_BYTES {
            return Err(format!(
                "{name} exceeds the maximum text-file size (256 KiB)"
            ));
        }
        if std::str::from_utf8(&decoded).is_err() {
            return Err(format!("{name} is not valid UTF-8 text"));
        }
        total += decoded.len();
        if total > MAX_PROMPT_FILE_TOTAL_BYTES {
            return Err("attached files exceed the maximum total size (1 MiB)".to_string());
        }
        file.name = name;
        file.mime_type = mime;
        file.data_b64 = b64.to_string();
        file.size = decoded.len() as u64;
        normalized.push(file);
    }
    Ok(normalized)
}

fn validate_prompt_images(images: Vec<PromptImage>) -> Result<Vec<PromptImage>, String> {
    if images.len() > MAX_PROMPT_IMAGES {
        return Err(format!("too many images (max {MAX_PROMPT_IMAGES})"));
    }
    let mut normalized = Vec::with_capacity(images.len());
    for mut img in images {
        let mime = img.mime_type.trim().to_ascii_lowercase();
        let normalized_mime = match mime.as_str() {
            "image/png" => "image/png",
            "image/jpeg" | "image/jpg" => "image/jpeg",
            "image/webp" => "image/webp",
            "image/gif" => "image/gif",
            _ => return Err(format!("unsupported image mime type: {}", img.mime_type)),
        };
        img.mime_type = normalized_mime.to_string();

        let b64 = img.data_b64.trim();
        if b64.is_empty() {
            return Err("empty image payload".to_string());
        }
        let decoded = BASE64
            .decode(b64)
            .map_err(|e| format!("invalid base64 image data: {e}"))?;
        if decoded.len() > MAX_PROMPT_IMAGE_BYTES {
            return Err("image exceeds maximum allowed size (15 MiB)".to_string());
        }
        img.data_b64 = b64.to_string();
        normalized.push(img);
    }
    Ok(normalized)
}

async fn send_prompt(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(req): Json<PromptRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    if req.text.trim().is_empty() && req.images.is_empty() && req.files.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "prompt must contain text, an image, or a file" })),
        )
            .into_response();
    }
    let images = match validate_prompt_images(req.images) {
        Ok(imgs) => imgs,
        Err(msg) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": msg })),
            )
                .into_response();
        }
    };
    let files = match validate_prompt_files(req.files) {
        Ok(files) => files,
        Err(msg) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": msg })),
            )
                .into_response();
        }
    };
    let send_res = if req.front {
        state
            .agents
            .send_prompt_front(&id, req.text, images, files, PromptSource::User)
            .await
    } else {
        state
            .agents
            .send_prompt(&id, req.text, images, files, PromptSource::User)
            .await
    };
    match send_res {
        Ok(result) => Json(result).into_response(),
        Err(err) => mutation_error_response(err),
    }
}

async fn remove_queued_prompt(
    State(state): State<AppState>,
    Path((id, queue_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.agents.remove_queued_prompt(&id, &queue_id).await {
        Ok(removed) => Json(serde_json::json!({ "ok": true, "removed": removed })).into_response(),
        Err(err) => mutation_error_response(err),
    }
}

async fn clear_prompt_queue(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.agents.clear_prompt_queue(&id).await {
        Ok(cleared) => Json(serde_json::json!({ "ok": true, "cleared": cleared })).into_response(),
        Err(err) => mutation_error_response(err),
    }
}

async fn drain_prompt_queue(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.agents.drain_prompt_queue(&id).await {
        Ok(started) => Json(serde_json::json!({ "ok": true, "started": started })).into_response(),
        Err(err) => mutation_error_response(err),
    }
}

async fn cancel_turn(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.agents.cancel_turn(&id).await {
        Ok(()) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(err) => mutation_error_response(err),
    }
}

const MAX_SESSION_TITLE_CHARS: usize = 250;

async fn rename_session(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(req): Json<RenameSessionRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    let title = req.title.trim();
    if title.is_empty() || title.chars().count() > MAX_SESSION_TITLE_CHARS {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": format!("title must be 1–{MAX_SESSION_TITLE_CHARS} characters")
            })),
        )
            .into_response();
    }
    match state.agents.rename_session(&id, title.to_string()).await {
        Ok(Some(session)) => Json(session).into_response(),
        Ok(None) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": format!("session not found: {id}") })),
        )
            .into_response(),
        Err(err) => mutation_error_response(err),
    }
}

async fn pause_session(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(body): Json<PauseBody>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.agents.set_paused(&id, body.paused).await {
        Ok(()) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(err) => mutation_error_response(err),
    }
}

async fn resolve_approval(
    State(state): State<AppState>,
    Path((id, request_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(req): Json<ResolveApprovalRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state
        .agents
        .resolve_approval(&id, &request_id, req.option_id)
        .await
    {
        Ok(()) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(err) => mutation_error_response(err),
    }
}

async fn resolve_elicitation(
    State(state): State<AppState>,
    Path((id, request_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(req): Json<ResolveElicitationRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state
        .agents
        .resolve_elicitation(&id, &request_id, req.action, req.content)
        .await
    {
        Ok(()) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(err) => mutation_error_response(err),
    }
}

// ---- PRs, Human Comments & Drafts ----

async fn list_prs(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<ListPrsQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    let scope = match q.scope.as_deref() {
        None | Some("") => PrScope::Active,
        Some(raw) => match PrScope::from_str(raw) {
            Some(scope) => scope,
            None => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({
                        "error": format!("unknown PR scope `{raw}`; use active, paused, closed or all")
                    })),
                )
                    .into_response();
            }
        },
    };
    match state.engine.store.list_prs_by_scope(scope) {
        Ok(prs) => Json(prs).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn watch_prs(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(mut req): Json<WatchPrRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    req.cwd = expand_home(&req.cwd);
    Json(state.engine.watch_prs(req).await).into_response()
}

async fn resume_pr(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(req): Json<ResumePrRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.engine.resume_pr(req).await {
        Ok(entry) => Json(serde_json::json!({
            "ok": true,
            "pr_id": entry.pr.id,
            "session_id": entry.pr.session_id,
            "pr": entry,
        }))
        .into_response(),
        Err(err) => {
            let message = err.to_string();
            if message.to_ascii_lowercase().contains("not found") {
                (
                    StatusCode::NOT_FOUND,
                    Json(serde_json::json!({ "error": message })),
                )
                    .into_response()
            } else {
                mutation_error_response(err)
            }
        }
    }
}

async fn unwatch_pr(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<PrQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    let pr_id = parse_pr_ref(&q.pr, "github.com")
        .map(|r| r.id())
        .unwrap_or(q.pr);
    match state.engine.unwatch_pr(&pr_id).await {
        Ok(paused) => Json(serde_json::json!({
            "ok": true,
            "paused": paused,
            "pr_id": pr_id,
        }))
        .into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn list_my_prs(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.engine.list_my_prs().await {
        Ok(prs) => Json(prs).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn check_prs(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<OptionalPrQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.engine.check_pr(q.pr.as_deref()).await {
        Ok(checked) => Json(serde_json::json!({ "checked": checked })).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn refresh_all(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    Json(state.engine.manual_refresh().await).into_response()
}

async fn pr_history(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<PrQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    let pr_id = parse_pr_ref(&q.pr, "github.com")
        .map(|r| r.id())
        .unwrap_or(q.pr);
    match state.engine.store.pr_events(&pr_id) {
        Ok(ev) => Json(ev).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn pr_comments(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<PrQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    let pr_id = parse_pr_ref(&q.pr, "github.com")
        .map(|r| r.id())
        .unwrap_or(q.pr);
    match state.engine.store.list_human_comments(&pr_id) {
        Ok(comments) => Json(comments).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn save_draft(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(req): Json<DraftRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    let pr_id = parse_pr_ref(&req.pr, "github.com")
        .map(|r| r.id())
        .unwrap_or_else(|_| req.pr.clone());
    match state.engine.store.save_draft(&pr_id, &req, now_ms()) {
        Ok(true) => {
            let _ = state.events.send(DaemonEvent::PrsChanged);
            Json(serde_json::json!({ "ok": true })).into_response()
        }
        Ok(false) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "comment not found" })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn resolve_comment(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<PrQuery>,
    Json(req): Json<ResolveCommentRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    let pr_id = parse_pr_ref(&q.pr, "github.com")
        .map(|r| r.id())
        .unwrap_or(q.pr);
    match state
        .engine
        .store
        .resolve_human_comment(&pr_id, &req.item, req.resolved, now_ms())
    {
        Ok(true) => {
            let _ = state.events.send(DaemonEvent::PrsChanged);
            Json(serde_json::json!({ "ok": true })).into_response()
        }
        Ok(false) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "comment not found" })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

// ---- Projects ----

async fn list_projects(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<ListProjectsQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    let status = match q.status.as_deref() {
        None | Some("") => None,
        Some(raw) => match ProjectStatus::from_str(raw) {
            Some(s) => Some(s),
            None => {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({
                        "error": format!("unknown project status `{raw}`; use open, completed or canceled")
                    })),
                )
                    .into_response();
            }
        },
    };
    match crate::projects::list_summaries(&state.engine.store, state.agents.as_ref(), status).await
    {
        Ok(projects) => Json(projects).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn create_project(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(req): Json<CreateProjectRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    let title = req.title.trim();
    if title.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "project title is required" })),
        )
            .into_response();
    }
    let from_session = req
        .from_session_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let from_room = req
        .from_room_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if from_session.is_some() && from_room.is_some() {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": "provide at most one of from_session_id or from_room_id"
            })),
        )
            .into_response();
    }

    if let Some(ref sid) = from_session {
        let session = match state.engine.store.get_session(sid) {
            Ok(Some(session)) => session,
            Ok(None) => {
                return (
                    StatusCode::NOT_FOUND,
                    Json(serde_json::json!({ "error": "session not found" })),
                )
                    .into_response();
            }
            Err(err) => {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(serde_json::json!({ "error": err.to_string() })),
                )
                    .into_response();
            }
        };
        if session.archived_at.is_some() {
            return mutation_error_response(format!("session '{sid}' is archived"));
        }
        if session.project_id.is_some()
            || state
                .engine
                .store
                .project_of_session(sid)
                .ok()
                .flatten()
                .is_some()
        {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": "session already belongs to a project" })),
            )
                .into_response();
        }
    }
    if let Some(ref rid) = from_room {
        let room = match state.engine.store.get_room(rid) {
            Ok(Some(room)) => room,
            Ok(None) => {
                return (
                    StatusCode::NOT_FOUND,
                    Json(serde_json::json!({ "error": "room not found" })),
                )
                    .into_response();
            }
            Err(err) => {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(serde_json::json!({ "error": err.to_string() })),
                )
                    .into_response();
            }
        };
        if room.archived_at.is_some() {
            return mutation_error_response(format!("room '{rid}' is archived"));
        }
        if room.project_id.is_some() {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": "room already belongs to a project" })),
            )
                .into_response();
        }
    }

    let now = now_ms();
    let id = uuid::Uuid::new_v4().to_string();
    let description = req.description.unwrap_or_default();
    if let Err(err) = state
        .engine
        .store
        .create_project(&id, title, Some(&description), now)
    {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response();
    }

    if let Some(ref sid) = from_session {
        assign_session_project(&state, sid, Some(&id), Some(ProjectOrigin::Attached), now).await;
    } else if let Some(ref rid) = from_room {
        let _ = state
            .engine
            .store
            .attach_room_to_project(rid, &id, ProjectOrigin::Attached, now);
        let _ = state.rooms.emit_room_updated(rid).await;
    }
    let _ = state.events.send(DaemonEvent::ProjectsChanged);
    project_detail_or_error(&state, &id, StatusCode::CREATED).await
}

async fn get_project(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    project_detail_or_error(&state, &id, StatusCode::OK).await
}

async fn update_project(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(req): Json<UpdateProjectRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    let title = match req.title {
        Some(raw) => {
            let trimmed = raw.trim().to_string();
            if trimmed.is_empty() {
                return (
                    StatusCode::BAD_REQUEST,
                    Json(serde_json::json!({ "error": "project title is required" })),
                )
                    .into_response();
            }
            Some(trimmed)
        }
        None => None,
    };
    let now = now_ms();
    match state.engine.store.update_project(
        &id,
        title.as_deref(),
        req.description.as_deref(),
        req.status,
        now,
    ) {
        Ok(Some(_)) => {
            let _ = state.events.send(DaemonEvent::ProjectsChanged);
            project_detail_or_error(&state, &id, StatusCode::OK).await
        }
        Ok(None) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "project not found" })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn attach_project(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(req): Json<ProjectAttachRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    let session_id = req
        .session_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let room_id = req
        .room_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if session_id.is_some() == room_id.is_some() {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": "provide exactly one of session_id or room_id"
            })),
        )
            .into_response();
    }
    let now = now_ms();
    if let Some(ref sid) = session_id {
        let session = match state.engine.store.get_session(sid) {
            Ok(Some(session)) => session,
            Ok(None) => {
                return (
                    StatusCode::NOT_FOUND,
                    Json(serde_json::json!({ "error": "session not found" })),
                )
                    .into_response();
            }
            Err(err) => {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(serde_json::json!({ "error": err.to_string() })),
                )
                    .into_response();
            }
        };
        if session.archived_at.is_some() {
            return mutation_error_response(format!("session '{sid}' is archived"));
        }
        if session.project_id.is_some()
            || state
                .engine
                .store
                .project_of_session(sid)
                .ok()
                .flatten()
                .is_some()
        {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": "session already belongs to a project" })),
            )
                .into_response();
        }
    } else if let Some(ref rid) = room_id {
        let room = match state.engine.store.get_room(rid) {
            Ok(Some(room)) => room,
            Ok(None) => {
                return (
                    StatusCode::NOT_FOUND,
                    Json(serde_json::json!({ "error": "room not found" })),
                )
                    .into_response();
            }
            Err(err) => {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(serde_json::json!({ "error": err.to_string() })),
                )
                    .into_response();
            }
        };
        if room.archived_at.is_some() {
            return mutation_error_response(format!("room '{rid}' is archived"));
        }
        if room.project_id.is_some() {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": "room already belongs to a project" })),
            )
                .into_response();
        }
    }

    if let Err(err) =
        crate::projects::ensure_project_for_write(&state.engine.store, &id, req.reopen_project, now)
    {
        return project_error_response(&err);
    }

    if let Some(ref sid) = session_id {
        assign_session_project(&state, sid, Some(&id), Some(ProjectOrigin::Attached), now).await;
    } else if let Some(ref rid) = room_id {
        let _ = state
            .engine
            .store
            .attach_room_to_project(rid, &id, ProjectOrigin::Attached, now);
        let _ = state.rooms.emit_room_updated(rid).await;
    }
    let _ = state.events.send(DaemonEvent::ProjectsChanged);
    project_detail_or_error(&state, &id, StatusCode::OK).await
}

async fn project_detach_preview(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<ProjectDetachQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.engine.store.get_project(&id) {
        Ok(Some(_)) => {}
        Ok(None) => {
            return (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": "project not found" })),
            )
                .into_response();
        }
        Err(err) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": err.to_string() })),
            )
                .into_response();
        }
    }
    let session_id = q
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let room_id = q
        .room_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let preview = match crate::projects::validate_detach_preview(
        &state.engine.store,
        &id,
        session_id,
        room_id,
    ) {
        Ok(preview) => preview,
        Err(err) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": err.to_string() })),
            )
                .into_response();
        }
    };
    if !preview.can_detach {
        let reason = preview
            .reason
            .clone()
            .unwrap_or_else(|| "cannot detach".into());
        let status = if reason.contains("not found") {
            StatusCode::NOT_FOUND
        } else {
            StatusCode::BAD_REQUEST
        };
        return (
            status,
            Json(serde_json::json!({
                "error": reason,
                "can_detach": false,
                "reason": preview.reason,
                "affected_prs": preview.affected_prs,
                "affected_artifacts": preview.affected_artifacts,
            })),
        )
            .into_response();
    }
    Json(preview).into_response()
}

async fn detach_project(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(req): Json<ProjectDetachRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.engine.store.get_project(&id) {
        Ok(Some(_)) => {}
        Ok(None) => {
            return (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({ "error": "project not found" })),
            )
                .into_response();
        }
        Err(err) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({ "error": err.to_string() })),
            )
                .into_response();
        }
    }
    let session_id = req
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let room_id = req
        .room_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let now = now_ms();
    match crate::projects::detach_from_project(&state.engine.store, &id, session_id, room_id, now) {
        Ok(detached) => {
            if detached {
                if let Some(sid) = session_id {
                    assign_session_project(&state, sid, None, None, now).await;
                } else if let Some(rid) = room_id {
                    let _ = state.rooms.emit_room_updated(rid).await;
                }
                let _ = state.events.send(DaemonEvent::ProjectsChanged);
            }
            project_detail_or_error(&state, &id, StatusCode::OK).await
        }
        Err(err) => {
            let message = err.to_string();
            let status = if message.contains("not found") {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::BAD_REQUEST
            };
            (status, Json(serde_json::json!({ "error": message }))).into_response()
        }
    }
}

// ---- Routines & Repos ----

async fn list_routines(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    Json(state.engine.list_routines().await).into_response()
}

async fn run_routine(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    Json(state.engine.run_routine(&id, true, None, "manual").await).into_response()
}

async fn dismiss_routine_item(
    State(state): State<AppState>,
    Path((id, key)): Path<(String, String)>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.engine.dismiss_routine_item(&id, &key) {
        Ok(removed) => Json(serde_json::json!({ "removed": removed })).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn list_repos(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    Json(state.engine.repos_view().await).into_response()
}

async fn list_dirs(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<DirsQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match list_directories(q.path.as_deref().unwrap_or("")) {
        Ok(listing) => Json(listing).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn create_dir(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(req): Json<CreateDirectoryRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match create_directory(&req.path) {
        Ok(path) => (
            StatusCode::CREATED,
            Json(serde_json::json!({ "ok": true, "path": path })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

// ---- Terminals & WebSockets ----

async fn list_terminals(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    Json(state.terminals.list().await).into_response()
}

fn resolve_terminal_cwd(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        expand_home("~")
    } else {
        expand_home(trimmed)
    }
}

async fn create_terminal(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(mut req): Json<CreateTerminalRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    req.cwd = resolve_terminal_cwd(&req.cwd);
    match state.terminals.spawn(req).await {
        Ok(term) => (StatusCode::CREATED, Json(term)).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn get_terminal(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.terminals.get(&id).await {
        Some(term) => Json(term).into_response(),
        None => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "terminal not found" })),
        )
            .into_response(),
    }
}

async fn kill_terminal(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.terminals.kill(&id).await {
        Ok(removed) => Json(serde_json::json!({ "removed": removed })).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn terminal_snapshot(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.terminals.snapshot(&id).await {
        Ok(snap) => Json(TerminalServerMsg::Snapshot {
            data_b64: BASE64.encode(&snap.vt_bytes),
            plain_preview: snap.plain_preview,
            cols: snap.cols,
            rows: snap.rows,
            title: snap.title,
        })
        .into_response(),
        Err(err) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn resize_terminal(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(body): Json<ResizeBody>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.terminals.resize(&id, body.cols, body.rows).await {
        Ok(()) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn ws_events(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    ws: WebSocketUpgrade,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    ws.on_upgrade(move |socket| handle_ws_events(socket, state))
}

async fn handle_ws_events(mut socket: WebSocket, state: AppState) {
    let mut rx = state.events.subscribe();
    // Dropped with the connection, which forgets this UI's focus.
    let focus = state.focus.connect();
    let hello = DaemonEvent::Hello {
        version: state.version.clone(),
        pid: state.pid,
        started_at_ms: state.started_at_ms,
        leash_home: state.leash_home.clone(),
    };
    if let Ok(json) = serde_json::to_string(&hello)
        && socket.send(Message::Text(json.into())).await.is_err()
    {
        return;
    }

    loop {
        tokio::select! {
            ev = rx.recv() => {
                match ev {
                    Ok(event) => {
                        if let Ok(json) = serde_json::to_string(&event)
                            && socket.send(Message::Text(json.into())).await.is_err()
                        {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
            msg = socket.recv() => {
                match msg {
                    Some(Ok(Message::Text(text))) => {
                        if let Ok(EventsClientMsg::ClientState { focused }) =
                            serde_json::from_str(&text)
                        {
                            focus.set_focused(focused);
                        }
                    }
                    Some(Ok(Message::Ping(p))) => {
                        let _ = socket.send(Message::Pong(p)).await;
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    _ => {}
                }
            }
        }
    }
}

async fn ws_terminal(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    ws: WebSocketUpgrade,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    if state.terminals.get(&id).await.is_none() {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "terminal not found" })),
        )
            .into_response();
    }
    ws.on_upgrade(move |socket| handle_ws_terminal(socket, state, id))
}

async fn handle_ws_terminal(socket: WebSocket, state: AppState, id: String) {
    let Ok(mut rx) = state.terminals.subscribe(&id).await else {
        return;
    };
    let (mut ws_tx, mut ws_rx) = socket.split();

    if let Ok(snap) = state.terminals.snapshot(&id).await {
        let msg = TerminalServerMsg::Snapshot {
            data_b64: BASE64.encode(&snap.vt_bytes),
            plain_preview: snap.plain_preview,
            cols: snap.cols,
            rows: snap.rows,
            title: snap.title,
        };
        if let Ok(json) = serde_json::to_string(&msg)
            && ws_tx.send(Message::Text(json.into())).await.is_err()
        {
            return;
        }
    }

    let writer_terminals = Arc::clone(&state.terminals);
    let writer_id = id.clone();

    let send_task = tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(TerminalStreamEvent::Output(bytes)) => {
                    let msg = TerminalServerMsg::Output {
                        data_b64: BASE64.encode(&bytes),
                    };
                    if let Ok(json) = serde_json::to_string(&msg)
                        && ws_tx.send(Message::Text(json.into())).await.is_err()
                    {
                        break;
                    }
                }
                Ok(TerminalStreamEvent::Title(title)) => {
                    let msg = TerminalServerMsg::Title { title };
                    if let Ok(json) = serde_json::to_string(&msg)
                        && ws_tx.send(Message::Text(json.into())).await.is_err()
                    {
                        break;
                    }
                }
                Ok(TerminalStreamEvent::Exited(exit_code)) => {
                    let msg = TerminalServerMsg::Exited { exit_code };
                    if let Ok(json) = serde_json::to_string(&msg) {
                        let _ = ws_tx.send(Message::Text(json.into())).await;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    });

    while let Some(Ok(msg)) = ws_rx.next().await {
        match msg {
            Message::Text(text) => {
                if let Ok(parsed) = serde_json::from_str::<TerminalClientMsg>(&text) {
                    match parsed {
                        TerminalClientMsg::Input { data_b64 } => {
                            if let Ok(bytes) = BASE64.decode(data_b64) {
                                let _ = writer_terminals.write_input(&writer_id, bytes).await;
                            }
                        }
                        TerminalClientMsg::Resize { cols, rows } => {
                            let _ = writer_terminals.resize(&writer_id, cols, rows).await;
                        }
                    }
                }
            }
            Message::Binary(bin) => {
                let _ = writer_terminals.write_input(&writer_id, bin.to_vec()).await;
            }
            Message::Close(_) => break,
            _ => {}
        }
    }

    send_task.abort();
}

// ---- Multi-Agent Bots & Rooms ----

async fn list_bots(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.rooms.list_bots() {
        Ok(bots) => Json(bots).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn get_bot(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.rooms.get_bot(&id) {
        Ok(Some(bot)) => Json(bot).into_response(),
        Ok(None) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "bot not found" })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn create_bot(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(req): Json<CreateBotRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.rooms.create_bot(req) {
        Ok(bot) => (StatusCode::CREATED, Json(bot)).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn update_bot(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(req): Json<UpdateBotRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.rooms.update_bot(&id, req) {
        Ok(bot) => Json(bot).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn delete_bot(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.rooms.delete_bot(&id) {
        Ok(deleted) => Json(serde_json::json!({ "deleted": deleted })).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn sync_bot_files(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(req): Json<SyncBotFilesRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.rooms.sync_bot_files(req) {
        Ok(res) => Json(res).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn list_rooms(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.rooms.list_rooms().await {
        Ok(rooms) => Json(rooms).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn get_room(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.rooms.get_room_detail(&id).await {
        Ok(Some(detail)) => Json(detail).into_response(),
        Ok(None) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "room not found" })),
        )
            .into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn create_room(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(req): Json<CreateRoomRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.rooms.create_room(req).await {
        Ok(room) => (StatusCode::CREATED, Json(room)).into_response(),
        Err(err) => project_error_response(&err),
    }
}

async fn update_room(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(req): Json<UpdateRoomRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.rooms.update_room(&id, req).await {
        Ok(room) => Json(room).into_response(),
        Err(err) => mutation_error_response(err),
    }
}

async fn delete_room(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    let will_archive = state
        .engine
        .store
        .get_room(&id)
        .ok()
        .flatten()
        .is_some_and(|room| room.project_id.is_some());
    match state.rooms.delete_room(&id).await {
        Ok(succeeded) => {
            let archived = succeeded && will_archive;
            Json(serde_json::json!({
                "ok": succeeded,
                "deleted": succeeded && !archived,
                "archived": archived,
            }))
            .into_response()
        }
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn add_room_member(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(req): Json<AddRoomMemberRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.rooms.add_member(&id, req).await {
        Ok(room) => Json(room).into_response(),
        Err(err) => mutation_error_response(err),
    }
}

async fn remove_room_member(
    State(state): State<AppState>,
    Path((id, handle)): Path<(String, String)>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.rooms.remove_member(&id, &handle).await {
        Ok(room) => Json(room).into_response(),
        Err(err) => mutation_error_response(err),
    }
}

async fn send_room_message(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(mut req): Json<SendRoomMessageRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    req.images = match validate_prompt_images(req.images) {
        Ok(valid) => valid,
        Err(msg) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": msg })),
            )
                .into_response();
        }
    };
    req.files = match validate_prompt_files(req.files) {
        Ok(valid) => valid,
        Err(msg) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(serde_json::json!({ "error": msg })),
            )
                .into_response();
        }
    };
    match state.rooms.send_human_message(&id, req).await {
        Ok(res) => Json(res).into_response(),
        Err(err) => mutation_error_response(err),
    }
}

async fn stop_room(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.rooms.stop_room(&id).await {
        Ok(room) => Json(room).into_response(),
        Err(err) => mutation_error_response(err),
    }
}

async fn continue_room_handoff(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.rooms.continue_handoff(&id).await {
        Ok(room) => Json(room).into_response(),
        Err(err) => mutation_error_response(err),
    }
}

async fn promote_session_to_room(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(req): Json<PromoteSessionToRoomRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.rooms.promote_session_to_room(&id, req).await {
        Ok(room) => (StatusCode::CREATED, Json(room)).into_response(),
        Err(err) => mutation_error_response(err),
    }
}

async fn list_plugins(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    Json(state.plugins.list_plugins().await).into_response()
}

async fn install_plugin(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.plugins.install_plugin(&id).await {
        Ok(res) => Json(res).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": format!("{err:#}") })),
        )
            .into_response(),
    }
}

async fn uninstall_plugin(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.plugins.uninstall_plugin(&id).await {
        Ok(removed) => Json(serde_json::json!({ "ok": true, "removed": removed })).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": format!("{err:#}") })),
        )
            .into_response(),
    }
}

async fn tailscale_status(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    Json(state.plugins.tailscale_status().await).into_response()
}

async fn tailscale_connect(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(req): Json<TailscaleConnectRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.plugins.tailscale_connect(req).await {
        Ok(status) => Json(status).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": format!("{err:#}") })),
        )
            .into_response(),
    }
}

async fn tailscale_disconnect(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(req): Json<TailscaleDisconnectRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.plugins.tailscale_disconnect(req).await {
        Ok(status) => Json(status).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": format!("{err:#}") })),
        )
            .into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_and_normalizes_prompt_images() {
        let valid = validate_prompt_images(vec![PromptImage {
            data_b64: BASE64.encode(b"\x89PNG\r\n\x1a\n"),
            mime_type: "IMAGE/JPG".to_string(),
            name: Some("screen.jpg".to_string()),
        }])
        .unwrap();
        assert_eq!(valid.len(), 1);
        assert_eq!(valid[0].mime_type, "image/jpeg");

        assert!(
            validate_prompt_images(vec![PromptImage {
                data_b64: BASE64.encode(b"hi"),
                mime_type: "image/svg+xml".to_string(),
                name: None,
            }])
            .is_err()
        );

        assert!(
            validate_prompt_images(vec![PromptImage {
                data_b64: "not-valid-base64!!!".to_string(),
                mime_type: "image/png".to_string(),
                name: None,
            }])
            .is_err()
        );

        let too_many = (0..=MAX_PROMPT_IMAGES)
            .map(|_| PromptImage {
                data_b64: BASE64.encode(b"x"),
                mime_type: "image/png".to_string(),
                name: None,
            })
            .collect();
        assert!(validate_prompt_images(too_many).is_err());
    }

    #[test]
    fn validates_and_normalizes_prompt_files() {
        let valid = validate_prompt_files(vec![PromptFile {
            data_b64: BASE64.encode(b"hello"),
            mime_type: "TEXT/PLAIN".to_string(),
            name: " notes.txt ".to_string(),
            size: 0,
        }])
        .unwrap();
        assert_eq!(valid.len(), 1);
        assert_eq!(valid[0].name, "notes.txt");
        assert_eq!(valid[0].mime_type, "text/plain");
        assert_eq!(valid[0].size, 5);

        let dockerfile = validate_prompt_files(vec![PromptFile {
            data_b64: BASE64.encode(b"FROM scratch\n"),
            mime_type: String::new(),
            name: "Dockerfile".to_string(),
            size: 0,
        }])
        .unwrap();
        assert_eq!(dockerfile[0].mime_type, "text/plain");

        assert!(
            validate_prompt_files(vec![PromptFile {
                data_b64: BASE64.encode(b"hello"),
                mime_type: "application/octet-stream".to_string(),
                name: "photo.png".to_string(),
                size: 0,
            }])
            .is_err()
        );

        assert!(
            validate_prompt_files(vec![PromptFile {
                data_b64: BASE64.encode(b"\xff\xfe"),
                mime_type: "text/plain".to_string(),
                name: "bad.txt".to_string(),
                size: 0,
            }])
            .is_err()
        );

        assert!(
            validate_prompt_files(vec![PromptFile {
                data_b64: "not-valid-base64!!!".to_string(),
                mime_type: "text/plain".to_string(),
                name: "notes.txt".to_string(),
                size: 0,
            }])
            .is_err()
        );

        assert!(
            validate_prompt_files(vec![PromptFile {
                data_b64: BASE64.encode(vec![b'x'; MAX_PROMPT_FILE_BYTES + 1]),
                mime_type: "text/plain".to_string(),
                name: "large.log".to_string(),
                size: 0,
            }])
            .is_err()
        );

        let too_many = (0..=MAX_PROMPT_FILES)
            .map(|_| PromptFile {
                data_b64: BASE64.encode(b"x"),
                mime_type: "text/plain".to_string(),
                name: "note.txt".to_string(),
                size: 0,
            })
            .collect();
        assert!(validate_prompt_files(too_many).is_err());
    }

    #[test]
    fn parses_the_ui_focus_message() {
        let msg: EventsClientMsg =
            serde_json::from_str(r#"{"type":"client_state","focused":true}"#).unwrap();
        assert!(matches!(
            msg,
            EventsClientMsg::ClientState { focused: true }
        ));
        assert!(serde_json::from_str::<EventsClientMsg>(r#"{"type":"other"}"#).is_err());
    }

    #[test]
    fn prompt_request_front_defaults_false_and_parses_true() {
        let normal: PromptRequest = serde_json::from_str(r#"{"text":"hi"}"#).unwrap();
        assert!(!normal.front);
        let retry: PromptRequest = serde_json::from_str(r#"{"text":"hi","front":true}"#).unwrap();
        assert!(retry.front);
    }

    #[test]
    fn resolve_terminal_cwd_expands_home_and_defaults_empty_to_home() {
        let home = std::env::var("HOME").unwrap_or_else(|_| "~".to_string());
        assert_eq!(resolve_terminal_cwd("~"), home);
        assert_eq!(resolve_terminal_cwd(""), home);
        assert_eq!(resolve_terminal_cwd("   "), home);
        assert_eq!(
            resolve_terminal_cwd("~/projects"),
            format!("{home}/projects")
        );
        assert_eq!(resolve_terminal_cwd("/tmp"), "/tmp");
    }

    #[test]
    fn compression_predicate_is_selective() {
        let extensions = axum::http::Extensions::new();
        let with_type = |status: StatusCode, content_type: &'static str| {
            let mut headers = HeaderMap::new();
            headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
            compressible_response(status, axum::http::Version::HTTP_11, &headers, &extensions)
        };
        for content_type in [
            "application/json",
            "application/problem+json",
            "text/plain; charset=utf-8",
            "text/html; charset=utf-8",
            "text/css",
            "application/javascript",
            "image/svg+xml",
            "application/wasm",
        ] {
            assert!(
                with_type(StatusCode::OK, content_type),
                "{content_type} should compress"
            );
        }
        for content_type in [
            "text/event-stream",
            "image/png",
            "video/mp4",
            "audio/mpeg",
            "application/octet-stream",
            "application/pdf",
        ] {
            assert!(
                !with_type(StatusCode::OK, content_type),
                "{content_type} should not compress"
            );
        }
        for status in [
            StatusCode::SWITCHING_PROTOCOLS,
            StatusCode::NO_CONTENT,
            StatusCode::NOT_MODIFIED,
            StatusCode::PARTIAL_CONTENT,
        ] {
            assert!(
                !with_type(status, "application/json"),
                "{status} should not compress"
            );
        }
        let mut encoded = HeaderMap::new();
        encoded.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
        encoded.insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
        assert!(!compressible_response(
            StatusCode::OK,
            axum::http::Version::HTTP_11,
            &encoded,
            &extensions
        ));
        let mut ranged = HeaderMap::new();
        ranged.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
        ranged.insert(
            header::CONTENT_RANGE,
            HeaderValue::from_static("bytes 0-10/20"),
        );
        assert!(!compressible_response(
            StatusCode::OK,
            axum::http::Version::HTTP_11,
            &ranged,
            &extensions
        ));
        assert!(!compressible_response(
            StatusCode::OK,
            axum::http::Version::HTTP_11,
            &HeaderMap::new(),
            &extensions
        ));
    }
}
