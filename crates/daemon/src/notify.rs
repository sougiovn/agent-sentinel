use sentinel_core::config::NotificationsConfig;
use sentinel_protocol::DaemonEvent;
use tokio::process::Command;
use tokio::sync::broadcast;

use crate::diagnostics::which_bin;

/// Emits a structured notification event to connected desktop/web UIs AND optionally fires a
/// native OS notification from the headless daemon (macOS `terminal-notifier`/`osascript`,
/// Linux `notify-send`) when enabled in `config.json`.
pub fn emit_notification(
    cfg: &NotificationsConfig,
    events: &broadcast::Sender<DaemonEvent>,
    event_key: &str,
    title: impl Into<String>,
    body: impl Into<String>,
    session_id: Option<String>,
    url: Option<String>,
) {
    let title = title.into();
    let body = body.into();

    let _ = events.send(DaemonEvent::Notification {
        event: event_key.to_string(),
        title: title.clone(),
        body: body.clone(),
        session_id,
        url: url.clone(),
    });

    if !cfg.enabled {
        return;
    }
    if let Some(&allowed) = cfg.events.get(event_key)
        && !allowed
    {
        return;
    }

    let method = cfg.method.clone();
    tokio::spawn(async move {
        let _ = send_os_notification(&method, &title, &body, url.as_deref()).await;
    });
}

async fn send_os_notification(
    method: &str,
    title: &str,
    body: &str,
    url: Option<&str>,
) -> std::io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        let use_tn = match method {
            "terminal-notifier" => true,
            "osascript" => false,
            _ => which_bin("terminal-notifier").is_some(),
        };
        if use_tn {
            let mut cmd = Command::new("terminal-notifier");
            cmd.args(["-title", title, "-message", body]);
            if let Some(u) = url {
                cmd.args(["-open", u]);
            }
            let _ = cmd.output().await?;
        } else {
            let esc = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
            let script = format!(
                "display notification \"{}\" with title \"{}\"",
                esc(body),
                esc(title)
            );
            let _ = Command::new("osascript").args(["-e", &script]).output().await?;
        }
        return Ok(());
    }

    #[cfg(target_os = "linux")]
    {
        let _ = (method, url);
        if which_bin("notify-send").is_some() {
            let _ = Command::new("notify-send").args([title, body]).output().await;
        }
        return Ok(());
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = (method, title, body, url);
        Ok(())
    }
}
