use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::Result;
use chrono::{Local, TimeZone};
use sentinel_core::config::{SentinelConfig, load_or_create_config, save_config};
use sentinel_core::db::Store;
use sentinel_core::evaluator::{
    ClaudeEvaluator, EvalInput, EvaluatorProvider, FixGroup, render_fix_prompt,
    render_ticket_prompt,
};
use sentinel_core::github::{
    FilterOptions, GhCli, human_items, new_items, normalize_activity, resolved_inline_ids,
};
use sentinel_core::jira::{AcliJira, keys_jql, ticket_jql};
use sentinel_core::pr_ref::parse_pr_ref;
use sentinel_core::routines::{
    RoutineScan, last_fire_today_ms, next_fire_ms, render_routine_prompt, scan_routines,
};
use sentinel_core::worktrees::{build_repo_view, expand_home};
use sentinel_protocol::{
    ActivityItem, AgentKind, DaemonEvent, ItemKind, JiraStatusInfo, MyPr, PromptSource,
    RefreshResult, RepoView, RoutineListEntry, RoutinesStatusInfo, RunRoutineResult, SessionStatus,
    WatchPrRequest, WatchPrResult,
};
use tokio::sync::{Mutex, RwLock, broadcast};
use tracing::{info, warn};
use uuid::Uuid;

use crate::traits::AgentRuntime;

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
    next_jira_poll_ms: Option<i64>,
    last_jira_error: Option<String>,
}

/// Unified Sentinel v2 domain engine: PR watcher, Evaluator, Jira poller, Routines scheduler,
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

    /// Starts the background PR, Jira, and Routines schedulers.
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

        // Jira poll loop
        let jira_engine = Arc::clone(self);
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(5)).await;
            loop {
                let (enabled, interval) = {
                    let c = jira_engine.config.read().await;
                    (c.jira.enabled, c.jira.poll_interval_sec.max(60))
                };
                if enabled {
                    let _ = jira_engine.poll_jira().await;
                    jira_engine.bookkeeping.write().await.next_jira_poll_ms =
                        Some(now_ms() + (interval as i64) * 1000);
                } else {
                    jira_engine.bookkeeping.write().await.next_jira_poll_ms = None;
                }
                tokio::time::sleep(std::time::Duration::from_secs(interval)).await;
            }
        });

        // Routines tick loop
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
    }

    pub async fn status_extras(&self) -> (Option<i64>, bool, JiraStatusInfo, RoutinesStatusInfo) {
        let cfg = self.config.read().await.clone();
        let bk = self.bookkeeping.read().await;
        let tickets_count = self.store.list_tickets(false).map(|v| v.len()).unwrap_or(0);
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
                RoutineScan::Valid(d) if d.enabled => next_fire_ms(&d.cron, now),
                _ => None,
            })
            .min();

        let jira = JiraStatusInfo {
            enabled: cfg.jira.enabled,
            label: cfg.jira.label,
            poll_interval_sec: cfg.jira.poll_interval_sec,
            next_poll_at: bk.next_jira_poll_ms,
            tickets: tickets_count,
            error: bk.last_jira_error.clone(),
        };
        let routines = RoutinesStatusInfo {
            enabled: cfg.routines.enabled,
            dir: routines_dir.display().to_string(),
            total: scans.len(),
            invalid,
            next_run_at,
        };
        (bk.next_pr_poll_ms, bk.in_progress, jira, routines)
    }

    // ---- PR Watching & Polling ----

    pub async fn watch_prs(&self, req: WatchPrRequest) -> Vec<WatchPrResult> {
        let _guard = self.poll_lock.lock().await;
        let mut results = Vec::new();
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

            // If this session originated from a Jira ticket, link PR and transition to reviewStatus.
            if let Ok(Some(ticket)) = self.store.ticket_for_session(&sid)
                && ticket.pr_id.is_none()
            {
                let _ = self.store.set_ticket_pr(&ticket.key, &pr_id);
                let cfg = self.config.read().await.clone();
                if !cfg.jira.review_status.is_empty() {
                    let jira = AcliJira::new(cfg.jira.command.clone());
                    match jira.transition(&ticket.key, &cfg.jira.review_status).await {
                        Ok(()) => {
                            let _ = self.store.set_ticket_status(
                                &ticket.key,
                                "in_review",
                                Some(&format!("PR {pr_id} handed off")),
                            );
                        }
                        Err(err) => {
                            let _ = self.store.set_ticket_status(
                                &ticket.key,
                                "transition_failed",
                                Some(&err.to_string()),
                            );
                        }
                    }
                    let _ = self.events.send(DaemonEvent::TicketsChanged);
                }
            }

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
                    .send_prompt(&sid, intro, Vec::new(), PromptSource::PrHandoff)
                    .await;
                let _ = self
                    .store
                    .add_pr_event(&pr_id, "session_started", None, now_ms());
            }

            results.push(WatchPrResult {
                input,
                ok: true,
                pr_id: Some(pr_id),
                session_id: Some(sid),
                error: None,
            });
        }

        let _ = self.events.send(DaemonEvent::PrsChanged);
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

    pub async fn check_pr(&self, pr_filter: Option<&str>) -> Result<Vec<String>> {
        let _guard = self.poll_lock.lock().await;
        if let Some(raw) = pr_filter {
            let pr_id = parse_pr_ref(raw, "github.com")
                .map(|r| r.id())
                .unwrap_or_else(|_| raw.to_string());
            self.check_single_pr_locked(&pr_id).await?;
            self.deliver_pending_locked().await;
            let _ = self.events.send(DaemonEvent::PrsChanged);
            return Ok(vec![pr_id]);
        }
        drop(_guard);
        self.poll_all_prs().await
    }

    pub async fn manual_refresh(&self) -> RefreshResult {
        let now = now_ms();
        {
            let bk = self.bookkeeping.read().await;
            if bk.in_progress {
                return RefreshResult {
                    accepted: false,
                    error: Some("Poll already in progress".into()),
                    retry_after_sec: None,
                    checked: Vec::new(),
                    tickets: Vec::new(),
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
                        tickets: Vec::new(),
                        next_poll_at: bk.next_pr_poll_ms,
                    };
                }
            }
        }
        self.bookkeeping.write().await.last_manual_refresh_ms = Some(now);
        let checked = self.poll_all_prs().await.unwrap_or_default();
        let tickets = if self.config.read().await.jira.enabled {
            self.poll_jira().await.unwrap_or_default()
        } else {
            Vec::new()
        };
        let next = self.bookkeeping.read().await.next_pr_poll_ms;
        RefreshResult {
            accepted: true,
            error: None,
            retry_after_sec: None,
            checked,
            tickets,
            next_poll_at: next,
        }
    }

    pub async fn poll_all_prs(&self) -> Result<Vec<String>> {
        let _guard = self.poll_lock.lock().await;
        self.bookkeeping.write().await.in_progress = true;
        let prs = self.store.list_prs()?;
        let mut checked = Vec::new();
        for entry in prs {
            let _ = self.check_single_pr_locked(&entry.pr.id).await;
            checked.push(entry.pr.id);
        }
        self.deliver_pending_locked().await;
        self.bookkeeping.write().await.in_progress = false;
        let _ = self.events.send(DaemonEvent::PrsChanged);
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

    async fn check_single_pr_locked(&self, pr_id: &str) -> Result<()> {
        let Some(pr) = self.store.get_pr(pr_id)? else {
            return Ok(());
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
                return Ok(());
            }
        };

        // Closed / merged cleanup + Jira ticket transition
        if activity.view.state == "CLOSED" || activity.view.state == "MERGED" {
            let merged = activity.view.state == "MERGED";
            if let Ok(Some(ticket)) = self.store.ticket_for_session(&pr.session_id)
                && ticket.pr_id.as_deref() == Some(pr_id)
            {
                let cfg = self.config.read().await.clone();
                let target = if merged {
                    &cfg.jira.merged_status
                } else {
                    &cfg.jira.closed_status
                };
                if !target.is_empty() {
                    let jira = AcliJira::new(cfg.jira.command.clone());
                    let _ = jira.transition(&ticket.key, target).await;
                }
                let _ = self.store.set_ticket_status(
                    &ticket.key,
                    if merged { "done" } else { "started" },
                    Some(&format!("PR {}", activity.view.state.to_lowercase())),
                );
                let _ = self.events.send(DaemonEvent::TicketsChanged);
            }
            let _ = self.store.delete_pr(pr_id);
            return Ok(());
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
            return Ok(());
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
            let evaluator = ClaudeEvaluator {
                command: cfg.agents.claude.command.clone(),
                model: cfg.evaluator.model.clone(),
                max_budget_usd: cfg.evaluator.max_budget_usd,
                eval_cwd: self.sentinel_home.join("eval"),
            };
            let eval_input = EvalInput {
                pr_url: pr.url.clone(),
                title: activity.view.title.clone(),
                body: activity.view.body.clone(),
                items: to_eval.clone(),
            };
            match evaluator.evaluate(&eval_input).await {
                Ok(verdict) => {
                    if let Some(cost) = verdict.cost_usd {
                        let _ = self.store.add_eval_cost(pr_id, &pr.session_id, cost);
                    }
                    let _ = self.store.add_pr_event(
                        pr_id,
                        "evaluated",
                        Some(serde_json::json!({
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
                    return Ok(());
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
        Ok(())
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
                .send_prompt(&sid, prompt, Vec::new(), PromptSource::PrFix)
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

    // ---- Jira Polling ----

    pub async fn poll_jira(&self) -> Result<Vec<String>> {
        let _guard = self.poll_lock.lock().await;
        let cfg = self.config.read().await.clone();
        if !cfg.jira.enabled {
            return Ok(Vec::new());
        }
        let jira = AcliJira::new(cfg.jira.command.clone());
        let jql = ticket_jql(&cfg.jira.label, &cfg.jira.statuses);

        let tickets = match jira.search(&jql).await {
            Ok(t) => {
                self.bookkeeping.write().await.last_jira_error = None;
                t
            }
            Err(err) => {
                self.bookkeeping.write().await.last_jira_error = Some(err.to_string());
                return Err(err);
            }
        };

        let mut keys = Vec::new();
        let now = now_ms();
        let returned_keys: HashSet<String> = tickets.iter().map(|t| t.key.clone()).collect();

        for t in tickets {
            keys.push(t.key.clone());
            if self.store.get_ticket(&t.key)?.is_some() {
                continue;
            }
            let sid = Uuid::new_v4().to_string();
            let cwd = expand_home(&cfg.jira.cwd);
            let model = if cfg.jira.model == "default" {
                None
            } else {
                Some(cfg.jira.model.clone())
            };
            let effort = if cfg.jira.effort == "default" {
                None
            } else {
                Some(cfg.jira.effort.clone())
            };

            self.store.insert_ticket(
                &t.key,
                &t.url,
                &t.summary,
                &sid,
                &cwd,
                AgentKind::Claude,
                model.as_deref(),
                effort.as_deref(),
                now,
            )?;

            let prompt = render_ticket_prompt(
                &cfg.jira.prompt_template,
                &t.key,
                &t.url,
                &t.summary,
                &t.description,
                &cwd,
                &cfg.jira.mode,
                &sid,
            );
            match self
                .agents
                .create_session(
                    Some(sid.clone()),
                    AgentKind::Claude,
                    cwd,
                    Some(format!("{}: {}", t.key, t.summary)),
                    agent_pref(&cfg.jira.agent_mode),
                    model,
                    effort,
                    None,
                    None,
                    false,
                )
                .await
            {
                Ok(_) => {
                    let _ = self
                        .agents
                        .send_prompt(&sid, prompt, Vec::new(), PromptSource::Ticket)
                        .await;
                    if !cfg.jira.transition_to.is_empty()
                        && !t.status.eq_ignore_ascii_case(&cfg.jira.transition_to)
                    {
                        match jira.transition(&t.key, &cfg.jira.transition_to).await {
                            Ok(()) => {
                                let _ = self.store.set_ticket_status(&t.key, "started", None);
                            }
                            Err(err) => {
                                let _ = self.store.set_ticket_status(
                                    &t.key,
                                    "transition_failed",
                                    Some(&err.to_string()),
                                );
                            }
                        }
                    } else {
                        let _ = self.store.set_ticket_status(&t.key, "started", None);
                    }
                }
                Err(err) => {
                    let _ = self.store.set_ticket_status(
                        &t.key,
                        "spawn_failed",
                        Some(&err.to_string()),
                    );
                }
            }
        }

        // Check tracked non-done tickets not in the search for final statuses
        let tracked = self.store.list_tickets(true)?;
        let missing: Vec<String> = tracked
            .iter()
            .filter(|t| t.last_status != "done" && !returned_keys.contains(&t.key))
            .map(|t| t.key.clone())
            .collect();
        if !missing.is_empty()
            && let Ok(found) = jira.search(&keys_jql(&missing)).await
        {
            for t in found {
                let is_final = cfg
                    .jira
                    .final_statuses
                    .iter()
                    .any(|f| f.eq_ignore_ascii_case(&t.status));
                if is_final {
                    let _ = self.store.set_ticket_status(
                        &t.key,
                        "done",
                        Some(&format!("Jira status: {}", t.status)),
                    );
                    if let Some(row) = tracked.iter().find(|r| r.key == t.key)
                        && let Some(ref pr_id) = row.pr_id
                    {
                        let _ = self.store.delete_pr(pr_id);
                    }
                }
            }
        }

        let _ = self.events.send(DaemonEvent::TicketsChanged);
        Ok(keys)
    }

    // ---- Routines ----

    pub async fn list_routines(&self) -> Vec<RoutineListEntry> {
        let scans = scan_routines(&self.routines_dir());
        let now = now_ms();
        let mut out = Vec::new();
        for scan in scans {
            match scan {
                RoutineScan::Valid(def) => {
                    let db_row = self.store.upsert_routine(&def.id, &def.dir, &def.name, now).ok();
                    let runs = self.store.routine_runs(&def.id).unwrap_or_default();
                    let status = if !def.enabled {
                        "disabled".to_string()
                    } else {
                        db_row
                            .as_ref()
                            .map(|r| r.last_status.clone())
                            .unwrap_or_else(|| "waiting".into())
                    };
                    out.push(RoutineListEntry {
                        id: def.id,
                        dir: def.dir,
                        name: def.name,
                        description: def.description,
                        schedule: Some(def.schedule),
                        cwd: Some(def.cwd),
                        enabled: def.enabled,
                        valid: true,
                        error: None,
                        status,
                        reason: db_row.as_ref().and_then(|r| r.last_reason.clone()),
                        session_id: db_row.as_ref().and_then(|r| r.session_id.clone()),
                        last_run_at: db_row.as_ref().and_then(|r| r.last_run_at),
                        next_run_at: if def.enabled {
                            next_fire_ms(&def.cron, now)
                        } else {
                            None
                        },
                        recent_runs: runs,
                    });
                }
                RoutineScan::Invalid { id, dir, error } => {
                    let runs = self.store.routine_runs(&id).unwrap_or_default();
                    out.push(RoutineListEntry {
                        id: id.clone(),
                        dir,
                        name: id,
                        description: String::new(),
                        schedule: None,
                        cwd: None,
                        enabled: false,
                        valid: false,
                        error: Some(error),
                        status: "invalid".into(),
                        reason: None,
                        session_id: None,
                        last_run_at: None,
                        next_run_at: None,
                        recent_runs: runs,
                    });
                }
            }
        }
        out
    }

    pub async fn run_routine(&self, id: &str, manual: bool, slot_ms: Option<i64>) -> RunRoutineResult {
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
                    error: Some(format!("routine `{id}` not found or invalid")),
                };
            }
        };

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
        let prompt = render_routine_prompt(&cfg.routines.prompt_template, &def, &slot_label);

        let model = def.model.or_else(|| {
            if cfg.routines.model == "default" {
                None
            } else {
                Some(cfg.routines.model.clone())
            }
        });
        let effort = def.effort.or_else(|| {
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
                    .send_prompt(&sid, prompt, Vec::new(), PromptSource::Routine)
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
                    Some(&sid),
                    now,
                    "started",
                    None,
                );
                let _ = self.events.send(DaemonEvent::RoutinesChanged);
                RunRoutineResult {
                    ok: true,
                    session_id: Some(sid),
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
                    None,
                    now,
                    "spawn_failed",
                    Some(&msg),
                );
                let _ = self.events.send(DaemonEvent::RoutinesChanged);
                RunRoutineResult {
                    ok: false,
                    session_id: None,
                    error: Some(msg),
                }
            }
        }
    }

    pub async fn tick_routines(&self) {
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
            let Some(due_slot) = last_fire_today_ms(&def.cron, now) else {
                continue;
            };
            if due_slot < row.first_seen_at {
                continue;
            }
            if row.last_slot_run.is_some_and(|last| last >= due_slot) {
                continue;
            }
            info!(routine = %def.id, slot = due_slot, "triggering scheduled routine");
            let _ = self.run_routine(&def.id, false, Some(due_slot)).await;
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
        let tickets: Vec<(String, String, Option<String>)> = self
            .store
            .list_tickets(false)
            .unwrap_or_default()
            .into_iter()
            .map(|t| (t.key, t.cwd, t.pr_id))
            .collect();
        build_repo_view(&roots, &prs, &tickets).await
    }
}

/// A model, effort or mode setting, where `"default"` (or blank) leaves the agent's own.
fn agent_pref(value: &str) -> Option<String> {
    let v = value.trim();
    (!v.is_empty() && v != sentinel_core::config::AGENT_DEFAULT).then(|| v.to_string())
}
