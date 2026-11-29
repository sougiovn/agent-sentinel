use std::collections::HashSet;
use std::path::Path;
use std::sync::{Arc, Mutex};

use anyhow::{Context, Result};
use rusqlite::{Connection, OptionalExtension, params};
use sentinel_protocol::{
    ActivityItem, AgentKind, DraftRequest, HumanCommentRow, PendingApproval, PermissionMode,
    PrEventRow, PrListEntry, PrRow, RoutineRunRow, RuntimeKind, SessionStatus, SessionSummary,
    SessionUsage, TicketRow, TimelineItem,
};

pub const EVENTS_PER_PR: usize = 50;
pub const RUNS_PER_ROUTINE: usize = 20;

/// Migrations 1..=10 are byte-for-byte compatible with v1 (`src/core/db.ts`).
/// Migration 11 adds v2 columns/tables additively without breaking existing v1 rows.
const MIGRATIONS: &[&str] = &[
    // 1
    r#"
    CREATE TABLE prs (
      id TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      agent TEXT NOT NULL,
      session_id TEXT NOT NULL,
      cwd TEXT NOT NULL,
      registered_at INTEGER NOT NULL,
      last_checked_at INTEGER,
      last_status TEXT NOT NULL DEFAULT 'pending',
      last_reason TEXT
    );
    CREATE TABLE seen_items (
      pr_id TEXT NOT NULL REFERENCES prs(id) ON DELETE CASCADE,
      item_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      PRIMARY KEY (pr_id, item_id)
    );
    CREATE TABLE pending_items (
      pr_id TEXT NOT NULL REFERENCES prs(id) ON DELETE CASCADE,
      item_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      payload TEXT NOT NULL,
      reason TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (pr_id, item_id)
    );
    CREATE TABLE sessions (
      session_id TEXT PRIMARY KEY,
      agent TEXT NOT NULL,
      cwd TEXT NOT NULL,
      mux TEXT,
      pane_id TEXT,
      tab_id TEXT,
      state TEXT NOT NULL DEFAULT 'idle',
      paused INTEGER NOT NULL DEFAULT 0,
      agent_running INTEGER NOT NULL DEFAULT 0,
      busy_since INTEGER,
      last_signal_at INTEGER
    );
    CREATE TABLE events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pr_id TEXT NOT NULL REFERENCES prs(id) ON DELETE CASCADE,
      ts INTEGER NOT NULL,
      kind TEXT NOT NULL,
      detail TEXT
    );
    CREATE INDEX events_pr ON events(pr_id, id);
    "#,
    // 2
    r#"
    ALTER TABLE sessions ADD COLUMN model TEXT;
    ALTER TABLE sessions ADD COLUMN effort TEXT;
    ALTER TABLE sessions ADD COLUMN started INTEGER NOT NULL DEFAULT 1;
    "#,
    // 3
    r#"
    ALTER TABLE prs ADD COLUMN title TEXT;
    "#,
    // 4
    r#"
    CREATE TABLE tickets (
      key TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      summary TEXT,
      session_id TEXT NOT NULL,
      cwd TEXT NOT NULL,
      picked_at INTEGER NOT NULL,
      last_status TEXT NOT NULL,
      last_reason TEXT,
      dismissed INTEGER NOT NULL DEFAULT 0
    );
    "#,
    // 5
    r#"
    ALTER TABLE tickets ADD COLUMN pr_id TEXT;
    "#,
    // 6
    r#"
    CREATE TABLE human_comments (
      pr_id TEXT NOT NULL REFERENCES prs(id) ON DELETE CASCADE,
      item_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      author TEXT,
      body TEXT NOT NULL,
      url TEXT,
      path TEXT,
      line INTEGER,
      created_at TEXT,
      first_seen_at INTEGER NOT NULL,
      gh_resolved INTEGER NOT NULL DEFAULT 0,
      resolved_at INTEGER,
      delivered_at INTEGER,
      delivered_session TEXT,
      draft_requested_at INTEGER,
      draft_summary TEXT,
      draft_change TEXT,
      draft_reply TEXT,
      draft_at INTEGER,
      draft_by TEXT,
      PRIMARY KEY (pr_id, item_id)
    );
    "#,
    // 7
    r#"
    ALTER TABLE prs ADD COLUMN mergeable TEXT;
    ALTER TABLE prs ADD COLUMN base_ref TEXT;
    "#,
    // 8
    r#"
    ALTER TABLE sessions ADD COLUMN awaiting_ack_since INTEGER;
    ALTER TABLE sessions ADD COLUMN awaiting_ack TEXT;
    "#,
    // 9
    r#"
    ALTER TABLE prs ADD COLUMN eval_cost_usd REAL NOT NULL DEFAULT 0;
    ALTER TABLE prs ADD COLUMN eval_count INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE sessions ADD COLUMN eval_cost_usd REAL NOT NULL DEFAULT 0;
    ALTER TABLE sessions ADD COLUMN eval_count INTEGER NOT NULL DEFAULT 0;
    "#,
    // 10
    r#"
    CREATE TABLE routines (
      id TEXT PRIMARY KEY,
      dir TEXT NOT NULL,
      name TEXT NOT NULL,
      first_seen_at INTEGER NOT NULL,
      last_slot_run INTEGER,
      pending_slot INTEGER,
      last_attempt_at INTEGER,
      session_id TEXT,
      last_run_at INTEGER,
      last_status TEXT NOT NULL DEFAULT 'waiting',
      last_reason TEXT
    );
    CREATE TABLE routine_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      routine_id TEXT NOT NULL,
      slot INTEGER NOT NULL,
      manual INTEGER NOT NULL DEFAULT 0,
      session_id TEXT,
      started_at INTEGER NOT NULL,
      status TEXT NOT NULL,
      reason TEXT
    );
    CREATE INDEX routine_runs_routine ON routine_runs(routine_id, id);
    CREATE INDEX routine_runs_session ON routine_runs(session_id);
    "#,
    // 11 — Additive Agent Sentinel v2 extensions
    r#"
    ALTER TABLE sessions ADD COLUMN runtime_kind TEXT NOT NULL DEFAULT 'acp';
    ALTER TABLE sessions ADD COLUMN native_session_id TEXT;
    ALTER TABLE sessions ADD COLUMN permission_mode TEXT NOT NULL DEFAULT 'ask';
    ALTER TABLE sessions ADD COLUMN worktree_path TEXT;
    ALTER TABLE sessions ADD COLUMN worktree_branch TEXT;
    ALTER TABLE sessions ADD COLUMN title TEXT;
    ALTER TABLE sessions ADD COLUMN created_at INTEGER;
    ALTER TABLE sessions ADD COLUMN updated_at INTEGER;
    ALTER TABLE sessions ADD COLUMN manual INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE sessions ADD COLUMN last_error TEXT;

    CREATE TABLE acp_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      ts INTEGER NOT NULL,
      payload TEXT NOT NULL
    );
    CREATE INDEX acp_events_session ON acp_events(session_id, id);

    CREATE TABLE approvals (
      request_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      tool_call_id TEXT NOT NULL,
      title TEXT NOT NULL,
      raw_input TEXT,
      options_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      resolved_at INTEGER,
      resolved_option_id TEXT,
      cancelled INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX approvals_session ON approvals(session_id, resolved_at);

    CREATE TABLE terminals (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      cwd TEXT NOT NULL,
      title TEXT NOT NULL,
      cols INTEGER NOT NULL,
      rows INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    "#,
    // 12 — Web Push (VAPID) subscriptions for PWA clients
    r#"
    CREATE TABLE push_subscriptions (
      endpoint TEXT PRIMARY KEY,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      label TEXT,
      created_at INTEGER NOT NULL
    );
    "#,
    // 13 — ACP session context & token usage metadata
    r#"
    ALTER TABLE sessions ADD COLUMN usage_json TEXT;
    "#,
];

#[derive(Debug, Clone)]
pub struct PushSubscriptionRow {
    pub endpoint: String,
    pub p256dh: String,
    pub auth: String,
    pub label: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone)]
pub struct PendingItem {
    pub pr_id: String,
    pub item: ActivityItem,
    pub reason: Option<String>,
}

#[derive(Debug, Clone)]
pub struct RoutineDbRow {
    pub id: String,
    pub dir: String,
    pub name: String,
    pub first_seen_at: i64,
    pub last_slot_run: Option<i64>,
    pub pending_slot: Option<i64>,
    pub last_attempt_at: Option<i64>,
    pub session_id: Option<String>,
    pub last_run_at: Option<i64>,
    pub last_status: String,
    pub last_reason: Option<String>,
}

#[derive(Clone)]
pub struct Store {
    conn: Arc<Mutex<Connection>>,
}

impl Store {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(path)
            .with_context(|| format!("failed to open sqlite db {}", path.display()))?;
        Self::init(conn)
    }

    pub fn open_in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory()?;
        Self::init(conn)
    }

    fn init(mut conn: Connection) -> Result<Self> {
        conn.execute_batch(
            "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;",
        )?;
        migrate(&mut conn)?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    pub fn schema_version(&self) -> Result<usize> {
        let conn = self.conn.lock().unwrap();
        let v: Option<String> = conn
            .query_row(
                "SELECT value FROM meta WHERE key = 'schema_version'",
                [],
                |r| r.get(0),
            )
            .optional()?;
        Ok(v.and_then(|s| s.parse().ok()).unwrap_or(0))
    }

    // ---- Sessions (v1 + v2) ----

    #[allow(clippy::too_many_arguments)]
    pub fn upsert_session(
        &self,
        session_id: &str,
        agent: AgentKind,
        runtime_kind: RuntimeKind,
        cwd: &str,
        title: Option<&str>,
        permission_mode: PermissionMode,
        model: Option<&str>,
        effort: Option<&str>,
        worktree_path: Option<&str>,
        worktree_branch: Option<&str>,
        manual: bool,
        now_ms: i64,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            r#"
            INSERT INTO sessions (
              session_id, agent, cwd, state, paused, agent_running, started,
              model, effort, runtime_kind, permission_mode, worktree_path, worktree_branch,
              title, created_at, updated_at, manual
            ) VALUES (?1, ?2, ?3, 'idle', 0, 0, 1, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11, ?12)
            ON CONFLICT(session_id) DO UPDATE SET
              agent = excluded.agent,
              cwd = excluded.cwd,
              model = COALESCE(excluded.model, sessions.model),
              effort = COALESCE(excluded.effort, sessions.effort),
              runtime_kind = excluded.runtime_kind,
              permission_mode = excluded.permission_mode,
              worktree_path = COALESCE(excluded.worktree_path, sessions.worktree_path),
              worktree_branch = COALESCE(excluded.worktree_branch, sessions.worktree_branch),
              title = COALESCE(excluded.title, sessions.title),
              updated_at = excluded.updated_at,
              manual = MAX(sessions.manual, excluded.manual)
            "#,
            params![
                session_id,
                agent.as_str(),
                cwd,
                model,
                effort,
                runtime_kind.as_str(),
                permission_mode.as_str(),
                worktree_path,
                worktree_branch,
                title,
                now_ms,
                if manual { 1 } else { 0 },
            ],
        )?;
        Ok(())
    }

    pub fn set_session_permission_mode(
        &self,
        session_id: &str,
        mode: PermissionMode,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE sessions SET permission_mode = ?2 WHERE session_id = ?1",
            params![session_id, mode.as_str()],
        )?;
        Ok(())
    }

    pub fn clear_session_worktree(&self, session_id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE sessions SET worktree_path = NULL, worktree_branch = NULL WHERE session_id = ?1",
            params![session_id],
        )?;
        Ok(())
    }

    pub fn update_session_runtime_state(
        &self,
        session_id: &str,
        state: &str,
        agent_running: bool,
        native_session_id: Option<&str>,
        last_error: Option<&str>,
        now_ms: i64,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            r#"
            UPDATE sessions
            SET state = ?2,
                agent_running = ?3,
                native_session_id = COALESCE(?4, native_session_id),
                last_error = ?5,
                updated_at = ?6,
                last_signal_at = ?6
            WHERE session_id = ?1
            "#,
            params![
                session_id,
                state,
                if agent_running { 1 } else { 0 },
                native_session_id,
                last_error,
                now_ms,
            ],
        )?;
        Ok(())
    }

    pub fn set_session_paused(&self, session_id: &str, paused: bool) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE sessions SET paused = ?2 WHERE session_id = ?1",
            params![session_id, if paused { 1 } else { 0 }],
        )?;
        Ok(())
    }

    pub fn update_session_usage(
        &self,
        session_id: &str,
        usage: &SessionUsage,
        now_ms: i64,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let payload = serde_json::to_string(usage)?;
        conn.execute(
            "UPDATE sessions SET usage_json = ?2, updated_at = ?3 WHERE session_id = ?1",
            params![session_id, payload, now_ms],
        )?;
        Ok(())
    }

    pub fn update_session_model_and_effort(
        &self,
        session_id: &str,
        model: Option<&str>,
        effort: Option<&str>,
        now_ms: i64,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE sessions SET model = COALESCE(?2, model), effort = COALESCE(?3, effort), updated_at = ?4 WHERE session_id = ?1",
            params![session_id, model, effort, now_ms],
        )?;
        Ok(())
    }

    pub fn delete_session(&self, session_id: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM acp_events WHERE session_id = ?1", params![session_id])?;
        conn.execute("DELETE FROM approvals WHERE session_id = ?1", params![session_id])?;
        let n = conn.execute("DELETE FROM sessions WHERE session_id = ?1", params![session_id])?;
        Ok(n > 0)
    }

    pub fn list_sessions(&self) -> Result<Vec<SessionSummary>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            r#"
            SELECT
              s.session_id, s.agent, s.runtime_kind, s.cwd, s.title, s.state,
              s.paused, s.permission_mode, s.model, s.effort, s.native_session_id,
              s.worktree_path, s.worktree_branch,
              s.eval_cost_usd, s.eval_count, s.created_at, s.updated_at, s.last_error,
              (SELECT COUNT(*) FROM approvals a WHERE a.session_id = s.session_id AND a.resolved_at IS NULL),
              s.usage_json
            FROM sessions s
            ORDER BY COALESCE(s.updated_at, s.created_at, 0) DESC, s.session_id ASC
            "#,
        )?;
        let rows = stmt.query_map([], map_session_summary)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn get_session(&self, session_id: &str) -> Result<Option<SessionSummary>> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            r#"
            SELECT
              s.session_id, s.agent, s.runtime_kind, s.cwd, s.title, s.state,
              s.paused, s.permission_mode, s.model, s.effort, s.native_session_id,
              s.worktree_path, s.worktree_branch,
              s.eval_cost_usd, s.eval_count, s.created_at, s.updated_at, s.last_error,
              (SELECT COUNT(*) FROM approvals a WHERE a.session_id = s.session_id AND a.resolved_at IS NULL),
              s.usage_json
            FROM sessions s
            WHERE s.session_id = ?1
            "#,
            params![session_id],
            map_session_summary,
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn append_acp_event(&self, session_id: &str, item: &TimelineItem, ts_ms: i64) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let payload = serde_json::to_string(item)?;
        conn.execute(
            "INSERT INTO acp_events (session_id, ts, payload) VALUES (?1, ?2, ?3)",
            params![session_id, ts_ms, payload],
        )?;
        Ok(())
    }

    pub fn replace_acp_timeline(&self, session_id: &str, timeline: &[TimelineItem]) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM acp_events WHERE session_id = ?1", params![session_id])?;
        for item in timeline {
            let payload = serde_json::to_string(item)?;
            let ts = match item {
                TimelineItem::UserMessage { ts_ms, .. }
                | TimelineItem::AgentMessage { ts_ms, .. }
                | TimelineItem::AgentThought { ts_ms, .. }
                | TimelineItem::ToolCall { ts_ms, .. }
                | TimelineItem::PermissionRequest { ts_ms, .. }
                | TimelineItem::TurnFinished { ts_ms, .. }
                | TimelineItem::Error { ts_ms, .. } => *ts_ms,
            };
            tx.execute(
                "INSERT INTO acp_events (session_id, ts, payload) VALUES (?1, ?2, ?3)",
                params![session_id, ts, payload],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn load_acp_timeline(&self, session_id: &str) -> Result<Vec<TimelineItem>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt =
            conn.prepare("SELECT payload FROM acp_events WHERE session_id = ?1 ORDER BY id ASC")?;
        let rows = stmt.query_map(params![session_id], |r| r.get::<_, String>(0))?;
        let mut out = Vec::new();
        for raw in rows {
            if let Ok(item) = serde_json::from_str::<TimelineItem>(&raw?) {
                out.push(item);
            }
        }
        Ok(out)
    }

    pub fn save_approval(&self, approval: &PendingApproval) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            r#"
            INSERT OR REPLACE INTO approvals
              (request_id, session_id, tool_call_id, title, raw_input, options_json, created_at)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
            "#,
            params![
                approval.request_id,
                approval.session_id,
                approval.tool_call_id,
                approval.title,
                approval.raw_input.as_ref().map(|v| v.to_string()),
                serde_json::to_string(&approval.options)?,
                approval.created_at_ms,
            ],
        )?;
        Ok(())
    }

    pub fn mark_approval_resolved(
        &self,
        request_id: &str,
        option_id: Option<&str>,
        now_ms: i64,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            r#"
            UPDATE approvals
            SET resolved_at = ?2, resolved_option_id = ?3, cancelled = ?4
            WHERE request_id = ?1
            "#,
            params![
                request_id,
                now_ms,
                option_id,
                if option_id.is_none() { 1 } else { 0 },
            ],
        )?;
        Ok(())
    }

    // ---- PRs ----

    #[allow(clippy::too_many_arguments)]
    pub fn upsert_pr(
        &self,
        id: &str,
        url: &str,
        agent: AgentKind,
        session_id: &str,
        cwd: &str,
        now_ms: i64,
        model: Option<&str>,
        effort: Option<&str>,
    ) -> Result<bool> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let existing: Option<String> = tx
            .query_row("SELECT id FROM prs WHERE id = ?1", params![id], |r| r.get(0))
            .optional()?;
        if existing.is_some() {
            tx.execute(
                "UPDATE prs SET agent = ?2, session_id = ?3, cwd = ?4 WHERE id = ?1",
                params![id, agent.as_str(), session_id, cwd],
            )?;
            tx.execute(
                "UPDATE pending_items SET session_id = ?2 WHERE pr_id = ?1",
                params![id, session_id],
            )?;
        } else {
            tx.execute(
                "INSERT INTO prs (id, url, agent, session_id, cwd, registered_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![id, url, agent.as_str(), session_id, cwd, now_ms],
            )?;
        }
        tx.execute(
            r#"
            INSERT INTO sessions (session_id, agent, cwd, model, effort, runtime_kind, created_at, updated_at)
            VALUES (?1, ?2, ?3, ?4, ?5, 'acp', ?6, ?6)
            ON CONFLICT(session_id) DO UPDATE SET
              agent = excluded.agent,
              cwd = excluded.cwd,
              model = COALESCE(excluded.model, sessions.model),
              effort = COALESCE(excluded.effort, sessions.effort),
              updated_at = excluded.updated_at
            "#,
            params![session_id, agent.as_str(), cwd, model, effort, now_ms],
        )?;
        prune_orphan_sessions(&tx)?;
        tx.commit()?;
        Ok(existing.is_none())
    }

    pub fn list_prs(&self) -> Result<Vec<PrListEntry>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            r#"
            SELECT
              p.id, p.url, p.agent, p.session_id, p.cwd, p.registered_at, p.last_checked_at,
              p.last_status, p.last_reason, p.title, p.mergeable, p.base_ref,
              p.eval_cost_usd, p.eval_count,
              (SELECT COUNT(*) FROM human_comments h
               WHERE h.pr_id = p.id AND h.gh_resolved = 0 AND h.resolved_at IS NULL),
              s.state, COALESCE(s.paused, 0)
            FROM prs p
            LEFT JOIN sessions s ON s.session_id = p.session_id
            ORDER BY p.registered_at ASC
            "#,
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(PrListEntry {
                pr: PrRow {
                    id: r.get(0)?,
                    url: r.get(1)?,
                    agent: r.get(2)?,
                    session_id: r.get(3)?,
                    cwd: r.get(4)?,
                    registered_at: r.get(5)?,
                    last_checked_at: r.get(6)?,
                    last_status: r.get(7)?,
                    last_reason: r.get(8)?,
                    title: r.get(9)?,
                    mergeable: r.get(10)?,
                    base_ref: r.get(11)?,
                    eval_cost_usd: r.get(12)?,
                    eval_count: r.get(13)?,
                },
                human_open: r.get(14)?,
                session_status: r.get(15)?,
                session_paused: r.get::<_, i64>(16)? != 0,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn get_pr(&self, id: &str) -> Result<Option<PrRow>> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            r#"
            SELECT id, url, agent, session_id, cwd, registered_at, last_checked_at,
                   last_status, last_reason, title, mergeable, base_ref, eval_cost_usd, eval_count
            FROM prs WHERE id = ?1
            "#,
            params![id],
            |r| {
                Ok(PrRow {
                    id: r.get(0)?,
                    url: r.get(1)?,
                    agent: r.get(2)?,
                    session_id: r.get(3)?,
                    cwd: r.get(4)?,
                    registered_at: r.get(5)?,
                    last_checked_at: r.get(6)?,
                    last_status: r.get(7)?,
                    last_reason: r.get(8)?,
                    title: r.get(9)?,
                    mergeable: r.get(10)?,
                    base_ref: r.get(11)?,
                    eval_cost_usd: r.get(12)?,
                    eval_count: r.get(13)?,
                })
            },
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn delete_pr(&self, id: &str) -> Result<bool> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let n = tx.execute("DELETE FROM prs WHERE id = ?1", params![id])?;
        prune_orphan_sessions(&tx)?;
        tx.commit()?;
        Ok(n > 0)
    }

    pub fn set_pr_meta(
        &self,
        id: &str,
        title: Option<&str>,
        mergeable: Option<&str>,
        base_ref: Option<&str>,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE prs SET title = COALESCE(?2, title), mergeable = COALESCE(?3, mergeable), base_ref = COALESCE(?4, base_ref) WHERE id = ?1",
            params![id, title, mergeable, base_ref],
        )?;
        Ok(())
    }

    pub fn set_pr_status(
        &self,
        id: &str,
        status: &str,
        reason: Option<&str>,
        checked_at: Option<i64>,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        if let Some(t) = checked_at {
            conn.execute(
                "UPDATE prs SET last_status = ?2, last_reason = ?3, last_checked_at = ?4 WHERE id = ?1",
                params![id, status, reason, t],
            )?;
        } else {
            conn.execute(
                "UPDATE prs SET last_status = ?2, last_reason = ?3 WHERE id = ?1",
                params![id, status, reason],
            )?;
        }
        Ok(())
    }

    pub fn add_eval_cost(&self, pr_id: &str, session_id: &str, cost_usd: f64) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE prs SET eval_cost_usd = eval_cost_usd + ?2, eval_count = eval_count + 1 WHERE id = ?1",
            params![pr_id, cost_usd],
        )?;
        conn.execute(
            "UPDATE sessions SET eval_cost_usd = eval_cost_usd + ?2, eval_count = eval_count + 1 WHERE session_id = ?1",
            params![session_id, cost_usd],
        )?;
        Ok(())
    }

    pub fn seen_ids(&self, pr_id: &str) -> Result<HashSet<String>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT item_id FROM seen_items WHERE pr_id = ?1")?;
        let rows = stmt.query_map(params![pr_id], |r| r.get::<_, String>(0))?;
        let mut set = HashSet::new();
        for row in rows {
            set.insert(row?);
        }
        Ok(set)
    }

    pub fn mark_seen(&self, pr_id: &str, items: &[ActivityItem]) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        for it in items {
            let kind = serde_json::to_value(&it.kind)?
                .as_str()
                .unwrap_or("comment")
                .to_string();
            tx.execute(
                "INSERT OR IGNORE INTO seen_items (pr_id, item_id, kind) VALUES (?1, ?2, ?3)",
                params![pr_id, it.id, kind],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn unmark_seen(&self, pr_id: &str, item_ids: &[String]) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        for id in item_ids {
            tx.execute(
                "DELETE FROM seen_items WHERE pr_id = ?1 AND item_id = ?2",
                params![pr_id, id],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn add_pending(
        &self,
        pr_id: &str,
        session_id: &str,
        items: &[ActivityItem],
        reason: Option<&str>,
        now_ms: i64,
    ) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        for it in items {
            tx.execute(
                r#"
                INSERT OR REPLACE INTO pending_items
                  (pr_id, item_id, session_id, payload, reason, created_at)
                VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                "#,
                params![
                    pr_id,
                    it.id,
                    session_id,
                    serde_json::to_string(it)?,
                    reason,
                    now_ms,
                ],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn pending_for_session(&self, session_id: &str) -> Result<Vec<PendingItem>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT pr_id, payload, reason FROM pending_items WHERE session_id = ?1 ORDER BY created_at, pr_id",
        )?;
        let rows = stmt.query_map(params![session_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        })?;
        let mut out = Vec::new();
        for row in rows {
            let (pr_id, payload, reason) = row?;
            let item: ActivityItem = serde_json::from_str(&payload)?;
            out.push(PendingItem { pr_id, item, reason });
        }
        Ok(out)
    }

    pub fn clear_pending(&self, session_id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute("DELETE FROM pending_items WHERE session_id = ?1", params![session_id])?;
        Ok(())
    }

    pub fn sessions_with_pending(&self) -> Result<Vec<String>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT DISTINCT session_id FROM pending_items")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    // ---- Human Comments & Drafts ----

    pub fn sync_human_comments(
        &self,
        pr_id: &str,
        items: &[ActivityItem],
        resolved_inline: &HashSet<String>,
        now_ms: i64,
    ) -> Result<Vec<String>> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let mut newly_added = Vec::new();
        for it in items {
            let existing: Option<String> = tx
                .query_row(
                    "SELECT item_id FROM human_comments WHERE pr_id = ?1 AND item_id = ?2",
                    params![pr_id, it.id],
                    |r| r.get(0),
                )
                .optional()?;
            let gh_res = if resolved_inline.contains(&it.id) { 1 } else { 0 };
            let kind = serde_json::to_value(&it.kind)?
                .as_str()
                .unwrap_or("comment")
                .to_string();
            if existing.is_none() {
                tx.execute(
                    r#"
                    INSERT INTO human_comments
                      (pr_id, item_id, kind, author, body, url, path, line, created_at, first_seen_at, gh_resolved)
                    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
                    "#,
                    params![
                        pr_id,
                        it.id,
                        kind,
                        it.author,
                        it.body.as_deref().unwrap_or(""),
                        it.url,
                        it.path,
                        it.line,
                        it.created_at,
                        now_ms,
                        gh_res,
                    ],
                )?;
                newly_added.push(it.id.clone());
            } else {
                tx.execute(
                    "UPDATE human_comments SET gh_resolved = ?3 WHERE pr_id = ?1 AND item_id = ?2",
                    params![pr_id, it.id, gh_res],
                )?;
            }
        }
        tx.commit()?;
        Ok(newly_added)
    }

    pub fn list_human_comments(&self, pr_id: &str) -> Result<Vec<HumanCommentRow>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            r#"
            SELECT pr_id, item_id, kind, author, body, url, path, line, created_at, first_seen_at,
                   gh_resolved, resolved_at, delivered_at, delivered_session, draft_requested_at,
                   draft_summary, draft_change, draft_reply, draft_at, draft_by
            FROM human_comments
            WHERE pr_id = ?1
            ORDER BY first_seen_at ASC
            "#,
        )?;
        let rows = stmt.query_map(params![pr_id], |r| {
            Ok(HumanCommentRow {
                pr_id: r.get(0)?,
                item_id: r.get(1)?,
                kind: r.get(2)?,
                author: r.get(3)?,
                body: r.get(4)?,
                url: r.get(5)?,
                path: r.get(6)?,
                line: r.get(7)?,
                created_at: r.get(8)?,
                first_seen_at: r.get(9)?,
                gh_resolved: r.get::<_, i64>(10)? != 0,
                resolved_at: r.get(11)?,
                delivered_at: r.get(12)?,
                delivered_session: r.get(13)?,
                draft_requested_at: r.get(14)?,
                draft_summary: r.get(15)?,
                draft_change: r.get(16)?,
                draft_reply: r.get(17)?,
                draft_at: r.get(18)?,
                draft_by: r.get(19)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn save_draft(&self, pr_id: &str, req: &DraftRequest, now_ms: i64) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute(
            r#"
            UPDATE human_comments
            SET draft_summary = COALESCE(?3, draft_summary),
                draft_change = COALESCE(?4, draft_change),
                draft_reply = COALESCE(?5, draft_reply),
                draft_by = COALESCE(?6, 'agent'),
                draft_at = ?7
            WHERE pr_id = ?1 AND item_id = ?2
            "#,
            params![
                pr_id,
                req.item,
                req.summary,
                req.change,
                req.reply,
                req.by,
                now_ms,
            ],
        )?;
        Ok(n > 0)
    }

    pub fn resolve_human_comment(
        &self,
        pr_id: &str,
        item_id: &str,
        resolved: bool,
        now_ms: i64,
    ) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let ts = if resolved { Some(now_ms) } else { None };
        let n = conn.execute(
            "UPDATE human_comments SET resolved_at = ?3 WHERE pr_id = ?1 AND item_id = ?2",
            params![pr_id, item_id, ts],
        )?;
        Ok(n > 0)
    }

    // ---- PR Events ----

    pub fn add_pr_event(
        &self,
        pr_id: &str,
        kind: &str,
        detail: Option<serde_json::Value>,
        now_ms: i64,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO events (pr_id, ts, kind, detail) VALUES (?1, ?2, ?3, ?4)",
            params![pr_id, now_ms, kind, detail.map(|v| v.to_string())],
        )?;
        conn.execute(
            &format!(
                "DELETE FROM events WHERE pr_id = ?1 AND id NOT IN (SELECT id FROM events WHERE pr_id = ?1 ORDER BY id DESC LIMIT {EVENTS_PER_PR})"
            ),
            params![pr_id],
        )?;
        Ok(())
    }

    pub fn pr_events(&self, pr_id: &str) -> Result<Vec<PrEventRow>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, pr_id, ts, kind, detail FROM events WHERE pr_id = ?1 ORDER BY id DESC",
        )?;
        let rows = stmt.query_map(params![pr_id], |r| {
            let detail_raw: Option<String> = r.get(4)?;
            let detail = detail_raw.and_then(|s| serde_json::from_str(&s).ok());
            Ok(PrEventRow {
                id: r.get(0)?,
                pr_id: r.get(1)?,
                ts: r.get(2)?,
                kind: r.get(3)?,
                detail,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    // ---- Jira Tickets ----

    pub fn get_ticket(&self, key: &str) -> Result<Option<TicketRow>> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT key, url, summary, session_id, cwd, picked_at, last_status, last_reason, dismissed, pr_id FROM tickets WHERE key = ?1",
            params![key],
            map_ticket,
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn list_tickets(&self, include_dismissed: bool) -> Result<Vec<TicketRow>> {
        let conn = self.conn.lock().unwrap();
        let sql = if include_dismissed {
            "SELECT key, url, summary, session_id, cwd, picked_at, last_status, last_reason, dismissed, pr_id FROM tickets ORDER BY picked_at ASC"
        } else {
            "SELECT key, url, summary, session_id, cwd, picked_at, last_status, last_reason, dismissed, pr_id FROM tickets WHERE dismissed = 0 ORDER BY picked_at ASC"
        };
        let mut stmt = conn.prepare(sql)?;
        let rows = stmt.query_map([], map_ticket)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn insert_ticket(
        &self,
        key: &str,
        url: &str,
        summary: &str,
        session_id: &str,
        cwd: &str,
        agent: AgentKind,
        model: Option<&str>,
        effort: Option<&str>,
        now_ms: i64,
    ) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute(
            r#"
            INSERT INTO tickets (key, url, summary, session_id, cwd, picked_at, last_status)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'queued')
            "#,
            params![key, url, summary, session_id, cwd, now_ms],
        )?;
        tx.execute(
            r#"
            INSERT INTO sessions (session_id, agent, cwd, model, effort, runtime_kind, title, created_at, updated_at)
            VALUES (?1, ?2, ?3, ?4, ?5, 'acp', ?6, ?7, ?7)
            ON CONFLICT(session_id) DO NOTHING
            "#,
            params![session_id, agent.as_str(), cwd, model, effort, format!("{key}: {summary}"), now_ms],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn set_ticket_status(&self, key: &str, status: &str, reason: Option<&str>) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE tickets SET last_status = ?2, last_reason = ?3 WHERE key = ?1",
            params![key, status, reason],
        )?;
        Ok(())
    }

    pub fn set_ticket_pr(&self, key: &str, pr_id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute("UPDATE tickets SET pr_id = ?2 WHERE key = ?1", params![key, pr_id])?;
        Ok(())
    }

    pub fn ticket_for_session(&self, session_id: &str) -> Result<Option<TicketRow>> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT key, url, summary, session_id, cwd, picked_at, last_status, last_reason, dismissed, pr_id FROM tickets WHERE session_id = ?1",
            params![session_id],
            map_ticket,
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn dismiss_ticket(&self, key: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute("UPDATE tickets SET dismissed = 1 WHERE key = ?1", params![key])?;
        Ok(n > 0)
    }

    // ---- Routines ----

    pub fn upsert_routine(&self, id: &str, dir: &str, name: &str, now_ms: i64) -> Result<RoutineDbRow> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            r#"
            INSERT INTO routines (id, dir, name, first_seen_at)
            VALUES (?1, ?2, ?3, ?4)
            ON CONFLICT(id) DO UPDATE SET dir = excluded.dir, name = excluded.name
            "#,
            params![id, dir, name, now_ms],
        )?;
        conn.query_row(
            "SELECT id, dir, name, first_seen_at, last_slot_run, pending_slot, last_attempt_at, session_id, last_run_at, last_status, last_reason FROM routines WHERE id = ?1",
            params![id],
            map_routine,
        )
        .map_err(Into::into)
    }

    pub fn get_routine(&self, id: &str) -> Result<Option<RoutineDbRow>> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT id, dir, name, first_seen_at, last_slot_run, pending_slot, last_attempt_at, session_id, last_run_at, last_status, last_reason FROM routines WHERE id = ?1",
            params![id],
            map_routine,
        )
        .optional()
        .map_err(Into::into)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn update_routine_run_state(
        &self,
        id: &str,
        status: &str,
        reason: Option<&str>,
        session_id: Option<&str>,
        slot_run: Option<i64>,
        now_ms: i64,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            r#"
            UPDATE routines
            SET last_status = ?2,
                last_reason = ?3,
                session_id = COALESCE(?4, session_id),
                last_slot_run = COALESCE(?5, last_slot_run),
                last_run_at = ?6,
                last_attempt_at = ?6
            WHERE id = ?1
            "#,
            params![id, status, reason, session_id, slot_run, now_ms],
        )?;
        Ok(())
    }

    pub fn record_routine_run(
        &self,
        routine_id: &str,
        slot: i64,
        manual: bool,
        session_id: Option<&str>,
        started_at: i64,
        status: &str,
        reason: Option<&str>,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            r#"
            INSERT INTO routine_runs (routine_id, slot, manual, session_id, started_at, status, reason)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
            "#,
            params![
                routine_id,
                slot,
                if manual { 1 } else { 0 },
                session_id,
                started_at,
                status,
                reason,
            ],
        )?;
        conn.execute(
            &format!(
                "DELETE FROM routine_runs WHERE routine_id = ?1 AND id NOT IN (SELECT id FROM routine_runs WHERE routine_id = ?1 ORDER BY id DESC LIMIT {RUNS_PER_ROUTINE})"
            ),
            params![routine_id],
        )?;
        Ok(())
    }

    pub fn routine_runs(&self, routine_id: &str) -> Result<Vec<RoutineRunRow>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, routine_id, slot, manual, session_id, started_at, status, reason FROM routine_runs WHERE routine_id = ?1 ORDER BY id DESC",
        )?;
        let rows = stmt.query_map(params![routine_id], |r| {
            Ok(RoutineRunRow {
                id: r.get(0)?,
                routine_id: r.get(1)?,
                slot: r.get(2)?,
                manual: r.get::<_, i64>(3)? != 0,
                session_id: r.get(4)?,
                started_at: r.get(5)?,
                status: r.get(6)?,
                reason: r.get(7)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }
}

fn migrate(conn: &mut Connection) -> Result<()> {
    conn.execute(
        "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
        [],
    )?;
    let current: Option<String> = conn
        .query_row(
            "SELECT value FROM meta WHERE key = 'schema_version'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    let mut version: usize = current.and_then(|s| s.parse().ok()).unwrap_or(0);
    while version < MIGRATIONS.len() {
        let tx = conn.transaction()?;
        tx.execute_batch(MIGRATIONS[version])
            .with_context(|| format!("failed applying sqlite migration {}", version + 1))?;
        version += 1;
        tx.execute(
            "INSERT INTO meta (key, value) VALUES ('schema_version', ?1) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![version.to_string()],
        )?;
        tx.commit()?;
    }
    Ok(())
}

fn prune_orphan_sessions(tx: &rusqlite::Transaction<'_>) -> Result<()> {
    tx.execute(
        r#"
        DELETE FROM sessions
        WHERE manual = 0
          AND session_id NOT IN (
            SELECT session_id FROM prs
            UNION SELECT session_id FROM tickets
            UNION SELECT session_id FROM routines WHERE session_id IS NOT NULL
          )
        "#,
        [],
    )?;
    Ok(())
}

fn map_session_summary(r: &rusqlite::Row<'_>) -> rusqlite::Result<SessionSummary> {
    let id: String = r.get(0)?;
    let agent_str: String = r.get(1)?;
    let runtime_str: String = r.get(2)?;
    let cwd: String = r.get(3)?;
    let title: Option<String> = r.get(4)?;
    let state_str: String = r.get(5)?;
    let paused: i64 = r.get(6)?;
    let perm_str: String = r.get(7)?;
    let model: Option<String> = r.get(8)?;
    let effort: Option<String> = r.get(9)?;
    let native_session_id: Option<String> = r.get(10)?;
    let worktree_path: Option<String> = r.get(11)?;
    let worktree_branch: Option<String> = r.get(12)?;
    let eval_cost_usd: f64 = r.get(13)?;
    let eval_count: i64 = r.get(14)?;
    let created_at: Option<i64> = r.get(15)?;
    let updated_at: Option<i64> = r.get(16)?;
    let last_error: Option<String> = r.get(17)?;
    let pending_approvals: i64 = r.get(18)?;
    let usage_json: Option<String> = r.get(19)?;
    let usage = usage_json
        .as_deref()
        .and_then(|raw| serde_json::from_str::<SessionUsage>(raw).ok())
        .filter(|u| !u.is_empty());

    let agent = AgentKind::from_str_loose(&agent_str).unwrap_or(AgentKind::Claude);
    let status = match state_str.as_str() {
        "starting" => SessionStatus::Starting,
        "busy" | "running" => SessionStatus::Running,
        "waiting_approval" => SessionStatus::WaitingApproval,
        "error" => SessionStatus::Error,
        "exited" => SessionStatus::Exited,
        _ => SessionStatus::Idle,
    };

    Ok(SessionSummary {
        id: id.clone(),
        agent,
        runtime_kind: RuntimeKind::from_str_loose(&runtime_str),
        cwd: cwd.clone(),
        title: title.unwrap_or_else(|| format!("{} · {}", agent.display_name(), &id[..id.len().min(8)])),
        status,
        paused: paused != 0,
        permission_mode: PermissionMode::from_str_loose(&perm_str),
        model,
        effort,
        native_session_id,
        terminal_id: None,
        worktree_path,
        worktree_branch,
        eval_cost_usd,
        eval_count,
        created_at_ms: created_at.unwrap_or(0),
        updated_at_ms: updated_at.unwrap_or(0),
        last_error,
        pending_approvals: pending_approvals.max(0) as usize,
        queued_prompts: 0,
        usage,
        config_options: Vec::new(),
    })
}

fn map_ticket(r: &rusqlite::Row<'_>) -> rusqlite::Result<TicketRow> {
    Ok(TicketRow {
        key: r.get(0)?,
        url: r.get(1)?,
        summary: r.get(2)?,
        session_id: r.get(3)?,
        cwd: r.get(4)?,
        picked_at: r.get(5)?,
        last_status: r.get(6)?,
        last_reason: r.get(7)?,
        dismissed: r.get::<_, i64>(8)? != 0,
        pr_id: r.get(9)?,
    })
}

fn map_routine(r: &rusqlite::Row<'_>) -> rusqlite::Result<RoutineDbRow> {
    Ok(RoutineDbRow {
        id: r.get(0)?,
        dir: r.get(1)?,
        name: r.get(2)?,
        first_seen_at: r.get(3)?,
        last_slot_run: r.get(4)?,
        pending_slot: r.get(5)?,
        last_attempt_at: r.get(6)?,
        session_id: r.get(7)?,
        last_run_at: r.get(8)?,
        last_status: r.get(9)?,
        last_reason: r.get(10)?,
    })
}

impl Store {
    pub fn upsert_push_subscription(
        &self,
        endpoint: &str,
        p256dh: &str,
        auth: &str,
        label: Option<&str>,
        created_at: i64,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO push_subscriptions (endpoint, p256dh, auth, label, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(endpoint) DO UPDATE SET
               p256dh = excluded.p256dh,
               auth = excluded.auth,
               label = COALESCE(excluded.label, push_subscriptions.label),
               created_at = excluded.created_at",
            params![endpoint, p256dh, auth, label, created_at],
        )?;
        Ok(())
    }

    pub fn delete_push_subscription(&self, endpoint: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute(
            "DELETE FROM push_subscriptions WHERE endpoint = ?1",
            params![endpoint],
        )?;
        Ok(n > 0)
    }

    pub fn list_push_subscriptions(&self) -> Result<Vec<PushSubscriptionRow>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT endpoint, p256dh, auth, label, created_at
             FROM push_subscriptions ORDER BY created_at DESC",
        )?;
        let rows = stmt
            .query_map([], |r| {
                Ok(PushSubscriptionRow {
                    endpoint: r.get(0)?,
                    p256dh: r.get(1)?,
                    auth: r.get(2)?,
                    label: r.get(3)?,
                    created_at: r.get(4)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn count_push_subscriptions(&self) -> Result<usize> {
        let conn = self.conn.lock().unwrap();
        let n: i64 = conn.query_row("SELECT COUNT(*) FROM push_subscriptions", [], |r| r.get(0))?;
        Ok(n.max(0) as usize)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upgrades_v10_schema_additively_to_latest() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        conn.execute("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)", [])
            .unwrap();
        for (idx, sql) in MIGRATIONS[..10].iter().enumerate() {
            conn.execute_batch(sql).unwrap();
            conn.execute(
                "INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?1)",
                params![(idx + 1).to_string()],
            )
            .unwrap();
        }
        // Seed existing v1 data
        conn.execute(
            "INSERT INTO sessions (session_id, agent, cwd) VALUES ('s1', 'claude', '/tmp/repo')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO prs (id, url, agent, session_id, cwd, registered_at) VALUES ('github.com/a/b#1', 'https://github.com/a/b/pull/1', 'claude', 's1', '/tmp/repo', 1000)",
            [],
        )
        .unwrap();

        let store = Store::init(conn).unwrap();
        assert_eq!(store.schema_version().unwrap(), 13);
        let prs = store.list_prs().unwrap();
        assert_eq!(prs.len(), 1);
        assert_eq!(prs[0].pr.id, "github.com/a/b#1");

        // Manual v2 session survives PR deletion
        store
            .upsert_session(
                "manual-1",
                AgentKind::Agy,
                RuntimeKind::Acp,
                "/tmp/repo",
                Some("My manual chat"),
                PermissionMode::Ask,
                None,
                None,
                None,
                None,
                true,
                2000,
            )
            .unwrap();
        let usage = SessionUsage {
            context_used: Some(42_000),
            context_size: Some(200_000),
            cost_amount: Some(0.03),
            cost_currency: Some("USD".into()),
            total_tokens: Some(60_000),
            input_tokens: Some(45_000),
            output_tokens: Some(15_000),
            thought_tokens: Some(1_000),
            cached_read_tokens: Some(12_000),
            cached_write_tokens: Some(2_000),
        };
        store.update_session_usage("manual-1", &usage, 2500).unwrap();
        let loaded = store.get_session("manual-1").unwrap().unwrap();
        assert_eq!(loaded.usage.as_ref(), Some(&usage));

        store.delete_pr("github.com/a/b#1").unwrap();
        assert!(store.get_session("manual-1").unwrap().is_some());
        assert!(store.get_session("s1").unwrap().is_none());

        // Web Push subscription persistence
        store
            .upsert_push_subscription("https://push.example/1", "p256dh-val", "auth-val", Some("iPhone"), 3000)
            .unwrap();
        assert_eq!(store.count_push_subscriptions().unwrap(), 1);
        assert!(store.delete_push_subscription("https://push.example/1").unwrap());
        assert_eq!(store.count_push_subscriptions().unwrap(), 0);
    }
}
