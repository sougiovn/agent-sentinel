use std::sync::Arc;

use axum::extract::ws::{Message, WebSocket};
use axum::extract::{Path, Query, State, WebSocketUpgrade};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use futures::{SinkExt, StreamExt};
use sentinel_protocol::{
    CreateSessionRequest, CreateTerminalRequest, DaemonEvent, DaemonStatus, PromptRequest,
    ResolveApprovalRequest, RuntimeKind, TerminalClientMsg, TerminalServerMsg,
};
use serde::Deserialize;
use tokio::sync::broadcast;
use tower_http::cors::{Any, CorsLayer};

use crate::acp::detect_available_agents;
use crate::traits::{AgentRuntime, TerminalBackend, TerminalStreamEvent};

#[derive(Clone)]
pub struct AppState {
    pub version: String,
    pub pid: u32,
    pub started_at_ms: i64,
    pub sentinel_home: String,
    pub auth_token: Option<String>,
    pub agents: Arc<dyn AgentRuntime>,
    pub terminals: Arc<dyn TerminalBackend>,
    pub events: broadcast::Sender<DaemonEvent>,
}

#[derive(Debug, Deserialize)]
pub struct TokenQuery {
    token: Option<String>,
}

#[derive(Debug, Deserialize)]
struct ResizeBody {
    cols: u16,
    rows: u16,
}

fn check_auth(state: &AppState, headers: &HeaderMap, query_token: Option<&str>) -> Result<(), Response> {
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
    Err((StatusCode::UNAUTHORIZED, Json(serde_json::json!({ "error": "unauthorized" }))).into_response())
}

pub fn build_router(state: AppState) -> Router {
    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods(Any)
        .allow_headers(Any);

    Router::new()
        .route("/api/health", get(health))
        .route("/api/status", get(status))
        .route("/api/sessions", get(list_sessions).post(create_session))
        .route("/api/sessions/{id}", get(get_session).delete(stop_session))
        .route("/api/sessions/{id}/prompt", post(send_prompt))
        .route("/api/sessions/{id}/cancel", post(cancel_turn))
        .route(
            "/api/sessions/{id}/approvals/{request_id}",
            post(resolve_approval),
        )
        .route("/api/terminals", get(list_terminals).post(create_terminal))
        .route(
            "/api/terminals/{id}",
            get(get_terminal).delete(kill_terminal),
        )
        .route("/api/terminals/{id}/snapshot", get(terminal_snapshot))
        .route("/api/terminals/{id}/resize", post(resize_terminal))
        .route("/ws", get(ws_events))
        .route("/ws/terminals/{id}", get(ws_terminal))
        .layer(cors)
        .with_state(state)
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
    let sessions = state.agents.list_sessions().await.len();
    let terminals = state.terminals.list().await.len();
    Json(DaemonStatus {
        version: state.version.clone(),
        pid: state.pid,
        started_at_ms: state.started_at_ms,
        sentinel_home: state.sentinel_home.clone(),
        sessions,
        terminals,
        available_agents: detect_available_agents(),
    })
    .into_response()
}

async fn list_sessions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    Json(state.agents.list_sessions().await).into_response()
}

async fn create_session(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(req): Json<CreateSessionRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    if req.runtime_kind != RuntimeKind::Acp {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "Phase 0 spike supports runtime_kind=acp for sessions (use /api/terminals for PTY/TUI)" })),
        )
            .into_response();
    }
    match state
        .agents
        .create_session(req.agent, req.cwd, req.title)
        .await
    {
        Ok(session) => (StatusCode::CREATED, Json(session)).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

async fn get_session(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    match state.agents.get_session(&id).await {
        Some(detail) => Json(detail).into_response(),
        None => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "session not found" })),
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
    match state.agents.stop_session(&id).await {
        Ok(removed) => Json(serde_json::json!({ "removed": removed })).into_response(),
        Err(err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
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
    match state.agents.send_prompt(&id, req.text).await {
        Ok(()) => Json(serde_json::json!({ "ok": true })).into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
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
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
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
        Err(err) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": err.to_string() })),
        )
            .into_response(),
    }
}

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

async fn create_terminal(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
    Json(req): Json<CreateTerminalRequest>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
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
    let hello = DaemonEvent::Hello {
        version: state.version.clone(),
        pid: state.pid,
        started_at_ms: state.started_at_ms,
        sentinel_home: state.sentinel_home.clone(),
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

    // Hydrate client with exact VT state snapshot from libghostty-vt before streaming live output.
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
