use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::Path;

use anyhow::{Context, Result, bail};
use leash_protocol::{AgentKind, RemoteHostConfig};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

pub const DEFAULT_FIX_TEMPLATE: &str = r#"Leash detected new activity on {{prUrl}} that needs your attention.

Evaluator reasoning: {{reason}}

{{items}}

Instructions:
- Fix the items above in this repository, commit, and push to the PR branch.
- You may reply to comments written by bots (user.type "Bot" or login ending in "[bot]").
- Never reply to, react to, or resolve comments written by humans. The user answers them.
- For every human comment above, once you've dealt with it, record a draft so the user sees it in Leash's dashboard:
  `leash draft {{prUrl}} <item-id> --summary "<what it asks>" --change "<what you changed, with the commit, or why nothing>" --reply "<reply the user can post>"`
  The item id is the bracketed id, like `inline:123`.
- If an item doesn't need a code change, explain why instead of changing code.

Leash Session ID: {{sessionId}}"#;

pub const DEFAULT_INTRO_TEMPLATE: &str = r#"Leash started this session to own the pull request {{prUrl}} ({{title}}).

Get familiar with it:
- This directory ({{cwd}}) is a clone of {{repo}}. Check out the PR branch (`gh pr checkout {{number}}`) if it isn't checked out already.
- Read the PR description and diff so you understand the change.

Then stop and wait. Leash will resume this session with review comments and failing checks that need fixing.
- Never reply to, react to, or resolve comments written by humans.

Leash Session ID: {{sessionId}}"#;

pub const DEFAULT_ROUTINE_TEMPLATE: &str = r#"Leash started this session to run the routine "{{name}}" ({{id}}), scheduled `{{schedule}}`. This is the run for {{slot}}.
{{description}}

The routine's directory is {{dir}}. It holds ROUTINE.md and any scripts or files the routine uses; use them as its instructions say.
You are in {{cwd}}.

Instructions:
{{instructions}}

Rules:
- Never reply to, react to, or resolve comments written by humans.

Leash Session ID: {{sessionId}}"#;

/// Placeholder for the Leash session id in prompt templates.
pub const SESSION_ID_PLACEHOLDER: &str = "{{sessionId}}";

/// Prefix of the session context line rendered into prompts.
pub const SESSION_ID_LINE_PREFIX: &str = "Leash Session ID:";

/// Ensures a rendered prompt carries a `Leash Session ID: <id>` line. Custom templates saved
/// without `{{sessionId}}` still get the line appended (once), so agents in shared ACP sessions
/// can pass `--session <id>` to `leash artifact publish`.
pub fn ensure_session_id_line(mut prompt: String, session_id: &str) -> String {
    let session_id = session_id.trim();
    if session_id.is_empty() || prompt.contains(SESSION_ID_LINE_PREFIX) {
        return prompt;
    }
    let len = prompt.trim_end().len();
    prompt.truncate(len);
    if !prompt.is_empty() {
        prompt.push_str("\n\n");
    }
    prompt.push_str(SESSION_ID_LINE_PREFIX);
    prompt.push(' ');
    prompt.push_str(session_id);
    prompt
}

/// Renders the PR intro prompt template, filling its placeholders and guaranteeing the session
/// id line.
pub fn render_intro_prompt(
    template: &str,
    session_id: &str,
    pr_url: &str,
    title: &str,
    repo: &str,
    number: &str,
    cwd: &str,
) -> String {
    let rendered = template
        .replace("{{prUrl}}", pr_url)
        .replace("{{title}}", title)
        .replace("{{repo}}", repo)
        .replace("{{number}}", number)
        .replace("{{cwd}}", cwd)
        .replace(SESSION_ID_PLACEHOLDER, session_id.trim());
    ensure_session_id_line(rendered, session_id)
}

pub const AGENT_DEFAULT: &str = "default";

/// A model, effort or mode setting, where `"default"` (or blank) leaves the agent's own.
pub fn agent_pref(value: &str) -> Option<String> {
    let v = value.trim();
    (!v.is_empty() && v != AGENT_DEFAULT).then(|| v.to_string())
}

/// Most presets the New Session dialog offers; keeps a runaway config from filling the strip.
pub const MAX_SESSION_PRESETS: usize = 24;
pub const MAX_SESSION_PRESET_NAME: usize = 60;
pub const MAX_TAILSCALE_ALLOWED_USERS: usize = 64;

/// Validates a DNS label suitable as a Tailscale device hostname (`1..=63` ASCII letters, digits or
/// hyphens, not starting or ending with `-`).
pub fn validate_tailscale_hostname(raw: &str) -> Result<()> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        bail!("plugins.tailscale.hostname cannot be empty");
    }
    if trimmed.len() > 63 {
        bail!("plugins.tailscale.hostname must be at most 63 characters");
    }
    if trimmed.starts_with('-') || trimmed.ends_with('-') {
        bail!("plugins.tailscale.hostname cannot start or end with '-'");
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        bail!("plugins.tailscale.hostname may only contain ASCII letters, digits and '-'");
    }
    Ok(())
}

/// Upper bound accepted for any `artifacts.max*Bytes` limit (2 GiB).
pub const MAX_ARTIFACT_LIMIT_BYTES: u64 = 2 * 1024 * 1024 * 1024;

/// A saved New Session combination: an agent with its model, thinking level and permission mode.
/// The dialog shows these as one-click starts; the working directory stays its own field.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(optional_fields = nullable)]
pub struct SessionPreset {
    /// Stable id, so the UI can remove this preset.
    pub id: String,
    pub name: String,
    pub agent: AgentKind,
    /// Empty leaves the agent's own choice for that option.
    pub model: String,
    pub effort: String,
    pub mode: String,
}

impl Default for SessionPreset {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            agent: AgentKind::Claude,
            model: String::new(),
            effort: String::new(),
            mode: String::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(optional_fields = nullable)]
pub struct LeashConfig {
    /// v2 runtime mode: "embedded" (default: ACP + libghostty-vt) or external multiplexer power-up.
    pub runtime: String,
    /// Legacy v1 multiplexer setting ("rex" | "herdr" | "hc"). Preserved for compatibility + power-up.
    pub multiplexer: String,
    pub poll_interval_sec: u64,
    pub evaluator: EvaluatorConfig,
    pub ignored_authors: Vec<String>,
    pub failing_conclusions: Vec<String>,
    /// The agent a manual New Session starts with; if it isn't ready, the first ready agent is used.
    pub default_agent: AgentKind,
    /// Saved New Session combinations, shown as quick starts above the custom form.
    pub session_presets: Vec<SessionPreset>,
    pub agents: AgentsConfig,
    pub spawn: SpawnConfig,
    pub fix_prompt_template: String,
    pub intro_prompt_template: String,
    pub new_watch: NewWatchConfig,
    pub routines: RoutinesConfig,
    pub notifications: NotificationsConfig,
    /// Phase 2: configured remote Leash hosts (Tailscale HTTP or SSH tunnel).
    #[serde(default)]
    pub remotes: Vec<RemoteHostConfig>,
    /// Public base URL this daemon is reachable at when publishing artifacts (for example
    /// `https://dev-vps.tailfd4916.ts.net:8449`). Empty uses the daemon's loopback listener.
    #[serde(default)]
    pub public_url: String,
    /// Upload limits and behavior for agent-published artifacts.
    #[serde(default)]
    pub artifacts: ArtifactsConfig,
    /// Opt-in sidecar plugins (e.g. Tailscale tailnet node).
    #[serde(default)]
    pub plugins: PluginsConfig,
}

impl Default for LeashConfig {
    fn default() -> Self {
        Self {
            runtime: "embedded".into(),
            multiplexer: "rex".into(),
            poll_interval_sec: 300,
            evaluator: EvaluatorConfig::default(),
            ignored_authors: vec!["@me".into()],
            failing_conclusions: vec![
                "FAILURE".into(),
                "ERROR".into(),
                "TIMED_OUT".into(),
                "CANCELLED".into(),
                "ACTION_REQUIRED".into(),
                "STARTUP_FAILURE".into(),
            ],
            default_agent: AgentKind::Claude,
            session_presets: Vec::new(),
            agents: AgentsConfig::default(),
            spawn: SpawnConfig::default(),
            fix_prompt_template: DEFAULT_FIX_TEMPLATE.into(),
            intro_prompt_template: DEFAULT_INTRO_TEMPLATE.into(),
            new_watch: NewWatchConfig::default(),
            routines: RoutinesConfig::default(),
            notifications: NotificationsConfig::default(),
            remotes: Vec::new(),
            public_url: String::new(),
            artifacts: ArtifactsConfig::default(),
            plugins: PluginsConfig::default(),
        }
    }
}

/// Size limits (in bytes) enforced while streaming artifact uploads.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(optional_fields = nullable)]
pub struct ArtifactsConfig {
    /// Maximum size of an HTML or Markdown artifact (default 10 MiB).
    pub max_text_bytes: u64,
    /// Maximum size of an image artifact (default 25 MiB).
    pub max_image_bytes: u64,
    /// Maximum size of a video artifact (default 200 MiB).
    pub max_video_bytes: u64,
    /// Maximum size of a generic file artifact (default 50 MiB).
    pub max_file_bytes: u64,
}

impl Default for ArtifactsConfig {
    fn default() -> Self {
        Self {
            max_text_bytes: 10 * 1024 * 1024,
            max_image_bytes: 25 * 1024 * 1024,
            max_video_bytes: 200 * 1024 * 1024,
            max_file_bytes: 50 * 1024 * 1024,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(optional_fields = nullable)]
pub struct EvaluatorConfig {
    /// Agent used to evaluate new PR activity over ACP.
    pub agent: AgentKind,
    /// Model for the evaluator agent; `"default"` keeps the agent's own.
    pub model: String,
    /// Thinking level for the evaluator agent; `"default"` keeps the agent's own.
    pub effort: String,
    pub max_budget_usd: f64,
    pub failed_log_lines: usize,
}

impl Default for EvaluatorConfig {
    fn default() -> Self {
        Self {
            agent: AgentKind::Claude,
            model: "sonnet".into(),
            effort: AGENT_DEFAULT.into(),
            max_budget_usd: 0.0,
            failed_log_lines: 150,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(optional_fields = nullable)]
pub struct AgentCmdConfig {
    pub command: String,
    pub args: Vec<String>,
    /// Optional ACP adapter command override (e.g. `claude-agent-acp` or `codex-acp`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub acp_command: Option<Vec<String>>,
    /// Default model for new sessions of this agent; `"default"` keeps the agent's own.
    pub model: String,
    /// Default thinking level for new sessions of this agent; `"default"` keeps the agent's own.
    pub effort: String,
}

impl Default for AgentCmdConfig {
    fn default() -> Self {
        Self {
            command: String::new(),
            args: Vec::new(),
            acp_command: None,
            model: AGENT_DEFAULT.into(),
            effort: AGENT_DEFAULT.into(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(optional_fields = nullable)]
pub struct AgentsConfig {
    pub claude: AgentCmdConfig,
    pub codex: AgentCmdConfig,
    pub agy: AgentCmdConfig,
    pub opencode: AgentCmdConfig,
}

impl AgentsConfig {
    pub fn for_agent(&self, agent: AgentKind) -> &AgentCmdConfig {
        match agent {
            AgentKind::Agy => &self.agy,
            AgentKind::Opencode => &self.opencode,
            AgentKind::Codex => &self.codex,
            AgentKind::Claude => &self.claude,
        }
    }

    pub fn for_agent_mut(&mut self, agent: AgentKind) -> &mut AgentCmdConfig {
        match agent {
            AgentKind::Agy => &mut self.agy,
            AgentKind::Opencode => &mut self.opencode,
            AgentKind::Codex => &mut self.codex,
            AgentKind::Claude => &mut self.claude,
        }
    }
}

impl Default for AgentsConfig {
    fn default() -> Self {
        Self {
            claude: AgentCmdConfig {
                command: "claude".into(),
                ..AgentCmdConfig::default()
            },
            codex: AgentCmdConfig {
                command: "codex".into(),
                ..AgentCmdConfig::default()
            },
            agy: AgentCmdConfig {
                command: "agy".into(),
                ..AgentCmdConfig::default()
            },
            opencode: AgentCmdConfig {
                command: "opencode".into(),
                ..AgentCmdConfig::default()
            },
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(optional_fields = nullable)]
pub struct SpawnConfig {
    pub layout: String,
    pub max_panes_per_tab: usize,
    pub max_concurrent: usize,
    pub busy_timeout_min: u64,
    pub start_timeout_sec: u64,
    pub session_name: String,
}

impl Default for SpawnConfig {
    fn default() -> Self {
        Self {
            layout: "leash-tab".into(),
            max_panes_per_tab: 4,
            max_concurrent: 0,
            busy_timeout_min: 60,
            start_timeout_sec: 300,
            session_name: "leash".into(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(optional_fields = nullable)]
pub struct NewWatchConfig {
    pub only_mine: bool,
    pub repo_roots: Vec<String>,
    pub model: String,
    pub effort: String,
    /// The agent permission mode new watch sessions start in; `default` keeps the agent's.
    pub agent_mode: String,
    pub start_now: bool,
    pub include_existing: bool,
}

impl Default for NewWatchConfig {
    fn default() -> Self {
        Self {
            only_mine: true,
            repo_roots: vec!["~/work".into()],
            model: AGENT_DEFAULT.into(),
            effort: AGENT_DEFAULT.into(),
            agent_mode: AGENT_DEFAULT.into(),
            start_now: true,
            include_existing: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(optional_fields = nullable)]
pub struct RoutinesConfig {
    pub enabled: bool,
    pub tick_sec: u64,
    pub session: String,
    pub overlap: String,
    pub model: String,
    pub effort: String,
    /// The permission mode routine sessions start in; `default` keeps the agent's.
    pub agent_mode: String,
    /// Path or binary name for Bun, used to execute scripted routines and plugins.
    pub bun_command: String,
    pub prompt_template: String,
}

impl Default for RoutinesConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            tick_sec: 30,
            session: "new".into(),
            overlap: "skip".into(),
            model: AGENT_DEFAULT.into(),
            effort: AGENT_DEFAULT.into(),
            agent_mode: AGENT_DEFAULT.into(),
            bun_command: "bun".into(),
            prompt_template: DEFAULT_ROUTINE_TEMPLATE.into(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(optional_fields = nullable)]
pub struct NotificationsConfig {
    pub enabled: bool,
    pub method: String,
    pub events: BTreeMap<String, bool>,
}

impl Default for NotificationsConfig {
    fn default() -> Self {
        let mut events = BTreeMap::new();
        for ev in [
            "prWatched",
            "mergeConflict",
            "fixNeeded",
            "humanComments",
            "routineStarted",
            "routineSkipped",
            "routineFailed",
            "routineInvalid",
            "routineNotification",
            "todosCompleted",
        ] {
            events.insert(ev.into(), true);
        }
        Self {
            enabled: true,
            method: "auto".into(),
            events,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(optional_fields = nullable)]
pub struct PluginsConfig {
    pub tailscale: TailscalePluginConfig,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(optional_fields = nullable)]
pub struct TailscalePluginConfig {
    /// Start the Tailscale sidecar automatically when the daemon runs (requires `hostname` and the installed plugin binary).
    pub enabled: bool,
    /// User-chosen device hostname on the tailnet (DNS label, e.g. `my-leash`). Never auto-populated.
    pub hostname: String,
    /// Additional tailnet user logins allowed beyond the node owner (empty = owner only).
    pub allowed_users: Vec<String>,
}

/// Validates and canonicalizes `publicUrl`: trims surrounding whitespace and trailing `/`,
/// requires `http://` or `https://` with a non-empty host, and rejects query/fragment parts.
pub fn normalize_public_url(raw: &str) -> Result<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    if trimmed
        .chars()
        .any(|ch| ch.is_whitespace() || ch.is_control())
    {
        bail!("publicUrl must not contain whitespace or control characters");
    }
    let rest = if let Some(rest) = trimmed.strip_prefix("https://") {
        rest
    } else if let Some(rest) = trimmed.strip_prefix("http://") {
        rest
    } else {
        bail!("publicUrl must start with http:// or https://");
    };
    if rest.is_empty() || rest.starts_with('/') {
        bail!("publicUrl must include a host");
    }
    if rest.contains('?') || rest.contains('#') {
        bail!("publicUrl must not include a query string or fragment");
    }
    if trimmed.chars().count() > 512 {
        bail!("publicUrl is too long");
    }
    Ok(trimmed.to_string())
}

impl LeashConfig {
    pub fn validate(&self) -> Result<()> {
        if self.poll_interval_sec < 30 {
            bail!("pollIntervalSec must be >= 30");
        }
        normalize_public_url(&self.public_url)?;
        for (name, value) in [
            ("maxTextBytes", self.artifacts.max_text_bytes),
            ("maxImageBytes", self.artifacts.max_image_bytes),
            ("maxVideoBytes", self.artifacts.max_video_bytes),
            ("maxFileBytes", self.artifacts.max_file_bytes),
        ] {
            if value == 0 || value > MAX_ARTIFACT_LIMIT_BYTES {
                bail!("artifacts.{name} must be between 1 and {MAX_ARTIFACT_LIMIT_BYTES} bytes");
            }
        }
        if !(10..=300).contains(&self.routines.tick_sec) {
            bail!("routines.tickSec must be between 10 and 300");
        }
        if !matches!(self.routines.session.as_str(), "new" | "reuse") {
            bail!("routines.session must be new or reuse");
        }
        if !matches!(self.routines.overlap.as_str(), "skip" | "queue") {
            bail!("routines.overlap must be skip or queue");
        }
        if self.routines.bun_command.trim().is_empty() {
            bail!("routines.bunCommand cannot be empty");
        }
        if self.session_presets.len() > MAX_SESSION_PRESETS {
            bail!("sessionPresets allows at most {MAX_SESSION_PRESETS} presets");
        }
        let mut ids = HashSet::new();
        let mut names = HashSet::new();
        for preset in &self.session_presets {
            if preset.id.trim().is_empty() || !ids.insert(preset.id.trim()) {
                bail!("sessionPresets ids must be non-empty and unique");
            }
            let name = preset.name.trim();
            if name.is_empty() {
                bail!("sessionPresets names cannot be empty");
            }
            if name.chars().count() > MAX_SESSION_PRESET_NAME {
                bail!("sessionPresets names are at most {MAX_SESSION_PRESET_NAME} characters");
            }
            if !names.insert(name.to_lowercase()) {
                bail!("sessionPresets names must be unique");
            }
            if [&preset.model, &preset.effort, &preset.mode]
                .iter()
                .any(|value| value.chars().count() > 120)
            {
                bail!("sessionPresets model, effort and mode are at most 120 characters");
            }
        }
        let ts = &self.plugins.tailscale;
        let ts_host = ts.hostname.trim();
        if ts.enabled && ts_host.is_empty() {
            bail!("plugins.tailscale.hostname is required when plugins.tailscale.enabled is true");
        }
        if !ts_host.is_empty() {
            validate_tailscale_hostname(ts_host)?;
        }
        if ts.allowed_users.len() > MAX_TAILSCALE_ALLOWED_USERS {
            bail!(
                "plugins.tailscale.allowedUsers allows at most {MAX_TAILSCALE_ALLOWED_USERS} entries"
            );
        }
        for user in &ts.allowed_users {
            let u = user.trim();
            if u.is_empty() {
                bail!("plugins.tailscale.allowedUsers entries cannot be empty");
            }
            if u.len() > 254 || u.chars().any(|c| c.is_whitespace() || c == ',') {
                bail!(
                    "plugins.tailscale.allowedUsers entries must be valid logins without whitespace or commas"
                );
            }
        }
        Ok(())
    }
}

pub fn parse_config(text: &str) -> Result<LeashConfig> {
    let mut cfg: LeashConfig = serde_json::from_str(text).context("invalid config JSON")?;
    cfg.public_url = normalize_public_url(&cfg.public_url)?;
    cfg.validate()?;
    Ok(cfg)
}

pub fn load_or_create_config(path: &Path) -> Result<LeashConfig> {
    if !path.exists() {
        let cfg = LeashConfig::default();
        save_config(path, &cfg)?;
        return Ok(cfg);
    }
    let text = fs::read_to_string(path)
        .with_context(|| format!("failed to read config {}", path.display()))?;
    parse_config(&text)
}

pub fn save_config(path: &Path, cfg: &LeashConfig) -> Result<()> {
    let mut cfg = cfg.clone();
    cfg.public_url = normalize_public_url(&cfg.public_url)?;
    cfg.validate()?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("json.tmp");
    let serialized = format!("{}\n", serde_json::to_string_pretty(&cfg)?);
    fs::write(&tmp, serialized)?;
    fs::rename(&tmp, path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loads_partial_v1_config_with_defaults() {
        let raw = r#"{"multiplexer":"rex","pollIntervalSec":120,"jira":{"enabled":true}}"#;
        let cfg = parse_config(raw).unwrap();
        assert_eq!(cfg.runtime, "embedded");
        assert_eq!(cfg.multiplexer, "rex");
        assert_eq!(cfg.poll_interval_sec, 120);
        assert_eq!(cfg.routines.tick_sec, 30);
        assert_eq!(cfg.agents.claude.command, "claude");
        assert_eq!(cfg.agents.claude.model, AGENT_DEFAULT);
        assert_eq!(cfg.agents.claude.effort, AGENT_DEFAULT);
        assert_eq!(cfg.default_agent, AgentKind::Claude);
        assert_eq!(cfg.evaluator.agent, AgentKind::Claude);
        assert_eq!(cfg.evaluator.model, "sonnet");
        assert_eq!(cfg.evaluator.effort, AGENT_DEFAULT);
        assert_eq!(cfg.notifications.events.get("todosCompleted"), Some(&true));

        let eval_cfg = parse_config(
            r#"{"evaluator":{"agent":"codex","model":"gpt-5","effort":"low","maxBudgetUsd":0.25}}"#,
        )
        .unwrap();
        assert_eq!(eval_cfg.evaluator.agent, AgentKind::Codex);
        assert_eq!(eval_cfg.evaluator.model, "gpt-5");
        assert_eq!(eval_cfg.evaluator.effort, "low");
        assert_eq!(eval_cfg.evaluator.max_budget_usd, 0.25);

        let partial = parse_config(r#"{"agents":{"claude":{"command":"cc"}}}"#).unwrap();
        assert_eq!(partial.agents.claude.command, "cc");
        assert_eq!(partial.agents.claude.model, AGENT_DEFAULT);
        assert_eq!(partial.agents.claude.effort, AGENT_DEFAULT);
        assert_eq!(partial.default_agent, AgentKind::Claude);

        let chosen = parse_config(r#"{"defaultAgent":"opencode"}"#).unwrap();
        assert_eq!(chosen.default_agent, AgentKind::Opencode);
        assert!(chosen.session_presets.is_empty());
    }

    #[test]
    fn loads_and_validates_session_presets() {
        let raw = r#"{
            "sessionPresets": [{
                "id": "p1",
                "name": "Antigravity · Plan",
                "agent": "agy",
                "model": "gemini-3-pro",
                "effort": "high",
                "mode": "plan"
            }]
        }"#;
        let cfg = parse_config(raw).unwrap();
        assert_eq!(cfg.session_presets.len(), 1);
        assert_eq!(cfg.session_presets[0].agent, AgentKind::Agy);
        assert_eq!(cfg.session_presets[0].mode, "plan");

        // Missing fields in a preset take their defaults instead of rejecting the file.
        let partial = parse_config(r#"{"sessionPresets":[{"id":"p2","name":"Bare"}]}"#).unwrap();
        assert_eq!(partial.session_presets[0].agent, AgentKind::Claude);
        assert!(partial.session_presets[0].model.is_empty());

        let duplicate_id = parse_config(
            r#"{"sessionPresets":[
                {"id":"p1","name":"One"},
                {"id":"p1","name":"Two"}
            ]}"#,
        );
        assert!(duplicate_id.is_err());

        let duplicate_name = parse_config(
            r#"{"sessionPresets":[
                {"id":"p1","name":"One"},
                {"id":"p2","name":"one"}
            ]}"#,
        );
        assert!(duplicate_name.is_err());

        let blank_name = parse_config(r#"{"sessionPresets":[{"id":"p1","name":"  "}]}"#);
        assert!(blank_name.is_err());

        let mut too_many = LeashConfig::default();
        for i in 0..=MAX_SESSION_PRESETS {
            too_many.session_presets.push(SessionPreset {
                id: format!("p{i}"),
                name: format!("Preset {i}"),
                ..SessionPreset::default()
            });
        }
        assert!(too_many.validate().is_err());
    }

    #[test]
    fn resolves_agent_defaults_and_explicit_prefs() {
        let mut cfg = LeashConfig::default();
        cfg.agents.claude.model = "opus".into();
        cfg.agents.claude.effort = "high".into();

        let claude = cfg.agents.for_agent(AgentKind::Claude);
        assert_eq!(agent_pref(&claude.model).as_deref(), Some("opus"));
        assert_eq!(agent_pref(&claude.effort).as_deref(), Some("high"));
        assert_eq!(agent_pref(&cfg.agents.codex.model), None);
        assert_eq!(agent_pref("  "), None);
        assert_eq!(agent_pref("default"), None);
        assert_eq!(agent_pref("high"), Some("high".into()));

        let codex = cfg.agents.for_agent_mut(AgentKind::Codex);
        codex.model = "gpt-5".into();
        assert_eq!(cfg.agents.codex.model, "gpt-5");
    }

    #[test]
    fn rejects_invalid_intervals() {
        assert!(parse_config(r#"{"pollIntervalSec":10}"#).is_err());
        assert!(parse_config(r#"{"routines":{"tickSec":5}}"#).is_err());
    }

    #[test]
    fn defaults_public_url_and_artifact_limits() {
        let cfg = parse_config("{}").unwrap();
        assert_eq!(cfg.public_url, "");
        assert_eq!(cfg.artifacts, ArtifactsConfig::default());
        assert_eq!(cfg.artifacts.max_text_bytes, 10 * 1024 * 1024);
        assert_eq!(cfg.artifacts.max_image_bytes, 25 * 1024 * 1024);
        assert_eq!(cfg.artifacts.max_video_bytes, 200 * 1024 * 1024);
        assert_eq!(cfg.artifacts.max_file_bytes, 50 * 1024 * 1024);

        // Partial artifacts config keeps the other defaults.
        let partial = parse_config(r#"{"artifacts":{"maxImageBytes":1048576}}"#).unwrap();
        assert_eq!(partial.artifacts.max_image_bytes, 1_048_576);
        assert_eq!(partial.artifacts.max_text_bytes, 10 * 1024 * 1024);
        assert_eq!(partial.artifacts.max_video_bytes, 200 * 1024 * 1024);
    }

    #[test]
    fn normalizes_and_validates_public_url() {
        let cfg =
            parse_config(r#"{"publicUrl":"  https://dev-vps.example.ts.net:8449///  "}"#).unwrap();
        assert_eq!(cfg.public_url, "https://dev-vps.example.ts.net:8449");

        let subpath = parse_config(r#"{"publicUrl":"https://example.com/leash/"}"#).unwrap();
        assert_eq!(subpath.public_url, "https://example.com/leash");

        let local = parse_config(r#"{"publicUrl":"http://127.0.0.1:47821"}"#).unwrap();
        assert_eq!(local.public_url, "http://127.0.0.1:47821");

        for bad in [
            r#"{"publicUrl":"ftp://example.com"}"#,
            r#"{"publicUrl":"javascript:alert(1)"}"#,
            r#"{"publicUrl":"https://"}"#,
            r#"{"publicUrl":"https:///path"}"#,
            r#"{"publicUrl":"https://example.com?x=1"}"#,
            r#"{"publicUrl":"https://example.com/#frag"}"#,
            r#"{"publicUrl":"https://exa mple.com"}"#,
        ] {
            assert!(parse_config(bad).is_err(), "expected rejection for {bad}");
        }

        // Validation rejects bad values even without going through parse_config.
        let cfg = LeashConfig {
            public_url: "notaurl".into(),
            ..LeashConfig::default()
        };
        assert!(cfg.validate().is_err());
    }

    #[test]
    fn rejects_out_of_range_artifact_limits() {
        assert!(parse_config(r#"{"artifacts":{"maxTextBytes":0}}"#).is_err());
        assert!(parse_config(r#"{"artifacts":{"maxVideoBytes":2147483649}}"#).is_err());
        let ok = parse_config(r#"{"artifacts":{"maxFileBytes":2147483648}}"#);
        assert!(ok.is_ok());
    }

    #[test]
    fn default_prompt_templates_carry_the_session_id_placeholder() {
        for template in [
            DEFAULT_FIX_TEMPLATE,
            DEFAULT_INTRO_TEMPLATE,
            DEFAULT_ROUTINE_TEMPLATE,
        ] {
            assert!(
                template.contains("Leash Session ID: {{sessionId}}"),
                "missing session id line in template: {template}"
            );
        }
    }

    #[test]
    fn render_intro_prompt_injects_session_id_into_default_and_custom_templates() {
        let rendered = render_intro_prompt(
            DEFAULT_INTRO_TEMPLATE,
            "sess-intro",
            "https://github.com/acme/web/pull/7",
            "Add tests",
            "acme/web",
            "7",
            "/tmp/repo",
        );
        assert!(rendered.contains("https://github.com/acme/web/pull/7"));
        assert!(rendered.contains("Leash Session ID: sess-intro"));
        assert!(!rendered.contains("{{sessionId}}"));

        let custom = render_intro_prompt(
            "Own {{prUrl}} ({{title}}) in {{cwd}}, repo {{repo}} #{{number}}.",
            "sess-intro",
            "https://github.com/acme/web/pull/7",
            "Add tests",
            "acme/web",
            "7",
            "/tmp/repo",
        );
        assert_eq!(
            custom,
            "Own https://github.com/acme/web/pull/7 (Add tests) in /tmp/repo, repo acme/web #7.\n\nLeash Session ID: sess-intro"
        );

        let with_placeholder = render_intro_prompt(
            "Custom\nLeash Session ID: {{sessionId}}",
            "sess-intro",
            "https://github.com/acme/web/pull/7",
            "Add tests",
            "acme/web",
            "7",
            "/tmp/repo",
        );
        assert_eq!(with_placeholder.matches("Leash Session ID:").count(), 1);
        assert!(with_placeholder.contains("Leash Session ID: sess-intro"));

        // A template that already writes its own line is left untouched.
        let hand_written = render_intro_prompt(
            "Custom\nLeash Session ID: manual",
            "sess-intro",
            "https://github.com/acme/web/pull/7",
            "Add tests",
            "acme/web",
            "7",
            "/tmp/repo",
        );
        assert_eq!(hand_written, "Custom\nLeash Session ID: manual");

        let trailing = render_intro_prompt(
            "Custom {{number}}\n\n",
            "sess-intro",
            "https://github.com/acme/web/pull/7",
            "Add tests",
            "acme/web",
            "7",
            "/tmp/repo",
        );
        assert_eq!(trailing, "Custom 7\n\nLeash Session ID: sess-intro");
        assert_eq!(ensure_session_id_line("Prompt".into(), "  "), "Prompt");
    }

    #[test]
    fn validates_tailscale_plugin_config() {
        let default_cfg = LeashConfig::default();
        assert!(!default_cfg.plugins.tailscale.enabled);
        assert!(default_cfg.plugins.tailscale.hostname.is_empty());
        assert!(default_cfg.plugins.tailscale.allowed_users.is_empty());

        assert!(parse_config(r#"{"plugins":{"tailscale":{"enabled":true}}}"#).is_err());

        let valid = parse_config(
            r#"{"plugins":{"tailscale":{"enabled":true,"hostname":"my-leash-01","allowedUsers":["alice@github","bob@example.com"]}}}"#,
        )
        .unwrap();
        assert!(valid.plugins.tailscale.enabled);
        assert_eq!(valid.plugins.tailscale.hostname, "my-leash-01");
        assert_eq!(valid.plugins.tailscale.allowed_users.len(), 2);

        assert!(parse_config(r#"{"plugins":{"tailscale":{"hostname":"-bad"}}}"#).is_err());
        assert!(parse_config(r#"{"plugins":{"tailscale":{"hostname":"bad-"}}}"#).is_err());
        assert!(parse_config(r#"{"plugins":{"tailscale":{"hostname":"bad.dot"}}}"#).is_err());
        assert!(parse_config(r#"{"plugins":{"tailscale":{"hostname":"bad_under"}}}"#).is_err());
        assert!(
            parse_config(r#"{"plugins":{"tailscale":{"allowedUsers":["bad user"]}}}"#).is_err()
        );
    }
}
