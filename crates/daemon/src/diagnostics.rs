use std::path::PathBuf;

use sentinel_core::config::SentinelConfig;
use sentinel_protocol::{AgentDiagnostic, AgentKind, InstallAdapterResult};
use tokio::process::Command;

use crate::acp::resolve_agent_command;

pub fn which_bin(bin: &str) -> Option<PathBuf> {
    let p = PathBuf::from(bin);
    if p.is_absolute() || bin.contains('/') {
        return p.is_file().then_some(p);
    }
    let path_var = std::env::var_os("PATH")?;
    std::env::split_paths(&path_var)
        .map(|d| d.join(bin))
        .find(|c| c.is_file())
}

async fn probe_version(bin: &str) -> Option<String> {
    let out = tokio::time::timeout(
        std::time::Duration::from_secs(4),
        Command::new(bin).arg("--version").output(),
    )
    .await
    .ok()?
    .ok()?;
    let combined = if out.status.success() {
        String::from_utf8_lossy(&out.stdout).to_string()
    } else {
        String::from_utf8_lossy(&out.stderr).to_string()
    };
    combined
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(|s| s.chars().take(120).collect())
}

pub async fn run_agent_diagnostics(cfg: &SentinelConfig) -> Vec<AgentDiagnostic> {
    let mut out = Vec::with_capacity(4);
    for agent in [
        AgentKind::Agy,
        AgentKind::Opencode,
        AgentKind::Codex,
        AgentKind::Claude,
    ] {
        let cli_command = match agent {
            AgentKind::Agy => {
                if cfg.agents.agy.command.is_empty() {
                    "agy".to_string()
                } else {
                    cfg.agents.agy.command.clone()
                }
            }
            AgentKind::Opencode => {
                if cfg.agents.opencode.command.is_empty() {
                    "opencode".to_string()
                } else {
                    cfg.agents.opencode.command.clone()
                }
            }
            AgentKind::Codex => {
                if cfg.agents.codex.command.is_empty() {
                    "codex".to_string()
                } else {
                    cfg.agents.codex.command.clone()
                }
            }
            AgentKind::Claude => {
                if cfg.agents.claude.command.is_empty() {
                    "claude".to_string()
                } else {
                    cfg.agents.claude.command.clone()
                }
            }
        };

        let cli_path = which_bin(&cli_command);
        let cli_found = cli_path.is_some();
        let cli_version = if cli_found {
            probe_version(&cli_command).await
        } else {
            None
        };

        let acp_command = resolve_agent_command(agent, cfg);
        let (adapter_bin, adapter_installed, can_auto_install, install_hint) = match agent {
            AgentKind::Agy => (
                None,
                cli_found,
                false,
                (!cli_found).then(|| "Install Google Antigravity CLI (`agy`)".into()),
            ),
            AgentKind::Opencode => (
                None,
                cli_found,
                false,
                (!cli_found).then(|| "Install OpenCode (`npm i -g opencode-ai` or mise)".into()),
            ),
            AgentKind::Codex => {
                let installed = which_bin("codex-acp").is_some();
                (
                    Some("codex-acp".into()),
                    installed,
                    true,
                    (!installed).then(|| "npm install -g @agentclientprotocol/codex-acp".into()),
                )
            }
            AgentKind::Claude => {
                let installed = which_bin("claude-agent-acp").is_some();
                (
                    Some("claude-agent-acp".into()),
                    installed,
                    true,
                    (!installed)
                        .then(|| "npm install -g @agentclientprotocol/claude-agent-acp".into()),
                )
            }
        };

        let acp_ready = match agent {
            AgentKind::Agy | AgentKind::Opencode => cli_found,
            AgentKind::Codex | AgentKind::Claude => {
                adapter_installed || (cli_found && which_bin("npx").is_some())
            }
        };

        out.push(AgentDiagnostic {
            agent,
            display_name: agent.display_name().to_string(),
            cli_command,
            cli_found,
            cli_path: cli_path.map(|p| p.display().to_string()),
            cli_version,
            acp_command,
            acp_ready,
            adapter_bin,
            adapter_installed,
            can_auto_install,
            install_hint,
        });
    }
    out
}

pub async fn install_acp_adapter(agent: AgentKind) -> InstallAdapterResult {
    let pkg = match agent {
        AgentKind::Codex => "@agentclientprotocol/codex-acp",
        AgentKind::Claude => "@agentclientprotocol/claude-agent-acp",
        AgentKind::Agy | AgentKind::Opencode => {
            return InstallAdapterResult {
                ok: false,
                command: String::new(),
                output: String::new(),
                error: Some(format!(
                    "{} has native ACP support built into its CLI; no separate adapter needed",
                    agent.display_name()
                )),
            };
        }
    };

    let (bin, args): (&str, Vec<&str>) = if which_bin("npm").is_some() {
        ("npm", vec!["install", "-g", pkg])
    } else if which_bin("bun").is_some() {
        ("bun", vec!["install", "-g", pkg])
    } else {
        return InstallAdapterResult {
            ok: false,
            command: format!("npm install -g {pkg}"),
            output: String::new(),
            error: Some("neither `npm` nor `bun` was found on PATH".into()),
        };
    };

    let cmd_str = format!("{bin} {}", args.join(" "));
    let out = Command::new(bin).args(&args).output().await;
    match out {
        Ok(res) => {
            let combined = format!(
                "{}\n{}",
                String::from_utf8_lossy(&res.stdout).trim(),
                String::from_utf8_lossy(&res.stderr).trim()
            )
            .trim()
            .to_string();
            if res.status.success() {
                InstallAdapterResult {
                    ok: true,
                    command: cmd_str,
                    output: combined,
                    error: None,
                }
            } else {
                InstallAdapterResult {
                    ok: false,
                    command: cmd_str,
                    output: combined.clone(),
                    error: Some(format!("install exited with {:?}", res.status.code())),
                }
            }
        }
        Err(err) => InstallAdapterResult {
            ok: false,
            command: cmd_str,
            output: String::new(),
            error: Some(err.to_string()),
        },
    }
}
