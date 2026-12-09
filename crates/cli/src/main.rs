use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use clap::{Parser, Subcommand};
use sentinel_core::bun_runtime::validate_routine_scans_with_bun;
use sentinel_core::config::parse_config;
use sentinel_core::routines::{RoutineScan, install_routine_dependencies, scan_routines};
use sentinel_protocol::{
    AgentDiagnostic, AgentKind, DaemonStatus, DraftRequest, HumanCommentRow, MultiplexerInfo,
    PrListEntry, RemoteHostStatus, RepoView, RoutineListEntry, RunRoutineResult,
    SessionDiffSummary, WatchPrRequest, WatchPrResult,
};
use serde::de::DeserializeOwned;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;

const EMBEDDED_SKILL: &str = include_str!("../../../skills/sentinel/SKILL.md");

#[derive(Debug, Parser)]
#[command(name = "sentinel", version, about = "Agent Sentinel CLI")]
struct Cli {
    #[arg(long, env = "SENTINEL_HOME")]
    sentinel_home: Option<PathBuf>,

    /// Target a remote daemon by URL (http/https) or configured remote host ID
    #[arg(long, env = "SENTINEL_HOST")]
    host: Option<String>,

    /// Bearer token for direct `--host <url>` remote requests
    #[arg(long, env = "SENTINEL_TOKEN")]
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
    /// Hand off one or more PRs to Sentinel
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
    /// Stop watching a PR
    Unwatch { pr: String },
    /// List watched PRs
    List {
        #[arg(long)]
        json: bool,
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
    /// List configured remote Sentinel hosts and their connection status
    Remotes {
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
    /// Manage the Sentinel agent skill (Claude, Codex, OpenCode, Antigravity)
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

fn resolve_home(override_home: Option<PathBuf>) -> PathBuf {
    override_home.unwrap_or_else(|| {
        std::env::var_os("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."))
            .join(".config")
            .join("sentinel")
    })
}

fn socket_path(home: &Path) -> PathBuf {
    home.join("sentinel.sock")
}

/// Minimal HTTP/1.1 client over Unix Domain Socket (avoids extra HTTP client crates).
async fn uds_request<T: DeserializeOwned>(
    sock: &Path,
    method: &str,
    path: &str,
    body: Option<&str>,
) -> Result<T> {
    let mut stream = UnixStream::connect(sock)
        .await
        .with_context(|| format!("Sentinel daemon is not running (socket {})", sock.display()))?;

    let payload = body.unwrap_or("");
    let req = format!(
        "{method} {path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
        payload.len()
    );
    stream.write_all(req.as_bytes()).await?;
    stream.flush().await?;

    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await?;
    let text = String::from_utf8_lossy(&raw);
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
    let decoded_body = if head.to_ascii_lowercase().contains("transfer-encoding: chunked") {
        decode_chunked(resp_body)
    } else {
        resp_body.to_string()
    };

    if status_code >= 400 {
        bail!("daemon error (HTTP {status_code}): {}", decoded_body.trim());
    }
    serde_json::from_str(&decoded_body)
        .with_context(|| format!("failed parsing daemon response: {}", decoded_body.trim()))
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

/// Minimal HTTP/HTTPS client via `curl` for remote `--host` targeting (supports Tailscale TLS
/// and SSH loopback tunnels without extra TLS crate dependencies).
async fn http_request<T: DeserializeOwned>(
    base_url: &str,
    token: Option<&str>,
    method: &str,
    path: &str,
    body: Option<&str>,
) -> Result<T> {
    let url = format!("{}{}", base_url.trim_end_matches('/'), path);
    let mut cmd = tokio::process::Command::new("curl");
    cmd.args([
        "-sS",
        "--max-time",
        "30",
        "-X",
        method,
        "-H",
        "Content-Type: application/json",
        "-w",
        "\n%{http_code}",
    ]);
    if let Some(tok) = token.filter(|t| !t.is_empty()) {
        cmd.arg("-H").arg(format!("Authorization: Bearer {tok}"));
    }
    if body.is_some() {
        cmd.args(["--data-binary", "@-"]);
        cmd.stdin(Stdio::piped());
    } else {
        cmd.stdin(Stdio::null());
    }
    cmd.arg(&url).stdout(Stdio::piped()).stderr(Stdio::piped());

    let mut child = cmd.spawn().context("failed to invoke `curl` for remote host request")?;
    if let Some(payload) = body
        && let Some(mut stdin) = child.stdin.take()
    {
        stdin.write_all(payload.as_bytes()).await?;
        drop(stdin);
    }

    let output = child.wait_with_output().await?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!("remote request failed for {url}: {}", stderr.trim());
    }

    let text = String::from_utf8_lossy(&output.stdout);
    let (resp_body, status_str) = text
        .rsplit_once('\n')
        .unwrap_or(("", text.trim()));
    let status_code: u16 = status_str.trim().parse().unwrap_or(500);
    if status_code >= 400 {
        bail!("remote daemon error (HTTP {status_code}): {}", resp_body.trim());
    }
    serde_json::from_str(resp_body)
        .with_context(|| format!("failed parsing remote daemon response: {}", resp_body.trim()))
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
            .with_context(|| format!("failed to connect remote host `{trimmed}` via local daemon"))?;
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
            let tok_res: serde_json::Value =
                uds_request(&sock, "GET", &tok_path, None).await.unwrap_or_default();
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
}

async fn ensure_daemon_started(home: &Path) -> Result<DaemonStatus> {
    let sock = socket_path(home);
    if let Ok(st) = uds_request::<DaemonStatus>(&sock, "GET", "/api/status", None).await {
        return Ok(st);
    }

    let daemon_bin = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.join("sentinel-daemon")))
        .filter(|p| p.is_file())
        .unwrap_or_else(|| PathBuf::from("sentinel-daemon"));

    let mut cmd = Command::new(&daemon_bin);
    // The loopback listener is what lets the desktop app attach to a daemon the CLI started.
    cmd.arg("--sentinel-home")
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
    bail!("timed out waiting for sentinel-daemon to answer on {}", sock.display())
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
        let kind = AgentKind::from_str_loose(a)
            .ok_or_else(|| anyhow::anyhow!("unknown agent `{a}` (use agy|opencode|codex|claude)"))?;
        let sid = session_override
            .map(String::from)
            .or_else(|| std::env::var("SENTINEL_SESSION_ID").ok())
            .or_else(|| std::env::var("CLAUDE_CODE_SESSION_ID").ok())
            .or_else(|| std::env::var("CODEX_THREAD_ID").ok())
            .ok_or_else(|| anyhow::anyhow!("--session is required when no agent session env var is set"))?;
        return Ok((kind, sid));
    }

    if let Ok(sid) = std::env::var("CLAUDE_CODE_SESSION_ID") {
        return Ok((AgentKind::Claude, session_override.map(String::from).unwrap_or(sid)));
    }
    if let Ok(sid) = std::env::var("CODEX_THREAD_ID") {
        return Ok((AgentKind::Codex, session_override.map(String::from).unwrap_or(sid)));
    }
    if let Ok(sid) = std::env::var("SENTINEL_SESSION_ID") {
        return Ok((AgentKind::Agy, session_override.map(String::from).unwrap_or(sid)));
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

#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();
    let home = resolve_home(cli.sentinel_home);
    let sock = socket_path(&home);
    let client = DaemonClient::resolve(sock.clone(), cli.host, cli.token).await?;

    match cli.command {
        Commands::Start => {
            if client.is_remote() {
                bail!("`start` is only supported for the local daemon (omit --host)");
            }
            let st = ensure_daemon_started(&home).await?;
            println!(
                "Sentinel daemon running (pid {}, runtime={}, prs={}, sessions={}, terminals={})",
                st.pid, st.runtime, st.prs, st.sessions, st.terminals
            );
        }
        Commands::Stop => {
            let _: serde_json::Value = client.request("POST", "/api/stop", None).await?;
            println!("Sentinel daemon stopped.");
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
            println!("Sentinel daemon restarted (pid {}).", st.pid);
        }
        Commands::Status { json } => {
            let st: DaemonStatus = client.request("GET", "/api/status", None).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&st)?);
            } else {
                println!("PID:        {}", st.pid);
                println!("Home:       {}", st.sentinel_home);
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
            let (agent_kind, sid) =
                detect_agent_and_session(agent.as_deref(), session.as_deref())?;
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
            let results: Vec<WatchPrResult> =
                client.request("POST", "/api/prs/watch", Some(&body)).await?;
            let mut failed = false;
            for r in results {
                if r.ok {
                    println!("✓ {} (session {})", r.pr_id.unwrap_or(r.input), r.session_id.unwrap_or_default());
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
            println!("{}", serde_json::to_string(&res)?);
        }
        Commands::List { json } => {
            let prs: Vec<PrListEntry> = client.request("GET", "/api/prs", None).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&prs)?);
            } else if prs.is_empty() {
                println!("No watched PRs.");
            } else {
                for p in prs {
                    println!(
                        "{:<38} {:<8} {:<12} human={}  {}",
                        p.pr.id,
                        p.pr.agent,
                        p.pr.last_status,
                        p.human_open,
                        p.pr.last_reason.unwrap_or_default()
                    );
                }
            }
        }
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
            let _: serde_json::Value =
                client.request("POST", "/api/pr-draft", Some(&body)).await?;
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
                            sentinel_protocol::RoutineKind::Markdown => "md",
                            sentinel_protocol::RoutineKind::Script => "script",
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
                        println!("Installed dependencies for routine `{rid}` ({})", dir.display());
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
                    bail!("{}", res.error.unwrap_or_else(|| "routine run failed".into()));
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
                    println!("{} ({})", r.remote.unwrap_or_else(|| r.path.clone()), r.worktrees.len());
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
            let diags: Vec<AgentDiagnostic> =
                client.request("GET", "/api/agents/diagnostics", None).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&diags)?);
            } else {
                for d in diags {
                    let state = if d.acp_ready { "ready" } else { "missing" };
                    println!(
                        "{:<20} {:<8} cli={}  acp={}",
                        d.display_name,
                        state,
                        d.cli_version.as_deref().unwrap_or(if d.cli_found { "found" } else { "not found" }),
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
                    let state = if m.available { "available" } else { "unavailable" };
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
                        r.effective_url
                            .or(r.error)
                            .unwrap_or_default()
                    );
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
                    user_home.join(".claude/skills/sentinel"),
                    user_home.join(".codex/skills/sentinel"),
                    user_home.join(".config/opencode/skills/sentinel"),
                    user_home.join(".gemini/config/skills/sentinel"),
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
                .or_else(|| std::env::var("SENTINEL_SESSION_ID").ok())
                .or_else(|| std::env::var("CLAUDE_CODE_SESSION_ID").ok())
                .or_else(|| std::env::var("CODEX_THREAD_ID").ok());
            if let Some(session_id) = sid {
                let body = serde_json::json!({ "session_id": session_id, "signal": signal }).to_string();
                let _ = client.request::<serde_json::Value>("POST", "/api/hook", Some(&body)).await;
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
