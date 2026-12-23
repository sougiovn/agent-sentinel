use std::collections::HashSet;
use std::path::Path;
use std::sync::{Arc, Mutex};

use anyhow::{Context, Result};
use leash_protocol::{
    ActivityItem, AgentCommandInfo, AgentKind, AgentModelCatalog, ArtifactKind, ArtifactSummary,
    BotProfile, DraftRequest, ElicitationAction, HumanCommentRow, PendingApproval, PrEventRow,
    PrLifecycle, PrListEntry, PrRow, PrScope, ProjectDetachPreview, ProjectOrigin, ProjectPrNode,
    ProjectStatus, PromptFile, PromptImage, RoomConcurrencyMode, RoomMessage, RoomSenderKind,
    RoutineItemRow, RoutineRunRow, RuntimeKind, SessionConfigOptionInfo, SessionStatus,
    SessionSummary, SessionUsage, TimelineItem, TitleSource,
};
use rusqlite::{Connection, OptionalExtension, params};

use crate::timeline_cursor::{TimelinePage, TimelinePageQuery, timeline_item_cursor};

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
    // 11 — Additive Leash v2 extensions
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
    // 14 — Multi-Agent Rooms, Bot Personas & Persisted ACP Config Options
    r#"
    ALTER TABLE sessions ADD COLUMN config_options_json TEXT;

    CREATE TABLE bots (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      avatar TEXT NOT NULL DEFAULT '🤖',
      color TEXT NOT NULL DEFAULT 'emerald',
      agent TEXT NOT NULL,
      model TEXT,
      effort TEXT,
      permission_mode TEXT NOT NULL DEFAULT 'ask',
      role TEXT NOT NULL DEFAULT '',
      can_edit INTEGER NOT NULL DEFAULT 1,
      instructions_md TEXT NOT NULL DEFAULT '',
      instructions_path TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE rooms (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      cwd TEXT NOT NULL,
      worktree_path TEXT,
      worktree_branch TEXT,
      concurrency_mode TEXT NOT NULL DEFAULT 'serial',
      max_bot_hops INTEGER NOT NULL DEFAULT 6,
      paused INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE room_members (
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      bot_id TEXT NOT NULL REFERENCES bots(id),
      handle TEXT NOT NULL,
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      last_seen_seq INTEGER NOT NULL DEFAULT 0,
      joined_at INTEGER NOT NULL,
      PRIMARY KEY (room_id, handle)
    );
    CREATE UNIQUE INDEX room_members_session ON room_members(session_id);

    CREATE TABLE room_messages (
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      id TEXT NOT NULL UNIQUE,
      sender_kind TEXT NOT NULL,
      sender_handle TEXT,
      sender_name TEXT,
      sender_session_id TEXT,
      reply_to_msg_id TEXT,
      mentions_json TEXT NOT NULL DEFAULT '[]',
      text TEXT NOT NULL,
      images_json TEXT NOT NULL DEFAULT '[]',
      hop_count INTEGER NOT NULL DEFAULT 0,
      ts_ms INTEGER NOT NULL,
      PRIMARY KEY (room_id, seq)
    );
    CREATE INDEX room_messages_room_ts ON room_messages(room_id, ts_ms);
    "#,
    // 15 — Per-agent model/effort catalogs from daily probes
    r#"
    CREATE TABLE agent_catalogs (
      agent TEXT PRIMARY KEY,
      catalog_json TEXT NOT NULL,
      probed_at INTEGER NOT NULL
    );
    "#,
    // 16 — Agents' own permission modes replace Leash's `permission_mode` (left unused)
    r#"
    ALTER TABLE sessions ADD COLUMN mode TEXT;
    UPDATE sessions SET mode = CASE permission_mode WHEN 'auto_edit' THEN 'acceptEdits' WHEN 'auto_all' THEN 'auto' END;
    ALTER TABLE bots ADD COLUMN mode TEXT;
    UPDATE bots SET mode = CASE permission_mode WHEN 'auto_edit' THEN 'acceptEdits' WHEN 'auto_all' THEN 'auto' END;
    "#,
    // 17 — Who named the session: `default`, `agent` (ACP `session_info_update`) or `explicit`.
    // Leash's own titles (PR, ticket, routine, room member) and typed ones are explicit; the
    // generated default is "<Agent> · <dir>". A PR session that never got a title takes `repo#N`
    // (the text after the PR id's last `/`).
    r#"
    ALTER TABLE sessions ADD COLUMN title_source TEXT NOT NULL DEFAULT 'default';
    UPDATE sessions SET title_source = 'explicit' WHERE title IS NOT NULL AND title NOT LIKE '% · %';
    UPDATE sessions SET title_source = 'explicit' WHERE session_id IN (
      SELECT session_id FROM prs UNION SELECT session_id FROM tickets WHERE session_id IS NOT NULL
      UNION SELECT session_id FROM routines WHERE session_id IS NOT NULL
      UNION SELECT session_id FROM room_members
    );
    UPDATE sessions SET title = (
      SELECT replace(p.id, rtrim(p.id, replace(p.id, '/', '')), '') FROM prs p
      WHERE p.session_id = sessions.session_id ORDER BY p.registered_at LIMIT 1
    ) WHERE title IS NULL AND session_id IN (SELECT session_id FROM prs);
    "#,
    // 18 — Text-file attachments on room messages
    r#"
    ALTER TABLE room_messages ADD COLUMN files_json TEXT NOT NULL DEFAULT '[]';
    "#,
    // 19 — Scripted routines: per-routine KV store, tracked items, and richer run records.
    // Any legacy rows in `tickets` are copied into `routine_items` under `jira-tickets`.
    r#"
    CREATE TABLE routine_kv (
      routine_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (routine_id, key)
    );
    CREATE TABLE routine_items (
      routine_id TEXT NOT NULL,
      item_key TEXT NOT NULL,
      title TEXT NOT NULL,
      url TEXT,
      status TEXT NOT NULL,
      reason TEXT,
      session_id TEXT,
      pr_id TEXT,
      cwd TEXT,
      metadata_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      dismissed INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (routine_id, item_key)
    );
    CREATE INDEX routine_items_session ON routine_items(session_id);
    CREATE INDEX routine_items_pr ON routine_items(pr_id);
    ALTER TABLE routine_runs ADD COLUMN trigger TEXT NOT NULL DEFAULT 'cron';
    ALTER TABLE routine_runs ADD COLUMN logs_json TEXT NOT NULL DEFAULT '[]';
    ALTER TABLE routine_runs ADD COLUMN session_ids_json TEXT NOT NULL DEFAULT '[]';
    INSERT OR IGNORE INTO routine_items (
      routine_id, item_key, title, url, status, reason, session_id, pr_id, cwd,
      metadata_json, created_at, updated_at, dismissed
    )
    SELECT
      'jira-tickets', key, COALESCE(NULLIF(summary, ''), key), url, last_status, last_reason,
      session_id, pr_id, cwd, NULL, picked_at, picked_at, dismissed
    FROM tickets;
    "#,
    // 20 — Slash commands (skills included) the agent advertised for the session
    r#"
    ALTER TABLE sessions ADD COLUMN available_commands_json TEXT;
    "#,
    // 21 — Local-first Projects: project membership, archived sessions/rooms, PR lifecycle and
    // the session↔PR join table (the source of truth for a Project's PRs).
    r#"
    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    ALTER TABLE sessions ADD COLUMN project_id TEXT REFERENCES projects(id) ON DELETE SET NULL;
    ALTER TABLE sessions ADD COLUMN project_origin TEXT;
    ALTER TABLE sessions ADD COLUMN archived_at INTEGER;

    ALTER TABLE rooms ADD COLUMN project_id TEXT REFERENCES projects(id) ON DELETE SET NULL;
    ALTER TABLE rooms ADD COLUMN project_origin TEXT;
    ALTER TABLE rooms ADD COLUMN archived_at INTEGER;

    ALTER TABLE prs ADD COLUMN pr_lifecycle TEXT NOT NULL DEFAULT 'open';
    ALTER TABLE prs ADD COLUMN watch_paused INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE prs ADD COLUMN closed_at INTEGER;

    CREATE TABLE session_prs (
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      pr_id TEXT NOT NULL REFERENCES prs(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, pr_id)
    );

    INSERT OR IGNORE INTO session_prs (session_id, pr_id, created_at)
    SELECT p.session_id, p.id, p.registered_at
    FROM prs p
    INNER JOIN sessions s ON s.session_id = p.session_id;

    CREATE INDEX session_prs_pr ON session_prs(pr_id);
    CREATE INDEX sessions_project ON sessions(project_id);
    CREATE INDEX rooms_project ON rooms(project_id);
    "#,
    // 22 — Agent artifacts: HTML, Markdown, images, videos and download-only files keyed by a
    // server-generated 128-bit hex id. Links to sessions/rooms/projects clear on delete
    // (never cascade) so published deliverables survive session/room pruning.
    r#"
    CREATE TABLE artifacts (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      kind TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      filename TEXT NOT NULL,
      original_filename TEXT,
      size_bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      agent TEXT NOT NULL,
      session_id TEXT REFERENCES sessions(session_id) ON DELETE SET NULL,
      room_id TEXT REFERENCES rooms(id) ON DELETE SET NULL,
      project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
      external_session_id TEXT,
      session_title TEXT,
      room_title TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX artifacts_created_at ON artifacts(created_at DESC);
    CREATE INDEX artifacts_session ON artifacts(session_id);
    CREATE INDEX artifacts_room ON artifacts(room_id);
    CREATE INDEX artifacts_project ON artifacts(project_id);
    "#,
    // 23 — Deterministic per-item cursors on ACP timeline events for bidirectional pagination
    r#"
    ALTER TABLE acp_events ADD COLUMN cursor TEXT;
    CREATE INDEX acp_events_session_cursor ON acp_events(session_id, cursor);
    "#,
];

#[derive(Debug, Clone)]
pub struct RoomDbRow {
    pub id: String,
    pub title: String,
    pub cwd: String,
    pub worktree_path: Option<String>,
    pub worktree_branch: Option<String>,
    pub concurrency_mode: RoomConcurrencyMode,
    pub max_bot_hops: u32,
    pub paused: bool,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub project_id: Option<String>,
    pub project_origin: Option<ProjectOrigin>,
    pub archived_at: Option<i64>,
}

#[derive(Debug, Clone)]
pub struct ProjectDbRow {
    pub id: String,
    pub title: String,
    pub description: String,
    pub status: ProjectStatus,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone)]
pub struct RoomMemberDbRow {
    pub room_id: String,
    pub bot_id: String,
    pub handle: String,
    pub session_id: String,
    pub last_seen_seq: i64,
    pub joined_at_ms: i64,
}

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

/// Default page size for `list_artifacts` when the caller omits `limit`.
pub const DEFAULT_ARTIFACT_LIST_LIMIT: usize = 200;
/// Maximum page size for `list_artifacts`.
pub const MAX_ARTIFACT_LIST_LIMIT: usize = 500;

/// One row in the `artifacts` table (migration 22).
#[derive(Debug, Clone)]
pub struct ArtifactDbRow {
    pub id: String,
    pub title: String,
    pub kind: ArtifactKind,
    pub mime_type: String,
    /// Server-generated filename `<id>.<ext>`.
    pub filename: String,
    pub original_filename: Option<String>,
    pub size_bytes: i64,
    pub sha256: String,
    pub agent: String,
    pub session_id: Option<String>,
    pub room_id: Option<String>,
    pub project_id: Option<String>,
    pub external_session_id: Option<String>,
    pub session_title: Option<String>,
    pub room_title: Option<String>,
    pub created_at: i64,
}

impl ArtifactDbRow {
    /// Converts the row to the protocol summary with the given `url`.
    pub fn to_summary(&self, url: impl Into<String>) -> ArtifactSummary {
        ArtifactSummary {
            id: self.id.clone(),
            title: self.title.clone(),
            kind: self.kind,
            mime_type: self.mime_type.clone(),
            original_filename: self.original_filename.clone(),
            size_bytes: self.size_bytes,
            sha256: self.sha256.clone(),
            agent: self.agent.clone(),
            session_id: self.session_id.clone(),
            room_id: self.room_id.clone(),
            project_id: self.project_id.clone(),
            external_session_id: self.external_session_id.clone(),
            session_title: self.session_title.clone(),
            room_title: self.room_title.clone(),
            created_at: self.created_at,
            url: url.into(),
        }
    }
}

/// Filters for listing artifacts newest first.
#[derive(Debug, Clone, Default)]
pub struct ArtifactListFilter {
    pub kind: Option<ArtifactKind>,
    pub agent: Option<String>,
    pub session_id: Option<String>,
    pub room_id: Option<String>,
    /// Matches artifacts linked directly to the project, to one of its sessions (including
    /// room member sessions) or to one of its rooms.
    pub project_id: Option<String>,
    /// Case-insensitive substring search on title, agent, session/room titles, original
    /// filename and id.
    pub q: Option<String>,
    pub limit: Option<usize>,
    pub offset: Option<usize>,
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
        mode: Option<&str>,
        model: Option<&str>,
        effort: Option<&str>,
        worktree_path: Option<&str>,
        worktree_branch: Option<&str>,
        manual: bool,
        now_ms: i64,
    ) -> Result<()> {
        self.upsert_session_titled(
            session_id,
            agent,
            runtime_kind,
            cwd,
            title,
            TitleSource::Explicit,
            mode,
            model,
            effort,
            worktree_path,
            worktree_branch,
            manual,
            now_ms,
        )
    }

    /// `title_source` applies with `title`: an explicit title always lands, a default one only
    /// over another default (never over the agent's or the user's).
    #[allow(clippy::too_many_arguments)]
    pub fn upsert_session_titled(
        &self,
        session_id: &str,
        agent: AgentKind,
        runtime_kind: RuntimeKind,
        cwd: &str,
        title: Option<&str>,
        title_source: TitleSource,
        mode: Option<&str>,
        model: Option<&str>,
        effort: Option<&str>,
        worktree_path: Option<&str>,
        worktree_branch: Option<&str>,
        manual: bool,
        now_ms: i64,
    ) -> Result<()> {
        let source = if title.is_some() {
            title_source
        } else {
            TitleSource::Default
        };
        let conn = self.conn.lock().unwrap();
        conn.execute(
            r#"
            INSERT INTO sessions (
              session_id, agent, cwd, state, paused, agent_running, started,
              model, effort, runtime_kind, mode, worktree_path, worktree_branch,
              title, created_at, updated_at, manual, title_source
            ) VALUES (?1, ?2, ?3, 'idle', 0, 0, 1, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11, ?12, ?13)
            ON CONFLICT(session_id) DO UPDATE SET
              agent = excluded.agent,
              cwd = excluded.cwd,
              model = COALESCE(excluded.model, sessions.model),
              effort = COALESCE(excluded.effort, sessions.effort),
              runtime_kind = excluded.runtime_kind,
              mode = excluded.mode,
              worktree_path = COALESCE(excluded.worktree_path, sessions.worktree_path),
              worktree_branch = COALESCE(excluded.worktree_branch, sessions.worktree_branch),
              title = CASE
                WHEN excluded.title IS NULL THEN sessions.title
                WHEN excluded.title_source = 'explicit' OR sessions.title_source = 'default' THEN excluded.title
                ELSE sessions.title END,
              title_source = CASE
                WHEN excluded.title IS NOT NULL AND excluded.title_source = 'explicit' THEN 'explicit'
                ELSE sessions.title_source END,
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
                mode,
                worktree_path,
                worktree_branch,
                title,
                now_ms,
                if manual { 1 } else { 0 },
                source.as_str(),
            ],
        )?;
        Ok(())
    }

    /// The agent's own title, unless the session was named explicitly. Returns whether it changed.
    pub fn set_agent_session_title(&self, session_id: &str, title: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute(
            "UPDATE sessions SET title = ?2, title_source = 'agent'
             WHERE session_id = ?1 AND title_source <> 'explicit'
               AND (title IS NOT ?2 OR title_source <> 'agent')",
            params![session_id, title],
        )?;
        Ok(n > 0)
    }

    /// The user's title: explicit, so the agent's later titles never replace it. Returns whether
    /// the session exists.
    pub fn rename_session(&self, session_id: &str, title: &str, now_ms: i64) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute(
            "UPDATE sessions SET title = ?2, title_source = 'explicit', updated_at = ?3 WHERE session_id = ?1",
            params![session_id, title, now_ms],
        )?;
        Ok(n > 0)
    }

    pub fn set_session_mode(&self, session_id: &str, mode: Option<&str>) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE sessions SET mode = ?2 WHERE session_id = ?1",
            params![session_id, mode],
        )?;
        Ok(())
    }

    pub fn set_session_worktree(
        &self,
        session_id: &str,
        worktree_path: &str,
        worktree_branch: Option<&str>,
        now_ms: i64,
    ) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute(
            "UPDATE sessions SET worktree_path = ?2, worktree_branch = ?3, updated_at = ?4 WHERE session_id = ?1",
            params![session_id, worktree_path, worktree_branch, now_ms],
        )?;
        Ok(n > 0)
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

    pub fn update_session_config_options(
        &self,
        session_id: &str,
        opts: &[SessionConfigOptionInfo],
        now_ms: i64,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let payload = serde_json::to_string(opts)?;
        conn.execute(
            "UPDATE sessions SET config_options_json = ?2, updated_at = ?3 WHERE session_id = ?1",
            params![session_id, payload, now_ms],
        )?;
        Ok(())
    }

    pub fn update_session_available_commands(
        &self,
        session_id: &str,
        commands: &[AgentCommandInfo],
        now_ms: i64,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let payload = serde_json::to_string(commands)?;
        conn.execute(
            "UPDATE sessions SET available_commands_json = ?2, updated_at = ?3 WHERE session_id = ?1",
            params![session_id, payload, now_ms],
        )?;
        Ok(())
    }

    /// The config options of `agent`'s most recently updated session that reported any.
    pub fn latest_session_config_options(
        &self,
        agent: AgentKind,
    ) -> Result<Option<(Vec<SessionConfigOptionInfo>, i64)>> {
        let conn = self.conn.lock().unwrap();
        let row: Option<(String, Option<i64>)> = conn
            .query_row(
                r#"
                SELECT config_options_json, COALESCE(updated_at, created_at)
                FROM sessions
                WHERE agent = ?1 AND config_options_json IS NOT NULL AND config_options_json != '[]'
                ORDER BY COALESCE(updated_at, created_at, 0) DESC
                LIMIT 1
                "#,
                params![agent.as_str()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        Ok(row.and_then(|(json, ts)| {
            let opts: Vec<SessionConfigOptionInfo> = serde_json::from_str(&json).ok()?;
            (!opts.is_empty()).then_some((opts, ts.unwrap_or(0)))
        }))
    }

    /// The last probed catalog for `agent` and when it was probed.
    pub fn get_agent_catalog(&self, agent: AgentKind) -> Result<Option<(AgentModelCatalog, i64)>> {
        let conn = self.conn.lock().unwrap();
        let row: Option<(String, i64)> = conn
            .query_row(
                "SELECT catalog_json, probed_at FROM agent_catalogs WHERE agent = ?1",
                params![agent.as_str()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        Ok(row.and_then(|(json, at)| serde_json::from_str(&json).ok().map(|c| (c, at))))
    }

    pub fn put_agent_catalog(&self, catalog: &AgentModelCatalog, probed_at: i64) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            r#"
            INSERT INTO agent_catalogs (agent, catalog_json, probed_at) VALUES (?1, ?2, ?3)
            ON CONFLICT(agent) DO UPDATE SET catalog_json = excluded.catalog_json, probed_at = excluded.probed_at
            "#,
            params![catalog.agent.as_str(), serde_json::to_string(catalog)?, probed_at],
        )?;
        Ok(())
    }

    pub fn delete_session(&self, session_id: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM acp_events WHERE session_id = ?1",
            params![session_id],
        )?;
        conn.execute(
            "DELETE FROM approvals WHERE session_id = ?1",
            params![session_id],
        )?;
        let n = conn.execute(
            "DELETE FROM sessions WHERE session_id = ?1",
            params![session_id],
        )?;
        Ok(n > 0)
    }

    pub fn list_sessions(&self) -> Result<Vec<SessionSummary>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            r#"
            SELECT
              s.session_id, s.agent, s.runtime_kind, s.cwd, s.title, s.state,
              s.paused, s.mode, s.model, s.effort, s.native_session_id,
              s.worktree_path, s.worktree_branch,
              s.eval_cost_usd, s.eval_count, s.created_at, s.updated_at, s.last_error,
              (SELECT COUNT(*) FROM approvals a WHERE a.session_id = s.session_id AND a.resolved_at IS NULL),
              s.usage_json,
              s.config_options_json,
              s.title_source,
              s.manual,
              s.available_commands_json,
              s.project_id, s.project_origin, s.archived_at
            FROM sessions s
            WHERE s.archived_at IS NULL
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
              s.paused, s.mode, s.model, s.effort, s.native_session_id,
              s.worktree_path, s.worktree_branch,
              s.eval_cost_usd, s.eval_count, s.created_at, s.updated_at, s.last_error,
              (SELECT COUNT(*) FROM approvals a WHERE a.session_id = s.session_id AND a.resolved_at IS NULL),
              s.usage_json,
              s.config_options_json,
              s.title_source,
              s.manual,
              s.available_commands_json,
              s.project_id, s.project_origin, s.archived_at
            FROM sessions s
            WHERE s.session_id = ?1
            "#,
            params![session_id],
            map_session_summary,
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn append_acp_event(
        &self,
        session_id: &str,
        item: &TimelineItem,
        ts_ms: i64,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let payload = serde_json::to_string(item)?;
        let cursor = timeline_item_cursor(item);
        conn.execute(
            "INSERT INTO acp_events (session_id, ts, payload, cursor) VALUES (?1, ?2, ?3, ?4)",
            params![session_id, ts_ms, payload, cursor],
        )?;
        Ok(())
    }

    pub fn replace_acp_timeline(&self, session_id: &str, timeline: &[TimelineItem]) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute(
            "DELETE FROM acp_events WHERE session_id = ?1",
            params![session_id],
        )?;
        for item in timeline {
            let payload = serde_json::to_string(item)?;
            let cursor = timeline_item_cursor(item);
            let ts = timeline_item_ts(item);
            tx.execute(
                "INSERT INTO acp_events (session_id, ts, payload, cursor) VALUES (?1, ?2, ?3, ?4)",
                params![session_id, ts, payload, cursor],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Persists a session timeline incrementally: inserts `appended` after the rows already
    /// stored and rewrites only the rows whose in-memory item changed (`updated` carries the
    /// cursor and the latest payload). The whole-timeline rewrite stays available as
    /// `replace_acp_timeline` for resets.
    pub fn sync_acp_timeline(
        &self,
        session_id: &str,
        appended: &[TimelineItem],
        updated: &[(String, String)],
    ) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        {
            let mut insert = tx.prepare(
                "INSERT INTO acp_events (session_id, ts, payload, cursor) VALUES (?1, ?2, ?3, ?4)",
            )?;
            for item in appended {
                insert.execute(params![
                    session_id,
                    timeline_item_ts(item),
                    serde_json::to_string(item)?,
                    timeline_item_cursor(item),
                ])?;
            }
        }
        {
            // A cursor can repeat (identical turn-finished items); every occurrence holds the
            // same item, so updating all of them keeps the stored timeline consistent.
            let mut update = tx.prepare(
                "UPDATE acp_events SET payload = ?3 WHERE session_id = ?1 AND cursor = ?2",
            )?;
            for (cursor, payload) in updated {
                update.execute(params![session_id, cursor, payload])?;
            }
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
                out.push(normalize_stored_timeline_item(item));
            }
        }
        Ok(out)
    }

    /// Loads only the requested timeline slice (chronological old -> new) plus pagination offsets.
    /// Returns `Ok(None)` when a cursor is not present in this session's timeline.
    pub fn load_acp_timeline_page(
        &self,
        session_id: &str,
        query: &TimelinePageQuery,
    ) -> Result<Option<TimelinePage>> {
        let conn = self.conn.lock().unwrap();
        match query {
            TimelinePageQuery::Latest { limit } => {
                if *limit == 0 {
                    return Ok(Some(TimelinePage::empty()));
                }
                let mut rows = fetch_acp_rows(
                    &conn,
                    "SELECT id, payload FROM acp_events WHERE session_id = ?1 ORDER BY id DESC LIMIT ?2",
                    params![session_id, sql_limit(*limit)],
                )?;
                rows.reverse();
                Ok(Some(timeline_page_from_rows(&conn, session_id, rows)?))
            }
            TimelinePageQuery::Before { cursor, limit } => {
                // A cursor can repeat (two identical `turn_finished` items). Anchoring on the
                // latest match keeps everything between the duplicates, so a page never skips.
                let Some(anchor_id) = acp_event_anchor_id(&conn, session_id, cursor, true)? else {
                    return Ok(None);
                };
                if *limit == 0 {
                    return Ok(Some(TimelinePage::empty()));
                }
                let mut rows = fetch_acp_rows(
                    &conn,
                    "SELECT id, payload FROM acp_events WHERE session_id = ?1 AND id < ?2 ORDER BY id DESC LIMIT ?3",
                    params![session_id, anchor_id, sql_limit(*limit)],
                )?;
                rows.reverse();
                Ok(Some(timeline_page_from_rows(&conn, session_id, rows)?))
            }
            TimelinePageQuery::After { cursor, limit } => {
                // The earliest match: starting from the latest duplicate could skip items lying
                // between two identical cursors.
                let Some(anchor_id) = acp_event_anchor_id(&conn, session_id, cursor, false)? else {
                    return Ok(None);
                };
                if *limit == 0 {
                    return Ok(Some(TimelinePage::empty()));
                }
                let rows = fetch_acp_rows(
                    &conn,
                    "SELECT id, payload FROM acp_events WHERE session_id = ?1 AND id > ?2 ORDER BY id ASC LIMIT ?3",
                    params![session_id, anchor_id, sql_limit(*limit)],
                )?;
                Ok(Some(timeline_page_from_rows(&conn, session_id, rows)?))
            }
            TimelinePageQuery::Around { cursor, limit } => {
                let Some(anchor_id) = acp_event_anchor_id(&conn, session_id, cursor, true)? else {
                    return Ok(None);
                };
                if *limit == 0 {
                    return Ok(Some(TimelinePage::empty()));
                }
                let before_n = limit.saturating_sub(1) / 2;
                let after_n = limit - 1 - before_n;
                let mut older_rows = if before_n > 0 {
                    fetch_acp_rows(
                        &conn,
                        "SELECT id, payload FROM acp_events WHERE session_id = ?1 AND id < ?2 ORDER BY id DESC LIMIT ?3",
                        params![session_id, anchor_id, sql_limit(before_n)],
                    )?
                } else {
                    Vec::new()
                };
                older_rows.reverse();
                let anchor_rows = fetch_acp_rows(
                    &conn,
                    "SELECT id, payload FROM acp_events WHERE session_id = ?1 AND id = ?2",
                    params![session_id, anchor_id],
                )?;
                let newer_rows = if after_n > 0 {
                    fetch_acp_rows(
                        &conn,
                        "SELECT id, payload FROM acp_events WHERE session_id = ?1 AND id > ?2 ORDER BY id ASC LIMIT ?3",
                        params![session_id, anchor_id, sql_limit(after_n)],
                    )?
                } else {
                    Vec::new()
                };
                let mut rows = older_rows;
                rows.extend(anchor_rows);
                rows.extend(newer_rows);
                Ok(Some(timeline_page_from_rows(&conn, session_id, rows)?))
            }
        }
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
            .query_row("SELECT id FROM prs WHERE id = ?1", params![id], |r| {
                r.get(0)
            })
            .optional()?;
        if existing.is_some() {
            tx.execute(
                "UPDATE prs SET agent = ?2, session_id = ?3, cwd = ?4,
                    pr_lifecycle = 'open', watch_paused = 0, closed_at = NULL WHERE id = ?1",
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
        // A PR handed off with `leash watch` carries the agent's own session id
        // ($CLAUDE_CODE_SESSION_ID, $CODEX_THREAD_ID). Recording it as the native id makes the
        // first delivery `session/load` that conversation instead of starting an empty one; for
        // ids the agent doesn't know, the load fails and the runtime falls back to a new session.
        tx.execute(
            r#"
            INSERT INTO sessions (session_id, agent, cwd, model, effort, runtime_kind, native_session_id, created_at, updated_at, title, title_source)
            VALUES (?1, ?2, ?3, ?4, ?5, 'acp', ?1, ?6, ?6, ?7, 'explicit')
            ON CONFLICT(session_id) DO UPDATE SET
              agent = excluded.agent,
              cwd = excluded.cwd,
              model = COALESCE(excluded.model, sessions.model),
              effort = COALESCE(excluded.effort, sessions.effort),
              native_session_id = COALESCE(sessions.native_session_id, excluded.native_session_id),
              updated_at = excluded.updated_at
            "#,
            params![session_id, agent.as_str(), cwd, model, effort, now_ms, pr_title_for_id(id)],
        )?;
        tx.execute(
            "INSERT OR IGNORE INTO session_prs (session_id, pr_id, created_at) VALUES (?1, ?2, ?3)",
            params![session_id, id, now_ms],
        )?;
        prune_orphan_sessions(&tx)?;
        tx.commit()?;
        Ok(existing.is_none())
    }

    pub fn list_prs(&self) -> Result<Vec<PrListEntry>> {
        self.list_prs_by_scope(PrScope::All)
    }

    pub fn list_prs_by_scope(&self, scope: PrScope) -> Result<Vec<PrListEntry>> {
        let conn = self.conn.lock().unwrap();
        let filter = match scope {
            PrScope::Active => " WHERE p.pr_lifecycle = 'open' AND p.watch_paused = 0",
            PrScope::Paused => " WHERE p.pr_lifecycle = 'open' AND p.watch_paused = 1",
            PrScope::Closed => " WHERE p.pr_lifecycle <> 'open'",
            PrScope::All => "",
        };
        let sql = format!("{PR_LIST_SELECT}{filter} ORDER BY p.registered_at ASC, p.id ASC");
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map([], map_pr_list_entry)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn list_active_watched_prs(&self) -> Result<Vec<PrListEntry>> {
        self.list_prs_by_scope(PrScope::Active)
    }

    pub fn get_pr(&self, id: &str) -> Result<Option<PrRow>> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            r#"
            SELECT id, url, agent, session_id, cwd, registered_at, last_checked_at,
                   last_status, last_reason, title, mergeable, base_ref, eval_cost_usd, eval_count,
                   pr_lifecycle, watch_paused, closed_at
            FROM prs WHERE id = ?1
            "#,
            params![id],
            map_pr_row,
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn pause_pr_watch(&self, pr_id: &str) -> Result<bool> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let n = tx.execute(
            "UPDATE prs SET watch_paused = 1 WHERE id = ?1",
            params![pr_id],
        )?;
        tx.execute("DELETE FROM pending_items WHERE pr_id = ?1", params![pr_id])?;
        tx.commit()?;
        Ok(n > 0)
    }

    /// Marks a PR as merged/closed, pauses its watcher and clears pending deliveries.
    /// Returns whether it transitioned from `open` (so callers emit terminal events once).
    pub fn mark_pr_terminal(
        &self,
        pr_id: &str,
        lifecycle: PrLifecycle,
        closed_at: i64,
    ) -> Result<bool> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let prev: Option<String> = tx
            .query_row(
                "SELECT pr_lifecycle FROM prs WHERE id = ?1",
                params![pr_id],
                |r| r.get(0),
            )
            .optional()?;
        let Some(prev) = prev else {
            return Ok(false);
        };
        let transitioned = prev == PrLifecycle::Open.as_str();
        tx.execute(
            r#"
            UPDATE prs
            SET pr_lifecycle = ?2,
                closed_at = COALESCE(closed_at, ?3),
                watch_paused = 1
            WHERE id = ?1
            "#,
            params![pr_id, lifecycle.as_str(), closed_at],
        )?;
        tx.execute("DELETE FROM pending_items WHERE pr_id = ?1", params![pr_id])?;
        tx.commit()?;
        Ok(transitioned)
    }

    /// Resumes a paused PR watcher on behalf of `session_id` (the new active owner). Records the
    /// session↔PR link without dropping older historical links.
    pub fn resume_pr_watch(&self, pr_id: &str, session_id: &str) -> Result<bool> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let now = current_time_ms();
        let n = tx.execute(
            r#"
            UPDATE prs
            SET pr_lifecycle = 'open',
                watch_paused = 0,
                closed_at = NULL,
                session_id = ?2
            WHERE id = ?1
            "#,
            params![pr_id, session_id],
        )?;
        tx.execute(
            r#"
            INSERT OR IGNORE INTO session_prs (session_id, pr_id, created_at)
            SELECT ?1, ?2, ?3
            WHERE EXISTS (SELECT 1 FROM sessions WHERE session_id = ?1)
              AND EXISTS (SELECT 1 FROM prs WHERE id = ?2)
            "#,
            params![session_id, pr_id, now],
        )?;
        tx.commit()?;
        Ok(n > 0)
    }

    /// Pauses every active watcher owned by `session_id` and clears its pending deliveries.
    pub fn pause_prs_for_session(&self, session_id: &str) -> Result<usize> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let n = tx.execute(
            r#"
            UPDATE prs
            SET watch_paused = 1
            WHERE session_id = ?1 AND pr_lifecycle = 'open' AND watch_paused = 0
            "#,
            params![session_id],
        )?;
        tx.execute(
            "DELETE FROM pending_items WHERE pr_id IN (SELECT id FROM prs WHERE session_id = ?1)",
            params![session_id],
        )?;
        tx.commit()?;
        Ok(n)
    }

    pub fn link_session_pr(&self, session_id: &str, pr_id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            r#"
            INSERT OR IGNORE INTO session_prs (session_id, pr_id, created_at)
            SELECT ?1, ?2, ?3
            WHERE EXISTS (SELECT 1 FROM sessions WHERE session_id = ?1)
              AND EXISTS (SELECT 1 FROM prs WHERE id = ?2)
            "#,
            params![session_id, pr_id, current_time_ms()],
        )?;
        Ok(())
    }

    pub fn list_session_ids_for_pr(&self, pr_id: &str) -> Result<Vec<String>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT session_id FROM session_prs WHERE pr_id = ?1 ORDER BY created_at ASC, session_id ASC",
        )?;
        let rows = stmt.query_map(params![pr_id], |r| r.get::<_, String>(0))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// PRs linked to any session in the project (directly or through a project room), including
    /// archived sessions. Session ids list every project session that ever touched the PR.
    pub fn list_prs_for_project(&self, project_id: &str) -> Result<Vec<ProjectPrNode>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            r#"
            SELECT DISTINCT p.id, p.registered_at
            FROM prs p
            JOIN session_prs sp ON sp.pr_id = p.id
            JOIN sessions s ON s.session_id = sp.session_id
            LEFT JOIN room_members rm ON rm.session_id = sp.session_id
            LEFT JOIN rooms r ON r.id = rm.room_id
            WHERE s.project_id = ?1 OR r.project_id = ?1
            ORDER BY p.registered_at ASC, p.id ASC
            "#,
        )?;
        let ids: Vec<String> = stmt
            .query_map(params![project_id], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut out = Vec::with_capacity(ids.len());
        for pr_id in ids {
            let Some(entry) = query_pr_list_entry(&conn, &pr_id)? else {
                continue;
            };
            let mut sess_stmt = conn.prepare(
                r#"
                SELECT DISTINCT sp.session_id
                FROM session_prs sp
                JOIN sessions s ON s.session_id = sp.session_id
                LEFT JOIN room_members rm ON rm.session_id = sp.session_id
                LEFT JOIN rooms r ON r.id = rm.room_id
                WHERE sp.pr_id = ?1 AND (s.project_id = ?2 OR r.project_id = ?2)
                ORDER BY sp.session_id ASC
                "#,
            )?;
            let session_ids: Vec<String> = sess_stmt
                .query_map(params![pr_id, project_id], |r| r.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            out.push(ProjectPrNode {
                repo_key: pr_repo_key(&entry.pr.id),
                pr: entry,
                session_ids,
            });
        }
        Ok(out)
    }

    /// PRs that would lose their link with the project if `session_id` were detached.
    pub fn detach_preview_for_session(
        &self,
        project_id: &str,
        session_id: &str,
    ) -> Result<ProjectDetachPreview> {
        let conn = self.conn.lock().unwrap();
        let row: Option<(Option<String>, Option<String>)> = conn
            .query_row(
                "SELECT project_id, project_origin FROM sessions WHERE session_id = ?1",
                params![session_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((member_project, origin)) = row else {
            return Ok(ProjectDetachPreview {
                can_detach: false,
                reason: Some("session not found".into()),
                affected_prs: Vec::new(),
                affected_artifacts: Vec::new(),
            });
        };
        if member_project.as_deref() != Some(project_id) {
            return Ok(ProjectDetachPreview {
                can_detach: false,
                reason: Some("session is not part of this project".into()),
                affected_prs: Vec::new(),
                affected_artifacts: Vec::new(),
            });
        }
        if origin.as_deref().and_then(ProjectOrigin::from_str) != Some(ProjectOrigin::Attached) {
            return Ok(ProjectDetachPreview {
                can_detach: false,
                reason: Some("sessions created in a project cannot be detached".into()),
                affected_prs: Vec::new(),
                affected_artifacts: Vec::new(),
            });
        }
        let mut stmt = conn.prepare(
            r#"
            SELECT DISTINCT p.id
            FROM session_prs sp
            JOIN prs p ON p.id = sp.pr_id
            WHERE sp.session_id = ?2
              AND NOT EXISTS (
                SELECT 1 FROM session_prs o
                JOIN sessions os ON os.session_id = o.session_id
                LEFT JOIN room_members orm ON orm.session_id = o.session_id
                LEFT JOIN rooms oroom ON oroom.id = orm.room_id
                WHERE o.pr_id = sp.pr_id
                  AND o.session_id <> ?2
                  AND (os.project_id = ?1 OR oroom.project_id = ?1)
              )
            ORDER BY p.registered_at ASC, p.id ASC
            "#,
        )?;
        let ids: Vec<String> = stmt
            .query_map(params![project_id, session_id], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut affected_prs = Vec::with_capacity(ids.len());
        for id in ids {
            if let Some(entry) = query_pr_list_entry(&conn, &id)? {
                affected_prs.push(entry);
            }
        }
        let affected_artifacts =
            query_affected_artifacts_for_session_detach(&conn, project_id, session_id)?;
        Ok(ProjectDetachPreview {
            can_detach: true,
            reason: None,
            affected_prs,
            affected_artifacts,
        })
    }

    /// PRs that would lose their link with the project if `room_id` were detached.
    pub fn detach_preview_for_room(
        &self,
        project_id: &str,
        room_id: &str,
    ) -> Result<ProjectDetachPreview> {
        let conn = self.conn.lock().unwrap();
        let row: Option<(Option<String>, Option<String>)> = conn
            .query_row(
                "SELECT project_id, project_origin FROM rooms WHERE id = ?1",
                params![room_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((member_project, origin)) = row else {
            return Ok(ProjectDetachPreview {
                can_detach: false,
                reason: Some("room not found".into()),
                affected_prs: Vec::new(),
                affected_artifacts: Vec::new(),
            });
        };
        if member_project.as_deref() != Some(project_id) {
            return Ok(ProjectDetachPreview {
                can_detach: false,
                reason: Some("room is not part of this project".into()),
                affected_prs: Vec::new(),
                affected_artifacts: Vec::new(),
            });
        }
        if origin.as_deref().and_then(ProjectOrigin::from_str) != Some(ProjectOrigin::Attached) {
            return Ok(ProjectDetachPreview {
                can_detach: false,
                reason: Some("rooms created in a project cannot be detached".into()),
                affected_prs: Vec::new(),
                affected_artifacts: Vec::new(),
            });
        }
        let mut stmt = conn.prepare(
            r#"
            SELECT DISTINCT p.id
            FROM session_prs sp
            JOIN room_members trm ON trm.session_id = sp.session_id AND trm.room_id = ?2
            JOIN prs p ON p.id = sp.pr_id
            WHERE NOT EXISTS (
              SELECT 1 FROM session_prs o
              JOIN sessions os ON os.session_id = o.session_id
              LEFT JOIN room_members orm ON orm.session_id = o.session_id
              LEFT JOIN rooms oroom ON oroom.id = orm.room_id
              WHERE o.pr_id = sp.pr_id
                AND o.session_id NOT IN (SELECT session_id FROM room_members WHERE room_id = ?2)
                AND (os.project_id = ?1 OR oroom.project_id = ?1)
            )
            ORDER BY p.registered_at ASC, p.id ASC
            "#,
        )?;
        let ids: Vec<String> = stmt
            .query_map(params![project_id, room_id], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut affected_prs = Vec::with_capacity(ids.len());
        for id in ids {
            if let Some(entry) = query_pr_list_entry(&conn, &id)? {
                affected_prs.push(entry);
            }
        }
        let affected_artifacts =
            query_affected_artifacts_for_room_detach(&conn, project_id, room_id)?;
        Ok(ProjectDetachPreview {
            can_detach: true,
            reason: None,
            affected_prs,
            affected_artifacts,
        })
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
            out.push(PendingItem {
                pr_id,
                item,
                reason,
            });
        }
        Ok(out)
    }

    pub fn clear_pending(&self, session_id: &str) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM pending_items WHERE session_id = ?1",
            params![session_id],
        )?;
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
            let gh_res = if resolved_inline.contains(&it.id) {
                1
            } else {
                0
            };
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

    // ---- Routine KV & Items ----

    pub fn kv_get(&self, routine_id: &str, key: &str) -> Result<Option<serde_json::Value>> {
        let conn = self.conn.lock().unwrap();
        let raw: Option<String> = conn
            .query_row(
                "SELECT value_json FROM routine_kv WHERE routine_id = ?1 AND key = ?2",
                params![routine_id, key],
                |r| r.get(0),
            )
            .optional()?;
        match raw {
            Some(s) => Ok(Some(serde_json::from_str(&s)?)),
            None => Ok(None),
        }
    }

    pub fn kv_set(
        &self,
        routine_id: &str,
        key: &str,
        value: &serde_json::Value,
        now_ms: i64,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let json = serde_json::to_string(value)?;
        conn.execute(
            r#"
            INSERT INTO routine_kv (routine_id, key, value_json, updated_at)
            VALUES (?1, ?2, ?3, ?4)
            ON CONFLICT(routine_id, key) DO UPDATE SET
              value_json = excluded.value_json,
              updated_at = excluded.updated_at
            "#,
            params![routine_id, key, json, now_ms],
        )?;
        Ok(())
    }

    pub fn kv_delete(&self, routine_id: &str, key: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute(
            "DELETE FROM routine_kv WHERE routine_id = ?1 AND key = ?2",
            params![routine_id, key],
        )?;
        Ok(n > 0)
    }

    pub fn get_routine_item(
        &self,
        routine_id: &str,
        item_key: &str,
    ) -> Result<Option<RoutineItemRow>> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            r#"
            SELECT routine_id, item_key, title, url, status, reason, session_id, pr_id, cwd,
                   metadata_json, created_at, updated_at, dismissed
            FROM routine_items
            WHERE routine_id = ?1 AND item_key = ?2
            "#,
            params![routine_id, item_key],
            map_routine_item,
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn list_routine_items(
        &self,
        routine_id: &str,
        include_dismissed: bool,
    ) -> Result<Vec<RoutineItemRow>> {
        let conn = self.conn.lock().unwrap();
        let sql = if include_dismissed {
            "SELECT routine_id, item_key, title, url, status, reason, session_id, pr_id, cwd, metadata_json, created_at, updated_at, dismissed FROM routine_items WHERE routine_id = ?1 ORDER BY created_at DESC"
        } else {
            "SELECT routine_id, item_key, title, url, status, reason, session_id, pr_id, cwd, metadata_json, created_at, updated_at, dismissed FROM routine_items WHERE routine_id = ?1 AND dismissed = 0 ORDER BY created_at DESC"
        };
        let mut stmt = conn.prepare(sql)?;
        let rows = stmt.query_map(params![routine_id], map_routine_item)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    pub fn list_all_routine_items(&self, include_dismissed: bool) -> Result<Vec<RoutineItemRow>> {
        let conn = self.conn.lock().unwrap();
        let sql = if include_dismissed {
            "SELECT routine_id, item_key, title, url, status, reason, session_id, pr_id, cwd, metadata_json, created_at, updated_at, dismissed FROM routine_items ORDER BY created_at DESC"
        } else {
            "SELECT routine_id, item_key, title, url, status, reason, session_id, pr_id, cwd, metadata_json, created_at, updated_at, dismissed FROM routine_items WHERE dismissed = 0 ORDER BY created_at DESC"
        };
        let mut stmt = conn.prepare(sql)?;
        let rows = stmt.query_map([], map_routine_item)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn upsert_routine_item(
        &self,
        routine_id: &str,
        item_key: &str,
        title: &str,
        url: Option<&str>,
        status: &str,
        reason: Option<&str>,
        session_id: Option<&str>,
        pr_id: Option<&str>,
        cwd: Option<&str>,
        metadata: Option<&serde_json::Value>,
        now_ms: i64,
    ) -> Result<RoutineItemRow> {
        let conn = self.conn.lock().unwrap();
        let meta_json = metadata.map(serde_json::to_string).transpose()?;
        conn.execute(
            r#"
            INSERT INTO routine_items (
              routine_id, item_key, title, url, status, reason, session_id, pr_id, cwd,
              metadata_json, created_at, updated_at, dismissed
            )
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11, 0)
            ON CONFLICT(routine_id, item_key) DO UPDATE SET
              title = excluded.title,
              url = COALESCE(excluded.url, routine_items.url),
              status = excluded.status,
              reason = excluded.reason,
              session_id = COALESCE(excluded.session_id, routine_items.session_id),
              pr_id = COALESCE(excluded.pr_id, routine_items.pr_id),
              cwd = COALESCE(excluded.cwd, routine_items.cwd),
              metadata_json = COALESCE(excluded.metadata_json, routine_items.metadata_json),
              updated_at = excluded.updated_at
            "#,
            params![
                routine_id, item_key, title, url, status, reason, session_id, pr_id, cwd,
                meta_json, now_ms,
            ],
        )?;
        conn.query_row(
            r#"
            SELECT routine_id, item_key, title, url, status, reason, session_id, pr_id, cwd,
                   metadata_json, created_at, updated_at, dismissed
            FROM routine_items
            WHERE routine_id = ?1 AND item_key = ?2
            "#,
            params![routine_id, item_key],
            map_routine_item,
        )
        .map_err(Into::into)
    }

    pub fn set_routine_item_status(
        &self,
        routine_id: &str,
        item_key: &str,
        status: &str,
        reason: Option<&str>,
        now_ms: i64,
    ) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute(
            "UPDATE routine_items SET status = ?3, reason = ?4, updated_at = ?5 WHERE routine_id = ?1 AND item_key = ?2",
            params![routine_id, item_key, status, reason, now_ms],
        )?;
        Ok(n > 0)
    }

    pub fn set_routine_item_pr(
        &self,
        routine_id: &str,
        item_key: &str,
        pr_id: Option<&str>,
        now_ms: i64,
    ) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute(
            "UPDATE routine_items SET pr_id = ?3, updated_at = ?4 WHERE routine_id = ?1 AND item_key = ?2",
            params![routine_id, item_key, pr_id, now_ms],
        )?;
        Ok(n > 0)
    }

    pub fn routine_item_for_session(
        &self,
        routine_id: &str,
        session_id: &str,
    ) -> Result<Option<RoutineItemRow>> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            r#"
            SELECT routine_id, item_key, title, url, status, reason, session_id, pr_id, cwd,
                   metadata_json, created_at, updated_at, dismissed
            FROM routine_items
            WHERE routine_id = ?1 AND session_id = ?2
            "#,
            params![routine_id, session_id],
            map_routine_item,
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn dismiss_routine_item(&self, routine_id: &str, item_key: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute(
            "UPDATE routine_items SET dismissed = 1 WHERE routine_id = ?1 AND item_key = ?2",
            params![routine_id, item_key],
        )?;
        Ok(n > 0)
    }

    // ---- Routines ----

    pub fn upsert_routine(
        &self,
        id: &str,
        dir: &str,
        name: &str,
        now_ms: i64,
    ) -> Result<RoutineDbRow> {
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

    #[allow(clippy::too_many_arguments)]
    pub fn record_routine_run(
        &self,
        routine_id: &str,
        slot: i64,
        manual: bool,
        trigger: &str,
        session_id: Option<&str>,
        session_ids: &[String],
        started_at: i64,
        status: &str,
        reason: Option<&str>,
        logs: &[String],
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let logs_json = serde_json::to_string(logs)?;
        let session_ids_json = serde_json::to_string(session_ids)?;
        conn.execute(
            r#"
            INSERT INTO routine_runs (routine_id, slot, manual, trigger, session_id, session_ids_json, started_at, status, reason, logs_json)
            VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
            "#,
            params![
                routine_id,
                slot,
                if manual { 1 } else { 0 },
                trigger,
                session_id,
                session_ids_json,
                started_at,
                status,
                reason,
                logs_json,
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
            "SELECT id, routine_id, slot, manual, trigger, session_id, session_ids_json, started_at, status, reason, logs_json FROM routine_runs WHERE routine_id = ?1 ORDER BY id DESC",
        )?;
        let rows = stmt.query_map(params![routine_id], |r| {
            let manual = r.get::<_, i64>(3)? != 0;
            let trigger: String = r.get(4)?;
            let session_id: Option<String> = r.get(5)?;
            let session_ids_raw: String = r.get(6)?;
            let mut session_ids: Vec<String> =
                serde_json::from_str(&session_ids_raw).unwrap_or_default();
            if session_ids.is_empty()
                && let Some(ref sid) = session_id
            {
                session_ids.push(sid.clone());
            }
            let logs_raw: String = r.get(10)?;
            let logs: Vec<String> = serde_json::from_str(&logs_raw).unwrap_or_default();
            Ok(RoutineRunRow {
                id: r.get(0)?,
                routine_id: r.get(1)?,
                slot: r.get(2)?,
                manual,
                trigger: if manual && trigger == "cron" {
                    "manual".into()
                } else {
                    trigger
                },
                session_id,
                session_ids,
                started_at: r.get(7)?,
                status: r.get(8)?,
                reason: r.get(9)?,
                logs,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }

    // --------------------------------------------------------
    // Projects (v1 Local-first)
    // --------------------------------------------------------

    pub fn create_project(
        &self,
        id: &str,
        title: &str,
        description: Option<&str>,
        now_ms: i64,
    ) -> Result<ProjectDbRow> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO projects (id, title, description, status, created_at, updated_at)
             VALUES (?1, ?2, ?3, 'open', ?4, ?4)",
            params![id, title, description.unwrap_or(""), now_ms],
        )?;
        conn.query_row(
            "SELECT id, title, description, status, created_at, updated_at
             FROM projects WHERE id = ?1",
            params![id],
            map_project_row,
        )
        .map_err(Into::into)
    }

    pub fn get_project(&self, id: &str) -> Result<Option<ProjectDbRow>> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT id, title, description, status, created_at, updated_at
             FROM projects WHERE id = ?1",
            params![id],
            map_project_row,
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn list_projects(&self, status_filter: Option<ProjectStatus>) -> Result<Vec<ProjectDbRow>> {
        let conn = self.conn.lock().unwrap();
        let mut out = Vec::new();
        if let Some(status) = status_filter {
            let mut stmt = conn.prepare(
                "SELECT id, title, description, status, created_at, updated_at
                 FROM projects WHERE status = ?1
                 ORDER BY updated_at DESC, id ASC",
            )?;
            let rows = stmt.query_map(params![status.as_str()], map_project_row)?;
            for row in rows {
                out.push(row?);
            }
        } else {
            let mut stmt = conn.prepare(
                "SELECT id, title, description, status, created_at, updated_at
                 FROM projects ORDER BY updated_at DESC, id ASC",
            )?;
            let rows = stmt.query_map([], map_project_row)?;
            for row in rows {
                out.push(row?);
            }
        }
        Ok(out)
    }

    pub fn update_project(
        &self,
        id: &str,
        title: Option<&str>,
        description: Option<&str>,
        status: Option<ProjectStatus>,
        now_ms: i64,
    ) -> Result<Option<ProjectDbRow>> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute(
            r#"
            UPDATE projects
            SET title = COALESCE(?2, title),
                description = COALESCE(?3, description),
                status = COALESCE(?4, status),
                updated_at = ?5
            WHERE id = ?1
            "#,
            params![
                id,
                title,
                description,
                status.map(ProjectStatus::as_str),
                now_ms
            ],
        )?;
        if n == 0 {
            return Ok(None);
        }
        conn.query_row(
            "SELECT id, title, description, status, created_at, updated_at
             FROM projects WHERE id = ?1",
            params![id],
            map_project_row,
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn set_session_project(
        &self,
        session_id: &str,
        project_id: Option<&str>,
        origin: Option<ProjectOrigin>,
        now_ms: i64,
    ) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let origin = if project_id.is_some() {
            origin.map(ProjectOrigin::as_str)
        } else {
            None
        };
        let n = conn.execute(
            "UPDATE sessions SET project_id = ?2, project_origin = ?3, updated_at = ?4
             WHERE session_id = ?1",
            params![session_id, project_id, origin, now_ms],
        )?;
        Ok(n > 0)
    }

    pub fn set_room_project(
        &self,
        room_id: &str,
        project_id: Option<&str>,
        origin: Option<ProjectOrigin>,
        now_ms: i64,
    ) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let origin = if project_id.is_some() {
            origin.map(ProjectOrigin::as_str)
        } else {
            None
        };
        let n = conn.execute(
            "UPDATE rooms SET project_id = ?2, project_origin = ?3, updated_at = ?4
             WHERE id = ?1",
            params![room_id, project_id, origin, now_ms],
        )?;
        Ok(n > 0)
    }

    pub fn attach_session_to_project(
        &self,
        session_id: &str,
        project_id: &str,
        origin: ProjectOrigin,
        now_ms: i64,
    ) -> Result<bool> {
        self.set_session_project(session_id, Some(project_id), Some(origin), now_ms)
    }

    pub fn attach_room_to_project(
        &self,
        room_id: &str,
        project_id: &str,
        origin: ProjectOrigin,
        now_ms: i64,
    ) -> Result<bool> {
        self.set_room_project(room_id, Some(project_id), Some(origin), now_ms)
    }

    pub fn detach_session_from_project(&self, session_id: &str, now_ms: i64) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute(
            "UPDATE sessions
             SET project_id = NULL, project_origin = NULL, updated_at = ?2
             WHERE session_id = ?1 AND project_origin = 'attached'",
            params![session_id, now_ms],
        )?;
        Ok(n > 0)
    }

    pub fn detach_room_from_project(&self, room_id: &str, now_ms: i64) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute(
            "UPDATE rooms
             SET project_id = NULL, project_origin = NULL, updated_at = ?2
             WHERE id = ?1 AND project_origin = 'attached'",
            params![room_id, now_ms],
        )?;
        Ok(n > 0)
    }

    /// The project a session belongs to: its direct `sessions.project_id`, otherwise the
    /// project of the room it is a member of.
    pub fn project_of_session(&self, session_id: &str) -> Result<Option<String>> {
        let conn = self.conn.lock().unwrap();
        let direct: Option<Option<String>> = conn
            .query_row(
                "SELECT project_id FROM sessions WHERE session_id = ?1",
                params![session_id],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(Some(project_id)) = direct {
            return Ok(Some(project_id));
        }
        let via_room: Option<String> = conn
            .query_row(
                r#"
                SELECT r.project_id
                FROM room_members rm
                JOIN rooms r ON r.id = rm.room_id
                WHERE rm.session_id = ?1 AND r.project_id IS NOT NULL
                LIMIT 1
                "#,
                params![session_id],
                |r| r.get(0),
            )
            .optional()?;
        Ok(via_room)
    }

    /// Resolves an agent-native session id (or an exact Leash session id) to an active,
    /// non-archived Leash session.
    pub fn resolve_session_by_native(
        &self,
        agent: AgentKind,
        native_id: &str,
    ) -> Result<Option<String>> {
        let conn = self.conn.lock().unwrap();
        let exact: Option<String> = conn
            .query_row(
                "SELECT session_id FROM sessions WHERE session_id = ?1 AND archived_at IS NULL LIMIT 1",
                params![native_id],
                |r| r.get(0),
            )
            .optional()?;
        if exact.is_some() {
            return Ok(exact);
        }
        conn.query_row(
            r#"
            SELECT session_id FROM sessions
            WHERE agent = ?1 AND native_session_id = ?2 AND archived_at IS NULL
            ORDER BY COALESCE(updated_at, created_at, 0) DESC, session_id ASC
            LIMIT 1
            "#,
            params![agent.as_str(), native_id],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .map_err(Into::into)
    }

    /// Moves the promoted session's project link onto its new room so the room counts once.
    pub fn transfer_session_project_to_room(
        &self,
        session_id: &str,
        room_id: &str,
    ) -> Result<bool> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let row: Option<(Option<String>, Option<String>)> = tx
            .query_row(
                "SELECT project_id, project_origin FROM sessions WHERE session_id = ?1",
                params![session_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((project_id, origin)) = row else {
            return Ok(false);
        };
        let transferred = project_id.is_some();
        tx.execute(
            "UPDATE rooms SET project_id = ?2, project_origin = ?3 WHERE id = ?1",
            params![room_id, project_id, origin],
        )?;
        if transferred {
            tx.execute(
                "UPDATE sessions SET project_id = NULL, project_origin = NULL WHERE session_id = ?1",
                params![session_id],
            )?;
        }
        tx.commit()?;
        Ok(transferred)
    }

    /// Archives a session inside a project: pauses its active PR watchers, clears pending
    /// deliveries and marks the session exited instead of deleting its history.
    pub fn archive_session(&self, session_id: &str) -> Result<bool> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let exists: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM sessions WHERE session_id = ?1",
                params![session_id],
                |r| r.get(0),
            )
            .optional()?;
        if exists.is_none() {
            return Ok(false);
        }
        let now = current_time_ms();
        tx.execute(
            "UPDATE prs SET watch_paused = 1
             WHERE session_id = ?1 AND pr_lifecycle = 'open' AND watch_paused = 0",
            params![session_id],
        )?;
        tx.execute(
            "DELETE FROM pending_items WHERE pr_id IN (SELECT id FROM prs WHERE session_id = ?1)",
            params![session_id],
        )?;
        tx.execute(
            r#"
            UPDATE sessions
            SET archived_at = COALESCE(archived_at, ?2),
                state = 'exited',
                agent_running = 0,
                updated_at = ?2
            WHERE session_id = ?1
            "#,
            params![session_id, now],
        )?;
        tx.commit()?;
        Ok(true)
    }

    /// Archives a room and all its member sessions, pausing their active PR watchers.
    pub fn archive_room(&self, room_id: &str) -> Result<bool> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let exists: Option<i64> = tx
            .query_row("SELECT 1 FROM rooms WHERE id = ?1", params![room_id], |r| {
                r.get(0)
            })
            .optional()?;
        if exists.is_none() {
            return Ok(false);
        }
        let now = current_time_ms();
        let member_ids: Vec<String> = {
            let mut stmt = tx.prepare("SELECT session_id FROM room_members WHERE room_id = ?1")?;
            let rows = stmt.query_map(params![room_id], |r| r.get::<_, String>(0))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        tx.execute(
            "UPDATE rooms SET archived_at = COALESCE(archived_at, ?2), updated_at = ?2 WHERE id = ?1",
            params![room_id, now],
        )?;
        for session_id in member_ids {
            tx.execute(
                "UPDATE prs SET watch_paused = 1
                 WHERE session_id = ?1 AND pr_lifecycle = 'open' AND watch_paused = 0",
                params![session_id],
            )?;
            tx.execute(
                "DELETE FROM pending_items WHERE pr_id IN (SELECT id FROM prs WHERE session_id = ?1)",
                params![session_id],
            )?;
            tx.execute(
                r#"
                UPDATE sessions
                SET archived_at = COALESCE(archived_at, ?2),
                    state = 'exited',
                    agent_running = 0,
                    updated_at = ?2
                WHERE session_id = ?1
                "#,
                params![session_id, now],
            )?;
        }
        tx.commit()?;
        Ok(true)
    }

    pub fn is_session_archived(&self, session_id: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let archived: Option<Option<i64>> = conn
            .query_row(
                "SELECT archived_at FROM sessions WHERE session_id = ?1",
                params![session_id],
                |r| r.get(0),
            )
            .optional()?;
        Ok(archived.flatten().is_some())
    }

    pub fn is_room_archived(&self, room_id: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let archived: Option<Option<i64>> = conn
            .query_row(
                "SELECT archived_at FROM rooms WHERE id = ?1",
                params![room_id],
                |r| r.get(0),
            )
            .optional()?;
        Ok(archived.flatten().is_some())
    }

    /// Every session in the project (directly or as a room member), archived included.
    pub fn list_project_sessions(&self, project_id: &str) -> Result<Vec<SessionSummary>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            r#"
            SELECT
              s.session_id, s.agent, s.runtime_kind, s.cwd, s.title, s.state,
              s.paused, s.mode, s.model, s.effort, s.native_session_id,
              s.worktree_path, s.worktree_branch,
              s.eval_cost_usd, s.eval_count, s.created_at, s.updated_at, s.last_error,
              (SELECT COUNT(*) FROM approvals a WHERE a.session_id = s.session_id AND a.resolved_at IS NULL),
              s.usage_json,
              s.config_options_json,
              s.title_source,
              s.manual,
              s.available_commands_json,
              s.project_id, s.project_origin, s.archived_at
            FROM sessions s
            WHERE s.project_id = ?1
               OR s.session_id IN (
                 SELECT rm.session_id FROM room_members rm
                 JOIN rooms r ON r.id = rm.room_id
                 WHERE r.project_id = ?1
               )
            ORDER BY COALESCE(s.updated_at, s.created_at, 0) DESC, s.session_id ASC
            "#,
        )?;
        let rows = stmt.query_map(params![project_id], map_session_summary)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    // --------------------------------------------------------
    // Artifacts (migration 22)
    // --------------------------------------------------------

    pub fn insert_artifact(&self, row: &ArtifactDbRow) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            r#"
            INSERT INTO artifacts (
                id, title, kind, mime_type, filename, original_filename, size_bytes, sha256,
                agent, session_id, room_id, project_id, external_session_id, session_title,
                room_title, created_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
            "#,
            params![
                row.id,
                row.title,
                row.kind.as_str(),
                row.mime_type,
                row.filename,
                row.original_filename,
                row.size_bytes,
                row.sha256,
                row.agent,
                row.session_id,
                row.room_id,
                row.project_id,
                row.external_session_id,
                row.session_title,
                row.room_title,
                row.created_at,
            ],
        )?;
        Ok(())
    }

    pub fn get_artifact(&self, id: &str) -> Result<Option<ArtifactDbRow>> {
        let conn = self.conn.lock().unwrap();
        let sql = format!("SELECT {ARTIFACT_COLUMNS} FROM artifacts a WHERE a.id = ?1");
        conn.query_row(&sql, params![id], map_artifact_row)
            .optional()
            .map_err(Into::into)
    }

    /// Deletes an artifact row and returns the deleted row when it existed.
    pub fn delete_artifact(&self, id: &str) -> Result<Option<ArtifactDbRow>> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let sql = format!("SELECT {ARTIFACT_COLUMNS} FROM artifacts a WHERE a.id = ?1");
        let row = tx
            .query_row(&sql, params![id], map_artifact_row)
            .optional()?;
        if row.is_some() {
            tx.execute("DELETE FROM artifacts WHERE id = ?1", params![id])?;
        }
        tx.commit()?;
        Ok(row)
    }

    /// Lists artifacts newest first and returns `(rows, total_bytes)` where `total_bytes` is
    /// the sum of sizes for every row matching the filters (ignoring limit/offset).
    pub fn list_artifacts(&self, filter: &ArtifactListFilter) -> Result<(Vec<ArtifactDbRow>, i64)> {
        let conn = self.conn.lock().unwrap();
        let mut clauses: Vec<String> = Vec::new();
        let mut values: Vec<rusqlite::types::Value> = Vec::new();

        if let Some(kind) = filter.kind {
            values.push(kind.as_str().to_owned().into());
            clauses.push(format!("a.kind = ?{}", values.len()));
        }
        if let Some(agent) = filter
            .agent
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            values.push(agent.to_owned().into());
            clauses.push(format!("a.agent = ?{}", values.len()));
        }
        if let Some(session_id) = filter
            .session_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            values.push(session_id.to_owned().into());
            clauses.push(format!("a.session_id = ?{}", values.len()));
        }
        if let Some(room_id) = filter
            .room_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            values.push(room_id.to_owned().into());
            clauses.push(format!("a.room_id = ?{}", values.len()));
        }
        if let Some(project_id) = filter
            .project_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            values.push(project_id.to_owned().into());
            clauses.push(project_artifact_predicate(values.len()));
        }
        if let Some(q) = filter
            .q
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            values.push(format!("%{}%", escape_like(q)).into());
            let idx = values.len();
            clauses.push(format!(
                "(a.title LIKE ?{idx} ESCAPE '\\' \
                  OR a.agent LIKE ?{idx} ESCAPE '\\' \
                  OR COALESCE(a.session_title, '') LIKE ?{idx} ESCAPE '\\' \
                  OR COALESCE(a.room_title, '') LIKE ?{idx} ESCAPE '\\' \
                  OR COALESCE(a.original_filename, '') LIKE ?{idx} ESCAPE '\\' \
                  OR a.id LIKE ?{idx} ESCAPE '\\')"
            ));
        }

        let where_sql = if clauses.is_empty() {
            String::new()
        } else {
            format!(" WHERE {}", clauses.join(" AND "))
        };

        let total_bytes: i64 = conn.query_row(
            &format!("SELECT COALESCE(SUM(a.size_bytes), 0) FROM artifacts a{where_sql}"),
            rusqlite::params_from_iter(values.iter()),
            |r| r.get(0),
        )?;

        let limit = filter
            .limit
            .unwrap_or(DEFAULT_ARTIFACT_LIST_LIMIT)
            .clamp(1, MAX_ARTIFACT_LIST_LIMIT) as i64;
        let offset = filter.offset.unwrap_or(0) as i64;
        let sql = format!(
            "SELECT {ARTIFACT_COLUMNS} FROM artifacts a{where_sql} \
             ORDER BY a.created_at DESC, a.id DESC LIMIT ?{} OFFSET ?{}",
            values.len() + 1,
            values.len() + 2
        );
        let mut all_values = values;
        all_values.push(limit.into());
        all_values.push(offset.into());
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt
            .query_map(
                rusqlite::params_from_iter(all_values.iter()),
                map_artifact_row,
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok((rows, total_bytes))
    }

    pub fn list_artifacts_for_session(&self, session_id: &str) -> Result<Vec<ArtifactDbRow>> {
        let conn = self.conn.lock().unwrap();
        let sql = format!(
            "SELECT {ARTIFACT_COLUMNS} FROM artifacts a WHERE a.session_id = ?1 \
             ORDER BY a.created_at DESC, a.id DESC"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params![session_id], map_artifact_row)?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    pub fn list_artifacts_for_room(&self, room_id: &str) -> Result<Vec<ArtifactDbRow>> {
        let conn = self.conn.lock().unwrap();
        let sql = format!(
            "SELECT {ARTIFACT_COLUMNS} FROM artifacts a WHERE a.room_id = ?1 \
             ORDER BY a.created_at DESC, a.id DESC"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params![room_id], map_artifact_row)?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    /// Artifacts belonging to a project via the dynamic union: direct `project_id` link,
    /// direct project sessions (active or archived), project rooms, and member sessions of
    /// project rooms.
    pub fn list_artifacts_for_project(&self, project_id: &str) -> Result<Vec<ArtifactDbRow>> {
        let conn = self.conn.lock().unwrap();
        let predicate = project_artifact_predicate(1);
        let sql = format!(
            "SELECT {ARTIFACT_COLUMNS} FROM artifacts a WHERE {predicate} \
             ORDER BY a.created_at DESC, a.id DESC"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params![project_id], map_artifact_row)?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }
}

const ARTIFACT_COLUMNS: &str = "a.id, a.title, a.kind, a.mime_type, a.filename, a.original_filename, \
    a.size_bytes, a.sha256, a.agent, a.session_id, a.room_id, a.project_id, a.external_session_id, \
    a.session_title, a.room_title, a.created_at";

/// Dynamic project membership predicate for artifacts (placeholders numbered from `param`).
fn project_artifact_predicate(param: usize) -> String {
    format!(
        "(a.project_id = ?{param} \
          OR a.session_id IN (SELECT session_id FROM sessions WHERE project_id = ?{param}) \
          OR a.room_id IN (SELECT id FROM rooms WHERE project_id = ?{param}) \
          OR a.session_id IN (SELECT rm.session_id FROM room_members rm \
                              INNER JOIN rooms r ON r.id = rm.room_id \
                              WHERE r.project_id = ?{param}))"
    )
}

fn escape_like(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

fn artifact_rows_to_summaries(rows: Vec<ArtifactDbRow>) -> Vec<ArtifactSummary> {
    rows.into_iter()
        .map(|row| {
            let url = format!("/artifacts/{}", row.id);
            row.to_summary(url)
        })
        .collect()
}

/// Artifacts that belong to the project only through `session_id`, so detaching that
/// session would hide them from the project view (direct project links, project rooms and
/// project-room membership keep them visible).
fn query_affected_artifacts_for_session_detach(
    conn: &Connection,
    project_id: &str,
    session_id: &str,
) -> Result<Vec<ArtifactSummary>> {
    let sql = format!(
        r#"
        SELECT {ARTIFACT_COLUMNS}
        FROM artifacts a
        WHERE a.session_id = ?2
          AND (a.project_id IS NULL OR a.project_id <> ?1)
          AND (a.room_id IS NULL OR a.room_id NOT IN (
            SELECT id FROM rooms WHERE project_id = ?1
          ))
          AND NOT EXISTS (
            SELECT 1 FROM room_members rm
            JOIN rooms r ON r.id = rm.room_id
            WHERE rm.session_id = a.session_id AND r.project_id = ?1
          )
        ORDER BY a.created_at DESC, a.id DESC
        "#
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt
        .query_map(params![project_id, session_id], map_artifact_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(artifact_rows_to_summaries(rows))
}

/// Artifacts that belong to the project only through `room_id` (its own room link or its
/// member sessions), so detaching that room would hide them from the project view.
fn query_affected_artifacts_for_room_detach(
    conn: &Connection,
    project_id: &str,
    room_id: &str,
) -> Result<Vec<ArtifactSummary>> {
    let sql = format!(
        r#"
        SELECT {ARTIFACT_COLUMNS}
        FROM artifacts a
        WHERE (
            a.room_id = ?2
            OR a.session_id IN (SELECT session_id FROM room_members WHERE room_id = ?2)
          )
          AND (a.project_id IS NULL OR a.project_id <> ?1)
          AND (a.session_id IS NULL OR a.session_id NOT IN (
            SELECT session_id FROM sessions WHERE project_id = ?1
          ))
          AND (a.room_id IS NULL OR a.room_id NOT IN (
            SELECT id FROM rooms WHERE project_id = ?1 AND id <> ?2
          ))
          AND (a.session_id IS NULL OR a.session_id NOT IN (
            SELECT rm.session_id FROM room_members rm
            JOIN rooms r ON r.id = rm.room_id
            WHERE r.project_id = ?1 AND r.id <> ?2
          ))
        ORDER BY a.created_at DESC, a.id DESC
        "#
    );
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt
        .query_map(params![project_id, room_id], map_artifact_row)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(artifact_rows_to_summaries(rows))
}

fn map_artifact_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<ArtifactDbRow> {
    let kind_s: String = r.get(2)?;
    Ok(ArtifactDbRow {
        id: r.get(0)?,
        title: r.get(1)?,
        kind: ArtifactKind::from_str_loose(&kind_s).unwrap_or(ArtifactKind::File),
        mime_type: r.get(3)?,
        filename: r.get(4)?,
        original_filename: r.get(5)?,
        size_bytes: r.get(6)?,
        sha256: r.get(7)?,
        agent: r.get(8)?,
        session_id: r.get(9)?,
        room_id: r.get(10)?,
        project_id: r.get(11)?,
        external_session_id: r.get(12)?,
        session_title: r.get(13)?,
        room_title: r.get(14)?,
        created_at: r.get(15)?,
    })
}

fn map_project_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<ProjectDbRow> {
    let status_s: String = r.get(3)?;
    Ok(ProjectDbRow {
        id: r.get(0)?,
        title: r.get(1)?,
        description: r.get(2)?,
        status: ProjectStatus::from_str_loose(&status_s),
        created_at: r.get(4)?,
        updated_at: r.get(5)?,
    })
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
    backfill_acp_event_cursors(conn)?;
    Ok(())
}

/// One-time backfill for timelines persisted before cursors existed. Idempotent via a `meta`
/// flag; rows with unreadable payloads stay uncursored (and are skipped when loading, as before).
fn backfill_acp_event_cursors(conn: &mut Connection) -> Result<()> {
    let done: Option<String> = conn
        .query_row(
            "SELECT value FROM meta WHERE key = 'acp_event_cursors_backfilled'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    if done.as_deref() == Some("1") {
        return Ok(());
    }
    let tx = conn.transaction()?;
    let rows: Vec<(i64, String)> = {
        let mut stmt = tx.prepare(
            "SELECT id, payload FROM acp_events WHERE cursor IS NULL ORDER BY session_id, id",
        )?;
        let mapped = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
        let mut rows = Vec::new();
        for row in mapped {
            rows.push(row?);
        }
        rows
    };
    for (id, payload) in rows {
        if let Ok(item) = serde_json::from_str::<TimelineItem>(&payload) {
            let cursor = timeline_item_cursor(&item);
            tx.execute(
                "UPDATE acp_events SET cursor = ?1 WHERE id = ?2",
                params![cursor, id],
            )?;
        }
    }
    tx.execute(
        "INSERT INTO meta (key, value) VALUES ('acp_event_cursors_backfilled', '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [],
    )?;
    tx.commit()?;
    Ok(())
}

/// The timestamp a timeline item is stored with.
fn timeline_item_ts(item: &TimelineItem) -> i64 {
    match item {
        TimelineItem::UserMessage { ts_ms, .. }
        | TimelineItem::AgentMessage { ts_ms, .. }
        | TimelineItem::AgentThought { ts_ms, .. }
        | TimelineItem::ToolCall { ts_ms, .. }
        | TimelineItem::PermissionRequest { ts_ms, .. }
        | TimelineItem::ElicitationRequest { ts_ms, .. }
        | TimelineItem::TurnFinished { ts_ms, .. }
        | TimelineItem::Error { ts_ms, .. } => *ts_ms,
    }
}

/// A pending question has no live ACP responder after a reload, so stored pages show it as
/// cancelled rather than leaving it waiting forever.
fn normalize_stored_timeline_item(mut item: TimelineItem) -> TimelineItem {    if let TimelineItem::ElicitationRequest {
        resolved_action, ..
    } = &mut item
        && resolved_action.is_none()
    {
        *resolved_action = Some(ElicitationAction::Cancel);
    }
    item
}

fn sql_limit(limit: usize) -> i64 {
    i64::try_from(limit).unwrap_or(i64::MAX)
}

fn fetch_acp_rows<P: rusqlite::Params>(
    conn: &Connection,
    sql: &str,
    params: P,
) -> Result<Vec<(i64, String)>> {
    let mut stmt = conn.prepare(sql)?;
    let rows = stmt.query_map(params, |r| {
        Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

fn acp_event_anchor_id(
    conn: &Connection,
    session_id: &str,
    cursor: &str,
    prefer_latest: bool,
) -> Result<Option<i64>> {
    let sql = if prefer_latest {
        "SELECT id FROM acp_events WHERE session_id = ?1 AND cursor = ?2 ORDER BY id DESC LIMIT 1"
    } else {
        "SELECT id FROM acp_events WHERE session_id = ?1 AND cursor = ?2 ORDER BY id ASC LIMIT 1"
    };
    conn.query_row(sql, params![session_id, cursor], |r| r.get(0))
        .optional()
        .map_err(Into::into)
}

fn acp_event_exists_before(conn: &Connection, session_id: &str, id: i64) -> Result<bool> {
    let exists: i64 = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM acp_events WHERE session_id = ?1 AND id < ?2)",
        params![session_id, id],
        |r| r.get(0),
    )?;
    Ok(exists != 0)
}

fn acp_event_exists_after(conn: &Connection, session_id: &str, id: i64) -> Result<bool> {
    let exists: i64 = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM acp_events WHERE session_id = ?1 AND id > ?2)",
        params![session_id, id],
        |r| r.get(0),
    )?;
    Ok(exists != 0)
}

fn timeline_page_from_rows(
    conn: &Connection,
    session_id: &str,
    rows: Vec<(i64, String)>,
) -> Result<TimelinePage> {
    let mut items_with_ids = Vec::with_capacity(rows.len());
    for (id, payload) in rows {
        if let Ok(item) = serde_json::from_str::<TimelineItem>(&payload) {
            items_with_ids.push((id, normalize_stored_timeline_item(item)));
        }
    }
    let Some(first) = items_with_ids.first() else {
        return Ok(TimelinePage::empty());
    };
    let Some(last) = items_with_ids.last() else {
        return Ok(TimelinePage::empty());
    };
    let older_exists = acp_event_exists_before(conn, session_id, first.0)?;
    let newer_exists = acp_event_exists_after(conn, session_id, last.0)?;
    let older_offset = older_exists.then(|| timeline_item_cursor(&first.1));
    let newer_offset = newer_exists.then(|| timeline_item_cursor(&last.1));
    let items = items_with_ids.into_iter().map(|(_, item)| item).collect();
    Ok(TimelinePage {
        items,
        older_offset,
        newer_offset,
    })
}

pub(crate) fn current_time_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn pr_repo_key(pr_id: &str) -> String {
    pr_id
        .split_once('#')
        .map(|(repo, _)| repo.to_string())
        .unwrap_or_else(|| pr_id.to_string())
}

const PR_LIST_SELECT: &str = r#"
SELECT
  p.id, p.url, p.agent, p.session_id, p.cwd, p.registered_at, p.last_checked_at,
  p.last_status, p.last_reason, p.title, p.mergeable, p.base_ref,
  p.eval_cost_usd, p.eval_count,
  (SELECT COUNT(*) FROM human_comments h
   WHERE h.pr_id = p.id AND h.gh_resolved = 0 AND h.resolved_at IS NULL),
  s.state, COALESCE(s.paused, 0),
  p.pr_lifecycle, p.watch_paused, p.closed_at
FROM prs p
LEFT JOIN sessions s ON s.session_id = p.session_id
"#;

fn map_pr_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<PrRow> {
    let lifecycle: String = r.get(14)?;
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
        pr_lifecycle: PrLifecycle::from_str_loose(&lifecycle),
        watch_paused: r.get::<_, i64>(15)? != 0,
        closed_at: r.get(16)?,
    })
}

fn map_pr_list_entry(r: &rusqlite::Row<'_>) -> rusqlite::Result<PrListEntry> {
    let lifecycle: String = r.get(17)?;
    let session_paused = r.get::<_, i64>(16)? != 0;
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
            pr_lifecycle: PrLifecycle::from_str_loose(&lifecycle),
            watch_paused: r.get::<_, i64>(18)? != 0,
            closed_at: r.get(19)?,
        },
        human_open: r.get(14)?,
        session_status: r.get(15)?,
        session_paused,
    })
}

fn query_pr_list_entry(conn: &Connection, id: &str) -> Result<Option<PrListEntry>> {
    let sql = format!("{PR_LIST_SELECT} WHERE p.id = ?1");
    conn.query_row(&sql, params![id], map_pr_list_entry)
        .optional()
        .map_err(Into::into)
}

fn prune_orphan_sessions(tx: &rusqlite::Transaction<'_>) -> Result<()> {
    tx.execute(
        r#"
        DELETE FROM sessions
        WHERE manual = 0
          AND project_id IS NULL
          AND archived_at IS NULL
          AND session_id NOT IN (
            SELECT rm.session_id FROM room_members rm
            JOIN rooms r ON r.id = rm.room_id
            WHERE r.project_id IS NOT NULL
          )
          AND session_id NOT IN (
            SELECT session_id FROM prs
            WHERE pr_lifecycle = 'open' AND watch_paused = 0
            UNION SELECT session_id FROM routines WHERE session_id IS NOT NULL
            UNION SELECT session_id FROM routine_items WHERE session_id IS NOT NULL
            UNION SELECT session_id FROM room_members
          )
        "#,
        [],
    )?;
    Ok(())
}

/// `repo#123` from a PR id (`host/owner/repo#123`), the title Leash gives a PR's session.
pub fn pr_title_for_id(id: &str) -> &str {
    id.rsplit('/').next().unwrap_or(id)
}

fn map_session_summary(r: &rusqlite::Row<'_>) -> rusqlite::Result<SessionSummary> {
    let id: String = r.get(0)?;
    let agent_str: String = r.get(1)?;
    let runtime_str: String = r.get(2)?;
    let cwd: String = r.get(3)?;
    let title: Option<String> = r.get(4)?;
    let state_str: String = r.get(5)?;
    let paused: i64 = r.get(6)?;
    let mode: Option<String> = r.get(7)?;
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
    let config_options_json: Option<String> = r.get(20)?;
    let config_options = config_options_json
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Vec<SessionConfigOptionInfo>>(raw).ok())
        .unwrap_or_default();
    let title_source: String = r.get(21)?;
    let manual: i64 = r.get(22)?;
    let available_commands_json: Option<String> = r.get(23)?;
    let available_commands = available_commands_json
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Vec<AgentCommandInfo>>(raw).ok())
        .unwrap_or_default();
    let project_id: Option<String> = r.get(24)?;
    let project_origin: Option<String> = r.get(25)?;
    let project_origin = project_origin.as_deref().and_then(ProjectOrigin::from_str);
    let archived_at: Option<i64> = r.get(26)?;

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
        title: title
            .unwrap_or_else(|| format!("{} · {}", agent.display_name(), &id[..id.len().min(8)])),
        title_source: TitleSource::from_str_loose(&title_source),
        status,
        paused: paused != 0,
        manual: manual != 0,
        mode,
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
        pending_elicitations: 0,
        queued_prompts: 0,
        usage,
        config_options,
        available_commands,
        project_id,
        project_origin,
        archived_at,
    })
}

fn map_routine_item(r: &rusqlite::Row<'_>) -> rusqlite::Result<RoutineItemRow> {
    let meta_raw: Option<String> = r.get(9)?;
    let metadata = meta_raw.and_then(|s| serde_json::from_str(&s).ok());
    Ok(RoutineItemRow {
        routine_id: r.get(0)?,
        item_key: r.get(1)?,
        title: r.get(2)?,
        url: r.get(3)?,
        status: r.get(4)?,
        reason: r.get(5)?,
        session_id: r.get(6)?,
        pr_id: r.get(7)?,
        cwd: r.get(8)?,
        metadata,
        created_at: r.get(10)?,
        updated_at: r.get(11)?,
        dismissed: r.get::<_, i64>(12)? != 0,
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

    // --------------------------------------------------------
    // Bots (Personas & AGENT.md Specs)
    // --------------------------------------------------------

    pub fn list_bots(&self) -> Result<Vec<BotProfile>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, slug, name, avatar, color, agent, model, effort, mode,
                    role, can_edit, instructions_md, instructions_path, created_at, updated_at
             FROM bots ORDER BY name COLLATE NOCASE ASC",
        )?;
        let rows = stmt
            .query_map([], map_bot_profile)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn get_bot(&self, id: &str) -> Result<Option<BotProfile>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, slug, name, avatar, color, agent, model, effort, mode,
                    role, can_edit, instructions_md, instructions_path, created_at, updated_at
             FROM bots WHERE id = ?1",
        )?;
        Ok(stmt.query_row(params![id], map_bot_profile).optional()?)
    }

    pub fn get_bot_by_slug(&self, slug: &str) -> Result<Option<BotProfile>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, slug, name, avatar, color, agent, model, effort, mode,
                    role, can_edit, instructions_md, instructions_path, created_at, updated_at
             FROM bots WHERE slug = ?1",
        )?;
        Ok(stmt.query_row(params![slug], map_bot_profile).optional()?)
    }

    pub fn upsert_bot(&self, bot: &BotProfile) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO bots (
                id, slug, name, avatar, color, agent, model, effort, mode,
                role, can_edit, instructions_md, instructions_path, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
             ON CONFLICT(id) DO UPDATE SET
                slug = excluded.slug,
                name = excluded.name,
                avatar = excluded.avatar,
                color = excluded.color,
                agent = excluded.agent,
                model = excluded.model,
                effort = excluded.effort,
                mode = excluded.mode,
                role = excluded.role,
                can_edit = excluded.can_edit,
                instructions_md = excluded.instructions_md,
                instructions_path = excluded.instructions_path,
                updated_at = excluded.updated_at",
            params![
                bot.id,
                bot.slug,
                bot.name,
                bot.avatar,
                bot.color,
                bot.agent.as_str(),
                bot.model,
                bot.effort,
                bot.mode,
                bot.role,
                if bot.can_edit { 1 } else { 0 },
                bot.instructions_md,
                bot.instructions_path,
                bot.created_at_ms,
                bot.updated_at_ms,
            ],
        )?;
        Ok(())
    }

    pub fn delete_bot(&self, id: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let in_use: i64 = conn.query_row(
            "SELECT COUNT(*) FROM room_members WHERE bot_id = ?1",
            params![id],
            |r| r.get(0),
        )?;
        if in_use > 0 {
            anyhow::bail!(
                "bot is currently a member of {in_use} room(s); remove it from rooms first"
            );
        }
        let n = conn.execute("DELETE FROM bots WHERE id = ?1", params![id])?;
        Ok(n > 0)
    }

    // --------------------------------------------------------
    // Rooms, Members & Ordered Room Messages
    // --------------------------------------------------------

    pub fn list_rooms(&self) -> Result<Vec<RoomDbRow>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, title, cwd, worktree_path, worktree_branch, concurrency_mode,
                    max_bot_hops, paused, created_at, updated_at,
                    project_id, project_origin, archived_at
             FROM rooms WHERE archived_at IS NULL ORDER BY updated_at DESC",
        )?;
        let rows = stmt
            .query_map([], map_room_row)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn list_project_rooms(&self, project_id: &str) -> Result<Vec<RoomDbRow>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, title, cwd, worktree_path, worktree_branch, concurrency_mode,
                    max_bot_hops, paused, created_at, updated_at,
                    project_id, project_origin, archived_at
             FROM rooms WHERE project_id = ?1 ORDER BY updated_at DESC",
        )?;
        let rows = stmt
            .query_map(params![project_id], map_room_row)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn get_room(&self, id: &str) -> Result<Option<RoomDbRow>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, title, cwd, worktree_path, worktree_branch, concurrency_mode,
                    max_bot_hops, paused, created_at, updated_at,
                    project_id, project_origin, archived_at
             FROM rooms WHERE id = ?1",
        )?;
        Ok(stmt.query_row(params![id], map_room_row).optional()?)
    }

    pub fn upsert_room(&self, room: &RoomDbRow) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO rooms (
                id, title, cwd, worktree_path, worktree_branch, concurrency_mode,
                max_bot_hops, paused, created_at, updated_at,
                project_id, project_origin, archived_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
             ON CONFLICT(id) DO UPDATE SET
                title = excluded.title,
                cwd = excluded.cwd,
                worktree_path = excluded.worktree_path,
                worktree_branch = excluded.worktree_branch,
                concurrency_mode = excluded.concurrency_mode,
                max_bot_hops = excluded.max_bot_hops,
                paused = excluded.paused,
                updated_at = excluded.updated_at,
                project_id = COALESCE(excluded.project_id, rooms.project_id),
                project_origin = COALESCE(excluded.project_origin, rooms.project_origin),
                archived_at = COALESCE(excluded.archived_at, rooms.archived_at)",
            params![
                room.id,
                room.title,
                room.cwd,
                room.worktree_path,
                room.worktree_branch,
                room.concurrency_mode.as_str(),
                room.max_bot_hops as i64,
                if room.paused { 1 } else { 0 },
                room.created_at_ms,
                room.updated_at_ms,
                room.project_id,
                room.project_origin.map(ProjectOrigin::as_str),
                room.archived_at,
            ],
        )?;
        Ok(())
    }

    pub fn touch_room(&self, room_id: &str, now_ms: i64) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE rooms SET updated_at = ?2 WHERE id = ?1",
            params![room_id, now_ms],
        )?;
        Ok(())
    }

    pub fn delete_room(&self, room_id: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let n = conn.execute("DELETE FROM rooms WHERE id = ?1", params![room_id])?;
        Ok(n > 0)
    }

    pub fn list_room_members(&self, room_id: &str) -> Result<Vec<RoomMemberDbRow>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT room_id, bot_id, handle, session_id, last_seen_seq, joined_at
             FROM room_members WHERE room_id = ?1 ORDER BY joined_at ASC, handle ASC",
        )?;
        let rows = stmt
            .query_map(params![room_id], map_room_member_row)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn get_room_member_by_session(&self, session_id: &str) -> Result<Option<RoomMemberDbRow>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT room_id, bot_id, handle, session_id, last_seen_seq, joined_at
             FROM room_members WHERE session_id = ?1",
        )?;
        Ok(stmt
            .query_row(params![session_id], map_room_member_row)
            .optional()?)
    }

    pub fn list_all_room_member_session_ids(&self) -> Result<HashSet<String>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT session_id FROM room_members")?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<HashSet<_>>>()?;
        Ok(rows)
    }

    pub fn add_room_member(&self, member: &RoomMemberDbRow) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO room_members (room_id, bot_id, handle, session_id, last_seen_seq, joined_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                member.room_id,
                member.bot_id,
                member.handle,
                member.session_id,
                member.last_seen_seq,
                member.joined_at_ms,
            ],
        )?;
        Ok(())
    }

    pub fn update_room_member_cursor(
        &self,
        room_id: &str,
        handle: &str,
        last_seen_seq: i64,
    ) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE room_members SET last_seen_seq = ?3 WHERE room_id = ?1 AND handle = ?2",
            params![room_id, handle, last_seen_seq],
        )?;
        Ok(())
    }

    pub fn remove_room_member(
        &self,
        room_id: &str,
        handle: &str,
    ) -> Result<Option<RoomMemberDbRow>> {
        let conn = self.conn.lock().unwrap();
        let existing = conn
            .prepare(
                "SELECT room_id, bot_id, handle, session_id, last_seen_seq, joined_at
                 FROM room_members WHERE room_id = ?1 AND handle = ?2",
            )?
            .query_row(params![room_id, handle], map_room_member_row)
            .optional()?;
        if existing.is_some() {
            conn.execute(
                "DELETE FROM room_members WHERE room_id = ?1 AND handle = ?2",
                params![room_id, handle],
            )?;
        }
        Ok(existing)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn append_room_message(
        &self,
        room_id: &str,
        id: &str,
        sender_kind: RoomSenderKind,
        sender_handle: Option<&str>,
        sender_name: Option<&str>,
        sender_session_id: Option<&str>,
        reply_to_msg_id: Option<&str>,
        mentions: &[String],
        text: &str,
        images: &[PromptImage],
        files: &[PromptFile],
        hop_count: i64,
        ts_ms: i64,
    ) -> Result<RoomMessage> {
        let conn = self.conn.lock().unwrap();
        let next_seq: i64 = conn.query_row(
            "SELECT COALESCE(MAX(seq), 0) + 1 FROM room_messages WHERE room_id = ?1",
            params![room_id],
            |r| r.get(0),
        )?;
        let mentions_json = serde_json::to_string(mentions)?;
        let images_json = serde_json::to_string(images)?;
        let files_json = serde_json::to_string(files)?;
        conn.execute(
            "INSERT INTO room_messages (
                room_id, seq, id, sender_kind, sender_handle, sender_name, sender_session_id,
                reply_to_msg_id, mentions_json, text, images_json, files_json, hop_count, ts_ms
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            params![
                room_id,
                next_seq,
                id,
                sender_kind.as_str(),
                sender_handle,
                sender_name,
                sender_session_id,
                reply_to_msg_id,
                mentions_json,
                text,
                images_json,
                files_json,
                hop_count,
                ts_ms,
            ],
        )?;
        conn.execute(
            "UPDATE rooms SET updated_at = ?2 WHERE id = ?1",
            params![room_id, ts_ms],
        )?;
        Ok(RoomMessage {
            room_id: room_id.to_string(),
            seq: next_seq,
            id: id.to_string(),
            sender_kind,
            sender_handle: sender_handle.map(ToString::to_string),
            sender_name: sender_name.map(ToString::to_string),
            sender_session_id: sender_session_id.map(ToString::to_string),
            reply_to_msg_id: reply_to_msg_id.map(ToString::to_string),
            mentions: mentions.to_vec(),
            text: text.to_string(),
            images: images.to_vec(),
            files: files.to_vec(),
            hop_count,
            ts_ms,
        })
    }

    pub fn list_room_messages(&self, room_id: &str) -> Result<Vec<RoomMessage>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT room_id, seq, id, sender_kind, sender_handle, sender_name, sender_session_id,
                    reply_to_msg_id, mentions_json, text, images_json, files_json, hop_count, ts_ms
             FROM room_messages WHERE room_id = ?1 ORDER BY seq ASC",
        )?;
        let rows = stmt
            .query_map(params![room_id], map_room_message)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn list_room_messages_between(
        &self,
        room_id: &str,
        after_seq: i64,
        before_seq: i64,
    ) -> Result<Vec<RoomMessage>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT room_id, seq, id, sender_kind, sender_handle, sender_name, sender_session_id,
                    reply_to_msg_id, mentions_json, text, images_json, files_json, hop_count, ts_ms
             FROM room_messages
             WHERE room_id = ?1 AND seq > ?2 AND seq < ?3
             ORDER BY seq ASC",
        )?;
        let rows = stmt
            .query_map(params![room_id, after_seq, before_seq], map_room_message)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn get_room_message_by_seq(&self, room_id: &str, seq: i64) -> Result<Option<RoomMessage>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT room_id, seq, id, sender_kind, sender_handle, sender_name, sender_session_id,
                    reply_to_msg_id, mentions_json, text, images_json, files_json, hop_count, ts_ms
             FROM room_messages WHERE room_id = ?1 AND seq = ?2",
        )?;
        Ok(stmt
            .query_row(params![room_id, seq], map_room_message)
            .optional()?)
    }

    pub fn get_room_message_by_id(&self, id: &str) -> Result<Option<RoomMessage>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT room_id, seq, id, sender_kind, sender_handle, sender_name, sender_session_id,
                    reply_to_msg_id, mentions_json, text, images_json, files_json, hop_count, ts_ms
             FROM room_messages WHERE id = ?1",
        )?;
        Ok(stmt.query_row(params![id], map_room_message).optional()?)
    }

    pub fn get_last_room_message(&self, room_id: &str) -> Result<Option<RoomMessage>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT room_id, seq, id, sender_kind, sender_handle, sender_name, sender_session_id,
                    reply_to_msg_id, mentions_json, text, images_json, files_json, hop_count, ts_ms
             FROM room_messages WHERE room_id = ?1 ORDER BY seq DESC LIMIT 1",
        )?;
        Ok(stmt
            .query_row(params![room_id], map_room_message)
            .optional()?)
    }
}

fn map_bot_profile(r: &rusqlite::Row<'_>) -> rusqlite::Result<BotProfile> {
    let agent_s: String = r.get(5)?;
    Ok(BotProfile {
        id: r.get(0)?,
        slug: r.get(1)?,
        name: r.get(2)?,
        avatar: r.get(3)?,
        color: r.get(4)?,
        agent: AgentKind::from_str_loose(&agent_s).unwrap_or(AgentKind::Agy),
        model: r.get(6)?,
        effort: r.get(7)?,
        mode: r.get(8)?,
        role: r.get(9)?,
        can_edit: r.get::<_, i64>(10)? != 0,
        instructions_md: r.get(11)?,
        instructions_path: r.get(12)?,
        created_at_ms: r.get(13)?,
        updated_at_ms: r.get(14)?,
    })
}

fn map_room_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<RoomDbRow> {
    let conc_s: String = r.get(5)?;
    let max_hops: i64 = r.get(6)?;
    let origin_s: Option<String> = r.get(11)?;
    Ok(RoomDbRow {
        id: r.get(0)?,
        title: r.get(1)?,
        cwd: r.get(2)?,
        worktree_path: r.get(3)?,
        worktree_branch: r.get(4)?,
        concurrency_mode: RoomConcurrencyMode::from_str_loose(&conc_s),
        max_bot_hops: max_hops.clamp(1, 50) as u32,
        paused: r.get::<_, i64>(7)? != 0,
        created_at_ms: r.get(8)?,
        updated_at_ms: r.get(9)?,
        project_id: r.get(10)?,
        project_origin: origin_s.as_deref().and_then(ProjectOrigin::from_str),
        archived_at: r.get(12)?,
    })
}

fn map_room_member_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<RoomMemberDbRow> {
    Ok(RoomMemberDbRow {
        room_id: r.get(0)?,
        bot_id: r.get(1)?,
        handle: r.get(2)?,
        session_id: r.get(3)?,
        last_seen_seq: r.get(4)?,
        joined_at_ms: r.get(5)?,
    })
}

fn map_room_message(r: &rusqlite::Row<'_>) -> rusqlite::Result<RoomMessage> {
    let kind_s: String = r.get(3)?;
    let mentions_s: String = r.get(8)?;
    let images_s: String = r.get(10)?;
    let files_s: String = r.get(11)?;
    Ok(RoomMessage {
        room_id: r.get(0)?,
        seq: r.get(1)?,
        id: r.get(2)?,
        sender_kind: RoomSenderKind::from_str_loose(&kind_s),
        sender_handle: r.get(4)?,
        sender_name: r.get(5)?,
        sender_session_id: r.get(6)?,
        reply_to_msg_id: r.get(7)?,
        mentions: serde_json::from_str(&mentions_s).unwrap_or_default(),
        text: r.get(9)?,
        images: serde_json::from_str(&images_s).unwrap_or_default(),
        files: serde_json::from_str(&files_s).unwrap_or_default(),
        hop_count: r.get(12)?,
        ts_ms: r.get(13)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::timeline_cursor::fnv1a64;

    #[test]
    fn upgrades_v10_schema_additively_to_latest() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        conn.execute(
            "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
            [],
        )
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
        assert_eq!(store.schema_version().unwrap(), 23);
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
                None,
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
        store
            .update_session_usage("manual-1", &usage, 2500)
            .unwrap();
        let cfg_opts = vec![SessionConfigOptionInfo {
            id: "model".into(),
            name: "Model".into(),
            description: None,
            category: Some("model".into()),
            current_value: "gemini-4-neon".into(),
            options: vec![leash_protocol::SessionConfigChoice {
                value: "gemini-4-neon".into(),
                name: "Gemini 4 Neon".into(),
                description: None,
                group: None,
            }],
        }];
        store
            .update_session_config_options("manual-1", &cfg_opts, 2600)
            .unwrap();
        let loaded = store.get_session("manual-1").unwrap().unwrap();
        assert!(loaded.manual);
        assert_eq!(loaded.usage.as_ref(), Some(&usage));
        assert_eq!(loaded.config_options, cfg_opts);
        let (latest, _) = store
            .latest_session_config_options(loaded.agent)
            .unwrap()
            .expect("the session reported options");
        assert_eq!(latest, cfg_opts);
        let other = if loaded.agent == AgentKind::Codex {
            AgentKind::Claude
        } else {
            AgentKind::Codex
        };
        assert!(
            store
                .latest_session_config_options(other)
                .unwrap()
                .is_none()
        );

        store.delete_pr("github.com/a/b#1").unwrap();
        assert!(store.get_session("manual-1").unwrap().is_some());
        assert!(store.get_session("s1").unwrap().is_none());

        // Web Push subscription persistence
        store
            .upsert_push_subscription(
                "https://push.example/1",
                "p256dh-val",
                "auth-val",
                Some("iPhone"),
                3000,
            )
            .unwrap();
        assert_eq!(store.count_push_subscriptions().unwrap(), 1);
        assert!(
            store
                .delete_push_subscription("https://push.example/1")
                .unwrap()
        );
        assert_eq!(store.count_push_subscriptions().unwrap(), 0);
    }

    #[test]
    fn maps_leash_permission_modes_to_agent_modes() {
        let conn = Connection::open_in_memory().unwrap();
        for sql in &MIGRATIONS[..15] {
            conn.execute_batch(sql).unwrap();
        }
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             INSERT INTO meta (key, value) VALUES ('schema_version', '15');
             INSERT INTO sessions (session_id, agent, cwd, permission_mode) VALUES
               ('ask', 'claude', '/tmp', 'ask'),
               ('edit', 'claude', '/tmp', 'auto_edit'),
               ('all', 'claude', '/tmp', 'auto_all');
             INSERT INTO bots (id, slug, name, agent, permission_mode, created_at, updated_at)
               VALUES ('b1', 'b1', 'B1', 'claude', 'auto_edit', 0, 0);",
        )
        .unwrap();
        let store = Store::init(conn).unwrap();
        let mode = |id: &str| store.get_session(id).unwrap().unwrap().mode;
        assert_eq!(mode("ask"), None);
        assert_eq!(mode("edit").as_deref(), Some("acceptEdits"));
        assert_eq!(mode("all").as_deref(), Some("auto"));
        assert_eq!(
            store.get_bot("b1").unwrap().unwrap().mode.as_deref(),
            Some("acceptEdits")
        );
    }

    #[test]
    fn marks_explicit_session_titles_and_titles_pr_sessions() {
        let conn = Connection::open_in_memory().unwrap();
        for sql in &MIGRATIONS[..16] {
            conn.execute_batch(sql).unwrap();
        }
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             INSERT INTO meta (key, value) VALUES ('schema_version', '16');
             INSERT INTO sessions (session_id, agent, cwd, title) VALUES
               ('generated', 'claude', '/tmp', 'Claude Code · tmp'),
               ('typed', 'claude', '/tmp', 'Fix the login'),
               ('pr', 'claude', '/tmp', NULL),
               ('untitled', 'claude', '/tmp', NULL);
             INSERT INTO prs (id, url, agent, session_id, cwd, registered_at)
               VALUES ('github.com/acme/web#42', 'https://github.com/acme/web/pull/42', 'claude', 'pr', '/tmp', 0);",
        )
        .unwrap();
        let store = Store::init(conn).unwrap();
        let get = |id: &str| store.get_session(id).unwrap().unwrap();
        assert_eq!(get("generated").title_source, TitleSource::Default);
        assert_eq!(get("typed").title_source, TitleSource::Explicit);
        assert_eq!(get("pr").title, "web#42");
        assert_eq!(get("pr").title_source, TitleSource::Explicit);
        assert_eq!(get("untitled").title_source, TitleSource::Default);
    }

    #[test]
    fn agent_titles_never_replace_explicit_ones() {
        let store = Store::init(Connection::open_in_memory().unwrap()).unwrap();
        let create = |id: &str, title: &str, source: TitleSource| {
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
                .unwrap()
        };
        let get = |id: &str| store.get_session(id).unwrap().unwrap();
        create("auto", "Claude Code · tmp", TitleSource::Default);
        create("watch", "web#42", TitleSource::Explicit);

        assert!(
            store
                .set_agent_session_title("auto", "Fix flaky login test")
                .unwrap()
        );
        assert!(
            !store
                .set_agent_session_title("auto", "Fix flaky login test")
                .unwrap()
        );
        assert_eq!(get("auto").title, "Fix flaky login test");
        assert_eq!(get("auto").title_source, TitleSource::Agent);
        assert!(
            !store
                .set_agent_session_title("watch", "Something else")
                .unwrap()
        );
        assert_eq!(get("watch").title, "web#42");

        // Re-creating with a generated default keeps the agent's title.
        create("auto", "Claude Code · tmp", TitleSource::Default);
        assert_eq!(get("auto").title, "Fix flaky login test");

        assert!(store.rename_session("auto", "Login fixes", 5).unwrap());
        assert_eq!(get("auto").title_source, TitleSource::Explicit);
        assert!(
            !store
                .set_agent_session_title("auto", "A newer agent title")
                .unwrap()
        );
        assert_eq!(get("auto").title, "Login fixes");
        assert!(!store.rename_session("missing", "x", 5).unwrap());

        assert!(
            store
                .set_session_worktree("auto", "/tmp/wt-adhoc", Some("feat/adhoc"), 6)
                .unwrap()
        );
        let updated = get("auto");
        assert_eq!(updated.worktree_path.as_deref(), Some("/tmp/wt-adhoc"));
        assert_eq!(updated.worktree_branch.as_deref(), Some("feat/adhoc"));
        store.clear_session_worktree("auto").unwrap();
        let cleared = get("auto");
        assert_eq!(cleared.worktree_path, None);
        assert_eq!(cleared.worktree_branch, None);
    }

    #[test]
    fn pr_sessions_are_titled_repo_and_number() {
        let store = Store::init(Connection::open_in_memory().unwrap()).unwrap();
        store
            .upsert_pr(
                "github.com/acme/web#42",
                "https://github.com/acme/web/pull/42",
                AgentKind::Claude,
                "s1",
                "/tmp",
                1,
                None,
                None,
            )
            .unwrap();
        let session = store.get_session("s1").unwrap().unwrap();
        assert_eq!(session.title, "web#42");
        assert_eq!(session.title_source, TitleSource::Explicit);
    }

    #[test]
    fn stores_one_probed_catalog_per_agent() {
        let store = Store::init(Connection::open_in_memory().unwrap()).unwrap();
        assert!(store.get_agent_catalog(AgentKind::Codex).unwrap().is_none());
        let mut catalog = AgentModelCatalog {
            agent: AgentKind::Codex,
            models: vec![leash_protocol::SessionConfigChoice {
                value: "gpt-5".into(),
                name: "GPT-5".into(),
                description: None,
                group: None,
            }],
            default_model: Some("gpt-5".into()),
            efforts_by_model: Default::default(),
            efforts: Vec::new(),
            default_effort: None,
            modes: Vec::new(),
            default_mode: None,
            source: leash_protocol::AgentCatalogSource::Probe,
            updated_at_ms: Some(10),
            probing: false,
        };
        store.put_agent_catalog(&catalog, 10).unwrap();
        catalog.default_model = None;
        store.put_agent_catalog(&catalog, 20).unwrap();
        let (loaded, at) = store.get_agent_catalog(AgentKind::Codex).unwrap().unwrap();
        assert_eq!(at, 20);
        assert_eq!(loaded, catalog);
        assert!(
            store
                .get_agent_catalog(AgentKind::Claude)
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn persists_bots_rooms_members_and_ordered_messages() {
        let conn = Connection::open_in_memory().unwrap();
        let store = Store::init(conn).unwrap();
        assert_eq!(store.schema_version().unwrap(), 23);

        let bot = BotProfile {
            id: "bot-1".into(),
            slug: "architect".into(),
            name: "Architect".into(),
            avatar: "🏗️".into(),
            color: "sky".into(),
            agent: AgentKind::Agy,
            model: Some("gemini-4-neon".into()),
            effort: Some("high".into()),
            mode: Some("plan".into()),
            role: "System architecture and design".into(),
            can_edit: false,
            instructions_md: "Design clean systems.".into(),
            instructions_path: None,
            created_at_ms: 1000,
            updated_at_ms: 1000,
        };
        store.upsert_bot(&bot).unwrap();
        assert_eq!(store.list_bots().unwrap().len(), 1);
        assert_eq!(
            store.get_bot_by_slug("architect").unwrap().unwrap().id,
            "bot-1"
        );

        store
            .upsert_session(
                "sess-bot-1",
                AgentKind::Agy,
                RuntimeKind::Acp,
                "/tmp/proj",
                Some("Architect"),
                None,
                Some("gemini-4-neon"),
                Some("high"),
                None,
                None,
                true,
                1000,
            )
            .unwrap();

        let room = RoomDbRow {
            id: "room-1".into(),
            title: "Design Room".into(),
            cwd: "/tmp/proj".into(),
            worktree_path: None,
            worktree_branch: None,
            concurrency_mode: RoomConcurrencyMode::Serial,
            max_bot_hops: 6,
            paused: false,
            created_at_ms: 1000,
            updated_at_ms: 1000,
            project_id: None,
            project_origin: None,
            archived_at: None,
        };
        store.upsert_room(&room).unwrap();
        store
            .add_room_member(&RoomMemberDbRow {
                room_id: "room-1".into(),
                bot_id: "bot-1".into(),
                handle: "architect".into(),
                session_id: "sess-bot-1".into(),
                last_seen_seq: 0,
                joined_at_ms: 1000,
            })
            .unwrap();

        // Bot cannot be deleted while active in a room
        assert!(store.delete_bot("bot-1").is_err());

        let m1 = store
            .append_room_message(
                "room-1",
                "msg-1",
                RoomSenderKind::Human,
                None,
                Some("User"),
                None,
                None,
                &["architect".into()],
                "@architect hello",
                &[],
                &[PromptFile {
                    data_b64: "aGVsbG8=".into(),
                    mime_type: "text/plain".into(),
                    name: "notes.txt".into(),
                    size: 5,
                }],
                0,
                1100,
            )
            .unwrap();
        let m2 = store
            .append_room_message(
                "room-1",
                "msg-2",
                RoomSenderKind::Bot,
                Some("architect"),
                Some("Architect"),
                Some("sess-bot-1"),
                Some("msg-1"),
                &[],
                "Hi there!",
                &[],
                &[],
                0,
                1200,
            )
            .unwrap();
        let m3 = store
            .append_room_message(
                "room-1",
                "msg-3",
                RoomSenderKind::Human,
                None,
                Some("User"),
                None,
                None,
                &[],
                "Passive note",
                &[],
                &[],
                0,
                1300,
            )
            .unwrap();

        assert_eq!((m1.seq, m2.seq, m3.seq), (1, 2, 3));
        assert_eq!(m1.files.len(), 1);
        assert_eq!(m1.files[0].name, "notes.txt");
        assert_eq!(m1.files[0].size, 5);
        store
            .update_room_member_cursor("room-1", "architect", 2)
            .unwrap();
        assert_eq!(
            store.list_room_members("room-1").unwrap()[0].last_seen_seq,
            2
        );

        let delta = store.list_room_messages_between("room-1", 0, 3).unwrap();
        assert_eq!(delta.len(), 2);
        assert_eq!(delta[0].seq, 1);
        assert_eq!(delta[1].seq, 2);

        assert!(store.delete_room("room-1").unwrap());
        assert!(store.list_room_messages("room-1").unwrap().is_empty());
        assert!(store.delete_bot("bot-1").unwrap());
    }

    #[test]
    fn handed_off_session_resumes_its_own_conversation() {
        let store = Store::open_in_memory().unwrap();
        store
            .upsert_pr(
                "github.com/a/b#1",
                "https://github.com/a/b/pull/1",
                AgentKind::Claude,
                "claude-sid",
                "/r",
                1,
                None,
                None,
            )
            .unwrap();
        let s = store.get_session("claude-sid").unwrap().unwrap();
        assert_eq!(s.native_session_id.as_deref(), Some("claude-sid"));

        store
            .update_session_runtime_state("claude-sid", "idle", false, Some("acp-native"), None, 2)
            .unwrap();
        store
            .upsert_pr(
                "github.com/a/b#2",
                "https://github.com/a/b/pull/2",
                AgentKind::Claude,
                "claude-sid",
                "/r",
                3,
                None,
                None,
            )
            .unwrap();
        let s = store.get_session("claude-sid").unwrap().unwrap();
        assert_eq!(s.native_session_id.as_deref(), Some("acp-native"));
    }

    #[test]
    fn reload_cancels_unanswered_elicitations() {
        let store = Store::open_in_memory().unwrap();
        let pending = TimelineItem::ElicitationRequest {
            request_id: "q1".into(),
            tool_call_id: None,
            message: "Pick one".into(),
            requested_schema: serde_json::json!({ "type": "object", "properties": {} }),
            resolved_action: None,
            resolved_content: None,
            ts_ms: 5,
        };
        store.append_acp_event("s1", &pending, 5).unwrap();
        let loaded = store.load_acp_timeline("s1").unwrap();
        match &loaded[0] {
            TimelineItem::ElicitationRequest {
                resolved_action, ..
            } => assert_eq!(*resolved_action, Some(ElicitationAction::Cancel)),
            other => panic!("expected elicitation request, got {other:?}"),
        }

        let answered = TimelineItem::ElicitationRequest {
            request_id: "q2".into(),
            tool_call_id: None,
            message: "Pick one".into(),
            requested_schema: serde_json::json!({ "type": "object", "properties": {} }),
            resolved_action: Some(ElicitationAction::Accept),
            resolved_content: Some(serde_json::json!({ "color": "Blue" })),
            ts_ms: 6,
        };
        store.append_acp_event("s1", &answered, 6).unwrap();
        let loaded = store.load_acp_timeline("s1").unwrap();
        match &loaded[1] {
            TimelineItem::ElicitationRequest {
                resolved_action,
                resolved_content,
                ..
            } => {
                assert_eq!(*resolved_action, Some(ElicitationAction::Accept));
                assert_eq!(
                    resolved_content.as_ref(),
                    Some(&serde_json::json!({ "color": "Blue" }))
                );
            }
            other => panic!("expected elicitation request, got {other:?}"),
        }
    }

    #[test]
    fn migration_19_copies_tickets_and_supports_routine_kv_items_and_logs() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute(
            "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
            [],
        )
        .unwrap();
        for (idx, sql) in MIGRATIONS[..18].iter().enumerate() {
            conn.execute_batch(sql).unwrap();
            conn.execute(
                "INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?1)",
                params![(idx + 1).to_string()],
            )
            .unwrap();
        }
        conn.execute(
            "INSERT INTO tickets (key, url, summary, session_id, cwd, picked_at, last_status, last_reason, dismissed, pr_id) VALUES ('ENG-42', 'https://jira.example/browse/ENG-42', 'Fix login', 'sess-1', '/work', 1000, 'started', 'picked', 0, 'github.com/a/b#7')",
            [],
        )
        .unwrap();

        let store = Store::init(conn).unwrap();
        assert_eq!(store.schema_version().unwrap(), 23);

        let migrated = store
            .get_routine_item("jira-tickets", "ENG-42")
            .unwrap()
            .expect("legacy ticket migrated into routine_items");
        assert_eq!(migrated.title, "Fix login");
        assert_eq!(migrated.session_id.as_deref(), Some("sess-1"));
        assert_eq!(migrated.pr_id.as_deref(), Some("github.com/a/b#7"));
        assert_eq!(migrated.status, "started");

        // KV round-trip
        assert_eq!(store.kv_get("oncall", "cursor").unwrap(), None);
        store
            .kv_set("oncall", "cursor", &serde_json::json!({"last": 99}), 2000)
            .unwrap();
        assert_eq!(
            store.kv_get("oncall", "cursor").unwrap(),
            Some(serde_json::json!({"last": 99}))
        );
        assert!(store.kv_delete("oncall", "cursor").unwrap());
        assert_eq!(store.kv_get("oncall", "cursor").unwrap(), None);

        // Item upsert, status update, dismiss
        let item = store
            .upsert_routine_item(
                "oncall",
                "INC-7",
                "API latency spike",
                Some("https://app.incident.io/inc/7"),
                "investigating",
                Some("p99 > 2s"),
                Some("sess-inc"),
                None,
                Some("/work/api"),
                Some(&serde_json::json!({"severity": "high"})),
                3000,
            )
            .unwrap();
        assert_eq!(item.item_key, "INC-7");
        assert!(store.dismiss_routine_item("oncall", "INC-7").unwrap());
        assert!(
            store
                .list_routine_items("oncall", false)
                .unwrap()
                .is_empty()
        );
        assert_eq!(store.list_routine_items("oncall", true).unwrap().len(), 1);

        // Rich routine_runs with trigger, logs, session_ids
        store
            .upsert_routine("oncall", "/tmp/routines/oncall", "On-call", 3000)
            .unwrap();
        store
            .record_routine_run(
                "oncall",
                3000,
                false,
                "interval",
                Some("sess-inc"),
                &["sess-inc".into(), "sess-inc-2".into()],
                3000,
                "ok",
                Some("1 incident found"),
                &["[log] checking incident.io".into()],
            )
            .unwrap();
        let runs = store.routine_runs("oncall").unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].trigger, "interval");
        assert_eq!(runs[0].session_ids, vec!["sess-inc", "sess-inc-2"]);
        assert_eq!(runs[0].logs, vec!["[log] checking incident.io"]);
    }

    #[test]
    fn migration_20_persists_available_commands() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute(
            "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
            [],
        )
        .unwrap();
        for (idx, sql) in MIGRATIONS[..19].iter().enumerate() {
            conn.execute_batch(sql).unwrap();
            conn.execute(
                "INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?1)",
                params![(idx + 1).to_string()],
            )
            .unwrap();
        }
        conn.execute(
            "INSERT INTO sessions (session_id, agent, cwd) VALUES ('s1', 'agy', '/tmp')",
            [],
        )
        .unwrap();

        let store = Store::init(conn).unwrap();
        assert_eq!(store.schema_version().unwrap(), 23);
        assert!(
            store
                .get_session("s1")
                .unwrap()
                .unwrap()
                .available_commands
                .is_empty()
        );

        let commands = vec![
            AgentCommandInfo {
                name: "review".into(),
                description: "Review the changes".into(),
                input_hint: Some("branch or PR".into()),
                kind: leash_protocol::AgentCommandKind::Command,
            },
            AgentCommandInfo {
                name: "grill-me".into(),
                description: "Interview me about the plan".into(),
                input_hint: None,
                kind: leash_protocol::AgentCommandKind::Skill,
            },
        ];
        store
            .update_session_available_commands("s1", &commands, 2000)
            .unwrap();
        assert_eq!(
            store.get_session("s1").unwrap().unwrap().available_commands,
            commands
        );
    }

    fn seed_session(store: &Store, id: &str, agent: AgentKind, manual: bool) {
        store
            .upsert_session(
                id,
                agent,
                RuntimeKind::Acp,
                "/tmp/repo",
                Some(id),
                None,
                None,
                None,
                None,
                None,
                manual,
                1000,
            )
            .unwrap();
    }

    fn seed_pr(store: &Store, id: &str, session_id: &str, now_ms: i64) {
        store
            .upsert_pr(
                id,
                &format!(
                    "https://github.com/acme/web/pull/{}",
                    &id[id.len().saturating_sub(1)..]
                ),
                AgentKind::Claude,
                session_id,
                "/tmp/repo",
                now_ms,
                None,
                None,
            )
            .unwrap();
    }

    fn seed_room(store: &Store, id: &str, project_id: Option<&str>, origin: Option<ProjectOrigin>) {
        store
            .upsert_room(&RoomDbRow {
                id: id.into(),
                title: id.into(),
                cwd: "/tmp/repo".into(),
                worktree_path: None,
                worktree_branch: None,
                concurrency_mode: RoomConcurrencyMode::Serial,
                max_bot_hops: 6,
                paused: false,
                created_at_ms: 1000,
                updated_at_ms: 1000,
                project_id: project_id.map(str::to_string),
                project_origin: origin,
                archived_at: None,
            })
            .unwrap();
    }

    fn add_member(store: &Store, room_id: &str, session_id: &str) {
        store
            .conn
            .lock()
            .unwrap()
            .execute(
                "INSERT OR IGNORE INTO bots (id, slug, name, agent, created_at, updated_at)
                 VALUES ('bot-1', 'bot-1', 'Bot', 'claude', 1000, 1000)",
                [],
            )
            .unwrap();
        store
            .add_room_member(&RoomMemberDbRow {
                room_id: room_id.into(),
                bot_id: "bot-1".into(),
                handle: format!("handle-{session_id}"),
                session_id: session_id.into(),
                last_seen_seq: 0,
                joined_at_ms: 1000,
            })
            .unwrap();
    }

    fn artifact_id(tag: &str) -> String {
        format!("{tag:0>32}").to_ascii_lowercase()
    }

    #[allow(clippy::too_many_arguments)]
    fn artifact_row(
        id: &str,
        kind: ArtifactKind,
        agent: &str,
        session_id: Option<&str>,
        room_id: Option<&str>,
        project_id: Option<&str>,
        created_at: i64,
    ) -> ArtifactDbRow {
        ArtifactDbRow {
            id: id.to_owned(),
            title: format!("Title {id}"),
            kind,
            mime_type: kind.default_mime_type().to_owned(),
            filename: format!("{id}.{}", kind.default_extension()),
            original_filename: Some(format!("{id}.txt")),
            size_bytes: 10,
            sha256: "0".repeat(64),
            agent: agent.to_owned(),
            session_id: session_id.map(str::to_owned),
            room_id: room_id.map(str::to_owned),
            project_id: project_id.map(str::to_owned),
            external_session_id: None,
            session_title: None,
            room_title: None,
            created_at,
        }
    }

    #[test]
    fn migration_21_upgrades_v20_with_orphan_pr_backfill() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        conn.execute(
            "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
            [],
        )
        .unwrap();
        for sql in &MIGRATIONS[..20] {
            conn.execute_batch(sql).unwrap();
        }
        conn.execute(
            "INSERT INTO meta (key, value) VALUES ('schema_version', '20')",
            [],
        )
        .unwrap();
        conn.execute_batch(
            "INSERT INTO sessions (session_id, agent, cwd) VALUES ('s1', 'claude', '/tmp');
             INSERT INTO prs (id, url, agent, session_id, cwd, registered_at) VALUES
               ('github.com/acme/web#1', 'https://github.com/acme/web/pull/1', 'claude', 's1', '/tmp', 1000),
               ('github.com/acme/web#2', 'https://github.com/acme/web/pull/2', 'claude', 'ghost-session', '/tmp', 2000);",
        )
        .unwrap();

        let store = Store::init(conn).unwrap();
        assert_eq!(store.schema_version().unwrap(), 23);

        // The valid PR is backfilled; the orphan is ignored without violating the FK.
        assert_eq!(
            store
                .list_session_ids_for_pr("github.com/acme/web#1")
                .unwrap(),
            vec!["s1".to_string()]
        );
        assert!(
            store
                .list_session_ids_for_pr("github.com/acme/web#2")
                .unwrap()
                .is_empty()
        );
        let upgraded = store.get_pr("github.com/acme/web#1").unwrap().unwrap();
        assert_eq!(upgraded.pr_lifecycle, PrLifecycle::Open);
        assert!(!upgraded.watch_paused);
        assert_eq!(upgraded.closed_at, None);

        // New tables/columns are usable after upgrade.
        let project = store
            .create_project("p1", "Upgrade", Some("desc"), 3000)
            .unwrap();
        assert_eq!(project.status, ProjectStatus::Open);
    }

    #[test]
    fn project_of_session_covers_direct_and_room_members_and_transfer() {
        let store = Store::open_in_memory().unwrap();
        store.create_project("p1", "One", None, 100).unwrap();
        store
            .create_project("p2", "Two", Some("second"), 200)
            .unwrap();

        seed_session(&store, "s-direct", AgentKind::Claude, true);
        seed_session(&store, "s-bot", AgentKind::Agy, false);
        seed_room(&store, "r1", None, None);
        add_member(&store, "r1", "s-bot");

        assert_eq!(store.project_of_session("s-direct").unwrap(), None);
        store
            .attach_session_to_project("s-direct", "p1", ProjectOrigin::Created, 300)
            .unwrap();
        assert_eq!(
            store.project_of_session("s-direct").unwrap().as_deref(),
            Some("p1")
        );
        // `created` sessions cannot be detached.
        assert!(!store.detach_session_from_project("s-direct", 400).unwrap());
        assert_eq!(
            store.project_of_session("s-direct").unwrap().as_deref(),
            Some("p1")
        );

        // Room membership resolves through rooms.project_id.
        assert_eq!(store.project_of_session("s-bot").unwrap(), None);
        store
            .attach_room_to_project("r1", "p2", ProjectOrigin::Attached, 300)
            .unwrap();
        assert_eq!(
            store.project_of_session("s-bot").unwrap().as_deref(),
            Some("p2")
        );

        // `attached` sessions can be detached.
        seed_session(&store, "s-attached", AgentKind::Codex, true);
        store
            .attach_session_to_project("s-attached", "p1", ProjectOrigin::Attached, 300)
            .unwrap();
        assert_eq!(
            store.project_of_session("s-attached").unwrap().as_deref(),
            Some("p1")
        );
        assert!(
            store
                .detach_session_from_project("s-attached", 400)
                .unwrap()
        );
        assert_eq!(store.project_of_session("s-attached").unwrap(), None);

        // `attached` rooms can be detached too.
        assert!(store.detach_room_from_project("r1", 400).unwrap());
        assert_eq!(store.project_of_session("s-bot").unwrap(), None);

        // Promote-to-room moves the link from session to room.
        store
            .attach_session_to_project("s-direct", "p2", ProjectOrigin::Created, 500)
            .unwrap();
        seed_room(&store, "r2", None, None);
        assert!(
            store
                .transfer_session_project_to_room("s-direct", "r2")
                .unwrap()
        );
        let room = store.get_room("r2").unwrap().unwrap();
        assert_eq!(room.project_id.as_deref(), Some("p2"));
        assert_eq!(room.project_origin, Some(ProjectOrigin::Created));
        assert_eq!(store.project_of_session("s-direct").unwrap(), None);
        add_member(&store, "r2", "s-direct");
        assert_eq!(
            store.project_of_session("s-direct").unwrap().as_deref(),
            Some("p2")
        );

        // Project CRUD/filtering
        store
            .update_project(
                "p1",
                Some("Renamed"),
                Some(""),
                Some(ProjectStatus::Completed),
                600,
            )
            .unwrap()
            .unwrap();
        let updated = store.get_project("p1").unwrap().unwrap();
        assert_eq!(updated.title, "Renamed");
        assert_eq!(updated.description, "");
        assert_eq!(updated.status, ProjectStatus::Completed);
        assert_eq!(
            store
                .list_projects(Some(ProjectStatus::Completed))
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            store
                .list_projects(Some(ProjectStatus::Open))
                .unwrap()
                .len(),
            1
        );
        assert_eq!(store.list_projects(None).unwrap().len(), 2);
    }

    #[test]
    fn resolve_session_by_native_matches_active_non_archived_sessions() {
        let store = Store::open_in_memory().unwrap();
        seed_session(&store, "s1", AgentKind::Claude, true);
        store
            .update_session_runtime_state("s1", "idle", false, Some("native-1"), None, 2000)
            .unwrap();

        assert_eq!(
            store
                .resolve_session_by_native(AgentKind::Claude, "native-1")
                .unwrap()
                .as_deref(),
            Some("s1")
        );
        assert_eq!(
            store
                .resolve_session_by_native(AgentKind::Claude, "s1")
                .unwrap()
                .as_deref(),
            Some("s1")
        );
        assert_eq!(
            store
                .resolve_session_by_native(AgentKind::Codex, "native-1")
                .unwrap(),
            None
        );
        assert_eq!(
            store
                .resolve_session_by_native(AgentKind::Claude, "missing")
                .unwrap(),
            None
        );

        store.archive_session("s1").unwrap();
        assert_eq!(
            store
                .resolve_session_by_native(AgentKind::Claude, "native-1")
                .unwrap(),
            None
        );
        assert_eq!(
            store
                .resolve_session_by_native(AgentKind::Claude, "s1")
                .unwrap(),
            None
        );
    }

    #[test]
    fn pr_lifecycle_scopes_pause_terminal_and_resume() {
        let store = Store::open_in_memory().unwrap();
        seed_session(&store, "s1", AgentKind::Claude, true);
        seed_session(&store, "s2", AgentKind::Claude, true);
        seed_pr(&store, "github.com/acme/web#1", "s1", 1000);
        seed_pr(&store, "github.com/acme/web#2", "s2", 1001);

        let p1 = store.get_pr("github.com/acme/web#1").unwrap().unwrap();
        assert_eq!(p1.pr_lifecycle, PrLifecycle::Open);
        assert!(!p1.watch_paused);
        assert_eq!(p1.closed_at, None);
        assert_eq!(
            store
                .list_session_ids_for_pr("github.com/acme/web#1")
                .unwrap(),
            vec!["s1".to_string()]
        );

        // Pause keeps the row but moves it out of the active scope.
        assert!(store.pause_pr_watch("github.com/acme/web#2").unwrap());
        let ids = |scope: PrScope| -> Vec<String> {
            store
                .list_prs_by_scope(scope)
                .unwrap()
                .into_iter()
                .map(|e| e.pr.id)
                .collect()
        };
        assert_eq!(ids(PrScope::Active), vec!["github.com/acme/web#1"]);
        assert_eq!(ids(PrScope::Paused), vec!["github.com/acme/web#2"]);
        assert!(ids(PrScope::Closed).is_empty());
        assert_eq!(ids(PrScope::All).len(), 2);
        assert_eq!(store.list_active_watched_prs().unwrap().len(), 1);

        // Terminal transition reports true only on the first transition.
        assert!(
            store
                .mark_pr_terminal("github.com/acme/web#1", PrLifecycle::Merged, 5000)
                .unwrap()
        );
        assert!(
            !store
                .mark_pr_terminal("github.com/acme/web#1", PrLifecycle::Merged, 6000)
                .unwrap()
        );
        let p1 = store.get_pr("github.com/acme/web#1").unwrap().unwrap();
        assert_eq!(p1.pr_lifecycle, PrLifecycle::Merged);
        assert!(p1.watch_paused);
        assert_eq!(p1.closed_at, Some(5000));
        assert!(ids(PrScope::Active).is_empty());
        assert_eq!(ids(PrScope::Closed), vec!["github.com/acme/web#1"]);
        assert_eq!(ids(PrScope::Paused), vec!["github.com/acme/web#2"]);

        // Resuming an `open` PR unpauses it, clears closed_at and re-bases the active owner
        // while preserving both historical session links.
        assert!(store.pause_pr_watch("github.com/acme/web#2").unwrap());
        assert!(
            store
                .resume_pr_watch("github.com/acme/web#2", "s1")
                .unwrap()
        );
        let p2 = store.get_pr("github.com/acme/web#2").unwrap().unwrap();
        assert_eq!(p2.pr_lifecycle, PrLifecycle::Open);
        assert!(!p2.watch_paused);
        assert_eq!(p2.closed_at, None);
        assert_eq!(p2.session_id, "s1");
        let mut links = store
            .list_session_ids_for_pr("github.com/acme/web#2")
            .unwrap();
        links.sort();
        assert_eq!(links, vec!["s1".to_string(), "s2".to_string()]);

        // Pausing for a session clears pending deliveries of its active PRs.
        seed_pr(&store, "github.com/acme/web#3", "s2", 1002);
        {
            let conn = store.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO pending_items (pr_id, item_id, session_id, payload, reason, created_at)
                 VALUES ('github.com/acme/web#3', 'i1', 's2', '{}', 'review', 1000)",
                [],
            )
            .unwrap();
        }
        assert_eq!(store.pause_prs_for_session("s2").unwrap(), 1);
        let p3 = store.get_pr("github.com/acme/web#3").unwrap().unwrap();
        assert!(p3.watch_paused);
        assert!(store.pending_for_session("s2").unwrap().is_empty());
    }

    #[test]
    fn detach_preview_reports_only_prs_without_another_project_session() {
        let store = Store::open_in_memory().unwrap();
        store.create_project("p1", "Project", None, 100).unwrap();
        seed_session(&store, "s1", AgentKind::Claude, true);
        seed_session(&store, "s2", AgentKind::Claude, true);
        seed_session(&store, "s3", AgentKind::Claude, true);
        store
            .attach_session_to_project("s1", "p1", ProjectOrigin::Attached, 200)
            .unwrap();
        store
            .attach_session_to_project("s2", "p1", ProjectOrigin::Attached, 200)
            .unwrap();
        store
            .attach_session_to_project("s3", "p1", ProjectOrigin::Attached, 200)
            .unwrap();

        seed_pr(&store, "github.com/acme/web#1", "s1", 300); // only s1
        seed_pr(&store, "github.com/acme/web#2", "s1", 301); // s1 + s2
        store
            .link_session_pr("s2", "github.com/acme/web#2")
            .unwrap();
        seed_pr(&store, "github.com/acme/web#3", "s3", 302); // only s3

        // Single-session PRs are affected; shared ones are not.
        let preview = store.detach_preview_for_session("p1", "s1").unwrap();
        assert!(preview.can_detach);
        assert_eq!(
            preview
                .affected_prs
                .iter()
                .map(|e| e.pr.id.as_str())
                .collect::<Vec<_>>(),
            vec!["github.com/acme/web#1"]
        );
        // s2 only touches a PR shared with s1, so detaching s2 affects nothing.
        let preview = store.detach_preview_for_session("p1", "s2").unwrap();
        assert!(preview.can_detach);
        assert!(preview.affected_prs.is_empty());
        let preview = store.detach_preview_for_session("p1", "s3").unwrap();
        assert_eq!(
            preview
                .affected_prs
                .iter()
                .map(|e| e.pr.id.as_str())
                .collect::<Vec<_>>(),
            vec!["github.com/acme/web#3"]
        );

        // `created` sessions cannot be detached.
        store
            .set_session_project("s3", Some("p1"), Some(ProjectOrigin::Created), 400)
            .unwrap();
        let preview = store.detach_preview_for_session("p1", "s3").unwrap();
        assert!(!preview.can_detach);
        assert!(preview.reason.is_some());
        assert!(preview.affected_prs.is_empty());

        // Room preview: PRs touched only by the room's members are affected; a PR also linked
        // to a session outside the room in the same project is preserved.
        seed_session(&store, "sb1", AgentKind::Agy, false);
        seed_session(&store, "sb2", AgentKind::Agy, false);
        seed_room(&store, "r1", Some("p1"), Some(ProjectOrigin::Attached));
        add_member(&store, "r1", "sb1");
        add_member(&store, "r1", "sb2");
        seed_pr(&store, "github.com/acme/web#4", "sb1", 500);
        seed_pr(&store, "github.com/acme/web#5", "sb2", 501);
        store
            .link_session_pr("s1", "github.com/acme/web#5")
            .unwrap();

        let preview = store.detach_preview_for_room("p1", "r1").unwrap();
        assert!(preview.can_detach);
        assert_eq!(
            preview
                .affected_prs
                .iter()
                .map(|e| e.pr.id.as_str())
                .collect::<Vec<_>>(),
            vec!["github.com/acme/web#4"]
        );
    }

    #[test]
    fn archive_session_and_room_pause_watchers_and_block_pruning() {
        let store = Store::open_in_memory().unwrap();
        store.create_project("p1", "Project", None, 100).unwrap();

        // Direct project session (created): no active PR, pruned only if not protected.
        seed_session(&store, "s-proj", AgentKind::Claude, false);
        store
            .attach_session_to_project("s-proj", "p1", ProjectOrigin::Created, 200)
            .unwrap();

        // Archived session with an active PR watcher.
        seed_session(&store, "s-archive", AgentKind::Claude, false);
        store
            .attach_session_to_project("s-archive", "p1", ProjectOrigin::Created, 200)
            .unwrap();
        seed_pr(&store, "github.com/acme/web#1", "s-archive", 300);
        assert!(store.archive_session("s-archive").unwrap());
        assert!(store.is_session_archived("s-archive").unwrap());
        let archived = store.get_session("s-archive").unwrap().unwrap();
        assert_eq!(archived.status, SessionStatus::Exited);
        assert!(archived.archived_at.is_some());
        assert!(
            store
                .get_pr("github.com/acme/web#1")
                .unwrap()
                .unwrap()
                .watch_paused
        );

        // Archived sessions disappear from default lists but stay in project detail.
        assert!(
            store
                .list_sessions()
                .unwrap()
                .iter()
                .all(|s| s.id != "s-archive")
        );
        assert!(
            store
                .list_project_sessions("p1")
                .unwrap()
                .iter()
                .any(|s| s.id == "s-archive")
        );

        // Room with a member session watching a PR.
        seed_room(&store, "r1", Some("p1"), Some(ProjectOrigin::Created));
        seed_session(&store, "s-bot", AgentKind::Agy, false);
        add_member(&store, "r1", "s-bot");
        seed_pr(&store, "github.com/acme/web#2", "s-bot", 400);
        assert!(store.archive_room("r1").unwrap());
        assert!(store.is_room_archived("r1").unwrap());
        let room = store.get_room("r1").unwrap().unwrap();
        assert!(room.archived_at.is_some());
        assert!(store.is_session_archived("s-bot").unwrap());
        assert!(
            store
                .get_pr("github.com/acme/web#2")
                .unwrap()
                .unwrap()
                .watch_paused
        );
        assert!(store.list_rooms().unwrap().iter().all(|r| r.id != "r1"));
        assert_eq!(store.list_project_rooms("p1").unwrap().len(), 1);
        // Membership in a project room still protects the session and resolves its project.
        assert_eq!(
            store.project_of_session("s-bot").unwrap().as_deref(),
            Some("p1")
        );

        // Orphan non-project session whose only PR was paused (cascade from unwatch) is pruned.
        seed_session(&store, "s-orphan-paused", AgentKind::Claude, false);
        seed_pr(&store, "github.com/acme/web#3", "s-orphan-paused", 500);
        store.pause_pr_watch("github.com/acme/web#3").unwrap();

        // Orphan non-project session with an active PR watcher survives.
        seed_session(&store, "s-orphan-active", AgentKind::Claude, false);
        seed_pr(&store, "github.com/acme/web#4", "s-orphan-active", 501);

        // Trigger prune via a no-op delete_pr.
        assert!(!store.delete_pr("github.com/acme/web#999").unwrap());

        assert!(store.get_session("s-orphan-paused").unwrap().is_none());
        assert!(store.get_session("s-orphan-active").unwrap().is_some());
        assert!(store.get_session("s-proj").unwrap().is_some());
        assert!(store.get_session("s-archive").unwrap().is_some());
        assert!(store.get_session("s-bot").unwrap().is_some());

        // Once the watcher's PR becomes terminal/paused, the orphan is pruned on the next pass.
        assert!(
            store
                .mark_pr_terminal("github.com/acme/web#4", PrLifecycle::Closed, 9000)
                .unwrap()
        );
        assert!(!store.delete_pr("github.com/acme/web#999").unwrap());
        // Its PR is now terminal/paused, so it no longer protects the session.
        assert!(store.get_session("s-orphan-active").unwrap().is_none());
    }

    #[test]
    fn artifacts_crud_filters_search_pagination_and_total_bytes() {
        let store = Store::open_in_memory().unwrap();
        assert_eq!(store.schema_version().unwrap(), 23);
        seed_session(&store, "s1", AgentKind::Claude, true);
        seed_session(&store, "s2", AgentKind::Opencode, true);
        seed_room(&store, "r1", None, None);

        let a1 = artifact_id("a1");
        let a2 = artifact_id("b2");
        let a3 = artifact_id("c3");
        let mut row1 = artifact_row(
            &a1,
            ArtifactKind::Html,
            "claude",
            Some("s1"),
            None,
            None,
            1000,
        );
        row1.title = "Quarterly Report".into();
        row1.size_bytes = 100;
        row1.session_title = Some("Auth migration".into());
        row1.original_filename = Some("quarterly.html".into());
        let mut row2 = artifact_row(
            &a2,
            ArtifactKind::Markdown,
            "opencode",
            Some("s2"),
            None,
            None,
            2000,
        );
        row2.title = "Release Notes".into();
        row2.size_bytes = 250;
        row2.room_title = Some("Design Room".into());
        row2.original_filename = Some("notes.md".into());
        let mut row3 = artifact_row(
            &a3,
            ArtifactKind::Image,
            "claude",
            None,
            Some("r1"),
            None,
            3000,
        );
        row3.title = "Architecture Diagram".into();
        row3.size_bytes = 400;
        row3.original_filename = Some("diagram.png".into());

        store.insert_artifact(&row1).unwrap();
        store.insert_artifact(&row2).unwrap();
        store.insert_artifact(&row3).unwrap();

        let loaded = store.get_artifact(&a1).unwrap().unwrap();
        assert_eq!(loaded.title, "Quarterly Report");
        assert_eq!(loaded.kind, ArtifactKind::Html);
        assert_eq!(loaded.mime_type, "text/html; charset=utf-8");
        assert_eq!(loaded.filename, format!("{a1}.html"));
        assert_eq!(loaded.original_filename.as_deref(), Some("quarterly.html"));
        assert_eq!(loaded.size_bytes, 100);
        assert_eq!(loaded.session_id.as_deref(), Some("s1"));
        assert_eq!(loaded.session_title.as_deref(), Some("Auth migration"));
        assert_eq!(loaded.created_at, 1000);
        assert!(store.get_artifact(&artifact_id("ff")).unwrap().is_none());

        // Newest first, total_bytes sums the matching rows.
        let (all, total) = store
            .list_artifacts(&ArtifactListFilter::default())
            .unwrap();
        assert_eq!(
            all.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
            vec![a3.as_str(), a2.as_str(), a1.as_str()]
        );
        assert_eq!(total, 750);

        // Kind and agent filters.
        let (html, total) = store
            .list_artifacts(&ArtifactListFilter {
                kind: Some(ArtifactKind::Html),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(html.len(), 1);
        assert_eq!(html[0].id, a1);
        assert_eq!(total, 100);
        let (by_agent, total) = store
            .list_artifacts(&ArtifactListFilter {
                agent: Some("claude".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(by_agent.len(), 2);
        assert_eq!(total, 500);

        // Session and room filters.
        let (by_session, _) = store
            .list_artifacts(&ArtifactListFilter {
                session_id: Some("s2".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(by_session.len(), 1);
        assert_eq!(by_session[0].id, a2);
        let (by_room, total) = store
            .list_artifacts(&ArtifactListFilter {
                room_id: Some("r1".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(by_room.len(), 1);
        assert_eq!(by_room[0].id, a3);
        assert_eq!(total, 400);

        // Text search covers title, agent, session/room titles, original filename and id.
        for (q, expected) in [
            ("report", a1.as_str()),
            ("opencode", a2.as_str()),
            ("auth migration", a1.as_str()),
            ("design room", a2.as_str()),
            ("diagram.png", a3.as_str()),
            (a2.as_str(), a2.as_str()),
        ] {
            let (hits, _) = store
                .list_artifacts(&ArtifactListFilter {
                    q: Some(q.into()),
                    ..Default::default()
                })
                .unwrap();
            assert_eq!(
                hits.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
                vec![expected],
                "q={q}"
            );
        }
        // LIKE wildcards in the query are matched literally.
        let (wild, _) = store
            .list_artifacts(&ArtifactListFilter {
                q: Some("%".into()),
                ..Default::default()
            })
            .unwrap();
        assert!(wild.is_empty());

        // Pagination keeps total_bytes for the full matching set.
        let (page, total) = store
            .list_artifacts(&ArtifactListFilter {
                limit: Some(1),
                offset: Some(1),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(page.len(), 1);
        assert_eq!(page[0].id, a2);
        assert_eq!(total, 750);

        // list_artifacts_for_session / room.
        assert_eq!(
            store
                .list_artifacts_for_session("s1")
                .unwrap()
                .iter()
                .map(|r| r.id.as_str())
                .collect::<Vec<_>>(),
            vec![a1.as_str()]
        );
        assert_eq!(
            store
                .list_artifacts_for_room("r1")
                .unwrap()
                .iter()
                .map(|r| r.id.as_str())
                .collect::<Vec<_>>(),
            vec![a3.as_str()]
        );

        // Delete returns the removed row once and None afterwards.
        let deleted = store.delete_artifact(&a2).unwrap().unwrap();
        assert_eq!(deleted.id, a2);
        assert!(store.get_artifact(&a2).unwrap().is_none());
        assert!(store.delete_artifact(&a2).unwrap().is_none());
        let (_, total) = store
            .list_artifacts(&ArtifactListFilter::default())
            .unwrap();
        assert_eq!(total, 500);
    }

    #[test]
    fn artifacts_for_project_uses_dynamic_union() {
        let store = Store::open_in_memory().unwrap();
        store
            .create_project("p1", "Project One", None, 100)
            .unwrap();
        store
            .create_project("p2", "Project Two", None, 100)
            .unwrap();

        // Direct project session (active) and archived direct project session.
        seed_session(&store, "s-direct", AgentKind::Claude, true);
        store
            .attach_session_to_project("s-direct", "p1", ProjectOrigin::Created, 200)
            .unwrap();
        seed_session(&store, "s-arch", AgentKind::Claude, true);
        store
            .attach_session_to_project("s-arch", "p2", ProjectOrigin::Created, 200)
            .unwrap();
        store.archive_session("s-arch").unwrap();

        // Project room with two member sessions.
        seed_room(&store, "r1", Some("p1"), Some(ProjectOrigin::Created));
        seed_session(&store, "s-bot1", AgentKind::Agy, false);
        seed_session(&store, "s-bot2", AgentKind::Agy, false);
        add_member(&store, "r1", "s-bot1");
        add_member(&store, "r1", "s-bot2");

        // Room outside the project.
        seed_room(&store, "r-out", None, None);
        seed_session(&store, "s-out", AgentKind::Agy, false);
        add_member(&store, "r-out", "s-out");

        let direct = artifact_id("01");
        let session = artifact_id("02");
        let archived = artifact_id("03");
        let room = artifact_id("04");
        let member = artifact_id("05");
        let outsider = artifact_id("06");
        let other_project = artifact_id("07");

        store
            .insert_artifact(&artifact_row(
                &direct,
                ArtifactKind::File,
                "claude",
                None,
                None,
                Some("p1"),
                1000,
            ))
            .unwrap();
        store
            .insert_artifact(&artifact_row(
                &session,
                ArtifactKind::Html,
                "claude",
                Some("s-direct"),
                None,
                None,
                2000,
            ))
            .unwrap();
        store
            .insert_artifact(&artifact_row(
                &archived,
                ArtifactKind::Markdown,
                "claude",
                Some("s-arch"),
                None,
                None,
                1500,
            ))
            .unwrap();
        store
            .insert_artifact(&artifact_row(
                &room,
                ArtifactKind::Image,
                "agy",
                None,
                Some("r1"),
                None,
                3000,
            ))
            .unwrap();
        store
            .insert_artifact(&artifact_row(
                &member,
                ArtifactKind::Video,
                "agy",
                Some("s-bot1"),
                None,
                None,
                4000,
            ))
            .unwrap();
        store
            .insert_artifact(&artifact_row(
                &outsider,
                ArtifactKind::File,
                "agy",
                Some("s-out"),
                Some("r-out"),
                None,
                5000,
            ))
            .unwrap();
        store
            .insert_artifact(&artifact_row(
                &other_project,
                ArtifactKind::File,
                "codex",
                None,
                None,
                Some("p2"),
                6000,
            ))
            .unwrap();

        // Newest first; includes direct, direct session, archived direct session, room link
        // and room member session link.
        let ids =
            |rows: Vec<ArtifactDbRow>| -> Vec<String> { rows.into_iter().map(|r| r.id).collect() };
        assert_eq!(
            ids(store.list_artifacts_for_project("p1").unwrap()),
            vec![
                member.clone(),
                room.clone(),
                session.clone(),
                direct.clone()
            ]
        );
        assert_eq!(
            ids(store.list_artifacts_for_project("p2").unwrap()),
            vec![other_project.clone(), archived.clone()]
        );

        // Listing with project_id filter uses the same dynamic union (and combines with q).
        let (listed, total) = store
            .list_artifacts(&ArtifactListFilter {
                project_id: Some("p1".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(
            ids(listed),
            vec![
                member.clone(),
                room.clone(),
                session.clone(),
                direct.clone()
            ]
        );
        // 5 bytes each? helper uses size_bytes = 10.
        assert_eq!(total, 40);
        let (filtered, _) = store
            .list_artifacts(&ArtifactListFilter {
                project_id: Some("p1".into()),
                kind: Some(ArtifactKind::Html),
                ..Default::default()
            })
            .unwrap();
        assert_eq!(ids(filtered), vec![session]);
    }

    #[test]
    fn artifact_deletes_null_links_but_keep_row_and_snapshots() {
        let store = Store::open_in_memory().unwrap();
        // Explicitly verify FK enforcement is on for ON DELETE SET NULL.
        {
            let conn = store.conn.lock().unwrap();
            let enabled: i64 = conn
                .query_row("PRAGMA foreign_keys", [], |r| r.get(0))
                .unwrap();
            assert_eq!(enabled, 1);
        }
        store.create_project("p1", "Project", None, 100).unwrap();
        seed_session(&store, "s1", AgentKind::Claude, true);
        store
            .attach_session_to_project("s1", "p1", ProjectOrigin::Created, 200)
            .unwrap();
        seed_room(&store, "r1", Some("p1"), Some(ProjectOrigin::Created));

        let id = artifact_id("a1");
        let mut row = artifact_row(
            &id,
            ArtifactKind::Html,
            "claude",
            Some("s1"),
            Some("r1"),
            Some("p1"),
            500,
        );
        row.session_title = Some("Session snapshot".into());
        row.room_title = Some("Room snapshot".into());
        row.external_session_id = Some("ext-1".into());
        store.insert_artifact(&row).unwrap();

        assert!(store.delete_session("s1").unwrap());
        let after_session = store.get_artifact(&id).unwrap().unwrap();
        assert_eq!(after_session.session_id, None);
        assert_eq!(
            after_session.session_title.as_deref(),
            Some("Session snapshot")
        );
        assert_eq!(after_session.room_id.as_deref(), Some("r1"));
        assert_eq!(after_session.project_id.as_deref(), Some("p1"));
        assert_eq!(after_session.title, row.title);
        assert_eq!(after_session.sha256, row.sha256);
        assert_eq!(after_session.agent, "claude");

        assert!(store.delete_room("r1").unwrap());
        let after_room = store.get_artifact(&id).unwrap().unwrap();
        assert_eq!(after_room.room_id, None);
        assert_eq!(after_room.room_title.as_deref(), Some("Room snapshot"));
        assert_eq!(after_room.project_id.as_deref(), Some("p1"));

        {
            let conn = store.conn.lock().unwrap();
            conn.execute("DELETE FROM projects WHERE id = 'p1'", [])
                .unwrap();
        }
        let after_project = store.get_artifact(&id).unwrap().unwrap();
        assert_eq!(after_project.project_id, None);
        assert_eq!(after_project.external_session_id.as_deref(), Some("ext-1"));
        assert_eq!(after_project.title, row.title);
        assert_eq!(
            after_project.session_title.as_deref(),
            Some("Session snapshot")
        );
        assert_eq!(after_project.room_title.as_deref(), Some("Room snapshot"));
    }

    #[test]
    fn detach_preview_reports_affected_artifacts_for_session_and_room() {
        let store = Store::open_in_memory().unwrap();
        store.create_project("p1", "Project", None, 100).unwrap();

        // Sessions attached to the project.
        seed_session(&store, "s1", AgentKind::Claude, true);
        store
            .attach_session_to_project("s1", "p1", ProjectOrigin::Attached, 200)
            .unwrap();
        seed_session(&store, "s-rm", AgentKind::Claude, true);
        store
            .attach_session_to_project("s-rm", "p1", ProjectOrigin::Attached, 200)
            .unwrap();

        // Project room r1 with member s-rm (also directly attached) and sb1/sb2.
        seed_room(&store, "r1", Some("p1"), Some(ProjectOrigin::Attached));
        add_member(&store, "r1", "s-rm");
        seed_session(&store, "sb1", AgentKind::Agy, false);
        seed_session(&store, "sb2", AgentKind::Agy, false);
        add_member(&store, "r1", "sb1");
        add_member(&store, "r1", "sb2");
        // sb2 is also directly attached to the project.
        store
            .attach_session_to_project("sb2", "p1", ProjectOrigin::Attached, 200)
            .unwrap();

        // Another project room (created, cannot be detached) keeps its own artifacts.
        seed_room(&store, "r2", Some("p1"), Some(ProjectOrigin::Created));

        let a_only_session = artifact_id("a1");
        let a_project_direct = artifact_id("a2");
        let a_project_room = artifact_id("a3");
        let a_room_member = artifact_id("a4");

        store
            .insert_artifact(&artifact_row(
                &a_only_session,
                ArtifactKind::Html,
                "claude",
                Some("s1"),
                None,
                None,
                1000,
            ))
            .unwrap();
        store
            .insert_artifact(&artifact_row(
                &a_project_direct,
                ArtifactKind::Html,
                "claude",
                Some("s1"),
                None,
                Some("p1"),
                1100,
            ))
            .unwrap();
        store
            .insert_artifact(&artifact_row(
                &a_project_room,
                ArtifactKind::Html,
                "claude",
                Some("s1"),
                Some("r2"),
                None,
                1200,
            ))
            .unwrap();
        store
            .insert_artifact(&artifact_row(
                &a_room_member,
                ArtifactKind::Markdown,
                "claude",
                Some("s-rm"),
                None,
                None,
                1300,
            ))
            .unwrap();

        let preview = store.detach_preview_for_session("p1", "s1").unwrap();
        assert!(preview.can_detach);
        assert_eq!(
            preview
                .affected_artifacts
                .iter()
                .map(|a| a.id.as_str())
                .collect::<Vec<_>>(),
            vec![a_only_session.as_str()]
        );
        // Summary carries the relative url.
        assert_eq!(
            preview.affected_artifacts[0].url,
            format!("/artifacts/{a_only_session}")
        );

        // s-rm is also a member of project room r1, so its artifacts stay in the project.
        let preview = store.detach_preview_for_session("p1", "s-rm").unwrap();
        assert!(preview.can_detach);
        assert!(preview.affected_artifacts.is_empty());

        // Room detach: artifacts linked only via r1 (room link or member session) are affected.
        let b_member = artifact_id("b1");
        let b_room_link = artifact_id("b2");
        let b_project_direct = artifact_id("b3");
        let b_other_room = artifact_id("b4");
        let b_direct_session = artifact_id("b5");

        store
            .insert_artifact(&artifact_row(
                &b_member,
                ArtifactKind::Html,
                "agy",
                Some("sb1"),
                None,
                None,
                2000,
            ))
            .unwrap();
        store
            .insert_artifact(&artifact_row(
                &b_room_link,
                ArtifactKind::Image,
                "agy",
                None,
                Some("r1"),
                None,
                2100,
            ))
            .unwrap();
        store
            .insert_artifact(&artifact_row(
                &b_project_direct,
                ArtifactKind::File,
                "agy",
                Some("sb1"),
                None,
                Some("p1"),
                2200,
            ))
            .unwrap();
        store
            .insert_artifact(&artifact_row(
                &b_other_room,
                ArtifactKind::File,
                "agy",
                Some("sb1"),
                Some("r2"),
                None,
                2300,
            ))
            .unwrap();
        store
            .insert_artifact(&artifact_row(
                &b_direct_session,
                ArtifactKind::Video,
                "agy",
                Some("sb2"),
                None,
                None,
                2400,
            ))
            .unwrap();

        let preview = store.detach_preview_for_room("p1", "r1").unwrap();
        assert!(preview.can_detach);
        assert_eq!(
            preview
                .affected_artifacts
                .iter()
                .map(|a| a.id.as_str())
                .collect::<Vec<_>>(),
            vec![b_room_link.as_str(), b_member.as_str()]
        );

        // Failed previews carry an empty affected list.
        let invalid = store.detach_preview_for_room("p1", "r2").unwrap();
        assert!(!invalid.can_detach);
        assert!(invalid.affected_artifacts.is_empty());
        let missing = store.detach_preview_for_session("p1", "nope").unwrap();
        assert!(!missing.can_detach);
        assert!(missing.affected_artifacts.is_empty());
    }

    fn agent_msg(id: &str, ts_ms: i64) -> TimelineItem {
        TimelineItem::AgentMessage {
            id: id.to_string(),
            text: format!("text {id}"),
            ts_ms,
        }
    }

    fn page_ids(page: &TimelinePage) -> Vec<String> {
        page.items
            .iter()
            .map(|item| match item {
                TimelineItem::AgentMessage { id, .. } => id.clone(),
                TimelineItem::UserMessage { id, .. } => format!("user:{id}"),
                other => panic!("unexpected timeline item {other:?}"),
            })
            .collect()
    }

    #[test]
    fn migration_23_adds_cursors_and_backfills_existing_timeline_events() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute(
            "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
            [],
        )
        .unwrap();
        for sql in &MIGRATIONS[..22] {
            conn.execute_batch(sql).unwrap();
        }
        conn.execute(
            "INSERT INTO meta (key, value) VALUES ('schema_version', '22')",
            [],
        )
        .unwrap();
        let legacy = [
            TimelineItem::UserMessage {
                id: "u1".into(),
                text: "hello".into(),
                images: Vec::new(),
                files: Vec::new(),
                source: Default::default(),
                ts_ms: 10,
            },
            agent_msg("a1", 20),
            TimelineItem::Error {
                message: "boom".into(),
                ts_ms: 30,
            },
            TimelineItem::ElicitationRequest {
                request_id: "q1".into(),
                tool_call_id: None,
                message: "pick".into(),
                requested_schema: serde_json::json!({}),
                resolved_action: None,
                resolved_content: None,
                ts_ms: 40,
            },
        ];
        for (index, item) in legacy.iter().enumerate() {
            conn.execute(
                "INSERT INTO acp_events (session_id, ts, payload) VALUES (?1, ?2, ?3)",
                params!["s1", index as i64, serde_json::to_string(item).unwrap()],
            )
            .unwrap();
        }
        conn.execute(
            "INSERT INTO acp_events (session_id, ts, payload) VALUES ('s1', 50, 'not json')",
            [],
        )
        .unwrap();

        let store = Store::init(conn).unwrap();
        assert_eq!(store.schema_version().unwrap(), 23);
        let cursors: Vec<Option<String>> = {
            let conn = store.conn.lock().unwrap();
            let mut stmt = conn
                .prepare("SELECT cursor FROM acp_events ORDER BY session_id, id")
                .unwrap();
            let rows = stmt
                .query_map([], |r| r.get::<_, Option<String>>(0))
                .unwrap();
            rows.map(|row| row.unwrap()).collect()
        };
        assert_eq!(
            cursors,
            vec![
                Some("user:u1".into()),
                Some("agent:a1".into()),
                Some(format!("err:30:{:016x}", fnv1a64(b"boom"))),
                Some("ask:q1".into()),
                None,
            ]
        );

        // Backfilled cursors are usable for pagination, and unreadable rows are skipped.
        let page = store
            .load_acp_timeline_page(
                "s1",
                &TimelinePageQuery::Before {
                    cursor: "agent:a1".into(),
                    limit: 5,
                },
            )
            .unwrap()
            .unwrap();
        assert_eq!(page_ids(&page), vec!["user:u1"]);
        assert_eq!(page.older_offset, None);
        assert_eq!(page.newer_offset.as_deref(), Some("user:u1"));

        // The backfill is marked done and is a no-op on later opens/migrations.
        let done: Option<String> = store
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT value FROM meta WHERE key = 'acp_event_cursors_backfilled'",
                [],
                |r| r.get(0),
            )
            .optional()
            .unwrap();
        assert_eq!(done.as_deref(), Some("1"));
    }

    #[test]
    fn paginates_timeline_latest_before_after_around_with_offsets() {
        let store = Store::open_in_memory().unwrap();
        for i in 0..10 {
            store
                .append_acp_event("s1", &agent_msg(&format!("m{i}"), i as i64 + 1), i as i64)
                .unwrap();
        }
        store
            .append_acp_event("s2", &agent_msg("other", 1), 1)
            .unwrap();

        let latest = store
            .load_acp_timeline_page("s1", &TimelinePageQuery::Latest { limit: 3 })
            .unwrap()
            .unwrap();
        assert_eq!(page_ids(&latest), vec!["m7", "m8", "m9"]);
        assert_eq!(latest.older_offset.as_deref(), Some("agent:m7"));
        assert_eq!(latest.newer_offset, None);

        let latest_all = store
            .load_acp_timeline_page("s1", &TimelinePageQuery::Latest { limit: 50 })
            .unwrap()
            .unwrap();
        assert_eq!(page_ids(&latest_all).len(), 10);
        assert_eq!(latest_all.older_offset, None);
        assert_eq!(latest_all.newer_offset, None);

        let before = store
            .load_acp_timeline_page(
                "s1",
                &TimelinePageQuery::Before {
                    cursor: "agent:m5".into(),
                    limit: 3,
                },
            )
            .unwrap()
            .unwrap();
        assert_eq!(page_ids(&before), vec!["m2", "m3", "m4"]);
        assert_eq!(before.older_offset.as_deref(), Some("agent:m2"));
        assert_eq!(before.newer_offset.as_deref(), Some("agent:m4"));

        let before_edge = store
            .load_acp_timeline_page(
                "s1",
                &TimelinePageQuery::Before {
                    cursor: "agent:m1".into(),
                    limit: 3,
                },
            )
            .unwrap()
            .unwrap();
        assert_eq!(page_ids(&before_edge), vec!["m0"]);
        assert_eq!(before_edge.older_offset, None);
        assert_eq!(before_edge.newer_offset.as_deref(), Some("agent:m0"));

        let before_start = store
            .load_acp_timeline_page(
                "s1",
                &TimelinePageQuery::Before {
                    cursor: "agent:m0".into(),
                    limit: 3,
                },
            )
            .unwrap()
            .unwrap();
        assert!(before_start.items.is_empty());
        assert_eq!(before_start.older_offset, None);
        assert_eq!(before_start.newer_offset, None);

        let after = store
            .load_acp_timeline_page(
                "s1",
                &TimelinePageQuery::After {
                    cursor: "agent:m5".into(),
                    limit: 3,
                },
            )
            .unwrap()
            .unwrap();
        assert_eq!(page_ids(&after), vec!["m6", "m7", "m8"]);
        assert_eq!(after.older_offset.as_deref(), Some("agent:m6"));
        assert_eq!(after.newer_offset.as_deref(), Some("agent:m8"));

        let after_tail = store
            .load_acp_timeline_page(
                "s1",
                &TimelinePageQuery::After {
                    cursor: "agent:m8".into(),
                    limit: 3,
                },
            )
            .unwrap()
            .unwrap();
        assert_eq!(page_ids(&after_tail), vec!["m9"]);
        assert_eq!(after_tail.older_offset.as_deref(), Some("agent:m9"));
        assert_eq!(after_tail.newer_offset, None);

        let after_end = store
            .load_acp_timeline_page(
                "s1",
                &TimelinePageQuery::After {
                    cursor: "agent:m9".into(),
                    limit: 3,
                },
            )
            .unwrap()
            .unwrap();
        assert!(after_end.items.is_empty());
        assert_eq!(after_end.older_offset, None);
        assert_eq!(after_end.newer_offset, None);

        let around = store
            .load_acp_timeline_page(
                "s1",
                &TimelinePageQuery::Around {
                    cursor: "agent:m5".into(),
                    limit: 5,
                },
            )
            .unwrap()
            .unwrap();
        assert_eq!(page_ids(&around), vec!["m3", "m4", "m5", "m6", "m7"]);
        assert_eq!(around.older_offset.as_deref(), Some("agent:m3"));
        assert_eq!(around.newer_offset.as_deref(), Some("agent:m7"));

        let around_even = store
            .load_acp_timeline_page(
                "s1",
                &TimelinePageQuery::Around {
                    cursor: "agent:m5".into(),
                    limit: 4,
                },
            )
            .unwrap()
            .unwrap();
        assert_eq!(page_ids(&around_even), vec!["m4", "m5", "m6", "m7"]);
        assert_eq!(around_even.older_offset.as_deref(), Some("agent:m4"));
        assert_eq!(around_even.newer_offset.as_deref(), Some("agent:m7"));

        let around_one = store
            .load_acp_timeline_page(
                "s1",
                &TimelinePageQuery::Around {
                    cursor: "agent:m5".into(),
                    limit: 1,
                },
            )
            .unwrap()
            .unwrap();
        assert_eq!(page_ids(&around_one), vec!["m5"]);
        assert_eq!(around_one.older_offset.as_deref(), Some("agent:m5"));
        assert_eq!(around_one.newer_offset.as_deref(), Some("agent:m5"));

        let around_start = store
            .load_acp_timeline_page(
                "s1",
                &TimelinePageQuery::Around {
                    cursor: "agent:m0".into(),
                    limit: 5,
                },
            )
            .unwrap()
            .unwrap();
        assert_eq!(page_ids(&around_start), vec!["m0", "m1", "m2"]);
        assert_eq!(around_start.older_offset, None);
        assert_eq!(around_start.newer_offset.as_deref(), Some("agent:m2"));

        // limit = 0 yields an empty page without offsets.
        for query in [
            TimelinePageQuery::Latest { limit: 0 },
            TimelinePageQuery::Before {
                cursor: "agent:m5".into(),
                limit: 0,
            },
            TimelinePageQuery::After {
                cursor: "agent:m5".into(),
                limit: 0,
            },
            TimelinePageQuery::Around {
                cursor: "agent:m5".into(),
                limit: 0,
            },
        ] {
            let page = store.load_acp_timeline_page("s1", &query).unwrap().unwrap();
            assert!(page.items.is_empty(), "query {query:?}");
            assert_eq!(page.older_offset, None);
            assert_eq!(page.newer_offset, None);
        }

        // Unknown cursors (including ones only present in another session) return None.
        for query in [
            TimelinePageQuery::Before {
                cursor: "agent:nope".into(),
                limit: 3,
            },
            TimelinePageQuery::After {
                cursor: "agent:nope".into(),
                limit: 3,
            },
            TimelinePageQuery::Around {
                cursor: "agent:nope".into(),
                limit: 3,
            },
            TimelinePageQuery::Before {
                cursor: "agent:other".into(),
                limit: 3,
            },
            TimelinePageQuery::Before {
                cursor: "agent:nope".into(),
                limit: 0,
            },
        ] {
            assert!(
                store
                    .load_acp_timeline_page("s1", &query)
                    .unwrap()
                    .is_none(),
                "query {query:?} should not resolve"
            );
        }
    }

    #[test]
    fn page_queries_normalize_pending_elicitations() {
        let store = Store::open_in_memory().unwrap();
        let ask = |request_id: &str, action: Option<ElicitationAction>, ts: i64| {
            TimelineItem::ElicitationRequest {
                request_id: request_id.into(),
                tool_call_id: None,
                message: "Pick one".into(),
                requested_schema: serde_json::json!({ "type": "object", "properties": {} }),
                resolved_action: action,
                resolved_content: None,
                ts_ms: ts,
            }
        };
        store
            .append_acp_event("s1", &ask("q1", None, 1), 1)
            .unwrap();
        store
            .append_acp_event("s1", &ask("q2", Some(ElicitationAction::Accept), 2), 2)
            .unwrap();

        let page = store
            .load_acp_timeline_page("s1", &TimelinePageQuery::Latest { limit: 10 })
            .unwrap()
            .unwrap();
        assert_eq!(page.items.len(), 2);
        match &page.items[0] {
            TimelineItem::ElicitationRequest {
                resolved_action, ..
            } => assert_eq!(*resolved_action, Some(ElicitationAction::Cancel)),
            other => panic!("expected elicitation request, got {other:?}"),
        }
        match &page.items[1] {
            TimelineItem::ElicitationRequest {
                resolved_action, ..
            } => assert_eq!(*resolved_action, Some(ElicitationAction::Accept)),
            other => panic!("expected elicitation request, got {other:?}"),
        }
    }

    #[test]
    fn pagination_cursors_stay_valid_after_concurrent_appends() {
        let store = Store::open_in_memory().unwrap();
        for i in 0..5 {
            store
                .append_acp_event("s1", &agent_msg(&format!("m{i}"), i as i64 + 1), i as i64)
                .unwrap();
        }
        let page1 = store
            .load_acp_timeline_page("s1", &TimelinePageQuery::Latest { limit: 3 })
            .unwrap()
            .unwrap();
        assert_eq!(page_ids(&page1), vec!["m2", "m3", "m4"]);
        assert_eq!(page1.older_offset.as_deref(), Some("agent:m2"));
        assert_eq!(page1.newer_offset, None);

        // New events arrive after the first page was served.
        store
            .append_acp_event("s1", &agent_msg("m5", 6), 6)
            .unwrap();
        store
            .append_acp_event("s1", &agent_msg("m6", 7), 7)
            .unwrap();

        let older = store
            .load_acp_timeline_page(
                "s1",
                &TimelinePageQuery::Before {
                    cursor: page1.older_offset.clone().unwrap(),
                    limit: 3,
                },
            )
            .unwrap()
            .unwrap();
        assert_eq!(page_ids(&older), vec!["m0", "m1"]);
        assert_eq!(older.older_offset, None);
        assert_eq!(older.newer_offset.as_deref(), Some("agent:m1"));

        let newer = store
            .load_acp_timeline_page(
                "s1",
                &TimelinePageQuery::After {
                    cursor: "agent:m4".into(),
                    limit: 5,
                },
            )
            .unwrap()
            .unwrap();
        assert_eq!(page_ids(&newer), vec!["m5", "m6"]);
        assert_eq!(newer.older_offset.as_deref(), Some("agent:m5"));
        assert_eq!(newer.newer_offset, None);

        // Older page + first page + newer page cover the whole timeline without gaps or dupes.
        let mut combined = page_ids(&older);
        combined.extend(page_ids(&page1));
        combined.extend(page_ids(&newer));
        assert_eq!(combined, vec!["m0", "m1", "m2", "m3", "m4", "m5", "m6"]);
    }

    #[test]
    fn replace_timeline_stores_cursors_for_new_rows() {
        let store = Store::open_in_memory().unwrap();
        let items = vec![
            TimelineItem::UserMessage {
                id: "u1".into(),
                text: "hello".into(),
                images: Vec::new(),
                files: Vec::new(),
                source: Default::default(),
                ts_ms: 1,
            },
            agent_msg("a1", 2),
        ];
        store.replace_acp_timeline("s1", &items).unwrap();
        {
            let conn = store.conn.lock().unwrap();
            let mut stmt = conn
                .prepare("SELECT cursor FROM acp_events WHERE session_id = 's1' ORDER BY id")
                .unwrap();
            let rows = stmt
                .query_map([], |r| r.get::<_, Option<String>>(0))
                .unwrap();
            let cursors: Vec<_> = rows.map(|row| row.unwrap()).collect();
            assert_eq!(
                cursors,
                vec![Some("user:u1".into()), Some("agent:a1".into())]
            );
        }
        let page = store
            .load_acp_timeline_page("s1", &TimelinePageQuery::Latest { limit: 1 })
            .unwrap()
            .unwrap();
        assert_eq!(page_ids(&page), vec!["a1"]);
        assert_eq!(page.older_offset.as_deref(), Some("agent:a1"));
        assert_eq!(page.newer_offset, None);

        // Replacing again rewrites rows and keeps cursors usable.
        store
            .replace_acp_timeline("s1", &[agent_msg("b1", 3), agent_msg("b2", 4)])
            .unwrap();
        let page = store
            .load_acp_timeline_page(
                "s1",
                &TimelinePageQuery::Before {
                    cursor: "agent:b2".into(),
                    limit: 5,
                },
            )
            .unwrap()
            .unwrap();
        assert_eq!(page_ids(&page), vec!["b1"]);
        assert_eq!(page.newer_offset.as_deref(), Some("agent:b1"));
    }

    #[test]
    fn sync_acp_timeline_appends_and_updates_without_duplicating() {
        let store = Store::open_in_memory().unwrap();
        store
            .replace_acp_timeline("s1", &[agent_msg("a1", 1), agent_msg("a2", 2)])
            .unwrap();
        let edited = TimelineItem::AgentMessage {
            id: "a2".into(),
            text: "edited".into(),
            ts_ms: 2,
        };
        let payload = serde_json::to_string(&edited).unwrap();
        store
            .sync_acp_timeline("s1", &[agent_msg("a3", 3)], &[("agent:a2".into(), payload)])
            .unwrap();

        let loaded = store.load_acp_timeline("s1").unwrap();
        assert_eq!(loaded.len(), 3);
        assert!(matches!(
            &loaded[1],
            TimelineItem::AgentMessage { id, text, .. } if id == "a2" && text == "edited"
        ));
        assert!(matches!(&loaded[2], TimelineItem::AgentMessage { id, .. } if id == "a3"));

        // An unknown cursor updates nothing and inserts nothing.
        store
            .sync_acp_timeline("s1", &[], &[("agent:nope".into(), "{}".into())])
            .unwrap();
        assert_eq!(store.load_acp_timeline("s1").unwrap().len(), 3);
    }
}
