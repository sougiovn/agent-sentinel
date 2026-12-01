//! Notifications: the `Notification` event every UI gets, and the OS notification the daemon
//! sends itself (as the desktop app on macOS, `notify-send` on Linux) unless a UI window is
//! focused, in which case that UI's toast is enough.

use std::collections::HashSet;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use sentinel_core::config::{NotificationsConfig, SentinelConfig};
use sentinel_protocol::DaemonEvent;
use tokio::sync::{RwLock, broadcast};

/// Broadcasts a notification to connected UIs (which toast it) and to the OS forwarder
/// ([`spawn_os_forwarder`]) and Web Push. `link` is the in-app route it opens, see [`session_route`].
pub fn emit_notification(
    events: &broadcast::Sender<DaemonEvent>,
    event_key: &str,
    title: impl Into<String>,
    body: impl Into<String>,
    session_id: Option<String>,
    link: Option<String>,
) {
    let _ = events.send(DaemonEvent::Notification {
        event: event_key.to_string(),
        title: title.into(),
        body: body.into(),
        session_id,
        url: None,
        link,
    });
}

pub fn session_route(session_id: &str) -> String {
    format!("session/{}", encode_segment(session_id))
}

pub fn room_route(room_id: &str) -> String {
    format!("room/{}", encode_segment(room_id))
}

/// `session/abc` → `sentinel://session/abc`, the URL the desktop app registers.
pub fn app_link(route: &str) -> String {
    format!("sentinel://{}", route.trim_start_matches(['#', '/']))
}

/// Percent-encodes everything but RFC 3986 unreserved characters, like `encodeURIComponent`.
fn encode_segment(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Which UI connections currently report a focused window (`client_state` on `/ws`).
#[derive(Default)]
pub struct FocusTracker {
    next_id: AtomicU64,
    focused: Mutex<HashSet<u64>>,
}

impl FocusTracker {
    /// One per `/ws` connection; dropping it (the connection closed) forgets its state.
    pub fn connect(self: &Arc<Self>) -> ClientFocus {
        ClientFocus {
            id: self.next_id.fetch_add(1, Ordering::Relaxed),
            tracker: Arc::clone(self),
        }
    }

    pub fn any_focused(&self) -> bool {
        !self.focused.lock().unwrap().is_empty()
    }
}

pub struct ClientFocus {
    id: u64,
    tracker: Arc<FocusTracker>,
}

impl ClientFocus {
    pub fn set_focused(&self, focused: bool) {
        let mut set = self.tracker.focused.lock().unwrap();
        if focused {
            set.insert(self.id);
        } else {
            set.remove(&self.id);
        }
    }
}

impl Drop for ClientFocus {
    fn drop(&mut self) {
        self.set_focused(false);
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OsNotification {
    pub title: String,
    pub body: String,
    /// `sentinel://…`, opened when the notification is clicked.
    pub link: Option<String>,
}

/// Delivers OS notifications. Must not block: the forwarder calls it from its event loop.
pub trait OsNotifier: Send + Sync {
    fn send(&self, method: NotificationMethod, notification: OsNotification);
}

/// How OS notifications go out on macOS (`notifications.method`); Linux always uses `notify-send`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NotificationMethod {
    /// As the desktop app, falling back to `osascript` when the app isn't registered with
    /// LaunchServices.
    Auto,
    Osascript,
}

/// Older configs may say `terminal-notifier`, which is no longer used; it, and any other unknown
/// value, means `auto`, so they keep loading.
fn resolved_method(cfg: &NotificationsConfig) -> NotificationMethod {
    match cfg.method.trim() {
        "osascript" => NotificationMethod::Osascript,
        _ => NotificationMethod::Auto,
    }
}

fn should_send(cfg: &NotificationsConfig, event_key: &str, any_focused: bool) -> bool {
    cfg.enabled && cfg.events.get(event_key).copied().unwrap_or(true) && !any_focused
}

/// Sends an OS notification for every `Notification` event that `notifications` allows, while no
/// UI window is focused. Reads the config per event, so settings apply without a restart.
pub fn spawn_os_forwarder(
    events: &broadcast::Sender<DaemonEvent>,
    config: Arc<RwLock<SentinelConfig>>,
    focus: Arc<FocusTracker>,
    notifier: Arc<dyn OsNotifier>,
) -> tokio::task::JoinHandle<()> {
    let mut rx = events.subscribe();
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(event) => forward(&config, &focus, notifier.as_ref(), event).await,
                Err(broadcast::error::RecvError::Lagged(_)) => {}
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    })
}

async fn forward(
    config: &RwLock<SentinelConfig>,
    focus: &FocusTracker,
    notifier: &dyn OsNotifier,
    event: DaemonEvent,
) {
    let DaemonEvent::Notification {
        event,
        title,
        body,
        link,
        ..
    } = event
    else {
        return;
    };
    let cfg = config.read().await.notifications.clone();
    if should_send(&cfg, &event, focus.any_focused()) {
        notifier.send(
            resolved_method(&cfg),
            OsNotification {
                title,
                body,
                link: link.as_deref().map(app_link),
            },
        );
    }
}

/// The real sender: the app identity on macOS (falling back to `osascript`), `notify-send` on
/// Linux, nothing elsewhere.
pub struct SystemNotifier;

impl OsNotifier for SystemNotifier {
    fn send(&self, method: NotificationMethod, notification: OsNotification) {
        #[cfg(target_os = "macos")]
        macos::send(method, notification);

        #[cfg(target_os = "linux")]
        {
            let _ = method;
            tokio::spawn(async move {
                if crate::diagnostics::which_bin("notify-send").is_some() {
                    let _ = tokio::process::Command::new("notify-send")
                        .args([&notification.title, &notification.body])
                        .output()
                        .await;
                }
            });
        }

        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        let _ = (method, notification);
    }
}

#[cfg(target_os = "macos")]
pub use macos::pump_main_run_loop;

#[cfg(target_os = "macos")]
mod macos {
    use std::sync::OnceLock;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::time::Duration;

    use mac_notification_sys::{Notification, NotificationResponse};

    use super::{NotificationMethod, OsNotification};

    /// The desktop app's identifier (`crates/desktop/tauri.conf.json`). Notifications sent under
    /// it carry the app's name and icon, and macOS opens the app when one is clicked.
    const APP_BUNDLE_ID: &str = "dev.sentinel.agent";
    /// Overrides [`APP_BUNDLE_ID`], e.g. for a dev build with another identifier.
    const APP_BUNDLE_ID_ENV: &str = "SENTINEL_APP_BUNDLE_ID";

    /// A notification that waits for a click holds a thread until it is clicked or cleared from
    /// Notification Center, which can be days. Beyond this many, new ones are sent without
    /// waiting: they still open the app when clicked (macOS does that for the sender), just not
    /// the item.
    const MAX_CLICK_WAITERS: usize = 8;
    static CLICK_WAITERS: AtomicUsize = AtomicUsize::new(0);

    /// Whether notifications go out as the app. Decided once: the crate's `set_application` can
    /// only be called once per process.
    fn app_identity() -> bool {
        static APP: OnceLock<bool> = OnceLock::new();
        *APP.get_or_init(|| {
            let bundle_id = std::env::var(APP_BUNDLE_ID_ENV)
                .ok()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| APP_BUNDLE_ID.to_string());
            match mac_notification_sys::set_application(&bundle_id) {
                Ok(()) => true,
                Err(err) => {
                    tracing::warn!(
                        %bundle_id,
                        error = %err,
                        "can't send notifications as the Sentinel app (is Agent Sentinel.app installed and opened once?); using osascript"
                    );
                    false
                }
            }
        })
    }

    pub fn send(method: NotificationMethod, n: OsNotification) {
        if method == NotificationMethod::Osascript || !app_identity() {
            tokio::spawn(osascript(n));
            return;
        }
        let wait = n.link.is_some() && reserve_waiter();
        let spawned = std::thread::Builder::new()
            .name("sentinel-notify".into())
            .spawn(move || {
                let response = Notification::new()
                    .title(&n.title)
                    .message(&n.body)
                    .wait_for_click(wait)
                    .send();
                if wait {
                    CLICK_WAITERS.fetch_sub(1, Ordering::AcqRel);
                }
                match response {
                    Ok(NotificationResponse::Click) => {
                        if let Some(link) = n.link.as_deref() {
                            // `open` launches the app, or focuses it, and hands it the link.
                            let _ = std::process::Command::new("/usr/bin/open").arg(link).status();
                        }
                    }
                    Ok(_) => {}
                    Err(err) => tracing::debug!(error = %err, "OS notification failed"),
                }
            });
        if spawned.is_err() && wait {
            CLICK_WAITERS.fetch_sub(1, Ordering::AcqRel);
        }
    }

    fn reserve_waiter() -> bool {
        CLICK_WAITERS
            .try_update(Ordering::AcqRel, Ordering::Acquire, |n| {
                (n < MAX_CLICK_WAITERS).then_some(n + 1)
            })
            .is_ok()
    }

    /// Shown as Script Editor; macOS drops them until Script Editor may notify.
    async fn osascript(n: OsNotification) {
        let esc = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
        let script = format!(
            "display notification \"{}\" with title \"{}\"",
            esc(&n.body),
            esc(&n.title)
        );
        let _ = tokio::process::Command::new("osascript")
            .args(["-e", &script])
            .output()
            .await;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        static kCFRunLoopDefaultMode: *const std::ffi::c_void;
        fn CFRunLoopRunInMode(
            mode: *const std::ffi::c_void,
            seconds: f64,
            return_after_source_handled: u8,
        ) -> i32;
    }

    /// Notification Center delivers clicks (and the crate's dismiss polling runs) on the main
    /// run loop, so the daemon's main thread runs it while tokio runs elsewhere. Returns once
    /// `done` is set.
    pub fn pump_main_run_loop(done: &AtomicBool) {
        const RUN_FINISHED: i32 = 1;
        while !done.load(Ordering::Acquire) {
            // Returns at once while nothing is attached to the run loop (no notification yet).
            let result = unsafe { CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.25, 0) };
            if result == RUN_FINISHED {
                std::thread::sleep(Duration::from_millis(250));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[derive(Default)]
    struct Recorder(Mutex<Vec<(NotificationMethod, OsNotification)>>);

    impl OsNotifier for Recorder {
        fn send(&self, method: NotificationMethod, notification: OsNotification) {
            self.0.lock().unwrap().push((method, notification));
        }
    }

    impl Recorder {
        fn take(&self) -> Vec<(NotificationMethod, OsNotification)> {
            std::mem::take(&mut *self.0.lock().unwrap())
        }
    }

    #[derive(Default)]
    struct Harness {
        config: RwLock<SentinelConfig>,
        focus: Arc<FocusTracker>,
        sent: Recorder,
    }

    impl Harness {
        async fn emit(&self, event: &str, title: &str) {
            let ev = DaemonEvent::Notification {
                event: event.into(),
                title: title.into(),
                body: "body".into(),
                session_id: None,
                url: None,
                link: None,
            };
            forward(&self.config, &self.focus, &self.sent, ev).await;
        }

        fn sent_titles(&self) -> Vec<String> {
            self.sent.take().into_iter().map(|(_, n)| n.title).collect()
        }
    }

    #[test]
    fn routes_and_links() {
        assert_eq!(session_route("abc-1"), "session/abc-1");
        assert_eq!(room_route("r 1/x"), "room/r%201%2Fx");
        assert_eq!(app_link("session/abc"), "sentinel://session/abc");
        assert_eq!(app_link("#/prs/o%2Fr%231"), "sentinel://prs/o%2Fr%231");
        assert_eq!(encode_segment("PROJ-12_a.b~"), "PROJ-12_a.b~");
        assert_eq!(encode_segment("é"), "%C3%A9");
    }

    #[test]
    fn method_values_stay_compatible() {
        let method = |raw: &str| {
            let cfg = sentinel_core::config::parse_config(&format!(
                r#"{{"notifications":{{"method":"{raw}"}}}}"#
            ))
            .expect("old method values still load");
            resolved_method(&cfg.notifications)
        };
        assert_eq!(method("auto"), NotificationMethod::Auto);
        assert_eq!(method("osascript"), NotificationMethod::Osascript);
        assert_eq!(method(" osascript "), NotificationMethod::Osascript);
        assert_eq!(method("terminal-notifier"), NotificationMethod::Auto);
        assert_eq!(method("something-else"), NotificationMethod::Auto);
    }

    #[test]
    fn config_gates_os_notifications() {
        let mut cfg = NotificationsConfig::default();
        assert!(should_send(&cfg, "turnFinished", false));
        assert!(!should_send(&cfg, "turnFinished", true));
        cfg.events.insert("turnFinished".into(), false);
        assert!(!should_send(&cfg, "turnFinished", false));
        assert!(should_send(&cfg, "approvalNeeded", false));
        cfg.enabled = false;
        assert!(!should_send(&cfg, "approvalNeeded", false));
    }

    #[tokio::test]
    async fn forwarder_sends_emitted_notifications_with_the_app_link() {
        let (events, _) = broadcast::channel(16);
        let sent = Arc::new(Recorder::default());
        spawn_os_forwarder(
            &events,
            Arc::new(RwLock::new(SentinelConfig::default())),
            Arc::new(FocusTracker::default()),
            sent.clone(),
        );
        let _ = events.send(DaemonEvent::PrsChanged);
        emit_notification(
            &events,
            "turnFinished",
            "done",
            "body",
            Some("s1".into()),
            Some(session_route("s1")),
        );
        for _ in 0..400 {
            if !sent.0.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(
            sent.take(),
            vec![(
                NotificationMethod::Auto,
                OsNotification {
                    title: "done".into(),
                    body: "body".into(),
                    link: Some("sentinel://session/s1".into()),
                }
            )]
        );
    }

    #[tokio::test]
    async fn focused_client_suppresses_until_it_blurs_or_disconnects() {
        let h = Harness::default();
        let a = h.focus.connect();
        let b = h.focus.connect();

        a.set_focused(true);
        h.emit("turnFinished", "while focused").await;
        assert!(h.sent_titles().is_empty());

        a.set_focused(false);
        h.emit("turnFinished", "after blur").await;
        assert_eq!(h.sent_titles(), vec!["after blur"]);

        a.set_focused(true);
        b.set_focused(true);
        drop(a);
        h.emit("turnFinished", "one still focused").await;
        assert!(h.sent_titles().is_empty());

        drop(b);
        h.emit("turnFinished", "all gone").await;
        assert_eq!(h.sent_titles(), vec!["all gone"]);
    }

    #[tokio::test]
    async fn reads_the_config_per_event() {
        let h = Harness::default();
        h.emit("approvalNeeded", "default").await;
        {
            let mut cfg = h.config.write().await;
            cfg.notifications
                .events
                .insert("approvalNeeded".into(), false);
            cfg.notifications.method = "osascript".into();
        }
        h.emit("approvalNeeded", "switched off").await;
        h.emit("turnFinished", "sent").await;
        let sent = h.sent.take();
        assert_eq!(
            sent.iter()
                .map(|(m, n)| (*m, n.title.as_str()))
                .collect::<Vec<_>>(),
            vec![
                (NotificationMethod::Auto, "default"),
                (NotificationMethod::Osascript, "sent")
            ]
        );
    }
}
