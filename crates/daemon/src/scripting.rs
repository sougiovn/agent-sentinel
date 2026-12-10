use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::Result;
use async_trait::async_trait;
use chrono::Utc;
use sentinel_core::bun_runtime::{ensure_bun_dependencies, ensure_runtime_files};
use sentinel_core::db::Store;
use sentinel_core::routines::RoutineDef;
use sentinel_core::worktrees::expand_home;
use sentinel_protocol::{AgentKind, PrListEntry, SessionSummary, WatchPrRequest, WatchPrResult};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

pub const MAX_CAPTURED_LOGS: usize = 200;

#[derive(Debug, Clone)]
pub struct ScriptCreateSession {
    pub agent: AgentKind,
    pub cwd: String,
    pub title: Option<String>,
    pub mode: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
}

#[derive(Debug, Clone)]
pub struct EmittedRoutineEvent {
    pub source_routine_id: String,
    pub event_type: String,
    pub payload: Value,
}

#[derive(Debug, Clone)]
pub enum ScriptInvocation {
    Run {
        slot_ms: i64,
        manual: bool,
        trigger: String,
    },
    Event {
        event_type: String,
        source: String,
        payload: Value,
    },
}

#[derive(Debug, Clone)]
pub struct ScriptRunOutcome {
    pub ok: bool,
    pub error: Option<String>,
    pub logs: Vec<String>,
    pub session_ids: Vec<String>,
    pub emitted_events: Vec<EmittedRoutineEvent>,
    #[allow(dead_code)]
    pub items_changed: bool,
}

#[async_trait]
pub trait ScriptHost: Send + Sync {
    async fn create_session(&self, req: ScriptCreateSession) -> Result<SessionSummary>;
    async fn send_prompt(&self, session_id: &str, text: String) -> Result<()>;
    async fn get_session(&self, session_id: &str) -> Result<Option<SessionSummary>>;
    async fn list_sessions(&self) -> Result<Vec<SessionSummary>>;
    async fn watch_pr(&self, req: WatchPrRequest) -> Result<WatchPrResult>;
    async fn unwatch_pr(&self, pr_id: &str) -> Result<bool>;
    async fn list_prs(&self) -> Result<Vec<PrListEntry>>;
    async fn notify(
        &self,
        event: String,
        title: String,
        body: String,
        session_id: Option<String>,
        url: Option<String>,
        link: Option<String>,
    );
}

fn push_log(logs: &Mutex<Vec<String>>, line: String) {
    let mut guard = logs.lock().unwrap();
    if guard.len() < MAX_CAPTURED_LOGS {
        guard.push(line);
    }
}

fn parse_agent_kind(raw: &str) -> AgentKind {
    match raw.trim().to_ascii_lowercase().as_str() {
        "codex" => AgentKind::Codex,
        "opencode" => AgentKind::Opencode,
        "agy" | "antigravity" => AgentKind::Agy,
        _ => AgentKind::Claude,
    }
}

fn str_field<'a>(params: &'a Value, key: &str) -> Option<&'a str> {
    params
        .get(key)
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn opt_string(params: &Value, key: &str) -> Option<String> {
    str_field(params, key).map(String::from)
}

#[allow(clippy::too_many_arguments)]
async fn dispatch_rpc(
    method: &str,
    params: &Value,
    routine: &RoutineDef,
    store: &Store,
    host: &Arc<dyn ScriptHost>,
    created_sessions: &Arc<Mutex<Vec<String>>>,
    emitted_events: &Arc<Mutex<Vec<EmittedRoutineEvent>>>,
    items_changed: &Arc<Mutex<bool>>,
) -> Result<Value, String> {
    match method {
        // ---- ctx.kv ----
        "ctx.kv.get" => {
            let key = str_field(params, "key").ok_or("ctx.kv.get requires key")?;
            let val = store.kv_get(&routine.id, key).map_err(|e| e.to_string())?;
            Ok(val.unwrap_or(Value::Null))
        }
        "ctx.kv.set" => {
            let key = str_field(params, "key").ok_or("ctx.kv.set requires key")?;
            let value = params.get("value").cloned().unwrap_or(Value::Null);
            let now = Utc::now().timestamp_millis();
            store
                .kv_set(&routine.id, key, &value, now)
                .map_err(|e| e.to_string())?;
            Ok(json!(true))
        }
        "ctx.kv.delete" => {
            let key = str_field(params, "key").ok_or("ctx.kv.delete requires key")?;
            let removed = store
                .kv_delete(&routine.id, key)
                .map_err(|e| e.to_string())?;
            Ok(json!(removed))
        }

        // ---- ctx.items ----
        "ctx.items.get" => {
            let key = str_field(params, "key").ok_or("ctx.items.get requires key")?;
            let row = store
                .get_routine_item(&routine.id, key)
                .map_err(|e| e.to_string())?;
            serde_json::to_value(row).map_err(|e| e.to_string())
        }
        "ctx.items.list" => {
            let include_dismissed = params
                .get("includeDismissed")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let rows = store
                .list_routine_items(&routine.id, include_dismissed)
                .map_err(|e| e.to_string())?;
            serde_json::to_value(rows).map_err(|e| e.to_string())
        }
        "ctx.items.upsert" => {
            let key = str_field(params, "key").ok_or("ctx.items.upsert requires key")?;
            let title = opt_string(params, "title").unwrap_or_else(|| key.to_string());
            let url = opt_string(params, "url");
            let status = opt_string(params, "status").unwrap_or_else(|| "active".into());
            let reason = opt_string(params, "reason");
            let session_id = opt_string(params, "session_id");
            let pr_id = opt_string(params, "pr_id");
            let cwd = opt_string(params, "cwd").map(|c| expand_home(&c));
            let metadata = params.get("metadata").filter(|v| !v.is_null());
            let now = Utc::now().timestamp_millis();
            let row = store
                .upsert_routine_item(
                    &routine.id,
                    key,
                    &title,
                    url.as_deref(),
                    &status,
                    reason.as_deref(),
                    session_id.as_deref(),
                    pr_id.as_deref(),
                    cwd.as_deref(),
                    metadata,
                    now,
                )
                .map_err(|e| e.to_string())?;
            *items_changed.lock().unwrap() = true;
            serde_json::to_value(row).map_err(|e| e.to_string())
        }
        "ctx.items.setStatus" => {
            let key = str_field(params, "key").ok_or("ctx.items.setStatus requires key")?;
            let status = str_field(params, "status").ok_or("ctx.items.setStatus requires status")?;
            let reason = opt_string(params, "reason");
            let now = Utc::now().timestamp_millis();
            let ok = store
                .set_routine_item_status(&routine.id, key, status, reason.as_deref(), now)
                .map_err(|e| e.to_string())?;
            if ok {
                *items_changed.lock().unwrap() = true;
            }
            Ok(json!(ok))
        }
        "ctx.items.linkPr" => {
            let key = str_field(params, "key").ok_or("ctx.items.linkPr requires key")?;
            let pr_id = str_field(params, "pr_id").ok_or("ctx.items.linkPr requires pr_id")?;
            let now = Utc::now().timestamp_millis();
            let ok = store
                .set_routine_item_pr(&routine.id, key, Some(pr_id), now)
                .map_err(|e| e.to_string())?;
            if ok {
                *items_changed.lock().unwrap() = true;
            }
            Ok(json!(ok))
        }
        "ctx.items.findBySession" => {
            let sid = str_field(params, "session_id")
                .ok_or("ctx.items.findBySession requires session_id")?;
            let row = store
                .routine_item_for_session(&routine.id, sid)
                .map_err(|e| e.to_string())?;
            serde_json::to_value(row).map_err(|e| e.to_string())
        }
        "ctx.items.dismiss" => {
            let key = str_field(params, "key").ok_or("ctx.items.dismiss requires key")?;
            let ok = store
                .dismiss_routine_item(&routine.id, key)
                .map_err(|e| e.to_string())?;
            if ok {
                *items_changed.lock().unwrap() = true;
            }
            Ok(json!(ok))
        }

        // ---- sentinel.sessions ----
        "sentinel.sessions.create" => {
            let agent = opt_string(params, "agent")
                .map(|a| parse_agent_kind(&a))
                .unwrap_or(AgentKind::Claude);
            let cwd = opt_string(params, "cwd")
                .map(|c| expand_home(&c))
                .unwrap_or_else(|| routine.cwd.clone());
            let req = ScriptCreateSession {
                agent,
                cwd,
                title: opt_string(params, "title"),
                mode: opt_string(params, "mode"),
                model: opt_string(params, "model"),
                effort: opt_string(params, "effort"),
            };
            let summary = host.create_session(req).await.map_err(|e| e.to_string())?;
            created_sessions.lock().unwrap().push(summary.id.clone());
            serde_json::to_value(summary).map_err(|e| e.to_string())
        }
        "sentinel.sessions.sendPrompt" => {
            let sid = str_field(params, "session_id")
                .ok_or("sentinel.sessions.sendPrompt requires session_id")?;
            let text = params
                .get("text")
                .and_then(|v| v.as_str())
                .ok_or("sentinel.sessions.sendPrompt requires text")?;
            host.send_prompt(sid, text.to_string())
                .await
                .map_err(|e| e.to_string())?;
            Ok(json!(true))
        }
        "sentinel.sessions.get" => {
            let sid =
                str_field(params, "session_id").ok_or("sentinel.sessions.get requires session_id")?;
            let summary = host.get_session(sid).await.map_err(|e| e.to_string())?;
            serde_json::to_value(summary).map_err(|e| e.to_string())
        }
        "sentinel.sessions.list" => {
            let list = host.list_sessions().await.map_err(|e| e.to_string())?;
            serde_json::to_value(list).map_err(|e| e.to_string())
        }

        // ---- sentinel.prs ----
        "sentinel.prs.watch" => {
            let prs: Vec<String> = params
                .get("prs")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            if prs.is_empty() {
                return Err("sentinel.prs.watch requires non-empty `prs` array".into());
            }
            let agent = opt_string(params, "agent")
                .map(|a| parse_agent_kind(&a))
                .unwrap_or(AgentKind::Claude);
            let cwd = opt_string(params, "cwd")
                .map(|c| expand_home(&c))
                .unwrap_or_else(|| routine.cwd.clone());
            let req = WatchPrRequest {
                prs,
                agent,
                session_id: opt_string(params, "session_id"),
                cwd,
                include_existing: params
                    .get("include_existing")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false),
                start_now: params
                    .get("start_now")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false),
                mode: opt_string(params, "mode"),
                model: opt_string(params, "model"),
                effort: opt_string(params, "effort"),
            };
            let res = host.watch_pr(req).await.map_err(|e| e.to_string())?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "sentinel.prs.unwatch" => {
            let pr_id =
                str_field(params, "pr_id").ok_or("sentinel.prs.unwatch requires pr_id")?;
            let removed = host.unwatch_pr(pr_id).await.map_err(|e| e.to_string())?;
            Ok(json!(removed))
        }
        "sentinel.prs.list" => {
            let list = host.list_prs().await.map_err(|e| e.to_string())?;
            serde_json::to_value(list).map_err(|e| e.to_string())
        }

        // ---- sentinel.notify ----
        "sentinel.notify" => {
            let event =
                opt_string(params, "event").unwrap_or_else(|| "routineNotification".into());
            let title = opt_string(params, "title").unwrap_or_else(|| routine.name.clone());
            let body = opt_string(params, "body").unwrap_or_default();
            let session_id = opt_string(params, "session_id");
            let url = opt_string(params, "url");
            let link = opt_string(params, "link");
            host.notify(event, title, body, session_id, url, link).await;
            Ok(json!(true))
        }

        // ---- sentinel.emit ----
        "sentinel.emit" => {
            let name = str_field(params, "name").ok_or("sentinel.emit requires event name")?;
            let declared = routine.emits.iter().any(|e| e.name == name);
            if !declared {
                return Err(format!(
                    "event \"{name}\" is not declared in [emits] of routine \"{}\"",
                    routine.id
                ));
            }
            let payload = params.get("payload").cloned().unwrap_or(Value::Null);
            emitted_events.lock().unwrap().push(EmittedRoutineEvent {
                source_routine_id: routine.id.clone(),
                event_type: name.to_string(),
                payload,
            });
            Ok(json!(true))
        }

        other => Err(format!("unknown Sentinel RPC method \"{other}\"")),
    }
}

/// Executes a scripted routine in a Bun subprocess with JSON-RPC over stdio.
/// Enforces the routine's `timeout_sec` by terminating the Bun subprocess if exceeded.
pub async fn execute_script_routine(
    sentinel_home: &Path,
    bun_command: &str,
    routine: &RoutineDef,
    store: Store,
    host: Arc<dyn ScriptHost>,
    invocation: ScriptInvocation,
) -> ScriptRunOutcome {
    let Some(entry_path) = routine.entry_file.clone() else {
        return ScriptRunOutcome {
            ok: false,
            error: Some(format!("routine \"{}\" has no script entrypoint", routine.id)),
            logs: Vec::new(),
            session_ids: Vec::new(),
            emitted_events: Vec::new(),
            items_changed: false,
        };
    };

    let rt_files = match ensure_runtime_files(sentinel_home) {
        Ok(f) => f,
        Err(e) => {
            return ScriptRunOutcome {
                ok: false,
                error: Some(format!("failed preparing Bun runtime files: {e}")),
                logs: Vec::new(),
                session_ids: Vec::new(),
                emitted_events: Vec::new(),
                items_changed: false,
            };
        }
    };

    // Automatically run `bun install` if the routine has package.json without node_modules.
    if let Some(routine_dir) = entry_path.parent().map(Path::to_path_buf) {
        let bun_cmd_owned = bun_command.to_string();
        let prep_res =
            tokio::task::spawn_blocking(move || ensure_bun_dependencies(&routine_dir, &bun_cmd_owned))
                .await;
        match prep_res {
            Ok(Ok(_)) => {}
            Ok(Err(e)) => {
                return ScriptRunOutcome {
                    ok: false,
                    error: Some(format!("failed installing npm dependencies: {e}")),
                    logs: Vec::new(),
                    session_ids: Vec::new(),
                    emitted_events: Vec::new(),
                    items_changed: false,
                };
            }
            Err(e) => {
                return ScriptRunOutcome {
                    ok: false,
                    error: Some(format!("dependency preparation panicked: {e}")),
                    logs: Vec::new(),
                    session_ids: Vec::new(),
                    emitted_events: Vec::new(),
                    items_changed: false,
                };
            }
        }
    }

    let (mode, routine_meta, event_payload) = match &invocation {
        ScriptInvocation::Run {
            slot_ms,
            manual,
            trigger,
        } => (
            "run",
            json!({
                "id": routine.id,
                "name": routine.name,
                "dir": routine.dir,
                "cwd": routine.cwd,
                "slot": slot_ms,
                "manual": manual,
                "trigger": trigger,
            }),
            Value::Null,
        ),
        ScriptInvocation::Event {
            event_type,
            source,
            payload,
        } => (
            "event",
            json!({
                "id": routine.id,
                "name": routine.name,
                "dir": routine.dir,
                "cwd": routine.cwd,
                "trigger": format!("event:{event_type}"),
                "eventSource": source,
            }),
            json!({
                "type": event_type,
                "source": source,
                "payload": payload,
            }),
        ),
    };

    let init_msg = json!({
        "type": "init",
        "mode": mode,
        "entry": entry_path.display().to_string(),
        "timeout_sec": routine.timeout_sec,
        "routine": routine_meta,
        "config": routine.config,
        "event": event_payload,
    });

    let mut cmd = Command::new(bun_command);
    cmd.arg("run")
        .arg(&rt_files.runner_path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if Path::new(&routine.cwd).is_dir() {
        cmd.current_dir(&routine.cwd);
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return ScriptRunOutcome {
                ok: false,
                error: Some(format!(
                    "failed spawning Bun runtime `{bun_command}`: {e}"
                )),
                logs: Vec::new(),
                session_ids: Vec::new(),
                emitted_events: Vec::new(),
                items_changed: false,
            };
        }
    };

    let logs = Arc::new(Mutex::new(Vec::<String>::new()));
    let created_sessions = Arc::new(Mutex::new(Vec::<String>::new()));
    let emitted_events = Arc::new(Mutex::new(Vec::<EmittedRoutineEvent>::new()));
    let items_changed = Arc::new(Mutex::new(false));

    let mut stdin = child.stdin.take().expect("piped stdin");
    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");

    let stderr_logs = logs.clone();
    let stderr_task = tokio::spawn(async move {
        let mut reader = BufReader::new(stderr).lines();
        while let Ok(Some(line)) = reader.next_line().await {
            let trimmed = line.trim();
            if !trimmed.is_empty() {
                push_log(&stderr_logs, format!("[stderr] {trimmed}"));
            }
        }
    });

    let init_line = format!("{}\n", serde_json::to_string(&init_msg).unwrap());
    if let Err(e) = stdin.write_all(init_line.as_bytes()).await {
        let _ = child.kill().await;
        let _ = child.wait().await;
        let _ = stderr_task.await;
        return ScriptRunOutcome {
            ok: false,
            error: Some(format!("failed sending init to Bun runner: {e}")),
            logs: logs.lock().unwrap().clone(),
            session_ids: Vec::new(),
            emitted_events: Vec::new(),
            items_changed: false,
        };
    }
    let _ = stdin.flush().await;

    let timeout = Duration::from_secs(routine.timeout_sec.max(1));
    let rpc_loop = async {
        let mut lines = BufReader::new(stdout).lines();
        let mut done_ok: Option<bool> = None;
        let mut done_err: Option<String> = None;

        while let Ok(Some(line)) = lines.next_line().await {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
                push_log(&logs, trimmed.to_string());
                continue;
            };
            match msg.get("type").and_then(|v| v.as_str()) {
                Some("log") => {
                    let level = msg.get("level").and_then(|v| v.as_str()).unwrap_or("log");
                    let text = msg.get("message").and_then(|v| v.as_str()).unwrap_or("");
                    let formatted = match level {
                        "warn" => format!("[warn] {text}"),
                        "error" => format!("[error] {text}"),
                        _ => text.to_string(),
                    };
                    push_log(&logs, formatted);
                }
                Some("rpc") => {
                    let id = msg.get("id").and_then(|v| v.as_u64()).unwrap_or(0);
                    let method = msg.get("method").and_then(|v| v.as_str()).unwrap_or("");
                    let params = msg.get("params").unwrap_or(&Value::Null);
                    let reply = match dispatch_rpc(
                        method,
                        params,
                        routine,
                        &store,
                        &host,
                        &created_sessions,
                        &emitted_events,
                        &items_changed,
                    )
                    .await
                    {
                        Ok(result) => json!({
                            "type": "rpc_result",
                            "id": id,
                            "ok": true,
                            "result": result,
                        }),
                        Err(err) => json!({
                            "type": "rpc_result",
                            "id": id,
                            "ok": false,
                            "error": err,
                        }),
                    };
                    let out = format!("{}\n", serde_json::to_string(&reply).unwrap());
                    if stdin.write_all(out.as_bytes()).await.is_err() {
                        break;
                    }
                    let _ = stdin.flush().await;
                }
                Some("done") => {
                    done_ok = msg.get("ok").and_then(|v| v.as_bool());
                    done_err = msg
                        .get("error")
                        .and_then(|v| v.as_str())
                        .map(String::from);
                    break;
                }
                _ => {}
            }
        }
        (done_ok, done_err)
    };

    let timed_result = tokio::time::timeout(timeout, rpc_loop).await;

    match timed_result {
        Err(_) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            let _ = stderr_task.await;
            ScriptRunOutcome {
                ok: false,
                error: Some(format!(
                    "routine \"{}\" timed out after {}s",
                    routine.id, routine.timeout_sec
                )),
                logs: logs.lock().unwrap().clone(),
                session_ids: created_sessions.lock().unwrap().clone(),
                emitted_events: emitted_events.lock().unwrap().clone(),
                items_changed: *items_changed.lock().unwrap(),
            }
        }
        Ok((done_ok, done_err)) => {
            drop(stdin);
            let exit_status = child.wait().await.ok();
            let _ = stderr_task.await;
            let captured_logs = logs.lock().unwrap().clone();
            let sessions = created_sessions.lock().unwrap().clone();
            let emitted = emitted_events.lock().unwrap().clone();
            let changed = *items_changed.lock().unwrap();

            match done_ok {
                Some(true) => ScriptRunOutcome {
                    ok: true,
                    error: None,
                    logs: captured_logs,
                    session_ids: sessions,
                    emitted_events: emitted,
                    items_changed: changed,
                },
                Some(false) => ScriptRunOutcome {
                    ok: false,
                    error: Some(done_err.unwrap_or_else(|| "routine script failed".into())),
                    logs: captured_logs,
                    session_ids: sessions,
                    emitted_events: emitted,
                    items_changed: changed,
                },
                None => {
                    let err_msg = if let Some(st) = exit_status {
                        format!("Bun runner exited unexpectedly ({st})")
                    } else {
                        "Bun runner exited unexpectedly".into()
                    };
                    ScriptRunOutcome {
                        ok: false,
                        error: Some(err_msg),
                        logs: captured_logs,
                        session_ids: sessions,
                        emitted_events: emitted,
                        items_changed: changed,
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;
    use sentinel_core::routines::{RoutineScan, scan_routines};
    use sentinel_protocol::{RuntimeKind, SessionStatus, TitleSource};

    struct FakeHost {
        sessions: Mutex<Vec<SessionSummary>>,
        prompts: Mutex<Vec<(String, String)>>,
        notifications: Mutex<Vec<(String, String)>>,
        unwatched: Mutex<Vec<String>>,
    }

    impl FakeHost {
        fn new() -> Self {
            Self {
                sessions: Mutex::new(Vec::new()),
                prompts: Mutex::new(Vec::new()),
                notifications: Mutex::new(Vec::new()),
                unwatched: Mutex::new(Vec::new()),
            }
        }
    }

    #[async_trait]
    impl ScriptHost for FakeHost {
        async fn create_session(&self, req: ScriptCreateSession) -> Result<SessionSummary> {
            let mut list = self.sessions.lock().unwrap();
            let id = format!("sess-{}", list.len() + 1);
            let s = SessionSummary {
                id: id.clone(),
                agent: req.agent,
                runtime_kind: RuntimeKind::Acp,
                cwd: req.cwd,
                title: req.title.unwrap_or_else(|| id.clone()),
                title_source: TitleSource::Explicit,
                status: SessionStatus::Idle,
                paused: false,
                manual: false,
                mode: req.mode,
                model: req.model,
                effort: req.effort,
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
            };
            list.push(s.clone());
            Ok(s)
        }

        async fn send_prompt(&self, session_id: &str, text: String) -> Result<()> {
            self.prompts
                .lock()
                .unwrap()
                .push((session_id.to_string(), text));
            Ok(())
        }

        async fn get_session(&self, session_id: &str) -> Result<Option<SessionSummary>> {
            Ok(self
                .sessions
                .lock()
                .unwrap()
                .iter()
                .find(|s| s.id == session_id)
                .cloned())
        }

        async fn list_sessions(&self) -> Result<Vec<SessionSummary>> {
            Ok(self.sessions.lock().unwrap().clone())
        }

        async fn watch_pr(&self, _req: WatchPrRequest) -> Result<WatchPrResult> {
            Ok(WatchPrResult {
                input: String::new(),
                ok: true,
                pr_id: Some("github.com/acme/repo#1".into()),
                session_id: None,
                error: None,
            })
        }

        async fn unwatch_pr(&self, pr_id: &str) -> Result<bool> {
            self.unwatched.lock().unwrap().push(pr_id.to_string());
            Ok(true)
        }

        async fn list_prs(&self) -> Result<Vec<PrListEntry>> {
            Ok(Vec::new())
        }

        async fn notify(
            &self,
            _event: String,
            title: String,
            body: String,
            _session_id: Option<String>,
            _url: Option<String>,
            _link: Option<String>,
        ) {
            self.notifications.lock().unwrap().push((title, body));
        }
    }

    #[tokio::test]
    async fn executes_ts_routine_with_local_module_and_events_end_to_end() {
        let store = Store::open_in_memory().unwrap();
        let tmp =
            std::env::temp_dir().join(format!("sentinel-bun-jira-test-{}", uuid::Uuid::new_v4()));
        let routine_dir = tmp.join("routines").join("jira-tickets");
        std::fs::create_dir_all(&routine_dir).unwrap();

        let fake_acli = tmp.join("fake-acli.sh");
        std::fs::write(
            &fake_acli,
            r#"#!/usr/bin/env bash
if [ "$1" = "jira" ] && [ "$2" = "workitem" ] && [ "$3" = "search" ]; then
  echo '{"issues":[{"key":"ENG-101","summary":"Add dark mode","url":"https://acme.atlassian.net/browse/ENG-101"}]}'
  exit 0
fi
if [ "$1" = "jira" ] && [ "$2" = "workitem" ] && [ "$3" = "transition" ]; then
  echo "ok"
  exit 0
fi
echo "unexpected args: $*" >&2
exit 1
"#,
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&fake_acli).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&fake_acli, perms).unwrap();
        }

        std::fs::write(
            routine_dir.join("jira.ts"),
            r#"
export async function search(cmd: string) {
  const proc = Bun.spawn([cmd, "jira", "workitem", "search"], { stdout: "pipe", stderr: "pipe" });
  const stdout = await new Response(proc.stdout).text();
  if ((await proc.exited) !== 0) throw new Error("search failed");
  return JSON.parse(stdout).issues;
}

export async function transition(cmd: string, key: string, status: string) {
  const proc = Bun.spawn([cmd, "jira", "workitem", "transition", key, status], { stdout: "pipe", stderr: "pipe" });
  if ((await proc.exited) !== 0) throw new Error("transition failed");
}
"#,
        )
        .unwrap();

        std::fs::write(
            routine_dir.join("routine.toml"),
            format!(
                r#"
name = "Jira Tickets"
enabled = true
interval_sec = 600
timeout_sec = 30
cwd = "{}"
events = ["pr.watched", "pr.merged", "pr.closed"]

[emits]
"ticket.picked" = {{ description = "Picked a Jira ticket" }}

[config]
command = "{}"
transitionTo = "In Progress"
reviewStatus = "In Review"
"#,
                tmp.display(),
                fake_acli.display()
            ),
        )
        .unwrap();

        std::fs::write(
            routine_dir.join("routine.ts"),
            r#"
import { search, transition } from "./jira.ts";

export async function onRun(ctx: any) {
  const cfg = ctx.config || {};
  const found = await search(cfg.command);
  console.log(`Found ${found.length} ticket(s)`);
  for (const ticket of found) {
    if (await ctx.items.get(ticket.key)) continue;
    const session = await sentinel.sessions.create({
      agent: "claude",
      cwd: ctx.routine.cwd,
      title: `${ticket.key}: ${ticket.summary}`,
    });
    await ctx.items.upsert({
      key: ticket.key,
      title: ticket.summary,
      url: ticket.url,
      status: "queued",
      session_id: session.id,
      cwd: session.cwd,
    });
    await sentinel.sessions.sendPrompt(session.id, `Work on ${ticket.key}: ${ticket.summary}`);
    if (cfg.transitionTo) {
      await transition(cfg.command, ticket.key, cfg.transitionTo);
    }
    await ctx.items.setStatus(ticket.key, "started", null);
    await sentinel.emit("ticket.picked", { key: ticket.key, session_id: session.id });
  }
}

export async function onEvent(event: any, ctx: any) {
  const cfg = ctx.config || {};
  const payload = event.payload || {};
  if (event.type === "pr.watched" && payload.session_id && payload.pr_id) {
    const item = await ctx.items.findBySession(payload.session_id);
    if (!item || item.pr_id) return;
    await ctx.items.linkPr(item.item_key, payload.pr_id);
    if (cfg.reviewStatus) {
      await transition(cfg.command, item.item_key, cfg.reviewStatus);
      await ctx.items.setStatus(item.item_key, "in_review", `PR: ${payload.pr_id}`);
    }
  }
}
"#,
        )
        .unwrap();

        let routine_scans = scan_routines(&tmp.join("routines"));
        let jira_routine = routine_scans
            .into_iter()
            .find_map(|s| match s {
                RoutineScan::Valid(d) if d.id == "jira-tickets" => Some(d),
                _ => None,
            })
            .expect("local jira-tickets routine");

        let host = Arc::new(FakeHost::new());

        let res = execute_script_routine(
            &tmp,
            "bun",
            &jira_routine,
            store.clone(),
            host.clone(),
            ScriptInvocation::Run {
                slot_ms: 1000,
                manual: true,
                trigger: "manual".into(),
            },
        )
        .await;
        assert!(res.ok, "jira routine failed: {:?} logs={:?}", res.error, res.logs);
        assert_eq!(res.session_ids, vec!["sess-1"]);
        assert!(res.logs.iter().any(|l| l.contains("Found 1 ticket(s)")));
        assert_eq!(res.emitted_events.len(), 1);
        assert_eq!(res.emitted_events[0].event_type, "ticket.picked");
        assert_eq!(res.emitted_events[0].payload["key"], "ENG-101");

        let item = store
            .get_routine_item("jira-tickets", "ENG-101")
            .unwrap()
            .expect("item stored");
        assert_eq!(item.status, "started");
        assert_eq!(
            item.url.as_deref(),
            Some("https://acme.atlassian.net/browse/ENG-101")
        );

        let ev_res = execute_script_routine(
            &tmp,
            "bun",
            &jira_routine,
            store.clone(),
            host.clone(),
            ScriptInvocation::Event {
                event_type: "pr.watched".into(),
                source: "sentinel".into(),
                payload: json!({
                    "pr_id": "github.com/acme/web#5",
                    "session_id": "sess-1",
                }),
            },
        )
        .await;
        assert!(ev_res.ok, "pr.watched failed: {:?}", ev_res.error);
        let item = store
            .get_routine_item("jira-tickets", "ENG-101")
            .unwrap()
            .unwrap();
        assert_eq!(item.pr_id.as_deref(), Some("github.com/acme/web#5"));
        assert_eq!(item.status, "in_review");

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn enforces_routine_timeout_and_emits() {
        let store = Store::open_in_memory().unwrap();
        let tmp =
            std::env::temp_dir().join(format!("sentinel-bun-timeout-test-{}", uuid::Uuid::new_v4()));

        let r1_dir = tmp.join("routines").join("routine-timeout");
        std::fs::create_dir_all(&r1_dir).unwrap();
        std::fs::write(
            r1_dir.join("routine.toml"),
            "name = \"Routine timeout\"\ntimeout_sec = 1\n",
        )
        .unwrap();
        std::fs::write(
            r1_dir.join("routine.ts"),
            "export async function onRun() { await Bun.sleep(5000); }\n",
        )
        .unwrap();

        let r2_dir = tmp.join("routines").join("bad-emit");
        std::fs::create_dir_all(&r2_dir).unwrap();
        std::fs::write(
            r2_dir.join("routine.toml"),
            "name = \"Bad emit\"\ntimeout_sec = 10\n",
        )
        .unwrap();
        std::fs::write(
            r2_dir.join("routine.ts"),
            "export async function onRun() { await sentinel.emit(\"undeclared.event\", {}); }\n",
        )
        .unwrap();

        let routines: HashMap<String, RoutineDef> = scan_routines(&tmp.join("routines"))
            .into_iter()
            .filter_map(|s| match s {
                RoutineScan::Valid(d) => Some((d.id.clone(), d)),
                _ => None,
            })
            .collect();

        let host = Arc::new(FakeHost::new());

        // 1. Routine subprocess timeout (1s)
        let res1 = execute_script_routine(
            &tmp,
            "bun",
            &routines["routine-timeout"],
            store.clone(),
            host.clone(),
            ScriptInvocation::Run {
                slot_ms: 1,
                manual: true,
                trigger: "manual".into(),
            },
        )
        .await;
        assert!(!res1.ok);
        assert!(
            res1.error
                .as_deref()
                .unwrap_or("")
                .contains("timed out after 1s"),
            "unexpected error: {:?}",
            res1.error
        );

        // 2. Undeclared emit rejected
        let res2 = execute_script_routine(
            &tmp,
            "bun",
            &routines["bad-emit"],
            store.clone(),
            host.clone(),
            ScriptInvocation::Run {
                slot_ms: 2,
                manual: true,
                trigger: "manual".into(),
            },
        )
        .await;
        assert!(!res2.ok);
        assert!(
            res2.error
                .as_deref()
                .unwrap_or("")
                .contains("not declared in [emits]"),
            "unexpected error: {:?}",
            res2.error
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
