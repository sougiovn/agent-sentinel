use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use tauri::Manager;

#[derive(Debug, Clone, Serialize)]
pub struct DaemonConnectionInfo {
    pub url: String,
    pub ws_url: String,
    pub token: String,
    pub sentinel_home: String,
}

struct DesktopState {
    conn: Mutex<DaemonConnectionInfo>,
}

fn default_sentinel_home() -> PathBuf {
    if let Ok(custom) = std::env::var("SENTINEL_HOME")
        && !custom.is_empty()
    {
        return PathBuf::from(custom);
    }
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    home.join(".config").join("sentinel")
}

fn pick_loopback_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .and_then(|l| l.local_addr())
        .map(|a| a.port())
        .unwrap_or(47821)
}

fn resolve_daemon_binary() -> PathBuf {
    if let Ok(exe) = std::env::current_exe()
        && let Some(dir) = exe.parent()
    {
        let sibling = dir.join("sentinel-daemon");
        if sibling.is_file() {
            return sibling;
        }
    }
    PathBuf::from("sentinel-daemon")
}

/// Ensures `sentinel-daemon` is running detached (`setsid`) so closing the Tauri window
/// never terminates active ACP agents, PTY terminals, or background pollers.
fn ensure_detached_daemon(home: &Path) -> DaemonConnectionInfo {
    let conn_file = home.join("daemon-connection.json");
    if let Ok(raw) = std::fs::read_to_string(&conn_file)
        && let Ok(existing) = serde_json::from_str::<serde_json::Value>(&raw)
        && let (Some(url), Some(token)) = (
            existing.get("url").and_then(|v| v.as_str()),
            existing.get("token").and_then(|v| v.as_str()),
        )
        && let Some(addr) = url.strip_prefix("http://")
        && std::net::TcpStream::connect_timeout(
            &addr.parse().unwrap_or_else(|_| "127.0.0.1:47821".parse().unwrap()),
            Duration::from_millis(250),
        )
        .is_ok()
    {
        return DaemonConnectionInfo {
            url: url.to_string(),
            ws_url: url.replacen("http://", "ws://", 1),
            token: token.to_string(),
            sentinel_home: home.display().to_string(),
        };
    }

    let _ = std::fs::create_dir_all(home);
    let port = pick_loopback_port();
    let token = uuid::Uuid::new_v4().to_string();
    let addr = format!("127.0.0.1:{port}");
    let url = format!("http://{addr}");
    let daemon_bin = resolve_daemon_binary();

    let mut cmd = Command::new(&daemon_bin);
    cmd.args([
        "--sentinel-home",
        &home.display().to_string(),
        "--listen",
        &addr,
        "--token",
        &token,
    ])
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

    let _ = cmd.spawn();

    let _ = std::fs::write(
        &conn_file,
        serde_json::json!({ "url": url, "token": token }).to_string(),
    );

    DaemonConnectionInfo {
        ws_url: format!("ws://{addr}"),
        url,
        token,
        sentinel_home: home.display().to_string(),
    }
}

#[cfg(unix)]
unsafe extern "C" {
    #[link_name = "setsid"]
    fn libc_setsid() -> i32;
}

#[tauri::command]
fn daemon_connection(state: tauri::State<'_, DesktopState>) -> DaemonConnectionInfo {
    state.conn.lock().unwrap().clone()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let home = default_sentinel_home();
    let conn = ensure_detached_daemon(&home);

    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .manage(DesktopState {
            conn: Mutex::new(conn),
        })
        .invoke_handler(tauri::generate_handler![daemon_connection])
        .setup(|app| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_title("Agent Sentinel");
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Agent Sentinel desktop");
}
