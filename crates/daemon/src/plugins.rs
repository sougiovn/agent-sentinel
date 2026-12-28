use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use async_trait::async_trait;
use flate2::read::GzDecoder;
use leash_core::config::{LeashConfig, save_config, validate_tailscale_hostname};
use leash_protocol::{
    DaemonEvent, PluginInfo, PluginInstallResult, PluginInstallSource, TailscaleConnectRequest,
    TailscaleDisconnectRequest, TailscaleState, TailscaleStatus,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{ChildStdin, Command};
use tokio::sync::{Mutex, Notify, RwLock, broadcast, oneshot};
use tracing::{debug, info, warn};

use crate::diagnostics::which_bin;

pub const TAILSCALE_PLUGIN_ID: &str = "tailscale";
pub const TAILSCALE_PLUGIN_BIN: &str = "leash-plugin-tailscale";
const DEFAULT_GITHUB_REPO: &str = "sougiovn/leash";

#[derive(Debug, Clone, Copy)]
pub struct PluginDescriptor {
    pub id: &'static str,
    pub name: &'static str,
    pub description: &'static str,
    pub binary_name: &'static str,
}

pub const KNOWN_PLUGINS: &[PluginDescriptor] = &[PluginDescriptor {
    id: TAILSCALE_PLUGIN_ID,
    name: "Tailscale",
    description: "Expose Leash as a dedicated device on your tailnet with automatic HTTPS (port 443) and zero-token Tailscale identity authentication.",
    binary_name: TAILSCALE_PLUGIN_BIN,
}];

pub fn find_descriptor(id: &str) -> Option<&'static PluginDescriptor> {
    let trimmed = id.trim();
    KNOWN_PLUGINS
        .iter()
        .find(|d| d.id.eq_ignore_ascii_case(trimmed))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct InstalledManifest {
    pub version: String,
    pub sha256: String,
    pub downloaded_from: String,
    pub installed_at_ms: i64,
}

#[async_trait]
pub trait PluginDownloader: Send + Sync {
    async fn fetch_bytes(&self, url: &str) -> Result<Vec<u8>>;
}

pub struct CurlPluginDownloader;

#[async_trait]
impl PluginDownloader for CurlPluginDownloader {
    async fn fetch_bytes(&self, url: &str) -> Result<Vec<u8>> {
        let out = Command::new("curl")
            .args(["-fsSL", "--max-time", "120", url])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .await
            .context("failed to invoke `curl` to download plugin artifact")?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
            bail!(
                "download failed for {url}: {}",
                if err.is_empty() {
                    format!("curl exited with {:?}", out.status.code())
                } else {
                    err
                }
            );
        }
        Ok(out.stdout)
    }
}

#[derive(Debug, Default)]
struct TailscaleRuntime {
    generation: u64,
    state: TailscaleState,
    fqdn: Option<String>,
    url: Option<String>,
    tailnet_name: Option<String>,
    owner_login: Option<String>,
    auth_url: Option<String>,
    error: Option<String>,
    stop_tx: Option<oneshot::Sender<()>>,
}

#[derive(Debug, Deserialize)]
struct SidecarStatusEvent {
    state: String,
    #[serde(default)]
    fqdn: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    tailnet_name: Option<String>,
    #[serde(default)]
    owner_login: Option<String>,
    #[serde(default)]
    auth_url: Option<String>,
    #[serde(default)]
    error: Option<String>,
}

pub struct PluginManager {
    leash_home: PathBuf,
    cfg_path: PathBuf,
    upstream_socket: PathBuf,
    pwa_ready: bool,
    config: Arc<RwLock<LeashConfig>>,
    events_tx: broadcast::Sender<DaemonEvent>,
    downloader: Arc<dyn PluginDownloader>,
    plugin_search_dir: Option<PathBuf>,
    release_base_url: Option<String>,
    tailscale: Arc<Mutex<TailscaleRuntime>>,
}

impl PluginManager {
    pub fn new(
        leash_home: PathBuf,
        cfg_path: PathBuf,
        upstream_socket: PathBuf,
        pwa_ready: bool,
        config: Arc<RwLock<LeashConfig>>,
        events_tx: broadcast::Sender<DaemonEvent>,
    ) -> Self {
        Self::with_downloader(
            leash_home,
            cfg_path,
            upstream_socket,
            pwa_ready,
            config,
            events_tx,
            Arc::new(CurlPluginDownloader),
            std::env::var_os("LEASH_PLUGIN_DIR").map(PathBuf::from),
            std::env::var("LEASH_PLUGIN_RELEASE_BASE_URL")
                .ok()
                .map(|s| s.trim().trim_end_matches('/').to_string())
                .filter(|s| !s.is_empty()),
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn with_downloader(
        leash_home: PathBuf,
        cfg_path: PathBuf,
        upstream_socket: PathBuf,
        pwa_ready: bool,
        config: Arc<RwLock<LeashConfig>>,
        events_tx: broadcast::Sender<DaemonEvent>,
        downloader: Arc<dyn PluginDownloader>,
        plugin_search_dir: Option<PathBuf>,
        release_base_url: Option<String>,
    ) -> Self {
        Self {
            leash_home,
            cfg_path,
            upstream_socket,
            pwa_ready,
            config,
            events_tx,
            downloader,
            plugin_search_dir,
            release_base_url,
            tailscale: Arc::new(Mutex::new(TailscaleRuntime::default())),
        }
    }

    /// Returns the active `https://<node>.<tailnet>.ts.net` URL when the Tailscale sidecar is running.
    pub async fn active_tailscale_url(&self) -> Option<String> {
        let rt = self.tailscale.lock().await;
        if rt.state == TailscaleState::Running {
            rt.url.clone()
        } else {
            None
        }
    }

    fn plugin_dir(&self, id: &str) -> PathBuf {
        self.leash_home.join("plugins").join(id)
    }

    fn managed_binary_path(&self, desc: &PluginDescriptor) -> PathBuf {
        self.plugin_dir(desc.id).join(desc.binary_name)
    }

    fn manifest_path(&self, id: &str) -> PathBuf {
        self.plugin_dir(id).join("manifest.json")
    }

    fn tailscale_state_dir(&self) -> PathBuf {
        self.plugin_dir(TAILSCALE_PLUGIN_ID).join("state")
    }

    fn resolve_binary(&self, desc: &PluginDescriptor) -> (Option<PathBuf>, PluginInstallSource) {
        let managed = self.managed_binary_path(desc);
        if is_executable_file(&managed) {
            return (Some(managed), PluginInstallSource::Managed);
        }
        if let Some(ref dir) = self.plugin_search_dir {
            let candidate = dir.join(desc.binary_name);
            if is_executable_file(&candidate) {
                return (Some(candidate), PluginInstallSource::Path);
            }
        }
        for exe in current_exe_candidates() {
            if let Some(dir) = exe.parent() {
                let sibling = dir.join(desc.binary_name);
                if is_executable_file(&sibling) {
                    return (Some(sibling), PluginInstallSource::Path);
                }
                let repo_plugin = dir
                    .join("../..")
                    .join("plugins")
                    .join(desc.id)
                    .join(desc.binary_name);
                if is_executable_file(&repo_plugin) {
                    let canonical = repo_plugin.canonicalize().unwrap_or(repo_plugin);
                    return (Some(canonical), PluginInstallSource::Path);
                }
            }
        }
        if let Some(on_path) = which_bin(desc.binary_name)
            && is_executable_file(&on_path)
        {
            return (Some(on_path), PluginInstallSource::Path);
        }
        (None, PluginInstallSource::NotInstalled)
    }

    async fn resolve_version(
        &self,
        desc: &PluginDescriptor,
        bin_path: &Path,
        source: PluginInstallSource,
    ) -> Option<String> {
        if source == PluginInstallSource::Managed
            && let Ok(raw) = tokio::fs::read_to_string(self.manifest_path(desc.id)).await
            && let Ok(m) = serde_json::from_str::<InstalledManifest>(&raw)
            && !m.version.trim().is_empty()
        {
            return Some(m.version);
        }
        let out = tokio::time::timeout(
            Duration::from_secs(3),
            Command::new(bin_path)
                .arg("--version")
                .stdin(Stdio::null())
                .output(),
        )
        .await
        .ok()?
        .ok()?;
        if !out.status.success() {
            return None;
        }
        let line = String::from_utf8_lossy(&out.stdout)
            .lines()
            .next()?
            .trim()
            .to_string();
        if line.is_empty() {
            None
        } else {
            Some(
                line.strip_prefix(desc.binary_name)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&line)
                    .to_string(),
            )
        }
    }

    pub async fn list_plugins(&self) -> Vec<PluginInfo> {
        let mut out = Vec::with_capacity(KNOWN_PLUGINS.len());
        for desc in KNOWN_PLUGINS {
            out.push(self.plugin_info(desc).await);
        }
        out
    }

    async fn plugin_info(&self, desc: &PluginDescriptor) -> PluginInfo {
        let (bin, source) = self.resolve_binary(desc);
        let version = match &bin {
            Some(p) => self.resolve_version(desc, p, source).await,
            None => None,
        };
        let (enabled, running) = if desc.id == TAILSCALE_PLUGIN_ID {
            let enabled = self.config.read().await.plugins.tailscale.enabled;
            let st = self.tailscale.lock().await.state;
            let running = matches!(
                st,
                TailscaleState::Starting | TailscaleState::NeedsLogin | TailscaleState::Running
            );
            (enabled, running)
        } else {
            (false, false)
        };
        PluginInfo {
            id: desc.id.to_string(),
            name: desc.name.to_string(),
            description: desc.description.to_string(),
            binary_name: desc.binary_name.to_string(),
            installed: bin.is_some(),
            install_source: source,
            binary_path: bin.map(|p| p.display().to_string()),
            version,
            enabled,
            running,
        }
    }

    pub async fn install_plugin(&self, id: &str) -> Result<PluginInstallResult> {
        let desc = find_descriptor(id)
            .ok_or_else(|| anyhow::anyhow!("unknown plugin `{id}` (available: tailscale)"))?;
        let (os, arch) = platform_target()?;
        let artifact = format!("{}-{os}-{arch}.tar.gz", desc.binary_name);
        let candidate_bases = self.release_base_candidates();

        let mut last_err = None;
        let mut downloaded: Option<(String, Vec<u8>, String)> = None;
        for base in candidate_bases {
            let archive_url = format!("{base}/{artifact}");
            let sha_url = format!("{archive_url}.sha256");
            match self.fetch_and_verify(&archive_url, &sha_url).await {
                Ok((bytes, expected_sha)) => {
                    downloaded = Some((archive_url, bytes, expected_sha));
                    break;
                }
                Err(err) => {
                    last_err = Some(err);
                }
            }
        }

        let (downloaded_from, archive_bytes, sha256) = match downloaded {
            Some(d) => d,
            None => {
                return Err(last_err
                    .unwrap_or_else(|| anyhow::anyhow!("no release URL configured for `{id}`")));
            }
        };

        let plugin_dir = self.plugin_dir(desc.id);
        std::fs::create_dir_all(&plugin_dir)
            .with_context(|| format!("failed to create {}", plugin_dir.display()))?;
        set_dir_mode_0700(&plugin_dir);

        let dest_bin = self.managed_binary_path(desc);
        extract_binary_from_tar_gz(&archive_bytes, desc.binary_name, &dest_bin)?;

        let probed_version = self
            .resolve_version(desc, &dest_bin, PluginInstallSource::Path)
            .await
            .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string());

        let manifest = InstalledManifest {
            version: probed_version,
            sha256: sha256.clone(),
            downloaded_from: downloaded_from.clone(),
            installed_at_ms: now_ms(),
        };
        let manifest_json = serde_json::to_string_pretty(&manifest)?;
        std::fs::write(self.manifest_path(desc.id), format!("{manifest_json}\n"))?;

        info!(
            plugin = desc.id,
            path = %dest_bin.display(),
            sha256 = %sha256,
            "installed Leash sidecar plugin"
        );
        let _ = self.events_tx.send(DaemonEvent::PluginsChanged);

        let info = self.plugin_info(desc).await;
        Ok(PluginInstallResult {
            plugin: info,
            downloaded_from: Some(downloaded_from),
            sha256: Some(sha256),
        })
    }

    fn release_base_candidates(&self) -> Vec<String> {
        if let Some(ref base) = self.release_base_url {
            return vec![base.clone()];
        }
        let repo = std::env::var("LEASH_GITHUB_REPO")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| DEFAULT_GITHUB_REPO.to_string());
        let ver = env!("CARGO_PKG_VERSION");
        vec![
            format!("https://github.com/{repo}/releases/download/v{ver}"),
            format!("https://github.com/{repo}/releases/latest/download"),
        ]
    }

    async fn fetch_and_verify(
        &self,
        archive_url: &str,
        sha_url: &str,
    ) -> Result<(Vec<u8>, String)> {
        let sha_bytes = self
            .downloader
            .fetch_bytes(sha_url)
            .await
            .with_context(|| format!("failed fetching SHA-256 checksum {sha_url}"))?;
        let sha_text = String::from_utf8_lossy(&sha_bytes);
        let expected_hex = parse_sha256_hex(&sha_text)
            .ok_or_else(|| anyhow::anyhow!("invalid SHA-256 checksum format from {sha_url}"))?;

        let archive_bytes = self
            .downloader
            .fetch_bytes(archive_url)
            .await
            .with_context(|| format!("failed fetching plugin archive {archive_url}"))?;

        let actual_hex = hex_encode(&Sha256::digest(&archive_bytes));
        if !actual_hex.eq_ignore_ascii_case(&expected_hex) {
            bail!(
                "SHA-256 checksum mismatch for {archive_url}: expected {expected_hex}, got {actual_hex}"
            );
        }
        Ok((archive_bytes, actual_hex))
    }

    pub async fn uninstall_plugin(&self, id: &str) -> Result<bool> {
        let desc = find_descriptor(id)
            .ok_or_else(|| anyhow::anyhow!("unknown plugin `{id}` (available: tailscale)"))?;
        if desc.id == TAILSCALE_PLUGIN_ID {
            self.stop_tailscale_process().await;
            let mut cfg = self.config.write().await;
            if cfg.plugins.tailscale.enabled {
                cfg.plugins.tailscale.enabled = false;
                save_config(&self.cfg_path, &cfg)?;
            }
        }
        let dir = self.plugin_dir(desc.id);
        let existed = dir.exists();
        if existed {
            std::fs::remove_dir_all(&dir)
                .with_context(|| format!("failed to remove {}", dir.display()))?;
        }
        let _ = self.events_tx.send(DaemonEvent::PluginsChanged);
        Ok(existed)
    }

    pub async fn tailscale_status(&self) -> TailscaleStatus {
        let desc = find_descriptor(TAILSCALE_PLUGIN_ID).expect("tailscale descriptor exists");
        let (bin, source) = self.resolve_binary(desc);
        let version = match &bin {
            Some(p) => self.resolve_version(desc, p, source).await,
            None => None,
        };
        let (enabled, hostname, allowed_users) = {
            let cfg = self.config.read().await;
            (
                cfg.plugins.tailscale.enabled,
                cfg.plugins.tailscale.hostname.clone(),
                cfg.plugins.tailscale.allowed_users.clone(),
            )
        };
        let rt = self.tailscale.lock().await;
        TailscaleStatus {
            installed: bin.is_some(),
            install_source: source,
            binary_path: bin.map(|p| p.display().to_string()),
            version,
            enabled,
            state: rt.state,
            hostname,
            allowed_users,
            fqdn: rt.fqdn.clone(),
            url: rt.url.clone(),
            tailnet_name: rt.tailnet_name.clone(),
            owner_login: rt.owner_login.clone(),
            auth_url: rt.auth_url.clone(),
            error: rt.error.clone(),
            pwa_ready: self.pwa_ready,
        }
    }

    pub async fn tailscale_connect(
        self: &Arc<Self>,
        req: TailscaleConnectRequest,
    ) -> Result<TailscaleStatus> {
        let desc = find_descriptor(TAILSCALE_PLUGIN_ID).expect("tailscale descriptor exists");
        let (bin, _) = self.resolve_binary(desc);
        let bin_path = bin.ok_or_else(|| {
            anyhow::anyhow!(
                "Tailscale plugin is not installed. Install it first in Settings or with `leash plugin install tailscale`."
            )
        })?;

        let (hostname, allowed_users) = {
            let mut cfg = self.config.write().await;
            let next_host = match req.hostname {
                Some(ref h) => h.trim().to_ascii_lowercase(),
                None => cfg.plugins.tailscale.hostname.trim().to_ascii_lowercase(),
            };
            if next_host.is_empty() {
                bail!("Provide your desired Tailscale device hostname before connecting.");
            }
            validate_tailscale_hostname(&next_host)?;

            let next_allowed = match req.allowed_users {
                Some(list) => list
                    .into_iter()
                    .map(|u| u.trim().to_string())
                    .filter(|u| !u.is_empty())
                    .collect(),
                None => cfg.plugins.tailscale.allowed_users.clone(),
            };

            let mut candidate = cfg.clone();
            candidate.plugins.tailscale.hostname = next_host.clone();
            candidate.plugins.tailscale.allowed_users = next_allowed.clone();
            candidate.plugins.tailscale.enabled = true;
            // Never persist `req.auth_key` to disk; save_config validates `candidate` first.
            save_config(&self.cfg_path, &candidate)?;
            *cfg = candidate;
            (next_host, next_allowed)
        };

        let auth_key = req
            .auth_key
            .map(|k| k.trim().to_string())
            .filter(|k| !k.is_empty());

        let ready_notify = self
            .spawn_tailscale_sidecar(bin_path, hostname, allowed_users, auth_key)
            .await?;

        let _ = tokio::time::timeout(Duration::from_millis(1200), ready_notify.notified()).await;
        Ok(self.tailscale_status().await)
    }

    pub async fn tailscale_disconnect(
        &self,
        req: TailscaleDisconnectRequest,
    ) -> Result<TailscaleStatus> {
        self.stop_tailscale_process().await;
        {
            let mut cfg = self.config.write().await;
            if cfg.plugins.tailscale.enabled {
                cfg.plugins.tailscale.enabled = false;
                save_config(&self.cfg_path, &cfg)?;
            }
        }
        if req.clear_state {
            let state_dir = self.tailscale_state_dir();
            if state_dir.exists() {
                let _ = std::fs::remove_dir_all(&state_dir);
            }
        }
        let _ = self.events_tx.send(DaemonEvent::PluginsChanged);
        Ok(self.tailscale_status().await)
    }

    pub fn autostart_if_enabled(self: &Arc<Self>) {
        let mgr = Arc::clone(self);
        tokio::spawn(async move {
            let (enabled, hostname, allowed_users) = {
                let cfg = mgr.config.read().await;
                (
                    cfg.plugins.tailscale.enabled,
                    cfg.plugins.tailscale.hostname.trim().to_ascii_lowercase(),
                    cfg.plugins.tailscale.allowed_users.clone(),
                )
            };
            if !enabled {
                return;
            }
            if hostname.is_empty() {
                mgr.set_tailscale_error("plugins.tailscale.hostname is empty").await;
                return;
            }
            let desc = find_descriptor(TAILSCALE_PLUGIN_ID).expect("tailscale descriptor exists");
            let Some(bin_path) = mgr.resolve_binary(desc).0 else {
                mgr.set_tailscale_error(
                    "Tailscale is enabled in config.json, but `leash-plugin-tailscale` is not installed",
                )
                .await;
                return;
            };
            if let Err(err) = mgr
                .spawn_tailscale_sidecar(bin_path, hostname, allowed_users, None)
                .await
            {
                mgr.set_tailscale_error(&format!("failed to start Tailscale plugin: {err:#}"))
                    .await;
            }
        });
    }

    pub async fn shutdown(&self) {
        self.stop_tailscale_process().await;
    }

    async fn set_tailscale_error(&self, message: &str) {
        warn!(error = message, "Tailscale plugin error");
        let mut rt = self.tailscale.lock().await;
        rt.state = TailscaleState::Error;
        rt.error = Some(message.to_string());
        drop(rt);
        let _ = self.events_tx.send(DaemonEvent::PluginsChanged);
    }

    async fn stop_tailscale_process(&self) {
        let stop_tx = {
            let mut rt = self.tailscale.lock().await;
            rt.generation = rt.generation.wrapping_add(1);
            rt.state = TailscaleState::Stopped;
            rt.fqdn = None;
            rt.url = None;
            rt.tailnet_name = None;
            rt.owner_login = None;
            rt.auth_url = None;
            rt.error = None;
            rt.stop_tx.take()
        };
        if let Some(tx) = stop_tx {
            let _ = tx.send(());
            tokio::time::sleep(Duration::from_millis(60)).await;
        }
    }

    async fn spawn_tailscale_sidecar(
        self: &Arc<Self>,
        bin_path: PathBuf,
        hostname: String,
        allowed_users: Vec<String>,
        auth_key: Option<String>,
    ) -> Result<Arc<Notify>> {
        self.stop_tailscale_process().await;

        let state_dir = self.tailscale_state_dir();
        std::fs::create_dir_all(&state_dir)
            .with_context(|| format!("failed to create {}", state_dir.display()))?;
        set_dir_mode_0700(&state_dir);

        let mut cmd = Command::new(&bin_path);
        cmd.arg("--hostname")
            .arg(&hostname)
            .arg("--state-dir")
            .arg(&state_dir)
            .arg("--upstream-socket")
            .arg(&self.upstream_socket);
        if !allowed_users.is_empty() {
            cmd.arg("--allowed-users").arg(allowed_users.join(","));
        }
        if let Some(key) = auth_key {
            cmd.env("TS_AUTHKEY", key);
        } else {
            cmd.env_remove("TS_AUTHKEY");
        }
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        let mut child = cmd
            .spawn()
            .with_context(|| format!("failed to spawn {}", bin_path.display()))?;
        let child_stdin: Option<ChildStdin> = child.stdin.take();
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| anyhow::anyhow!("missing sidecar stdout"))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| anyhow::anyhow!("missing sidecar stderr"))?;

        let (stop_tx, mut stop_rx) = oneshot::channel::<()>();
        let generation = {
            let mut rt = self.tailscale.lock().await;
            rt.generation = rt.generation.wrapping_add(1);
            rt.state = TailscaleState::Starting;
            rt.fqdn = None;
            rt.url = None;
            rt.tailnet_name = None;
            rt.owner_login = None;
            rt.auth_url = None;
            rt.error = None;
            rt.stop_tx = Some(stop_tx);
            rt.generation
        };
        let _ = self.events_tx.send(DaemonEvent::PluginsChanged);

        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                debug!(target: "leash_plugin_tailscale", "{line}");
            }
        });

        let ready_notify = Arc::new(Notify::new());
        let ready_clone = Arc::clone(&ready_notify);
        let tailscale_rt = Arc::clone(&self.tailscale);
        let events_tx = self.events_tx.clone();

        tokio::spawn(async move {
            let mut held_stdin = child_stdin;
            let mut stdout_lines = BufReader::new(stdout).lines();

            loop {
                tokio::select! {
                    _ = &mut stop_rx => {
                        drop(held_stdin.take());
                        let _ = tokio::time::timeout(Duration::from_secs(2), child.wait()).await;
                        let _ = child.kill().await;
                        ready_clone.notify_waiters();
                        return;
                    }
                    line_res = stdout_lines.next_line() => {
                        match line_res {
                            Ok(Some(line)) => {
                                let trimmed = line.trim();
                                if trimmed.is_empty() {
                                    continue;
                                }
                                let Ok(ev) = serde_json::from_str::<SidecarStatusEvent>(trimmed) else {
                                    debug!(line = trimmed, "ignoring non-JSON line from Tailscale sidecar");
                                    continue;
                                };
                                let mut rt = tailscale_rt.lock().await;
                                if rt.generation != generation {
                                    return;
                                }
                                let notify_ready = apply_sidecar_event(&mut rt, ev);
                                drop(rt);
                                let _ = events_tx.send(DaemonEvent::PluginsChanged);
                                if notify_ready {
                                    ready_clone.notify_waiters();
                                }
                            }
                            Ok(None) | Err(_) => {
                                break;
                            }
                        }
                    }
                }
            }

            let status = child.wait().await.ok();
            let mut rt = tailscale_rt.lock().await;
            if rt.generation != generation {
                return;
            }
            rt.stop_tx = None;
            if rt.state != TailscaleState::Error {
                rt.state = TailscaleState::Error;
                rt.error = Some(match status.and_then(|s| s.code()) {
                    Some(code) => format!("Tailscale plugin exited unexpectedly (code {code})"),
                    None => "Tailscale plugin exited unexpectedly".to_string(),
                });
            }
            drop(rt);
            let _ = events_tx.send(DaemonEvent::PluginsChanged);
            ready_clone.notify_waiters();
        });

        Ok(ready_notify)
    }
}

fn apply_sidecar_event(rt: &mut TailscaleRuntime, ev: SidecarStatusEvent) -> bool {
    match ev.state.as_str() {
        "starting" => {
            rt.state = TailscaleState::Starting;
            rt.error = None;
            false
        }
        "needs_login" => {
            rt.state = TailscaleState::NeedsLogin;
            rt.auth_url = ev.auth_url.filter(|u| !u.is_empty());
            rt.error = None;
            rt.auth_url.is_some()
        }
        "running" => {
            rt.state = TailscaleState::Running;
            rt.fqdn = ev.fqdn.filter(|s| !s.is_empty());
            rt.url = ev
                .url
                .filter(|s| !s.is_empty())
                .or_else(|| rt.fqdn.as_ref().map(|f| format!("https://{f}")));
            rt.tailnet_name = ev.tailnet_name.filter(|s| !s.is_empty());
            rt.owner_login = ev.owner_login.filter(|s| !s.is_empty());
            rt.auth_url = None;
            rt.error = None;
            true
        }
        "error" => {
            rt.state = TailscaleState::Error;
            rt.error = Some(
                ev.error
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "Tailscale sidecar reported an error".to_string()),
            );
            true
        }
        _ => false,
    }
}

fn platform_target() -> Result<(&'static str, &'static str)> {
    let os = match std::env::consts::OS {
        "linux" => "linux",
        "macos" => "darwin",
        other => bail!("Tailscale plugin auto-install is not supported on OS `{other}`"),
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "amd64",
        "aarch64" => "arm64",
        other => bail!("Tailscale plugin auto-install is not supported on architecture `{other}`"),
    };
    Ok((os, arch))
}

fn parse_sha256_hex(text: &str) -> Option<String> {
    let token = text.split_whitespace().next()?.trim();
    if token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(token.to_ascii_lowercase())
    } else {
        None
    }
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn extract_binary_from_tar_gz(archive_bytes: &[u8], binary_name: &str, dest: &Path) -> Result<()> {
    let gz = GzDecoder::new(archive_bytes);
    let mut archive = tar::Archive::new(gz);
    let entries = archive
        .entries()
        .context("failed reading plugin tar.gz entries")?;

    for entry_res in entries {
        let mut entry = entry_res.context("corrupt tar entry in plugin archive")?;
        if !entry.header().entry_type().is_file() {
            continue;
        }
        let path = entry.path().context("invalid entry path in plugin archive")?;
        if path.file_name().and_then(|n| n.to_str()) != Some(binary_name) {
            continue;
        }

        let tmp = dest.with_file_name(format!(".{binary_name}.tmp-{}", uuid::Uuid::new_v4()));
        let mut buf = Vec::new();
        entry
            .read_to_end(&mut buf)
            .context("failed extracting plugin binary from tar.gz")?;
        write_executable_file(&tmp, &buf)?;
        std::fs::rename(&tmp, dest)
            .with_context(|| format!("failed moving plugin binary into {}", dest.display()))?;
        return Ok(());
    }
    bail!("plugin archive did not contain `{binary_name}`")
}

fn write_executable_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .mode(0o755)
            .open(path)?;
        f.write_all(bytes)
    }
    #[cfg(not(unix))]
    {
        let mut f = std::fs::File::create(path)?;
        f.write_all(bytes)
    }
}

fn set_dir_mode_0700(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700));
    }
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

pub fn current_exe_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Ok(canon) = exe.canonicalize()
            && canon != exe
        {
            out.push(canon);
        }
        out.push(exe);
    }
    out
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[allow(dead_code)]
type _UnusedMap = HashMap<String, String>;

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::Compression;
    use flate2::write::GzEncoder;

    struct FakeDownloader {
        files: HashMap<String, Vec<u8>>,
    }

    #[async_trait]
    impl PluginDownloader for FakeDownloader {
        async fn fetch_bytes(&self, url: &str) -> Result<Vec<u8>> {
            self.files
                .get(url)
                .cloned()
                .ok_or_else(|| anyhow::anyhow!("404 not found: {url}"))
        }
    }

    fn build_tar_gz(binary_name: &str, script: &str) -> Vec<u8> {
        let mut gz = GzEncoder::new(Vec::new(), Compression::default());
        {
            let mut builder = tar::Builder::new(&mut gz);
            let bytes = script.as_bytes();
            let mut header = tar::Header::new_gnu();
            header.set_size(bytes.len() as u64);
            header.set_mode(0o755);
            header.set_cksum();
            builder
                .append_data(&mut header, binary_name, bytes)
                .unwrap();
            builder.finish().unwrap();
        }
        gz.finish().unwrap()
    }

    fn temp_home(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "leash-plugins-{label}-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn install_verifies_sha256_and_rejects_tampered_archive() {
        let home = temp_home("install");
        let cfg_path = home.join("config.json");
        let sock = home.join("leash.sock");
        let (os, arch) = platform_target().unwrap();
        let artifact = format!("{TAILSCALE_PLUGIN_BIN}-{os}-{arch}.tar.gz");
        let base = "https://releases.leash.test/v0.2.0";
        let archive_url = format!("{base}/{artifact}");
        let sha_url = format!("{archive_url}.sha256");

        let script = "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'leash-plugin-tailscale 0.2.0-test'; exit 0; fi\n";
        let archive = build_tar_gz(TAILSCALE_PLUGIN_BIN, script);
        let good_sha = hex_encode(&Sha256::digest(&archive));

        let mut bad_files = HashMap::new();
        bad_files.insert(archive_url.clone(), archive.clone());
        bad_files.insert(
            sha_url.clone(),
            format!(
                "0000000000000000000000000000000000000000000000000000000000000000  {artifact}\n"
            )
            .into_bytes(),
        );
        let (tx, _) = broadcast::channel(32);
        let bad_mgr = PluginManager::with_downloader(
            home.clone(),
            cfg_path.clone(),
            sock.clone(),
            true,
            Arc::new(RwLock::new(LeashConfig::default())),
            tx.clone(),
            Arc::new(FakeDownloader { files: bad_files }),
            None,
            Some(base.into()),
        );
        let err = bad_mgr.install_plugin("tailscale").await.unwrap_err();
        assert!(err.to_string().contains("SHA-256 checksum mismatch"));
        assert!(!home.join("plugins/tailscale/leash-plugin-tailscale").exists());

        let mut good_files = HashMap::new();
        good_files.insert(archive_url.clone(), archive);
        good_files.insert(sha_url, format!("{good_sha}  {artifact}\n").into_bytes());
        let mgr = PluginManager::with_downloader(
            home.clone(),
            cfg_path,
            sock,
            true,
            Arc::new(RwLock::new(LeashConfig::default())),
            tx,
            Arc::new(FakeDownloader { files: good_files }),
            None,
            Some(base.into()),
        );
        let res = mgr.install_plugin("tailscale").await.unwrap();
        assert!(res.plugin.installed);
        assert_eq!(res.plugin.install_source, PluginInstallSource::Managed);
        assert_eq!(res.plugin.version.as_deref(), Some("0.2.0-test"));
        assert_eq!(res.sha256.as_deref(), Some(good_sha.as_str()));

        let _ = std::fs::remove_dir_all(&home);
    }

    #[tokio::test]
    async fn lifecycle_requires_hostname_never_saves_auth_key_and_tracks_events() {
        let home = temp_home("lifecycle");
        let cfg_path = home.join("config.json");
        let sock = home.join("leash.sock");
        let plugin_dir = home.join("plugins/tailscale");
        std::fs::create_dir_all(&plugin_dir).unwrap();
        let bin_path = plugin_dir.join(TAILSCALE_PLUGIN_BIN);

        let fake_sidecar = r#"#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "leash-plugin-tailscale 0.2.0-fake"
  exit 0
fi
HOST=""
while [ $# -gt 0 ]; do
  case "$1" in
    --hostname) HOST="$2"; shift 2 ;;
    *) shift ;;
  esac
done
printf '{"state":"starting"}\n'
if [ -z "$TS_AUTHKEY" ]; then
  printf '{"state":"needs_login","auth_url":"https://login.tailscale.com/a/test123"}\n'
  cat >/dev/null
  exit 0
fi
printf '{"state":"running","fqdn":"%s.tailtest.ts.net","url":"https://%s.tailtest.ts.net","tailnet_name":"tailtest.ts.net","owner_login":"owner@github"}\n' "$HOST" "$HOST"
cat >/dev/null
"#;
        write_executable_file(&bin_path, fake_sidecar.as_bytes()).unwrap();

        let (tx, _rx) = broadcast::channel(64);
        let mgr = Arc::new(PluginManager::with_downloader(
            home.clone(),
            cfg_path.clone(),
            sock,
            true,
            Arc::new(RwLock::new(LeashConfig::default())),
            tx,
            Arc::new(FakeDownloader {
                files: HashMap::new(),
            }),
            None,
            None,
        ));

        let missing_host = mgr
            .tailscale_connect(TailscaleConnectRequest::default())
            .await
            .unwrap_err();
        assert!(missing_host.to_string().contains("hostname"));

        let interactive = mgr
            .tailscale_connect(TailscaleConnectRequest {
                hostname: Some("My-VPS".into()),
                auth_key: None,
                allowed_users: Some(vec!["teammate@github".into()]),
            })
            .await
            .unwrap();
        assert_eq!(interactive.hostname, "my-vps");
        assert_eq!(interactive.state, TailscaleState::NeedsLogin);
        assert_eq!(
            interactive.auth_url.as_deref(),
            Some("https://login.tailscale.com/a/test123")
        );
        assert!(interactive.pwa_ready);

        let secret_key = "tskey-auth-SUPER-SECRET-DO-NOT-PERSIST";
        let running = mgr
            .tailscale_connect(TailscaleConnectRequest {
                hostname: Some("my-vps".into()),
                auth_key: Some(secret_key.into()),
                allowed_users: None,
            })
            .await
            .unwrap();
        assert_eq!(running.state, TailscaleState::Running);
        assert_eq!(
            running.url.as_deref(),
            Some("https://my-vps.tailtest.ts.net")
        );
        assert_eq!(running.owner_login.as_deref(), Some("owner@github"));

        let saved_cfg = std::fs::read_to_string(&cfg_path).unwrap();
        assert!(
            !saved_cfg.contains(secret_key),
            "auth_key must never be written to config.json"
        );
        assert!(saved_cfg.contains("\"my-vps\""));

        let stopped = mgr
            .tailscale_disconnect(TailscaleDisconnectRequest { clear_state: true })
            .await
            .unwrap();
        assert_eq!(stopped.state, TailscaleState::Stopped);
        assert!(!stopped.enabled);
        assert!(!home.join("plugins/tailscale/state").exists());

        assert!(mgr.uninstall_plugin("tailscale").await.unwrap());
        assert!(!mgr.tailscale_status().await.installed);

        let _ = std::fs::remove_dir_all(&home);
    }
}
