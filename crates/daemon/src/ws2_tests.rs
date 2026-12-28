use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Result, anyhow, bail};
use async_trait::async_trait;
use axum::body::Body;
use axum::http::{Request, StatusCode};
use leash_core::config::LeashConfig;
use leash_core::db::Store;
use leash_protocol::{
    ActivityItem, AgentKind, CreateBotRequest, CreateTerminalRequest, DaemonEvent,
    ElicitationAction, ItemKind, PendingApproval, PendingElicitation, PromptFile, PromptImage,
    PromptSource, RuntimeKind, SendPromptResult, SessionDetail, SessionSummary, TerminalSummary,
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
use crate::server::{AppState, build_router};
use crate::traits::{AgentRuntime, TerminalBackend, TerminalSnapshot, TerminalStreamEvent};

const TOKEN: &str = "ws2-test-token";

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn ensure_active(store: &Store, id: &str) -> Result<()> {
    if store.is_session_archived(id)? {
        bail!("session '{id}' is archived");
    }
    Ok(())
}

struct MockRuntime {
    store: Store,
    events: broadcast::Sender<DaemonEvent>,
    approvals: Mutex<Vec<PendingApproval>>,
    elicitations: Mutex<Vec<PendingElicitation>>,
}

impl MockRuntime {
    fn new(store: Store, events: broadcast::Sender<DaemonEvent>) -> Self {
        Self {
            store,
            events,
            approvals: Mutex::new(Vec::new()),
            elicitations: Mutex::new(Vec::new()),
        }
    }

    fn set_approvals(&self, approvals: Vec<PendingApproval>) {
        *self.approvals.lock().unwrap() = approvals;
    }

    fn set_elicitations(&self, elicitations: Vec<PendingElicitation>) {
        *self.elicitations.lock().unwrap() = elicitations;
    }
}

#[async_trait]
impl AgentRuntime for MockRuntime {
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
    ) -> Result<SessionSummary> {
        let id = session_id.unwrap_or_else(|| Uuid::new_v4().to_string());
        let now = now_ms();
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
            now,
        )?;
        self.store
            .get_session(&id)?
            .ok_or_else(|| anyhow!("session not created"))
    }

    async fn list_sessions(&self) -> Vec<SessionSummary> {
        self.store.list_sessions().unwrap_or_default()
    }

    async fn get_session(&self, id: &str) -> Option<SessionDetail> {
        let session = self.store.get_session(id).ok()??;
        let timeline = self.store.load_acp_timeline(id).unwrap_or_default();
        Some(SessionDetail {
            session,
            timeline,
            approvals: Vec::new(),
            elicitations: Vec::new(),
            queued_prompts: Vec::new(),
            todos: None,
            artifacts: Vec::new(),
            timeline_older_offset: None,
            timeline_newer_offset: None,
        })
    }

    async fn refresh_commands(&self, id: &str) -> Result<SessionSummary> {
        ensure_active(&self.store, id)?;
        self.store
            .get_session(id)?
            .ok_or_else(|| anyhow!("session not found"))
    }

    async fn list_all_approvals(&self) -> Vec<PendingApproval> {
        self.approvals.lock().unwrap().clone()
    }

    async fn list_all_elicitations(&self) -> Vec<PendingElicitation> {
        self.elicitations.lock().unwrap().clone()
    }

    async fn send_prompt(
        &self,
        id: &str,
        _text: String,
        _images: Vec<PromptImage>,
        _files: Vec<PromptFile>,
        _source: PromptSource,
    ) -> Result<SendPromptResult> {
        ensure_active(&self.store, id)?;
        Ok(SendPromptResult {
            ok: true,
            queued: false,
            queue_id: Uuid::new_v4().to_string(),
            queued_prompts: 0,
        })
    }

    async fn remove_queued_prompt(&self, session_id: &str, _queue_id: &str) -> Result<bool> {
        ensure_active(&self.store, session_id)?;
        Ok(false)
    }

    async fn clear_prompt_queue(&self, session_id: &str) -> Result<usize> {
        ensure_active(&self.store, session_id)?;
        Ok(0)
    }

    async fn drain_prompt_queue(&self, session_id: &str) -> Result<bool> {
        ensure_active(&self.store, session_id)?;
        Ok(false)
    }

    async fn cancel_turn(&self, id: &str) -> Result<()> {
        ensure_active(&self.store, id)?;
        Ok(())
    }

    async fn set_paused(&self, id: &str, paused: bool) -> Result<()> {
        ensure_active(&self.store, id)?;
        self.store.set_session_paused(id, paused)
    }

    async fn rename_session(&self, id: &str, title: String) -> Result<Option<SessionSummary>> {
        ensure_active(&self.store, id)?;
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
    ) -> Result<SessionSummary> {
        ensure_active(&self.store, id)?;
        self.store
            .get_session(id)?
            .ok_or_else(|| anyhow!("session not found"))
    }

    async fn resolve_approval(
        &self,
        session_id: &str,
        _request_id: &str,
        _option_id: Option<String>,
    ) -> Result<()> {
        ensure_active(&self.store, session_id)?;
        Ok(())
    }

    async fn resolve_elicitation(
        &self,
        session_id: &str,
        _request_id: &str,
        _action: ElicitationAction,
        _content: Option<serde_json::Value>,
    ) -> Result<()> {
        ensure_active(&self.store, session_id)?;
        Ok(())
    }

    async fn set_session_project(
        &self,
        id: &str,
        project_id: Option<&str>,
        origin: Option<leash_protocol::ProjectOrigin>,
        now_ms: i64,
    ) -> Result<Option<SessionSummary>> {
        if !self
            .store
            .set_session_project(id, project_id, origin, now_ms)?
        {
            return Ok(None);
        }
        let summary = self.store.get_session(id)?;
        if let Some(ref session) = summary {
            let _ = self.events.send(DaemonEvent::SessionUpdated {
                session: session.clone(),
            });
        }
        Ok(summary)
    }

    async fn stop_session(&self, id: &str) -> Result<bool> {
        if self.store.project_of_session(id)?.is_some() {
            let archived = self.store.archive_session(id)?;
            let _ = self.events.send(DaemonEvent::SessionRemoved {
                session_id: id.to_string(),
            });
            let _ = self.events.send(DaemonEvent::PrsChanged);
            let _ = self.events.send(DaemonEvent::ProjectsChanged);
            return Ok(archived);
        }
        let removed = self.store.delete_session(id)?;
        if removed {
            let _ = self.events.send(DaemonEvent::SessionRemoved {
                session_id: id.to_string(),
            });
        }
        Ok(removed)
    }
}

struct NoTerminals;

#[async_trait]
impl TerminalBackend for NoTerminals {
    async fn spawn(&self, _req: CreateTerminalRequest) -> Result<TerminalSummary> {
        bail!("terminals are unavailable in tests")
    }

    async fn list(&self) -> Vec<TerminalSummary> {
        Vec::new()
    }

    async fn get(&self, _id: &str) -> Option<TerminalSummary> {
        None
    }

    async fn snapshot(&self, _id: &str) -> Result<TerminalSnapshot> {
        bail!("terminals are unavailable in tests")
    }

    async fn subscribe(&self, _id: &str) -> Result<broadcast::Receiver<TerminalStreamEvent>> {
        bail!("terminals are unavailable in tests")
    }

    async fn write_input(&self, _id: &str, _data: Vec<u8>) -> Result<()> {
        Ok(())
    }

    async fn resize(&self, _id: &str, _cols: u16, _rows: u16) -> Result<()> {
        Ok(())
    }

    async fn kill(&self, _id: &str) -> Result<bool> {
        Ok(false)
    }
}

struct TestCtx {
    home: PathBuf,
    store: Store,
    state: AppState,
    mock: Arc<MockRuntime>,
    events: broadcast::Receiver<DaemonEvent>,
}

impl Drop for TestCtx {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.home);
    }
}

impl TestCtx {
    fn new() -> Self {
        let home = std::env::temp_dir().join(format!("leash-ws2-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&home).unwrap();
        let store = Store::open_in_memory().unwrap();
        let config = Arc::new(RwLock::new(LeashConfig::default()));
        let config_error = Arc::new(RwLock::new(None));
        let (events, events_rx) = broadcast::channel(512);
        let mock = Arc::new(MockRuntime::new(store.clone(), events.clone()));
        let agents: Arc<dyn AgentRuntime> = mock.clone();
        let catalogs = Arc::new(AgentCatalogs::new(
            store.clone(),
            Arc::clone(&config),
            events.clone(),
            Arc::new(AcpRuntimeManager::new(
                store.clone(),
                Arc::clone(&config),
                events.clone(),
            )),
            false,
            crate::catalog::installed_acp_agents,
        ));
        let rooms = Arc::new(RoomManager::new(
            home.clone(),
            store.clone(),
            agents.clone(),
            events.clone(),
        ));
        let engine = Arc::new(LeashEngine::new(
            home.clone(),
            store.clone(),
            Arc::clone(&config),
            config_error,
            agents.clone(),
            events.clone(),
        ));
        let (shutdown_tx, _shutdown_rx) = tokio::sync::mpsc::unbounded_channel();
        let state = AppState {
            version: "0.0.0-test".into(),
            pid: std::process::id(),
            started_at_ms: now_ms(),
            leash_home: home.display().to_string(),
            auth_token: Some(TOKEN.into()),
            static_dir: None,
            listen_url: None,
            agents,
            catalogs,
            rooms,
            terminals: Arc::new(NoTerminals),
            multiplexers: Arc::new(MultiplexerRegistry::default_registry()),
            remotes: Arc::new(RemoteHostManager::new(Arc::clone(&config))),
            push: WebPushService::new(&home, store.clone()),
            engine,
            events,
            focus: Arc::new(FocusTracker::default()),
            shutdown_tx,
        };
        Self {
            home,
            store,
            state,
            mock,
            events: events_rx,
        }
    }

    fn drain_events(&mut self) -> Vec<DaemonEvent> {
        let mut out = Vec::new();
        while let Ok(ev) = self.events.try_recv() {
            out.push(ev);
        }
        out
    }

    async fn call(&self, method: &str, uri: &str, body: Option<Value>) -> (StatusCode, Value) {
        let mut builder = Request::builder()
            .method(method)
            .uri(uri)
            .header("authorization", format!("Bearer {TOKEN}"));
        let req = match body {
            Some(body) => {
                builder = builder.header("content-type", "application/json");
                builder.body(Body::from(body.to_string())).unwrap()
            }
            None => builder.body(Body::empty()).unwrap(),
        };
        let resp = build_router(self.state.clone()).oneshot(req).await.unwrap();
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let value = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap_or(Value::Null)
        };
        (status, value)
    }

    async fn create_session(&self, cwd: &str, project_id: Option<&str>) -> Value {
        let mut body = json!({
            "agent": "claude",
            "cwd": cwd,
            "title": "Test Session",
            "runtime_kind": "acp",
            "isolate_worktree": false,
        });
        if let Some(pid) = project_id {
            body["project_id"] = json!(pid);
        }
        let (status, value) = self.call("POST", "/api/sessions", Some(body)).await;
        assert_eq!(
            status,
            StatusCode::CREATED,
            "create session failed: {value}"
        );
        value
    }

    async fn create_project(&self, title: &str) -> Value {
        let (status, value) = self
            .call(
                "POST",
                "/api/projects",
                Some(json!({ "title": title, "description": "test project" })),
            )
            .await;
        assert_eq!(
            status,
            StatusCode::CREATED,
            "create project failed: {value}"
        );
        value
    }
}

fn seed_session(store: &Store, id: &str, cwd: &str) {
    store
        .upsert_session(
            id,
            AgentKind::Claude,
            RuntimeKind::Acp,
            cwd,
            Some(id),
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

fn seed_pr(store: &Store, pr_id: &str, session_id: &str, cwd: &str) {
    let (repo, number) = pr_id.rsplit_once('#').unwrap();
    let url = format!("https://{repo}/pull/{number}");
    store
        .upsert_pr(
            pr_id,
            &url,
            AgentKind::Claude,
            session_id,
            cwd,
            now_ms(),
            None,
            None,
        )
        .unwrap();
}

#[tokio::test]
async fn projects_require_auth() {
    let ctx = TestCtx::new();
    let req = Request::builder()
        .method("GET")
        .uri("/api/projects")
        .body(Body::empty())
        .unwrap();
    let resp = build_router(ctx.state.clone()).oneshot(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn projects_crud_attach_detach_and_reopen_guard() {
    let mut ctx = TestCtx::new();
    let _ = ctx.drain_events();

    let created = ctx.create_project("Alpha").await;
    let pid = created["project"]["id"].as_str().unwrap().to_string();
    assert_eq!(created["id"].as_str(), Some(pid.as_str()));
    assert_eq!(created["title"], "Alpha");
    assert!(
        ctx.drain_events()
            .iter()
            .any(|e| matches!(e, DaemonEvent::ProjectsChanged))
    );

    let (status, list) = ctx.call("GET", "/api/projects", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list.as_array().unwrap().len(), 1);
    assert_eq!(list[0]["id"], pid);

    let _ = ctx.drain_events();
    let session = ctx.create_session("/tmp/ws2-s1", Some(&pid)).await;
    let sid = session["id"].as_str().unwrap().to_string();
    assert_eq!(session["project_id"], pid);
    assert_eq!(session["project_origin"], "created");
    let events = ctx.drain_events();
    assert!(
        events
            .iter()
            .any(|e| matches!(e, DaemonEvent::ProjectsChanged))
    );
    assert!(events.iter().any(|e| matches!(
        e,
        DaemonEvent::SessionUpdated { session } if session.id == sid && session.project_id.as_deref() == Some(pid.as_str())
    )));

    let (status, detail) = ctx.call("GET", &format!("/api/projects/{pid}"), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(detail["project"]["session_count"], 1);
    assert_eq!(detail["project"]["active_session_count"], 1);
    assert_eq!(detail["sessions"][0]["session_id"], sid);
    assert_eq!(detail["sessions"][0]["project_origin"], "created");

    // Created-origin sessions cannot be detached.
    let (status, _) = ctx
        .call(
            "GET",
            &format!("/api/projects/{pid}/detach-preview?session_id={sid}"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = ctx
        .call(
            "POST",
            &format!("/api/projects/{pid}/detach"),
            Some(json!({ "session_id": sid })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Complete the project, then verify the reopen guard and reopening via attach.
    let (status, _) = ctx
        .call(
            "PATCH",
            &format!("/api/projects/{pid}"),
            Some(json!({ "status": "completed" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    // Creating a session in a completed project is guarded the same way.
    let (status, body) = ctx
        .call(
            "POST",
            "/api/sessions",
            Some(json!({
                "agent": "claude",
                "cwd": "/tmp/ws2-guard",
                "runtime_kind": "acp",
                "project_id": pid,
            })),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["error"], "project_not_open");
    let (status, reopened_session) = ctx
        .call(
            "POST",
            "/api/sessions",
            Some(json!({
                "agent": "claude",
                "cwd": "/tmp/ws2-reopen",
                "runtime_kind": "acp",
                "project_id": pid,
                "reopen_project": true,
            })),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{reopened_session}");
    assert_eq!(reopened_session["project_id"], pid);
    assert_eq!(reopened_session["project_origin"], "created");
    // Complete again so the attach reopen guard below is exercised too.
    let (status, _) = ctx
        .call(
            "PATCH",
            &format!("/api/projects/{pid}"),
            Some(json!({ "status": "completed" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    let unattached = ctx.create_session("/tmp/ws2-s2", None).await;
    let sid2 = unattached["id"].as_str().unwrap().to_string();
    assert!(unattached["project_id"].is_null());

    let (status, body) = ctx
        .call(
            "POST",
            &format!("/api/projects/{pid}/attach"),
            Some(json!({ "session_id": sid2 })),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["error"], "project_not_open");

    let (status, body) = ctx
        .call(
            "POST",
            &format!("/api/projects/{pid}/attach"),
            Some(json!({ "session_id": sid2, "reopen_project": true })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "attach failed: {body}");
    assert_eq!(body["project"]["status"], "open");
    assert_eq!(body["project"]["session_count"], 3);
    let node = body["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["session_id"] == sid2.as_str())
        .unwrap();
    assert_eq!(node["project_origin"], "attached");

    // Create a project from an existing session attaches it with `attached` origin.
    let orphan = ctx.create_session("/tmp/ws2-s3", None).await;
    let orphan_id = orphan["id"].as_str().unwrap().to_string();
    let (status, from_session) = ctx
        .call(
            "POST",
            "/api/projects",
            Some(json!({
                "title": "From Session",
                "from_session_id": orphan_id,
            })),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{from_session}");
    let from_pid = from_session["project"]["id"].as_str().unwrap().to_string();
    assert_eq!(from_session["sessions"][0]["project_origin"], "attached");
    assert_eq!(from_session["sessions"][0]["session_id"], orphan_id);

    // Same for an existing room.
    let bot = ctx
        .state
        .rooms
        .create_bot(CreateBotRequest {
            slug: "helper".into(),
            name: "Helper".into(),
            avatar: "🤖".into(),
            color: "sky".into(),
            agent: AgentKind::Claude,
            model: None,
            effort: None,
            mode: None,
            role: "helper".into(),
            can_edit: true,
            instructions_md: String::new(),
            instructions_path: None,
        })
        .unwrap();
    let (status, room) = ctx
        .call(
            "POST",
            "/api/rooms",
            Some(json!({
                "title": "Room A",
                "cwd": "/tmp/ws2-room",
                "bot_ids": [bot.id],
            })),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "create room failed: {room}");
    let room_id = room["id"].as_str().unwrap().to_string();
    let (status, from_room) = ctx
        .call(
            "POST",
            "/api/projects",
            Some(json!({ "title": "From Room", "from_room_id": room_id })),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{from_room}");
    assert_eq!(from_room["rooms"][0]["room_id"], room_id);
    assert_eq!(from_room["rooms"][0]["project_origin"], "attached");
    assert_eq!(from_room["project"]["session_count"], 1);

    // Create room directly inside a completed project is guarded too.
    let (status, _) = ctx
        .call(
            "PATCH",
            &format!("/api/projects/{from_pid}"),
            Some(json!({ "status": "canceled" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, body) = ctx
        .call(
            "POST",
            "/api/rooms",
            Some(json!({
                "title": "Room B",
                "cwd": "/tmp/ws2-room-b",
                "bot_ids": [],
                "project_id": from_pid,
            })),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["error"], "project_not_open");

    // session_count counts direct sessions and rooms, not room members separately.
    let (status, detail) = ctx.call("GET", &format!("/api/projects/{pid}"), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        detail["sessions"].as_array().unwrap()[0]["session_id"],
        sid2
    );
    assert!(detail["repos"].as_array().unwrap().len() >= 2);

    let (status, filtered) = ctx.call("GET", "/api/projects?status=canceled", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(filtered.as_array().unwrap().len(), 1);
    assert_eq!(filtered[0]["id"], from_pid);
}

#[tokio::test]
async fn detach_preview_and_detach_keep_shared_prs() {
    let mut ctx = TestCtx::new();
    let _ = ctx.drain_events();
    let project = ctx.create_project("Shared PRs").await;
    let pid = project["project"]["id"].as_str().unwrap().to_string();

    seed_session(&ctx.store, "s1", "/tmp/ws2-detach");
    seed_session(&ctx.store, "s2", "/tmp/ws2-detach");
    ctx.store
        .attach_session_to_project(
            "s1",
            &pid,
            leash_protocol::ProjectOrigin::Attached,
            now_ms(),
        )
        .unwrap();
    ctx.store
        .attach_session_to_project(
            "s2",
            &pid,
            leash_protocol::ProjectOrigin::Attached,
            now_ms(),
        )
        .unwrap();
    seed_pr(&ctx.store, "github.com/acme/web#1", "s1", "/tmp/ws2-detach");
    ctx.store
        .link_session_pr("s2", "github.com/acme/web#1")
        .unwrap();
    seed_pr(&ctx.store, "github.com/acme/web#2", "s1", "/tmp/ws2-detach");

    let (status, preview) = ctx
        .call(
            "GET",
            &format!("/api/projects/{pid}/detach-preview?session_id=s1"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{preview}");
    assert_eq!(preview["can_detach"], true);
    let affected = preview["affected_prs"].as_array().unwrap();
    assert_eq!(affected.len(), 1);
    assert_eq!(affected[0]["id"], "github.com/acme/web#2");

    let (status, preview2) = ctx
        .call(
            "GET",
            &format!("/api/projects/{pid}/detach-preview?session_id=s2"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{preview2}");
    assert!(preview2["affected_prs"].as_array().unwrap().is_empty());

    let (status, body) = ctx
        .call(
            "POST",
            &format!("/api/projects/{pid}/detach"),
            Some(json!({ "session_id": "s1" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let s1 = ctx.store.get_session("s1").unwrap().unwrap();
    assert!(s1.project_id.is_none());
    assert!(s1.project_origin.is_none());
    assert_eq!(body["project"]["session_count"], 1);
    let prs: Vec<&str> = body["prs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["pr"]["id"].as_str().unwrap())
        .collect();
    assert_eq!(prs, vec!["github.com/acme/web#1"]);
    // Detaching does not delete the PR or its historical session link.
    assert!(ctx.store.get_pr("github.com/acme/web#2").unwrap().is_some());
    assert!(
        ctx.store
            .list_session_ids_for_pr("github.com/acme/web#2")
            .unwrap()
            .contains(&"s1".to_string())
    );
}

#[tokio::test]
async fn archive_sessions_and_rooms_in_projects_and_block_mutations() {
    let mut ctx = TestCtx::new();
    let _ = ctx.drain_events();
    let project = ctx.create_project("Archive").await;
    let pid = project["project"]["id"].as_str().unwrap().to_string();

    let in_project = ctx.create_session("/tmp/ws2-in", Some(&pid)).await;
    let sid_in = in_project["id"].as_str().unwrap().to_string();
    let outside = ctx.create_session("/tmp/ws2-out", None).await;
    let sid_out = outside["id"].as_str().unwrap().to_string();
    seed_pr(&ctx.store, "github.com/acme/web#9", &sid_in, "/tmp/ws2-in");
    ctx.store
        .add_pending(
            "github.com/acme/web#9",
            &sid_in,
            &[ActivityItem {
                id: "check:1".into(),
                kind: ItemKind::Check,
                author: None,
                author_type: None,
                body: None,
                path: None,
                line: None,
                url: None,
                created_at: None,
                check_name: Some("CI".into()),
                conclusion: Some("FAILURE".into()),
                run_id: None,
                log_tail: None,
                base_ref: None,
            }],
            Some("failed"),
            now_ms(),
        )
        .unwrap();
    let _ = ctx.drain_events();

    // DELETE a project session archives it and pauses its watcher.
    let (status, body) = ctx
        .call("DELETE", &format!("/api/sessions/{sid_in}"), None)
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["archived"], true);
    assert_eq!(body["removed"], false);
    let archived = ctx.store.get_session(&sid_in).unwrap().unwrap();
    assert!(archived.archived_at.is_some());
    let pr = ctx.store.get_pr("github.com/acme/web#9").unwrap().unwrap();
    assert!(pr.watch_paused);
    assert!(ctx.store.pending_for_session(&sid_in).unwrap().is_empty());
    let events = ctx.drain_events();
    assert!(events.iter().any(|e| matches!(
        e,
        DaemonEvent::SessionRemoved { session_id } if session_id == &sid_in
    )));
    assert!(events.iter().any(|e| matches!(e, DaemonEvent::PrsChanged)));
    assert!(
        events
            .iter()
            .any(|e| matches!(e, DaemonEvent::ProjectsChanged))
    );

    // Mutations on the archived session are rejected with 409 Conflict.
    for (method, uri, body) in [
        (
            "POST",
            format!("/api/sessions/{sid_in}/prompt"),
            Some(json!({ "text": "hello" })),
        ),
        (
            "POST",
            format!("/api/sessions/{sid_in}/config"),
            Some(json!({ "config_id": "model", "value": "x" })),
        ),
        (
            "POST",
            format!("/api/sessions/{sid_in}/pause"),
            Some(json!({ "paused": true })),
        ),
        (
            "POST",
            format!("/api/sessions/{sid_in}/approvals/req-1"),
            Some(json!({ "option_id": null })),
        ),
        (
            "POST",
            format!("/api/sessions/{sid_in}/elicitations/req-1"),
            Some(json!({ "action": "cancel" })),
        ),
        (
            "POST",
            format!("/api/sessions/{sid_in}/promote-room"),
            Some(json!({})),
        ),
        (
            "PATCH",
            format!("/api/sessions/{sid_in}"),
            Some(json!({ "title": "renamed" })),
        ),
    ] {
        let (status, body) = ctx.call(method, &uri, body).await;
        assert_eq!(status, StatusCode::CONFLICT, "{method} {uri}: {body}");
    }

    // Sessions outside any project still hard delete.
    let (status, body) = ctx
        .call("DELETE", &format!("/api/sessions/{sid_out}"), None)
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["removed"], true);
    assert_eq!(body["archived"], false);
    assert!(ctx.store.get_session(&sid_out).unwrap().is_none());

    // Room inside a project archives instead of deleting rows.
    let bot = ctx
        .state
        .rooms
        .create_bot(CreateBotRequest {
            slug: "archiver".into(),
            name: "Archiver".into(),
            avatar: "🤖".into(),
            color: "sky".into(),
            agent: AgentKind::Claude,
            model: None,
            effort: None,
            mode: None,
            role: "helper".into(),
            can_edit: true,
            instructions_md: String::new(),
            instructions_path: None,
        })
        .unwrap();
    let (status, room) = ctx
        .call(
            "POST",
            "/api/rooms",
            Some(json!({
                "title": "Project Room",
                "cwd": "/tmp/ws2-room-archive",
                "bot_ids": [bot.id],
                "project_id": pid,
            })),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{room}");
    let room_id = room["id"].as_str().unwrap().to_string();
    assert_eq!(room["project_id"], pid);
    assert_eq!(room["project_origin"], "created");
    let members = ctx.store.list_room_members(&room_id).unwrap();
    assert_eq!(members.len(), 1);
    let member_sid = members[0].session_id.clone();
    seed_pr(
        &ctx.store,
        "github.com/acme/web#10",
        &member_sid,
        "/tmp/ws2-room-archive",
    );
    let _ = ctx.drain_events();

    let (status, body) = ctx
        .call("DELETE", &format!("/api/rooms/{room_id}"), None)
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["archived"], true);
    assert_eq!(body["deleted"], false);
    let archived_room = ctx.store.get_room(&room_id).unwrap().unwrap();
    assert!(archived_room.archived_at.is_some());
    let archived_member = ctx.store.get_session(&member_sid).unwrap().unwrap();
    assert!(archived_member.archived_at.is_some());
    assert!(
        ctx.store
            .get_pr("github.com/acme/web#10")
            .unwrap()
            .unwrap()
            .watch_paused
    );
    assert_eq!(ctx.store.list_room_members(&room_id).unwrap().len(), 1);
    assert!(
        !ctx.store
            .list_rooms()
            .unwrap()
            .iter()
            .any(|r| r.id == room_id)
    );
    let events = ctx.drain_events();
    assert!(events.iter().any(|e| matches!(
        e,
        DaemonEvent::RoomRemoved { room_id: ev_id } if ev_id == &room_id
    )));
    assert!(
        events
            .iter()
            .any(|e| matches!(e, DaemonEvent::ProjectsChanged))
    );

    for (method, uri, body) in [
        (
            "POST",
            format!("/api/rooms/{room_id}/messages"),
            Some(json!({ "text": "hello" })),
        ),
        (
            "POST",
            format!("/api/rooms/{room_id}/members"),
            Some(json!({ "bot_id": bot.id })),
        ),
        (
            "DELETE",
            format!("/api/rooms/{room_id}/members/archiver"),
            None,
        ),
        ("POST", format!("/api/rooms/{room_id}/stop"), None),
        ("POST", format!("/api/rooms/{room_id}/continue"), None),
        (
            "PATCH",
            format!("/api/rooms/{room_id}"),
            Some(json!({ "title": "renamed" })),
        ),
    ] {
        let (status, body) = ctx.call(method, &uri, body).await;
        assert_eq!(status, StatusCode::CONFLICT, "{method} {uri}: {body}");
    }

    let (status, detail) = ctx.call("GET", &format!("/api/projects/{pid}"), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(detail["project"]["session_count"], 2);
    assert_eq!(detail["project"]["active_session_count"], 0);
    assert!(detail["sessions"][0]["archived_at"].is_number());
    assert!(detail["rooms"][0]["archived_at"].is_number());

    // Room outside a project still hard deletes.
    let (status, outside_room) = ctx
        .call(
            "POST",
            "/api/rooms",
            Some(json!({
                "title": "Outside Room",
                "cwd": "/tmp/ws2-room-outside",
                "bot_ids": [],
            })),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{outside_room}");
    let outside_room_id = outside_room["id"].as_str().unwrap().to_string();
    let (status, body) = ctx
        .call("DELETE", &format!("/api/rooms/{outside_room_id}"), None)
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["deleted"], true);
    assert_eq!(body["archived"], false);
    assert!(ctx.store.get_room(&outside_room_id).unwrap().is_none());
}

#[tokio::test]
async fn promote_to_room_transfers_project_link() {
    let ctx = TestCtx::new();
    let project = ctx.create_project("Promote").await;
    let pid = project["project"]["id"].as_str().unwrap().to_string();
    let session = ctx.create_session("/tmp/ws2-promote", Some(&pid)).await;
    let sid = session["id"].as_str().unwrap().to_string();

    let (status, room) = ctx
        .call(
            "POST",
            &format!("/api/sessions/{sid}/promote-room"),
            Some(json!({})),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{room}");
    assert_eq!(room["project_id"], pid);
    assert_eq!(room["project_origin"], "created");
    let room_id = room["id"].as_str().unwrap().to_string();
    let session_row = ctx.store.get_session(&sid).unwrap().unwrap();
    assert!(session_row.project_id.is_none());
    assert!(session_row.project_origin.is_none());

    let (status, detail) = ctx.call("GET", &format!("/api/projects/{pid}"), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(detail["project"]["session_count"], 1);
    assert_eq!(detail["project"]["active_session_count"], 1);
    assert!(detail["sessions"].as_array().unwrap().is_empty());
    assert_eq!(detail["rooms"][0]["room_id"], room_id);
}

#[tokio::test]
async fn project_repos_and_attention_aggregation() {
    let ctx = TestCtx::new();
    let project = ctx.create_project("Observe").await;
    let pid = project["project"]["id"].as_str().unwrap().to_string();

    // A real git remote is discovered through `origin_of`.
    let repo_dir = ctx.home.join("repo");
    std::fs::create_dir_all(&repo_dir).unwrap();
    let git = |args: &[&str]| {
        let out = std::process::Command::new("git")
            .args(args)
            .current_dir(&repo_dir)
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}: {out:?}");
    };
    git(&["init", "-q"]);
    git(&["remote", "add", "origin", "https://github.com/Acme/Web.git"]);
    let repo_str = repo_dir.display().to_string();

    let active = ctx.create_session(&repo_str, Some(&pid)).await;
    let active_id = active["id"].as_str().unwrap().to_string();
    let archived = ctx
        .create_session("/tmp/ws2-archived-path", Some(&pid))
        .await;
    let archived_id = archived["id"].as_str().unwrap().to_string();
    ctx.store.archive_session(&archived_id).unwrap();

    // Open PR with one open comment and one drafted comment -> both need attention.
    seed_pr(&ctx.store, "github.com/acme/web#1", &active_id, &repo_str);
    ctx.store
        .sync_human_comments(
            "github.com/acme/web#1",
            &[
                ActivityItem {
                    id: "c-open".into(),
                    kind: ItemKind::InlineComment,
                    author: Some("reviewer".into()),
                    author_type: Some("User".into()),
                    body: Some("Please fix this".into()),
                    path: Some("src/lib.rs".into()),
                    line: Some(3),
                    url: None,
                    created_at: None,
                    check_name: None,
                    conclusion: None,
                    run_id: None,
                    log_tail: None,
                    base_ref: None,
                },
                ActivityItem {
                    id: "c-drafted".into(),
                    kind: ItemKind::ConversationComment,
                    author: Some("reviewer".into()),
                    author_type: Some("User".into()),
                    body: Some("What about tests?".into()),
                    path: None,
                    line: None,
                    url: None,
                    created_at: None,
                    check_name: None,
                    conclusion: None,
                    run_id: None,
                    log_tail: None,
                    base_ref: None,
                },
            ],
            &HashSet::new(),
            now_ms(),
        )
        .unwrap();
    ctx.store
        .save_draft(
            "github.com/acme/web#1",
            &leash_protocol::DraftRequest {
                pr: "github.com/acme/web#1".into(),
                item: "c-drafted".into(),
                summary: Some("draft".into()),
                change: None,
                reply: Some("added tests".into()),
                by: Some("agent".into()),
            },
            now_ms(),
        )
        .unwrap();

    // Closed PR comment should not appear in attention.
    seed_pr(&ctx.store, "github.com/acme/web#2", &active_id, &repo_str);
    ctx.store
        .sync_human_comments(
            "github.com/acme/web#2",
            &[ActivityItem {
                id: "c-closed".into(),
                kind: ItemKind::InlineComment,
                author: Some("reviewer".into()),
                author_type: Some("User".into()),
                body: Some("old".into()),
                path: None,
                line: None,
                url: None,
                created_at: None,
                check_name: None,
                conclusion: None,
                run_id: None,
                log_tail: None,
                base_ref: None,
            }],
            &HashSet::new(),
            now_ms(),
        )
        .unwrap();
    ctx.store
        .mark_pr_terminal(
            "github.com/acme/web#2",
            leash_protocol::PrLifecycle::Merged,
            now_ms(),
        )
        .unwrap();

    // Pending approvals/elicitations include active sessions and exclude archived ones.
    ctx.mock.set_approvals(vec![
        PendingApproval {
            request_id: "app-active".into(),
            session_id: active_id.clone(),
            tool_call_id: "t1".into(),
            title: "Run command".into(),
            raw_input: None,
            options: Vec::new(),
            created_at_ms: 10,
        },
        PendingApproval {
            request_id: "app-archived".into(),
            session_id: archived_id.clone(),
            tool_call_id: "t2".into(),
            title: "Hidden".into(),
            raw_input: None,
            options: Vec::new(),
            created_at_ms: 11,
        },
    ]);
    ctx.mock.set_elicitations(vec![PendingElicitation {
        request_id: "el-active".into(),
        session_id: active_id.clone(),
        tool_call_id: None,
        message: "Which color?".into(),
        requested_schema: json!({ "type": "object" }),
        created_at_ms: 12,
        expires_at_ms: None,
    }]);

    // Attention stays visible while the project is completed.
    let (status, _) = ctx
        .call(
            "PATCH",
            &format!("/api/projects/{pid}"),
            Some(json!({ "status": "completed" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);

    let (status, detail) = ctx.call("GET", &format!("/api/projects/{pid}"), None).await;
    assert_eq!(status, StatusCode::OK, "{detail}");
    assert_eq!(detail["project"]["pr_open_count"], 1);
    assert_eq!(detail["project"]["pr_merged_count"], 1);
    assert_eq!(detail["project"]["pr_closed_count"], 0);
    assert_eq!(detail["project"]["session_count"], 2);
    assert_eq!(detail["project"]["active_session_count"], 1);
    assert_eq!(detail["project"]["attention_count"], 4);

    let attention = detail["attention"].as_array().unwrap();
    let ids: Vec<&str> = attention
        .iter()
        .map(|a| a["id"].as_str().unwrap())
        .collect();
    assert!(ids.contains(&"app-active"));
    assert!(ids.contains(&"el-active"));
    assert!(ids.contains(&"c-open"));
    assert!(ids.contains(&"c-drafted"));
    assert!(!ids.contains(&"app-archived"));
    assert!(!ids.contains(&"c-closed"));

    let repos = detail["repos"].as_array().unwrap();
    let remote = repos
        .iter()
        .find(|r| {
            r["repo_key"]
                .as_str()
                .unwrap()
                .eq_ignore_ascii_case("github.com/acme/web")
        })
        .expect("remote repo discovered from git origin");
    assert_eq!(remote["label"], "acme/web");
    assert!(
        remote["session_ids"]
            .as_array()
            .unwrap()
            .contains(&json!(active_id))
    );
    assert!(
        remote["pr_ids"]
            .as_array()
            .unwrap()
            .contains(&json!("github.com/acme/web#1"))
    );
    assert!(
        remote["pr_ids"]
            .as_array()
            .unwrap()
            .contains(&json!("github.com/acme/web#2"))
    );
    assert!(repos.iter().any(|r| {
        r["repo_key"]
            .as_str()
            .unwrap()
            .ends_with("ws2-archived-path")
    }));

    let active_node = detail["sessions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["session_id"] == active_id.as_str())
        .unwrap();
    assert!(
        active_node["repo_keys"]
            .as_array()
            .unwrap()
            .iter()
            .any(|k| {
                k.as_str()
                    .unwrap()
                    .eq_ignore_ascii_case("github.com/acme/web")
            })
    );
    let pr_node = detail["prs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["pr"]["id"] == "github.com/acme/web#1")
        .unwrap();
    assert_eq!(
        pr_node["repo_key"].as_str().unwrap().to_ascii_lowercase(),
        "github.com/acme/web"
    );
}

#[tokio::test]
async fn session_http_pagination_query_parsing_and_metadata() {
    use leash_protocol::TimelineItem;

    let ctx = TestCtx::new();
    seed_session(&ctx.store, "s1", "/tmp/ws2-paged");
    for i in 0..6i64 {
        ctx.store
            .append_acp_event(
                "s1",
                &TimelineItem::AgentMessage {
                    id: format!("m{i}"),
                    text: format!("message {i}"),
                    ts_ms: i + 1,
                },
                i + 1,
            )
            .unwrap();
    }
    let timeline_ids = |value: &Value| -> Vec<String> {
        value["timeline"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["id"].as_str().unwrap().to_string())
            .collect()
    };

    // Legacy request without pagination params returns the full timeline and no offsets.
    let (status, full) = ctx.call("GET", "/api/sessions/s1", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        timeline_ids(&full),
        vec!["m0", "m1", "m2", "m3", "m4", "m5"]
    );
    assert!(full.get("timeline_older_offset").is_none());
    assert!(full.get("timeline_newer_offset").is_none());

    let (status, latest) = ctx.call("GET", "/api/sessions/s1?limit=3", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(timeline_ids(&latest), vec!["m3", "m4", "m5"]);
    assert_eq!(latest["timeline_older_offset"], "agent:m3");
    assert!(latest.get("timeline_newer_offset").is_none());

    let (status, before) = ctx
        .call("GET", "/api/sessions/s1?limit=3&before=agent:m3", None)
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(timeline_ids(&before), vec!["m0", "m1", "m2"]);
    assert!(before.get("timeline_older_offset").is_none());
    assert_eq!(before["timeline_newer_offset"], "agent:m2");

    let (status, after) = ctx
        .call("GET", "/api/sessions/s1?limit=2&after=agent:m2", None)
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(timeline_ids(&after), vec!["m3", "m4"]);
    assert_eq!(after["timeline_older_offset"], "agent:m3");
    assert_eq!(after["timeline_newer_offset"], "agent:m4");

    let (status, around) = ctx
        .call("GET", "/api/sessions/s1?limit=3&around=agent:m2", None)
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(timeline_ids(&around), vec!["m1", "m2", "m3"]);
    assert_eq!(around["timeline_older_offset"], "agent:m1");
    assert_eq!(around["timeline_newer_offset"], "agent:m3");

    let (status, empty) = ctx.call("GET", "/api/sessions/s1?limit=0", None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(timeline_ids(&empty).is_empty());
    assert!(empty.get("timeline_older_offset").is_none());
    assert!(empty.get("timeline_newer_offset").is_none());
    assert_eq!(empty["session"]["id"], "s1");

    // Limits above the cap are clamped instead of rejected.
    let (status, clamped) = ctx.call("GET", "/api/sessions/s1?limit=10000", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(timeline_ids(&clamped).len(), 6);

    // A cursor requires a limit; at most one cursor mode is allowed.
    let (status, _) = ctx
        .call("GET", "/api/sessions/s1?before=agent:m3", None)
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = ctx
        .call(
            "GET",
            "/api/sessions/s1?limit=2&before=agent:m3&after=agent:m2",
            None,
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, bad) = ctx
        .call("GET", "/api/sessions/s1?limit=2&before=agent:nope", None)
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(bad["error"], "unknown timeline cursor");

    let (status, missing) = ctx.call("GET", "/api/sessions/nope?limit=2", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(missing["error"], "session not found");
}

#[tokio::test]
async fn compresses_json_responses_with_gzip_and_brotli() {
    use std::io::Read;

    let ctx = TestCtx::new();
    let plain = {
        let req = Request::builder()
            .method("GET")
            .uri("/api/status")
            .header("authorization", format!("Bearer {TOKEN}"))
            .body(Body::empty())
            .unwrap();
        let resp = build_router(ctx.state.clone()).oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert!(resp.headers().get("content-encoding").is_none());
        axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap()
            .to_vec()
    };
    assert!(plain.len() > 64);
    let plain_json: Value = serde_json::from_slice(&plain).unwrap();

    for encoding in ["gzip", "br"] {
        let req = Request::builder()
            .method("GET")
            .uri("/api/status")
            .header("authorization", format!("Bearer {TOKEN}"))
            .header("accept-encoding", encoding)
            .header("origin", "http://example.test")
            .body(Body::empty())
            .unwrap();
        let resp = build_router(ctx.state.clone()).oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let headers = resp.headers().clone();
        assert_eq!(
            headers
                .get("content-encoding")
                .and_then(|value| value.to_str().ok()),
            Some(encoding)
        );
        assert!(
            headers
                .get_all("vary")
                .iter()
                .filter_map(|value| value.to_str().ok())
                .any(|value| value.to_ascii_lowercase().contains("accept-encoding"))
        );
        assert_eq!(
            headers
                .get("access-control-allow-origin")
                .and_then(|value| value.to_str().ok()),
            Some("*")
        );
        let compressed = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        assert!(compressed.len() < plain.len());

        let decoded = if encoding == "gzip" {
            let mut decoder = flate2::read::GzDecoder::new(&compressed[..]);
            let mut out = Vec::new();
            decoder.read_to_end(&mut out).unwrap();
            out
        } else {
            let mut decoder = brotli::Decompressor::new(&compressed[..], 4096);
            let mut out = Vec::new();
            decoder.read_to_end(&mut out).unwrap();
            out
        };
        assert_eq!(decoded, plain);
        let decoded_json: Value = serde_json::from_slice(&decoded).unwrap();
        assert_eq!(decoded_json, plain_json);
    }
}

#[tokio::test]
async fn upsert_remote_respects_auto_connect_flag() {
    let ctx = TestCtx::new();
    let body = json!({
        "id": "manual-ssh",
        "name": "Manual SSH Box",
        "transport": "ssh_tunnel",
        "sshTarget": "dev@unreachable.invalid",
        "remotePort": 47821,
        "autoConnect": false
    });
    let (status, resp) = ctx.call("POST", "/api/remotes", Some(body)).await;
    assert_eq!(status, StatusCode::CREATED, "resp={resp}");
    assert_eq!(resp["id"], "manual-ssh");
    assert_eq!(resp["auto_connect"], false);
    assert_eq!(resp["connected"], false);
    assert!(resp["local_tunnel_port"].is_null());

    // Stored config persists autoConnect: false.
    let (cfg_status, cfg) = ctx.call("GET", "/api/config", None).await;
    assert_eq!(cfg_status, StatusCode::OK);
    let remotes = cfg["remotes"].as_array().unwrap();
    assert_eq!(remotes.len(), 1);
    assert_eq!(remotes[0]["id"], "manual-ssh");
    assert_eq!(remotes[0]["autoConnect"], false);

    // Listing remotes also reports auto_connect: false without spawning a tunnel.
    let (list_status, list) = ctx.call("GET", "/api/remotes", None).await;
    assert_eq!(list_status, StatusCode::OK);
    assert_eq!(list[0]["auto_connect"], false);
    assert_eq!(list[0]["connected"], false);
}
