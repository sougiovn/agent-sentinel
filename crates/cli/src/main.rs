use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use clap::{Parser, Subcommand};
use leash_core::artifacts::format_created_at;
use leash_core::bun_runtime::validate_routine_scans_with_bun;
use leash_core::config::parse_config;
use leash_core::routines::{RoutineScan, install_routine_dependencies, scan_routines};
use leash_protocol::{
    AgentDiagnostic, AgentKind, ArtifactKind, ArtifactListResponse, ArtifactSummary,
    CreateProjectRequest, DaemonStatus, DraftRequest, HumanCommentRow, MultiplexerInfo,
    PluginInfo, PluginInstallResult, PluginInstallSource, PrLifecycle, PrListEntry, PrScope,
    ProjectAttachRequest, ProjectAttentionKind, ProjectDetachPreview, ProjectDetachRequest,
    ProjectDetail, ProjectStatus, ProjectSummary, PublishArtifactResponse, RemoteHostStatus,
    RepoView, ResumePrRequest, RoomSummary, RoutineListEntry, RunRoutineResult,
    SessionDiffSummary, SessionStatus, SessionSummary, TailscaleConnectRequest,
    TailscaleDisconnectRequest, TailscaleState, TailscaleStatus, UpdateProjectRequest,
    WatchPrRequest, WatchPrResult,
};
use serde::de::DeserializeOwned;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;

const EMBEDDED_SKILL: &str = include_str!("../../../skills/leash/SKILL.md");

#[derive(Debug, Parser)]
#[command(name = "leash", version, about = "Leash CLI")]
struct Cli {
    #[arg(long, env = "LEASH_HOME")]
    leash_home: Option<PathBuf>,

    /// Target a remote daemon by URL (http/https) or configured remote host ID
    #[arg(long, env = "LEASH_HOST")]
    host: Option<String>,

    /// Bearer token for direct `--host <url>` remote requests
    #[arg(long, env = "LEASH_TOKEN")]
    token: Option<String>,

    #[command(subcommand)]
    command: Commands,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Start the daemon in the background and print status
    Start,
    /// Stop the running daemon
    Stop,
    /// Restart the daemon
    Restart,
    /// Show daemon status
    Status {
        #[arg(long)]
        json: bool,
    },
    /// Reload config.json in the running daemon
    Reload,
    /// Hand off one or more PRs to Leash
    Watch {
        prs: Vec<String>,
        #[arg(long)]
        agent: Option<String>,
        #[arg(long)]
        session: Option<String>,
        #[arg(long)]
        cwd: Option<String>,
        #[arg(long)]
        include_existing: bool,
    },
    /// Pause watching a PR while keeping its history and last known status
    Unwatch { pr: String },
    /// Resume a paused PR watcher after checking the PR's live GitHub state
    Resume {
        pr: String,
        #[arg(long)]
        session: Option<String>,
        #[arg(long)]
        include_existing: bool,
    },
    /// List PRs (active watchers by default)
    List {
        #[arg(long)]
        json: bool,
        /// Include active, paused and closed/merged PRs
        #[arg(long, conflicts_with = "scope")]
        all: bool,
        /// Filter by lifecycle/watcher state (active, paused, closed or all)
        #[arg(long)]
        scope: Option<String>,
    },
    /// Manage local projects
    Project {
        #[command(subcommand)]
        action: ProjectAction,
    },
    /// Publish, list, show or delete hosted artifacts
    Artifact {
        #[command(subcommand)]
        action: ArtifactAction,
    },
    /// Poll one PR or all PRs immediately
    Check { pr: Option<String> },
    /// Show tracked human comments and drafts for a PR
    Comments {
        pr: String,
        #[arg(long)]
        json: bool,
    },
    /// Record a draft reply for a human comment
    Draft {
        pr: String,
        item: String,
        #[arg(long)]
        summary: Option<String>,
        #[arg(long)]
        change: Option<String>,
        #[arg(long)]
        reply: Option<String>,
    },
    /// Manage scheduled and scripted routines
    Routines {
        #[command(subcommand)]
        action: Option<RoutineAction>,
        #[arg(long)]
        json: bool,
    },
    /// Show local repos and git worktrees with linked PRs/items
    Repos {
        #[arg(long)]
        json: bool,
    },
    /// Show agent CLI and ACP adapter diagnostics
    Agents {
        #[arg(long)]
        json: bool,
    },
    /// List available multiplexer power-ups (Rex, Herdr, hc, tmux) and their live sessions
    Mux {
        #[arg(long)]
        json: bool,
    },
    /// List configured remote Leash hosts and their connection status
    Remotes {
        #[arg(long)]
        json: bool,
    },
    /// Manage opt-in sidecar plugins (e.g. `tailscale`)
    Plugin {
        #[command(subcommand)]
        action: PluginAction,
    },
    /// Manage Leash's dedicated Tailscale tailnet device plugin
    Tailscale {
        #[command(subcommand)]
        action: Option<TailscaleAction>,
        #[arg(long)]
        json: bool,
    },
    /// Show git diff summary for a directory (default: current directory)
    Diff {
        cwd: Option<String>,
        #[arg(long, default_value = "working")]
        scope: String,
        #[arg(long)]
        json: bool,
    },
    /// Manage the Leash agent skill (Claude, Codex, OpenCode, Antigravity)
    Skill {
        #[command(subcommand)]
        action: SkillAction,
    },
    /// Print shell completion script
    Completion {
        #[arg(default_value = "bash")]
        shell: String,
    },
    /// Agent state hook callback (idle | busy | exit)
    Hook {
        signal: String,
        #[arg(long)]
        session: Option<String>,
    },
}

#[derive(Debug, Subcommand)]
enum ProjectAction {
    /// List projects
    List {
        #[arg(long)]
        status: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Create a project (optionally from an existing session or room)
    Create {
        title: String,
        #[arg(long)]
        description: Option<String>,
        #[arg(long, conflicts_with = "from_room")]
        from_session: Option<String>,
        #[arg(long, conflicts_with = "from_session")]
        from_room: Option<String>,
    },
    /// Show a project; without an id, uses the current session's project
    Show {
        id: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Update a project's title, description or status
    Update {
        id: String,
        #[arg(long)]
        title: Option<String>,
        #[arg(long)]
        description: Option<String>,
        #[arg(long)]
        status: Option<String>,
    },
    /// Attach an existing session or room to a project
    Attach {
        id: String,
        #[arg(long, conflicts_with = "room")]
        session: Option<String>,
        #[arg(long, conflicts_with = "session")]
        room: Option<String>,
        /// Reopen a completed/canceled project before attaching
        #[arg(long)]
        reopen: bool,
    },
    /// Detach an attached session or room from a project (shows a preview first)
    Detach {
        id: String,
        #[arg(long, conflicts_with = "room")]
        session: Option<String>,
        #[arg(long, conflicts_with = "session")]
        room: Option<String>,
        /// Proceed even when PRs will be disassociated from the project
        #[arg(long)]
        yes: bool,
    },
}

#[derive(Debug, Subcommand)]
enum ArtifactAction {
    /// Publish an artifact (HTML, Markdown, image, video or file)
    Publish {
        /// File to upload; `-` or omitted reads from stdin
        #[arg(long)]
        file: Option<String>,
        /// Artifact kind: html, markdown, image, video or file
        #[arg(long, alias = "format")]
        kind: Option<String>,
        #[arg(long)]
        title: Option<String>,
        #[arg(long)]
        agent: Option<String>,
        #[arg(long)]
        session: Option<String>,
        #[arg(long)]
        room: Option<String>,
        #[arg(long)]
        project: Option<String>,
        #[arg(long)]
        filename: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// List published artifacts
    List {
        #[arg(long, alias = "format")]
        kind: Option<String>,
        #[arg(long)]
        agent: Option<String>,
        #[arg(long)]
        session: Option<String>,
        #[arg(long)]
        room: Option<String>,
        #[arg(long)]
        project: Option<String>,
        #[arg(long, short = 'q')]
        query: Option<String>,
        #[arg(long)]
        limit: Option<u32>,
        #[arg(long)]
        json: bool,
    },
    /// Show one artifact's metadata and URL
    Show {
        id: String,
        #[arg(long)]
        json: bool,
    },
    /// Delete an artifact
    Delete { id: String },
}

#[derive(Debug, Subcommand)]
enum RoutineAction {
    /// Validate all routines (Markdown and Script) using Bun and exit 1 if any are invalid
    Check,
    /// Run a routine immediately
    Run { id: String },
    /// Install npm dependencies (`bun install`) for one routine or all routines with package.json
    Install { id: Option<String> },
    /// Dismiss a tracked item on a routine
    Dismiss { routine_id: String, key: String },
}

#[derive(Debug, Subcommand)]
enum SkillAction {
    Show,
    Install,
}

#[derive(Debug, Subcommand)]
enum PluginAction {
    /// List available sidecar plugins and their installation/runtime status
    List {
        #[arg(long)]
        json: bool,
    },
    /// Download, verify (SHA-256) and install an opt-in sidecar plugin
    Install {
        id: String,
        #[arg(long)]
        json: bool,
    },
    /// Stop and remove an installed sidecar plugin and its local state
    Uninstall { id: String },
}

#[derive(Debug, Subcommand)]
enum TailscaleAction {
    /// Show the Tailscale device plugin's status and URL
    Status {
        #[arg(long)]
        json: bool,
    },
    /// Start the Tailscale device sidecar (requires a user-chosen `--hostname` on first connect)
    Up {
        /// Desired device hostname on the tailnet (DNS label, e.g. `my-leash`)
        #[arg(long)]
        hostname: Option<String>,
        /// Optional one-off Tailscale auth key (`tskey-auth-...`); never saved to config.json
        #[arg(long, env = "TS_AUTHKEY")]
        auth_key: Option<String>,
        /// Additional tailnet user logins allowed beyond the node owner (repeatable)
        #[arg(long = "allow-user")]
        allow_users: Vec<String>,
        #[arg(long)]
        json: bool,
    },
    /// Disconnect and disable the Tailscale device sidecar
    Down {
        /// Also wipe `$LEASH_HOME/plugins/tailscale/state` so the next `up` re-authenticates
        #[arg(long)]
        clear_state: bool,
        #[arg(long)]
        json: bool,
    },
}

fn resolve_home(override_home: Option<PathBuf>) -> PathBuf {
    override_home.unwrap_or_else(|| {
        std::env::var_os("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."))
            .join(".config")
            .join("leash")
    })
}

fn socket_path(home: &Path) -> PathBuf {
    home.join("leash.sock")
}

#[derive(Debug)]
struct DaemonHttpError {
    status: u16,
    body: String,
    remote: bool,
}

impl std::fmt::Display for DaemonHttpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let prefix = if self.remote {
            "remote daemon error"
        } else {
            "daemon error"
        };
        write!(f, "{prefix} (HTTP {}): {}", self.status, self.body.trim())
    }
}

impl std::error::Error for DaemonHttpError {}

fn http_error_json(err: &anyhow::Error) -> Option<(u16, serde_json::Value)> {
    let http = err.downcast_ref::<DaemonHttpError>()?;
    let value = serde_json::from_str(http.body.trim()).ok()?;
    Some((http.status, value))
}

fn clean_daemon_error(err: anyhow::Error) -> anyhow::Error {
    if let Some((_, value)) = http_error_json(&err)
        && let Some(message) = value.get("error").and_then(|v| v.as_str())
    {
        return anyhow::anyhow!("{message}");
    }
    err
}

/// Minimal HTTP/1.1 client over Unix Domain Socket (avoids extra HTTP client crates).
async fn uds_request_raw(
    sock: &Path,
    method: &str,
    path: &str,
    content_type: Option<&str>,
    body: &[u8],
) -> Result<(u16, String)> {
    let mut stream = UnixStream::connect(sock)
        .await
        .with_context(|| format!("Leash daemon is not running (socket {})", sock.display()))?;

    let mut head = format!("{method} {path} HTTP/1.1\r\nHost: localhost\r\n");
    if let Some(content_type) = content_type {
        head.push_str(&format!("Content-Type: {content_type}\r\n"));
    }
    head.push_str(&format!(
        "Content-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    ));
    stream.write_all(head.as_bytes()).await?;
    if !body.is_empty() {
        stream.write_all(body).await?;
    }
    stream.flush().await?;

    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await?;
    parse_uds_response(&raw)
}

fn parse_uds_response(raw: &[u8]) -> Result<(u16, String)> {
    let text = String::from_utf8_lossy(raw);
    let (head, resp_body) = text
        .split_once("\r\n\r\n")
        .ok_or_else(|| anyhow::anyhow!("malformed HTTP response from daemon"))?;
    let status_code: u16 = head
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|c| c.parse().ok())
        .unwrap_or(500);

    // Handle chunked transfer encoding if Axum chunks the response
    let decoded_body = if head
        .to_ascii_lowercase()
        .contains("transfer-encoding: chunked")
    {
        decode_chunked(resp_body)
    } else {
        resp_body.to_string()
    };
    Ok((status_code, decoded_body))
}

fn decode_json_response<T: DeserializeOwned>(
    status_code: u16,
    body: &str,
    remote: bool,
) -> Result<T> {
    if status_code >= 400 {
        return Err(anyhow::Error::new(DaemonHttpError {
            status: status_code,
            body: body.to_string(),
            remote,
        }));
    }
    let label = if remote { "remote daemon" } else { "daemon" };
    serde_json::from_str(body)
        .with_context(|| format!("failed parsing {label} response: {}", body.trim()))
}

async fn uds_request<T: DeserializeOwned>(
    sock: &Path,
    method: &str,
    path: &str,
    body: Option<&str>,
) -> Result<T> {
    let payload = body.unwrap_or("");
    let (status_code, decoded_body) = uds_request_raw(
        sock,
        method,
        path,
        Some("application/json"),
        payload.as_bytes(),
    )
    .await?;
    decode_json_response(status_code, &decoded_body, false)
}

fn decode_chunked(input: &str) -> String {
    let mut out = String::new();
    let mut rest = input;
    while let Some((size_line, after_size)) = rest.split_once("\r\n") {
        let Ok(len) = usize::from_str_radix(size_line.trim(), 16) else {
            break;
        };
        if len == 0 {
            break;
        }
        if after_size.len() < len {
            break;
        }
        out.push_str(&after_size[..len]);
        rest = after_size[len..].strip_prefix("\r\n").unwrap_or("");
    }
    out
}

#[derive(Debug, Clone, Copy)]
enum CurlPayload<'a> {
    Empty,
    Json(&'a str),
    BinaryFile(&'a Path),
    BinaryStdin,
}

#[derive(Debug, Clone)]
enum UploadSource {
    File(PathBuf),
    Stdin,
}

const UPLOAD_CHUNK_BYTES: usize = 64 * 1024;
const UPLOAD_CHUNK_TERMINATOR: &[u8] = b"0\r\n\r\n";

fn upload_request_head(path: &str, content_length: Option<u64>) -> String {
    match content_length {
        Some(len) => format!(
            "POST {path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/octet-stream\r\nContent-Length: {len}\r\nConnection: close\r\n\r\n"
        ),
        None => format!(
            "POST {path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/octet-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n"
        ),
    }
}

fn encode_upload_chunk(bytes: &[u8]) -> Vec<u8> {
    if bytes.is_empty() {
        return Vec::new();
    }
    let mut frame = format!("{:x}\r\n", bytes.len()).into_bytes();
    frame.extend_from_slice(bytes);
    frame.extend_from_slice(b"\r\n");
    frame
}

/// Streams a file (with `Content-Length`) or stdin (chunked) to `POST {path}` over the Unix
/// socket without buffering the payload in memory.
async fn uds_upload_stream<T: DeserializeOwned>(
    sock: &Path,
    path: &str,
    source: &UploadSource,
) -> Result<T> {
    let mut stream = UnixStream::connect(sock)
        .await
        .with_context(|| format!("Leash daemon is not running (socket {})", sock.display()))?;

    let (mut reader, chunked): (Box<dyn tokio::io::AsyncRead + Unpin>, bool) = match source {
        UploadSource::File(file_path) => {
            let file = tokio::fs::File::open(file_path)
                .await
                .with_context(|| format!("failed to open {}", file_path.display()))?;
            let metadata = file
                .metadata()
                .await
                .with_context(|| format!("failed to stat {}", file_path.display()))?;
            if !metadata.is_file() {
                bail!("not a regular file: {}", file_path.display());
            }
            let head = upload_request_head(path, Some(metadata.len()));
            stream.write_all(head.as_bytes()).await?;
            (Box::new(file), false)
        }
        UploadSource::Stdin => {
            let head = upload_request_head(path, None);
            stream.write_all(head.as_bytes()).await?;
            (Box::new(tokio::io::stdin()), true)
        }
    };

    let mut buf = vec![0u8; UPLOAD_CHUNK_BYTES];
    loop {
        let n = reader.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        if chunked {
            let frame = encode_upload_chunk(&buf[..n]);
            stream.write_all(&frame).await?;
        } else {
            stream.write_all(&buf[..n]).await?;
        }
    }
    if chunked {
        stream.write_all(UPLOAD_CHUNK_TERMINATOR).await?;
    }
    stream.flush().await?;

    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await?;
    let (status_code, decoded_body) = parse_uds_response(&raw)?;
    decode_json_response(status_code, &decoded_body, false)
}

/// Minimal HTTP/HTTPS client via `curl` for remote `--host` targeting (supports Tailscale TLS
/// and SSH loopback tunnels without extra TLS crate dependencies).
async fn curl_request_raw(
    base_url: &str,
    token: Option<&str>,
    method: &str,
    path: &str,
    payload: CurlPayload<'_>,
    max_time_secs: u64,
) -> Result<(u16, String)> {
    let url = format!("{}{}", base_url.trim_end_matches('/'), path);
    let max_time = max_time_secs.to_string();
    let mut cmd = tokio::process::Command::new("curl");
    cmd.args(["-sS", "--max-time", &max_time, "-X", method]);
    if let Some(tok) = token.filter(|t| !t.is_empty()) {
        cmd.arg("-H").arg(format!("Authorization: Bearer {tok}"));
    }
    match payload {
        CurlPayload::Empty => {
            cmd.stdin(Stdio::null());
        }
        CurlPayload::Json(_) => {
            cmd.arg("-H").arg("Content-Type: application/json");
            cmd.args(["--data-binary", "@-"]);
            cmd.stdin(Stdio::piped());
        }
        CurlPayload::BinaryFile(file_path) => {
            cmd.arg("-H").arg("Content-Type: application/octet-stream");
            cmd.arg("--data-binary")
                .arg(format!("@{}", file_path.display()));
            cmd.stdin(Stdio::null());
        }
        CurlPayload::BinaryStdin => {
            cmd.arg("-H").arg("Content-Type: application/octet-stream");
            cmd.args(["--data-binary", "@-"]);
            cmd.stdin(Stdio::inherit());
        }
    }
    cmd.args(["-w", "\n%{http_code}"]);
    cmd.arg(&url).stdout(Stdio::piped()).stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .context("failed to invoke `curl` for remote host request")?;
    if let CurlPayload::Json(body) = payload
        && let Some(mut stdin) = child.stdin.take()
    {
        stdin.write_all(body.as_bytes()).await?;
        drop(stdin);
    }

    let output = child.wait_with_output().await?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!("remote request failed for {url}: {}", stderr.trim());
    }

    let text = String::from_utf8_lossy(&output.stdout);
    let (resp_body, status_str) = text.rsplit_once('\n').unwrap_or(("", text.trim()));
    let status_code: u16 = status_str.trim().parse().unwrap_or(500);
    Ok((status_code, resp_body.to_string()))
}

async fn http_request<T: DeserializeOwned>(
    base_url: &str,
    token: Option<&str>,
    method: &str,
    path: &str,
    body: Option<&str>,
) -> Result<T> {
    let payload = match body {
        Some(body) => CurlPayload::Json(body),
        None => CurlPayload::Empty,
    };
    let (status_code, resp_body) =
        curl_request_raw(base_url, token, method, path, payload, 30).await?;
    decode_json_response(status_code, &resp_body, true)
}

struct DaemonClient {
    sock: PathBuf,
    host_url: Option<String>,
    token: Option<String>,
}

impl DaemonClient {
    async fn resolve(sock: PathBuf, host: Option<String>, token: Option<String>) -> Result<Self> {
        let Some(raw_host) = host.filter(|h| !h.trim().is_empty()) else {
            return Ok(Self {
                sock,
                host_url: None,
                token,
            });
        };
        let trimmed = raw_host.trim();
        if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
            return Ok(Self {
                sock,
                host_url: Some(trimmed.trim_end_matches('/').to_string()),
                token,
            });
        }
        // Resolve a named remote host via the local daemon (connects SSH tunnel if needed).
        let connect_path = format!("/api/remotes/{}/connect", url_encode_query(trimmed));
        let status: RemoteHostStatus = uds_request(&sock, "POST", &connect_path, None)
            .await
            .with_context(|| {
                format!("failed to connect remote host `{trimmed}` via local daemon")
            })?;
        let effective_url = status.effective_url.ok_or_else(|| {
            anyhow::anyhow!(
                "remote host `{trimmed}` is unreachable ({})",
                status.error.unwrap_or_else(|| "offline".into())
            )
        })?;
        let resolved_token = if token.is_some() {
            token
        } else {
            let tok_path = format!("/api/remotes/{}/token", url_encode_query(trimmed));
            let tok_res: serde_json::Value = uds_request(&sock, "GET", &tok_path, None)
                .await
                .unwrap_or_default();
            tok_res
                .get("token")
                .and_then(|v| v.as_str())
                .map(String::from)
        };
        Ok(Self {
            sock,
            host_url: Some(effective_url.trim_end_matches('/').to_string()),
            token: resolved_token,
        })
    }

    fn is_remote(&self) -> bool {
        self.host_url.is_some()
    }

    async fn request<T: DeserializeOwned>(
        &self,
        method: &str,
        path: &str,
        body: Option<&str>,
    ) -> Result<T> {
        match self.host_url.as_deref() {
            None => uds_request(&self.sock, method, path, body).await,
            Some(base) => http_request(base, self.token.as_deref(), method, path, body).await,
        }
    }

    async fn request_void(&self, method: &str, path: &str) -> Result<()> {
        let (status_code, body) = match self.host_url.as_deref() {
            None => uds_request_raw(&self.sock, method, path, None, &[]).await?,
            Some(base) => {
                curl_request_raw(
                    base,
                    self.token.as_deref(),
                    method,
                    path,
                    CurlPayload::Empty,
                    30,
                )
                .await?
            }
        };
        if status_code >= 400 {
            return Err(anyhow::Error::new(DaemonHttpError {
                status: status_code,
                body,
                remote: self.is_remote(),
            }));
        }
        Ok(())
    }

    async fn upload_artifact_stream(
        &self,
        path: &str,
        source: &UploadSource,
    ) -> Result<PublishArtifactResponse> {
        match self.host_url.as_deref() {
            None => uds_upload_stream(&self.sock, path, source).await,
            Some(base) => {
                let payload = match source {
                    UploadSource::File(file_path) => CurlPayload::BinaryFile(file_path),
                    UploadSource::Stdin => CurlPayload::BinaryStdin,
                };
                let (status_code, body) =
                    curl_request_raw(base, self.token.as_deref(), "POST", path, payload, 300)
                        .await?;
                decode_json_response(status_code, &body, true)
            }
        }
    }
}

async fn ensure_daemon_started(home: &Path) -> Result<DaemonStatus> {
    let sock = socket_path(home);
    if let Ok(st) = uds_request::<DaemonStatus>(&sock, "GET", "/api/status", None).await {
        return Ok(st);
    }

    let daemon_bin = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.join("leash-daemon")))
        .filter(|p| p.is_file())
        .unwrap_or_else(|| PathBuf::from("leash-daemon"));

    let mut cmd = Command::new(&daemon_bin);
    // The loopback listener is what lets the desktop app attach to a daemon the CLI started.
    cmd.arg("--leash-home")
        .arg(home)
        .args(["--listen", "127.0.0.1:0"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        unsafe {
            cmd.pre_exec(|| {
                if libc_setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }

    cmd.spawn()
        .with_context(|| format!("failed to launch `{}`", daemon_bin.display()))?;

    for _ in 0..35 {
        tokio::time::sleep(Duration::from_millis(150)).await;
        if let Ok(st) = uds_request::<DaemonStatus>(&sock, "GET", "/api/status", None).await {
            return Ok(st);
        }
    }
    bail!(
        "timed out waiting for leash-daemon to answer on {}",
        sock.display()
    )
}

#[cfg(unix)]
unsafe extern "C" {
    #[link_name = "setsid"]
    fn libc_setsid() -> i32;
}

fn detect_agent_and_session(
    agent_override: Option<&str>,
    session_override: Option<&str>,
) -> Result<(AgentKind, String)> {
    if let Some(a) = agent_override {
        let kind = AgentKind::from_str_loose(a).ok_or_else(|| {
            anyhow::anyhow!("unknown agent `{a}` (use agy|opencode|codex|claude)")
        })?;
        let sid = session_override
            .map(String::from)
            .or_else(|| std::env::var("LEASH_SESSION_ID").ok())
            .or_else(|| std::env::var("CLAUDE_CODE_SESSION_ID").ok())
            .or_else(|| std::env::var("CODEX_THREAD_ID").ok())
            .ok_or_else(|| {
                anyhow::anyhow!("--session is required when no agent session env var is set")
            })?;
        return Ok((kind, sid));
    }

    if let Ok(sid) = std::env::var("CLAUDE_CODE_SESSION_ID") {
        return Ok((
            AgentKind::Claude,
            session_override.map(String::from).unwrap_or(sid),
        ));
    }
    if let Ok(sid) = std::env::var("CODEX_THREAD_ID") {
        return Ok((
            AgentKind::Codex,
            session_override.map(String::from).unwrap_or(sid),
        ));
    }
    if let Ok(sid) = std::env::var("LEASH_SESSION_ID") {
        return Ok((
            AgentKind::Agy,
            session_override.map(String::from).unwrap_or(sid),
        ));
    }
    bail!("could not detect agent session; pass --agent and --session explicitly")
}

fn url_encode_query(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn session_env_hint() -> Option<String> {
    [
        "LEASH_SESSION_ID",
        "CLAUDE_CODE_SESSION_ID",
        "CODEX_THREAD_ID",
    ]
    .into_iter()
    .find_map(|key| {
        std::env::var(key)
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
    })
}

fn non_empty(value: Option<String>) -> Option<String> {
    value
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn canonical_artifact_kind(raw: Option<&str>) -> Result<Option<String>> {
    let Some(raw) = raw.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    let kind = ArtifactKind::from_str_loose(raw).ok_or_else(|| {
        anyhow::anyhow!("unknown artifact kind `{raw}`; use html, markdown, image, video or file")
    })?;
    Ok(Some(kind.as_str().to_string()))
}

fn detect_artifact_agent(override_agent: Option<&str>) -> String {
    detect_artifact_agent_with(override_agent, |key| std::env::var(key).ok())
}

fn detect_artifact_agent_with(
    override_agent: Option<&str>,
    env: impl Fn(&str) -> Option<String>,
) -> String {
    if let Some(agent) = override_agent.map(str::trim).filter(|a| !a.is_empty()) {
        return agent.to_string();
    }
    let has = |key: &str| {
        env(key)
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false)
    };
    if has("CLAUDE_CODE_SESSION_ID") {
        "claude".into()
    } else if has("CODEX_THREAD_ID") {
        "codex".into()
    } else if has("ANTIGRAVITY_CONVERSATION_ID") {
        "antigravity".into()
    } else {
        "cli".into()
    }
}

fn push_query_param(parts: &mut Vec<String>, key: &str, value: Option<&str>) {
    if let Some(value) = value.map(str::trim).filter(|value| !value.is_empty()) {
        parts.push(format!("{key}={}", url_encode_query(value)));
    }
}

fn finish_query(parts: Vec<String>) -> String {
    if parts.is_empty() {
        String::new()
    } else {
        format!("?{}", parts.join("&"))
    }
}

#[derive(Debug, Default)]
struct ArtifactPublishQuery {
    kind: Option<String>,
    title: Option<String>,
    agent: Option<String>,
    session_id: Option<String>,
    room_id: Option<String>,
    project_id: Option<String>,
    filename: Option<String>,
}

impl ArtifactPublishQuery {
    fn to_query_string(&self) -> String {
        let mut parts = Vec::new();
        push_query_param(&mut parts, "kind", self.kind.as_deref());
        push_query_param(&mut parts, "title", self.title.as_deref());
        push_query_param(&mut parts, "agent", self.agent.as_deref());
        push_query_param(&mut parts, "session_id", self.session_id.as_deref());
        push_query_param(&mut parts, "room_id", self.room_id.as_deref());
        push_query_param(&mut parts, "project_id", self.project_id.as_deref());
        push_query_param(&mut parts, "filename", self.filename.as_deref());
        finish_query(parts)
    }
}

#[derive(Debug, Default)]
struct ArtifactListQuery {
    kind: Option<String>,
    agent: Option<String>,
    session_id: Option<String>,
    room_id: Option<String>,
    project_id: Option<String>,
    q: Option<String>,
    limit: Option<u32>,
}

impl ArtifactListQuery {
    fn to_query_string(&self) -> String {
        let mut parts = Vec::new();
        push_query_param(&mut parts, "kind", self.kind.as_deref());
        push_query_param(&mut parts, "agent", self.agent.as_deref());
        push_query_param(&mut parts, "session_id", self.session_id.as_deref());
        push_query_param(&mut parts, "room_id", self.room_id.as_deref());
        push_query_param(&mut parts, "project_id", self.project_id.as_deref());
        push_query_param(&mut parts, "q", self.q.as_deref());
        if let Some(limit) = self.limit {
            parts.push(format!("limit={limit}"));
        }
        finish_query(parts)
    }
}

fn format_bytes(bytes: i64) -> String {
    if bytes < 0 {
        return format!("{bytes} B");
    }
    const UNITS: [&str; 5] = ["B", "KiB", "MiB", "GiB", "TiB"];
    let mut value = bytes as f64;
    let mut unit = 0usize;
    while value >= 1024.0 && unit < UNITS.len() - 1 {
        value /= 1024.0;
        unit += 1;
    }
    if unit == 0 {
        format!("{bytes} {}", UNITS[0])
    } else {
        format!("{value:.1} {}", UNITS[unit])
    }
}

fn truncate_display(value: &str, max_chars: usize) -> String {
    let cleaned: String = value.chars().filter(|ch| !ch.is_control()).collect();
    if cleaned.chars().count() <= max_chars {
        cleaned
    } else {
        let mut out: String = cleaned.chars().take(max_chars.saturating_sub(1)).collect();
        out.push('…');
        out
    }
}

fn artifact_context_label(artifact: &ArtifactSummary) -> String {
    let mut parts = Vec::new();
    if let Some(id) = artifact
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        parts.push(format!("session {id}"));
    }
    if let Some(id) = artifact
        .room_id
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        parts.push(format!("room {id}"));
    }
    if let Some(id) = artifact
        .project_id
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        parts.push(format!("project {id}"));
    }
    if let Some(id) = artifact
        .external_session_id
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        parts.push(format!("external {id}"));
    }
    if parts.is_empty() {
        "-".to_string()
    } else {
        parts.join(" / ")
    }
}

/// Warnings for context IDs the caller asked to link but the daemon could not resolve.
fn artifact_link_warnings(
    requested_session: Option<&str>,
    requested_room: Option<&str>,
    artifact: &ArtifactSummary,
) -> Vec<String> {
    let mut warnings = Vec::new();
    if let Some(session_id) = requested_session.map(str::trim).filter(|id| !id.is_empty())
        && artifact.session_id.is_none()
    {
        warnings.push(format!(
            "artifact was published but not linked to session `{session_id}` (no matching Leash session); pass a valid --session <id> or the exact Leash Session ID from the prompt"
        ));
    }
    if let Some(room_id) = requested_room.map(str::trim).filter(|id| !id.is_empty())
        && artifact.room_id.is_none()
    {
        warnings.push(format!(
            "artifact was published but not linked to room `{room_id}` (no matching Leash room); pass a valid --room <id> or the exact Room ID from the room context"
        ));
    }
    warnings
}

fn print_artifact_list(resp: &ArtifactListResponse) {
    if resp.artifacts.is_empty() {
        println!("No artifacts.");
    } else {
        println!(
            "{:<32}  {:<8}  {:>10}  {:<20}  {:<24}  TITLE",
            "ID", "KIND", "SIZE", "CREATED", "CONTEXT"
        );
        for artifact in &resp.artifacts {
            let context = artifact_context_label(artifact);
            println!(
                "{:<32}  {:<8}  {:>10}  {:<20}  {:<24}  {}",
                artifact.id,
                artifact.kind.as_str(),
                format_bytes(artifact.size_bytes),
                format_created_at(artifact.created_at),
                truncate_display(&context, 24),
                truncate_display(&artifact.title, 60),
            );
        }
    }
    println!(
        "{} artifact(s), {} total on disk ({} bytes)",
        resp.artifacts.len(),
        format_bytes(resp.total_bytes),
        resp.total_bytes
    );
}

fn parse_artifact_show_response(value: serde_json::Value) -> Result<PublishArtifactResponse> {
    if let Ok(resp) = serde_json::from_value::<PublishArtifactResponse>(value.clone()) {
        return Ok(resp);
    }
    let artifact: ArtifactSummary =
        serde_json::from_value(value).context("failed parsing daemon artifact response")?;
    let url = artifact.url.clone();
    Ok(PublishArtifactResponse { artifact, url })
}

fn print_artifact_detail(resp: &PublishArtifactResponse) {
    let artifact = &resp.artifact;
    println!("ID:        {}", artifact.id);
    println!("Title:     {}", artifact.title);
    let filename = artifact
        .original_filename
        .as_deref()
        .filter(|name| !name.trim().is_empty())
        .map(|name| format!("  filename={name}"))
        .unwrap_or_default();
    println!(
        "Kind:      {} ({}){filename}",
        artifact.kind.as_str(),
        artifact.mime_type
    );
    println!(
        "Size:      {} ({} bytes)",
        format_bytes(artifact.size_bytes),
        artifact.size_bytes
    );
    println!("SHA-256:   {}", artifact.sha256);
    println!("Agent:     {}", artifact.agent);
    if let Some(session_id) = &artifact.session_id {
        match artifact
            .session_title
            .as_deref()
            .filter(|title| !title.trim().is_empty())
        {
            Some(title) => println!("Session:   {session_id} ({title})"),
            None => println!("Session:   {session_id}"),
        }
    }
    if let Some(room_id) = &artifact.room_id {
        match artifact
            .room_title
            .as_deref()
            .filter(|title| !title.trim().is_empty())
        {
            Some(title) => println!("Room:      {room_id} ({title})"),
            None => println!("Room:      {room_id}"),
        }
    }
    if let Some(project_id) = &artifact.project_id {
        println!("Project:   {project_id}");
    }
    if let Some(external_session_id) = &artifact.external_session_id {
        println!("External:  {external_session_id}");
    }
    println!("Created:   {}", format_created_at(artifact.created_at));
    println!("URL:       {}", resp.url);
}

fn match_session<'a>(sessions: &'a [SessionSummary], hint: &str) -> Option<&'a SessionSummary> {
    sessions.iter().find(|s| s.id == hint).or_else(|| {
        sessions
            .iter()
            .find(|s| s.native_session_id.as_deref() == Some(hint))
    })
}

async fn list_all_sessions(client: &DaemonClient) -> Result<Vec<SessionSummary>> {
    client
        .request("GET", "/api/sessions?include_room_members=true", None)
        .await
}

async fn resolve_session_id(client: &DaemonClient, raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        bail!("session id cannot be empty");
    }
    let sessions = list_all_sessions(client).await?;
    if let Some(session) = match_session(&sessions, trimmed) {
        return Ok(session.id.clone());
    }
    Ok(trimmed.to_string())
}

async fn current_session_project_id(client: &DaemonClient) -> Result<String> {
    let hint = session_env_hint().ok_or_else(|| {
        anyhow::anyhow!(
            "could not detect a session in the environment; pass a project id explicitly"
        )
    })?;
    let sessions = list_all_sessions(client).await?;
    let session = match_session(&sessions, &hint).ok_or_else(|| {
        anyhow::anyhow!(
            "current session '{hint}' is not known to Leash; pass a project id explicitly"
        )
    })?;
    if let Some(project_id) = &session.project_id {
        return Ok(project_id.clone());
    }
    let rooms: Vec<RoomSummary> = client.request("GET", "/api/rooms", None).await?;
    if let Some(project_id) = rooms
        .iter()
        .filter(|room| room.project_id.is_some())
        .find(|room| {
            room.members
                .iter()
                .any(|member| member.session_id == session.id)
        })
        .and_then(|room| room.project_id.clone())
    {
        return Ok(project_id);
    }
    bail!("current session '{}' is not part of a project", session.id)
}

async fn resolve_project_target(
    client: &DaemonClient,
    session: Option<String>,
    room: Option<String>,
) -> Result<(Option<String>, Option<String>)> {
    if let Some(raw) = session {
        let resolved = resolve_session_id(client, &raw).await?;
        return Ok((Some(resolved), None));
    }
    if let Some(raw) = room {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            bail!("room id cannot be empty");
        }
        return Ok((None, Some(trimmed.to_string())));
    }
    let hint = session_env_hint().ok_or_else(|| {
        anyhow::anyhow!("provide --session <id> or --room <id>, or run inside a Leash session")
    })?;
    let sessions = list_all_sessions(client).await?;
    let session = match_session(&sessions, &hint).ok_or_else(|| {
        anyhow::anyhow!(
            "current session '{hint}' is not known to Leash; pass --session <id> or --room <id>"
        )
    })?;
    Ok((Some(session.id.clone()), None))
}

fn session_status_str(status: SessionStatus) -> &'static str {
    match status {
        SessionStatus::Starting => "starting",
        SessionStatus::Idle => "idle",
        SessionStatus::Running => "running",
        SessionStatus::WaitingApproval => "waiting_approval",
        SessionStatus::Error => "error",
        SessionStatus::Exited => "exited",
    }
}

fn attention_kind_str(kind: ProjectAttentionKind) -> &'static str {
    match kind {
        ProjectAttentionKind::Approval => "approval",
        ProjectAttentionKind::Elicitation => "elicitation",
        ProjectAttentionKind::HumanComment => "human_comment",
    }
}

fn print_project_summary(project: &ProjectSummary) {
    println!(
        "{}  {:<9}  {}  sessions={} ({} active)  prs={} open/{} merged/{} closed  repos={}  attention={}",
        project.id,
        project.status.as_str(),
        project.title,
        project.session_count,
        project.active_session_count,
        project.pr_open_count,
        project.pr_merged_count,
        project.pr_closed_count,
        project.repo_count,
        project.attention_count
    );
}

fn print_project_detail(detail: &ProjectDetail) {
    let project = &detail.project;
    println!("{} ({})", project.title, project.id);
    println!("  status: {}", project.status.as_str());
    if !project.description.trim().is_empty() {
        println!("  description: {}", project.description.trim());
    }
    println!(
        "  sessions: {} ({} active)  prs: {} open, {} merged, {} closed  repos: {}  attention: {}",
        project.session_count,
        project.active_session_count,
        project.pr_open_count,
        project.pr_merged_count,
        project.pr_closed_count,
        project.repo_count,
        project.attention_count
    );

    if !detail.sessions.is_empty() {
        println!("  sessions:");
        for session in &detail.sessions {
            let archived = if session.archived_at.is_some() {
                " archived"
            } else {
                ""
            };
            let title = session
                .title
                .as_deref()
                .filter(|title| !title.trim().is_empty())
                .unwrap_or("(untitled)");
            let worktree = match (&session.worktree_path, &session.worktree_branch) {
                (Some(path), Some(branch)) => format!("  worktree={path} ({branch})"),
                (Some(path), None) => format!("  worktree={path}"),
                (None, Some(branch)) => format!("  branch={branch}"),
                (None, None) => String::new(),
            };
            println!(
                "    - {}  [{}]{}  {}  {}  origin={}  cwd={}{}",
                session.session_id,
                session_status_str(session.status),
                archived,
                session.agent.as_str(),
                title,
                session.project_origin.as_str(),
                session.cwd,
                worktree
            );
        }
    }

    if !detail.rooms.is_empty() {
        println!("  rooms:");
        for room in &detail.rooms {
            let archived = if room.archived_at.is_some() {
                "  archived"
            } else {
                ""
            };
            println!(
                "    - {}  {}  members={}  origin={}{}  cwd={}  repos={}",
                room.room_id,
                room.name,
                room.member_count,
                room.project_origin.as_str(),
                archived,
                room.cwd,
                room.repo_keys.join(",")
            );
        }
    }

    if !detail.prs.is_empty() {
        println!("  prs:");
        for node in &detail.prs {
            let entry = &node.pr;
            let pr = &entry.pr;
            let watcher = if pr.watch_paused {
                "paused"
            } else {
                "watching"
            };
            let title = pr.title.as_deref().unwrap_or("");
            println!(
                "    - {}  lifecycle={}  watcher={}  status={}  human_open={}  title={}",
                pr.id,
                pr.pr_lifecycle.as_str(),
                watcher,
                pr.last_status,
                entry.human_open,
                title
            );
        }
    }

    if !detail.repos.is_empty() {
        println!("  repos:");
        for repo in &detail.repos {
            println!(
                "    - {}  key={}  sessions={}  rooms={}  prs={}  paths={}",
                repo.label,
                repo.repo_key,
                repo.session_ids.len(),
                repo.room_ids.len(),
                repo.pr_ids.len(),
                repo.local_paths.join(", ")
            );
        }
    }

    if !detail.attention.is_empty() {
        println!("  attention:");
        for item in &detail.attention {
            let mut refs = Vec::new();
            if let Some(session_id) = &item.session_id {
                refs.push(format!("session={session_id}"));
            }
            if let Some(room_id) = &item.room_id {
                refs.push(format!("room={room_id}"));
            }
            if let Some(pr_id) = &item.pr_id {
                refs.push(format!("pr={pr_id}"));
            }
            let detail_text = item
                .detail
                .as_deref()
                .filter(|text| !text.trim().is_empty())
                .map(|text| format!("  ({text})"))
                .unwrap_or_default();
            let refs_text = if refs.is_empty() {
                String::new()
            } else {
                format!("  [{}]", refs.join(" "))
            };
            println!(
                "    - [{}] {}  id={}{}{}",
                attention_kind_str(item.kind),
                item.title,
                item.id,
                detail_text,
                refs_text
            );
        }
    }
}

async fn fetch_detach_preview(
    client: &DaemonClient,
    project_id: &str,
    session_id: Option<&str>,
    room_id: Option<&str>,
) -> Result<ProjectDetachPreview> {
    let mut query = Vec::new();
    if let Some(session_id) = session_id {
        query.push(format!("session_id={}", url_encode_query(session_id)));
    }
    if let Some(room_id) = room_id {
        query.push(format!("room_id={}", url_encode_query(room_id)));
    }
    let path = format!(
        "/api/projects/{}/detach-preview?{}",
        url_encode_query(project_id),
        query.join("&")
    );
    match client
        .request::<ProjectDetachPreview>("GET", &path, None)
        .await
    {
        Ok(preview) => Ok(preview),
        Err(err) => {
            // The daemon returns HTTP 400/404 with the same preview shape when `can_detach` is
            // false; surface its reason instead of the raw HTTP wrapper.
            if let Some(http) = err.downcast_ref::<DaemonHttpError>()
                && let Ok(preview) = serde_json::from_str::<ProjectDetachPreview>(http.body.trim())
            {
                return Ok(preview);
            }
            Err(clean_daemon_error(err))
        }
    }
}

fn map_project_not_open(err: anyhow::Error, project_id: &str) -> anyhow::Error {
    if let Some((status, value)) = http_error_json(&err)
        && status == 409
        && value.get("error").and_then(|v| v.as_str()) == Some("project_not_open")
    {
        let project_status = value
            .get("status")
            .and_then(|v| v.as_str())
            .unwrap_or("not open");
        return anyhow::anyhow!(
            "project '{project_id}' is {project_status}; pass --reopen to reopen it and retry"
        );
    }
    clean_daemon_error(err)
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();
    let home = resolve_home(cli.leash_home);
    let sock = socket_path(&home);
    let client = DaemonClient::resolve(sock.clone(), cli.host, cli.token).await?;

    match cli.command {
        Commands::Start => {
            if client.is_remote() {
                bail!("`start` is only supported for the local daemon (omit --host)");
            }
            let st = ensure_daemon_started(&home).await?;
            println!(
                "Leash daemon running (pid {}, runtime={}, prs={}, sessions={}, terminals={})",
                st.pid, st.runtime, st.prs, st.sessions, st.terminals
            );
        }
        Commands::Stop => {
            let _: serde_json::Value = client.request("POST", "/api/stop", None).await?;
            println!("Leash daemon stopped.");
        }
        Commands::Restart => {
            if client.is_remote() {
                bail!("`restart` is only supported for the local daemon (omit --host)");
            }
            let _ = uds_request::<serde_json::Value>(&sock, "POST", "/api/stop", None).await;
            // A daemon refuses to start while the old one still answers on the socket.
            for _ in 0..50 {
                tokio::time::sleep(Duration::from_millis(100)).await;
                if UnixStream::connect(&sock).await.is_err() {
                    break;
                }
            }
            let st = ensure_daemon_started(&home).await?;
            println!("Leash daemon restarted (pid {}).", st.pid);
        }
        Commands::Status { json } => {
            let st: DaemonStatus = client.request("GET", "/api/status", None).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&st)?);
            } else {
                println!("PID:        {}", st.pid);
                println!("Home:       {}", st.leash_home);
                println!("Runtime:    {}", st.runtime);
                println!("Sessions:   {}", st.sessions);
                println!("Terminals:  {}", st.terminals);
                println!("PRs:        {}", st.prs);
                println!(
                    "Routines:   {} total, {} invalid",
                    st.routines.total, st.routines.invalid
                );
                if let Some(err) = st.config_error {
                    println!("Config err: {err}");
                }
            }
        }
        Commands::Reload => {
            let res: serde_json::Value = client.request("POST", "/api/reload", None).await?;
            println!("{}", serde_json::to_string_pretty(&res)?);
        }
        Commands::Watch {
            prs,
            agent,
            session,
            cwd,
            include_existing,
        } => {
            if !client.is_remote() {
                let _ = ensure_daemon_started(&home).await?;
            }
            let (agent_kind, sid) = detect_agent_and_session(agent.as_deref(), session.as_deref())?;
            let dir = cwd.unwrap_or_else(|| {
                std::env::current_dir()
                    .map(|p| p.display().to_string())
                    .unwrap_or_else(|_| ".".into())
            });
            let req = WatchPrRequest {
                prs,
                agent: agent_kind,
                session_id: Some(sid),
                cwd: dir,
                include_existing,
                start_now: false,
                model: None,
                effort: None,
                mode: None,
            };
            let body = serde_json::to_string(&req)?;
            let results: Vec<WatchPrResult> = client
                .request("POST", "/api/prs/watch", Some(&body))
                .await?;
            let mut failed = false;
            for r in results {
                if r.ok {
                    println!(
                        "✓ {} (session {})",
                        r.pr_id.unwrap_or(r.input),
                        r.session_id.unwrap_or_default()
                    );
                } else {
                    failed = true;
                    eprintln!("✗ {}: {}", r.input, r.error.unwrap_or_default());
                }
            }
            if failed {
                std::process::exit(1);
            }
        }
        Commands::Unwatch { pr } => {
            let q = format!("/api/prs?pr={}", url_encode_query(&pr));
            let res: serde_json::Value = client.request("DELETE", &q, None).await?;
            let pr_id = res
                .get("pr_id")
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .unwrap_or(pr);
            let paused = res.get("paused").and_then(|v| v.as_bool()).unwrap_or(false);
            if paused {
                println!(
                    "Paused watching {pr_id}. The PR and its last known status are kept in history; use `leash resume {pr_id}` to watch it again."
                );
            } else {
                println!(
                    "No active watcher for {pr_id}; it is already paused or not tracked (history preserved)."
                );
            }
        }
        Commands::Resume {
            pr,
            session,
            include_existing,
        } => {
            let req = ResumePrRequest {
                pr_id: pr.clone(),
                session_id: session,
                include_existing: include_existing.then_some(true),
            };
            let body = serde_json::to_string(&req)?;
            let res: serde_json::Value = client
                .request("POST", "/api/prs/resume", Some(&body))
                .await
                .map_err(clean_daemon_error)?;
            let pr_id = res.get("pr_id").and_then(|v| v.as_str()).unwrap_or(&pr);
            let session_id = res.get("session_id").and_then(|v| v.as_str()).unwrap_or("");
            println!("Resumed watching {pr_id} (session {session_id}).");
        }
        Commands::List { json, all, scope } => {
            let scope = if all {
                PrScope::All
            } else {
                match scope.as_deref() {
                    None => PrScope::Active,
                    Some(raw) => PrScope::from_str(raw).ok_or_else(|| {
                        anyhow::anyhow!(
                            "unknown PR scope `{raw}`; use active, paused, closed or all"
                        )
                    })?,
                }
            };
            let path = format!("/api/prs?scope={}", url_encode_query(scope.as_str()));
            let prs: Vec<PrListEntry> = client.request("GET", &path, None).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&prs)?);
            } else if prs.is_empty() {
                println!("No PRs (scope: {}).", scope.as_str());
            } else {
                for p in prs {
                    let state = match p.pr.pr_lifecycle {
                        PrLifecycle::Open if p.pr.watch_paused => "paused",
                        PrLifecycle::Open => "watching",
                        PrLifecycle::Merged => "merged",
                        PrLifecycle::Closed => "closed",
                    };
                    println!(
                        "{:<38} {:<8} {:<10} {:<10} human={}  {}",
                        p.pr.id,
                        p.pr.agent,
                        state,
                        p.pr.last_status,
                        p.human_open,
                        p.pr.last_reason.unwrap_or_default()
                    );
                }
            }
        }
        Commands::Project { action } => match action {
            ProjectAction::List { status, json } => {
                let path = match status.as_deref() {
                    Some(raw) => {
                        let parsed = ProjectStatus::from_str(raw).ok_or_else(|| {
                            anyhow::anyhow!(
                                "unknown project status `{raw}`; use open, completed or canceled"
                            )
                        })?;
                        format!("/api/projects?status={}", url_encode_query(parsed.as_str()))
                    }
                    None => "/api/projects".to_string(),
                };
                let projects: Vec<ProjectSummary> = client
                    .request("GET", &path, None)
                    .await
                    .map_err(clean_daemon_error)?;
                if json {
                    println!("{}", serde_json::to_string_pretty(&projects)?);
                } else if projects.is_empty() {
                    println!("No projects.");
                } else {
                    for project in &projects {
                        print_project_summary(project);
                    }
                }
            }
            ProjectAction::Create {
                title,
                description,
                from_session,
                from_room,
            } => {
                let req = CreateProjectRequest {
                    title,
                    description,
                    from_session_id: from_session,
                    from_room_id: from_room,
                };
                let body = serde_json::to_string(&req)?;
                let detail: ProjectDetail = client
                    .request("POST", "/api/projects", Some(&body))
                    .await
                    .map_err(clean_daemon_error)?;
                println!(
                    "Created project {} — {} [{}]",
                    detail.project.id,
                    detail.project.title,
                    detail.project.status.as_str()
                );
            }
            ProjectAction::Show { id, json } => {
                let project_id = match id {
                    Some(id) => id,
                    None => current_session_project_id(&client).await?,
                };
                let path = format!("/api/projects/{}", url_encode_query(&project_id));
                let detail: ProjectDetail = client
                    .request("GET", &path, None)
                    .await
                    .map_err(clean_daemon_error)?;
                if json {
                    println!("{}", serde_json::to_string_pretty(&detail)?);
                } else {
                    print_project_detail(&detail);
                }
            }
            ProjectAction::Update {
                id,
                title,
                description,
                status,
            } => {
                if title.is_none() && description.is_none() && status.is_none() {
                    bail!("nothing to update; pass --title, --description or --status");
                }
                let status = match status {
                    Some(raw) => Some(ProjectStatus::from_str(&raw).ok_or_else(|| {
                        anyhow::anyhow!(
                            "unknown project status `{raw}`; use open, completed or canceled"
                        )
                    })?),
                    None => None,
                };
                let req = UpdateProjectRequest {
                    title,
                    description,
                    status,
                };
                let body = serde_json::to_string(&req)?;
                let path = format!("/api/projects/{}", url_encode_query(&id));
                let detail: ProjectDetail = client
                    .request("PATCH", &path, Some(&body))
                    .await
                    .map_err(clean_daemon_error)?;
                println!(
                    "Updated project {} — {} [{}]",
                    detail.project.id,
                    detail.project.title,
                    detail.project.status.as_str()
                );
            }
            ProjectAction::Attach {
                id,
                session,
                room,
                reopen,
            } => {
                let (session_id, room_id) = resolve_project_target(&client, session, room).await?;
                let req = ProjectAttachRequest {
                    session_id: session_id.clone(),
                    room_id: room_id.clone(),
                    reopen_project: reopen.then_some(true),
                };
                let body = serde_json::to_string(&req)?;
                let path = format!("/api/projects/{}/attach", url_encode_query(&id));
                let detail: ProjectDetail = client
                    .request("POST", &path, Some(&body))
                    .await
                    .map_err(|err| map_project_not_open(err, &id))?;
                let target = if let Some(sid) = session_id {
                    format!("session {sid}")
                } else if let Some(rid) = room_id {
                    format!("room {rid}")
                } else {
                    "target".to_string()
                };
                println!(
                    "Attached {target} to project {} — {} [{}]",
                    detail.project.id,
                    detail.project.title,
                    detail.project.status.as_str()
                );
            }
            ProjectAction::Detach {
                id,
                session,
                room,
                yes,
            } => {
                let (session_id, room_id) = resolve_project_target(&client, session, room).await?;
                let preview =
                    fetch_detach_preview(&client, &id, session_id.as_deref(), room_id.as_deref())
                        .await?;
                if !preview.can_detach {
                    bail!(
                        "cannot detach: {}",
                        preview.reason.unwrap_or_else(|| "not allowed".to_string())
                    );
                }
                let target = if let Some(sid) = &session_id {
                    format!("session {sid}")
                } else if let Some(rid) = &room_id {
                    format!("room {rid}")
                } else {
                    "target".to_string()
                };
                let has_affected =
                    !preview.affected_prs.is_empty() || !preview.affected_artifacts.is_empty();
                if has_affected && !yes {
                    if !preview.affected_prs.is_empty() {
                        println!(
                            "Detaching {target} from project {id} will disassociate these PRs from the project:"
                        );
                        for entry in &preview.affected_prs {
                            let title = entry
                                .pr
                                .title
                                .as_deref()
                                .filter(|title| !title.trim().is_empty())
                                .unwrap_or("");
                            if title.is_empty() {
                                println!("  {}", entry.pr.id);
                            } else {
                                println!("  {}  {title}", entry.pr.id);
                            }
                        }
                    }
                    if !preview.affected_artifacts.is_empty() {
                        println!(
                            "Detaching {target} from project {id} will remove these artifacts from the project view:"
                        );
                        for artifact in &preview.affected_artifacts {
                            println!(
                                "  {}  {}  {}  {}",
                                artifact.id,
                                artifact.kind.as_str(),
                                format_bytes(artifact.size_bytes),
                                artifact.title
                            );
                        }
                    }
                    let what = match (
                        !preview.affected_prs.is_empty(),
                        !preview.affected_artifacts.is_empty(),
                    ) {
                        (true, true) => "PRs and artifacts",
                        (true, false) => "PRs",
                        (false, true) => "artifacts",
                        (false, false) => unreachable!(),
                    };
                    bail!(
                        "refusing to detach without --yes; re-run with `--yes` to disassociate the {what} listed above"
                    );
                }
                let req = ProjectDetachRequest {
                    session_id: session_id.clone(),
                    room_id: room_id.clone(),
                };
                let body = serde_json::to_string(&req)?;
                let path = format!("/api/projects/{}/detach", url_encode_query(&id));
                let detail: ProjectDetail = client
                    .request("POST", &path, Some(&body))
                    .await
                    .map_err(clean_daemon_error)?;
                println!(
                    "Detached {target} from project {} — {} [{}]",
                    detail.project.id,
                    detail.project.title,
                    detail.project.status.as_str()
                );
            }
        },
        Commands::Artifact { action } => match action {
            ArtifactAction::Publish {
                file,
                kind,
                title,
                agent,
                session,
                room,
                project,
                filename,
                json,
            } => {
                let source = match file.as_deref() {
                    None | Some("-") => UploadSource::Stdin,
                    Some(path) => UploadSource::File(PathBuf::from(path)),
                };
                let filename = non_empty(filename).or_else(|| match &source {
                    UploadSource::File(path) => path
                        .file_name()
                        .and_then(|name| name.to_str())
                        .map(str::to_string),
                    UploadSource::Stdin => None,
                });
                let kind = canonical_artifact_kind(kind.as_deref())?;
                let agent = detect_artifact_agent(agent.as_deref());
                let requested_session = non_empty(session).or_else(session_env_hint);
                let requested_room = non_empty(room);
                let requested_project = non_empty(project);
                if requested_session.is_none()
                    && requested_room.is_none()
                    && requested_project.is_none()
                {
                    eprintln!(
                        "warning: publishing an unlinked artifact (no --session/--room/--project and no session environment variable detected); pass --session, --room or --project to link it"
                    );
                }
                let query = ArtifactPublishQuery {
                    kind,
                    title,
                    agent: Some(agent),
                    session_id: requested_session.clone(),
                    room_id: requested_room.clone(),
                    project_id: requested_project,
                    filename,
                }
                .to_query_string();
                let path = format!("/api/artifacts{query}");
                let resp: PublishArtifactResponse = client
                    .upload_artifact_stream(&path, &source)
                    .await
                    .map_err(clean_daemon_error)?;
                if json {
                    println!("{}", serde_json::to_string_pretty(&resp)?);
                } else {
                    println!("{}", resp.url);
                }
                for warning in artifact_link_warnings(
                    requested_session.as_deref(),
                    requested_room.as_deref(),
                    &resp.artifact,
                ) {
                    eprintln!("warning: {warning}");
                }
                if resp.url.starts_with('/') {
                    eprintln!(
                        "hint: the daemon returned a relative URL; set `publicUrl` in config.json or run the daemon with `--listen 127.0.0.1:<port>` to get an absolute clickable link"
                    );
                }
            }
            ArtifactAction::List {
                kind,
                agent,
                session,
                room,
                project,
                query,
                limit,
                json,
            } => {
                let kind = canonical_artifact_kind(kind.as_deref())?;
                let query = ArtifactListQuery {
                    kind,
                    agent: non_empty(agent),
                    session_id: non_empty(session),
                    room_id: non_empty(room),
                    project_id: non_empty(project),
                    q: non_empty(query),
                    limit,
                }
                .to_query_string();
                let path = format!("/api/artifacts{query}");
                let resp: ArtifactListResponse = client
                    .request("GET", &path, None)
                    .await
                    .map_err(clean_daemon_error)?;
                if json {
                    println!("{}", serde_json::to_string_pretty(&resp)?);
                } else {
                    print_artifact_list(&resp);
                }
            }
            ArtifactAction::Show { id, json } => {
                let id = id.trim();
                let path = format!("/api/artifacts/{}", url_encode_query(id));
                let raw: serde_json::Value = client
                    .request("GET", &path, None)
                    .await
                    .map_err(clean_daemon_error)?;
                let resp = parse_artifact_show_response(raw)?;
                if json {
                    println!("{}", serde_json::to_string_pretty(&resp)?);
                } else {
                    print_artifact_detail(&resp);
                }
            }
            ArtifactAction::Delete { id } => {
                let id = id.trim();
                let path = format!("/api/artifacts/{}", url_encode_query(id));
                client
                    .request_void("DELETE", &path)
                    .await
                    .map_err(clean_daemon_error)?;
                println!("Deleted artifact {id}.");
            }
        },
        Commands::Check { pr } => {
            let path = match pr {
                Some(p) => format!("/api/prs/check?pr={}", url_encode_query(&p)),
                None => "/api/prs/check".into(),
            };
            let res: serde_json::Value = client.request("POST", &path, None).await?;
            println!("{}", serde_json::to_string_pretty(&res)?);
        }
        Commands::Comments { pr, json } => {
            let path = format!("/api/pr-comments?pr={}", url_encode_query(&pr));
            let rows: Vec<HumanCommentRow> = client.request("GET", &path, None).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&rows)?);
            } else {
                for c in rows {
                    let state = if c.gh_resolved || c.resolved_at.is_some() {
                        "resolved"
                    } else if c.draft_reply.is_some() {
                        "drafted"
                    } else {
                        "open"
                    };
                    println!(
                        "[{}] ({state}) @{}: {}",
                        c.item_id,
                        c.author.unwrap_or_else(|| "human".into()),
                        c.body.lines().next().unwrap_or("")
                    );
                }
            }
        }
        Commands::Draft {
            pr,
            item,
            summary,
            change,
            reply,
        } => {
            let req = DraftRequest {
                pr,
                item,
                summary,
                change,
                reply,
                by: Some("agent".into()),
            };
            let body = serde_json::to_string(&req)?;
            let _: serde_json::Value = client.request("POST", "/api/pr-draft", Some(&body)).await?;
            println!("Draft saved.");
        }
        Commands::Routines { action, json } => match action {
            None => {
                let rows: Vec<RoutineListEntry> =
                    client.request("GET", "/api/routines", None).await?;
                if json {
                    println!("{}", serde_json::to_string_pretty(&rows)?);
                } else {
                    for r in rows {
                        let trigger = r
                            .schedule
                            .or_else(|| r.interval_sec.map(|s| format!("every {s}s")))
                            .or_else(|| {
                                (!r.events.is_empty()).then(|| format!("on {}", r.events.join(",")))
                            })
                            .or(r.error)
                            .unwrap_or_default();
                        let kind = match r.kind {
                            leash_protocol::RoutineKind::Markdown => "md",
                            leash_protocol::RoutineKind::Script => "script",
                        };
                        println!("{:<22} {:<7} {:<10} {}", r.id, kind, r.status, trigger);
                    }
                }
            }
            Some(RoutineAction::Check) => {
                let bun_cmd = bun_command_for_home(&home);
                let scans = scan_routines(&home.join("routines"));
                let scans = validate_routine_scans_with_bun(&home, &bun_cmd, scans);
                let mut invalid = 0;
                for s in scans {
                    match s {
                        RoutineScan::Valid(d) => {
                            let trig = d
                                .schedule
                                .or_else(|| d.interval_sec.map(|s| format!("every {s}s")))
                                .unwrap_or_else(|| {
                                    if d.events.is_empty() {
                                        "manual".into()
                                    } else {
                                        format!("on {}", d.events.join(", "))
                                    }
                                });
                            println!("✓ {} ({trig})", d.id);
                        }
                        RoutineScan::Invalid { id, error, .. } => {
                            invalid += 1;
                            eprintln!("✗ {id}: {error}");
                        }
                    }
                }
                if invalid > 0 {
                    std::process::exit(1);
                }
            }
            Some(RoutineAction::Install { id }) => {
                let bun_cmd = bun_command_for_home(&home);
                let installed =
                    install_routine_dependencies(&home.join("routines"), id.as_deref(), &bun_cmd)?;
                if installed.is_empty() {
                    println!("No routines with package.json found.");
                } else {
                    for (rid, dir) in installed {
                        println!(
                            "Installed dependencies for routine `{rid}` ({})",
                            dir.display()
                        );
                    }
                }
            }
            Some(RoutineAction::Run { id }) => {
                let path = format!("/api/routines/{}/run", url_encode_query(&id));
                let res: RunRoutineResult = client.request("POST", &path, None).await?;
                if json {
                    println!("{}", serde_json::to_string_pretty(&res)?);
                } else if res.ok {
                    if let Some(sid) = res.session_id {
                        println!("Ran routine `{id}` (session {sid})");
                    } else {
                        println!("Ran routine `{id}`");
                    }
                    for line in res.logs {
                        println!("  {line}");
                    }
                    if !res.emitted_events.is_empty() {
                        println!("  emitted: {}", res.emitted_events.join(", "));
                    }
                } else {
                    for line in res.logs {
                        eprintln!("  {line}");
                    }
                    bail!(
                        "{}",
                        res.error.unwrap_or_else(|| "routine run failed".into())
                    );
                }
            }
            Some(RoutineAction::Dismiss { routine_id, key }) => {
                let path = format!(
                    "/api/routines/{}/items/{}/dismiss",
                    url_encode_query(&routine_id),
                    url_encode_query(&key)
                );
                let res: serde_json::Value = client.request("POST", &path, None).await?;
                println!("{}", serde_json::to_string(&res)?);
            }
        },
        Commands::Repos { json } => {
            let view: RepoView = client.request("GET", "/api/repos", None).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&view)?);
            } else {
                for r in view.repos {
                    println!(
                        "{} ({})",
                        r.remote.unwrap_or_else(|| r.path.clone()),
                        r.worktrees.len()
                    );
                    for w in r.worktrees {
                        println!(
                            "  {} [{}] prs={} items={}",
                            w.path,
                            w.branch.unwrap_or_else(|| "detached".into()),
                            w.prs.len(),
                            w.items.len()
                        );
                    }
                }
            }
        }
        Commands::Agents { json } => {
            let diags: Vec<AgentDiagnostic> = client
                .request("GET", "/api/agents/diagnostics", None)
                .await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&diags)?);
            } else {
                for d in diags {
                    let state = if d.acp_ready { "ready" } else { "missing" };
                    println!(
                        "{:<20} {:<8} cli={}  acp={}",
                        d.display_name,
                        state,
                        d.cli_version.as_deref().unwrap_or(if d.cli_found {
                            "found"
                        } else {
                            "not found"
                        }),
                        d.acp_command.join(" ")
                    );
                }
            }
        }
        Commands::Mux { json } => {
            let muxes: Vec<MultiplexerInfo> =
                client.request("GET", "/api/multiplexers", None).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&muxes)?);
            } else {
                for m in muxes {
                    let state = if m.available {
                        "available"
                    } else {
                        "unavailable"
                    };
                    println!(
                        "{:<8} {:<12} embed_attach={} sessions={}  ({})",
                        m.name,
                        state,
                        m.supports_embed_attach,
                        m.sessions.len(),
                        m.detail
                    );
                }
            }
        }
        Commands::Remotes { json } => {
            let remotes: Vec<RemoteHostStatus> =
                client.request("GET", "/api/remotes", None).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&remotes)?);
            } else if remotes.is_empty() {
                println!("No remote hosts configured.");
            } else {
                for r in remotes {
                    let st = if r.connected { "connected" } else { "offline" };
                    println!(
                        "{:<16} {:<10} sessions={} prs={} {}",
                        r.name,
                        st,
                        r.sessions,
                        r.prs,
                        r.effective_url.or(r.error).unwrap_or_default()
                    );
                }
            }
        }
        Commands::Plugin { action } => {
            if !client.is_remote() {
                let _ = ensure_daemon_started(&home).await?;
            }
            match action {
                PluginAction::List { json } => {
                    let plugins: Vec<PluginInfo> = client
                        .request("GET", "/api/plugins", None)
                        .await
                        .map_err(clean_daemon_error)?;
                    if json {
                        println!("{}", serde_json::to_string_pretty(&plugins)?);
                    } else {
                        for p in plugins {
                            let source = match p.install_source {
                                PluginInstallSource::NotInstalled => "not installed",
                                PluginInstallSource::Managed => "installed",
                                PluginInstallSource::Path => "installed (path)",
                            };
                            let run_state = if p.running {
                                "running"
                            } else if p.enabled {
                                "enabled"
                            } else {
                                "stopped"
                            };
                            println!(
                                "{:<12} {:<18} {:<10} ver={}  {}",
                                p.id,
                                source,
                                run_state,
                                p.version.as_deref().unwrap_or("-"),
                                p.description
                            );
                        }
                    }
                }
                PluginAction::Install { id, json } => {
                    let path = format!("/api/plugins/{}/install", url_encode_query(&id));
                    let res: PluginInstallResult = client
                        .request("POST", &path, None)
                        .await
                        .map_err(clean_daemon_error)?;
                    if json {
                        println!("{}", serde_json::to_string_pretty(&res)?);
                    } else {
                        println!(
                            "Installed plugin `{}` ({}) -> {}",
                            res.plugin.id,
                            res.plugin.version.as_deref().unwrap_or("unknown"),
                            res.plugin.binary_path.as_deref().unwrap_or("")
                        );
                    }
                }
                PluginAction::Uninstall { id } => {
                    let path = format!("/api/plugins/{}", url_encode_query(&id));
                    let res: serde_json::Value = client
                        .request("DELETE", &path, None)
                        .await
                        .map_err(clean_daemon_error)?;
                    let removed = res.get("removed").and_then(|v| v.as_bool()).unwrap_or(false);
                    if removed {
                        println!("Uninstalled plugin `{id}` and removed its local state.");
                    } else {
                        println!("Plugin `{id}` had no managed directory under LEASH_HOME.");
                    }
                }
            }
        }
        Commands::Tailscale { action, json } => {
            if !client.is_remote() {
                let _ = ensure_daemon_started(&home).await?;
            }
            match action {
                None => {
                    let st: TailscaleStatus = client
                        .request("GET", "/api/tailscale", None)
                        .await
                        .map_err(clean_daemon_error)?;
                    print_tailscale_status(&st, json)?;
                }
                Some(TailscaleAction::Status { json: sub_json }) => {
                    let st: TailscaleStatus = client
                        .request("GET", "/api/tailscale", None)
                        .await
                        .map_err(clean_daemon_error)?;
                    print_tailscale_status(&st, json || sub_json)?;
                }
                Some(TailscaleAction::Up {
                    hostname,
                    auth_key,
                    allow_users,
                    json: sub_json,
                }) => {
                    let req = TailscaleConnectRequest {
                        hostname,
                        auth_key,
                        allowed_users: (!allow_users.is_empty()).then_some(allow_users),
                    };
                    let body = serde_json::to_string(&req)?;
                    let st: TailscaleStatus = client
                        .request("POST", "/api/tailscale/connect", Some(&body))
                        .await
                        .map_err(clean_daemon_error)?;
                    print_tailscale_status(&st, json || sub_json)?;
                }
                Some(TailscaleAction::Down {
                    clear_state,
                    json: sub_json,
                }) => {
                    let req = TailscaleDisconnectRequest { clear_state };
                    let body = serde_json::to_string(&req)?;
                    let st: TailscaleStatus = client
                        .request("POST", "/api/tailscale/disconnect", Some(&body))
                        .await
                        .map_err(clean_daemon_error)?;
                    print_tailscale_status(&st, json || sub_json)?;
                }
            }
        }
        Commands::Diff { cwd, scope, json } => {
            let dir = cwd.unwrap_or_else(|| {
                std::env::current_dir()
                    .map(|p| p.display().to_string())
                    .unwrap_or_else(|_| ".".into())
            });
            let path = format!(
                "/api/git/diff?cwd={}&scope={}",
                url_encode_query(&dir),
                url_encode_query(&scope)
            );
            let diff: SessionDiffSummary = client.request("GET", &path, None).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&diff)?);
            } else {
                println!(
                    "Branch: {} | +{} -{} ({} files)",
                    diff.branch.as_deref().unwrap_or("HEAD"),
                    diff.total_additions,
                    diff.total_deletions,
                    diff.files.len()
                );
                for f in diff.files {
                    println!(
                        "  [{:<9}] {:<40} +{} -{}",
                        f.status, f.path, f.additions, f.deletions
                    );
                }
            }
        }
        Commands::Skill { action } => match action {
            SkillAction::Show => print!("{EMBEDDED_SKILL}"),
            SkillAction::Install => {
                let user_home = PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| ".".into()));
                for target in [
                    user_home.join(".claude/skills/leash"),
                    user_home.join(".codex/skills/leash"),
                    user_home.join(".config/opencode/skills/leash"),
                    user_home.join(".gemini/config/skills/leash"),
                ] {
                    std::fs::create_dir_all(&target)?;
                    std::fs::write(target.join("SKILL.md"), EMBEDDED_SKILL)?;
                    println!("Installed {}", target.join("SKILL.md").display());
                }
            }
        },
        Commands::Completion { shell } => {
            if shell != "bash" {
                bail!("only bash completion is currently supported");
            }
            print!("{}", include_str!("../completion.bash"));
        }
        Commands::Hook { signal, session } => {
            let sid = session
                .or_else(|| std::env::var("LEASH_SESSION_ID").ok())
                .or_else(|| std::env::var("CLAUDE_CODE_SESSION_ID").ok())
                .or_else(|| std::env::var("CODEX_THREAD_ID").ok());
            if let Some(session_id) = sid {
                let body =
                    serde_json::json!({ "session_id": session_id, "signal": signal }).to_string();
                let _ = client
                    .request::<serde_json::Value>("POST", "/api/hook", Some(&body))
                    .await;
            }
        }
    }
    Ok(())
}

fn bun_command_for_home(home: &Path) -> String {
    let cfg_path = home.join("config.json");
    std::fs::read_to_string(&cfg_path)
        .ok()
        .and_then(|raw| parse_config(&raw).ok())
        .map(|cfg| cfg.routines.bun_command)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "bun".into())
}

fn print_tailscale_status(st: &TailscaleStatus, json: bool) -> Result<()> {
    if json {
        println!("{}", serde_json::to_string_pretty(st)?);
        return Ok(());
    }
    let install = match st.install_source {
        PluginInstallSource::NotInstalled => "not installed (run `leash plugin install tailscale`)",
        PluginInstallSource::Managed => "installed",
        PluginInstallSource::Path => "installed (path)",
    };
    let state = match st.state {
        TailscaleState::Stopped => "stopped",
        TailscaleState::Starting => "starting",
        TailscaleState::NeedsLogin => "needs_login",
        TailscaleState::Running => "running",
        TailscaleState::Error => "error",
    };
    println!("Plugin:     {install}");
    if let Some(ref v) = st.version {
        println!("Version:    {v}");
    }
    println!("State:      {state}");
    println!(
        "Hostname:   {}",
        if st.hostname.is_empty() {
            "(unset — pass --hostname <name>)"
        } else {
            &st.hostname
        }
    );
    if let Some(ref url) = st.url {
        println!("URL:        {url}");
    }
    if let Some(ref owner) = st.owner_login {
        println!("Owner:      {owner}");
    }
    if !st.allowed_users.is_empty() {
        println!("Allowed:    {}", st.allowed_users.join(", "));
    }
    println!(
        "PWA ready:  {}",
        if st.pwa_ready {
            "yes"
        } else {
            "no (build apps/pwa-ui or pass --static-dir)"
        }
    );
    if let Some(ref auth) = st.auth_url {
        println!("Sign in:    {auth}");
    }
    if let Some(ref err) = st.error {
        println!("Error:      {err}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_cli(args: &[&str]) -> Cli {
        Cli::try_parse_from(std::iter::once("leash").chain(args.iter().copied()))
            .expect("CLI arguments should parse")
    }

    #[test]
    fn parses_artifact_publish_with_format_alias() {
        let cli = parse_cli(&[
            "artifact",
            "publish",
            "--file",
            "report.html",
            "--format",
            "html",
            "--title",
            "Quarterly report",
            "--agent",
            "claude",
            "--session",
            "sess-1",
            "--room",
            "room-1",
            "--project",
            "proj-1",
            "--filename",
            "custom.html",
            "--json",
        ]);
        match cli.command {
            Commands::Artifact {
                action:
                    ArtifactAction::Publish {
                        file,
                        kind,
                        title,
                        agent,
                        session,
                        room,
                        project,
                        filename,
                        json,
                    },
            } => {
                assert_eq!(file.as_deref(), Some("report.html"));
                assert_eq!(kind.as_deref(), Some("html"));
                assert_eq!(title.as_deref(), Some("Quarterly report"));
                assert_eq!(agent.as_deref(), Some("claude"));
                assert_eq!(session.as_deref(), Some("sess-1"));
                assert_eq!(room.as_deref(), Some("room-1"));
                assert_eq!(project.as_deref(), Some("proj-1"));
                assert_eq!(filename.as_deref(), Some("custom.html"));
                assert!(json);
            }
            other => panic!("unexpected command: {other:?}"),
        }
    }

    #[test]
    fn parses_artifact_publish_stdin_with_kind() {
        let cli = parse_cli(&[
            "artifact",
            "publish",
            "--file",
            "-",
            "--kind",
            "markdown",
            "--session",
            "abc",
        ]);
        match cli.command {
            Commands::Artifact {
                action:
                    ArtifactAction::Publish {
                        file,
                        kind,
                        title,
                        agent,
                        session,
                        room,
                        project,
                        filename,
                        json,
                    },
            } => {
                assert_eq!(file.as_deref(), Some("-"));
                assert_eq!(kind.as_deref(), Some("markdown"));
                assert!(title.is_none());
                assert!(agent.is_none());
                assert_eq!(session.as_deref(), Some("abc"));
                assert!(room.is_none());
                assert!(project.is_none());
                assert!(filename.is_none());
                assert!(!json);
            }
            other => panic!("unexpected command: {other:?}"),
        }
    }

    #[test]
    fn parses_artifact_publish_without_file_reads_stdin_by_default() {
        let cli = parse_cli(&["artifact", "publish", "--kind", "file"]);
        match cli.command {
            Commands::Artifact {
                action:
                    ArtifactAction::Publish {
                        file,
                        kind,
                        session,
                        ..
                    },
            } => {
                assert!(file.is_none());
                assert_eq!(kind.as_deref(), Some("file"));
                assert!(session.is_none());
            }
            other => panic!("unexpected command: {other:?}"),
        }
    }

    #[test]
    fn parses_artifact_list_filters() {
        let cli = parse_cli(&[
            "artifact",
            "list",
            "--format",
            "image",
            "--agent",
            "codex",
            "--session",
            "sess-1",
            "--room",
            "room-1",
            "--project",
            "proj-1",
            "-q",
            "chart",
            "--limit",
            "20",
            "--json",
        ]);
        match cli.command {
            Commands::Artifact {
                action:
                    ArtifactAction::List {
                        kind,
                        agent,
                        session,
                        room,
                        project,
                        query,
                        limit,
                        json,
                    },
            } => {
                assert_eq!(kind.as_deref(), Some("image"));
                assert_eq!(agent.as_deref(), Some("codex"));
                assert_eq!(session.as_deref(), Some("sess-1"));
                assert_eq!(room.as_deref(), Some("room-1"));
                assert_eq!(project.as_deref(), Some("proj-1"));
                assert_eq!(query.as_deref(), Some("chart"));
                assert_eq!(limit, Some(20));
                assert!(json);
            }
            other => panic!("unexpected command: {other:?}"),
        }
    }

    #[test]
    fn parses_artifact_show_and_delete() {
        let show = parse_cli(&["artifact", "show", "deadbeef", "--json"]);
        match show.command {
            Commands::Artifact {
                action: ArtifactAction::Show { id, json },
            } => {
                assert_eq!(id, "deadbeef");
                assert!(json);
            }
            other => panic!("unexpected command: {other:?}"),
        }

        let delete = parse_cli(&["artifact", "delete", "deadbeef"]);
        match delete.command {
            Commands::Artifact {
                action: ArtifactAction::Delete { id },
            } => assert_eq!(id, "deadbeef"),
            other => panic!("unexpected command: {other:?}"),
        }
    }

    #[test]
    fn publish_query_string_encodes_and_skips_empty_values() {
        let query = ArtifactPublishQuery {
            kind: Some("html".into()),
            title: Some("Q4 report & notes".into()),
            agent: Some("claude".into()),
            session_id: Some("sess 1".into()),
            room_id: None,
            project_id: Some("proj/1".into()),
            filename: Some("report.html".into()),
        };
        assert_eq!(
            query.to_query_string(),
            "?kind=html&title=Q4%20report%20%26%20notes&agent=claude&session_id=sess%201&project_id=proj%2F1&filename=report.html"
        );
        assert_eq!(ArtifactPublishQuery::default().to_query_string(), "");
        let blank = ArtifactPublishQuery {
            kind: Some("  ".into()),
            agent: Some("cli".into()),
            ..Default::default()
        };
        assert_eq!(blank.to_query_string(), "?agent=cli");
    }

    #[test]
    fn list_query_string_encodes_filters() {
        let query = ArtifactListQuery {
            kind: Some("video".into()),
            agent: None,
            session_id: Some("s1".into()),
            room_id: Some("r1".into()),
            project_id: None,
            q: Some("demo clip".into()),
            limit: Some(10),
        };
        assert_eq!(
            query.to_query_string(),
            "?kind=video&session_id=s1&room_id=r1&q=demo%20clip&limit=10"
        );
        assert_eq!(ArtifactListQuery::default().to_query_string(), "");
    }

    #[test]
    fn upload_head_uses_content_length_for_regular_files() {
        let head = upload_request_head("/api/artifacts?kind=video", Some(12345));
        assert!(head.starts_with("POST /api/artifacts?kind=video HTTP/1.1\r\n"));
        assert!(head.contains("Content-Type: application/octet-stream\r\n"));
        assert!(head.contains("Content-Length: 12345\r\n"));
        assert!(!head.contains("Transfer-Encoding"));
        assert!(head.ends_with("\r\n\r\n"));
    }

    #[test]
    fn upload_head_uses_chunked_for_stdin() {
        let head = upload_request_head("/api/artifacts?kind=html", None);
        assert!(head.starts_with("POST /api/artifacts?kind=html HTTP/1.1\r\n"));
        assert!(head.contains("Content-Type: application/octet-stream\r\n"));
        assert!(head.contains("Transfer-Encoding: chunked\r\n"));
        assert!(!head.contains("Content-Length"));
        assert!(head.ends_with("\r\n\r\n"));
    }

    #[test]
    fn chunk_framing_matches_http_chunked_encoding() {
        assert_eq!(encode_upload_chunk(b"hello"), b"5\r\nhello\r\n");
        assert!(encode_upload_chunk(b"").is_empty());
        assert_eq!(UPLOAD_CHUNK_TERMINATOR, b"0\r\n\r\n");

        let mut payload = [0u8; 255];
        payload[0] = b'x';
        let frame = encode_upload_chunk(&payload);
        assert!(frame.starts_with(b"ff\r\n"));
        assert_eq!(frame.len(), 4 + 255 + 2);
        assert!(frame.ends_with(b"\r\n"));
    }

    #[test]
    fn parse_uds_response_decodes_chunked_body() {
        let raw = b"HTTP/1.1 201 Created\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n";
        let (status, body) = parse_uds_response(raw).expect("parse response");
        assert_eq!(status, 201);
        assert_eq!(body, "hello world");

        let plain = b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}";
        let (status, body) = parse_uds_response(plain).expect("parse response");
        assert_eq!(status, 200);
        assert_eq!(body, "{}");
    }

    #[test]
    fn artifact_link_warnings_report_unresolved_session_and_room() {
        fn sample_artifact(session_id: Option<&str>, room_id: Option<&str>) -> ArtifactSummary {
            ArtifactSummary {
                id: "0123456789abcdef0123456789abcdef".into(),
                title: "Report".into(),
                kind: ArtifactKind::Html,
                mime_type: "text/html; charset=utf-8".into(),
                original_filename: Some("report.html".into()),
                size_bytes: 12,
                sha256: "0".repeat(64),
                agent: "claude".into(),
                session_id: session_id.map(str::to_string),
                room_id: room_id.map(str::to_string),
                project_id: None,
                external_session_id: None,
                session_title: None,
                room_title: None,
                created_at: 1000,
                url: "/artifacts/0123456789abcdef0123456789abcdef".into(),
            }
        }

        let artifact = sample_artifact(None, None);
        let warnings =
            artifact_link_warnings(Some("missing-session"), Some("missing-room"), &artifact);
        assert_eq!(warnings.len(), 2);
        assert!(warnings[0].contains("published but not linked to session `missing-session`"));
        assert!(warnings[0].contains("--session"));
        assert!(warnings[0].contains("Leash Session ID"));
        assert!(warnings[1].contains("published but not linked to room `missing-room`"));
        assert!(warnings[1].contains("--room"));

        let linked = sample_artifact(Some("s1"), Some("r1"));
        assert!(artifact_link_warnings(Some("s1"), Some("r1"), &linked).is_empty());

        // Only the requested context that stayed unlinked warns.
        let session_only_artifact = sample_artifact(None, Some("r1"));
        let only_session =
            artifact_link_warnings(Some("bad-session"), Some("r1"), &session_only_artifact);
        assert_eq!(only_session.len(), 1);
        assert!(only_session[0].contains("session `bad-session`"));

        let no_room = sample_artifact(Some("s1"), None);
        let only_room = artifact_link_warnings(Some("s1"), Some("missing-room"), &no_room);
        assert_eq!(only_room.len(), 1);
        assert!(only_room[0].contains("room `missing-room`"));

        // Absent or blank requested IDs never warn.
        assert!(artifact_link_warnings(None, None, &artifact).is_empty());
        assert!(artifact_link_warnings(Some("  "), Some(""), &artifact).is_empty());
    }

    #[test]
    fn artifact_kind_canonicalization() {
        assert_eq!(
            canonical_artifact_kind(Some("md")).unwrap(),
            Some("markdown".into())
        );
        assert_eq!(
            canonical_artifact_kind(Some("img")).unwrap(),
            Some("image".into())
        );
        assert_eq!(canonical_artifact_kind(Some("  ")).unwrap(), None);
        assert!(canonical_artifact_kind(Some("bogus")).is_err());
    }

    #[test]
    fn artifact_agent_detection_prefers_override_and_env() {
        fn detect(over: Option<&str>, vars: &[(&str, &str)]) -> String {
            detect_artifact_agent_with(over, |key| {
                vars.iter()
                    .find(|(name, _)| *name == key)
                    .map(|(_, value)| (*value).to_string())
            })
        }
        assert_eq!(detect(Some("custom"), &[]), "custom");
        assert_eq!(detect(None, &[]), "cli");
        assert_eq!(detect(None, &[("CLAUDE_CODE_SESSION_ID", "c1")]), "claude");
        assert_eq!(detect(None, &[("CODEX_THREAD_ID", "x1")]), "codex");
        assert_eq!(
            detect(None, &[("ANTIGRAVITY_CONVERSATION_ID", "a1")]),
            "antigravity"
        );
        assert_eq!(detect(None, &[("CLAUDE_CODE_SESSION_ID", " ")]), "cli");
    }

    #[test]
    fn format_bytes_is_human_readable() {
        assert_eq!(format_bytes(0), "0 B");
        assert_eq!(format_bytes(1023), "1023 B");
        assert_eq!(format_bytes(1024), "1.0 KiB");
        assert_eq!(format_bytes(1536), "1.5 KiB");
        assert_eq!(format_bytes(10 * 1024 * 1024), "10.0 MiB");
    }

    #[test]
    fn parses_plugin_and_tailscale_commands() {
        let install = parse_cli(&["plugin", "install", "tailscale", "--json"]);
        match install.command {
            Commands::Plugin {
                action: PluginAction::Install { id, json },
            } => {
                assert_eq!(id, "tailscale");
                assert!(json);
            }
            other => panic!("unexpected command: {other:?}"),
        }

        let up = parse_cli(&[
            "tailscale",
            "up",
            "--hostname",
            "my-vps",
            "--allow-user",
            "alice@github",
            "--allow-user",
            "bob@github",
        ]);
        match up.command {
            Commands::Tailscale {
                action:
                    Some(TailscaleAction::Up {
                        hostname,
                        allow_users,
                        ..
                    }),
                ..
            } => {
                assert_eq!(hostname.as_deref(), Some("my-vps"));
                assert_eq!(allow_users, vec!["alice@github", "bob@github"]);
            }
            other => panic!("unexpected command: {other:?}"),
        }

        let down = parse_cli(&["tailscale", "down", "--clear-state"]);
        match down.command {
            Commands::Tailscale {
                action: Some(TailscaleAction::Down { clear_state, .. }),
                ..
            } => assert!(clear_state),
            other => panic!("unexpected command: {other:?}"),
        }
    }
}
