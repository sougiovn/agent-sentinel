use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::Manager;
use tauri_plugin_deep_link::DeepLinkExt;

#[cfg(target_os = "macos")]
const SABLE_ICON_PNG: &[u8] = include_bytes!("../icons/sable.png");
#[cfg(target_os = "macos")]
const BLACK_AND_TAN_ICON_PNG: &[u8] = include_bytes!("../icons/black-and-tan.png");

#[cfg(target_os = "macos")]
fn set_macos_dock_icon(dark: bool) {
    use objc2::{AnyThread, MainThreadMarker};
    use objc2_app_kit::{NSApplication, NSImage};
    use objc2_foundation::NSData;

    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    let bytes = if dark {
        BLACK_AND_TAN_ICON_PNG
    } else {
        SABLE_ICON_PNG
    };
    let data = NSData::with_bytes(bytes);
    if let Some(image) = NSImage::initWithData(NSImage::alloc(), &data) {
        let ns_app = NSApplication::sharedApplication(mtm);
        unsafe {
            ns_app.setApplicationIconImage(Some(&image));
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn set_macos_dock_icon(_dark: bool) {}

#[derive(Debug, Clone, Serialize)]
pub struct DaemonConnectionInfo {
    pub url: String,
    pub ws_url: String,
    pub token: Option<String>,
    pub leash_home: String,
    /// Set when the app could not reach or start the daemon; the UI shows it instead of
    /// failing every request.
    pub error: Option<String>,
}

struct DesktopState {
    home: PathBuf,
}

fn default_leash_home() -> PathBuf {
    if let Ok(custom) = std::env::var("LEASH_HOME")
        && !custom.is_empty()
    {
        return PathBuf::from(custom);
    }
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    home.join(".config").join("leash")
}

/// An app opened from Finder or the Dock gets launchd's PATH (/usr/bin:/bin:/usr/sbin:/sbin),
/// so the daemon would not find gh, claude, npx, acli or rex. Ask the user's login shell for
/// its PATH, and add the usual install locations in case the shell setup is slow or noisy.
fn user_path() -> String {
    let mut dirs: Vec<String> = Vec::new();
    if let Some(p) = login_shell_path() {
        dirs.extend(p.split(':').filter(|d| !d.is_empty()).map(String::from));
    }
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
        for d in [
            ".local/share/mise/shims",
            ".local/bin",
            ".cargo/bin",
            ".bun/bin",
        ] {
            dirs.push(home.join(d).display().to_string());
        }
    }
    for d in [
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
    ] {
        dirs.push(d.to_string());
    }
    if let Ok(cur) = std::env::var("PATH") {
        dirs.extend(cur.split(':').filter(|d| !d.is_empty()).map(String::from));
    }
    let mut seen = std::collections::HashSet::new();
    dirs.retain(|d| seen.insert(d.clone()));
    dirs.join(":")
}

fn login_shell_path() -> Option<String> {
    const MARKER: &str = "__LEASH_PATH__";
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    // Interactive (-i) so rc files that run `mise activate` or set PATH are read too.
    let mut child = Command::new(shell)
        .args(["-ilc", &format!("printf '\\n{MARKER}%s\\n' \"$PATH\"")])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                return None;
            }
        }
    }
    let out = child.wait_with_output().ok()?;
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .find_map(|l| l.strip_prefix(MARKER).map(String::from))
}

fn find_on_path(bin: &str, path: &str) -> Option<PathBuf> {
    path.split(':')
        .map(|d| Path::new(d).join(bin))
        .find(|c| c.is_file())
}

/// The bundled app ships `leash-daemon` in Contents/MacOS, and `cargo tauri dev` builds it
/// into the same target dir, so look next to our own binary first.
fn resolve_daemon_binary(path: &str) -> PathBuf {
    if let Ok(exe) = std::env::current_exe()
        && let Some(dir) = exe.parent()
    {
        let sibling = dir.join("leash-daemon");
        if sibling.is_file() {
            return sibling;
        }
    }
    find_on_path("leash-daemon", path).unwrap_or_else(|| PathBuf::from("leash-daemon"))
}

fn read_connection_file(home: &Path) -> Option<(String, Option<String>)> {
    let raw = std::fs::read_to_string(home.join("daemon-connection.json")).ok()?;
    let v: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let url = v.get("url")?.as_str()?.to_string();
    let token = v.get("token").and_then(|t| t.as_str()).map(String::from);
    Some((url, token))
}

fn connection(home: &Path, url: String, token: Option<String>) -> DaemonConnectionInfo {
    DaemonConnectionInfo {
        ws_url: url.replacen("http://", "ws://", 1),
        url,
        token,
        leash_home: home.display().to_string(),
        error: None,
    }
}

fn failed(home: &Path, error: String) -> DaemonConnectionInfo {
    DaemonConnectionInfo {
        url: String::new(),
        ws_url: String::new(),
        token: None,
        leash_home: home.display().to_string(),
        error: Some(error),
    }
}

/// The daemon writes the connection file on every start (new port and token), so it is read
/// again on each call rather than cached.
fn live_connection(home: &Path) -> Result<DaemonConnectionInfo, String> {
    if UnixStream::connect(home.join("leash.sock")).is_err() {
        return Err("The Leash daemon is not running.".into());
    }
    match read_connection_file(home) {
        Some((url, token)) => Ok(connection(home, url, token)),
        None => Err(
            "The Leash daemon is running without an HTTP listener. Run `leash restart`."
                .into(),
        ),
    }
}

/// Attaches to the daemon for this LEASH_HOME, or starts one detached (`setsid`) so closing
/// the window never stops agents, terminals or pollers.
fn ensure_daemon(home: &Path) -> DaemonConnectionInfo {
    let socket = home.join("leash.sock");
    if UnixStream::connect(&socket).is_ok() {
        return live_connection(home).unwrap_or_else(|err| failed(home, err));
    }

    let _ = std::fs::create_dir_all(home);
    let path = user_path();
    let daemon_bin = resolve_daemon_binary(&path);

    let mut cmd = Command::new(&daemon_bin);
    cmd.arg("--leash-home")
        .arg(home)
        .args(["--listen", "127.0.0.1:0"])
        .env("PATH", &path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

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

    if let Err(err) = cmd.spawn() {
        return failed(
            home,
            format!("Could not start {}: {err}", daemon_bin.display()),
        );
    }

    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if UnixStream::connect(&socket).is_ok()
            && let Some((url, token)) = read_connection_file(home)
        {
            return connection(home, url, token);
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    failed(
        home,
        format!(
            "The Leash daemon did not start within 10s. See {}.",
            home.join("leash.log").display()
        ),
    )
}

unsafe extern "C" {
    #[link_name = "setsid"]
    fn libc_setsid() -> i32;
}

/// Never starts a daemon: one the user stopped stays stopped until they ask (`start_daemon`).
#[tauri::command]
fn daemon_connection(state: tauri::State<'_, DesktopState>) -> DaemonConnectionInfo {
    live_connection(&state.home).unwrap_or_else(|err| failed(&state.home, err))
}

/// Starting can wait up to 10s for the daemon, so it runs off the main thread.
#[tauri::command]
async fn start_daemon(app: tauri::AppHandle) -> DaemonConnectionInfo {
    let home = app.state::<DesktopState>().home.clone();
    let start_home = home.clone();
    tauri::async_runtime::spawn_blocking(move || ensure_daemon(&start_home))
        .await
        .unwrap_or_else(|err| failed(&home, err.to_string()))
}

/// Syncs the native window chrome and macOS Dock icon with the UI's active theme.
#[tauri::command]
fn set_app_theme(app: tauri::AppHandle, resolved: String, preference: String) {
    let dark = resolved == "black-and-tan";
    let native_theme = match preference.as_str() {
        "system" => None,
        "dark" => Some(tauri::Theme::Dark),
        "light" => Some(tauri::Theme::Light),
        _ => Some(if dark {
            tauri::Theme::Dark
        } else {
            tauri::Theme::Light
        }),
    };
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.set_theme(native_theme);
    }
    let _ = app.run_on_main_thread(move || {
        set_macos_dock_icon(dark);
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let home = default_leash_home();
    // A failure here shows up as "not running" in the UI; its Start button retries and reports it.
    let _ = ensure_daemon(&home);

    tauri::Builder::default()
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(DesktopState { home })
        .invoke_handler(tauri::generate_handler![
            daemon_connection,
            start_daemon,
            set_app_theme
        ])
        .setup(|app| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_title("Leash");
                let dark = matches!(window.theme(), Ok(tauri::Theme::Dark));
                set_macos_dock_icon(dark);
            }
            // A `leash://` link (a clicked notification) brings the window up; the webview
            // navigates to it (`apps/desktop-ui/src/platform.ts`). macOS hands links to the
            // running instance, so no second one starts.
            let handle = app.handle().clone();
            app.deep_link().on_open_url(move |_| {
                if let Some(window) = handle.get_webview_window("main") {
                    let _ = window.unminimize();
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Leash desktop");
}

#[cfg(test)]
mod tests {
    #[test]
    fn csp_allows_wasm_in_script_src() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("valid tauri.conf.json");
        let csp = config["app"]["security"]["csp"]
            .as_str()
            .expect("app.security.csp is set");
        // Tauri adds a script-src directive with hashes for inline scripts (the theme
        // bootstrap in index.html). An explicit script-src overrides default-src, so
        // 'wasm-unsafe-eval' must live there for @wterm/ghostty's WebAssembly module.
        let script_src = csp
            .split(';')
            .map(str::trim)
            .find(|directive| directive.starts_with("script-src "))
            .expect("CSP has an explicit script-src directive");
        assert!(
            script_src
                .split_whitespace()
                .any(|source| source == "'wasm-unsafe-eval'"),
            "script-src must allow 'wasm-unsafe-eval', got: {script_src}"
        );
    }
}
