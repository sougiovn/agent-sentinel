use std::collections::HashMap;
use std::net::TcpListener;
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Result, bail};
use leash_core::config::LeashConfig;
use leash_protocol::{DaemonStatus, RemoteHostConfig, RemoteHostStatus, RemoteTransport};
use tokio::process::{Child, Command};
use tokio::sync::{Mutex, RwLock};
use tracing::{info, warn};

struct ActiveTunnel {
    local_port: u16,
    child: Child,
}

/// Manages remote Leash hosts over Tailscale/HTTPS or managed SSH local port forwards.
pub struct RemoteHostManager {
    config: Arc<RwLock<LeashConfig>>,
    tunnels: Arc<Mutex<HashMap<String, ActiveTunnel>>>,
}

impl RemoteHostManager {
    pub fn new(config: Arc<RwLock<LeashConfig>>) -> Self {
        Self {
            config,
            tunnels: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn resolve_token(host: &RemoteHostConfig) -> Option<String> {
        if let Some(ref env_name) = host.token_env
            && !env_name.trim().is_empty()
            && let Ok(val) = std::env::var(env_name.trim())
            && !val.is_empty()
        {
            return Some(val);
        }
        host.token.clone().filter(|t| !t.is_empty())
    }

    async fn effective_url_for(&self, host: &RemoteHostConfig) -> (Option<String>, Option<u16>) {
        match host.transport {
            RemoteTransport::Http => (
                host.url
                    .as_deref()
                    .map(|u| u.trim().trim_end_matches('/').to_string())
                    .filter(|u| !u.is_empty()),
                None,
            ),
            RemoteTransport::SshTunnel => {
                let mut map = self.tunnels.lock().await;
                if let Some(tunnel) = map.get_mut(&host.id) {
                    // Check if SSH tunnel child is still running
                    match tunnel.child.try_wait() {
                        Ok(None) => {
                            let port = tunnel.local_port;
                            return (Some(format!("http://127.0.0.1:{port}")), Some(port));
                        }
                        _ => {
                            map.remove(&host.id);
                        }
                    }
                }
                (None, None)
            }
        }
    }

    async fn probe_remote(&self, host: &RemoteHostConfig) -> RemoteHostStatus {
        let (effective_url, local_tunnel_port) = self.effective_url_for(host).await;
        let token = Self::resolve_token(host);
        let has_token = token.is_some();

        let Some(ref base_url) = effective_url else {
            let err = match host.transport {
                RemoteTransport::SshTunnel => "SSH tunnel not connected".to_string(),
                RemoteTransport::Http => "No URL configured".to_string(),
            };
            return RemoteHostStatus {
                id: host.id.clone(),
                name: host.name.clone(),
                transport: host.transport,
                connected: false,
                effective_url: None,
                local_tunnel_port: None,
                ssh_target: host.ssh_target.clone(),
                remote_port: host.remote_port,
                has_token,
                auto_connect: host.auto_connect,
                daemon_version: None,
                sessions: 0,
                terminals: 0,
                prs: 0,
                error: Some(err),
            };
        };

        let status_url = format!("{base_url}/api/status");
        let mut cmd = Command::new("curl");
        cmd.args(["-sf", "--max-time", "3"]);
        if let Some(ref tok) = token {
            cmd.args(["-H", &format!("Authorization: Bearer {tok}")]);
        }
        cmd.arg(&status_url);

        match cmd.output().await {
            Ok(out) if out.status.success() => {
                match serde_json::from_slice::<DaemonStatus>(&out.stdout) {
                    Ok(st) => RemoteHostStatus {
                        id: host.id.clone(),
                        name: host.name.clone(),
                        transport: host.transport,
                        connected: true,
                        effective_url,
                        local_tunnel_port,
                        ssh_target: host.ssh_target.clone(),
                        remote_port: host.remote_port,
                        has_token,
                        auto_connect: host.auto_connect,
                        daemon_version: Some(st.version),
                        sessions: st.sessions,
                        terminals: st.terminals,
                        prs: st.prs,
                        error: None,
                    },
                    Err(e) => RemoteHostStatus {
                        id: host.id.clone(),
                        name: host.name.clone(),
                        transport: host.transport,
                        connected: false,
                        effective_url,
                        local_tunnel_port,
                        ssh_target: host.ssh_target.clone(),
                        remote_port: host.remote_port,
                        has_token,
                        auto_connect: host.auto_connect,
                        daemon_version: None,
                        sessions: 0,
                        terminals: 0,
                        prs: 0,
                        error: Some(format!("invalid status JSON: {e}")),
                    },
                }
            }
            Ok(out) => {
                let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
                RemoteHostStatus {
                    id: host.id.clone(),
                    name: host.name.clone(),
                    transport: host.transport,
                    connected: false,
                    effective_url,
                    local_tunnel_port,
                    ssh_target: host.ssh_target.clone(),
                    remote_port: host.remote_port,
                    has_token,
                    auto_connect: host.auto_connect,
                    daemon_version: None,
                    sessions: 0,
                    terminals: 0,
                    prs: 0,
                    error: Some(if err.is_empty() {
                        format!("unreachable (curl exit {:?})", out.status.code())
                    } else {
                        err
                    }),
                }
            }
            Err(e) => RemoteHostStatus {
                id: host.id.clone(),
                name: host.name.clone(),
                transport: host.transport,
                connected: false,
                effective_url,
                local_tunnel_port,
                ssh_target: host.ssh_target.clone(),
                remote_port: host.remote_port,
                has_token,
                auto_connect: host.auto_connect,
                daemon_version: None,
                sessions: 0,
                terminals: 0,
                prs: 0,
                error: Some(e.to_string()),
            },
        }
    }

    pub async fn list_statuses(&self) -> Vec<RemoteHostStatus> {
        let remotes = self.config.read().await.remotes.clone();
        let mut out = Vec::with_capacity(remotes.len());
        for host in remotes {
            out.push(self.probe_remote(&host).await);
        }
        out
    }

    pub async fn status_of(&self, id: &str) -> Result<RemoteHostStatus> {
        let host = self
            .config
            .read()
            .await
            .remotes
            .iter()
            .find(|r| r.id == id)
            .cloned()
            .ok_or_else(|| anyhow::anyhow!("remote host `{id}` not found"))?;
        Ok(self.probe_remote(&host).await)
    }

    pub async fn connect(&self, id: &str) -> Result<RemoteHostStatus> {
        let host = self
            .config
            .read()
            .await
            .remotes
            .iter()
            .find(|r| r.id == id)
            .cloned()
            .ok_or_else(|| anyhow::anyhow!("remote host `{id}` not found"))?;

        if host.transport == RemoteTransport::SshTunnel {
            let ssh_target = host
                .ssh_target
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| anyhow::anyhow!("ssh_target is required for ssh_tunnel transport"))?;

            // Reuse live tunnel if already open
            let need_spawn = {
                let mut map = self.tunnels.lock().await;
                if let Some(t) = map.get_mut(&host.id) {
                    if matches!(t.child.try_wait(), Ok(None)) {
                        false
                    } else {
                        map.remove(&host.id);
                        true
                    }
                } else {
                    true
                }
            };

            if need_spawn {
                let local_port = TcpListener::bind("127.0.0.1:0")
                    .and_then(|l| l.local_addr())
                    .map(|a| a.port())?;
                let forward = format!("127.0.0.1:{local_port}:127.0.0.1:{}", host.remote_port);
                info!(host = %host.name, %ssh_target, %forward, "starting SSH tunnel to remote daemon");

                let child = Command::new("ssh")
                    .args([
                        "-o",
                        "BatchMode=yes",
                        "-o",
                        "ExitOnForwardFailure=yes",
                        "-o",
                        "ServerAliveInterval=15",
                        "-o",
                        "ServerAliveCountMax=3",
                        "-N",
                        "-L",
                        &forward,
                        ssh_target,
                    ])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::piped())
                    .spawn()?;

                self.tunnels
                    .lock()
                    .await
                    .insert(host.id.clone(), ActiveTunnel { local_port, child });

                // Give the SSH tunnel up to 3s to open the local forwarding socket
                for _ in 0..15 {
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    if std::net::TcpStream::connect_timeout(
                        &format!("127.0.0.1:{local_port}").parse().unwrap(),
                        Duration::from_millis(150),
                    )
                    .is_ok()
                    {
                        break;
                    }
                }
            }
        }

        Ok(self.probe_remote(&host).await)
    }

    pub async fn disconnect(&self, id: &str) -> bool {
        let removed = self.tunnels.lock().await.remove(id);
        if let Some(mut tunnel) = removed {
            if let Err(err) = tunnel.child.kill().await {
                warn!(host = %id, %err, "failed killing SSH tunnel");
            }
            true
        } else {
            false
        }
    }

    pub async fn shutdown_all(&self) {
        let mut map = self.tunnels.lock().await;
        for (id, mut tunnel) in map.drain() {
            if let Err(err) = tunnel.child.kill().await {
                warn!(host = %id, %err, "failed killing SSH tunnel on shutdown");
            }
        }
    }

    pub async fn resolved_token_for(&self, id: &str) -> Result<Option<String>> {
        let host = self
            .config
            .read()
            .await
            .remotes
            .iter()
            .find(|r| r.id == id)
            .cloned()
            .ok_or_else(|| anyhow::anyhow!("remote host `{id}` not found"))?;
        Ok(Self::resolve_token(&host))
    }

    pub fn validate_host(host: &RemoteHostConfig) -> Result<()> {
        if host.id.trim().is_empty() || host.name.trim().is_empty() {
            bail!("remote host id and name are required");
        }
        match host.transport {
            RemoteTransport::Http => {
                let url = host.url.as_deref().unwrap_or("").trim();
                if !url.starts_with("http://") && !url.starts_with("https://") {
                    bail!("http transport requires a URL starting with http:// or https://");
                }
            }
            RemoteTransport::SshTunnel => {
                if host.ssh_target.as_deref().unwrap_or("").trim().is_empty() {
                    bail!("ssh_tunnel transport requires sshTarget (e.g. me@my-server)");
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_host_config_auto_connect_defaults_to_true() {
        let cfg: RemoteHostConfig = serde_json::from_value(serde_json::json!({
            "id": "vps",
            "name": "Dev VPS",
            "transport": "http",
            "url": "https://vps.example.ts.net"
        }))
        .expect("deserialize config without autoConnect");
        assert!(cfg.auto_connect);
        assert_eq!(cfg.remote_port, 47821);

        let manual: RemoteHostConfig = serde_json::from_value(serde_json::json!({
            "id": "vps2",
            "name": "Manual VPS",
            "transport": "ssh_tunnel",
            "sshTarget": "dev@vps",
            "autoConnect": false
        }))
        .expect("deserialize config with autoConnect: false");
        assert!(!manual.auto_connect);
    }

    #[tokio::test]
    async fn status_of_reports_auto_connect_without_spawning_tunnel() {
        let mut cfg = LeashConfig::default();
        cfg.remotes.push(RemoteHostConfig {
            id: "ssh-manual".to_string(),
            name: "Manual SSH".to_string(),
            transport: RemoteTransport::SshTunnel,
            url: None,
            ssh_target: Some("dev@example.invalid".to_string()),
            remote_port: 47821,
            token: None,
            token_env: None,
            auto_connect: false,
        });
        let mgr = RemoteHostManager::new(Arc::new(RwLock::new(cfg)));
        let st = mgr.status_of("ssh-manual").await.expect("status_of");
        assert!(!st.connected);
        assert!(!st.auto_connect);
        assert_eq!(st.effective_url, None);
    }
}
