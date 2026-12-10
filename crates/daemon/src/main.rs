mod acp;
mod catalog;
mod diagnostics;
mod engine;
mod mux;
mod notify;
mod opencode_skills;
mod pty;
mod push;
mod remotes;
mod rooms;
mod scripting;
mod server;
mod todos;
mod tool_images;
mod traits;

use std::net::SocketAddr;
use std::io::IsTerminal;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result};
use clap::Parser;
use sentinel_core::config::{SentinelConfig, load_or_create_config};
use sentinel_core::db::Store;
use sentinel_protocol::{DaemonEvent, SyncBotFilesRequest};
use tokio::net::{TcpListener, UnixListener};
use tokio::sync::{RwLock, broadcast, mpsc};
use tracing::{info, warn};

use crate::acp::AcpRuntimeManager;
use crate::engine::SentinelEngine;
use crate::mux::MultiplexerRegistry;
use crate::notify::{FocusTracker, SystemNotifier};
use crate::pty::EmbeddedGhosttyBackend;
use crate::push::WebPushService;
use crate::remotes::RemoteHostManager;
use crate::rooms::RoomManager;
use crate::server::{AppState, build_router};

#[derive(Debug, Parser)]
#[command(name = "sentinel-daemon", version, about = "Agent Sentinel daemon")]
struct Args {
    /// Directory for Sentinel state (defaults to $SENTINEL_HOME or ~/.config/sentinel)
    #[arg(long, env = "SENTINEL_HOME")]
    sentinel_home: Option<PathBuf>,

    /// Unix socket path (defaults to <sentinel_home>/sentinel.sock)
    #[arg(long)]
    socket: Option<PathBuf>,

    /// Loopback HTTP/WS listen address for the desktop app, PWA and remote access
    /// (e.g. 127.0.0.1:47821; port 0 picks a free one). Its URL and token are written to
    /// <sentinel_home>/daemon-connection.json.
    #[arg(long)]
    listen: Option<SocketAddr>,

    /// Bearer token required for HTTP/WS requests. Generated when --listen is set without one.
    #[arg(long, env = "SENTINEL_DAEMON_TOKEN")]
    token: Option<String>,

    /// Serve HTTP/WS without a token. Only for a reverse proxy that authenticates on its own.
    #[arg(long, conflicts_with = "token")]
    no_auth: bool,

    /// Log file used when stdout is not a terminal (defaults to <sentinel_home>/sentinel.log)
    #[arg(long)]
    log_file: Option<PathBuf>,

    /// Optional static directory (e.g. built `apps/pwa-ui/dist`) served as an SPA alongside `/api/*` and `/ws`
    #[arg(long, env = "SENTINEL_STATIC_DIR")]
    static_dir: Option<PathBuf>,

    /// Disable background PR/Jira/Routines pollers (useful for isolated tests)
    #[arg(long)]
    no_pollers: bool,
}

fn default_sentinel_home() -> PathBuf {
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    home.join(".config").join("sentinel")
}

/// The CLI and the desktop app start the daemon with stdout on /dev/null, so without a
/// file its logs would be lost.
fn init_tracing(log_file: &Path) -> Result<()> {
    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| "sentinel_daemon=info,tower_http=info".into());
    if std::io::stdout().is_terminal() {
        tracing_subscriber::fmt().with_env_filter(filter).init();
    } else {
        let file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(log_file)
            .with_context(|| format!("failed to open log file {}", log_file.display()))?;
        tracing_subscriber::fmt()
            .with_env_filter(filter)
            .with_ansi(false)
            .with_writer(std::sync::Mutex::new(file))
            .init();
    }
    Ok(())
}

fn write_private_file(path: &Path, contents: &str) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .mode(0o600)
        .open(path)?;
    f.write_all(contents.as_bytes())
}

fn main() -> Result<()> {
    let args = Args::parse();
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;

    // macOS reports notification clicks on the main thread's run loop, so tokio runs on another
    // thread and the main thread pumps that loop until the daemon stops.
    #[cfg(target_os = "macos")]
    let result = {
        use std::sync::atomic::{AtomicBool, Ordering};
        // Set on drop, so a panicking daemon thread also ends the pump.
        struct Done(Arc<AtomicBool>);
        impl Drop for Done {
            fn drop(&mut self) {
                self.0.store(true, Ordering::Release);
            }
        }
        let done = Arc::new(AtomicBool::new(false));
        let worker_done = Done(Arc::clone(&done));
        let worker = std::thread::Builder::new()
            .name("sentinel-daemon".into())
            .spawn(move || {
                let _done = worker_done;
                runtime.block_on(run(args))
            })?;
        notify::pump_main_run_loop(&done);
        worker
            .join()
            .unwrap_or_else(|_| Err(anyhow::anyhow!("the daemon thread panicked")))
    };
    #[cfg(not(target_os = "macos"))]
    let result = runtime.block_on(run(args));

    // Started by the CLI or the desktop app, stderr is /dev/null; the log is the only trace.
    if let Err(ref err) = result {
        tracing::error!(error = %format!("{err:#}"), "sentinel-daemon exited");
    }
    result
}

async fn run(args: Args) -> Result<()> {
    let sentinel_home = args.sentinel_home.unwrap_or_else(default_sentinel_home);
    std::fs::create_dir_all(&sentinel_home)
        .with_context(|| format!("failed to create {}", sentinel_home.display()))?;
    init_tracing(
        &args
            .log_file
            .clone()
            .unwrap_or_else(|| sentinel_home.join("sentinel.log")),
    )?;

    let socket_path = args
        .socket
        .clone()
        .unwrap_or_else(|| sentinel_home.join("sentinel.sock"));
    if socket_path.exists() {
        if std::os::unix::net::UnixStream::connect(&socket_path).is_ok() {
            anyhow::bail!(
                "another Sentinel daemon is already running on {} (stop it with `sentinel stop`)",
                socket_path.display()
            );
        }
        let _ = std::fs::remove_file(&socket_path);
    }

    let auth_token = match (&args.token, args.listen, args.no_auth) {
        (Some(t), _, _) => Some(t.clone()),
        (None, Some(_), false) => Some(uuid::Uuid::new_v4().to_string()),
        _ => None,
    };

    let db_path = sentinel_home.join("sentinel.db");
    let store = Store::open(&db_path)?;
    info!(
        db = %db_path.display(),
        schema_version = store.schema_version().unwrap_or(0),
        "opened Sentinel SQLite database"
    );

    let cfg_path = sentinel_home.join("config.json");
    let (initial_cfg, initial_cfg_err) = match load_or_create_config(&cfg_path) {
        Ok(c) => (c, None),
        Err(e) => {
            warn!(%e, "invalid config.json, starting with defaults");
            (SentinelConfig::default(), Some(e.to_string()))
        }
    };
    let config = Arc::new(RwLock::new(initial_cfg));
    let config_error = Arc::new(RwLock::new(initial_cfg_err));

    let pid_path = sentinel_home.join("sentinel.pid");
    let _ = std::fs::write(&pid_path, std::process::id().to_string());
    if let Err(err) = sentinel_core::bun_runtime::ensure_runtime_files(&sentinel_home) {
        warn!(%err, "failed materializing Bun runtime files");
    }

    let started_at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);

    let (events_tx, _) = broadcast::channel::<DaemonEvent>(1024);
    let (shutdown_tx, mut shutdown_rx) = mpsc::unbounded_channel::<()>();

    let agents = Arc::new(AcpRuntimeManager::new(
        store.clone(),
        Arc::clone(&config),
        events_tx.clone(),
    ));
    let catalogs = Arc::new(catalog::AgentCatalogs::new(
        store.clone(),
        Arc::clone(&config),
        events_tx.clone(),
        agents.clone(),
        !args.no_pollers,
        catalog::installed_acp_agents,
    ));
    // Opening an app also refreshes stale catalogs; this covers a daemon started with none open.
    {
        let catalogs = Arc::clone(&catalogs);
        tokio::spawn(async move { catalogs.refresh_stale().await });
    }
    let rooms = Arc::new(RoomManager::new(
        sentinel_home.clone(),
        store.clone(),
        agents.clone(),
        events_tx.clone(),
    ));
    rooms.spawn_event_listener();
    let _ = rooms.sync_bot_files(SyncBotFilesRequest {
        cwd: None,
        overwrite_existing: false,
    });
    let terminals = Arc::new(EmbeddedGhosttyBackend::new(events_tx.clone()));
    let multiplexers = Arc::new(MultiplexerRegistry::default_registry());
    let remotes = Arc::new(RemoteHostManager::new(Arc::clone(&config)));
    let push = WebPushService::new(&sentinel_home, store.clone());
    push.spawn_event_forwarder(&events_tx);
    let focus = Arc::new(FocusTracker::default());
    notify::spawn_os_forwarder(
        &events_tx,
        Arc::clone(&config),
        Arc::clone(&focus),
        Arc::new(SystemNotifier),
    );
    let engine = Arc::new(SentinelEngine::new(
        sentinel_home.clone(),
        store,
        Arc::clone(&config),
        Arc::clone(&config_error),
        agents.clone(),
        events_tx.clone(),
    ));

    if !args.no_pollers {
        engine.spawn_background_loops();
    }

    if let Some(ref dir) = args.static_dir {
        info!(static_dir = %dir.display(), "serving static SPA bundle alongside API/WS");
    }

    let state = AppState {
        version: env!("CARGO_PKG_VERSION").to_string(),
        pid: std::process::id(),
        started_at_ms,
        sentinel_home: sentinel_home.display().to_string(),
        auth_token: auth_token.clone(),
        static_dir: args.static_dir,
        agents,
        catalogs,
        rooms,
        terminals,
        multiplexers,
        remotes: Arc::clone(&remotes),
        push,
        engine,
        events: events_tx,
        focus,
        shutdown_tx,
    };

    // The socket is 0600, so file permissions are its auth; the CLI sends no token.
    let uds_router = build_router(AppState {
        auth_token: None,
        ..state.clone()
    });
    let uds_listener = UnixListener::bind(&socket_path)
        .with_context(|| format!("failed to bind Unix socket {}", socket_path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&socket_path, std::fs::Permissions::from_mode(0o600));
    }
    info!(socket = %socket_path.display(), "sentinel-daemon listening on Unix socket");

    let uds_handle = tokio::spawn(async move {
        if let Err(err) = axum::serve(uds_listener, uds_router).await {
            tracing::error!(%err, "Unix socket server exited");
        }
    });

    let conn_path = sentinel_home.join("daemon-connection.json");
    let _ = std::fs::remove_file(&conn_path);
    let tcp_handle = if let Some(addr) = args.listen {
        if !addr.ip().is_loopback() {
            anyhow::bail!("refusing to bind non-loopback address {addr}; bind 127.0.0.1 only");
        }
        let tcp_router = build_router(state);
        let tcp_listener = TcpListener::bind(addr)
            .await
            .with_context(|| format!("failed to bind TCP {addr}"))?;
        let bound = tcp_listener.local_addr().unwrap_or(addr);
        info!(addr = %bound, "sentinel-daemon listening on loopback HTTP/WS");
        let conn = serde_json::json!({
            "url": format!("http://{bound}"),
            "token": auth_token,
            "pid": std::process::id(),
        });
        if let Err(err) = write_private_file(&conn_path, &conn.to_string()) {
            warn!(%err, path = %conn_path.display(), "failed to write daemon-connection.json");
        }
        Some(tokio::spawn(async move {
            if let Err(err) = axum::serve(tcp_listener, tcp_router).await {
                tracing::error!(%err, "TCP server exited");
            }
        }))
    } else {
        None
    };

    tokio::select! {
        () = shutdown_signal() => {},
        _ = shutdown_rx.recv() => {},
    }
    info!("shutting down sentinel-daemon");

    remotes.shutdown_all().await;
    uds_handle.abort();
    if let Some(h) = tcp_handle {
        h.abort();
    }
    let _ = std::fs::remove_file(&socket_path);
    let _ = std::fs::remove_file(&pid_path);
    let _ = std::fs::remove_file(&conn_path);
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        () = ctrl_c => {},
        () = terminate => {},
    }
}
