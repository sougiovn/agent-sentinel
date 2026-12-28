//! Agent artifact HTTP handlers: authenticated management API plus capability-URL
//! direct serving, embedding and downloads.

use std::path::{Path as FsPath, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::Json;
use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use futures::StreamExt;
use leash_core::artifacts::{
    self, ArtifactError, ArtifactLimits, ArtifactSpool, MarkdownMeta, StagedArtifact,
    artifact_file_path, build_content_disposition, csp_for, format_created_at,
    is_valid_artifact_id, normalize_optional, normalize_original_filename, normalize_required,
    read_artifact_bytes, read_text_artifact, render_markdown_document,
};
use leash_core::config::LeashConfig;
use leash_core::db::{ArtifactDbRow, ArtifactListFilter, Store};
use leash_protocol::{
    AgentKind, ArtifactKind, ArtifactListResponse, ArtifactSummary, DaemonEvent,
    PublishArtifactResponse,
};
use serde::Deserialize;
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio_util::io::ReaderStream;
use tracing::warn;

use crate::server::{AppState, TokenQuery, check_auth, project_error_response};

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Builds the artifact URL for API responses: `publicUrl` wins, then the daemon's loopback
/// listener, then a relative `/artifacts/{id}` path for Unix-socket-only instances.
pub fn artifact_url(cfg: &LeashConfig, listen_url: Option<&str>, id: &str) -> String {
    let public = cfg.public_url.trim().trim_end_matches('/');
    if !public.is_empty() {
        return format!("{public}/artifacts/{id}");
    }
    if let Some(base) = listen_url.map(str::trim).filter(|base| !base.is_empty()) {
        return format!("{}/artifacts/{id}", base.trim_end_matches('/'));
    }
    artifacts::artifact_url_path(id)
}

/// Converts artifact DB rows into protocol summaries carrying relative capability URLs.
pub fn summaries_from_rows(rows: Vec<ArtifactDbRow>) -> Vec<ArtifactSummary> {
    rows.into_iter()
        .map(|row| {
            let url = artifacts::artifact_url_path(&row.id);
            row.to_summary(url)
        })
        .collect()
}

fn artifact_dir(state: &AppState) -> PathBuf {
    artifacts::artifacts_dir(FsPath::new(&state.leash_home))
}

fn json_error(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(serde_json::json!({ "error": message.into() }))).into_response()
}

fn not_found() -> Response {
    (StatusCode::NOT_FOUND, "artifact not found").into_response()
}

fn artifact_error_response(err: ArtifactError) -> Response {
    match err {
        ArtifactError::Invalid(message) => json_error(StatusCode::BAD_REQUEST, message),
        ArtifactError::TooLarge { limit } => (
            StatusCode::PAYLOAD_TOO_LARGE,
            Json(serde_json::json!({
                "error": format!("artifact exceeds maximum size of {limit} bytes"),
                "limit": limit,
            })),
        )
            .into_response(),
        ArtifactError::NotFound => not_found(),
        ArtifactError::Io(error) => {
            json_error(StatusCode::INTERNAL_SERVER_ERROR, error.to_string())
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct PublishQuery {
    token: Option<String>,
    title: Option<String>,
    kind: Option<String>,
    format: Option<String>,
    agent: Option<String>,
    session_id: Option<String>,
    room_id: Option<String>,
    project_id: Option<String>,
    filename: Option<String>,
    external_session_id: Option<String>,
    reopen_project: Option<bool>,
}

#[derive(Debug, Deserialize)]
pub struct ListArtifactsQuery {
    token: Option<String>,
    kind: Option<String>,
    format: Option<String>,
    agent: Option<String>,
    session_id: Option<String>,
    room_id: Option<String>,
    project_id: Option<String>,
    q: Option<String>,
    limit: Option<usize>,
    offset: Option<usize>,
}

fn resolve_kind_param(
    kind: Option<&str>,
    format: Option<&str>,
) -> Result<Option<ArtifactKind>, String> {
    for raw in [kind, format].into_iter().flatten() {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        return ArtifactKind::from_str_loose(trimmed)
            .map(Some)
            .ok_or_else(|| {
                format!(
                    "unknown artifact kind `{trimmed}`; use html, markdown, image, video or file"
                )
            });
    }
    Ok(None)
}

struct ResolvedArtifactContext {
    session_id: Option<String>,
    session_title: Option<String>,
    room_id: Option<String>,
    room_title: Option<String>,
    external_session_id: Option<String>,
}

fn resolve_session_for_publish(
    store: &Store,
    agent: &str,
    raw: &str,
) -> anyhow::Result<Option<leash_protocol::SessionSummary>> {
    let resolved_id = if let Some(kind) = AgentKind::from_str_loose(agent) {
        match store.resolve_session_by_native(kind, raw)? {
            Some(id) => Some(id),
            None => store.get_session(raw)?.map(|session| session.id),
        }
    } else {
        store.get_session(raw)?.map(|session| session.id)
    };
    match resolved_id {
        Some(id) => store.get_session(&id),
        None => Ok(None),
    }
}

fn resolve_artifact_context(
    store: &Store,
    agent: &str,
    session_raw: Option<&str>,
    room_raw: Option<&str>,
    external_raw: Option<&str>,
) -> anyhow::Result<ResolvedArtifactContext> {
    let mut ctx = ResolvedArtifactContext {
        session_id: None,
        session_title: None,
        room_id: None,
        room_title: None,
        external_session_id: external_raw.map(str::to_owned),
    };

    if let Some(raw) = session_raw {
        match resolve_session_for_publish(store, agent, raw)? {
            Some(session) => {
                ctx.session_id = Some(session.id.clone());
                ctx.session_title = Some(session.title.clone());
                if let Some(member) = store.get_room_member_by_session(&session.id)?
                    && let Some(room) = store.get_room(&member.room_id)?
                {
                    ctx.room_id = Some(room.id);
                    ctx.room_title = Some(room.title);
                }
            }
            None => {
                if ctx.external_session_id.is_none() {
                    ctx.external_session_id = Some(raw.to_owned());
                }
            }
        }
    }

    if ctx.room_id.is_none()
        && let Some(raw) = room_raw
        && let Some(room) = store.get_room(raw)?
    {
        ctx.room_id = Some(room.id);
        ctx.room_title = Some(room.title);
    }

    Ok(ctx)
}

fn row_linked_to_project(store: &Store, row: &ArtifactDbRow) -> anyhow::Result<bool> {
    if row.project_id.is_some() {
        return Ok(true);
    }
    if let Some(session_id) = row.session_id.as_deref()
        && store.project_of_session(session_id)?.is_some()
    {
        return Ok(true);
    }
    if let Some(room_id) = row.room_id.as_deref()
        && store
            .get_room(room_id)?
            .is_some_and(|room| room.project_id.is_some())
    {
        return Ok(true);
    }
    Ok(false)
}

fn insert_artifact_or_rollback(
    store: &Store,
    row: &ArtifactDbRow,
    staged: &StagedArtifact,
) -> anyhow::Result<()> {
    if let Err(err) = store.insert_artifact(row) {
        staged.remove_file();
        return Err(err);
    }
    Ok(())
}

// --------------------------------------------------------
// Authenticated management API (`/api/artifacts*`)
// --------------------------------------------------------

pub async fn publish_artifact(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<PublishQuery>,
    body: Body,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    let cfg = state.engine.config.read().await.clone();

    let kind = match resolve_kind_param(q.kind.as_deref(), q.format.as_deref()) {
        Ok(kind) => kind,
        Err(message) => return json_error(StatusCode::BAD_REQUEST, message),
    };
    let agent = match normalize_required(
        "agent",
        q.agent.as_deref().unwrap_or(""),
        artifacts::MAX_AGENT_LEN,
    ) {
        Ok(agent) => agent,
        Err(err) => return artifact_error_response(err),
    };
    let title = match normalize_optional("title", q.title.as_deref(), artifacts::MAX_TITLE_LEN) {
        Ok(title) => title,
        Err(err) => return artifact_error_response(err),
    };
    let session_raw = match normalize_optional(
        "session_id",
        q.session_id.as_deref(),
        artifacts::MAX_SESSION_ID_LEN,
    ) {
        Ok(value) => value,
        Err(err) => return artifact_error_response(err),
    };
    let room_raw =
        match normalize_optional("room_id", q.room_id.as_deref(), artifacts::MAX_ROOM_ID_LEN) {
            Ok(value) => value,
            Err(err) => return artifact_error_response(err),
        };
    let project_raw = match normalize_optional(
        "project_id",
        q.project_id.as_deref(),
        artifacts::MAX_SESSION_ID_LEN,
    ) {
        Ok(value) => value,
        Err(err) => return artifact_error_response(err),
    };
    let external_raw = match normalize_optional(
        "external_session_id",
        q.external_session_id.as_deref(),
        artifacts::MAX_EXTERNAL_SESSION_ID_LEN,
    ) {
        Ok(value) => value,
        Err(err) => return artifact_error_response(err),
    };
    let filename = normalize_original_filename(q.filename.as_deref());

    let store = state.engine.store.clone();
    let now = now_ms();
    if let Some(project_id) = project_raw.as_deref()
        && let Err(err) =
            crate::projects::ensure_project_for_write(&store, project_id, q.reopen_project, now)
    {
        return project_error_response(&err);
    }

    let ctx = match resolve_artifact_context(
        &store,
        &agent,
        session_raw.as_deref(),
        room_raw.as_deref(),
        external_raw.as_deref(),
    ) {
        Ok(ctx) => ctx,
        Err(err) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, err.to_string()),
    };

    let dir = artifact_dir(&state);
    let limits = ArtifactLimits::from(&cfg.artifacts);
    let mut spool = match ArtifactSpool::new(&dir, kind, filename.as_deref(), &limits) {
        Ok(spool) => spool,
        Err(err) => return artifact_error_response(err),
    };
    let mut stream = body.into_data_stream();
    while let Some(chunk) = stream.next().await {
        match chunk {
            Ok(bytes) => {
                if let Err(err) = spool.write_chunk(&bytes) {
                    spool.abort();
                    return artifact_error_response(err);
                }
            }
            Err(err) => {
                spool.abort();
                return json_error(
                    StatusCode::BAD_REQUEST,
                    format!("failed to read upload body: {err}"),
                );
            }
        }
    }
    let staged = match spool.commit(title.as_deref()) {
        Ok(staged) => staged,
        Err(err) => return artifact_error_response(err),
    };

    let row = ArtifactDbRow {
        id: staged.id.clone(),
        title: staged.title.clone(),
        kind: staged.kind,
        mime_type: staged.mime_type.clone(),
        filename: staged.filename.clone(),
        original_filename: staged.original_filename.clone(),
        size_bytes: staged.size_bytes,
        sha256: staged.sha256.clone(),
        agent,
        session_id: ctx.session_id,
        room_id: ctx.room_id,
        project_id: project_raw,
        external_session_id: ctx.external_session_id,
        session_title: ctx.session_title,
        room_title: ctx.room_title,
        created_at: now,
    };
    if let Err(err) = insert_artifact_or_rollback(&store, &row, &staged) {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, err.to_string());
    }
    let linked_to_project = row_linked_to_project(&store, &row).unwrap_or_else(|err| {
        warn!(%err, artifact_id = %row.id, "failed to check artifact project association");
        row.project_id.is_some()
    });

    let fallback_base = match state.plugins.active_tailscale_url().await {
        Some(ts_url) => Some(ts_url),
        None => state.listen_url.clone(),
    };
    let url = artifact_url(&cfg, fallback_base.as_deref(), &row.id);
    let summary = row.to_summary(url.clone());
    let _ = state.events.send(DaemonEvent::ArtifactsChanged);
    if linked_to_project {
        let _ = state.events.send(DaemonEvent::ProjectsChanged);
    }
    (
        StatusCode::CREATED,
        Json(PublishArtifactResponse {
            artifact: summary,
            url,
        }),
    )
        .into_response()
}

pub async fn list_artifacts(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(q): Query<ListArtifactsQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    let kind = match resolve_kind_param(q.kind.as_deref(), q.format.as_deref()) {
        Ok(kind) => kind,
        Err(message) => return json_error(StatusCode::BAD_REQUEST, message),
    };
    let filter = ArtifactListFilter {
        kind,
        agent: q.agent.clone(),
        session_id: q.session_id.clone(),
        room_id: q.room_id.clone(),
        project_id: q.project_id.clone(),
        q: q.q.clone(),
        limit: q.limit,
        offset: q.offset,
    };
    match state.engine.store.list_artifacts(&filter) {
        Ok((rows, total_bytes)) => Json(ArtifactListResponse {
            artifacts: summaries_from_rows(rows),
            total_bytes,
        })
        .into_response(),
        Err(err) => json_error(StatusCode::INTERNAL_SERVER_ERROR, err.to_string()),
    }
}

pub async fn get_artifact(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    if !is_valid_artifact_id(&id) {
        return json_error(StatusCode::NOT_FOUND, "artifact not found");
    }
    let row = match state.engine.store.get_artifact(&id) {
        Ok(Some(row)) => row,
        Ok(None) => return json_error(StatusCode::NOT_FOUND, "artifact not found"),
        Err(err) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, err.to_string()),
    };
    let cfg = state.engine.config.read().await.clone();
    let fallback_base = match state.plugins.active_tailscale_url().await {
        Some(ts_url) => Some(ts_url),
        None => state.listen_url.clone(),
    };
    let url = artifact_url(&cfg, fallback_base.as_deref(), &row.id);
    let artifact = row.to_summary(url.clone());
    Json(PublishArtifactResponse { artifact, url }).into_response()
}

pub async fn get_artifact_content(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    let row = match find_artifact(&state, &id) {
        Ok(row) => row,
        Err(resp) => return resp,
    };
    match row.kind {
        ArtifactKind::Html | ArtifactKind::Markdown => serve_rendered(&state, &row, false, false),
        _ => json_error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "rendered content is only available for html and markdown artifacts",
        ),
    }
}

pub async fn delete_artifact(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<TokenQuery>,
) -> Response {
    if let Err(resp) = check_auth(&state, &headers, q.token.as_deref()) {
        return resp;
    }
    if !is_valid_artifact_id(&id) {
        return json_error(StatusCode::NOT_FOUND, "artifact not found");
    }
    let store = &state.engine.store;
    let row = match store.delete_artifact(&id) {
        Ok(Some(row)) => row,
        Ok(None) => {
            return Json(serde_json::json!({
                "ok": true,
                "deleted": false,
                "id": id,
            }))
            .into_response();
        }
        Err(err) => return json_error(StatusCode::INTERNAL_SERVER_ERROR, err.to_string()),
    };
    let dir = artifact_dir(&state);
    if let Ok(path) = artifact_file_path(&dir, &row.id, &row.filename)
        && let Err(err) = tokio::fs::remove_file(&path).await
        && err.kind() != std::io::ErrorKind::NotFound
    {
        warn!(%err, artifact_id = %row.id, path = %path.display(), "failed to remove artifact file");
    }
    let linked_to_project = row_linked_to_project(store, &row).unwrap_or(row.project_id.is_some());

    let _ = state.events.send(DaemonEvent::ArtifactsChanged);
    if linked_to_project {
        let _ = state.events.send(DaemonEvent::ProjectsChanged);
    }
    Json(serde_json::json!({
        "ok": true,
        "deleted": true,
        "id": row.id,
    }))
    .into_response()
}

// --------------------------------------------------------
// Capability-URL routes (`/artifacts/{id}*`, no auth)
// --------------------------------------------------------

pub async fn serve_artifact(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    serve_artifact_inner(&state, &id, false, headers.get(header::RANGE)).await
}

pub async fn serve_artifact_head(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Response {
    serve_artifact_inner(&state, &id, true, headers.get(header::RANGE)).await
}

pub async fn serve_artifact_embed(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Response {
    let row = match find_artifact(&state, &id) {
        Ok(row) => row,
        Err(resp) => return resp,
    };
    match row.kind {
        ArtifactKind::Html | ArtifactKind::Markdown => serve_rendered(&state, &row, true, false),
        _ => json_error(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "only html and markdown artifacts can be embedded",
        ),
    }
}

pub async fn serve_artifact_download(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Response {
    let row = match find_artifact(&state, &id) {
        Ok(row) => row,
        Err(resp) => return resp,
    };
    serve_file_like(&state, &row, false, false).await
}

async fn serve_artifact_inner(
    state: &AppState,
    id: &str,
    head: bool,
    range: Option<&HeaderValue>,
) -> Response {
    let row = match find_artifact(state, id) {
        Ok(row) => row,
        Err(resp) => return resp,
    };
    match row.kind {
        ArtifactKind::Html | ArtifactKind::Markdown => serve_rendered(state, &row, false, head),
        ArtifactKind::Image => serve_image(state, &row, head).await,
        ArtifactKind::Video => serve_video(state, &row, head, range).await,
        ArtifactKind::File => serve_file_like(state, &row, head, true).await,
    }
}

#[allow(clippy::result_large_err)]
fn find_artifact(state: &AppState, id: &str) -> Result<ArtifactDbRow, Response> {
    if !is_valid_artifact_id(id) {
        return Err(not_found());
    }
    match state.engine.store.get_artifact(id) {
        Ok(Some(row)) => Ok(row),
        Ok(None) => Err(not_found()),
        Err(err) => Err(json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            err.to_string(),
        )),
    }
}

#[allow(clippy::result_large_err)]
fn validate_state_file(state: &AppState, row: &ArtifactDbRow) -> Result<PathBuf, Response> {
    let dir = artifact_dir(state);
    match artifact_file_path(&dir, &row.id, &row.filename) {
        Ok(path) => Ok(path),
        Err(ArtifactError::NotFound) => Err(not_found()),
        Err(err) => Err(artifact_error_response(err)),
    }
}

fn set_header(resp: &mut Response, name: &'static str, value: impl AsRef<str>) {
    if let Ok(value) = HeaderValue::from_str(value.as_ref()) {
        resp.headers_mut()
            .insert(header::HeaderName::from_static(name), value);
    }
}

fn apply_security_headers(resp: &mut Response, include_x_frame_options: bool) {
    set_header(resp, "cache-control", "no-store");
    set_header(resp, "x-content-type-options", "nosniff");
    set_header(resp, "referrer-policy", "no-referrer");
    if include_x_frame_options {
        set_header(resp, "x-frame-options", "DENY");
    }
}

fn serve_rendered(state: &AppState, row: &ArtifactDbRow, embed: bool, head: bool) -> Response {
    let dir = artifact_dir(state);
    let bytes = match row.kind {
        ArtifactKind::Html => match read_text_artifact(&dir, &row.id, &row.filename) {
            Ok(text) => text.into_bytes(),
            Err(err) => return artifact_error_response(err),
        },
        ArtifactKind::Markdown => {
            let text = match read_text_artifact(&dir, &row.id, &row.filename) {
                Ok(text) => text,
                Err(err) => return artifact_error_response(err),
            };
            let created_at = format_created_at(row.created_at);
            let meta = MarkdownMeta {
                title: &row.title,
                agent: &row.agent,
                session_title: row.session_title.as_deref(),
                session_id: row.session_id.as_deref(),
                room_title: row.room_title.as_deref(),
                room_id: row.room_id.as_deref(),
                created_at: &created_at,
            };
            render_markdown_document(&text, &meta).into_bytes()
        }
        _ => {
            return json_error(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "rendered content is only available for html and markdown artifacts",
            );
        }
    };
    let content_length = bytes.len();
    let body = if head {
        Body::empty()
    } else {
        Body::from(bytes)
    };
    let mut resp = Response::new(body);
    *resp.status_mut() = StatusCode::OK;
    set_header(&mut resp, "content-type", "text/html; charset=utf-8");
    set_header(&mut resp, "content-length", content_length.to_string());
    set_header(
        &mut resp,
        "content-security-policy",
        csp_for(row.kind, embed),
    );
    apply_security_headers(&mut resp, !embed);
    resp
}

async fn serve_image(state: &AppState, row: &ArtifactDbRow, head: bool) -> Response {
    let path = match validate_state_file(state, row) {
        Ok(path) => path,
        Err(resp) => return resp,
    };
    let (length, body) = if head {
        match tokio::fs::metadata(&path).await {
            Ok(meta) => (meta.len(), Body::empty()),
            Err(err) => {
                return json_error(StatusCode::INTERNAL_SERVER_ERROR, err.to_string());
            }
        }
    } else {
        match read_artifact_bytes(&artifact_dir(state), &row.id, &row.filename) {
            Ok(bytes) => {
                let len = bytes.len() as u64;
                (len, Body::from(bytes))
            }
            Err(err) => return artifact_error_response(err),
        }
    };
    let mut resp = Response::new(body);
    *resp.status_mut() = StatusCode::OK;
    set_header(&mut resp, "content-type", &row.mime_type);
    set_header(&mut resp, "content-length", length.to_string());
    set_header(
        &mut resp,
        "content-security-policy",
        csp_for(ArtifactKind::Image, false),
    );
    apply_security_headers(&mut resp, true);
    resp
}

enum ByteRange {
    None,
    Partial(u64, u64),
    Unsatisfiable,
}

fn parse_byte_range(header: Option<&str>, len: u64) -> ByteRange {
    let Some(raw) = header else {
        return ByteRange::None;
    };
    let Some(rest) = raw.trim().strip_prefix("bytes=") else {
        return ByteRange::Unsatisfiable;
    };
    if rest.contains(',') {
        return ByteRange::Unsatisfiable;
    }
    let Some((start_raw, end_raw)) = rest.trim().split_once('-') else {
        return ByteRange::Unsatisfiable;
    };
    let start_raw = start_raw.trim();
    let end_raw = end_raw.trim();
    if start_raw.is_empty() && end_raw.is_empty() {
        return ByteRange::Unsatisfiable;
    }
    if len == 0 {
        return ByteRange::Unsatisfiable;
    }
    if start_raw.is_empty() {
        let Ok(suffix) = end_raw.parse::<u64>() else {
            return ByteRange::Unsatisfiable;
        };
        if suffix == 0 {
            return ByteRange::Unsatisfiable;
        }
        let start = len.saturating_sub(suffix);
        return ByteRange::Partial(start, len - 1);
    }
    let Ok(start) = start_raw.parse::<u64>() else {
        return ByteRange::Unsatisfiable;
    };
    if start >= len {
        return ByteRange::Unsatisfiable;
    }
    let end = if end_raw.is_empty() {
        len - 1
    } else {
        let Ok(end) = end_raw.parse::<u64>() else {
            return ByteRange::Unsatisfiable;
        };
        if end < start {
            return ByteRange::Unsatisfiable;
        }
        end.min(len - 1)
    };
    ByteRange::Partial(start, end)
}

async fn stream_file_body(path: &FsPath, start: Option<u64>, length: u64) -> std::io::Result<Body> {
    let mut file = tokio::fs::File::open(path).await?;
    if let Some(start) = start {
        file.seek(std::io::SeekFrom::Start(start)).await?;
    }
    let reader = file.take(length);
    Ok(Body::from_stream(ReaderStream::new(reader)))
}

async fn serve_video(
    state: &AppState,
    row: &ArtifactDbRow,
    head: bool,
    range: Option<&HeaderValue>,
) -> Response {
    let path = match validate_state_file(state, row) {
        Ok(path) => path,
        Err(resp) => return resp,
    };
    let len = match tokio::fs::metadata(&path).await {
        Ok(meta) => meta.len(),
        Err(err) => {
            return json_error(StatusCode::INTERNAL_SERVER_ERROR, err.to_string());
        }
    };
    let range_header = match range {
        None => None,
        Some(value) => Some(value.to_str().unwrap_or("")),
    };
    let outcome = parse_byte_range(range_header, len);
    let csp = csp_for(ArtifactKind::Video, false);

    let (status, start, length, content_range) = match outcome {
        ByteRange::None => (StatusCode::OK, 0, len, None),
        ByteRange::Partial(start, end) => (
            StatusCode::PARTIAL_CONTENT,
            start,
            end - start + 1,
            Some(format!("bytes {start}-{end}/{len}")),
        ),
        ByteRange::Unsatisfiable => {
            let mut resp = Response::new(Body::empty());
            *resp.status_mut() = StatusCode::RANGE_NOT_SATISFIABLE;
            set_header(&mut resp, "content-range", format!("bytes */{len}"));
            set_header(&mut resp, "accept-ranges", "bytes");
            set_header(&mut resp, "content-length", "0");
            apply_security_headers(&mut resp, true);
            return resp;
        }
    };

    let body = if head {
        Body::empty()
    } else {
        match stream_file_body(&path, (start > 0).then_some(start), length).await {
            Ok(body) => body,
            Err(err) => {
                return json_error(StatusCode::INTERNAL_SERVER_ERROR, err.to_string());
            }
        }
    };
    let mut resp = Response::new(body);
    *resp.status_mut() = status;
    set_header(&mut resp, "content-type", &row.mime_type);
    set_header(&mut resp, "content-length", length.to_string());
    set_header(&mut resp, "accept-ranges", "bytes");
    if let Some(content_range) = content_range {
        set_header(&mut resp, "content-range", content_range);
    }
    set_header(&mut resp, "content-security-policy", csp);
    apply_security_headers(&mut resp, true);
    resp
}

async fn serve_file_like(
    state: &AppState,
    row: &ArtifactDbRow,
    head: bool,
    direct: bool,
) -> Response {
    let path = match validate_state_file(state, row) {
        Ok(path) => path,
        Err(resp) => return resp,
    };
    let len = match tokio::fs::metadata(&path).await {
        Ok(meta) => meta.len(),
        Err(err) => {
            return json_error(StatusCode::INTERNAL_SERVER_ERROR, err.to_string());
        }
    };
    let disposition = build_content_disposition(row.original_filename.as_deref(), &row.filename);
    let body = if head {
        Body::empty()
    } else {
        match stream_file_body(&path, None, len).await {
            Ok(body) => body,
            Err(err) => {
                return json_error(StatusCode::INTERNAL_SERVER_ERROR, err.to_string());
            }
        }
    };
    let mut resp = Response::new(body);
    *resp.status_mut() = StatusCode::OK;
    set_header(&mut resp, "content-type", "application/octet-stream");
    set_header(&mut resp, "content-length", len.to_string());
    set_header(&mut resp, "content-disposition", disposition);
    if direct {
        set_header(
            &mut resp,
            "content-security-policy",
            csp_for(ArtifactKind::File, false),
        );
    }
    apply_security_headers(&mut resp, direct);
    resp
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    use async_trait::async_trait;
    use axum::http::Request;
    use futures::stream;
    use leash_core::db::{RoomDbRow, RoomMemberDbRow};
    use leash_protocol::{
        BotProfile, CreateTerminalRequest, DaemonEvent, ElicitationAction, PendingApproval,
        PendingElicitation, ProjectOrigin, ProjectStatus, PromptFile, PromptImage, PromptSource,
        RoomConcurrencyMode, RuntimeKind, SendPromptResult, SessionDetail, SessionSummary,
        TerminalSummary,
    };
    use serde_json::{Value, json};
    use tokio::sync::{RwLock, broadcast};
    use tower::ServiceExt;
    use uuid::Uuid;

    use crate::acp::AcpRuntimeManager;
    use crate::catalog::AgentCatalogs;
    use crate::engine::LeashEngine;
    use crate::mux::MultiplexerRegistry;
    use crate::notify::FocusTracker;
    use crate::push::WebPushService;
    use crate::remotes::RemoteHostManager;
    use crate::rooms::RoomManager;
    use crate::server::build_router;
    use crate::traits::{AgentRuntime, TerminalBackend, TerminalSnapshot, TerminalStreamEvent};

    const TOKEN: &str = "artifacts-test-token";

    const PNG_BYTES: &[u8] = &[
        0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, b'I', b'H', b'D',
        b'R',
    ];
    const MP4_PREFIX: &[u8] = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00";

    fn mp4_fixture() -> Vec<u8> {
        let mut bytes = MP4_PREFIX.to_vec();
        bytes.extend((0u8..48).map(|i| i.wrapping_mul(3)));
        bytes
    }

    fn header<'a>(headers: &'a HeaderMap, name: &str) -> &'a str {
        headers
            .get(name)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_else(|| panic!("missing header {name}"))
    }

    struct TestRuntime {
        store: Store,
    }

    #[async_trait]
    impl AgentRuntime for TestRuntime {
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
        ) -> anyhow::Result<SessionSummary> {
            let id = session_id.unwrap_or_else(|| Uuid::new_v4().to_string());
            self.store.upsert_session(
                &id,
                agent,
                RuntimeKind::Acp,
                &cwd,
                title.as_deref(),
                mode.as_deref(),
                model.as_deref(),
                effort.as_deref(),
                worktree_path.as_deref(),
                worktree_branch.as_deref(),
                manual,
                now_ms(),
            )?;
            self.store
                .get_session(&id)?
                .ok_or_else(|| anyhow::anyhow!("session not created"))
        }

        async fn list_sessions(&self) -> Vec<SessionSummary> {
            self.store.list_sessions().unwrap_or_default()
        }

        async fn get_session(&self, id: &str) -> Option<SessionDetail> {
            let session = self.store.get_session(id).ok()??;
            let artifacts = summaries_from_rows(
                self.store
                    .list_artifacts_for_session(id)
                    .unwrap_or_default(),
            );
            Some(SessionDetail {
                session,
                timeline: Vec::new(),
                approvals: Vec::new(),
                elicitations: Vec::new(),
                queued_prompts: Vec::new(),
                todos: None,
                artifacts,
                timeline_older_offset: None,
                timeline_newer_offset: None,
            })
        }

        async fn refresh_commands(&self, id: &str) -> anyhow::Result<SessionSummary> {
            self.store
                .get_session(id)?
                .ok_or_else(|| anyhow::anyhow!("session not found"))
        }

        async fn list_all_approvals(&self) -> Vec<PendingApproval> {
            Vec::new()
        }

        async fn list_all_elicitations(&self) -> Vec<PendingElicitation> {
            Vec::new()
        }

        async fn send_prompt(
            &self,
            _id: &str,
            _text: String,
            _images: Vec<PromptImage>,
            _files: Vec<PromptFile>,
            _source: PromptSource,
        ) -> anyhow::Result<SendPromptResult> {
            Ok(SendPromptResult {
                ok: true,
                queued: false,
                queue_id: Uuid::new_v4().to_string(),
                queued_prompts: 0,
            })
        }

        async fn remove_queued_prompt(
            &self,
            _session_id: &str,
            _queue_id: &str,
        ) -> anyhow::Result<bool> {
            Ok(false)
        }

        async fn clear_prompt_queue(&self, _session_id: &str) -> anyhow::Result<usize> {
            Ok(0)
        }

        async fn drain_prompt_queue(&self, _session_id: &str) -> anyhow::Result<bool> {
            Ok(false)
        }

        async fn cancel_turn(&self, _id: &str) -> anyhow::Result<()> {
            Ok(())
        }

        async fn set_paused(&self, id: &str, paused: bool) -> anyhow::Result<()> {
            self.store.set_session_paused(id, paused)
        }

        async fn rename_session(
            &self,
            id: &str,
            title: String,
        ) -> anyhow::Result<Option<SessionSummary>> {
            if !self.store.rename_session(id, &title, now_ms())? {
                return Ok(None);
            }
            self.store.get_session(id)
        }

        async fn set_config_option(
            &self,
            id: &str,
            _config_id: String,
            _value: String,
        ) -> anyhow::Result<SessionSummary> {
            self.store
                .get_session(id)?
                .ok_or_else(|| anyhow::anyhow!("session not found"))
        }

        async fn resolve_approval(
            &self,
            _session_id: &str,
            _request_id: &str,
            _option_id: Option<String>,
        ) -> anyhow::Result<()> {
            Ok(())
        }

        async fn resolve_elicitation(
            &self,
            _session_id: &str,
            _request_id: &str,
            _action: ElicitationAction,
            _content: Option<Value>,
        ) -> anyhow::Result<()> {
            Ok(())
        }

        async fn stop_session(&self, id: &str) -> anyhow::Result<bool> {
            self.store.delete_session(id)
        }
    }

    struct NoTerminals;

    #[async_trait]
    impl TerminalBackend for NoTerminals {
        async fn spawn(&self, _req: CreateTerminalRequest) -> anyhow::Result<TerminalSummary> {
            anyhow::bail!("terminals are unavailable in tests")
        }

        async fn list(&self) -> Vec<TerminalSummary> {
            Vec::new()
        }

        async fn get(&self, _id: &str) -> Option<TerminalSummary> {
            None
        }

        async fn snapshot(&self, _id: &str) -> anyhow::Result<TerminalSnapshot> {
            anyhow::bail!("terminals are unavailable in tests")
        }

        async fn subscribe(
            &self,
            _id: &str,
        ) -> anyhow::Result<broadcast::Receiver<TerminalStreamEvent>> {
            anyhow::bail!("terminals are unavailable in tests")
        }

        async fn write_input(&self, _id: &str, _data: Vec<u8>) -> anyhow::Result<()> {
            Ok(())
        }

        async fn resize(&self, _id: &str, _cols: u16, _rows: u16) -> anyhow::Result<()> {
            Ok(())
        }

        async fn kill(&self, _id: &str) -> anyhow::Result<bool> {
            Ok(false)
        }
    }

    struct TestCtx {
        home: PathBuf,
        store: Store,
        config: Arc<RwLock<LeashConfig>>,
        state: AppState,
        events_tx: broadcast::Sender<DaemonEvent>,
        events: broadcast::Receiver<DaemonEvent>,
    }

    impl Drop for TestCtx {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.home);
        }
    }

    impl TestCtx {
        fn new() -> Self {
            Self::with_listen_url(None)
        }

        fn with_listen_url(listen_url: Option<String>) -> Self {
            let home = std::env::temp_dir()
                .join(format!("leash-artifacts-daemon-test-{}", Uuid::new_v4()));
            std::fs::create_dir_all(&home).unwrap();
            let store = Store::open_in_memory().unwrap();
            let config = Arc::new(RwLock::new(LeashConfig::default()));
            let config_error = Arc::new(RwLock::new(None));
            let (events_tx, events) = broadcast::channel(512);
            let runtime = Arc::new(TestRuntime {
                store: store.clone(),
            });
            let agents: Arc<dyn AgentRuntime> = runtime;
            let catalogs = Arc::new(AgentCatalogs::new(
                store.clone(),
                Arc::clone(&config),
                events_tx.clone(),
                Arc::new(AcpRuntimeManager::new(
                    store.clone(),
                    Arc::clone(&config),
                    events_tx.clone(),
                )),
                false,
                crate::catalog::installed_acp_agents,
            ));
            let rooms = Arc::new(RoomManager::new(
                home.clone(),
                store.clone(),
                agents.clone(),
                events_tx.clone(),
            ));
            let engine = Arc::new(LeashEngine::new(
                home.clone(),
                store.clone(),
                Arc::clone(&config),
                config_error,
                agents.clone(),
                events_tx.clone(),
            ));
            let (shutdown_tx, _shutdown_rx) = tokio::sync::mpsc::unbounded_channel();
            let state = AppState {
                version: "0.0.0-test".into(),
                pid: std::process::id(),
                started_at_ms: now_ms(),
                leash_home: home.display().to_string(),
                auth_token: Some(TOKEN.into()),
                static_dir: None,
                listen_url,
                agents,
                catalogs,
                rooms,
                terminals: Arc::new(NoTerminals),
                multiplexers: Arc::new(MultiplexerRegistry::default_registry()),
                remotes: Arc::new(RemoteHostManager::new(Arc::clone(&config))),
                plugins: Arc::new(crate::plugins::PluginManager::new(
                    home.clone(),
                    home.join("config.json"),
                    home.join("leash.sock"),
                    false,
                    Arc::clone(&config),
                    events_tx.clone(),
                )),
                push: WebPushService::new(&home, store.clone()),
                engine,
                events: events_tx.clone(),
                focus: Arc::new(FocusTracker::default()),
                shutdown_tx,
            };
            Self {
                home,
                store,
                config,
                state,
                events_tx,
                events,
            }
        }

        fn drain_events(&mut self) -> Vec<DaemonEvent> {
            let mut out = Vec::new();
            while let Ok(event) = self.events.try_recv() {
                out.push(event);
            }
            out
        }

        async fn request(
            &self,
            method: &str,
            uri: &str,
            headers: &[(&str, &str)],
            body: Body,
            auth: bool,
        ) -> (StatusCode, HeaderMap, Vec<u8>) {
            let mut builder = Request::builder().method(method).uri(uri);
            if auth {
                builder = builder.header("authorization", format!("Bearer {TOKEN}"));
            }
            for (name, value) in headers {
                builder = builder.header(*name, *value);
            }
            let resp = build_router(self.state.clone())
                .oneshot(builder.body(body).unwrap())
                .await
                .unwrap();
            let status = resp.status();
            let headers = resp.headers().clone();
            let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .unwrap();
            (status, headers, bytes.to_vec())
        }

        async fn call_json(
            &self,
            method: &str,
            uri: &str,
            body: Option<Value>,
        ) -> (StatusCode, Value) {
            let (body, headers) = match body {
                Some(body) => (
                    Body::from(body.to_string()),
                    vec![("content-type", "application/json")],
                ),
                None => (Body::empty(), Vec::new()),
            };
            let (status, _headers, bytes) = self.request(method, uri, &headers, body, true).await;
            let value = if bytes.is_empty() {
                Value::Null
            } else {
                serde_json::from_slice(&bytes).unwrap_or(Value::Null)
            };
            (status, value)
        }

        async fn publish_body(&self, query: &str, body: Body) -> (StatusCode, Value) {
            let uri = if query.is_empty() {
                "/api/artifacts".to_string()
            } else {
                format!("/api/artifacts?{query}")
            };
            let (status, _headers, bytes) = self
                .request(
                    "POST",
                    &uri,
                    &[("content-type", "application/octet-stream")],
                    body,
                    true,
                )
                .await;
            let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
            (status, value)
        }

        async fn publish(&self, query: &str, body: Vec<u8>) -> (StatusCode, Value) {
            self.publish_body(query, Body::from(body)).await
        }

        async fn publish_ok(&self, query: &str, body: Vec<u8>) -> Value {
            let (status, value) = self.publish(query, body).await;
            assert_eq!(status, StatusCode::CREATED, "publish failed: {value}");
            value
        }

        fn artifacts_dir(&self) -> PathBuf {
            self.home.join("artifacts")
        }
    }

    fn seed_project(store: &Store, id: &str, title: &str) {
        store
            .create_project(id, title, Some("test project"), now_ms())
            .unwrap();
    }

    fn seed_session(store: &Store, id: &str, title: &str) {
        store
            .upsert_session(
                id,
                AgentKind::Claude,
                RuntimeKind::Acp,
                "/tmp/ws-artifacts",
                Some(title),
                None,
                None,
                None,
                None,
                None,
                true,
                now_ms(),
            )
            .unwrap();
    }

    fn seed_session_in_project(
        store: &Store,
        id: &str,
        title: &str,
        project_id: &str,
        origin: ProjectOrigin,
    ) {
        seed_session(store, id, title);
        store
            .set_session_project(id, Some(project_id), Some(origin), now_ms())
            .unwrap();
    }

    fn seed_room(
        store: &Store,
        room_id: &str,
        title: &str,
        member_session_id: &str,
        project_id: Option<&str>,
    ) {
        seed_session(store, member_session_id, "Room Bot Session");
        let bot = BotProfile {
            id: format!("bot-{room_id}"),
            slug: format!("bot-{room_id}"),
            name: "Bot".into(),
            avatar: "🤖".into(),
            color: "emerald".into(),
            agent: AgentKind::Claude,
            model: None,
            effort: None,
            mode: None,
            role: String::new(),
            can_edit: true,
            instructions_md: String::new(),
            instructions_path: None,
            created_at_ms: now_ms(),
            updated_at_ms: now_ms(),
        };
        store.upsert_bot(&bot).unwrap();
        let room = RoomDbRow {
            id: room_id.into(),
            title: title.into(),
            cwd: "/tmp/ws-room".into(),
            worktree_path: None,
            worktree_branch: None,
            concurrency_mode: RoomConcurrencyMode::Serial,
            max_bot_hops: 6,
            paused: false,
            created_at_ms: now_ms(),
            updated_at_ms: now_ms(),
            project_id: project_id.map(str::to_owned),
            project_origin: project_id.map(|_| ProjectOrigin::Attached),
            archived_at: None,
        };
        store.upsert_room(&room).unwrap();
        store
            .add_room_member(&RoomMemberDbRow {
                room_id: room_id.into(),
                bot_id: bot.id,
                handle: "bot".into(),
                session_id: member_session_id.into(),
                last_seen_seq: 0,
                joined_at_ms: now_ms(),
            })
            .unwrap();
    }

    #[tokio::test]
    async fn uploads_stream_all_kinds_and_serves_them_safely() {
        let ctx = TestCtx::new();
        let html = b"<!doctype html><html><head><title>Streamed</title></head><body><h1>Hi</h1></body></html>".to_vec();
        let chunks = vec![
            Ok::<Vec<u8>, std::io::Error>(html[..20].to_vec()),
            Ok(html[20..40].to_vec()),
            Ok(html[40..].to_vec()),
        ];
        let (status, published) = ctx
            .publish_body(
                "kind=html&agent=claude&title=Demo%20Report",
                Body::from_stream(stream::iter(chunks)),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{published}");
        assert_eq!(published["artifact"]["kind"], "html");
        assert_eq!(published["artifact"]["title"], "Demo Report");
        assert_eq!(published["artifact"]["size_bytes"], html.len() as i64);
        let html_id = published["artifact"]["id"].as_str().unwrap().to_string();
        assert_eq!(published["url"], format!("/artifacts/{html_id}"));

        // Capability route needs no daemon token and carries the sandbox headers.
        let (status, headers, body) = ctx
            .request(
                "GET",
                &format!("/artifacts/{html_id}"),
                &[],
                Body::empty(),
                false,
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, html);
        assert_eq!(header(&headers, "content-type"), "text/html; charset=utf-8");
        assert_eq!(header(&headers, "cache-control"), "no-store");
        assert_eq!(header(&headers, "x-content-type-options"), "nosniff");
        assert_eq!(header(&headers, "referrer-policy"), "no-referrer");
        assert_eq!(header(&headers, "x-frame-options"), "DENY");
        assert_eq!(
            header(&headers, "content-security-policy"),
            artifacts::HTML_DIRECT_CSP
        );

        // Authenticated metadata + rendered content endpoints.
        let (status, detail) = ctx
            .call_json("GET", &format!("/api/artifacts/{html_id}"), None)
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(detail["artifact"]["id"], html_id);
        assert_eq!(detail["url"], format!("/artifacts/{html_id}"));
        let (status, headers, content) = ctx
            .request(
                "GET",
                &format!("/api/artifacts/{html_id}/content"),
                &[],
                Body::empty(),
                true,
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(content, html);
        assert_eq!(
            header(&headers, "content-security-policy"),
            artifacts::HTML_DIRECT_CSP
        );

        // Markdown: `format` is accepted as an alias of `kind` and title comes from the heading.
        let md = b"# Hello World\n\n| A | B |\n| - | - |\n| 1 | 2 |\n";
        let published = ctx
            .publish_ok("format=markdown&agent=claude", md.to_vec())
            .await;
        assert_eq!(published["artifact"]["kind"], "markdown");
        assert_eq!(published["artifact"]["title"], "Hello World");
        let md_id = published["artifact"]["id"].as_str().unwrap().to_string();
        let (status, headers, body) = ctx
            .request(
                "GET",
                &format!("/artifacts/{md_id}"),
                &[],
                Body::empty(),
                false,
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        let rendered = String::from_utf8(body).unwrap();
        assert!(rendered.contains("<h1>Hello World</h1>"));
        assert!(rendered.contains("<table>"));
        assert_eq!(
            header(&headers, "content-security-policy"),
            artifacts::MARKDOWN_DIRECT_CSP
        );
        assert_eq!(header(&headers, "x-frame-options"), "DENY");

        // PNG image: inferred from the filename/magic bytes.
        let published = ctx
            .publish_ok("agent=claude&filename=chart.png", PNG_BYTES.to_vec())
            .await;
        assert_eq!(published["artifact"]["kind"], "image");
        assert_eq!(published["artifact"]["mime_type"], "image/png");
        assert_eq!(published["artifact"]["title"], "chart");
        let img_id = published["artifact"]["id"].as_str().unwrap().to_string();
        let (status, headers, body) = ctx
            .request(
                "GET",
                &format!("/artifacts/{img_id}"),
                &[],
                Body::empty(),
                false,
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, PNG_BYTES);
        assert_eq!(header(&headers, "content-type"), "image/png");
        assert_eq!(
            header(&headers, "content-security-policy"),
            artifacts::IMAGE_DIRECT_CSP
        );
        let (status, _, _) = ctx
            .request(
                "GET",
                &format!("/artifacts/{img_id}/embed"),
                &[],
                Body::empty(),
                false,
            )
            .await;
        assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
        let (status, _, _) = ctx
            .request(
                "GET",
                &format!("/api/artifacts/{img_id}/content"),
                &[],
                Body::empty(),
                true,
            )
            .await;
        assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE);

        // Generic file download-only.
        let file_bytes = b"%PDF-1.4 fake pdf".to_vec();
        let published = ctx
            .publish_ok(
                "agent=claude&filename=sheet.pdf&title=Sheet",
                file_bytes.clone(),
            )
            .await;
        assert_eq!(published["artifact"]["kind"], "file");
        assert_eq!(
            published["artifact"]["mime_type"],
            "application/octet-stream"
        );
        let file_id = published["artifact"]["id"].as_str().unwrap().to_string();
        let (status, headers, body) = ctx
            .request(
                "GET",
                &format!("/artifacts/{file_id}"),
                &[],
                Body::empty(),
                false,
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, file_bytes);
        assert_eq!(header(&headers, "content-type"), "application/octet-stream");
        assert!(
            header(&headers, "content-disposition")
                .starts_with("attachment; filename=\"sheet.pdf\"")
        );
        assert_eq!(
            header(&headers, "content-security-policy"),
            artifacts::FILE_CSP
        );
        assert_eq!(header(&headers, "x-frame-options"), "DENY");

        // SVG is never an inline image: `.svg` without a kind is forced to File.
        let svg = b"<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>";
        let published = ctx
            .publish_ok("agent=claude&filename=diagram.svg", svg.to_vec())
            .await;
        assert_eq!(published["artifact"]["kind"], "file");
        assert_eq!(
            published["artifact"]["mime_type"],
            "application/octet-stream"
        );
        let svg_id = published["artifact"]["id"].as_str().unwrap().to_string();
        let (status, headers, _) = ctx
            .request(
                "GET",
                &format!("/artifacts/{svg_id}"),
                &[],
                Body::empty(),
                false,
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(header(&headers, "content-type"), "application/octet-stream");
        assert!(header(&headers, "content-disposition").contains("diagram.svg"));
        assert!(!header(&headers, "content-type").contains("svg"));

        // Explicit image kind with SVG bytes is rejected.
        let (status, body) = ctx
            .publish("kind=image&agent=claude&filename=diagram.svg", svg.to_vec())
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");

        // Validation errors.
        let (status, _) = ctx.publish("kind=html", html.clone()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "agent is required");
        let (status, _) = ctx.publish("kind=exe&agent=claude", html.clone()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let (status, _) = ctx
            .publish("kind=html&agent=claude", vec![0xff, 0xfe, 0xfd])
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "invalid UTF-8 html");
        let (status, _) = ctx.publish("kind=html&agent=claude", Vec::new()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "empty body");
    }

    #[tokio::test]
    async fn list_filters_searches_and_reports_total_bytes() {
        let ctx = TestCtx::new();
        let a = ctx
            .publish_ok(
                "kind=html&agent=claude&title=Alpha%20Report",
                b"<p>alpha</p>".to_vec(),
            )
            .await;
        let b = ctx
            .publish_ok(
                "kind=image&agent=opencode&filename=chart.png&title=Chart",
                PNG_BYTES.to_vec(),
            )
            .await;
        let c = ctx
            .publish_ok(
                "kind=markdown&agent=claude&title=Notes",
                b"# Notes\n".to_vec(),
            )
            .await;
        let id_a = a["artifact"]["id"].as_str().unwrap();
        let id_b = b["artifact"]["id"].as_str().unwrap();
        let total = a["artifact"]["size_bytes"].as_i64().unwrap()
            + b["artifact"]["size_bytes"].as_i64().unwrap()
            + c["artifact"]["size_bytes"].as_i64().unwrap();

        let (status, list) = ctx.call_json("GET", "/api/artifacts", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(list["artifacts"].as_array().unwrap().len(), 3);
        assert_eq!(list["total_bytes"], total);
        for item in list["artifacts"].as_array().unwrap() {
            let id = item["id"].as_str().unwrap();
            assert_eq!(item["url"], format!("/artifacts/{id}"));
        }

        let (status, list) = ctx
            .call_json("GET", "/api/artifacts?kind=image", None)
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(list["artifacts"].as_array().unwrap().len(), 1);
        assert_eq!(list["artifacts"][0]["id"], id_b);
        assert_eq!(list["total_bytes"], PNG_BYTES.len() as i64);

        let (status, list) = ctx
            .call_json("GET", "/api/artifacts?agent=opencode", None)
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(list["artifacts"].as_array().unwrap().len(), 1);
        assert_eq!(list["artifacts"][0]["id"], id_b);

        let (status, list) = ctx.call_json("GET", "/api/artifacts?q=Alpha", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(list["artifacts"].as_array().unwrap().len(), 1);
        assert_eq!(list["artifacts"][0]["id"], id_a);

        let (status, list) = ctx
            .call_json("GET", "/api/artifacts?format=markdown", None)
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(list["artifacts"].as_array().unwrap().len(), 1);
        assert_eq!(list["artifacts"][0]["title"], "Notes");

        // Pagination limits rows but `total_bytes` still sums every matching row.
        let (status, list) = ctx
            .call_json("GET", "/api/artifacts?limit=1&offset=1", None)
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(list["artifacts"].as_array().unwrap().len(), 1);
        assert_eq!(list["total_bytes"], total);

        let (status, _) = ctx.call_json("GET", "/api/artifacts?kind=exe", None).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);

        let (status, _, _) = ctx
            .request("GET", "/api/artifacts", &[], Body::empty(), false)
            .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn streaming_enforces_kind_limit_and_rolls_back_failed_db_inserts() {
        let ctx = TestCtx::new();
        ctx.config.write().await.artifacts.max_text_bytes = 16;

        let oversized = b"0123456789abcdefghij".to_vec();
        let (status, body) = ctx
            .publish_body(
                "kind=html&agent=claude",
                Body::from_stream(stream::iter(vec![
                    Ok::<Vec<u8>, std::io::Error>(oversized[..8].to_vec()),
                    Ok(oversized[8..].to_vec()),
                ])),
            )
            .await;
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE, "{body}");
        assert_eq!(body["limit"], 16);
        // No artifact row and no leaked temp files after a 413.
        assert_eq!(ctx.artifacts_dir().read_dir().unwrap().count(), 0);

        // Exactly at the limit succeeds.
        let published = ctx
            .publish_body(
                "kind=html&agent=claude",
                Body::from_stream(stream::iter(vec![
                    Ok::<Vec<u8>, std::io::Error>(b"01234567".to_vec()),
                    Ok(b"89abcdef".to_vec()),
                ])),
            )
            .await;
        assert!(published.0 == StatusCode::CREATED, "{:?}", published.1);

        // DB failure rolls back the already-renamed artifact file.
        let home =
            std::env::temp_dir().join(format!("leash-artifacts-rollback-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&home).unwrap();
        let store = Store::open_in_memory().unwrap();
        let dir = artifacts::artifacts_dir(&home);
        let staged = artifacts::store_artifact_bytes(
            &dir,
            b"<p>rolled back</p>",
            Some(ArtifactKind::Html),
            Some("Rollback"),
            None,
            &ArtifactLimits::default(),
        )
        .unwrap();
        let row = ArtifactDbRow {
            id: staged.id.clone(),
            title: staged.title.clone(),
            kind: staged.kind,
            mime_type: staged.mime_type.clone(),
            filename: staged.filename.clone(),
            original_filename: None,
            size_bytes: staged.size_bytes,
            sha256: staged.sha256.clone(),
            agent: "claude".into(),
            session_id: Some("missing-session".into()),
            room_id: None,
            project_id: None,
            external_session_id: None,
            session_title: None,
            room_title: None,
            created_at: now_ms(),
        };
        assert!(insert_artifact_or_rollback(&store, &row, &staged).is_err());
        assert!(!staged.path.exists());
        assert!(store.get_artifact(&staged.id).unwrap().is_none());
        let _ = std::fs::remove_dir_all(&home);
    }

    #[tokio::test]
    async fn url_resolution_prefers_public_url_then_listen_url_then_relative() {
        let mut ctx = TestCtx::new();
        let published = ctx
            .publish_ok("kind=html&agent=claude", b"<p>rel</p>".to_vec())
            .await;
        let id = published["artifact"]["id"].as_str().unwrap().to_string();
        assert_eq!(published["url"], format!("/artifacts/{id}"));
        assert_eq!(published["artifact"]["url"], format!("/artifacts/{id}"));

        ctx.state.listen_url = Some("http://127.0.0.1:47821/".into());
        let published = ctx
            .publish_ok("kind=html&agent=claude", b"<p>loop</p>".to_vec())
            .await;
        let id = published["artifact"]["id"].as_str().unwrap().to_string();
        assert_eq!(
            published["url"],
            format!("http://127.0.0.1:47821/artifacts/{id}")
        );
        let (status, detail) = ctx
            .call_json("GET", &format!("/api/artifacts/{id}"), None)
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            detail["url"],
            format!("http://127.0.0.1:47821/artifacts/{id}")
        );
        assert_eq!(detail["artifact"]["url"], detail["url"]);

        ctx.config.write().await.public_url = "https://leash.example.ts.net:8449/".into();
        let published = ctx
            .publish_ok("kind=html&agent=claude", b"<p>public</p>".to_vec())
            .await;
        let id = published["artifact"]["id"].as_str().unwrap().to_string();
        assert_eq!(
            published["url"],
            format!("https://leash.example.ts.net:8449/artifacts/{id}")
        );
        let (status, detail) = ctx
            .call_json("GET", &format!("/api/artifacts/{id}"), None)
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            detail["url"],
            format!("https://leash.example.ts.net:8449/artifacts/{id}")
        );

        // Direct helper checks, including subpath publicUrl and precedence.
        let mut cfg = LeashConfig {
            public_url: "https://example.test/leash".into(),
            ..Default::default()
        };
        assert_eq!(
            artifact_url(&cfg, Some("http://127.0.0.1:1"), &id),
            format!("https://example.test/leash/artifacts/{id}")
        );
        cfg.public_url.clear();
        assert_eq!(
            artifact_url(&cfg, Some("http://127.0.0.1:1/"), &id),
            format!("http://127.0.0.1:1/artifacts/{id}")
        );
        assert_eq!(artifact_url(&cfg, None, &id), format!("/artifacts/{id}"));
    }

    #[tokio::test]
    async fn embed_headers_allow_framing_without_x_frame_options_or_same_origin() {
        let ctx = TestCtx::new();
        let published = ctx
            .publish_ok(
                "kind=html&agent=claude&title=Frame%20Me",
                b"<!doctype html><html><body><script>1</script></body></html>".to_vec(),
            )
            .await;
        let id = published["artifact"]["id"].as_str().unwrap().to_string();

        let (status, headers, _) = ctx
            .request(
                "GET",
                &format!("/artifacts/{id}"),
                &[],
                Body::empty(),
                false,
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        let direct_csp = header(&headers, "content-security-policy");
        assert_eq!(direct_csp, artifacts::HTML_DIRECT_CSP);
        assert!(direct_csp.contains("frame-ancestors 'none'"));
        assert!(!direct_csp.contains("allow-same-origin"));
        assert_eq!(header(&headers, "x-frame-options"), "DENY");

        let (status, headers, body) = ctx
            .request(
                "GET",
                &format!("/artifacts/{id}/embed"),
                &[],
                Body::empty(),
                false,
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        assert!(
            String::from_utf8(body)
                .unwrap()
                .contains("<script>1</script>")
        );
        let embed_csp = header(&headers, "content-security-policy");
        assert_eq!(embed_csp, artifacts::HTML_EMBED_CSP);
        assert!(embed_csp.contains("frame-ancestors *"));
        assert!(!embed_csp.contains("allow-same-origin"));
        assert!(headers.get("x-frame-options").is_none());
        assert_eq!(header(&headers, "cache-control"), "no-store");
        assert_eq!(header(&headers, "x-content-type-options"), "nosniff");
        assert_eq!(header(&headers, "referrer-policy"), "no-referrer");

        // Invalid ids and unknown ids are 404; management API requires auth.
        let (status, _, _) = ctx
            .request("GET", "/artifacts/not-an-id", &[], Body::empty(), false)
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let unknown = "0".repeat(32);
        let (status, _, _) = ctx
            .request(
                "GET",
                &format!("/artifacts/{unknown}"),
                &[],
                Body::empty(),
                false,
            )
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let (status, _, _) = ctx
            .request(
                "GET",
                &format!("/api/artifacts/{id}"),
                &[],
                Body::empty(),
                false,
            )
            .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        let (status, _, _) = ctx
            .request(
                "POST",
                "/api/artifacts?kind=html&agent=claude",
                &[],
                Body::from("<p>x</p>"),
                false,
            )
            .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);

        // A symlinked stored file is rejected instead of being served.
        #[cfg(unix)]
        {
            let stored = ctx.artifacts_dir().join(format!("{id}.html"));
            let outside = ctx.home.join("outside.html");
            std::fs::write(&outside, b"<p>secret</p>").unwrap();
            std::fs::remove_file(&stored).unwrap();
            std::os::unix::fs::symlink(&outside, &stored).unwrap();
            let (status, _, _) = ctx
                .request(
                    "GET",
                    &format!("/artifacts/{id}"),
                    &[],
                    Body::empty(),
                    false,
                )
                .await;
            assert_eq!(status, StatusCode::NOT_FOUND);
        }
    }

    #[tokio::test]
    async fn video_supports_head_and_single_byte_ranges() {
        let ctx = TestCtx::new();
        let mp4 = mp4_fixture();
        let len = mp4.len() as u64;
        let published = ctx
            .publish_ok("agent=claude&filename=clip.mp4&title=Clip", mp4.clone())
            .await;
        assert_eq!(published["artifact"]["kind"], "video");
        assert_eq!(published["artifact"]["mime_type"], "video/mp4");
        let id = published["artifact"]["id"].as_str().unwrap().to_string();

        let (status, headers, body) = ctx
            .request(
                "HEAD",
                &format!("/artifacts/{id}"),
                &[],
                Body::empty(),
                false,
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        assert!(body.is_empty());
        assert_eq!(header(&headers, "content-length"), len.to_string());
        assert_eq!(header(&headers, "content-type"), "video/mp4");
        assert_eq!(header(&headers, "accept-ranges"), "bytes");
        assert_eq!(
            header(&headers, "content-security-policy"),
            artifacts::VIDEO_DIRECT_CSP
        );
        assert_eq!(header(&headers, "x-frame-options"), "DENY");
        assert_eq!(header(&headers, "cache-control"), "no-store");

        let (status, headers, body) = ctx
            .request(
                "GET",
                &format!("/artifacts/{id}"),
                &[],
                Body::empty(),
                false,
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, mp4);
        assert_eq!(header(&headers, "content-length"), len.to_string());

        let (status, headers, body) = ctx
            .request(
                "GET",
                &format!("/artifacts/{id}"),
                &[("range", "bytes=4-15")],
                Body::empty(),
                false,
            )
            .await;
        assert_eq!(status, StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            header(&headers, "content-range"),
            format!("bytes 4-15/{len}")
        );
        assert_eq!(header(&headers, "content-length"), "12");
        assert_eq!(header(&headers, "accept-ranges"), "bytes");
        assert_eq!(body, mp4[4..=15]);

        let (status, headers, body) = ctx
            .request(
                "GET",
                &format!("/artifacts/{id}"),
                &[("range", "bytes=50-")],
                Body::empty(),
                false,
            )
            .await;
        assert_eq!(status, StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            header(&headers, "content-range"),
            format!("bytes 50-63/{len}")
        );
        assert_eq!(body, mp4[50..64]);

        let (status, headers, body) = ctx
            .request(
                "GET",
                &format!("/artifacts/{id}"),
                &[("range", "bytes=-8")],
                Body::empty(),
                false,
            )
            .await;
        assert_eq!(status, StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            header(&headers, "content-range"),
            format!("bytes 56-63/{len}")
        );
        assert_eq!(body, mp4[56..64]);

        let (status, headers, body) = ctx
            .request(
                "GET",
                &format!("/artifacts/{id}"),
                &[("range", "bytes=60-999")],
                Body::empty(),
                false,
            )
            .await;
        assert_eq!(status, StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            header(&headers, "content-range"),
            format!("bytes 60-63/{len}")
        );
        assert_eq!(body, mp4[60..64]);

        for bad_range in [
            "bytes=64-",
            "bytes=10-5",
            "bytes=abc",
            "bytes=0-1,3-4",
            "bytes=-0",
            "items=0-1",
        ] {
            let (status, headers, body) = ctx
                .request(
                    "GET",
                    &format!("/artifacts/{id}"),
                    &[("range", bad_range)],
                    Body::empty(),
                    false,
                )
                .await;
            assert_eq!(
                status,
                StatusCode::RANGE_NOT_SATISFIABLE,
                "range {bad_range}"
            );
            assert_eq!(header(&headers, "content-range"), format!("bytes */{len}"));
            assert!(body.is_empty());
        }

        let (status, headers, body) = ctx
            .request(
                "HEAD",
                &format!("/artifacts/{id}"),
                &[("range", "bytes=0-9")],
                Body::empty(),
                false,
            )
            .await;
        assert_eq!(status, StatusCode::PARTIAL_CONTENT);
        assert_eq!(header(&headers, "content-length"), "10");
        assert_eq!(
            header(&headers, "content-range"),
            format!("bytes 0-9/{len}")
        );
        assert!(body.is_empty());
    }

    #[tokio::test]
    async fn download_sanitizes_and_encodes_filenames() {
        let ctx = TestCtx::new();
        let published = ctx
            .publish_ok(
                "kind=file&agent=claude&filename=..%2F..%2Fetc%2Frelat%C3%B3rio%20final.pdf&title=Relatorio",
                b"pdfdata".to_vec(),
            )
            .await;
        assert_eq!(
            published["artifact"]["original_filename"],
            "relatório final.pdf"
        );
        let id = published["artifact"]["id"].as_str().unwrap().to_string();
        let (status, headers, body) = ctx
            .request(
                "GET",
                &format!("/artifacts/{id}/download"),
                &[],
                Body::empty(),
                false,
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, b"pdfdata");
        assert_eq!(
            header(&headers, "content-disposition"),
            "attachment; filename=\"relat_rio final.pdf\"; filename*=UTF-8''relat%C3%B3rio%20final.pdf"
        );
        assert_eq!(header(&headers, "content-type"), "application/octet-stream");
        assert_eq!(header(&headers, "cache-control"), "no-store");
        assert_eq!(header(&headers, "x-content-type-options"), "nosniff");
        assert_eq!(header(&headers, "referrer-policy"), "no-referrer");

        // CRLF / quote injection is stripped from both the plain and RFC 5987 names.
        let published = ctx
            .publish_ok(
                "kind=file&agent=claude&filename=evil%0D%0AX-Evil%3A%201%22.txt&title=Evil",
                b"evil".to_vec(),
            )
            .await;
        let evil_id = published["artifact"]["id"].as_str().unwrap().to_string();
        let (status, headers, _) = ctx
            .request(
                "GET",
                &format!("/artifacts/{evil_id}/download"),
                &[],
                Body::empty(),
                false,
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        let disposition = header(&headers, "content-disposition").to_string();
        assert!(!disposition.contains('\r'));
        assert!(!disposition.contains('\n'));
        assert_eq!(disposition.matches('"').count(), 2);
        assert!(!disposition.contains("X-Evil\""));
        assert!(disposition.contains("filename=\"evilX-Evil: 1.txt\""));

        // Missing original filename falls back to the server-generated `<id>.<ext>`.
        let published = ctx
            .publish_ok("kind=file&agent=claude&title=NoName", b"raw".to_vec())
            .await;
        let fallback_id = published["artifact"]["id"].as_str().unwrap().to_string();
        let (status, headers, _) = ctx
            .request(
                "GET",
                &format!("/artifacts/{fallback_id}/download"),
                &[],
                Body::empty(),
                false,
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        let disposition = header(&headers, "content-disposition");
        assert!(disposition.contains(&format!("filename=\"{fallback_id}.bin\"")));
        assert!(disposition.contains(&format!("filename*=UTF-8''{fallback_id}.bin")));
    }

    #[tokio::test]
    async fn session_room_project_artifacts_events_and_detach_preview() {
        let mut ctx = TestCtx::new();
        seed_project(&ctx.store, "p1", "Project One");
        seed_session_in_project(
            &ctx.store,
            "s1",
            "Session One",
            "p1",
            ProjectOrigin::Attached,
        );

        let _ = ctx.drain_events();
        let published = ctx
            .publish_ok(
                "kind=html&agent=claude&session_id=s1&title=Deliverable",
                b"<p>done</p>".to_vec(),
            )
            .await;
        assert_eq!(published["artifact"]["session_id"], "s1");
        assert_eq!(published["artifact"]["session_title"], "Session One");
        assert!(published["artifact"]["room_id"].is_null());
        let artifact_id = published["artifact"]["id"].as_str().unwrap().to_string();
        let events = ctx.drain_events();
        assert!(
            events
                .iter()
                .any(|event| matches!(event, DaemonEvent::ArtifactsChanged))
        );
        assert!(
            events
                .iter()
                .any(|event| matches!(event, DaemonEvent::ProjectsChanged))
        );
        assert_eq!(
            events
                .iter()
                .filter(|event| matches!(event, DaemonEvent::ArtifactsChanged))
                .count(),
            1
        );

        // Unlinked artifacts emit only ArtifactsChanged.
        let published = ctx
            .publish_ok(
                "kind=markdown&agent=claude&title=Standalone",
                b"# Standalone\n".to_vec(),
            )
            .await;
        let standalone_id = published["artifact"]["id"].as_str().unwrap().to_string();
        let events = ctx.drain_events();
        assert!(
            events
                .iter()
                .any(|event| matches!(event, DaemonEvent::ArtifactsChanged))
        );
        assert!(
            !events
                .iter()
                .any(|event| matches!(event, DaemonEvent::ProjectsChanged))
        );

        // Session detail (AcpRuntimeManager persisted path) includes artifacts.
        let acp = AcpRuntimeManager::new(
            ctx.store.clone(),
            Arc::clone(&ctx.config),
            ctx.events_tx.clone(),
        );
        let detail = acp.get_session("s1").await.expect("session detail");
        assert_eq!(detail.artifacts.len(), 1);
        assert_eq!(detail.artifacts[0].id, artifact_id);
        assert_eq!(detail.artifacts[0].url, format!("/artifacts/{artifact_id}"));

        // Room membership auto-resolves room_id/room_title on publish.
        seed_project(&ctx.store, "p2", "Project Two");
        seed_room(&ctx.store, "r1", "Design Room", "s-bot", Some("p2"));
        let _ = ctx.drain_events();
        let published = ctx
            .publish_ok(
                "kind=html&agent=claude&session_id=s-bot&title=Room%20Artifact",
                b"<p>room</p>".to_vec(),
            )
            .await;
        assert_eq!(published["artifact"]["session_id"], "s-bot");
        assert_eq!(published["artifact"]["session_title"], "Room Bot Session");
        assert_eq!(published["artifact"]["room_id"], "r1");
        assert_eq!(published["artifact"]["room_title"], "Design Room");
        assert!(published["artifact"]["project_id"].is_null());
        let room_artifact_id = published["artifact"]["id"].as_str().unwrap().to_string();
        let events = ctx.drain_events();
        assert!(
            events
                .iter()
                .any(|event| matches!(event, DaemonEvent::ArtifactsChanged))
        );
        assert!(
            events
                .iter()
                .any(|event| matches!(event, DaemonEvent::ProjectsChanged)),
            "room athlete linked through a project room emits ProjectsChanged"
        );

        let room_detail = ctx
            .state
            .rooms
            .get_room_detail("r1")
            .await
            .unwrap()
            .expect("room detail");
        assert_eq!(room_detail.artifacts.len(), 1);
        assert_eq!(room_detail.artifacts[0].id, room_artifact_id);
        assert_eq!(
            room_detail.artifacts[0].url,
            format!("/artifacts/{room_artifact_id}")
        );

        // Project details expose artifacts and artifact_count via the dynamic union.
        let (status, p1) = ctx.call_json("GET", "/api/projects/p1", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(p1["project"]["artifact_count"], 1);
        assert_eq!(p1["artifact_count"], 1);
        assert_eq!(p1["artifacts"].as_array().unwrap().len(), 1);
        assert_eq!(p1["artifacts"][0]["id"], artifact_id.as_str());
        assert_eq!(
            p1["artifacts"][0]["url"],
            format!("/artifacts/{artifact_id}")
        );
        let (status, p2) = ctx.call_json("GET", "/api/projects/p2", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(p2["project"]["artifact_count"], 1);
        assert_eq!(p2["artifacts"][0]["id"], room_artifact_id.as_str());

        // Session/room filters work on the list endpoint too.
        let (status, list) = ctx
            .call_json("GET", "/api/artifacts?project_id=p2", None)
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(list["artifacts"].as_array().unwrap().len(), 1);
        assert_eq!(list["artifacts"][0]["id"], room_artifact_id.as_str());

        // detach-preview lists artifacts that would leave the project view.
        let (status, preview) = ctx
            .call_json("GET", "/api/projects/p1/detach-preview?session_id=s1", None)
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(preview["can_detach"], true);
        assert_eq!(preview["affected_artifacts"].as_array().unwrap().len(), 1);
        assert_eq!(preview["affected_artifacts"][0]["id"], artifact_id.as_str());
        assert_eq!(
            preview["affected_artifacts"][0]["url"],
            format!("/artifacts/{artifact_id}")
        );

        let (status, detached) = ctx
            .call_json(
                "POST",
                "/api/projects/p1/detach",
                Some(json!({ "session_id": "s1" })),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{detached}");
        let (status, p1) = ctx.call_json("GET", "/api/projects/p1", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(p1["project"]["artifact_count"], 0);
        assert_eq!(p1["artifacts"].as_array().unwrap().len(), 0);
        // The artifact itself survives detaching.
        let (status, _) = ctx
            .call_json("GET", &format!("/api/artifacts/{artifact_id}"), None)
            .await;
        assert_eq!(status, StatusCode::OK);

        // Deleting a project-linked artifact removes row + file and emits both events.
        let _ = ctx.drain_events();
        let room_file = ctx.artifacts_dir().join(format!("{room_artifact_id}.html"));
        assert!(room_file.exists());
        let (status, deleted) = ctx
            .call_json(
                "DELETE",
                &format!("/api/artifacts/{room_artifact_id}"),
                None,
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(deleted["ok"], true);
        assert_eq!(deleted["deleted"], true);
        assert!(!room_file.exists());
        assert!(ctx.store.get_artifact(&room_artifact_id).unwrap().is_none());
        let events = ctx.drain_events();
        assert!(
            events
                .iter()
                .any(|event| matches!(event, DaemonEvent::ArtifactsChanged))
        );
        assert!(
            events
                .iter()
                .any(|event| matches!(event, DaemonEvent::ProjectsChanged))
        );
        let (status, _, _) = ctx
            .request(
                "GET",
                &format!("/artifacts/{room_artifact_id}"),
                &[],
                Body::empty(),
                false,
            )
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let (status, deleted_again) = ctx
            .call_json(
                "DELETE",
                &format!("/api/artifacts/{room_artifact_id}"),
                None,
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(deleted_again["deleted"], false);

        // Unlinked artifact list still has the standalone markdown artifact.
        let (status, list) = ctx.call_json("GET", "/api/artifacts", None).await;
        assert_eq!(status, StatusCode::OK);
        let ids: Vec<&str> = list["artifacts"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["id"].as_str().unwrap())
            .collect();
        assert!(ids.contains(&standalone_id.as_str()));
        assert!(!ids.contains(&room_artifact_id.as_str()));
    }

    #[tokio::test]
    async fn publish_context_resolution_project_guard_and_completed_projects() {
        let mut ctx = TestCtx::new();
        seed_project(&ctx.store, "p1", "Completed Project");
        seed_session_in_project(
            &ctx.store,
            "s1",
            "Live Session",
            "p1",
            ProjectOrigin::Created,
        );
        // Seed a native id so the (agent, native_session_id) resolution path is exercised.
        ctx.store
            .update_session_runtime_state("s1", "idle", false, Some("native-abc"), None, now_ms())
            .unwrap();
        ctx.store
            .update_project("p1", None, None, Some(ProjectStatus::Completed), now_ms())
            .unwrap();

        // Publishing from a live session of a completed project is allowed without an explicit
        // project guard and still shows up in the project detail via the dynamic union.
        let published = ctx
            .publish_ok(
                "kind=html&agent=claude&session_id=native-abc&title=Deliverable",
                b"<p>x</p>".to_vec(),
            )
            .await;
        assert_eq!(published["artifact"]["session_id"], "s1");
        assert_eq!(published["artifact"]["session_title"], "Live Session");
        assert!(published["artifact"]["project_id"].is_null());
        let (status, project) = ctx.call_json("GET", "/api/projects/p1", None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(project["project"]["artifact_count"], 1);

        // Explicit --project on a closed project is guarded.
        let (status, body) = ctx
            .publish(
                "kind=html&agent=claude&project_id=p1",
                b"<p>blocked</p>".to_vec(),
            )
            .await;
        assert_eq!(status, StatusCode::CONFLICT, "{body}");
        assert_eq!(body["error"], "project_not_open");
        assert_eq!(body["status"], "completed");

        // Reopen only when explicitly requested.
        let published = ctx
            .publish_ok(
                "kind=html&agent=claude&project_id=p1&reopen_project=true&title=Explicit",
                b"<p>reopened</p>".to_vec(),
            )
            .await;
        assert_eq!(published["artifact"]["project_id"], "p1");
        assert_eq!(
            ctx.store.get_project("p1").unwrap().unwrap().status,
            ProjectStatus::Open
        );

        // Unknown project, unknown room/session and unresolved native ids.
        let (status, body) = ctx
            .publish(
                "kind=html&agent=claude&project_id=missing",
                b"<p>x</p>".to_vec(),
            )
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{body}");

        let published = ctx
            .publish_ok(
                "kind=html&agent=claude&session_id=no-such-session&room_id=no-such-room&title=Orphan",
                b"<p>orphan</p>".to_vec(),
            )
            .await;
        assert!(published["artifact"]["session_id"].is_null());
        assert_eq!(
            published["artifact"]["external_session_id"],
            "no-such-session"
        );
        assert!(published["artifact"]["room_id"].is_null());
        assert!(published["artifact"]["session_title"].is_null());
        assert!(published["artifact"]["room_title"].is_null());

        // Room member artifact and explicit filename sanitization are covered in other tests;
        // verify explicit room resolves when there is no session.
        seed_room(&ctx.store, "r2", "Standalone Room", "s-r2", None);
        let published = ctx
            .publish_ok(
                "kind=html&agent=claude&room_id=r2&title=ByRoom",
                b"<p>r</p>".to_vec(),
            )
            .await;
        assert_eq!(published["artifact"]["room_id"], "r2");
        assert_eq!(published["artifact"]["room_title"], "Standalone Room");
        assert!(published["artifact"]["session_id"].is_null());
        let _ = ctx.drain_events();
    }

    #[tokio::test]
    async fn compression_skips_media_artifacts_and_compresses_rendered_html() {
        use std::io::Read;

        let ctx = TestCtx::new();
        let published = ctx
            .publish_ok("agent=claude&filename=chart.png", PNG_BYTES.to_vec())
            .await;
        let img_id = published["artifact"]["id"].as_str().unwrap().to_string();
        let (status, headers, bytes) = ctx
            .request(
                "GET",
                &format!("/artifacts/{img_id}"),
                &[("accept-encoding", "gzip, br")],
                Body::empty(),
                false,
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        assert!(headers.get("content-encoding").is_none());
        assert_eq!(bytes, PNG_BYTES);

        let html = format!(
            "<!doctype html><html><head><title>Report</title></head><body>{}</body></html>",
            "<p>hello compression</p>".repeat(20)
        );
        let published = ctx
            .publish_ok(
                "kind=html&agent=claude&title=Report",
                html.clone().into_bytes(),
            )
            .await;
        let html_id = published["artifact"]["id"].as_str().unwrap().to_string();
        let (status, headers, bytes) = ctx
            .request(
                "GET",
                &format!("/artifacts/{html_id}"),
                &[("accept-encoding", "gzip")],
                Body::empty(),
                false,
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            headers
                .get("content-encoding")
                .and_then(|value| value.to_str().ok()),
            Some("gzip")
        );
        let mut decoder = flate2::read::GzDecoder::new(&bytes[..]);
        let mut out = String::new();
        decoder.read_to_string(&mut out).unwrap();
        assert_eq!(out, html);
    }
}
