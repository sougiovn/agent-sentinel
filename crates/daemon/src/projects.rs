use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fmt;
use std::path::PathBuf;

use anyhow::Result;
use leash_core::db::{ProjectDbRow, Store};
use leash_core::pr_ref::parse_pr_ref;
use leash_core::worktrees::{expand_home, origin_of};
use leash_protocol::{
    DaemonEvent, PrLifecycle, ProjectAttentionItem, ProjectAttentionKind, ProjectDetachPreview,
    ProjectDetail, ProjectOrigin, ProjectPrNode, ProjectRepoSummary, ProjectRoomNode,
    ProjectSessionNode, ProjectStatus, ProjectSummary,
};
use tokio::sync::broadcast;

use crate::traits::AgentRuntime;

/// Typed project access errors so HTTP handlers can map reopen guards to `409 Conflict`.
#[derive(Debug)]
pub enum ProjectAccessError {
    NotFound(String),
    NotOpen {
        project_id: String,
        status: ProjectStatus,
    },
}

impl fmt::Display for ProjectAccessError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotFound(id) => write!(f, "project '{id}' not found"),
            Self::NotOpen { project_id, status } => write!(
                f,
                "project '{project_id}' is {}; pass reopen_project=true to reopen it",
                status.as_str()
            ),
        }
    }
}

impl std::error::Error for ProjectAccessError {}

/// Validates that a project exists and is open. A closed project is reopened when
/// `reopen_project == Some(true)`; otherwise a typed `NotOpen` error is returned.
pub fn ensure_project_for_write(
    store: &Store,
    project_id: &str,
    reopen_project: Option<bool>,
    now_ms: i64,
) -> Result<ProjectDbRow> {
    let Some(project) = store.get_project(project_id)? else {
        return Err(anyhow::Error::new(ProjectAccessError::NotFound(
            project_id.to_string(),
        )));
    };
    if project.status == ProjectStatus::Open {
        return Ok(project);
    }
    if reopen_project == Some(true) {
        let updated = store
            .update_project(project_id, None, None, Some(ProjectStatus::Open), now_ms)?
            .ok_or_else(|| {
                anyhow::Error::new(ProjectAccessError::NotFound(project_id.to_string()))
            })?;
        return Ok(updated);
    }
    Err(anyhow::Error::new(ProjectAccessError::NotOpen {
        project_id: project_id.to_string(),
        status: project.status,
    }))
}

pub fn emit_projects_changed(events: &broadcast::Sender<DaemonEvent>) {
    let _ = events.send(DaemonEvent::ProjectsChanged);
}

pub async fn list_summaries(
    store: &Store,
    agents: &dyn AgentRuntime,
    status_filter: Option<ProjectStatus>,
) -> Result<Vec<ProjectSummary>> {
    let rows = store.list_projects(status_filter)?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let detail = build_detail(store, agents, row).await?;
        out.push(detail.project);
    }
    Ok(out)
}

pub async fn detail(
    store: &Store,
    agents: &dyn AgentRuntime,
    project_id: &str,
) -> Result<Option<ProjectDetail>> {
    let Some(row) = store.get_project(project_id)? else {
        return Ok(None);
    };
    Ok(Some(build_detail(store, agents, row).await?))
}

pub fn validate_detach_preview(
    store: &Store,
    project_id: &str,
    session_id: Option<&str>,
    room_id: Option<&str>,
) -> Result<ProjectDetachPreview> {
    match (session_id, room_id) {
        (Some(sid), None) => {
            let Some(session) = store.get_session(sid)? else {
                return Ok(ProjectDetachPreview {
                    can_detach: false,
                    reason: Some("session not found".into()),
                    affected_prs: Vec::new(),
                    affected_artifacts: Vec::new(),
                });
            };
            if session.project_id.as_deref() != Some(project_id) {
                return Ok(ProjectDetachPreview {
                    can_detach: false,
                    reason: Some("session is not part of this project".into()),
                    affected_prs: Vec::new(),
                    affected_artifacts: Vec::new(),
                });
            }
            if session.project_origin != Some(ProjectOrigin::Attached) {
                return Ok(ProjectDetachPreview {
                    can_detach: false,
                    reason: Some("sessions created in a project cannot be detached".into()),
                    affected_prs: Vec::new(),
                    affected_artifacts: Vec::new(),
                });
            }
            store.detach_preview_for_session(project_id, sid)
        }
        (None, Some(rid)) => {
            let Some(room) = store.get_room(rid)? else {
                return Ok(ProjectDetachPreview {
                    can_detach: false,
                    reason: Some("room not found".into()),
                    affected_prs: Vec::new(),
                    affected_artifacts: Vec::new(),
                });
            };
            if room.project_id.as_deref() != Some(project_id) {
                return Ok(ProjectDetachPreview {
                    can_detach: false,
                    reason: Some("room is not part of this project".into()),
                    affected_prs: Vec::new(),
                    affected_artifacts: Vec::new(),
                });
            }
            if room.project_origin != Some(ProjectOrigin::Attached) {
                return Ok(ProjectDetachPreview {
                    can_detach: false,
                    reason: Some("rooms created in a project cannot be detached".into()),
                    affected_prs: Vec::new(),
                    affected_artifacts: Vec::new(),
                });
            }
            store.detach_preview_for_room(project_id, rid)
        }
        _ => Ok(ProjectDetachPreview {
            can_detach: false,
            reason: Some("provide exactly one of session_id or room_id".into()),
            affected_prs: Vec::new(),
            affected_artifacts: Vec::new(),
        }),
    }
}

pub fn detach_from_project(
    store: &Store,
    project_id: &str,
    session_id: Option<&str>,
    room_id: Option<&str>,
    now_ms: i64,
) -> Result<bool> {
    let preview = validate_detach_preview(store, project_id, session_id, room_id)?;
    if !preview.can_detach {
        anyhow::bail!(preview.reason.unwrap_or_else(|| "cannot detach".into()));
    }
    let detached = if let Some(sid) = session_id {
        store.detach_session_from_project(sid, now_ms)?
    } else if let Some(rid) = room_id {
        store.detach_room_from_project(rid, now_ms)?
    } else {
        false
    };
    Ok(detached)
}

#[derive(Default)]
struct RepoAccum {
    local_paths: BTreeSet<String>,
    session_ids: BTreeSet<String>,
    room_ids: BTreeSet<String>,
    pr_ids: BTreeSet<String>,
}

fn normalize_local_path(path: &str) -> String {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let expanded = expand_home(trimmed);
    if let Ok(canon) = std::fs::canonicalize(&expanded) {
        return canon.to_string_lossy().into_owned();
    }
    let stripped = expanded.trim_end_matches('/');
    if stripped.is_empty() && expanded.starts_with('/') {
        "/".to_string()
    } else if stripped.is_empty() {
        expanded
    } else {
        stripped.to_string()
    }
}

async fn repo_key_for_path(raw: &str, cache: &mut HashMap<String, String>) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let expanded = expand_home(trimmed);
    if let Some(cached) = cache.get(&expanded) {
        return Some(cached.clone());
    }
    let path = PathBuf::from(&expanded);
    let key = if path.is_dir() {
        match origin_of(&path).await {
            Some(remote) => remote.to_ascii_lowercase(),
            None => normalize_local_path(&expanded),
        }
    } else {
        normalize_local_path(&expanded)
    };
    cache.insert(expanded, key.clone());
    Some(key)
}

fn repo_label(key: &str) -> String {
    if key.starts_with('/') || key.starts_with('~') {
        return key.to_string();
    }
    let parts: Vec<&str> = key.split('/').collect();
    if parts.len() >= 3 {
        format!("{}/{}", parts[parts.len() - 2], parts[parts.len() - 1])
    } else {
        key.to_string()
    }
}

fn truncate_chars(text: &str, max: usize) -> String {
    let mut out = String::new();
    for (idx, ch) in text.chars().enumerate() {
        if idx >= max {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

fn session_paths(session: &leash_protocol::SessionSummary) -> Vec<String> {
    let mut paths = vec![session.cwd.clone()];
    if let Some(ref wt) = session.worktree_path
        && !wt.trim().is_empty()
        && wt != &session.cwd
    {
        paths.push(wt.clone());
    }
    paths
}

async fn build_detail(
    store: &Store,
    agents: &dyn AgentRuntime,
    project: ProjectDbRow,
) -> Result<ProjectDetail> {
    let project_id = project.id.clone();

    let all_sessions_raw = store.list_project_sessions(&project_id)?;
    let mut seen = BTreeSet::new();
    let mut all_sessions = Vec::new();
    for s in all_sessions_raw {
        if seen.insert(s.id.clone()) {
            all_sessions.push(s);
        }
    }
    let sessions_by_id: HashMap<String, leash_protocol::SessionSummary> = all_sessions
        .iter()
        .cloned()
        .map(|s| (s.id.clone(), s))
        .collect();

    let direct_sessions: Vec<leash_protocol::SessionSummary> = all_sessions
        .iter()
        .filter(|s| s.project_id.as_deref() == Some(project_id.as_str()))
        .cloned()
        .collect();

    let rooms = store.list_project_rooms(&project_id)?;
    let mut room_members: HashMap<String, Vec<String>> = HashMap::new();
    let mut all_room_member_sessions: HashMap<String, leash_protocol::SessionSummary> =
        HashMap::new();
    for room in &rooms {
        let members = store.list_room_members(&room.id)?;
        let mut ids = Vec::with_capacity(members.len());
        for m in members {
            ids.push(m.session_id.clone());
            if !sessions_by_id.contains_key(&m.session_id)
                && !all_room_member_sessions.contains_key(&m.session_id)
                && let Some(session) = store.get_session(&m.session_id)?
            {
                all_room_member_sessions.insert(m.session_id.clone(), session);
            }
        }
        room_members.insert(room.id.clone(), ids);
    }
    let mut all_sessions_including_rooms = all_sessions.clone();
    for (sid, session) in &all_room_member_sessions {
        if seen.insert(sid.clone()) {
            all_sessions_including_rooms.push(session.clone());
        }
    }
    let all_sessions_by_id: HashMap<String, leash_protocol::SessionSummary> =
        all_sessions_including_rooms
            .iter()
            .cloned()
            .map(|s| (s.id.clone(), s))
            .collect();

    // Repository discovery from every session/room path (archived included).
    let mut path_cache: HashMap<String, String> = HashMap::new();
    let mut session_repo_keys: HashMap<String, Vec<String>> = HashMap::new();
    let mut session_path_keys: HashMap<String, Vec<(String, String)>> = HashMap::new();
    for session in &all_sessions_including_rooms {
        let mut keys = BTreeSet::new();
        let mut paths = Vec::new();
        for raw in session_paths(session) {
            if let Some(key) = repo_key_for_path(&raw, &mut path_cache).await {
                keys.insert(key.clone());
                paths.push((expand_home(raw.trim()), key));
            }
        }
        session_repo_keys.insert(session.id.clone(), keys.into_iter().collect());
        session_path_keys.insert(session.id.clone(), paths);
    }

    let mut room_repo_keys: HashMap<String, Vec<String>> = HashMap::new();
    let mut room_own_path_keys: HashMap<String, Vec<(String, String)>> = HashMap::new();
    for room in &rooms {
        let mut keys = BTreeSet::new();
        let mut paths = Vec::new();
        let mut raws = vec![room.cwd.clone()];
        if let Some(ref wt) = room.worktree_path
            && !wt.trim().is_empty()
            && wt != &room.cwd
        {
            raws.push(wt.clone());
        }
        for raw in raws {
            if let Some(key) = repo_key_for_path(&raw, &mut path_cache).await {
                keys.insert(key.clone());
                paths.push((expand_home(raw.trim()), key));
            }
        }
        if let Some(member_ids) = room_members.get(&room.id) {
            for sid in member_ids {
                if let Some(member_keys) = session_repo_keys.get(sid) {
                    for key in member_keys {
                        keys.insert(key.clone());
                    }
                }
            }
        }
        room_repo_keys.insert(room.id.clone(), keys.into_iter().collect());
        room_own_path_keys.insert(room.id.clone(), paths);
    }

    let mut repos: BTreeMap<String, RepoAccum> = BTreeMap::new();
    for paths in session_path_keys.values() {
        for (path, key) in paths {
            let acc = repos.entry(key.clone()).or_default();
            if !path.is_empty() {
                acc.local_paths.insert(path.clone());
            }
        }
    }
    for paths in room_own_path_keys.values() {
        for (path, key) in paths {
            let acc = repos.entry(key.clone()).or_default();
            if !path.is_empty() {
                acc.local_paths.insert(path.clone());
            }
        }
    }
    for session in &direct_sessions {
        if let Some(keys) = session_repo_keys.get(&session.id) {
            for key in keys {
                repos
                    .entry(key.clone())
                    .or_default()
                    .session_ids
                    .insert(session.id.clone());
            }
        }
    }
    for room in &rooms {
        if let Some(keys) = room_repo_keys.get(&room.id) {
            for key in keys {
                repos
                    .entry(key.clone())
                    .or_default()
                    .room_ids
                    .insert(room.id.clone());
            }
        }
    }

    let mut prs: Vec<ProjectPrNode> = store.list_prs_for_project(&project_id)?;
    for node in &mut prs {
        let key = parse_pr_ref(&node.pr.pr.id, "github.com")
            .map(|r| format!("{}/{}/{}", r.host, r.owner, r.repo).to_ascii_lowercase())
            .unwrap_or_else(|_| node.repo_key.to_ascii_lowercase());
        node.repo_key = key.clone();
        repos
            .entry(key)
            .or_default()
            .pr_ids
            .insert(node.pr.pr.id.clone());
    }

    // Active session set for the attention panel (archived sessions/rooms excluded).
    let mut active_session_ids: BTreeSet<String> = BTreeSet::new();
    for session in &direct_sessions {
        if session.archived_at.is_none() {
            active_session_ids.insert(session.id.clone());
        }
    }
    let mut active_room_by_session: HashMap<String, String> = HashMap::new();
    for room in &rooms {
        if room.archived_at.is_some() {
            continue;
        }
        if let Some(member_ids) = room_members.get(&room.id) {
            for sid in member_ids {
                let member_active = all_sessions_by_id
                    .get(sid)
                    .is_none_or(|s| s.archived_at.is_none());
                if member_active {
                    active_session_ids.insert(sid.clone());
                    active_room_by_session
                        .entry(sid.clone())
                        .or_insert_with(|| room.id.clone());
                }
            }
        }
    }

    let mut attention = Vec::new();
    for approval in agents.list_all_approvals().await {
        if !active_session_ids.contains(&approval.session_id) {
            continue;
        }
        let detail = all_sessions_by_id
            .get(&approval.session_id)
            .map(|s| s.title.clone());
        attention.push(ProjectAttentionItem {
            kind: ProjectAttentionKind::Approval,
            id: approval.request_id,
            title: approval.title,
            detail,
            session_id: Some(approval.session_id.clone()),
            room_id: active_room_by_session.get(&approval.session_id).cloned(),
            pr_id: None,
            created_at: approval.created_at_ms,
        });
    }
    for elicitation in agents.list_all_elicitations().await {
        if !active_session_ids.contains(&elicitation.session_id) {
            continue;
        }
        let detail = all_sessions_by_id
            .get(&elicitation.session_id)
            .map(|s| s.title.clone());
        attention.push(ProjectAttentionItem {
            kind: ProjectAttentionKind::Elicitation,
            id: elicitation.request_id,
            title: elicitation.message,
            detail,
            session_id: Some(elicitation.session_id.clone()),
            room_id: active_room_by_session.get(&elicitation.session_id).cloned(),
            pr_id: None,
            created_at: elicitation.created_at_ms,
        });
    }
    for pr_node in &prs {
        if pr_node.pr.pr.pr_lifecycle != PrLifecycle::Open {
            continue;
        }
        let pr_id = pr_node.pr.pr.id.clone();
        let pr_title = pr_node.pr.pr.title.clone().unwrap_or_else(|| pr_id.clone());
        for comment in store.list_human_comments(&pr_id)? {
            if comment.gh_resolved || comment.resolved_at.is_some() {
                continue;
            }
            let body = comment.body.trim();
            let title = if body.is_empty() {
                "Human comment".to_string()
            } else {
                truncate_chars(body, 120)
            };
            let author = comment.author.clone().unwrap_or_else(|| "human".into());
            attention.push(ProjectAttentionItem {
                kind: ProjectAttentionKind::HumanComment,
                id: comment.item_id,
                title,
                detail: Some(format!("@{author} on {pr_title}")),
                session_id: None,
                room_id: None,
                pr_id: Some(pr_id.clone()),
                created_at: comment.first_seen_at,
            });
        }
    }
    attention.sort_by(|a, b| {
        a.created_at
            .cmp(&b.created_at)
            .then_with(|| a.id.cmp(&b.id))
    });

    let session_nodes: Vec<ProjectSessionNode> = direct_sessions
        .iter()
        .map(|s| ProjectSessionNode {
            session_id: s.id.clone(),
            agent: s.agent,
            title: Some(s.title.clone()),
            cwd: s.cwd.clone(),
            worktree_path: s.worktree_path.clone(),
            worktree_branch: s.worktree_branch.clone(),
            status: s.status,
            project_origin: s.project_origin.unwrap_or(ProjectOrigin::Attached),
            archived_at: s.archived_at,
            repo_keys: session_repo_keys.get(&s.id).cloned().unwrap_or_default(),
            created_at: s.created_at_ms,
            updated_at: s.updated_at_ms,
        })
        .collect();

    let room_nodes: Vec<ProjectRoomNode> = rooms
        .iter()
        .map(|r| ProjectRoomNode {
            room_id: r.id.clone(),
            name: r.title.clone(),
            cwd: r.cwd.clone(),
            member_count: room_members.get(&r.id).map_or(0, Vec::len),
            project_origin: r.project_origin.unwrap_or(ProjectOrigin::Attached),
            archived_at: r.archived_at,
            repo_keys: room_repo_keys.get(&r.id).cloned().unwrap_or_default(),
            created_at: r.created_at_ms,
            updated_at: r.updated_at_ms,
        })
        .collect();

    let repo_summaries: Vec<ProjectRepoSummary> = repos
        .into_iter()
        .map(|(repo_key, acc)| ProjectRepoSummary {
            label: repo_label(&repo_key),
            repo_key,
            local_paths: acc.local_paths.into_iter().collect(),
            session_ids: acc.session_ids.into_iter().collect(),
            room_ids: acc.room_ids.into_iter().collect(),
            pr_ids: acc.pr_ids.into_iter().collect(),
        })
        .collect();

    let pr_open_count = prs
        .iter()
        .filter(|p| p.pr.pr.pr_lifecycle == PrLifecycle::Open)
        .count();
    let pr_merged_count = prs
        .iter()
        .filter(|p| p.pr.pr.pr_lifecycle == PrLifecycle::Merged)
        .count();
    let pr_closed_count = prs
        .iter()
        .filter(|p| p.pr.pr.pr_lifecycle == PrLifecycle::Closed)
        .count();

    let artifacts =
        crate::artifacts::summaries_from_rows(store.list_artifacts_for_project(&project_id)?);
    let artifact_count = artifacts.len();

    let summary = ProjectSummary {
        id: project.id,
        title: project.title,
        description: project.description,
        status: project.status,
        session_count: direct_sessions.len() + rooms.len(),
        active_session_count: direct_sessions
            .iter()
            .filter(|s| s.archived_at.is_none())
            .count()
            + rooms.iter().filter(|r| r.archived_at.is_none()).count(),
        pr_open_count,
        pr_merged_count,
        pr_closed_count,
        repo_count: repo_summaries.len(),
        attention_count: attention.len(),
        artifact_count,
        created_at: project.created_at,
        updated_at: project.updated_at,
    };

    Ok(ProjectDetail {
        project: summary,
        sessions: session_nodes,
        rooms: room_nodes,
        prs,
        repos: repo_summaries,
        attention,
        artifacts,
    })
}
