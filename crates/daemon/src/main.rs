mod acp;
mod diagnostics;
mod engine;
mod mux;
mod notify;
mod pty;
mod push;
mod remotes;
mod rooms;
mod server;
mod traits;

use std::net::SocketAddr;
use std::path::PathBuf;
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
use crate::pty::EmbeddedGhosttyBackend;
use crate::push::WebPushService;
use crate::remotes::RemoteHostManager;
use crate::rooms::RoomManager;
use crate::server::{AppState, build_router};

#[derive(Debug, Parser)]
#[command(name = "sentinel-daemon", version, about = "Agent Sentinel v2 daemon")]
struct Args {
    /// Directory for Sentinel state (defaults to $SENTINEL_HOME or ~/.config/sentinel)
    #[arg(long, env = "SENTINEL_HOME")]
    sentinel_home: Option<PathBuf>,

    /// Unix socket path (defaults to <sentinel_home>/sentinel-v2.sock)
    #[arg(long)]
    socket: Option<PathBuf>,

    /// Optional loopback HTTP/WS listen address (e.g. 127.0.0.1:47821) for web/PWA/remote access
    #[arg(long)]
    listen: Option<SocketAddr>,

    /// Optional bearer token required for HTTP/WS requests
    #[arg(long, env = "SENTINEL_DAEMON_TOKEN")]
    token: Option<String>,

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

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "sentinel_daemon=info,tower_http=info".into()),
        )
        .init();

    let args = Args::parse();
    let sentinel_home = args.sentinel_home.unwrap_or_else(default_sentinel_home);
    std::fs::create_dir_all(&sentinel_home)
        .with_context(|| format!("failed to create {}", sentinel_home.display()))?;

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

    let socket_path = args
        .socket
        .unwrap_or_else(|| sentinel_home.join("sentinel-v2.sock"));
    if socket_path.exists() {
        let _ = std::fs::remove_file(&socket_path);
    }

    let pid_path = sentinel_home.join("sentinel-v2.pid");
    let _ = std::fs::write(&pid_path, std::process::id().to_string());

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
        auth_token: args.token,
        static_dir: args.static_dir,
        agents,
        rooms,
        terminals,
        multiplexers,
        remotes: Arc::clone(&remotes),
        push,
        engine,
        events: events_tx,
        shutdown_tx,
    };

    let uds_router = build_router(state.clone());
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

    let tcp_handle = if let Some(addr) = args.listen {
        if !addr.ip().is_loopback() {
            anyhow::bail!("refusing to bind non-loopback address {addr}; bind 127.0.0.1 only");
        }
        let tcp_router = build_router(state);
        let tcp_listener = TcpListener::bind(addr)
            .await
            .with_context(|| format!("failed to bind TCP {addr}"))?;
        info!(%addr, "sentinel-daemon listening on loopback HTTP/WS");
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
