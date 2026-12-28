mod acp;
mod agent_skills;
mod artifacts;
mod catalog;
mod diagnostics;
mod engine;
mod mux;
mod notify;
mod plugins;
mod projects;
mod pty;
mod push;
mod remotes;
mod rooms;
mod scripting;
mod server;
mod todos;
mod tool_images;
mod traits;

#[cfg(test)]
mod ws2_tests;

use std::io::IsTerminal;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result};
use clap::Parser;
use leash_core::config::{LeashConfig, load_or_create_config};
use leash_core::db::Store;
use leash_protocol::{DaemonEvent, SyncBotFilesRequest};
use tokio::net::{TcpListener, UnixListener};
use tokio::sync::{RwLock, broadcast, mpsc};
use tracing::{info, warn};

use crate::acp::AcpRuntimeManager;
use crate::engine::LeashEngine;
use crate::mux::MultiplexerRegistry;
use crate::notify::{FocusTracker, SystemNotifier};
use crate::plugins::PluginManager;
use crate::pty::EmbeddedGhosttyBackend;
use crate::push::WebPushService;
use crate::remotes::RemoteHostManager;
use crate::rooms::RoomManager;
use crate::server::{AppState, build_router};

#[derive(Debug, Parser)]
#[command(name = "leash-daemon", version, about = "Leash daemon")]
struct Args {
    /// Directory for Leash state (defaults to $LEASH_HOME or ~/.config/leash)
    #[arg(long, env = "LEASH_HOME")]
    leash_home: Option<PathBuf>,

    /// Unix socket path (defaults to <leash_home>/leash.sock)
    #[arg(long)]
    socket: Option<PathBuf>,

    /// Loopback HTTP/WS listen address for the desktop app, PWA and remote access
    /// (e.g. 127.0.0.1:47821; port 0 picks a free one). Its URL and token are written to
    /// <leash_home>/daemon-connection.json.
    #[arg(long)]
    listen: Option<SocketAddr>,

    /// Bearer token required for HTTP/WS requests. Generated when --listen is set without one.
    #[arg(long, env = "LEASH_DAEMON_TOKEN")]
    token: Option<String>,

    /// Serve HTTP/WS without a token. Only for a reverse proxy that authenticates on its own.
    #[arg(long, conflicts_with = "token")]
    no_auth: bool,

    /// Log file used when stdout is not a terminal (defaults to <leash_home>/leash.log)
    #[arg(long)]
    log_file: Option<PathBuf>,

    /// Optional static directory (e.g. built `apps/pwa-ui/dist`) served as an SPA alongside `/api/*` and `/ws`
    #[arg(long, env = "LEASH_STATIC_DIR")]
    static_dir: Option<PathBuf>,

    /// Disable background PR/Jira/Routines pollers (useful for isolated tests)
    #[arg(long)]
    no_pollers: bool,
}

fn default_leash_home() -> PathBuf {
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    home.join(".config").join("leash")
}

fn has_pwa_index(dir: &Path) -> bool {
    dir.is_dir() && dir.join("index.html").is_file()
}

/// Resolves the PWA static bundle directory: explicit `--static-dir` / `LEASH_STATIC_DIR` wins;
/// otherwise probes bundled locations next to `leash-daemon` (standalone archive, macOS/Linux Tauri
/// `Resources/pwa-ui`, or Cargo workspace `apps/pwa-ui/dist`) and `$LEASH_HOME/pwa`.
fn resolve_static_dir(
    explicit: Option<PathBuf>,
    leash_home: &Path,
    exe_candidates: &[PathBuf],
) -> Option<PathBuf> {
    if let Some(dir) = explicit {
        return Some(dir);
    }
    let mut candidates = Vec::new();
    for exe in exe_candidates {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("pwa-ui"));
            candidates.push(dir.join("../Resources/pwa-ui"));
            candidates.push(dir.join("../lib/Leash/pwa-ui"));
            candidates.push(dir.join("../lib/leash/pwa-ui"));
            candidates.push(dir.join("../share/leash/pwa-ui"));
            candidates.push(dir.join("../../apps/pwa-ui/dist"));
        }
    }
    candidates.push(leash_home.join("pwa"));
    for cand in candidates {
        if has_pwa_index(&cand) {
            return Some(cand.canonicalize().unwrap_or(cand));
        }
    }
    None
}

/// The CLI and the desktop app start the daemon with stdout on /dev/null, so without a
/// file its logs would be lost.
fn init_tracing(log_file: &Path) -> Result<()> {
    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| "leash_daemon=info,tower_http=info".into());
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
            .name("leash-daemon".into())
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
        tracing::error!(error = %format!("{err:#}"), "leash-daemon exited");
    }
    result
}

async fn run(args: Args) -> Result<()> {
    let leash_home = args.leash_home.unwrap_or_else(default_leash_home);
    std::fs::create_dir_all(&leash_home)
        .with_context(|| format!("failed to create {}", leash_home.display()))?;
    init_tracing(
        &args
            .log_file
            .clone()
            .unwrap_or_else(|| leash_home.join("leash.log")),
    )?;

    let socket_path = args
        .socket
        .clone()
        .unwrap_or_else(|| leash_home.join("leash.sock"));
    if socket_path.exists() {
        if std::os::unix::net::UnixStream::connect(&socket_path).is_ok() {
            anyhow::bail!(
                "another Leash daemon is already running on {} (stop it with `leash stop`)",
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

    let db_path = leash_home.join("leash.db");
    let store = Store::open(&db_path)?;
    info!(
        db = %db_path.display(),
        schema_version = store.schema_version().unwrap_or(0),
        "opened Leash SQLite database"
    );

    let cfg_path = leash_home.join("config.json");
    let (initial_cfg, initial_cfg_err) = match load_or_create_config(&cfg_path) {
        Ok(c) => (c, None),
        Err(e) => {
            warn!(%e, "invalid config.json, starting with defaults");
            (LeashConfig::default(), Some(e.to_string()))
        }
    };
    let config = Arc::new(RwLock::new(initial_cfg));
    let config_error = Arc::new(RwLock::new(initial_cfg_err));

    let pid_path = leash_home.join("leash.pid");
    let _ = std::fs::write(&pid_path, std::process::id().to_string());
    if let Err(err) = leash_core::bun_runtime::ensure_runtime_files(&leash_home) {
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
        leash_home.clone(),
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
    let push = WebPushService::new(&leash_home, store.clone());
    push.spawn_event_forwarder(&events_tx);
    let focus = Arc::new(FocusTracker::default());
    notify::spawn_os_forwarder(
        &events_tx,
        Arc::clone(&config),
        Arc::clone(&focus),
        Arc::new(SystemNotifier),
    );
    let engine = Arc::new(LeashEngine::new(
        leash_home.clone(),
        store,
        Arc::clone(&config),
        Arc::clone(&config_error),
        agents.clone(),
        events_tx.clone(),
    ));

    if !args.no_pollers {
        engine.spawn_background_loops();
    }

    let static_dir = resolve_static_dir(
        args.static_dir,
        &leash_home,
        &plugins::current_exe_candidates(),
    );
    if let Some(ref dir) = static_dir {
        info!(static_dir = %dir.display(), "serving static SPA bundle alongside API/WS");
    }

    let plugins = Arc::new(PluginManager::new(
        leash_home.clone(),
        cfg_path.clone(),
        socket_path.clone(),
        static_dir.is_some(),
        Arc::clone(&config),
        events_tx.clone(),
    ));

    // Bind loopback TCP before building the router so artifact URLs can use the real port.
    let tcp_binding = if let Some(addr) = args.listen {
        if !addr.ip().is_loopback() {
            anyhow::bail!("refusing to bind non-loopback address {addr}; bind 127.0.0.1 only");
        }
        let listener = TcpListener::bind(addr)
            .await
            .with_context(|| format!("failed to bind TCP {addr}"))?;
        let bound = listener.local_addr().unwrap_or(addr);
        Some((bound, listener))
    } else {
        None
    };
    let listen_url = tcp_binding
        .as_ref()
        .map(|(bound, _)| format!("http://{bound}"));

    let state = AppState {
        version: env!("CARGO_PKG_VERSION").to_string(),
        pid: std::process::id(),
        started_at_ms,
        leash_home: leash_home.display().to_string(),
        auth_token: auth_token.clone(),
        static_dir,
        listen_url,
        agents,
        catalogs,
        rooms,
        terminals,
        multiplexers,
        remotes: Arc::clone(&remotes),
        plugins: Arc::clone(&plugins),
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
    info!(socket = %socket_path.display(), "leash-daemon listening on Unix socket");

    let uds_handle = tokio::spawn(async move {
        if let Err(err) = axum::serve(uds_listener, uds_router).await {
            tracing::error!(%err, "Unix socket server exited");
        }
    });

    // Autostart enabled sidecar plugins now that `leash.sock` is bound and ready.
    plugins.autostart_if_enabled();

    let conn_path = leash_home.join("daemon-connection.json");
    let _ = std::fs::remove_file(&conn_path);
    let tcp_handle = if let Some((bound, tcp_listener)) = tcp_binding {
        let tcp_router = build_router(state);
        info!(addr = %bound, "leash-daemon listening on loopback HTTP/WS");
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
    info!("shutting down leash-daemon");

    plugins.shutdown().await;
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

#[cfg(test)]
mod static_dir_tests {
    use super::*;

    #[test]
    fn auto_discovers_bundled_or_workspace_pwa_dist() {
        let root = std::env::temp_dir().join(format!("leash-static-{}", uuid::Uuid::new_v4()));
        let home = root.join("home");
        let macos_bin = root.join("Leash.app/Contents/MacOS/leash-daemon");
        let macos_res = root.join("Leash.app/Contents/Resources/pwa-ui");
        std::fs::create_dir_all(macos_bin.parent().unwrap()).unwrap();
        std::fs::create_dir_all(&macos_res).unwrap();
        std::fs::create_dir_all(&home).unwrap();

        // Without index.html, returns None.
        assert!(resolve_static_dir(None, &home, std::slice::from_ref(&macos_bin)).is_none());

        // Home fallback (`$LEASH_HOME/pwa/index.html`) is picked when bundle has none.
        std::fs::create_dir_all(home.join("pwa")).unwrap();
        std::fs::write(home.join("pwa/index.html"), "<!doctype html>").unwrap();
        assert_eq!(
            resolve_static_dir(None, &home, std::slice::from_ref(&macos_bin)).unwrap(),
            home.join("pwa").canonicalize().unwrap()
        );

        // Bundled `Resources/pwa-ui` next to `MacOS/leash-daemon` outranks `$LEASH_HOME/pwa`.
        std::fs::write(macos_res.join("index.html"), "<!doctype html>").unwrap();
        assert_eq!(
            resolve_static_dir(None, &home, std::slice::from_ref(&macos_bin)).unwrap(),
            macos_res.canonicalize().unwrap()
        );

        // Explicit `--static-dir` always wins.
        let explicit = root.join("custom-dist");
        assert_eq!(
            resolve_static_dir(Some(explicit.clone()), &home, std::slice::from_ref(&macos_bin))
                .unwrap(),
            explicit
        );

        let _ = std::fs::remove_dir_all(&root);
    }
}
