use std::sync::Arc;

use anyhow::{Result, bail};
use async_trait::async_trait;
use sentinel_protocol::{MultiplexerInfo, MultiplexerSessionInfo};
use tokio::process::Command;

use crate::diagnostics::which_bin;
use crate::traits::MultiplexerPowerUp;

/// Registry of pluggable multiplexer power-ups (`rex`, `herdr`, `hc`, `tmux`).
///
/// Multiplexers are optional power-ups rather than replacements for `embedded`:
/// any power-up that supports `attach_command` can be opened directly inside
/// Sentinel's embedded `libghostty-vt` terminal for unified visibility and control.
pub struct MultiplexerRegistry {
    providers: Vec<Arc<dyn MultiplexerPowerUp>>,
}

impl MultiplexerRegistry {
    pub fn default_registry() -> Self {
        Self {
            providers: vec![
                Arc::new(RexPowerUp),
                Arc::new(HerdrPowerUp),
                Arc::new(HcPowerUp),
                Arc::new(TmuxPowerUp),
            ],
        }
    }

    pub async fn list_all(&self) -> Vec<MultiplexerInfo> {
        let mut out = Vec::with_capacity(self.providers.len());
        for p in &self.providers {
            let (available, detail, sessions) = p.inspect().await;
            out.push(MultiplexerInfo {
                name: p.name().to_string(),
                available,
                detail,
                supports_embed_attach: p.supports_embed_attach(),
                sessions,
            });
        }
        out
    }

    pub async fn attach_command(&self, name: &str, target: Option<&str>) -> Result<Vec<String>> {
        let provider = self
            .providers
            .iter()
            .find(|p| p.name().eq_ignore_ascii_case(name))
            .ok_or_else(|| anyhow::anyhow!("unknown multiplexer power-up `{name}`"))?;
        provider.attach_command(target).await
    }
}

// ---- Rex ----

pub struct RexPowerUp;

#[async_trait]
impl MultiplexerPowerUp for RexPowerUp {
    fn name(&self) -> &'static str {
        "rex"
    }

    fn supports_embed_attach(&self) -> bool {
        true
    }

    async fn inspect(&self) -> (bool, String, Vec<MultiplexerSessionInfo>) {
        if which_bin("rex").is_none() {
            return (false, "rex CLI not found on PATH".into(), Vec::new());
        }
        let out = Command::new("rex")
            .args(["ls", "--json"])
            .env_remove("REX_SESSION")
            .env_remove("REX_BLOCK")
            .env_remove("REX_WINDOW")
            .output()
            .await;
        match out {
            Ok(res) if res.status.success() => {
                let raw = String::from_utf8_lossy(&res.stdout);
                let mut sessions = Vec::new();
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw)
                    && let Some(arr) = val.get("sessions").and_then(|v| v.as_array())
                {
                    for s in arr {
                        let id = s
                            .get("session_id")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        if id.is_empty() {
                            continue;
                        }
                        let label = s
                            .get("label")
                            .and_then(|v| v.as_str())
                            .filter(|l| !l.is_empty())
                            .unwrap_or(&id)
                            .to_string();
                        let windows = s
                            .get("window_count")
                            .or_else(|| s.get("windows"))
                            .and_then(|v| v.as_u64())
                            .map(|n| format!("{n} windows"));
                        sessions.push(MultiplexerSessionInfo {
                            id,
                            label,
                            detail: windows,
                        });
                    }
                }
                (true, "Rex server reachable".into(), sessions)
            }
            Ok(res) => (
                false,
                format!(
                    "Rex installed, server unreachable: {}",
                    String::from_utf8_lossy(&res.stderr).trim()
                ),
                Vec::new(),
            ),
            Err(err) => (false, err.to_string(), Vec::new()),
        }
    }

    async fn attach_command(&self, target: Option<&str>) -> Result<Vec<String>> {
        if which_bin("rex").is_none() {
            bail!("rex is not installed");
        }
        match target.filter(|t| !t.trim().is_empty()) {
            Some(t) => Ok(vec!["rex".into(), "attach".into(), t.to_string()]),
            None => Ok(vec!["rex".into()]),
        }
    }
}

// ---- Herdr ----

pub struct HerdrPowerUp;

#[async_trait]
impl MultiplexerPowerUp for HerdrPowerUp {
    fn name(&self) -> &'static str {
        "herdr"
    }

    fn supports_embed_attach(&self) -> bool {
        false
    }

    async fn inspect(&self) -> (bool, String, Vec<MultiplexerSessionInfo>) {
        if which_bin("herdr").is_none() {
            return (false, "herdr CLI not found on PATH".into(), Vec::new());
        }
        let out = Command::new("herdr")
            .args(["workspace", "list"])
            .output()
            .await;
        match out {
            Ok(res) if res.status.success() => {
                let raw = String::from_utf8_lossy(&res.stdout);
                let mut sessions = Vec::new();
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
                    let ws_arr = val
                        .get("result")
                        .and_then(|r| r.get("workspaces"))
                        .or_else(|| val.get("workspaces"))
                        .and_then(|v| v.as_array());
                    if let Some(arr) = ws_arr {
                        for w in arr {
                            let id = w
                                .get("workspace_id")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            if id.is_empty() {
                                continue;
                            }
                            let label = w
                                .get("label")
                                .and_then(|v| v.as_str())
                                .filter(|s| !s.is_empty())
                                .unwrap_or(&id)
                                .to_string();
                            sessions.push(MultiplexerSessionInfo {
                                id,
                                label,
                                detail: Some("herdr workspace".into()),
                            });
                        }
                    }
                }
                (true, "Herdr server reachable".into(), sessions)
            }
            Ok(res) => (
                false,
                format!(
                    "Herdr installed, server not running: {}",
                    String::from_utf8_lossy(&res.stderr).trim()
                ),
                Vec::new(),
            ),
            Err(err) => (false, err.to_string(), Vec::new()),
        }
    }

    async fn attach_command(&self, _target: Option<&str>) -> Result<Vec<String>> {
        bail!("Herdr uses its native app UI; use `hc` or `rex` to attach inside embedded libghostty-vt")
    }
}

// ---- herdr-core (hc) ----

pub struct HcPowerUp;

#[async_trait]
impl MultiplexerPowerUp for HcPowerUp {
    fn name(&self) -> &'static str {
        "hc"
    }

    fn supports_embed_attach(&self) -> bool {
        true
    }

    async fn inspect(&self) -> (bool, String, Vec<MultiplexerSessionInfo>) {
        if which_bin("hc").is_none() {
            return (false, "hc (herdr-core) not found on PATH".into(), Vec::new());
        }
        let status = Command::new("hc")
            .args(["server", "status", "--json"])
            .output()
            .await;
        if !matches!(status, Ok(ref o) if o.status.success()) {
            return (
                false,
                "hc installed, core status unavailable".into(),
                Vec::new(),
            );
        }
        let mut sessions = Vec::new();
        if let Ok(ls) = Command::new("hc").args(["ls", "--json"]).output().await
            && ls.status.success()
            && let Ok(val) =
                serde_json::from_slice::<serde_json::Value>(&ls.stdout)
        {
            let arr = val
                .as_array()
                .or_else(|| val.get("terminals").and_then(|t| t.as_array()));
            if let Some(items) = arr {
                for item in items {
                    let id = item
                        .get("address")
                        .or_else(|| item.get("id"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    if id.is_empty() {
                        continue;
                    }
                    let label = item
                        .get("title")
                        .or_else(|| item.get("label"))
                        .and_then(|v| v.as_str())
                        .unwrap_or(&id)
                        .to_string();
                    let state = item
                        .get("state")
                        .and_then(|v| v.as_str())
                        .map(String::from);
                    sessions.push(MultiplexerSessionInfo {
                        id,
                        label,
                        detail: state,
                    });
                }
            }
        }
        (true, "herdr-core reachable".into(), sessions)
    }

    async fn attach_command(&self, target: Option<&str>) -> Result<Vec<String>> {
        if which_bin("hc").is_none() {
            bail!("hc is not installed");
        }
        match target.filter(|t| !t.trim().is_empty()) {
            Some(addr) => Ok(vec!["hc".into(), "attach".into(), addr.to_string()]),
            None => Ok(vec!["hc".into(), "run".into()]),
        }
    }
}

// ---- tmux ----

pub struct TmuxPowerUp;

#[async_trait]
impl MultiplexerPowerUp for TmuxPowerUp {
    fn name(&self) -> &'static str {
        "tmux"
    }

    fn supports_embed_attach(&self) -> bool {
        true
    }

    async fn inspect(&self) -> (bool, String, Vec<MultiplexerSessionInfo>) {
        if which_bin("tmux").is_none() {
            return (false, "tmux not found on PATH".into(), Vec::new());
        }
        let out = Command::new("tmux")
            .args(["list-sessions", "-F", "#{session_name}\t#{session_windows} windows"])
            .output()
            .await;
        match out {
            Ok(res) if res.status.success() => {
                let sessions = String::from_utf8_lossy(&res.stdout)
                    .lines()
                    .filter_map(|line| {
                        let (name, detail) = line.split_once('\t')?;
                        Some(MultiplexerSessionInfo {
                            id: name.to_string(),
                            label: name.to_string(),
                            detail: Some(detail.to_string()),
                        })
                    })
                    .collect();
                (true, "tmux server reachable".into(), sessions)
            }
            _ => (true, "tmux installed (no active server)".into(), Vec::new()),
        }
    }

    async fn attach_command(&self, target: Option<&str>) -> Result<Vec<String>> {
        if which_bin("tmux").is_none() {
            bail!("tmux is not installed");
        }
        match target.filter(|t| !t.trim().is_empty()) {
            Some(t) => Ok(vec!["tmux".into(), "attach".into(), "-t".into(), t.to_string()]),
            None => Ok(vec!["tmux".into(), "new-session".into(), "-A".into(), "-s".into(), "sentinel".into()]),
        }
    }
}
