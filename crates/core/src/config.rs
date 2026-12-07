use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use anyhow::{Context, Result, bail};
use sentinel_protocol::{AgentKind, RemoteHostConfig};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

pub const DEFAULT_FIX_TEMPLATE: &str = r#"Sentinel detected new activity on {{prUrl}} that needs your attention.

Evaluator reasoning: {{reason}}

{{items}}

Instructions:
- Fix the items above in this repository, commit, and push to the PR branch.
- You may reply to comments written by bots (user.type "Bot" or login ending in "[bot]").
- Never reply to, react to, or resolve comments written by humans. The user answers them.
- For every human comment above, once you've dealt with it, record a draft so the user sees it in Sentinel's dashboard:
  `sentinel draft {{prUrl}} <item-id> --summary "<what it asks>" --change "<what you changed, with the commit, or why nothing>" --reply "<reply the user can post>"`
  The item id is the bracketed id, like `inline:123`.
- If an item doesn't need a code change, explain why instead of changing code."#;

pub const DEFAULT_INTRO_TEMPLATE: &str = r#"Sentinel started this session to own the pull request {{prUrl}} ({{title}}).

Get familiar with it:
- This directory ({{cwd}}) is a clone of {{repo}}. Check out the PR branch (`gh pr checkout {{number}}`) if it isn't checked out already.
- Read the PR description and diff so you understand the change.

Then stop and wait. Sentinel will resume this session with review comments and failing checks that need fixing.
- Never reply to, react to, or resolve comments written by humans."#;

pub const DEFAULT_TICKET_TEMPLATE: &str = r#"Sentinel started this session to work on the Jira ticket {{key}}: {{summary}}
{{url}}

Ticket description:
{{description}}

Where to work:
- You are in {{cwd}}, which holds the user's local repositories. Work out from the ticket which repository it belongs to and work there.
- If you are not sure which repository to use, or it isn't available locally, stop and ask the user for instructions. Don't guess and don't clone without asking.

What to do:
{{modeInstructions}}

Rules:
- Never reply to, react to, or resolve comments written by humans."#;

pub const DEFAULT_ROUTINE_TEMPLATE: &str = r#"Sentinel started this session to run the routine "{{name}}" ({{id}}), scheduled `{{schedule}}`. This is the run for {{slot}}.
{{description}}

The routine's directory is {{dir}}. It holds ROUTINE.md and any scripts or files the routine uses; use them as its instructions say.
You are in {{cwd}}.

Instructions:
{{instructions}}

Rules:
- Never reply to, react to, or resolve comments written by humans."#;

pub const AGENT_DEFAULT: &str = "default";

/// A model, effort or mode setting, where `"default"` (or blank) leaves the agent's own.
pub fn agent_pref(value: &str) -> Option<String> {
    let v = value.trim();
    (!v.is_empty() && v != AGENT_DEFAULT).then(|| v.to_string())
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(optional_fields = nullable)]
pub struct SentinelConfig {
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
    pub agents: AgentsConfig,
    pub spawn: SpawnConfig,
    pub fix_prompt_template: String,
    pub intro_prompt_template: String,
    pub new_watch: NewWatchConfig,
    pub jira: JiraConfig,
    pub routines: RoutinesConfig,
    pub notifications: NotificationsConfig,
    /// Phase 2: configured remote Sentinel hosts (Tailscale HTTP or SSH tunnel).
    #[serde(default)]
    pub remotes: Vec<RemoteHostConfig>,
}

impl Default for SentinelConfig {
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
            agents: AgentsConfig::default(),
            spawn: SpawnConfig::default(),
            fix_prompt_template: DEFAULT_FIX_TEMPLATE.into(),
            intro_prompt_template: DEFAULT_INTRO_TEMPLATE.into(),
            new_watch: NewWatchConfig::default(),
            jira: JiraConfig::default(),
            routines: RoutinesConfig::default(),
            notifications: NotificationsConfig::default(),
            remotes: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", default)]
#[ts(optional_fields = nullable)]
pub struct EvaluatorConfig {
    pub model: String,
    pub max_budget_usd: f64,
    pub failed_log_lines: usize,
}

impl Default for EvaluatorConfig {
    fn default() -> Self {
        Self {
            model: "sonnet".into(),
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
            layout: "sentinel-tab".into(),
            max_panes_per_tab: 4,
            max_concurrent: 0,
            busy_timeout_min: 60,
            start_timeout_sec: 300,
            session_name: "sentinel".into(),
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
pub struct JiraConfig {
    pub enabled: bool,
    pub command: String,
    pub poll_interval_sec: u64,
    pub label: String,
    pub statuses: Vec<String>,
    pub cwd: String,
    pub model: String,
    pub effort: String,
    /// The permission mode ticket sessions start in; `default` keeps the agent's.
    pub agent_mode: String,
    pub mode: String,
    pub transition_to: String,
    pub review_status: String,
    pub merged_status: String,
    pub closed_status: String,
    pub final_statuses: Vec<String>,
    pub prompt_template: String,
}

impl Default for JiraConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            command: "acli".into(),
            poll_interval_sec: 600,
            label: "sentinel".into(),
            statuses: vec!["To Do".into(), "In Progress".into()],
            cwd: "~/work".into(),
            model: AGENT_DEFAULT.into(),
            effort: AGENT_DEFAULT.into(),
            agent_mode: AGENT_DEFAULT.into(),
            mode: "pr-watch".into(),
            transition_to: "In Progress".into(),
            review_status: "In Review".into(),
            merged_status: "Done".into(),
            closed_status: "In Progress".into(),
            final_statuses: vec!["Done".into(), "CANCELED".into()],
            prompt_template: DEFAULT_TICKET_TEMPLATE.into(),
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
            "ticketFound",
            "ticketTransitioned",
            "ticketDone",
            "mergeConflict",
            "fixNeeded",
            "humanComments",
            "routineStarted",
            "routineSkipped",
            "routineFailed",
            "routineInvalid",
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

impl SentinelConfig {
    pub fn validate(&self) -> Result<()> {
        if self.poll_interval_sec < 30 {
            bail!("pollIntervalSec must be >= 30");
        }
        if self.jira.poll_interval_sec < 60 {
            bail!("jira.pollIntervalSec must be >= 60");
        }
        if self.jira.statuses.is_empty() {
            bail!("jira.statuses must not be empty");
        }
        if !(10..=300).contains(&self.routines.tick_sec) {
            bail!("routines.tickSec must be between 10 and 300");
        }
        if !matches!(self.jira.mode.as_str(), "pr-watch" | "pr" | "plan") {
            bail!("jira.mode must be pr-watch, pr, or plan");
        }
        if !matches!(self.routines.session.as_str(), "new" | "reuse") {
            bail!("routines.session must be new or reuse");
        }
        if !matches!(self.routines.overlap.as_str(), "skip" | "queue") {
            bail!("routines.overlap must be skip or queue");
        }
        Ok(())
    }
}

pub fn parse_config(text: &str) -> Result<SentinelConfig> {
    let cfg: SentinelConfig = serde_json::from_str(text).context("invalid config JSON")?;
    cfg.validate()?;
    Ok(cfg)
}

pub fn load_or_create_config(path: &Path) -> Result<SentinelConfig> {
    if !path.exists() {
        let cfg = SentinelConfig::default();
        save_config(path, &cfg)?;
        return Ok(cfg);
    }
    let text = fs::read_to_string(path)
        .with_context(|| format!("failed to read config {}", path.display()))?;
    parse_config(&text)
}

pub fn save_config(path: &Path, cfg: &SentinelConfig) -> Result<()> {
    cfg.validate()?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension("json.tmp");
    let serialized = format!("{}\n", serde_json::to_string_pretty(cfg)?);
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
        assert!(cfg.jira.enabled);
        assert_eq!(cfg.jira.label, "sentinel");
        assert_eq!(cfg.routines.tick_sec, 30);
        assert_eq!(cfg.agents.claude.command, "claude");
        assert_eq!(cfg.agents.claude.model, AGENT_DEFAULT);
        assert_eq!(cfg.agents.claude.effort, AGENT_DEFAULT);
        assert_eq!(cfg.default_agent, AgentKind::Claude);
        assert_eq!(cfg.notifications.events.get("todosCompleted"), Some(&true));

        let partial = parse_config(r#"{"agents":{"claude":{"command":"cc"}}}"#).unwrap();
        assert_eq!(partial.agents.claude.command, "cc");
        assert_eq!(partial.agents.claude.model, AGENT_DEFAULT);
        assert_eq!(partial.agents.claude.effort, AGENT_DEFAULT);
        assert_eq!(partial.default_agent, AgentKind::Claude);

        let chosen = parse_config(r#"{"defaultAgent":"opencode"}"#).unwrap();
        assert_eq!(chosen.default_agent, AgentKind::Opencode);
    }

    #[test]
    fn resolves_agent_defaults_and_explicit_prefs() {
        let mut cfg = SentinelConfig::default();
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
        assert!(parse_config(r#"{"jira":{"pollIntervalSec":10}}"#).is_err());
    }
}
