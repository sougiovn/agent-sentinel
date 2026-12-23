use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Result, anyhow, bail};
use leash_core::bots::{discover_bot_spec_files, normalize_bot_handle};
use leash_core::db::{RoomDbRow, RoomMemberDbRow, Store};
use leash_protocol::{
    AddRoomMemberRequest, AgentKind, BotProfile, CreateBotRequest, CreateRoomRequest, DaemonEvent,
    DeltaKind, PendingApproval, PendingElicitation, ProjectOrigin, PromoteSessionToRoomRequest,
    PromptSource, RoomConcurrencyMode, RoomDetail, RoomHandoffPause, RoomMemberSummary,
    RoomMessage, RoomSenderKind, RoomSummary, SendRoomMessageRequest, SendRoomMessageResult,
    SessionStatus, SessionSummary, SyncBotFilesRequest, SyncBotFilesResult, TimelineItem,
    UpdateBotRequest, UpdateRoomRequest,
};
use tokio::sync::{Mutex, broadcast};
use tracing::{info, warn};
use uuid::Uuid;

use crate::notify::{emit_notification, room_route};
use crate::traits::AgentRuntime;

const DEFAULT_MAX_CATCHUP_CHARS: usize = 16_000;
const VERBATIM_TAIL_MESSAGES: usize = 10;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedMentions {
    pub handles: Vec<String>,
    pub has_all: bool,
    pub has_human: bool,
}

/// Strips fenced code blocks and inline code spans before scanning for `@handles`.
fn strip_markdown_code(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_fence = false;

    for line in text.split_inclusive('\n') {
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_fence = !in_fence;
            out.push('\n');
            continue;
        }
        if in_fence {
            out.push('\n');
            continue;
        }

        // Strip inline `code` spans on this line.
        let bytes = line.as_bytes();
        let mut i = 0;
        let mut in_inline = false;
        while i < bytes.len() {
            if bytes[i] == b'`' {
                in_inline = !in_inline;
                out.push(' ');
                i += 1;
            } else if in_inline {
                let ch = line[i..].chars().next().unwrap();
                i += ch.len_utf8();
            } else {
                let ch = line[i..].chars().next().unwrap();
                out.push(ch);
                i += ch.len_utf8();
            }
        }
    }

    out
}

fn is_zero_width_char(ch: char) -> bool {
    matches!(
        ch,
        '\u{200B}' | '\u{200C}' | '\u{200D}' | '\u{2060}' | '\u{FEFF}'
    )
}

/// Deterministically parses `@handles` from message text while ignoring code blocks,
/// inline backticks, email addresses, invisible zero-width characters, and optional `self_handle`.
pub fn parse_mentions(
    text: &str,
    valid_handles: &HashSet<String>,
    self_handle: Option<&str>,
) -> ParsedMentions {
    let cleaned = strip_markdown_code(text);
    let chars: Vec<char> = cleaned.chars().collect();
    let self_lower = self_handle.map(|s| s.to_ascii_lowercase());

    let mut handles = Vec::new();
    let mut seen = HashSet::new();
    let mut has_all = false;
    let mut has_human = false;

    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '@' {
            let prev_is_word = i > 0
                && (chars[i - 1].is_ascii_alphanumeric()
                    || chars[i - 1] == '_'
                    || chars[i - 1] == '.');
            if !prev_is_word {
                let mut start = i + 1;
                while start < chars.len() && is_zero_width_char(chars[start]) {
                    start += 1;
                }
                if start < chars.len() && chars[start].is_ascii_alphabetic() {
                    let mut end = start;
                    let mut raw = String::new();
                    while end < chars.len() && raw.len() < 24 {
                        let ch = chars[end];
                        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                            raw.push(ch);
                            end += 1;
                        } else if is_zero_width_char(ch) {
                            end += 1;
                        } else {
                            break;
                        }
                    }
                    let handle = raw.trim_end_matches(['-', '_']).to_ascii_lowercase();
                    if handle == "all" || handle == "everyone" {
                        has_all = true;
                    } else if handle == "human" || handle == "user" {
                        has_human = true;
                    } else if valid_handles.contains(&handle)
                        && self_lower.as_deref() != Some(handle.as_str())
                        && seen.insert(handle.clone())
                    {
                        handles.push(handle);
                    }
                    i = end;
                    continue;
                }
            }
        }
        i += 1;
    }

    ParsedMentions {
        handles,
        has_all,
        has_human,
    }
}

fn format_sender_tag(msg: &RoomMessage) -> String {
    match msg.sender_kind {
        RoomSenderKind::Human => "@human".to_string(),
        RoomSenderKind::System => "system".to_string(),
        RoomSenderKind::Bot => match msg.sender_handle.as_deref() {
            Some(h) => format!("@{h}"),
            None => msg.sender_name.clone().unwrap_or_else(|| "bot".to_string()),
        },
    }
}

fn truncate_inline(text: &str, max_chars: usize) -> String {
    let single: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut out = String::new();
    for (idx, ch) in single.chars().enumerate() {
        if idx >= max_chars {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

/// Builds the ACP prompt envelope delivered to a bot when it is tagged in a room.
///
/// - On the bot's first turn (`last_seen_seq == 0`), includes `<room_context>` with persona,
///   room roster, and mention protocol rules.
/// - Includes a bounded `<room_catchup>` delta of messages strictly between `last_seen_seq`
///   and `trigger.seq`.
/// - Ends with `<room_message>` containing the triggering message (and optional reply quote).
#[allow(clippy::too_many_arguments)]
pub fn build_catchup_prompt(
    room_title: &str,
    room_cwd: &str,
    room_id: &str,
    session_id: &str,
    bot: &BotProfile,
    member_handle: &str,
    last_seen_seq: i64,
    roster: &[(String, String, String)],
    missed: &[RoomMessage],
    trigger: &RoomMessage,
    reply_target: Option<&RoomMessage>,
    max_catchup_chars: usize,
) -> String {
    let mut out = String::new();

    if last_seen_seq <= 0 {
        out.push_str("<room_context>\n");
        out.push_str(&format!(
            "You are participating in a multi-agent Leash Room: \"{room_title}\".\n"
        ));
        out.push_str(&format!("Workspace directory: {room_cwd}\n"));
        out.push_str(&format!("Room ID: {room_id}\n"));
        out.push_str(&format!("Leash Session ID: {session_id}\n"));
        out.push_str(&format!(
            "Your handle is @{member_handle} (display name: {}).\n",
            bot.name
        ));
        if !bot.role.trim().is_empty() {
            out.push_str(&format!("Your role: {}\n", bot.role.trim()));
        }
        if !bot.instructions_md.trim().is_empty() {
            out.push_str("\n<bot_instructions>\n");
            out.push_str(bot.instructions_md.trim());
            out.push_str("\n</bot_instructions>\n");
        }
        if !roster.is_empty() {
            out.push_str("\n<room_roster>\n");
            for (handle, name, role) in roster {
                let marker = if handle == member_handle {
                    " (you)"
                } else {
                    ""
                };
                if role.trim().is_empty() {
                    out.push_str(&format!("- @{handle} ({name}){marker}\n"));
                } else {
                    out.push_str(&format!("- @{handle} ({name}){marker}: {}\n", role.trim()));
                }
            }
            out.push_str("</room_roster>\n");
        }
        out.push_str(
            "\n<room_protocol>\n\
             - Other bots stay completely silent unless you explicitly @mention their handle in your final reply.\n\
             - Only @mention another bot when you want them to take the next turn.\n\
             - When referring to a bot handle passively without invoking them, wrap it in backticks (e.g. `@other`).\n\
             - Tag @human (or omit bot mentions) when handing control back to the user.\n\
             - Never tag yourself (@",
        );
        out.push_str(member_handle);
        out.push_str(").\n</room_protocol>\n</room_context>\n\n");
    }

    if !missed.is_empty() {
        let from_seq = missed.first().map(|m| m.seq).unwrap_or(0);
        let to_seq = missed.last().map(|m| m.seq).unwrap_or(0);
        let mut raw_entries: Vec<String> = missed
            .iter()
            .map(|m| format!("[#{}] {}: {}", m.seq, format_sender_tag(m), m.text.trim()))
            .collect();
        let total_chars: usize = raw_entries.iter().map(|s| s.len() + 2).sum();

        if total_chars > max_catchup_chars && missed.len() > VERBATIM_TAIL_MESSAGES {
            let split_at = missed.len() - VERBATIM_TAIL_MESSAGES;
            raw_entries = missed
                .iter()
                .enumerate()
                .map(|(idx, m)| {
                    if idx < split_at {
                        format!(
                            "[#{}] {}: {}",
                            m.seq,
                            format_sender_tag(m),
                            truncate_inline(&m.text, 180)
                        )
                    } else {
                        format!("[#{}] {}: {}", m.seq, format_sender_tag(m), m.text.trim())
                    }
                })
                .collect();
        }

        out.push_str(&format!(
            "<room_catchup from_seq=\"{from_seq}\" to_seq=\"{to_seq}\">\n"
        ));
        for entry in raw_entries {
            out.push_str(&entry);
            out.push_str("\n\n");
        }
        out.push_str("</room_catchup>\n\n");
    }

    let sender = format_sender_tag(trigger);
    out.push_str(&format!(
        "<room_message seq=\"{}\" from=\"{sender}\"",
        trigger.seq
    ));
    if let Some(orig) = reply_target {
        out.push_str(&format!(
            " reply_to=\"#{} ({}): {}\"",
            orig.seq,
            format_sender_tag(orig),
            truncate_inline(&orig.text, 120).replace('"', "'")
        ));
    }
    out.push_str(">\n");
    out.push_str(trigger.text.trim());
    out.push_str("\n</room_message>");

    out
}

#[derive(Debug, Clone)]
struct QueuedBotDispatch {
    handle: String,
    trigger_seq: i64,
    hop_count: i64,
}

#[derive(Debug, Clone)]
struct ActiveBotTurn {
    handle: String,
    session_id: String,
    trigger_msg_id: String,
    hop_count: i64,
    segments: Vec<(String, String)>,
    last_error: Option<String>,
}

#[derive(Debug, Default)]
struct RoomRuntimeState {
    active: Option<ActiveBotTurn>,
    queue: VecDeque<QueuedBotDispatch>,
    handoff_paused: Option<RoomHandoffPause>,
}

#[derive(Clone)]
pub struct RoomManager {
    leash_home: PathBuf,
    store: Store,
    agents: Arc<dyn AgentRuntime>,
    events: broadcast::Sender<DaemonEvent>,
    runtime: Arc<Mutex<HashMap<String, RoomRuntimeState>>>,
}

impl RoomManager {
    pub fn new(
        leash_home: PathBuf,
        store: Store,
        agents: Arc<dyn AgentRuntime>,
        events: broadcast::Sender<DaemonEvent>,
    ) -> Self {
        Self {
            leash_home,
            store,
            agents,
            events,
            runtime: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Spawns a background listener translating underlying ACP session events for room members
    /// into Room streaming events, canonical `RoomMessage` persistence, cursor advances, and
    /// serial `@mention` handoffs.
    pub fn spawn_event_listener(&self) {
        let mgr = self.clone();
        let mut rx = self.events.subscribe();
        tokio::spawn(async move {
            loop {
                match rx.recv().await {
                    Ok(ev) => mgr.handle_daemon_event(ev).await,
                    Err(broadcast::error::RecvError::Lagged(n)) => {
                        warn!(skipped = n, "room orchestrator lagged behind daemon events");
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        });
    }

    // --------------------------------------------------------
    // Bots CRUD & Optional Markdown File Sync (Decision 4A)
    // --------------------------------------------------------

    pub fn list_bots(&self) -> Result<Vec<BotProfile>> {
        self.store.list_bots()
    }

    pub fn get_bot(&self, id: &str) -> Result<Option<BotProfile>> {
        self.store.get_bot(id)
    }

    pub fn create_bot(&self, req: CreateBotRequest) -> Result<BotProfile> {
        let slug = normalize_bot_handle(&req.slug)?;
        if self.store.get_bot_by_slug(&slug)?.is_some() {
            bail!("a bot with handle '@{slug}' already exists");
        }
        let name = if req.name.trim().is_empty() {
            slug.clone()
        } else {
            req.name.trim().to_string()
        };
        let now = now_ms();
        let bot = BotProfile {
            id: Uuid::new_v4().to_string(),
            slug,
            name,
            avatar: if req.avatar.trim().is_empty() {
                "🤖".to_string()
            } else {
                req.avatar.trim().to_string()
            },
            color: if req.color.trim().is_empty() {
                "emerald".to_string()
            } else {
                req.color.trim().to_string()
            },
            agent: req.agent,
            model: req.model.filter(|s| !s.trim().is_empty()),
            effort: req.effort.filter(|s| !s.trim().is_empty()),
            mode: req.mode.filter(|s| !s.trim().is_empty()),
            role: req.role.trim().to_string(),
            can_edit: req.can_edit,
            instructions_md: req.instructions_md,
            instructions_path: req.instructions_path.filter(|s| !s.trim().is_empty()),
            created_at_ms: now,
            updated_at_ms: now,
        };
        self.store.upsert_bot(&bot)?;
        let _ = self.events.send(DaemonEvent::BotsChanged);
        Ok(bot)
    }

    pub fn update_bot(&self, id: &str, req: UpdateBotRequest) -> Result<BotProfile> {
        let mut bot = self
            .store
            .get_bot(id)?
            .ok_or_else(|| anyhow!("bot '{id}' not found"))?;

        if let Some(slug_raw) = req.slug {
            let next_slug = normalize_bot_handle(&slug_raw)?;
            if next_slug != bot.slug && self.store.get_bot_by_slug(&next_slug)?.is_some() {
                bail!("a bot with handle '@{next_slug}' already exists");
            }
            bot.slug = next_slug;
        }
        if let Some(name) = req.name
            && !name.trim().is_empty()
        {
            bot.name = name.trim().to_string();
        }
        if let Some(avatar) = req.avatar
            && !avatar.trim().is_empty()
        {
            bot.avatar = avatar.trim().to_string();
        }
        if let Some(color) = req.color
            && !color.trim().is_empty()
        {
            bot.color = color.trim().to_string();
        }
        if let Some(agent) = req.agent {
            bot.agent = agent;
        }
        if let Some(model) = req.model {
            bot.model = model.filter(|s| !s.trim().is_empty());
        }
        if let Some(effort) = req.effort {
            bot.effort = effort.filter(|s| !s.trim().is_empty());
        }
        if let Some(mode) = req.mode {
            bot.mode = mode.filter(|s| !s.trim().is_empty());
        }
        if let Some(role) = req.role {
            bot.role = role.trim().to_string();
        }
        if let Some(can_edit) = req.can_edit {
            bot.can_edit = can_edit;
        }
        if let Some(instructions_md) = req.instructions_md {
            bot.instructions_md = instructions_md;
        }
        if let Some(instructions_path) = req.instructions_path {
            bot.instructions_path = instructions_path.filter(|s| !s.trim().is_empty());
        }
        bot.updated_at_ms = now_ms();
        self.store.upsert_bot(&bot)?;
        let _ = self.events.send(DaemonEvent::BotsChanged);
        Ok(bot)
    }

    pub fn delete_bot(&self, id: &str) -> Result<bool> {
        let deleted = self.store.delete_bot(id)?;
        if deleted {
            let _ = self.events.send(DaemonEvent::BotsChanged);
        }
        Ok(deleted)
    }

    pub fn sync_bot_files(&self, req: SyncBotFilesRequest) -> Result<SyncBotFilesResult> {
        let cwd_path = req.cwd.as_deref().map(PathBuf::from);
        let discovered = discover_bot_spec_files(&self.leash_home, cwd_path.as_deref());
        let mut imported = 0usize;
        let mut updated = 0usize;
        let mut skipped = 0usize;
        let now = now_ms();

        for (path, parsed) in discovered {
            let spec = match parsed {
                Ok(s) => s,
                Err(err) => {
                    warn!(path = %path.display(), %err, "skipping invalid bot spec file");
                    skipped += 1;
                    continue;
                }
            };
            if let Some(mut existing) = self.store.get_bot_by_slug(&spec.slug)? {
                if req.overwrite_existing {
                    existing.name = spec.name;
                    existing.avatar = spec.avatar;
                    existing.color = spec.color;
                    existing.agent = spec.agent;
                    existing.model = spec.model;
                    existing.effort = spec.effort;
                    existing.mode = spec.mode;
                    existing.role = spec.role;
                    existing.can_edit = spec.can_edit;
                    existing.instructions_md = spec.instructions_md;
                    existing.instructions_path = spec.instructions_path;
                    existing.updated_at_ms = now;
                    self.store.upsert_bot(&existing)?;
                    updated += 1;
                } else {
                    skipped += 1;
                }
            } else {
                let bot = BotProfile {
                    id: Uuid::new_v4().to_string(),
                    slug: spec.slug,
                    name: spec.name,
                    avatar: spec.avatar,
                    color: spec.color,
                    agent: spec.agent,
                    model: spec.model,
                    effort: spec.effort,
                    mode: spec.mode,
                    role: spec.role,
                    can_edit: spec.can_edit,
                    instructions_md: spec.instructions_md,
                    instructions_path: spec.instructions_path,
                    created_at_ms: now,
                    updated_at_ms: now,
                };
                self.store.upsert_bot(&bot)?;
                imported += 1;
            }
        }

        if imported > 0 || updated > 0 {
            let _ = self.events.send(DaemonEvent::BotsChanged);
        }
        Ok(SyncBotFilesResult {
            imported,
            updated,
            skipped,
            bots: self.store.list_bots()?,
        })
    }

    // --------------------------------------------------------
    // Rooms CRUD & Membership
    // --------------------------------------------------------

    pub async fn list_rooms(&self) -> Result<Vec<RoomSummary>> {
        let rows = self.store.list_rooms()?;
        let sessions: HashMap<String, SessionSummary> = self
            .agents
            .list_sessions()
            .await
            .into_iter()
            .map(|s| (s.id.clone(), s))
            .collect();
        let bots: HashMap<String, BotProfile> = self
            .store
            .list_bots()?
            .into_iter()
            .map(|b| (b.id.clone(), b))
            .collect();
        let rt = self.runtime.lock().await;

        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            out.push(self.build_room_summary(&row, &sessions, &bots, &rt)?);
        }
        Ok(out)
    }

    pub async fn get_room_detail(&self, room_id: &str) -> Result<Option<RoomDetail>> {
        let Some(row) = self.store.get_room(room_id)? else {
            return Ok(None);
        };
        let sessions: HashMap<String, SessionSummary> = self
            .agents
            .list_sessions()
            .await
            .into_iter()
            .map(|s| (s.id.clone(), s))
            .collect();
        let bots: HashMap<String, BotProfile> = self
            .store
            .list_bots()?
            .into_iter()
            .map(|b| (b.id.clone(), b))
            .collect();
        let summary = {
            let rt = self.runtime.lock().await;
            self.build_room_summary(&row, &sessions, &bots, &rt)?
        };
        let messages = self.store.list_room_messages(room_id)?;
        let member_session_ids: HashSet<String> = summary
            .members
            .iter()
            .map(|m| m.session_id.clone())
            .collect();
        let approvals: Vec<PendingApproval> = self
            .agents
            .list_all_approvals()
            .await
            .into_iter()
            .filter(|a| member_session_ids.contains(&a.session_id))
            .collect();
        let elicitations: Vec<PendingElicitation> = self
            .agents
            .list_all_elicitations()
            .await
            .into_iter()
            .filter(|e| member_session_ids.contains(&e.session_id))
            .collect();

        Ok(Some(RoomDetail {
            room: summary,
            messages,
            approvals,
            elicitations,
            artifacts: crate::artifacts::summaries_from_rows(
                self.store.list_artifacts_for_room(room_id)?,
            ),
        }))
    }

    fn ensure_room_active(&self, room_id: &str) -> Result<RoomDbRow> {
        let row = self
            .store
            .get_room(room_id)?
            .ok_or_else(|| anyhow!("room '{room_id}' not found"))?;
        if row.archived_at.is_some() || self.store.is_room_archived(room_id)? {
            bail!("room '{room_id}' is archived");
        }
        Ok(row)
    }

    pub async fn create_room(&self, req: CreateRoomRequest) -> Result<RoomSummary> {
        let cwd = req.cwd.trim().to_string();
        if cwd.is_empty() {
            bail!("cwd is required");
        }
        let now = now_ms();
        let project_id = req
            .project_id
            .as_deref()
            .map(str::trim)
            .filter(|p| !p.is_empty())
            .map(str::to_string);
        if let Some(ref pid) = project_id {
            crate::projects::ensure_project_for_write(&self.store, pid, req.reopen_project, now)?;
        }
        let room_id = Uuid::new_v4().to_string();
        let dir_name = PathBuf::from(&cwd)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(&cwd)
            .to_string();
        let title = req
            .title
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("Room · {dir_name}"));

        let row = RoomDbRow {
            id: room_id.clone(),
            title,
            cwd: cwd.clone(),
            worktree_path: None,
            worktree_branch: None,
            concurrency_mode: req.concurrency_mode,
            max_bot_hops: req.max_bot_hops.clamp(1, 50),
            paused: false,
            created_at_ms: now,
            updated_at_ms: now,
            project_id: project_id.clone(),
            project_origin: project_id.as_ref().map(|_| ProjectOrigin::Created),
            archived_at: None,
        };
        self.store.upsert_room(&row)?;

        for bot_id in req.bot_ids {
            self.add_member_internal(&row, &bot_id, None).await?;
        }

        let summary = self.emit_room_updated(&room_id).await?;
        if project_id.is_some() {
            crate::projects::emit_projects_changed(&self.events);
        }
        Ok(summary)
    }

    pub async fn update_room(&self, room_id: &str, req: UpdateRoomRequest) -> Result<RoomSummary> {
        let mut row = self.ensure_room_active(room_id)?;
        if let Some(title) = req.title
            && !title.trim().is_empty()
        {
            row.title = title.trim().to_string();
        }
        if let Some(mode) = req.concurrency_mode {
            row.concurrency_mode = mode;
        }
        if let Some(hops) = req.max_bot_hops {
            row.max_bot_hops = hops.clamp(1, 50);
        }
        if let Some(paused) = req.paused {
            row.paused = paused;
        }
        row.updated_at_ms = now_ms();
        self.store.upsert_room(&row)?;

        if !row.paused {
            self.drain_room_queue(room_id).await;
        }
        self.emit_room_updated(room_id).await
    }

    pub async fn delete_room(&self, room_id: &str) -> Result<bool> {
        let Some(room) = self.store.get_room(room_id)? else {
            return Ok(false);
        };
        if room.project_id.is_some() {
            if room.archived_at.is_some() {
                return Ok(true);
            }
            let members = self.store.list_room_members(room_id)?;
            {
                let mut rt = self.runtime.lock().await;
                rt.remove(room_id);
            }
            for member in &members {
                let _ = self.agents.cancel_turn(&member.session_id).await;
            }
            for member in &members {
                let _ = self.agents.stop_session(&member.session_id).await;
            }
            let archived = self.store.archive_room(room_id)?;
            if archived {
                let _ = self.events.send(DaemonEvent::RoomRemoved {
                    room_id: room_id.to_string(),
                });
                let _ = self.events.send(DaemonEvent::PrsChanged);
                let _ = self.events.send(DaemonEvent::ProjectsChanged);
            }
            return Ok(archived);
        }
        let members = self.store.list_room_members(room_id)?;
        {
            let mut rt = self.runtime.lock().await;
            rt.remove(room_id);
        }
        for member in &members {
            let _ = self.agents.stop_session(&member.session_id).await;
        }
        let deleted = self.store.delete_room(room_id)?;
        if deleted {
            let _ = self.events.send(DaemonEvent::RoomRemoved {
                room_id: room_id.to_string(),
            });
        }
        Ok(deleted)
    }

    pub async fn add_member(
        &self,
        room_id: &str,
        req: AddRoomMemberRequest,
    ) -> Result<RoomSummary> {
        let row = self.ensure_room_active(room_id)?;
        self.add_member_internal(&row, &req.bot_id, req.handle.as_deref())
            .await?;
        self.store.touch_room(room_id, now_ms())?;
        self.emit_room_updated(room_id).await
    }

    async fn add_member_internal(
        &self,
        room: &RoomDbRow,
        bot_id: &str,
        handle_override: Option<&str>,
    ) -> Result<RoomMemberDbRow> {
        let bot = self
            .store
            .get_bot(bot_id)?
            .ok_or_else(|| anyhow!("bot '{bot_id}' not found"))?;
        let base_handle = match handle_override {
            Some(h) if !h.trim().is_empty() => normalize_bot_handle(h)?,
            _ => bot.slug.clone(),
        };

        let existing_handles: HashSet<String> = self
            .store
            .list_room_members(&room.id)?
            .into_iter()
            .map(|m| m.handle)
            .collect();
        let handle = if !existing_handles.contains(&base_handle) {
            base_handle
        } else if handle_override.is_some() {
            bail!("handle '@{base_handle}' is already in use in this room");
        } else {
            let mut n = 2usize;
            loop {
                let candidate = format!("{base_handle}-{n}");
                if !existing_handles.contains(&candidate) {
                    break candidate;
                }
                n += 1;
            }
        };

        let session_id = Uuid::new_v4().to_string();
        let now = now_ms();
        // Persist the underlying ACP session row lazily (do NOT spawn ACP process until tagged!).
        self.store.upsert_session(
            &session_id,
            bot.agent,
            leash_protocol::RuntimeKind::Acp,
            &room.cwd,
            Some(&format!("{} (@{handle})", room.title)),
            bot.mode.as_deref(),
            bot.model.as_deref(),
            bot.effort.as_deref(),
            room.worktree_path.as_deref(),
            room.worktree_branch.as_deref(),
            true,
            now,
        )?;

        let member = RoomMemberDbRow {
            room_id: room.id.clone(),
            bot_id: bot.id.clone(),
            handle,
            session_id,
            last_seen_seq: 0,
            joined_at_ms: now,
        };
        self.store.add_room_member(&member)?;
        Ok(member)
    }

    pub async fn remove_member(&self, room_id: &str, handle: &str) -> Result<RoomSummary> {
        self.ensure_room_active(room_id)?;
        let handle = handle.trim().trim_start_matches('@').to_ascii_lowercase();
        let removed = self
            .store
            .remove_room_member(room_id, &handle)?
            .ok_or_else(|| anyhow!("member '@{handle}' not found in room"))?;
        {
            let mut rt = self.runtime.lock().await;
            if let Some(state) = rt.get_mut(room_id) {
                state.queue.retain(|q| q.handle != handle);
                if state.active.as_ref().is_some_and(|a| a.handle == handle) {
                    state.active = None;
                }
                if let Some(ref mut pause) = state.handoff_paused {
                    pause.pending_handles.retain(|h| h != &handle);
                    if pause.pending_handles.is_empty() {
                        state.handoff_paused = None;
                    }
                }
            }
        }
        let _ = self.agents.stop_session(&removed.session_id).await;
        self.store.touch_room(room_id, now_ms())?;
        self.drain_room_queue(room_id).await;
        self.emit_room_updated(room_id).await
    }

    /// Promotes an existing standalone 1:1 session into a multi-bot Room (Decision 1A).
    /// Existing messages from the 1:1 timeline are imported into `room_messages` and the
    /// original session's `last_seen_seq` is set to the imported high-water mark so it does
    /// not re-read its own prior history.
    pub async fn promote_session_to_room(
        &self,
        session_id: &str,
        req: PromoteSessionToRoomRequest,
    ) -> Result<RoomSummary> {
        if self.store.is_session_archived(session_id)? {
            bail!("session '{session_id}' is archived");
        }
        if let Some(existing_member) = self.store.get_room_member_by_session(session_id)? {
            return self.emit_room_updated(&existing_member.room_id).await;
        }
        let detail = self
            .agents
            .get_session(session_id)
            .await
            .ok_or_else(|| anyhow!("session '{session_id}' not found"))?;
        let sess = detail.session;
        let now = now_ms();

        // Ensure a BotProfile exists for the original session's agent.
        let desired_handle = match req.existing_bot_handle.as_deref() {
            Some(h) if !h.trim().is_empty() => normalize_bot_handle(h)?,
            _ => normalize_bot_handle(sess.agent.as_str())?,
        };
        let primary_bot = match self.store.get_bot_by_slug(&desired_handle)? {
            Some(b) => b,
            None => {
                let bot = BotProfile {
                    id: Uuid::new_v4().to_string(),
                    slug: desired_handle.clone(),
                    name: sess.agent.display_name().to_string(),
                    avatar: default_avatar_for_agent(sess.agent).to_string(),
                    color: default_color_for_agent(sess.agent).to_string(),
                    agent: sess.agent,
                    model: sess.model.clone(),
                    effort: sess.effort.clone(),
                    mode: sess.mode.clone(),
                    role: format!("Primary {} assistant", sess.agent.display_name()),
                    can_edit: true,
                    instructions_md: String::new(),
                    instructions_path: None,
                    created_at_ms: now,
                    updated_at_ms: now,
                };
                self.store.upsert_bot(&bot)?;
                let _ = self.events.send(DaemonEvent::BotsChanged);
                bot
            }
        };

        let room_id = Uuid::new_v4().to_string();
        let title = req
            .title
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| sess.title.clone());
        let room_row = RoomDbRow {
            id: room_id.clone(),
            title,
            cwd: sess.cwd.clone(),
            worktree_path: sess.worktree_path.clone(),
            worktree_branch: sess.worktree_branch.clone(),
            concurrency_mode: RoomConcurrencyMode::Serial,
            max_bot_hops: req.max_bot_hops.unwrap_or(6).clamp(1, 50),
            paused: sess.paused,
            created_at_ms: sess.created_at_ms,
            updated_at_ms: now,
            project_id: None,
            project_origin: None,
            archived_at: None,
        };
        self.store.upsert_room(&room_row)?;

        // Import existing UserMessage / AgentMessage timeline items as room history.
        let mut max_imported_seq = 0i64;
        for item in detail.timeline {
            match item {
                TimelineItem::UserMessage {
                    id,
                    text,
                    images,
                    files,
                    source,
                    ts_ms,
                } => {
                    let sender_name = if source.is_user() { "You" } else { "Leash" };
                    let msg = self.store.append_room_message(
                        &room_id,
                        &format!("import-{id}"),
                        RoomSenderKind::Human,
                        None,
                        Some(sender_name),
                        None,
                        None,
                        &[],
                        &text,
                        &images,
                        &files,
                        0,
                        ts_ms,
                    )?;
                    max_imported_seq = msg.seq;
                }
                TimelineItem::AgentMessage { id, text, ts_ms } if !text.trim().is_empty() => {
                    let msg = self.store.append_room_message(
                        &room_id,
                        &format!("import-{id}"),
                        RoomSenderKind::Bot,
                        Some(&desired_handle),
                        Some(&primary_bot.name),
                        Some(session_id),
                        None,
                        &[],
                        &text,
                        &[],
                        &[],
                        0,
                        ts_ms,
                    )?;
                    max_imported_seq = msg.seq;
                }
                _ => {}
            }
        }

        // Attach the existing session as the first room member, already caught up to imported history.
        self.store.add_room_member(&RoomMemberDbRow {
            room_id: room_id.clone(),
            bot_id: primary_bot.id.clone(),
            handle: desired_handle,
            session_id: session_id.to_string(),
            last_seen_seq: max_imported_seq,
            joined_at_ms: now,
        })?;

        let transferred = self
            .store
            .transfer_session_project_to_room(session_id, &room_id)?;
        if transferred {
            let _ = self
                .agents
                .set_session_project(session_id, None, None, now)
                .await;
        }

        for bot_id in req.additional_bot_ids {
            self.add_member_internal(&room_row, &bot_id, None).await?;
        }

        let summary = self.emit_room_updated(&room_id).await?;
        if transferred {
            crate::projects::emit_projects_changed(&self.events);
        }
        Ok(summary)
    }

    // --------------------------------------------------------
    // Messaging, Routing & Serial Turn Dispatch
    // --------------------------------------------------------

    pub async fn send_human_message(
        &self,
        room_id: &str,
        req: SendRoomMessageRequest,
    ) -> Result<SendRoomMessageResult> {
        let room = self.ensure_room_active(room_id)?;
        if req.text.trim().is_empty() && req.images.is_empty() && req.files.is_empty() {
            bail!("message text, an image, or a file is required");
        }

        let members = self.store.list_room_members(room_id)?;
        let valid_handles: HashSet<String> = members.iter().map(|m| m.handle.clone()).collect();
        let parsed = parse_mentions(&req.text, &valid_handles, None);

        // Combine parsed @mentions with explicit UI target_handles (e.g. swipe-to-reply).
        let mut target_handles: Vec<String> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        if parsed.has_all {
            for m in &members {
                if seen.insert(m.handle.clone()) {
                    target_handles.push(m.handle.clone());
                }
            }
        } else {
            for h in parsed.handles {
                if seen.insert(h.clone()) {
                    target_handles.push(h);
                }
            }
            for raw in req.target_handles {
                let h = raw.trim().trim_start_matches('@').to_ascii_lowercase();
                if valid_handles.contains(&h) && seen.insert(h.clone()) {
                    target_handles.push(h);
                }
            }
        }

        // Decision 2B:
        // - In a 1-bot room, untagged human messages route automatically to that single bot.
        // - In a multi-bot room (2+ bots), untagged messages post as a passive room note (no bot wakes).
        let passive = if target_handles.is_empty() {
            if members.len() == 1 {
                target_handles.push(members[0].handle.clone());
                false
            } else {
                true
            }
        } else {
            false
        };

        let ts = now_ms();
        let msg = self.store.append_room_message(
            room_id,
            &Uuid::new_v4().to_string(),
            RoomSenderKind::Human,
            None,
            Some("You"),
            None,
            req.reply_to_msg_id.as_deref(),
            &target_handles,
            &req.text,
            &req.images,
            &req.files,
            0,
            ts,
        )?;

        let _ = self.events.send(DaemonEvent::RoomMessageAdded {
            room_id: room_id.to_string(),
            message: msg.clone(),
        });

        if !target_handles.is_empty() {
            {
                let mut rt = self.runtime.lock().await;
                let state = rt.entry(room_id.to_string()).or_default();
                // Any new human dispatch clears a prior hop-limit pause.
                state.handoff_paused = None;
                for h in &target_handles {
                    state.queue.push_back(QueuedBotDispatch {
                        handle: h.clone(),
                        trigger_seq: msg.seq,
                        hop_count: 0,
                    });
                }
            }
            if !room.paused {
                self.drain_room_queue(room_id).await;
            }
        }

        let _ = self.emit_room_updated(room_id).await;

        Ok(SendRoomMessageResult {
            message: msg,
            dispatched_handles: target_handles,
            passive,
        })
    }

    /// Stops all running bot turns in the room and clears pending serial handoffs.
    pub async fn stop_room(&self, room_id: &str) -> Result<RoomSummary> {
        self.ensure_room_active(room_id)?;
        let members = self.store.list_room_members(room_id)?;
        let active_session = {
            let mut rt = self.runtime.lock().await;
            let state = rt.entry(room_id.to_string()).or_default();
            state.queue.clear();
            state.handoff_paused = None;
            state.active.take().map(|a| a.session_id)
        };
        if let Some(sid) = active_session {
            let _ = self.agents.cancel_turn(&sid).await;
        }
        for m in members {
            let _ = self.agents.clear_prompt_queue(&m.session_id).await;
            let _ = self.agents.cancel_turn(&m.session_id).await;
        }
        self.emit_room_updated(room_id).await
    }

    /// Resumes bot-to-bot handoffs that were paused by `max_bot_hops`, resetting hop count to 0.
    pub async fn continue_handoff(&self, room_id: &str) -> Result<RoomSummary> {
        self.ensure_room_active(room_id)?;
        let paused = {
            let mut rt = self.runtime.lock().await;
            let state = rt.entry(room_id.to_string()).or_default();
            let Some(p) = state.handoff_paused.take() else {
                bail!("no paused handoff in room '{room_id}'");
            };
            for h in &p.pending_handles {
                state.queue.push_back(QueuedBotDispatch {
                    handle: h.clone(),
                    trigger_seq: p.trigger_seq,
                    hop_count: 0,
                });
            }
            p
        };
        info!(
            room = %room_id,
            resumed = ?paused.pending_handles,
            "resumed paused room handoff"
        );
        self.drain_room_queue(room_id).await;
        self.emit_room_updated(room_id).await
    }

    async fn drain_room_queue(&self, room_id: &str) {
        loop {
            let Ok(Some(room)) = self.store.get_room(room_id) else {
                return;
            };
            if room.archived_at.is_some() || room.paused {
                return;
            }

            let next = {
                let mut rt = self.runtime.lock().await;
                let state = rt.entry(room_id.to_string()).or_default();
                if state.active.is_some() {
                    return;
                }
                state.queue.pop_front()
            };
            let Some(dispatch) = next else {
                return;
            };

            match self.dispatch_single_bot(&room, dispatch).await {
                Ok(()) => {
                    let _ = self.emit_room_updated(room_id).await;
                    return;
                }
                Err(err) => {
                    warn!(room = %room_id, %err, "failed dispatching room bot turn; continuing queue");
                    let _ = self.emit_room_updated(room_id).await;
                }
            }
        }
    }

    async fn dispatch_single_bot(
        &self,
        room: &RoomDbRow,
        dispatch: QueuedBotDispatch,
    ) -> Result<()> {
        let members = self.store.list_room_members(&room.id)?;
        let member = members
            .iter()
            .find(|m| m.handle == dispatch.handle)
            .cloned()
            .ok_or_else(|| anyhow!("member '@{}' no longer in room", dispatch.handle))?;
        let bot = self
            .store
            .get_bot(&member.bot_id)?
            .ok_or_else(|| anyhow!("bot '{}' not found", member.bot_id))?;
        let trigger = self
            .store
            .get_room_message_by_seq(&room.id, dispatch.trigger_seq)?
            .ok_or_else(|| anyhow!("trigger message seq={} not found", dispatch.trigger_seq))?;
        let missed =
            self.store
                .list_room_messages_between(&room.id, member.last_seen_seq, trigger.seq)?;
        let reply_target = match trigger.reply_to_msg_id.as_deref() {
            Some(rid) => self.store.get_room_message_by_id(rid)?,
            None => None,
        };

        // Build roster `(handle, name, role)` for first-turn bootstrap.
        let mut roster = Vec::with_capacity(members.len());
        for m in &members {
            if let Ok(Some(b)) = self.store.get_bot(&m.bot_id) {
                roster.push((m.handle.clone(), b.name, b.role));
            }
        }

        let prompt_text = build_catchup_prompt(
            &room.title,
            &room.cwd,
            &room.id,
            &member.session_id,
            &bot,
            &member.handle,
            member.last_seen_seq,
            &roster,
            &missed,
            &trigger,
            reply_target.as_ref(),
            DEFAULT_MAX_CATCHUP_CHARS,
        );

        // Register active turn BEFORE calling `send_prompt` so fast mock/ACP responses
        // never race ahead of our event listener.
        {
            let mut rt = self.runtime.lock().await;
            let state = rt.entry(room.id.clone()).or_default();
            state.active = Some(ActiveBotTurn {
                handle: member.handle.clone(),
                session_id: member.session_id.clone(),
                trigger_msg_id: trigger.id.clone(),
                hop_count: dispatch.hop_count,
                segments: Vec::new(),
                last_error: None,
            });
        }

        if let Err(err) = self
            .agents
            .send_prompt(
                &member.session_id,
                prompt_text,
                trigger.images.clone(),
                trigger.files.clone(),
                PromptSource::Room,
            )
            .await
        {
            {
                let mut rt = self.runtime.lock().await;
                if let Some(state) = rt.get_mut(&room.id) {
                    state.active = None;
                }
            }
            let _ = self.store.append_room_message(
                &room.id,
                &Uuid::new_v4().to_string(),
                RoomSenderKind::System,
                None,
                Some("Leash"),
                None,
                Some(&trigger.id),
                &[],
                &format!("Failed to invoke @{}: {err}", member.handle),
                &[],
                &[],
                dispatch.hop_count,
                now_ms(),
            );
            return Err(err);
        }

        // Cursor advances to trigger.seq immediately upon accepted prompt dispatch;
        // once the bot's reply is recorded, cursor advances again to the reply's seq.
        let _ = self
            .store
            .update_room_member_cursor(&room.id, &member.handle, trigger.seq);
        Ok(())
    }

    /// Processes a single `DaemonEvent` (also callable directly from unit tests).
    pub async fn handle_daemon_event(&self, ev: DaemonEvent) {
        match ev {
            DaemonEvent::MessageDelta {
                session_id,
                message_id,
                kind,
                delta,
                ts_ms,
            } => {
                let Ok(Some(member)) = self.store.get_room_member_by_session(&session_id) else {
                    return;
                };
                if kind == DeltaKind::AgentMessage {
                    let mut rt = self.runtime.lock().await;
                    if let Some(state) = rt.get_mut(&member.room_id)
                        && let Some(ref mut active) = state.active
                        && active.session_id == session_id
                    {
                        if let Some((_, buf)) = active
                            .segments
                            .iter_mut()
                            .find(|(mid, _)| *mid == message_id)
                        {
                            buf.push_str(&delta);
                        } else {
                            active.segments.push((message_id.clone(), delta.clone()));
                        }
                    }
                }
                let _ = self.events.send(DaemonEvent::RoomBotStream {
                    room_id: member.room_id,
                    handle: member.handle,
                    session_id,
                    message_id,
                    kind,
                    delta,
                    ts_ms,
                });
            }
            DaemonEvent::TimelineItem { session_id, item } => {
                let Ok(Some(member)) = self.store.get_room_member_by_session(&session_id) else {
                    return;
                };
                match &item {
                    TimelineItem::ToolCall { .. }
                    | TimelineItem::AgentThought { .. }
                    | TimelineItem::PermissionRequest { .. } => {
                        let _ = self.events.send(DaemonEvent::RoomBotToolCall {
                            room_id: member.room_id,
                            handle: member.handle,
                            session_id,
                            item,
                        });
                    }
                    TimelineItem::Error { message, .. } => {
                        let mut rt = self.runtime.lock().await;
                        if let Some(state) = rt.get_mut(&member.room_id)
                            && let Some(ref mut active) = state.active
                            && active.session_id == session_id
                        {
                            active.last_error = Some(message.clone());
                        }
                        let _ = self.events.send(DaemonEvent::RoomBotToolCall {
                            room_id: member.room_id,
                            handle: member.handle,
                            session_id,
                            item,
                        });
                    }
                    TimelineItem::TurnFinished { stop_reason, ts_ms } => {
                        let cancelled = stop_reason.to_ascii_lowercase().contains("cancel");
                        self.finish_bot_turn(&member, cancelled, *ts_ms).await;
                    }
                    _ => {}
                }
            }
            DaemonEvent::SessionUpdated { session } => {
                if let Ok(Some(member)) = self.store.get_room_member_by_session(&session.id) {
                    if session.status == SessionStatus::Error
                        || session.status == SessionStatus::Exited
                    {
                        let had_active = {
                            let rt = self.runtime.lock().await;
                            rt.get(&member.room_id)
                                .and_then(|s| s.active.as_ref())
                                .is_some_and(|a| a.session_id == session.id)
                        };
                        if had_active {
                            self.finish_bot_turn(&member, false, now_ms()).await;
                            return;
                        }
                    }
                    let _ = self.emit_room_updated(&member.room_id).await;
                }
            }
            DaemonEvent::ApprovalRequested { approval } => {
                if let Ok(Some(member)) =
                    self.store.get_room_member_by_session(&approval.session_id)
                {
                    let _ = self.emit_room_updated(&member.room_id).await;
                }
            }
            DaemonEvent::ApprovalResolved { session_id, .. } => {
                if let Ok(Some(member)) = self.store.get_room_member_by_session(&session_id) {
                    let _ = self.emit_room_updated(&member.room_id).await;
                }
            }
            _ => {}
        }
    }

    async fn finish_bot_turn(&self, member: &RoomMemberDbRow, cancelled: bool, ts_ms: i64) {
        let finished = {
            let mut rt = self.runtime.lock().await;
            let Some(state) = rt.get_mut(&member.room_id) else {
                return;
            };
            match &state.active {
                Some(a) if a.session_id == member.session_id => state.active.take(),
                _ => None,
            }
        };
        let Some(active) = finished else {
            return;
        };

        let reply_text = active
            .segments
            .into_iter()
            .map(|(_, s)| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n");

        let Ok(Some(room)) = self.store.get_room(&member.room_id) else {
            return;
        };

        if !reply_text.is_empty() {
            let members = self.store.list_room_members(&room.id).unwrap_or_default();
            let valid_handles: HashSet<String> = members.iter().map(|m| m.handle.clone()).collect();
            let parsed = parse_mentions(&reply_text, &valid_handles, Some(&member.handle));
            let bot_name = self
                .store
                .get_bot(&member.bot_id)
                .ok()
                .flatten()
                .map(|b| b.name)
                .unwrap_or_else(|| member.handle.clone());

            if let Ok(saved_msg) = self.store.append_room_message(
                &room.id,
                &Uuid::new_v4().to_string(),
                RoomSenderKind::Bot,
                Some(&member.handle),
                Some(&bot_name),
                Some(&member.session_id),
                Some(&active.trigger_msg_id),
                &parsed.handles,
                &reply_text,
                &[],
                &[],
                active.hop_count,
                ts_ms,
            ) {
                let _ =
                    self.store
                        .update_room_member_cursor(&room.id, &member.handle, saved_msg.seq);
                let _ = self.events.send(DaemonEvent::RoomMessageAdded {
                    room_id: room.id.clone(),
                    message: saved_msg.clone(),
                });

                if parsed.has_human {
                    emit_notification(
                        &self.events,
                        "room_human_mention",
                        format!("@{} in {}", member.handle, room.title),
                        truncate_inline(&reply_text, 140),
                        Some(member.session_id.clone()),
                        Some(room_route(&room.id)),
                    );
                }

                // Bot-to-bot routing (ignoring @all from bots to prevent broadcast storms).
                if !cancelled && !parsed.handles.is_empty() {
                    let next_hop = active.hop_count + 1;
                    if next_hop > room.max_bot_hops as i64 {
                        let pause = RoomHandoffPause {
                            trigger_seq: saved_msg.seq,
                            hop_count: active.hop_count,
                            pending_handles: parsed.handles.clone(),
                        };
                        {
                            let mut rt = self.runtime.lock().await;
                            let state = rt.entry(room.id.clone()).or_default();
                            state.handoff_paused = Some(pause.clone());
                        }
                        let _ = self.store.append_room_message(
                            &room.id,
                            &Uuid::new_v4().to_string(),
                            RoomSenderKind::System,
                            None,
                            Some("Leash"),
                            None,
                            Some(&saved_msg.id),
                            &parsed.handles,
                            &format!(
                                "Auto-handoff paused after {} bot turns (waiting to notify {}). Tap Continue to proceed.",
                                room.max_bot_hops,
                                parsed
                                    .handles
                                    .iter()
                                    .map(|h| format!("@{h}"))
                                    .collect::<Vec<_>>()
                                    .join(", ")
                            ),
                            &[],
                            &[],
                            active.hop_count,
                            now_ms(),
                        );
                        let _ = self.events.send(DaemonEvent::RoomHandoffPaused {
                            room_id: room.id.clone(),
                            pause,
                        });
                        emit_notification(
                            &self.events,
                            "room_handoff_paused",
                            format!("Handoff paused · {}", room.title),
                            format!(
                                "Reached {} bot turns — tap Continue or @mention a bot.",
                                room.max_bot_hops
                            ),
                            None,
                            Some(room_route(&room.id)),
                        );
                    } else {
                        let mut rt = self.runtime.lock().await;
                        let state = rt.entry(room.id.clone()).or_default();
                        for target in parsed.handles {
                            state.queue.push_back(QueuedBotDispatch {
                                handle: target,
                                trigger_seq: saved_msg.seq,
                                hop_count: next_hop,
                            });
                        }
                    }
                }
            }
        } else if let Some(err_msg) = active.last_error
            && !cancelled
            && let Ok(sys_msg) = self.store.append_room_message(
                &room.id,
                &Uuid::new_v4().to_string(),
                RoomSenderKind::System,
                None,
                Some("Leash"),
                None,
                Some(&active.trigger_msg_id),
                &[],
                &format!("@{} encountered an error: {err_msg}", member.handle),
                &[],
                &[],
                active.hop_count,
                ts_ms,
            )
        {
            let _ = self.events.send(DaemonEvent::RoomMessageAdded {
                room_id: room.id.clone(),
                message: sys_msg,
            });
        }

        // Advance serial queue for the next bot in line.
        self.drain_room_queue(&room.id).await;
        let _ = self.emit_room_updated(&room.id).await;
    }

    pub async fn emit_room_updated(&self, room_id: &str) -> Result<RoomSummary> {
        let row = self
            .store
            .get_room(room_id)?
            .ok_or_else(|| anyhow!("room '{room_id}' not found"))?;
        let sessions: HashMap<String, SessionSummary> = self
            .agents
            .list_sessions()
            .await
            .into_iter()
            .map(|s| (s.id.clone(), s))
            .collect();
        let bots: HashMap<String, BotProfile> = self
            .store
            .list_bots()?
            .into_iter()
            .map(|b| (b.id.clone(), b))
            .collect();
        let summary = {
            let rt = self.runtime.lock().await;
            self.build_room_summary(&row, &sessions, &bots, &rt)?
        };
        let _ = self.events.send(DaemonEvent::RoomUpdated {
            room: summary.clone(),
        });
        Ok(summary)
    }

    fn build_room_summary(
        &self,
        row: &RoomDbRow,
        sessions: &HashMap<String, SessionSummary>,
        bots: &HashMap<String, BotProfile>,
        runtime: &HashMap<String, RoomRuntimeState>,
    ) -> Result<RoomSummary> {
        let member_rows = self.store.list_room_members(&row.id)?;
        let mut members = Vec::with_capacity(member_rows.len());
        let mut pending_approvals = 0usize;

        for m in member_rows {
            let bot = bots.get(&m.bot_id);
            let sess = sessions.get(&m.session_id);
            let approvals = sess.map(|s| s.pending_approvals).unwrap_or(0);
            pending_approvals += approvals;

            members.push(RoomMemberSummary {
                room_id: m.room_id,
                bot_id: m.bot_id,
                handle: m.handle.clone(),
                name: bot
                    .map(|b| b.name.clone())
                    .unwrap_or_else(|| m.handle.clone()),
                avatar: bot
                    .map(|b| b.avatar.clone())
                    .unwrap_or_else(|| "🤖".to_string()),
                color: bot
                    .map(|b| b.color.clone())
                    .unwrap_or_else(|| "emerald".to_string()),
                role: bot.map(|b| b.role.clone()).unwrap_or_default(),
                agent: sess
                    .map(|s| s.agent)
                    .or_else(|| bot.map(|b| b.agent))
                    .unwrap_or(AgentKind::Agy),
                session_id: m.session_id,
                last_seen_seq: m.last_seen_seq,
                joined_at_ms: m.joined_at_ms,
                status: sess.map(|s| s.status).unwrap_or(SessionStatus::Idle),
                mode: sess
                    .and_then(|s| s.mode.clone())
                    .or_else(|| bot.and_then(|b| b.mode.clone())),
                model: sess
                    .and_then(|s| s.model.clone())
                    .or_else(|| bot.and_then(|b| b.model.clone())),
                effort: sess
                    .and_then(|s| s.effort.clone())
                    .or_else(|| bot.and_then(|b| b.effort.clone())),
                usage: sess.and_then(|s| s.usage.clone()),
                config_options: sess.map(|s| s.config_options.clone()).unwrap_or_default(),
                pending_approvals: approvals,
            });
        }

        let last_msg = self.store.get_last_room_message(&row.id)?;
        let (active_handle, queued_handles, handoff_paused) = match runtime.get(&row.id) {
            Some(st) => (
                st.active.as_ref().map(|a| a.handle.clone()),
                st.queue.iter().map(|q| q.handle.clone()).collect(),
                st.handoff_paused.clone(),
            ),
            None => (None, Vec::new(), None),
        };

        Ok(RoomSummary {
            id: row.id.clone(),
            title: row.title.clone(),
            cwd: row.cwd.clone(),
            worktree_path: row.worktree_path.clone(),
            worktree_branch: row.worktree_branch.clone(),
            concurrency_mode: row.concurrency_mode,
            max_bot_hops: row.max_bot_hops,
            paused: row.paused,
            active_handle,
            queued_handles,
            handoff_paused,
            members,
            last_message_preview: last_msg.as_ref().map(|m| truncate_inline(&m.text, 120)),
            last_message_sender: last_msg.as_ref().map(format_sender_tag),
            last_message_ts_ms: last_msg.as_ref().map(|m| m.ts_ms),
            pending_approvals,
            created_at_ms: row.created_at_ms,
            updated_at_ms: row.updated_at_ms,
            project_id: row.project_id.clone(),
            project_origin: row.project_origin,
            archived_at: row.archived_at,
        })
    }
}

fn default_avatar_for_agent(agent: AgentKind) -> &'static str {
    match agent {
        AgentKind::Agy => "🌌",
        AgentKind::Opencode => "⚡",
        AgentKind::Codex => "🔷",
        AgentKind::Claude => "🟠",
    }
}

fn default_color_for_agent(agent: AgentKind) -> &'static str {
    match agent {
        AgentKind::Agy => "sky",
        AgentKind::Opencode => "emerald",
        AgentKind::Codex => "violet",
        AgentKind::Claude => "amber",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use async_trait::async_trait;
    use leash_protocol::{
        ElicitationAction, PromptFile, PromptImage, RuntimeKind, SendPromptResult, SessionDetail,
    };

    struct MockAgentRuntime {
        store: Store,
        sent: Mutex<Vec<(String, String, PromptSource)>>,
        cancelled: Mutex<Vec<String>>,
    }

    impl MockAgentRuntime {
        fn new(store: Store) -> Self {
            Self {
                store,
                sent: Mutex::new(Vec::new()),
                cancelled: Mutex::new(Vec::new()),
            }
        }
    }

    #[async_trait]
    impl AgentRuntime for MockAgentRuntime {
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
            Ok(self.store.get_session(&id)?.unwrap())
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

        async fn list_all_approvals(&self) -> Vec<PendingApproval> {
            Vec::new()
        }

        async fn refresh_commands(&self, id: &str) -> Result<SessionSummary> {
            self.store
                .get_session(id)?
                .ok_or_else(|| anyhow!("session not found"))
        }

        async fn list_all_elicitations(&self) -> Vec<PendingElicitation> {
            Vec::new()
        }

        async fn send_prompt(
            &self,
            id: &str,
            text: String,
            _images: Vec<PromptImage>,
            _files: Vec<PromptFile>,
            source: PromptSource,
        ) -> Result<SendPromptResult> {
            self.sent.lock().await.push((id.to_string(), text, source));
            Ok(SendPromptResult {
                ok: true,
                queued: false,
                queue_id: Uuid::new_v4().to_string(),
                queued_prompts: 0,
            })
        }

        async fn remove_queued_prompt(&self, _session_id: &str, _queue_id: &str) -> Result<bool> {
            Ok(false)
        }

        async fn clear_prompt_queue(&self, _session_id: &str) -> Result<usize> {
            Ok(0)
        }

        async fn drain_prompt_queue(&self, _session_id: &str) -> Result<bool> {
            Ok(false)
        }

        async fn cancel_turn(&self, id: &str) -> Result<()> {
            self.cancelled.lock().await.push(id.to_string());
            Ok(())
        }

        async fn set_paused(&self, _id: &str, _paused: bool) -> Result<()> {
            Ok(())
        }

        async fn rename_session(&self, id: &str, title: String) -> Result<Option<SessionSummary>> {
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
            self.store
                .get_session(id)?
                .ok_or_else(|| anyhow!("not found"))
        }

        async fn resolve_approval(
            &self,
            _session_id: &str,
            _request_id: &str,
            _option_id: Option<String>,
        ) -> Result<()> {
            Ok(())
        }

        async fn resolve_elicitation(
            &self,
            _session_id: &str,
            _request_id: &str,
            _action: ElicitationAction,
            _content: Option<serde_json::Value>,
        ) -> Result<()> {
            Ok(())
        }

        async fn stop_session(&self, id: &str) -> Result<bool> {
            self.store.delete_session(id)
        }
    }

    #[test]
    fn parses_mentions_ignoring_code_emails_and_self() {
        let valid: HashSet<String> = ["architect", "rust", "qa"]
            .into_iter()
            .map(String::from)
            .collect();

        let text = "Hey @Architect, check email test@rust.dev and inline `@qa`.\n\
                    ```rust\n// @qa should be ignored in code\n```\n\
                    Also ask @rust and @rust again, plus @human and @all!";
        let parsed = parse_mentions(text, &valid, Some("architect"));
        assert_eq!(parsed.handles, vec!["rust"]);
        assert!(parsed.has_human);
        assert!(parsed.has_all);
    }

    #[test]
    fn parses_mentions_ignoring_zero_width_characters() {
        let valid: HashSet<String> = ["g-brainstormer", "c-brainstormer", "qa"]
            .into_iter()
            .map(String::from)
            .collect();

        let text = "Ignore `@\u{200B}qa` and email a@g-brainstormer.dev.\n\n\
                    @\u{200B}g-brainstormer pode aplicar esses ajustes.\n\
                    Ping @\u{2060}human and @\u{FEFF}all and @c-\u{200C}brainstormer.";
        let parsed = parse_mentions(text, &valid, Some("c-brainstormer"));
        assert_eq!(parsed.handles, vec!["g-brainstormer"]);
        assert!(parsed.has_human);
        assert!(parsed.has_all);
    }

    #[test]
    fn builds_bootstrap_and_delta_catchup_envelopes() {
        let bot = BotProfile {
            id: "b2".into(),
            slug: "rust".into(),
            name: "Rust Expert".into(),
            avatar: "🦀".into(),
            color: "amber".into(),
            agent: AgentKind::Agy,
            model: None,
            effort: None,
            mode: None,
            role: "Implements backend crates".into(),
            can_edit: true,
            instructions_md: "Write idiomatic Rust.".into(),
            instructions_path: None,
            created_at_ms: 1,
            updated_at_ms: 1,
        };
        let roster = vec![
            (
                "architect".into(),
                "Architect".into(),
                "Designs APIs".into(),
            ),
            (
                "rust".into(),
                "Rust Expert".into(),
                "Implements backend crates".into(),
            ),
        ];
        let m1 = RoomMessage {
            room_id: "r1".into(),
            seq: 1,
            id: "m1".into(),
            sender_kind: RoomSenderKind::Human,
            sender_handle: None,
            sender_name: Some("You".into()),
            sender_session_id: None,
            reply_to_msg_id: None,
            mentions: vec!["architect".into()],
            text: "@architect design auth".into(),
            images: vec![],
            files: vec![],
            hop_count: 0,
            ts_ms: 100,
        };
        let m2 = RoomMessage {
            room_id: "r1".into(),
            seq: 2,
            id: "m2".into(),
            sender_kind: RoomSenderKind::Bot,
            sender_handle: Some("architect".into()),
            sender_name: Some("Architect".into()),
            sender_session_id: Some("s1".into()),
            reply_to_msg_id: Some("m1".into()),
            mentions: vec!["rust".into()],
            text: "Use JWT. @rust please implement.".into(),
            images: vec![],
            files: vec![],
            hop_count: 0,
            ts_ms: 200,
        };

        let first = build_catchup_prompt(
            "Auth Room",
            "/tmp/app",
            "r1",
            "s-rust",
            &bot,
            "rust",
            0,
            &roster,
            std::slice::from_ref(&m1),
            &m2,
            Some(&m1),
            16_000,
        );
        assert!(first.contains("<room_context>"));
        assert!(first.contains("Room ID: r1"));
        assert!(first.contains("Leash Session ID: s-rust"));
        assert!(first.contains("Write idiomatic Rust."));
        assert!(first.contains("<room_catchup from_seq=\"1\" to_seq=\"1\">"));
        assert!(first.contains("Use JWT. @rust please implement."));

        // Subsequent turn (last_seen_seq > 0) omits bootstrap context.
        let second = build_catchup_prompt(
            "Auth Room",
            "/tmp/app",
            "r1",
            "s-rust",
            &bot,
            "rust",
            2,
            &roster,
            &[],
            &m2,
            None,
            16_000,
        );
        assert!(!second.contains("<room_context>"));
        assert!(!second.contains("<room_catchup"));
    }

    #[tokio::test]
    async fn orchestrates_lazy_sync_passive_notes_bot_handoffs_and_hop_guard() {
        let store = Store::open_in_memory().unwrap();
        let mock = Arc::new(MockAgentRuntime::new(store.clone()));
        let (events_tx, _) = broadcast::channel::<DaemonEvent>(128);
        let mgr = RoomManager::new(
            std::env::temp_dir(),
            store.clone(),
            mock.clone(),
            events_tx.clone(),
        );

        let b1 = mgr
            .create_bot(CreateBotRequest {
                slug: "arch".into(),
                name: "Architect".into(),
                avatar: "🏗️".into(),
                color: "sky".into(),
                agent: AgentKind::Agy,
                model: None,
                effort: None,
                mode: None,
                role: "System designer".into(),
                can_edit: false,
                instructions_md: "Be concise.".into(),
                instructions_path: None,
            })
            .unwrap();
        let b2 = mgr
            .create_bot(CreateBotRequest {
                slug: "coder".into(),
                name: "Coder".into(),
                avatar: "🦀".into(),
                color: "amber".into(),
                agent: AgentKind::Opencode,
                model: None,
                effort: None,
                mode: Some("acceptEdits".into()),
                role: "Code author".into(),
                can_edit: true,
                instructions_md: "Write tests.".into(),
                instructions_path: None,
            })
            .unwrap();

        let room = mgr
            .create_room(CreateRoomRequest {
                title: Some("Build Room".into()),
                cwd: "/tmp/non-git-dir".into(),
                bot_ids: vec![b1.id.clone(), b2.id.clone()],
                concurrency_mode: RoomConcurrencyMode::Serial,
                max_bot_hops: 1,
                isolate_worktree: false,
                worktree_branch: None,
                project_id: None,
                reopen_project: None,
            })
            .await
            .unwrap();
        let s1 = room.members[0].session_id.clone();
        let s2 = room.members[1].session_id.clone();

        // 1. Decision 2B: untagged message in multi-bot room is passive -> 0 ACP dispatches.
        let passive = mgr
            .send_human_message(
                &room.id,
                SendRoomMessageRequest {
                    text: "Context note: target latency is 50ms.".into(),
                    images: vec![],
                    files: vec![],
                    reply_to_msg_id: None,
                    target_handles: vec![],
                },
            )
            .await
            .unwrap();
        assert!(passive.passive);
        assert!(passive.dispatched_handles.is_empty());
        assert_eq!(mock.sent.lock().await.len(), 0);

        // 2. Tag @arch -> only @arch wakes, and receives passive note seq=1 in catch-up!
        let r2 = mgr
            .send_human_message(
                &room.id,
                SendRoomMessageRequest {
                    text: "@arch propose a plan".into(),
                    images: vec![],
                    files: vec![],
                    reply_to_msg_id: None,
                    target_handles: vec![],
                },
            )
            .await
            .unwrap();
        assert!(!r2.passive);
        assert_eq!(r2.dispatched_handles, vec!["arch"]);
        {
            let sent = mock.sent.lock().await;
            assert_eq!(sent.len(), 1);
            assert_eq!(sent[0].0, s1);
            assert_eq!(sent[0].2, PromptSource::Room);
            assert!(sent[0].1.contains("target latency is 50ms"));
            assert!(sent[0].1.contains("@arch propose a plan"));
        }

        // 3. @arch streams a reply tagging @coder and finishes -> hop 1 dispatches @coder!
        mgr.handle_daemon_event(DaemonEvent::MessageDelta {
            session_id: s1.clone(),
            message_id: "m-arch-1".into(),
            kind: DeltaKind::AgentMessage,
            delta: "Plan ready. @coder please implement.".into(),
            ts_ms: 500,
        })
        .await;
        mgr.handle_daemon_event(DaemonEvent::TimelineItem {
            session_id: s1.clone(),
            item: TimelineItem::TurnFinished {
                stop_reason: "EndTurn".into(),
                ts_ms: 510,
            },
        })
        .await;

        {
            let sent = mock.sent.lock().await;
            assert_eq!(sent.len(), 2);
            assert_eq!(sent[1].0, s2);
            // @coder receives catch-up of seq=1 (passive note) and seq=2 (human) + trigger seq=3 (@arch)!
            assert!(sent[1].1.contains("target latency is 50ms"));
            assert!(sent[1].1.contains("@arch propose a plan"));
            assert!(sent[1].1.contains("Plan ready. @coder please implement."));
        }

        // 4. @coder tags @arch back -> exceeds max_bot_hops=1, so auto-handoff PAUSES!
        mgr.handle_daemon_event(DaemonEvent::MessageDelta {
            session_id: s2.clone(),
            message_id: "m-coder-1".into(),
            kind: DeltaKind::AgentMessage,
            delta: "Implemented! @arch can you review?".into(),
            ts_ms: 600,
        })
        .await;
        mgr.handle_daemon_event(DaemonEvent::TimelineItem {
            session_id: s2.clone(),
            item: TimelineItem::TurnFinished {
                stop_reason: "EndTurn".into(),
                ts_ms: 610,
            },
        })
        .await;

        // Still only 2 dispatches because hop guard paused handoff to @arch.
        assert_eq!(mock.sent.lock().await.len(), 2);
        let detail = mgr.get_room_detail(&room.id).await.unwrap().unwrap();
        let pause = detail
            .room
            .handoff_paused
            .expect("handoff should be paused");
        assert_eq!(pause.pending_handles, vec!["arch"]);

        // 5. Human clicks Continue -> resumes @arch with hop reset to 0!
        let resumed = mgr.continue_handoff(&room.id).await.unwrap();
        assert!(resumed.handoff_paused.is_none());
        assert_eq!(resumed.active_handle.as_deref(), Some("arch"));
        assert_eq!(mock.sent.lock().await.len(), 3);
        assert_eq!(mock.sent.lock().await[2].0, s1);

        // 6. Stop All cancels active turn cleanly.
        let stopped = mgr.stop_room(&room.id).await.unwrap();
        assert!(stopped.active_handle.is_none());
        assert!(mock.cancelled.lock().await.contains(&s1));
    }

    #[tokio::test]
    async fn bot_handoff_triggers_when_mention_contains_zero_width_space() {
        let store = Store::open_in_memory().unwrap();
        let mock = Arc::new(MockAgentRuntime::new(store.clone()));
        let (events_tx, _) = broadcast::channel::<DaemonEvent>(64);
        let mgr = RoomManager::new(std::env::temp_dir(), store.clone(), mock.clone(), events_tx);

        let b1 = mgr
            .create_bot(CreateBotRequest {
                slug: "c-brainstormer".into(),
                name: "C Brainstormer".into(),
                avatar: "🤖".into(),
                color: "emerald".into(),
                agent: AgentKind::Opencode,
                model: None,
                effort: None,
                mode: None,
                role: "Reviewer".into(),
                can_edit: false,
                instructions_md: String::new(),
                instructions_path: None,
            })
            .unwrap();
        let b2 = mgr
            .create_bot(CreateBotRequest {
                slug: "g-brainstormer".into(),
                name: "G Brainstormer".into(),
                avatar: "🌌".into(),
                color: "sky".into(),
                agent: AgentKind::Agy,
                model: None,
                effort: None,
                mode: None,
                role: "Lead".into(),
                can_edit: true,
                instructions_md: String::new(),
                instructions_path: None,
            })
            .unwrap();

        let room = mgr
            .create_room(CreateRoomRequest {
                title: Some("Artifacts brainstorm".into()),
                cwd: "/tmp/non-git-dir".into(),
                bot_ids: vec![b1.id.clone(), b2.id.clone()],
                concurrency_mode: RoomConcurrencyMode::Serial,
                max_bot_hops: 6,
                isolate_worktree: false,
                worktree_branch: None,
                project_id: None,
                reopen_project: None,
            })
            .await
            .unwrap();
        let s1 = room.members[0].session_id.clone();
        let s2 = room.members[1].session_id.clone();

        mgr.send_human_message(
            &room.id,
            SendRoomMessageRequest {
                text: "@c-brainstormer review the plan".into(),
                images: vec![],
                files: vec![],
                reply_to_msg_id: None,
                target_handles: vec![],
            },
        )
        .await
        .unwrap();

        mgr.handle_daemon_event(DaemonEvent::MessageDelta {
            session_id: s1.clone(),
            message_id: "m-zwsp-1".into(),
            kind: DeltaKind::AgentMessage,
            delta: "Approved.\n\n@\u{200B}g-brainstormer pode aplicar esses ajustes.".into(),
            ts_ms: 500,
        })
        .await;
        mgr.handle_daemon_event(DaemonEvent::TimelineItem {
            session_id: s1,
            item: TimelineItem::TurnFinished {
                stop_reason: "EndTurn".into(),
                ts_ms: 510,
            },
        })
        .await;

        let detail = mgr.get_room_detail(&room.id).await.unwrap().unwrap();
        assert_eq!(detail.messages.len(), 2);
        assert_eq!(detail.messages[1].mentions, vec!["g-brainstormer"]);
        assert_eq!(detail.room.active_handle.as_deref(), Some("g-brainstormer"));
        let sent = mock.sent.lock().await;
        assert_eq!(sent.len(), 2);
        assert_eq!(sent[1].0, s2);
    }

    #[tokio::test]
    async fn promotes_standalone_session_into_multi_bot_room_with_history() {
        let store = Store::open_in_memory().unwrap();
        let mock = Arc::new(MockAgentRuntime::new(store.clone()));
        let (events_tx, _) = broadcast::channel::<DaemonEvent>(64);
        let mgr = RoomManager::new(std::env::temp_dir(), store.clone(), mock.clone(), events_tx);

        let existing = mock
            .create_session(
                Some("standalone-1".into()),
                AgentKind::Agy,
                "/tmp/notes".into(),
                Some("Architecture Notes".into()),
                None,
                Some("Gemini 4 Neon".into()),
                Some("High".into()),
                None,
                None,
                true,
            )
            .await
            .unwrap();
        store
            .append_acp_event(
                &existing.id,
                &TimelineItem::UserMessage {
                    id: "u1".into(),
                    text: "Let's plan v2".into(),
                    images: vec![],
                    files: vec![],
                    source: PromptSource::PrHandoff,
                    ts_ms: 100,
                },
                100,
            )
            .unwrap();
        store
            .append_acp_event(
                &existing.id,
                &TimelineItem::AgentMessage {
                    id: "a1".into(),
                    text: "Sure, here is an outline.".into(),
                    ts_ms: 200,
                },
                200,
            )
            .unwrap();

        let reviewer = mgr
            .create_bot(CreateBotRequest {
                slug: "reviewer".into(),
                name: "Reviewer".into(),
                avatar: "🔍".into(),
                color: "violet".into(),
                agent: AgentKind::Opencode,
                model: None,
                effort: None,
                mode: None,
                role: "Reviews outlines".into(),
                can_edit: false,
                instructions_md: "Review critically.".into(),
                instructions_path: None,
            })
            .unwrap();

        let promoted = mgr
            .promote_session_to_room(
                &existing.id,
                PromoteSessionToRoomRequest {
                    title: None,
                    existing_bot_handle: Some("lead".into()),
                    additional_bot_ids: vec![reviewer.id.clone()],
                    max_bot_hops: Some(5),
                },
            )
            .await
            .unwrap();

        assert_eq!(promoted.title, "Architecture Notes");
        assert_eq!(promoted.members.len(), 2);
        assert_eq!(promoted.members[0].handle, "lead");
        assert_eq!(promoted.members[0].session_id, "standalone-1");
        // Original session is already caught up to the 2 imported messages; new bot starts at 0!
        assert_eq!(promoted.members[0].last_seen_seq, 2);
        assert_eq!(promoted.members[1].handle, "reviewer");
        assert_eq!(promoted.members[1].last_seen_seq, 0);

        let detail = mgr.get_room_detail(&promoted.id).await.unwrap().unwrap();
        assert_eq!(detail.messages.len(), 2);
        assert_eq!(detail.messages[0].text, "Let's plan v2");
        assert_eq!(detail.messages[0].sender_name.as_deref(), Some("Leash"));
        assert_eq!(detail.messages[1].sender_handle.as_deref(), Some("lead"));
    }
}
