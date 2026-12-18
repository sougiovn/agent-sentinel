use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::Result;
use async_trait::async_trait;
use chrono::{Local, TimeZone};
use sentinel_core::config::{SentinelConfig, agent_pref, load_or_create_config, save_config};
use sentinel_core::db::Store;
use sentinel_core::evaluator::{
    EvalInput, FixGroup, build_eval_prompt, parse_eval_verdict_text, render_fix_prompt,
};
use sentinel_core::github::{
    FilterOptions, GhCli, human_items, new_items, normalize_activity, resolved_inline_ids,
};
use sentinel_core::pr_ref::parse_pr_ref;
use sentinel_core::routines::{
    RoutineDef, RoutineScan, last_fire_today_ms, next_fire_ms, render_routine_prompt,
    scan_routines,
};
use sentinel_core::worktrees::build_repo_view;
use sentinel_protocol::{
    ActivityItem, AgentKind, DaemonEvent, ItemKind, MyPr, PrListEntry, PromptSource,
    RefreshResult, RepoView, RoutineKind, RoutineListEntry, RoutinesStatusInfo, RunRoutineResult,
    SessionStatus, SessionSummary, WatchPrRequest, WatchPrResult,
};
use tokio::sync::{Mutex, RwLock, broadcast};
use tracing::{info, warn};
use uuid::Uuid;

use crate::notify::emit_notification;
use crate::scripting::{
    EmittedRoutineEvent, ScriptCreateSession, ScriptHost, ScriptInvocation, execute_script_routine,
};
use crate::traits::{AgentRuntime, EvalPromptRequest};

const MAX_EVENT_DEPTH: usize = 8;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Default)]
struct PollBookkeeping {
    in_progress: bool,
    last_manual_refresh_ms: Option<i64>,
    next_pr_poll_ms: Option<i64>,
}

/// Unified Sentinel v2 domain engine: PR watcher, Evaluator, Routines & Plugins scheduler,
/// and Repos/Worktrees view — delivering work directly into `AgentRuntime`.
pub struct SentinelEngine {
    pub sentinel_home: PathBuf,
    pub store: Store,
    pub config: Arc<RwLock<SentinelConfig>>,
    pub config_error: Arc<RwLock<Option<String>>>,
    pub agents: Arc<dyn AgentRuntime>,
    pub events: broadcast::Sender<DaemonEvent>,
    gh: GhCli,
    poll_lock: Arc<Mutex<()>>,
    running_routines: Arc<Mutex<HashSet<String>>>,
    bookkeeping: Arc<RwLock<PollBookkeeping>>,
}

impl SentinelEngine {
    pub fn new(
        sentinel_home: PathBuf,
        store: Store,
        config: Arc<RwLock<SentinelConfig>>,
        config_error: Arc<RwLock<Option<String>>>,
        agents: Arc<dyn AgentRuntime>,
        events: broadcast::Sender<DaemonEvent>,
    ) -> Self {
        Self {
            sentinel_home,
            store,
            config,
            config_error,
            agents,
            events,
            gh: GhCli::new(),
            poll_lock: Arc::new(Mutex::new(())),
            running_routines: Arc::new(Mutex::new(HashSet::new())),
            bookkeeping: Arc::new(RwLock::new(PollBookkeeping::default())),
        }
    }

    pub fn config_path(&self) -> PathBuf {
        self.sentinel_home.join("config.json")
    }

    pub fn routines_dir(&self) -> PathBuf {
        self.sentinel_home.join("routines")
    }

    pub async fn reload_config(&self) -> Result<(), String> {
        match load_or_create_config(&self.config_path()) {
            Ok(cfg) => {
                *self.config.write().await = cfg;
                *self.config_error.write().await = None;
                Ok(())
            }
            Err(e) => {
                let msg = e.to_string();
                *self.config_error.write().await = Some(msg.clone());
                Err(msg)
            }
        }
    }

    pub async fn update_config(&self, cfg: SentinelConfig) -> Result<()> {
        save_config(&self.config_path(), &cfg)?;
        *self.config.write().await = cfg;
        *self.config_error.write().await = None;
        Ok(())
    }

    /// Starts the background PR poll, Routines scheduler, and internal event listener loops.
    pub fn spawn_background_loops(self: &Arc<Self>) {
        // PR poll loop
        let pr_engine = Arc::clone(self);
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(3)).await;
            loop {
                let interval = pr_engine.config.read().await.poll_interval_sec.max(30);
                {
                    let mut bk = pr_engine.bookkeeping.write().await;
                    bk.next_pr_poll_ms = Some(now_ms() + (interval as i64) * 1000);
                }
                let _ = pr_engine.poll_all_prs().await;
                tokio::time::sleep(std::time::Duration::from_secs(interval)).await;
            }
        });

        // Routines tick loop (handles both cron schedules and interval_sec polling)
        let routine_engine = Arc::clone(self);
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(4)).await;
            loop {
                let (enabled, tick) = {
                    let c = routine_engine.config.read().await;
                    (c.routines.enabled, c.routines.tick_sec.clamp(10, 300))
                };
                if enabled {
                    routine_engine.tick_routines().await;
                }
                tokio::time::sleep(std::time::Duration::from_secs(tick)).await;
            }
        });

        // Forward `turnFinished` notifications into `session.finished` routine events
        let ev_engine = Arc::clone(self);
        let mut rx = self.events.subscribe();
        tokio::spawn(async move {
            loop {
                match rx.recv().await {
                    Ok(DaemonEvent::Notification {
                        event,
                        session_id: Some(sid),
                        ..
                    }) if event == "turnFinished" => {
                        if let Some(detail) = ev_engine.agents.get_session(&sid).await {
                            let session = detail.session;
                            let payload = serde_json::json!({
                                "session_id": session.id,
                                "title": session.title,
                                "agent": session.agent.as_str(),
                                "cwd": session.cwd,
                                "status": session.status,
                            });
                            let eng = Arc::clone(&ev_engine);
                            tokio::spawn(async move {
                                eng.dispatch_event("session.finished", "sentinel", payload)
                                    .await;
                            });
                        }
                    }
                    Ok(_) => {}
                    Err(broadcast::error::RecvError::Lagged(_)) => {}
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        });
    }

    pub async fn status_extras(&self) -> (Option<i64>, bool, RoutinesStatusInfo) {
        let cfg = self.config.read().await.clone();
        let bk = self.bookkeeping.read().await;
        let routines_dir = self.routines_dir();
        let scans = scan_routines(&routines_dir);
        let invalid = scans
            .iter()
            .filter(|s| matches!(s, RoutineScan::Invalid { .. }))
            .count();
        let now = now_ms();
        let next_run_at = scans
            .iter()
            .filter_map(|s| match s {
                RoutineScan::Valid(d) if d.enabled => {
                    let row = self.store.get_routine(&d.id).ok().flatten();
                    compute_next_run_at(d, row.as_ref(), now)
                }
                _ => None,
            })
            .min();

        let routines = RoutinesStatusInfo {
            enabled: cfg.routines.enabled,
            dir: routines_dir.display().to_string(),
            total: scans.len(),
            invalid,
            next_run_at,
        };
        (bk.next_pr_poll_ms, bk.in_progress, routines)
    }

    // ---- PR Watching & Polling ----

    pub async fn watch_prs(self: &Arc<Self>, req: WatchPrRequest) -> Vec<WatchPrResult> {
        let mut results = Vec::new();
        let mut watched_events: Vec<serde_json::Value> = Vec::new();
        {
            let _guard = self.poll_lock.lock().await;
            let now = now_ms();

            for input in req.prs {
                let parsed = match parse_pr_ref(&input, "github.com") {
                    Ok(r) => r,
                    Err(e) => {
                        results.push(WatchPrResult {
                            input,
                            ok: false,
                            pr_id: None,
                            session_id: None,
                            error: Some(e.to_string()),
                        });
                        continue;
                    }
                };

                let state = match self.gh.pr_state(&parsed).await {
                    Ok(s) => s,
                Err(e) => {
                    results.push(WatchPrResult {
                        input,
                        ok: false,
                        pr_id: Some(parsed.id()),
                        session_id: None,
                        error: Some(e.to_string()),
                    });
                    continue;
                }
            };
            if state == "CLOSED" || state == "MERGED" {
                results.push(WatchPrResult {
                    input,
                    ok: false,
                    pr_id: Some(parsed.id()),
                    session_id: None,
                    error: Some(format!("PR is already {state}")),
                });
                continue;
            }

            let sid = req
                .session_id
                .clone()
                .unwrap_or_else(|| Uuid::new_v4().to_string());
            let pr_id = parsed.id();
            let pr_url = parsed.url();

            let is_new = match self.store.upsert_pr(
                &pr_id,
                &pr_url,
                req.agent,
                &sid,
                &req.cwd,
                now,
                req.model.as_deref(),
                req.effort.as_deref(),
            ) {
                Ok(n) => n,
                Err(e) => {
                    results.push(WatchPrResult {
                        input,
                        ok: false,
                        pr_id: Some(pr_id),
                        session_id: Some(sid),
                        error: Some(e.to_string()),
                    });
                    continue;
                }
            };

            let _ = self.store.add_pr_event(
                &pr_id,
                if is_new { "registered" } else { "reassigned" },
                Some(serde_json::json!({ "agent": req.agent.as_str(), "sessionId": sid })),
                now,
            );

            if !req.include_existing {
                if let Ok(activity) = self.gh.fetch_activity(&parsed).await {
                    let all = normalize_activity(&activity);
                    let _ = self.store.set_pr_meta(
                        &pr_id,
                        Some(&activity.view.title),
                        activity.view.mergeable.as_deref(),
                        activity.view.base_ref_name.as_deref(),
                    );
                    let _ = self.store.mark_seen(&pr_id, &all);
                    let opts = self.filter_options(&parsed.host).await;
                    let humans = human_items(&all, &opts);
                    let resolved = resolved_inline_ids(&activity);
                    let _ = self.store.sync_human_comments(&pr_id, &humans, &resolved, now);
                }
                let _ = self
                    .store
                    .set_pr_status(&pr_id, "no_changes", Some("Baseline recorded"), Some(now));
            } else {
                let _ = self.check_single_pr_locked(&pr_id).await;
            }

            if req.start_now {
                let pr_row = self.store.get_pr(&pr_id).ok().flatten();
                let title = pr_row
                    .as_ref()
                    .and_then(|r| r.title.clone())
                    .unwrap_or_else(|| pr_id.clone());
                let intro = self
                    .config
                    .read()
                    .await
                    .intro_prompt_template
                    .replace("{{prUrl}}", &pr_url)
                    .replace("{{title}}", &title)
                    .replace("{{repo}}", &format!("{}/{}", parsed.owner, parsed.repo))
                    .replace("{{number}}", &parsed.number.to_string())
                    .replace("{{cwd}}", &req.cwd);

                let _ = self
                    .agents
                    .create_session(
                        Some(sid.clone()),
                        req.agent,
                        req.cwd.clone(),
                        Some(format!("{}#{}", parsed.repo, parsed.number)),
                        req.mode.clone(),
                        req.model.clone(),
                        req.effort.clone(),
                        None,
                        None,
                        false,
                    )
                    .await;
                let _ = self
                    .agents
                    .send_prompt(&sid, intro, Vec::new(), Vec::new(), PromptSource::PrHandoff)
                    .await;
                let _ = self
                    .store
                    .add_pr_event(&pr_id, "session_started", None, now_ms());
            }

            let pr_title = self
                .store
                .get_pr(&pr_id)
                .ok()
                .flatten()
                .and_then(|r| r.title)
                .unwrap_or_else(|| pr_id.clone());
            watched_events.push(serde_json::json!({
                "pr_id": pr_id,
                "url": pr_url,
                "title": pr_title,
                "repo": format!("{}/{}", parsed.owner, parsed.repo),
                "number": parsed.number,
                "session_id": sid,
                "cwd": req.cwd,
            }));

            results.push(WatchPrResult {
                input,
                ok: true,
                pr_id: Some(pr_id),
                session_id: Some(sid),
                error: None,
            });
            }
        }

        let _ = self.events.send(DaemonEvent::PrsChanged);
        for payload in watched_events {
            self.dispatch_event("pr.watched", "sentinel", payload).await;
        }
        results
    }

    pub async fn list_my_prs(&self) -> Result<Vec<MyPr>> {
        let only_mine = self.config.read().await.new_watch.only_mine;
        let watched: HashSet<String> = self
            .store
            .list_prs()?
            .into_iter()
            .map(|p| p.pr.id)
            .collect();
        self.gh.list_my_prs(only_mine, &watched).await
    }

    pub async fn check_pr(self: &Arc<Self>, pr_filter: Option<&str>) -> Result<Vec<String>> {
        if let Some(raw) = pr_filter {
            let pr_id = parse_pr_ref(raw, "github.com")
                .map(|r| r.id())
                .unwrap_or_else(|_| raw.to_string());
            let pr_event = {
                let _guard = self.poll_lock.lock().await;
                let ev = self.check_single_pr_locked(&pr_id).await?;
                self.deliver_pending_locked().await;
                ev
            };
            let _ = self.events.send(DaemonEvent::PrsChanged);
            if let Some((ev_type, payload)) = pr_event {
                self.dispatch_event(&ev_type, "sentinel", payload).await;
            }
            return Ok(vec![pr_id]);
        }
        self.poll_all_prs().await
    }

    pub async fn manual_refresh(self: &Arc<Self>) -> RefreshResult {
        let now = now_ms();
        {
            let bk = self.bookkeeping.read().await;
            if bk.in_progress {
                return RefreshResult {
                    accepted: false,
                    error: Some("Poll already in progress".into()),
                    retry_after_sec: None,
                    checked: Vec::new(),
                    next_poll_at: bk.next_pr_poll_ms,
                };
            }
            if let Some(last) = bk.last_manual_refresh_ms {
                let elapsed = (now - last) / 1000;
                if elapsed < 30 {
                    return RefreshResult {
                        accepted: false,
                        error: Some(format!("Manual refresh cooldown ({}s remaining)", 30 - elapsed)),
                        retry_after_sec: Some(30 - elapsed),
                        checked: Vec::new(),
                        next_poll_at: bk.next_pr_poll_ms,
                    };
                }
            }
        }
        self.bookkeeping.write().await.last_manual_refresh_ms = Some(now);
        let checked = self.poll_all_prs().await.unwrap_or_default();
        let next = self.bookkeeping.read().await.next_pr_poll_ms;
        RefreshResult {
            accepted: true,
            error: None,
            retry_after_sec: None,
            checked,
            next_poll_at: next,
        }
    }

    pub async fn poll_all_prs(self: &Arc<Self>) -> Result<Vec<String>> {
        let (checked, pr_events) = {
            let _guard = self.poll_lock.lock().await;
            self.bookkeeping.write().await.in_progress = true;
            let prs = self.store.list_prs()?;
            let mut checked = Vec::new();
            let mut pr_events = Vec::new();
            for entry in prs {
                if let Ok(Some(ev)) = self.check_single_pr_locked(&entry.pr.id).await {
                    pr_events.push(ev);
                }
                checked.push(entry.pr.id);
            }
            self.deliver_pending_locked().await;
            self.bookkeeping.write().await.in_progress = false;
            (checked, pr_events)
        };
        let _ = self.events.send(DaemonEvent::PrsChanged);
        for (ev_type, payload) in pr_events {
            self.dispatch_event(&ev_type, "sentinel", payload).await;
        }
        Ok(checked)
    }

    async fn filter_options(&self, host: &str) -> FilterOptions {
        let cfg = self.config.read().await.clone();
        let mut ignored = HashSet::new();
        for author in &cfg.ignored_authors {
            if author.eq_ignore_ascii_case("@me") {
                if let Ok(me) = self.gh.viewer_login(host).await {
                    ignored.insert(me.to_ascii_lowercase());
                }
            } else {
                ignored.insert(author.to_ascii_lowercase());
            }
        }
        let failing = cfg
            .failing_conclusions
            .iter()
            .map(|c| c.to_ascii_uppercase())
            .collect();
        FilterOptions {
            ignored_authors: ignored,
            failing_conclusions: failing,
        }
    }

    async fn check_single_pr_locked(
        &self,
        pr_id: &str,
    ) -> Result<Option<(String, serde_json::Value)>> {
        let Some(pr) = self.store.get_pr(pr_id)? else {
            return Ok(None);
        };
        let pr_ref = parse_pr_ref(pr_id, "github.com")?;
        let now = now_ms();

        let activity = match self.gh.fetch_activity(&pr_ref).await {
            Ok(a) => a,
            Err(err) => {
                let msg = err.to_string();
                let _ = self.store.set_pr_status(pr_id, "error", Some(&msg), Some(now));
                let _ = self.store.add_pr_event(
                    pr_id,
                    "error",
                    Some(serde_json::json!({ "message": msg })),
                    now,
                );
                return Ok(None);
            }
        };

        // Closed / merged cleanup; emit `pr.merged` or `pr.closed` for subscribed routines.
        if activity.view.state == "CLOSED" || activity.view.state == "MERGED" {
            let merged = activity.view.state == "MERGED";
            let event_type = if merged { "pr.merged" } else { "pr.closed" }.to_string();
            let payload = serde_json::json!({
                "pr_id": pr_id,
                "url": pr.url,
                "title": activity.view.title,
                "session_id": pr.session_id,
                "cwd": pr.cwd,
            });
            let _ = self.store.delete_pr(pr_id);
            return Ok(Some((event_type, payload)));
        }

        let _ = self.store.set_pr_meta(
            pr_id,
            Some(&activity.view.title),
            activity.view.mergeable.as_deref(),
            activity.view.base_ref_name.as_deref(),
        );

        let all = normalize_activity(&activity);
        let opts = self.filter_options(&pr_ref.host).await;
        let humans = human_items(&all, &opts);
        let resolved = resolved_inline_ids(&activity);
        let _ = self.store.sync_human_comments(pr_id, &humans, &resolved, now);

        let seen = self.store.seen_ids(pr_id)?;
        let mut fresh = new_items(&all, &seen, &opts);
        if fresh.is_empty() {
            if pr.last_status != "fix_spawned" && pr.last_status != "fix_running" {
                let _ = self
                    .store
                    .set_pr_status(pr_id, "no_changes", Some("No new activity"), Some(now));
            } else {
                let _ = self.store.set_pr_status(
                    pr_id,
                    &pr.last_status,
                    pr.last_reason.as_deref(),
                    Some(now),
                );
            }
            return Ok(None);
        }

        // Attach failed CI log tails for up to 5 failing checks
        let max_log_lines = self.config.read().await.evaluator.failed_log_lines;
        let mut logs_fetched = 0usize;
        for item in &mut fresh {
            if item.kind == ItemKind::Check
                && let Some(ref run_id) = item.run_id
                && logs_fetched < 5
            {
                let tail = self.gh.failed_log(&pr_ref, run_id, max_log_lines).await;
                if !tail.is_empty() {
                    item.log_tail = Some(tail);
                }
                logs_fetched += 1;
            }
        }

        let _ = self.store.add_pr_event(
            pr_id,
            "new_items",
            Some(serde_json::json!({ "count": fresh.len() })),
            now,
        );

        // Merge conflicts bypass evaluator and queue directly
        let (conflicts, to_eval): (Vec<ActivityItem>, Vec<ActivityItem>) = fresh
            .iter()
            .cloned()
            .partition(|i| i.kind == ItemKind::MergeConflict);

        let mut flagged: Vec<ActivityItem> = conflicts;
        let mut reason = if !flagged.is_empty() {
            "PR has merge conflicts with base branch".to_string()
        } else {
            String::new()
        };

        if !to_eval.is_empty() {
            let cfg = self.config.read().await.clone();
            let eval_input = EvalInput {
                pr_url: pr.url.clone(),
                title: activity.view.title.clone(),
                body: activity.view.body.clone(),
                items: to_eval.clone(),
            };
            let eval_req = EvalPromptRequest {
                agent: cfg.evaluator.agent,
                model: agent_pref(&cfg.evaluator.model),
                effort: agent_pref(&cfg.evaluator.effort),
                max_budget_usd: cfg.evaluator.max_budget_usd,
                eval_cwd: self.sentinel_home.join("eval"),
                prompt: build_eval_prompt(&eval_input),
            };
            let eval_res = match self.agents.run_eval_prompt(eval_req).await {
                Ok(resp) => {
                    if let Some(cost) = resp.cost_usd {
                        let _ = self.store.add_eval_cost(pr_id, &pr.session_id, cost);
                    }
                    if resp.budget_exceeded {
                        Err(anyhow::anyhow!(
                            "evaluator exceeded maxBudgetUsd (${:.4} > ${:.4})",
                            resp.cost_usd.unwrap_or(0.0),
                            cfg.evaluator.max_budget_usd
                        ))
                    } else {
                        parse_eval_verdict_text(&resp.text, resp.cost_usd)
                    }
                }
                Err(err) => Err(err),
            };
            match eval_res {
                Ok(verdict) => {
                    let _ = self.store.add_pr_event(
                        pr_id,
                        "evaluated",
                        Some(serde_json::json!({
                            "agent": cfg.evaluator.agent,
                            "shouldFix": verdict.should_fix,
                            "reason": verdict.reason,
                            "costUsd": verdict.cost_usd,
                        })),
                        now_ms(),
                    );
                    if verdict.should_fix {
                        let picked: HashSet<String> = verdict.items.into_iter().collect();
                        let matched: Vec<ActivityItem> = to_eval
                            .iter()
                            .filter(|i| picked.contains(&i.id))
                            .cloned()
                            .collect();
                        if matched.is_empty() {
                            flagged.extend(to_eval);
                        } else {
                            flagged.extend(matched);
                        }
                        if reason.is_empty() {
                            reason = verdict.reason;
                        } else {
                            reason = format!("{reason}; {}", verdict.reason);
                        }
                    } else if flagged.is_empty() {
                        reason = verdict.reason;
                    }
                }
                Err(err) => {
                    let msg = err.to_string();
                    let _ = self.store.set_pr_status(pr_id, "error", Some(&msg), Some(now));
                    let _ = self.store.add_pr_event(
                        pr_id,
                        "error",
                        Some(serde_json::json!({ "message": msg })),
                        now_ms(),
                    );
                    return Ok(None);
                }
            }
        }

        let _ = self.store.mark_seen(pr_id, &fresh);
        if flagged.is_empty() {
            let _ = self
                .store
                .set_pr_status(pr_id, "no_action", Some(&reason), Some(now));
        } else {
            let _ = self
                .store
                .add_pending(pr_id, &pr.session_id, &flagged, Some(&reason), now);
            let _ = self
                .store
                .set_pr_status(pr_id, "fix_spawned", Some(&reason), Some(now));
        }
        Ok(None)
    }

    async fn deliver_pending_locked(&self) {
        let sessions = match self.store.sessions_with_pending() {
            Ok(s) => s,
            Err(_) => return,
        };
        let cfg = self.config.read().await.clone();
        let active_sessions = self.agents.list_sessions().await;
        let busy_count = active_sessions
            .iter()
            .filter(|s| matches!(s.status, SessionStatus::Running | SessionStatus::Starting))
            .count();

        let mut launched_now = 0usize;
        for sid in sessions {
            if cfg.spawn.max_concurrent > 0 && busy_count + launched_now >= cfg.spawn.max_concurrent {
                break;
            }
            let Some(sess) = self.store.get_session(&sid).ok().flatten() else {
                continue;
            };
            if sess.paused {
                continue;
            }
            if active_sessions.iter().any(|s| {
                s.id == sid
                    && matches!(
                        s.status,
                        SessionStatus::Running | SessionStatus::Starting | SessionStatus::WaitingApproval
                    )
            }) {
                continue;
            }

            let pending = match self.store.pending_for_session(&sid) {
                Ok(p) if !p.is_empty() => p,
                _ => continue,
            };

            let mut grouped: HashMap<String, (String, Vec<ActivityItem>)> = HashMap::new();
            for p in &pending {
                let entry = grouped
                    .entry(p.pr_id.clone())
                    .or_insert_with(|| (p.reason.clone().unwrap_or_default(), Vec::new()));
                entry.1.push(p.item.clone());
            }

            let mut groups = Vec::new();
            let mut pr_ids = Vec::new();
            for (pr_id, (reason, items)) in grouped {
                let url = self
                    .store
                    .get_pr(&pr_id)
                    .ok()
                    .flatten()
                    .map(|r| r.url)
                    .unwrap_or_else(|| pr_id.clone());
                pr_ids.push(pr_id);
                groups.push(FixGroup {
                    pr_url: url,
                    reason,
                    items,
                });
            }

            let prompt = render_fix_prompt(&cfg.fix_prompt_template, &groups);
            match self
                .agents
                .send_prompt(&sid, prompt, Vec::new(), Vec::new(), PromptSource::PrFix)
                .await
            {
                Ok(_) => {
                    let _ = self.store.clear_pending(&sid);
                    let now = now_ms();
                    for pr_id in &pr_ids {
                        let _ = self
                            .store
                            .set_pr_status(pr_id, "fix_running", Some("Fix delivered via ACP"), None);
                        let _ = self.store.add_pr_event(
                            pr_id,
                            "fix_delivered",
                            Some(serde_json::json!({ "sessionId": sid })),
                            now,
                        );
                    }
                    launched_now += 1;
                }
                Err(err) => {
                    warn!(session = %sid, %err, "failed delivering queued PR fix");
                    let _ = self.store.clear_pending(&sid);
                    for p in &pending {
                        let _ = self.store.unmark_seen(&p.pr_id, &[p.item.id.clone()]);
                    }
                    for pr_id in &pr_ids {
                        let _ = self.store.set_pr_status(
                            pr_id,
                            "spawn_failed",
                            Some(&err.to_string()),
                            None,
                        );
                    }
                }
            }
        }
    }

    // ---- Routines ----

    pub fn dismiss_routine_item(&self, routine_id: &str, item_key: &str) -> Result<bool> {
        let removed = self.store.dismiss_routine_item(routine_id, item_key)?;
        if removed {
            let _ = self.events.send(DaemonEvent::RoutinesChanged);
        }
        Ok(removed)
    }

    pub async fn list_routines(&self) -> Vec<RoutineListEntry> {
        let scans = scan_routines(&self.routines_dir());
        let now = now_ms();
        let mut out = Vec::new();
        for scan in scans {
            match scan {
                RoutineScan::Valid(def) => {
                    let db_row = self.store.upsert_routine(&def.id, &def.dir, &def.name, now).ok();
                    let runs = self.store.routine_runs(&def.id).unwrap_or_default();
                    let items = self.store.list_routine_items(&def.id, false).unwrap_or_default();
                    let status = if !def.enabled {
                        "disabled".to_string()
                    } else {
                        db_row
                            .as_ref()
                            .map(|r| r.last_status.clone())
                            .unwrap_or_else(|| "waiting".into())
                    };
                    let next_run_at = if def.enabled {
                        compute_next_run_at(&def, db_row.as_ref(), now)
                    } else {
                        None
                    };
                    out.push(RoutineListEntry {
                        id: def.id,
                        dir: def.dir,
                        name: def.name,
                        description: def.description,
                        kind: def.kind,
                        schedule: def.schedule,
                        interval_sec: def.interval_sec,
                        timeout_sec: (def.kind == RoutineKind::Script).then_some(def.timeout_sec),
                        cwd: Some(def.cwd),
                        enabled: def.enabled,
                        valid: true,
                        error: None,
                        status,
                        reason: db_row.as_ref().and_then(|r| r.last_reason.clone()),
                        session_id: db_row.as_ref().and_then(|r| r.session_id.clone()),
                        last_run_at: db_row.as_ref().and_then(|r| r.last_run_at),
                        next_run_at,
                        events: def.events,
                        emits: def.emits,
                        items,
                        recent_runs: runs,
                    });
                }
                RoutineScan::Invalid {
                    id,
                    dir,
                    kind,
                    error,
                } => {
                    let runs = self.store.routine_runs(&id).unwrap_or_default();
                    let items = self.store.list_routine_items(&id, false).unwrap_or_default();
                    out.push(RoutineListEntry {
                        id: id.clone(),
                        dir,
                        name: id,
                        description: String::new(),
                        kind,
                        schedule: None,
                        interval_sec: None,
                        timeout_sec: None,
                        cwd: None,
                        enabled: false,
                        valid: false,
                        error: Some(error),
                        status: "invalid".into(),
                        reason: None,
                        session_id: None,
                        last_run_at: None,
                        next_run_at: None,
                        events: Vec::new(),
                        emits: Vec::new(),
                        items,
                        recent_runs: runs,
                    });
                }
            }
        }
        out
    }

    pub async fn run_routine(
        self: &Arc<Self>,
        id: &str,
        manual: bool,
        slot_ms: Option<i64>,
        trigger: &str,
    ) -> RunRoutineResult {
        let scans = scan_routines(&self.routines_dir());
        let def = match scans.into_iter().find_map(|s| match s {
            RoutineScan::Valid(d) if d.id == id => Some(d),
            _ => None,
        }) {
            Some(d) => d,
            None => {
                return RunRoutineResult {
                    ok: false,
                    session_id: None,
                    session_ids: Vec::new(),
                    logs: Vec::new(),
                    emitted_events: Vec::new(),
                    error: Some(format!("routine `{id}` not found or invalid")),
                };
            }
        };

        // Prevent overlapping runs of the same routine
        {
            let mut running = self.running_routines.lock().await;
            if !running.insert(def.id.clone()) {
                return RunRoutineResult {
                    ok: false,
                    session_id: None,
                    session_ids: Vec::new(),
                    logs: Vec::new(),
                    emitted_events: Vec::new(),
                    error: Some(format!("routine `{id}` is already running")),
                };
            }
        }
        let result = match def.kind {
            RoutineKind::Markdown => self.run_markdown_routine(&def, manual, slot_ms, trigger).await,
            RoutineKind::Script => self.run_script_routine_inner(&def, manual, slot_ms, trigger).await,
        };
        self.running_routines.lock().await.remove(&def.id);
        result
    }

    async fn run_markdown_routine(
        &self,
        def: &RoutineDef,
        manual: bool,
        slot_ms: Option<i64>,
        trigger: &str,
    ) -> RunRoutineResult {
        let now = now_ms();
        let slot = slot_ms.unwrap_or(now);
        let cfg = self.config.read().await.clone();
        let db_row = self.store.upsert_routine(&def.id, &def.dir, &def.name, now).ok();

        let reuse_sid = if cfg.routines.session == "reuse" {
            db_row.as_ref().and_then(|r| r.session_id.clone())
        } else {
            None
        };
        let sid = reuse_sid.unwrap_or_else(|| Uuid::new_v4().to_string());

        let slot_label = if manual {
            format!(
                "a manual run requested at {}",
                Local
                    .timestamp_millis_opt(now)
                    .single()
                    .map(|d| d.format("%Y-%m-%d %H:%M").to_string())
                    .unwrap_or_default()
            )
        } else {
            Local
                .timestamp_millis_opt(slot)
                .single()
                .map(|d| d.format("%Y-%m-%d %H:%M").to_string())
                .unwrap_or_else(|| slot.to_string())
        };
        let prompt = render_routine_prompt(&cfg.routines.prompt_template, def, &slot_label);

        let model = def.model.clone().or_else(|| {
            if cfg.routines.model == "default" {
                None
            } else {
                Some(cfg.routines.model.clone())
            }
        });
        let effort = def.effort.clone().or_else(|| {
            if cfg.routines.effort == "default" {
                None
            } else {
                Some(cfg.routines.effort.clone())
            }
        });

        let created = self
            .agents
            .create_session(
                Some(sid.clone()),
                AgentKind::Claude,
                def.cwd.clone(),
                Some(format!("routine: {}", def.name)),
                agent_pref(&cfg.routines.agent_mode),
                model,
                effort,
                None,
                None,
                false,
            )
            .await;

        match created {
            Ok(_) => {
                let _ = self
                    .agents
                    .send_prompt(&sid, prompt, Vec::new(), Vec::new(), PromptSource::Routine)
                    .await;
                let _ = self.store.update_routine_run_state(
                    &def.id,
                    "started",
                    None,
                    Some(&sid),
                    if manual { None } else { Some(slot) },
                    now,
                );
                let _ = self.store.record_routine_run(
                    &def.id,
                    slot,
                    manual,
                    trigger,
                    Some(&sid),
                    std::slice::from_ref(&sid),
                    now,
                    "started",
                    None,
                    &[],
                );
                let _ = self.events.send(DaemonEvent::RoutinesChanged);
                RunRoutineResult {
                    ok: true,
                    session_id: Some(sid.clone()),
                    session_ids: vec![sid],
                    logs: Vec::new(),
                    emitted_events: Vec::new(),
                    error: None,
                }
            }
            Err(err) => {
                let msg = err.to_string();
                let _ = self.store.update_routine_run_state(
                    &def.id,
                    "spawn_failed",
                    Some(&msg),
                    None,
                    None,
                    now,
                );
                let _ = self.store.record_routine_run(
                    &def.id,
                    slot,
                    manual,
                    trigger,
                    None,
                    &[],
                    now,
                    "spawn_failed",
                    Some(&msg),
                    &[],
                );
                let _ = self.events.send(DaemonEvent::RoutinesChanged);
                RunRoutineResult {
                    ok: false,
                    session_id: None,
                    session_ids: Vec::new(),
                    logs: Vec::new(),
                    emitted_events: Vec::new(),
                    error: Some(msg),
                }
            }
        }
    }

    async fn run_script_routine_inner(
        self: &Arc<Self>,
        def: &RoutineDef,
        manual: bool,
        slot_ms: Option<i64>,
        trigger: &str,
    ) -> RunRoutineResult {
        let now = now_ms();
        let slot = slot_ms.unwrap_or(now);
        let _ = self.store.upsert_routine(&def.id, &def.dir, &def.name, now);
        let bun_cmd = self.config.read().await.routines.bun_command.clone();
        let host = Arc::new(EngineScriptHost {
            engine: Arc::clone(self),
        });
        let outcome = execute_script_routine(
            &self.sentinel_home,
            &bun_cmd,
            def,
            self.store.clone(),
            host,
            ScriptInvocation::Run {
                slot_ms: slot,
                manual,
                trigger: trigger.to_string(),
            },
        )
        .await;

        let primary_sid = outcome.session_ids.first().cloned();
        let status = if outcome.ok { "ok" } else { "failed" };
        let reason = outcome.error.clone().or_else(|| {
            if outcome.session_ids.is_empty() {
                None
            } else {
                Some(format!("{} session(s)", outcome.session_ids.len()))
            }
        });
        let _ = self.store.update_routine_run_state(
            &def.id,
            status,
            reason.as_deref(),
            primary_sid.as_deref(),
            if manual { None } else { Some(slot) },
            now,
        );
        let _ = self.store.record_routine_run(
            &def.id,
            slot,
            manual,
            trigger,
            primary_sid.as_deref(),
            &outcome.session_ids,
            now,
            status,
            reason.as_deref(),
            &outcome.logs,
        );
        let _ = self.events.send(DaemonEvent::RoutinesChanged);

        let emitted_names: Vec<String> = outcome
            .emitted_events
            .iter()
            .map(|e| e.event_type.clone())
            .collect();
        self.dispatch_emitted_events(outcome.emitted_events, 1).await;

        RunRoutineResult {
            ok: outcome.ok,
            session_id: primary_sid,
            session_ids: outcome.session_ids,
            logs: outcome.logs,
            emitted_events: emitted_names,
            error: outcome.error,
        }
    }

    pub async fn dispatch_event(
        self: &Arc<Self>,
        event_type: &str,
        source: &str,
        payload: serde_json::Value,
    ) {
        self.dispatch_event_with_depth(event_type, source, payload, 0)
            .await;
    }

    fn dispatch_event_with_depth<'a>(
        self: &'a Arc<Self>,
        event_type: &'a str,
        source: &'a str,
        payload: serde_json::Value,
        depth: usize,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + 'a>> {
        Box::pin(async move {
            if depth >= MAX_EVENT_DEPTH {
                warn!(
                    event = event_type,
                    source = source,
                    depth,
                    "skipping routine event dispatch: max recursion depth reached"
                );
                return;
            }
            let qualified = format!("{source}:{event_type}");
            let scans = scan_routines(&self.routines_dir());

            for scan in scans {
                let RoutineScan::Valid(def) = scan else {
                    continue;
                };
                if !def.enabled || def.kind != RoutineKind::Script {
                    continue;
                }
                // Never bounce a routine's own emitted event back into itself
                if source == def.id {
                    continue;
                }
                let subscribed = def
                    .events
                    .iter()
                    .any(|e| e == event_type || e == &qualified);
                if !subscribed {
                    continue;
                }

                let now = now_ms();
                let _ = self.store.upsert_routine(&def.id, &def.dir, &def.name, now);
                let bun_cmd = self.config.read().await.routines.bun_command.clone();
                let host = Arc::new(EngineScriptHost {
                    engine: Arc::clone(self),
                });
                let outcome = execute_script_routine(
                    &self.sentinel_home,
                    &bun_cmd,
                    &def,
                    self.store.clone(),
                    host,
                    ScriptInvocation::Event {
                        event_type: event_type.to_string(),
                        source: source.to_string(),
                        payload: payload.clone(),
                    },
                )
                .await;

                let primary_sid = outcome.session_ids.first().cloned();
                let status = if outcome.ok { "ok" } else { "failed" };
                let trigger = format!("event:{event_type}");
                let _ = self.store.update_routine_run_state(
                    &def.id,
                    status,
                    outcome.error.as_deref(),
                    primary_sid.as_deref(),
                    None,
                    now,
                );
                let _ = self.store.record_routine_run(
                    &def.id,
                    now,
                    false,
                    &trigger,
                    primary_sid.as_deref(),
                    &outcome.session_ids,
                    now,
                    status,
                    outcome.error.as_deref(),
                    &outcome.logs,
                );
                let _ = self.events.send(DaemonEvent::RoutinesChanged);

                if !outcome.emitted_events.is_empty() {
                    self.dispatch_emitted_events(outcome.emitted_events, depth + 1)
                        .await;
                }
            }
        })
    }

    async fn dispatch_emitted_events(
        self: &Arc<Self>,
        emitted: Vec<EmittedRoutineEvent>,
        depth: usize,
    ) {
        for ev in emitted {
            self.dispatch_event_with_depth(
                &ev.event_type,
                &ev.source_routine_id,
                ev.payload,
                depth,
            )
            .await;
        }
    }

    pub async fn tick_routines(self: &Arc<Self>) {
        let scans = scan_routines(&self.routines_dir());
        let now = now_ms();
        for scan in scans {
            let RoutineScan::Valid(def) = scan else {
                continue;
            };
            let Ok(row) = self.store.upsert_routine(&def.id, &def.dir, &def.name, now) else {
                continue;
            };
            if !def.enabled {
                continue;
            }
            if let Some(interval_sec) = def.interval_sec {
                let interval_ms = (interval_sec as i64) * 1000;
                let due = match row.last_attempt_at {
                    None => true,
                    Some(last) => now.saturating_sub(last) >= interval_ms,
                };
                if due {
                    info!(routine = %def.id, interval_sec, "triggering interval routine");
                    let _ = self.run_routine(&def.id, false, Some(now), "interval").await;
                }
            } else if let Some(ref cron) = def.cron {
                let Some(due_slot) = last_fire_today_ms(cron, now) else {
                    continue;
                };
                if due_slot < row.first_seen_at {
                    continue;
                }
                if row.last_slot_run.is_some_and(|last| last >= due_slot) {
                    continue;
                }
                info!(routine = %def.id, slot = due_slot, "triggering scheduled routine");
                let _ = self
                    .run_routine(&def.id, false, Some(due_slot), "cron")
                    .await;
            }
        }
    }

    // ---- Repos & Worktrees ----

    pub async fn repos_view(&self) -> RepoView {
        let roots = self.config.read().await.new_watch.repo_roots.clone();
        let prs: Vec<(String, String)> = self
            .store
            .list_prs()
            .unwrap_or_default()
            .into_iter()
            .map(|p| (p.pr.id, p.pr.cwd))
            .collect();
        let items: Vec<(String, String, Option<String>)> = self
            .store
            .list_all_routine_items(false)
            .unwrap_or_default()
            .into_iter()
            .map(|i| (i.item_key, i.cwd.unwrap_or_default(), i.pr_id))
            .collect();
        build_repo_view(&roots, &prs, &items).await
    }
}

fn compute_next_run_at(
    def: &RoutineDef,
    row: Option<&sentinel_core::db::RoutineDbRow>,
    now: i64,
) -> Option<i64> {
    if let Some(interval_sec) = def.interval_sec {
        let interval_ms = (interval_sec as i64) * 1000;
        return Some(match row.and_then(|r| r.last_attempt_at) {
            Some(last) => (last + interval_ms).max(now),
            None => now,
        });
    }
    def.cron.as_ref().and_then(|c| next_fire_ms(c, now))
}

struct EngineScriptHost {
    engine: Arc<SentinelEngine>,
}

#[async_trait]
impl ScriptHost for EngineScriptHost {
    async fn create_session(&self, req: ScriptCreateSession) -> Result<SessionSummary> {
        self.engine
            .agents
            .create_session(
                None,
                req.agent,
                req.cwd,
                req.title,
                req.mode,
                req.model,
                req.effort,
                None,
                None,
                false,
            )
            .await
    }

    async fn send_prompt(&self, session_id: &str, text: String) -> Result<()> {
        let _ = self
            .engine
            .agents
            .send_prompt(session_id, text, Vec::new(), Vec::new(), PromptSource::Routine)
            .await?;
        Ok(())
    }

    async fn get_session(&self, session_id: &str) -> Result<Option<SessionSummary>> {
        Ok(self
            .engine
            .agents
            .get_session(session_id)
            .await
            .map(|d| d.session))
    }

    async fn list_sessions(&self) -> Result<Vec<SessionSummary>> {
        Ok(self.engine.agents.list_sessions().await)
    }

    async fn watch_pr(&self, req: WatchPrRequest) -> Result<WatchPrResult> {
        let mut results = self.engine.watch_prs(req).await;
        results
            .pop()
            .ok_or_else(|| anyhow::anyhow!("watch_pr returned no result"))
    }

    async fn unwatch_pr(&self, pr_id: &str) -> Result<bool> {
        let removed = self.engine.store.delete_pr(pr_id)?;
        if removed {
            let _ = self.engine.events.send(DaemonEvent::PrsChanged);
        }
        Ok(removed)
    }

    async fn list_prs(&self) -> Result<Vec<PrListEntry>> {
        self.engine.store.list_prs()
    }

    async fn notify(
        &self,
        event: String,
        title: String,
        body: String,
        session_id: Option<String>,
        url: Option<String>,
        link: Option<String>,
    ) {
        if url.is_some() {
            let _ = self.engine.events.send(DaemonEvent::Notification {
                event,
                title,
                body,
                session_id,
                url,
                link,
            });
        } else {
            emit_notification(&self.engine.events, &event, title, body, session_id, link);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::AcpRuntimeManager;

    #[tokio::test]
    async fn routine_emitted_event_triggers_subscribed_routine() {
        let home =
            std::env::temp_dir().join(format!("sentinel-engine-ev-{}", uuid::Uuid::new_v4()));
        let routines_dir = home.join("routines");
        std::fs::create_dir_all(routines_dir.join("detector")).unwrap();
        std::fs::create_dir_all(routines_dir.join("responder")).unwrap();

        std::fs::write(
            routines_dir.join("detector/routine.toml"),
            r#"
name = "Incident Detector"
interval_sec = 60

[emits]
"incident.detected" = { description = "Triggered when a new alert fires" }
"#,
        )
        .unwrap();
        std::fs::write(
            routines_dir.join("detector/routine.ts"),
            r#"
export async function onRun(_ctx: any) {
  console.log("detecting");
  await sentinel.emit("incident.detected", { id: "INC-99", severity: "critical" });
}
"#,
        )
        .unwrap();

        std::fs::write(
            routines_dir.join("responder/routine.toml"),
            r#"
name = "Incident Responder"
events = ["incident.detected"]
"#,
        )
        .unwrap();
        std::fs::write(
            routines_dir.join("responder/routine.ts"),
            r#"
export async function onEvent(event: any, ctx: any) {
  console.log("received", event.type, event.payload.id);
  await ctx.kv.set("last_incident", event.payload.id);
  await ctx.items.upsert({
    key: event.payload.id,
    title: "Severity: " + event.payload.severity,
    status: "investigating",
  });
}
"#,
        )
        .unwrap();

        let store = Store::open_in_memory().unwrap();
        let config = Arc::new(RwLock::new(SentinelConfig::default()));
        let config_error = Arc::new(RwLock::new(None));
        let (events_tx, _) = broadcast::channel(64);
        let agents: Arc<dyn AgentRuntime> = Arc::new(AcpRuntimeManager::new(
            store.clone(),
            Arc::clone(&config),
            events_tx.clone(),
        ));
        let engine = Arc::new(SentinelEngine::new(
            home.clone(),
            store.clone(),
            config,
            config_error,
            agents,
            events_tx,
        ));

        let res = engine.run_routine("detector", true, None, "manual").await;
        assert!(res.ok, "detector failed: {:?}", res.error);
        assert_eq!(res.emitted_events, vec!["incident.detected"]);

        // Responder should have been invoked via onEvent and persisted KV + item + run logs!
        assert_eq!(
            store.kv_get("responder", "last_incident").unwrap(),
            Some(serde_json::json!("INC-99"))
        );
        let item = store
            .get_routine_item("responder", "INC-99")
            .unwrap()
            .expect("responder recorded item");
        assert_eq!(item.status, "investigating");
        let runs = store.routine_runs("responder").unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].trigger, "event:incident.detected");
        assert!(runs[0].logs.iter().any(|l| l.contains("INC-99")));

        let _ = std::fs::remove_dir_all(&home);
    }
}
