use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use p256::SecretKey;
use p256::elliptic_curve::sec1::ToEncodedPoint;
use rand_core::OsRng;
use sad_web_push::{
    ContentEncoding, HyperWebPushClient, SubscriptionInfo, VapidSignatureBuilder, WebPushClient,
    WebPushError, WebPushMessageBuilder,
};
use sentinel_core::db::Store;
use sentinel_protocol::{
    DaemonEvent, PushSubscribeRequest, PushTestResult, PushVapidInfo,
};
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;
use tracing::{info, warn};

#[derive(Debug, Clone, Serialize, Deserialize)]
struct VapidKeysFile {
    private_key_b64: String,
    public_key_b64: String,
    #[serde(default = "default_subject")]
    subject: String,
}

/// Apple rejects a VAPID `sub` that isn't a URL or a reachable `mailto:`; the project URL is
/// valid everywhere and identifies the application server.
const DEFAULT_SUBJECT: &str = "https://github.com/sougiovn/agent-sentinel";

/// The old default, which Apple rejects with `BadJwtToken` because of the `localhost` domain.
const LEGACY_DEFAULT_SUBJECT: &str = "mailto:sentinel@localhost";

fn default_subject() -> String {
    DEFAULT_SUBJECT.to_string()
}

fn write_vapid_file(path: &Path, keys: &VapidKeysFile) -> Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let body = serde_json::to_string_pretty(keys)?;
    std::fs::write(path, body)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// The page a tapped push opens, and the session id `sw.js` hands the app. The service worker
/// prefers the session id, so it is dropped when the in-app link names something else (a room).
fn push_target(
    session_id: Option<String>,
    url: Option<String>,
    link: Option<String>,
) -> (Option<String>, Option<String>) {
    match link {
        Some(link) => (Some(format!("#/{link}")), None),
        None => (
            session_id.as_deref().map(|id| format!("#/session/{id}")).or(url),
            session_id,
        ),
    }
}

#[derive(Debug, PartialEq)]
struct PushContent {
    title: String,
    body: String,
    tag: String,
    target: Option<String>,
    session_id: Option<String>,
}

/// The one event that becomes a push. An approval already arrives as an `approvalNeeded`
/// Notification, so `ApprovalRequested` must not produce a second push for the same phone.
fn push_content(event: DaemonEvent) -> Option<PushContent> {
    match event {
        DaemonEvent::Notification {
            event,
            title,
            body,
            session_id,
            url,
            link,
        } => {
            let (target, session_id) = push_target(session_id, url, link);
            Some(PushContent {
                title,
                body,
                tag: format!("sentinel:{event}"),
                target,
                session_id,
            })
        }
        _ => None,
    }
}

fn load_or_create_vapid(path: &Path) -> Result<VapidKeysFile> {
    if path.is_file() {
        let raw = std::fs::read_to_string(path)
            .with_context(|| format!("failed reading {}", path.display()))?;
        let mut parsed: VapidKeysFile = serde_json::from_str(&raw)
            .with_context(|| format!("invalid JSON in {}", path.display()))?;
        if !parsed.private_key_b64.is_empty() && !parsed.public_key_b64.is_empty() {
            if parsed.subject.trim().is_empty()
                || parsed.subject.eq_ignore_ascii_case(LEGACY_DEFAULT_SUBJECT)
            {
                parsed.subject = default_subject();
                if let Err(err) = write_vapid_file(path, &parsed) {
                    warn!(%err, path = %path.display(), "could not persist the corrected VAPID subject");
                } else {
                    info!(
                        path = %path.display(),
                        subject = %parsed.subject,
                        "replaced the legacy VAPID subject"
                    );
                }
            }
            return Ok(parsed);
        }
    }

    let secret = SecretKey::random(&mut OsRng);
    let priv_bytes = secret.to_bytes();
    let pub_point = secret.public_key().to_encoded_point(false);
    let keys = VapidKeysFile {
        private_key_b64: URL_SAFE_NO_PAD.encode(priv_bytes.as_slice()),
        public_key_b64: URL_SAFE_NO_PAD.encode(pub_point.as_bytes()),
        subject: default_subject(),
    };

    write_vapid_file(path, &keys)?;
    info!(path = %path.display(), "generated new VAPID keypair for Web Push");
    Ok(keys)
}

#[derive(Clone)]
pub struct WebPushService {
    store: Store,
    keys: Option<VapidKeysFile>,
    client: Option<HyperWebPushClient>,
}

impl WebPushService {
    pub fn new(sentinel_home: &Path, store: Store) -> Self {
        let vapid_path: PathBuf = sentinel_home.join("vapid.json");
        let keys = match load_or_create_vapid(&vapid_path) {
            Ok(k) => Some(k),
            Err(err) => {
                warn!(%err, "Web Push disabled: failed initializing VAPID keys");
                None
            }
        };
        let client = if keys.is_some() {
            match HyperWebPushClient::new() {
                Ok(c) => Some(c),
                Err(err) => {
                    warn!(%err, "Web Push disabled: failed initializing HTTP client");
                    None
                }
            }
        } else {
            None
        };
        Self {
            store,
            keys,
            client,
        }
    }

    pub fn vapid_info(&self) -> PushVapidInfo {
        let subscription_count = self.store.count_push_subscriptions().unwrap_or(0);
        match &self.keys {
            Some(k) if self.client.is_some() => PushVapidInfo {
                enabled: true,
                public_key: k.public_key_b64.clone(),
                subscription_count,
            },
            _ => PushVapidInfo {
                enabled: false,
                public_key: String::new(),
                subscription_count,
            },
        }
    }

    pub fn subscribe(&self, req: PushSubscribeRequest) -> Result<usize> {
        if req.endpoint.trim().is_empty()
            || req.p256dh.trim().is_empty()
            || req.auth.trim().is_empty()
        {
            anyhow::bail!("endpoint, p256dh, and auth are required");
        }
        self.store.upsert_push_subscription(
            req.endpoint.trim(),
            req.p256dh.trim(),
            req.auth.trim(),
            req.label.as_deref(),
            now_ms(),
        )?;
        Ok(self.store.count_push_subscriptions().unwrap_or(0))
    }

    pub fn unsubscribe(&self, endpoint: &str) -> Result<bool> {
        self.store.delete_push_subscription(endpoint.trim())
    }

    /// Spawns a background task forwarding important daemon events to subscribed PWA devices.
    pub fn spawn_event_forwarder(&self, events: &broadcast::Sender<DaemonEvent>) {
        if self.keys.is_none() || self.client.is_none() {
            return;
        }
        let mut rx = events.subscribe();
        let this = self.clone();
        tokio::spawn(async move {
            loop {
                match rx.recv().await {
                    Ok(event) => {
                        if let Some(push) = push_content(event) {
                            let _ = this
                                .send_to_all(
                                    &push.title,
                                    &push.body,
                                    &push.tag,
                                    push.target.as_deref(),
                                    push.session_id.as_deref(),
                                )
                                .await;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        });
    }

    pub async fn send_to_all(
        &self,
        title: &str,
        body: &str,
        tag: &str,
        url: Option<&str>,
        session_id: Option<&str>,
    ) -> PushTestResult {
        let (Some(keys), Some(client)) = (&self.keys, &self.client) else {
            return PushTestResult {
                sent: 0,
                failed: 0,
                pruned: 0,
            };
        };

        let subs = match self.store.list_push_subscriptions() {
            Ok(s) => s,
            Err(err) => {
                warn!(%err, "failed listing push subscriptions");
                return PushTestResult {
                    sent: 0,
                    failed: 0,
                    pruned: 0,
                };
            }
        };
        if subs.is_empty() {
            return PushTestResult {
                sent: 0,
                failed: 0,
                pruned: 0,
            };
        }

        let payload_json = serde_json::json!({
            "title": title,
            "body": body,
            "tag": tag,
            "url": url,
            "session_id": session_id,
            "ts": now_ms(),
        })
        .to_string();

        let mut sent = 0usize;
        let mut failed = 0usize;
        let mut pruned = 0usize;

        for sub in subs {
            let sub_info = SubscriptionInfo::new(&sub.endpoint, &sub.p256dh, &sub.auth);
            let sig = match VapidSignatureBuilder::from_base64(&keys.private_key_b64, &sub_info)
                .and_then(|mut b| {
                    b.add_claim("sub", keys.subject.as_str());
                    b.build()
                }) {
                Ok(s) => s,
                Err(err) => {
                    warn!(%err, endpoint = %sub.endpoint, "failed building VAPID signature");
                    failed += 1;
                    continue;
                }
            };

            let mut msg_builder = WebPushMessageBuilder::new(&sub_info);
            msg_builder.set_payload(ContentEncoding::Aes128Gcm, payload_json.as_bytes());
            msg_builder.set_vapid_signature(sig);
            msg_builder.set_ttl(3600);

            let message = match msg_builder.build() {
                Ok(m) => m,
                Err(err) => {
                    warn!(%err, endpoint = %sub.endpoint, "failed encrypting Web Push payload");
                    failed += 1;
                    continue;
                }
            };

            match client.send(message).await {
                Ok(()) => sent += 1,
                Err(WebPushError::EndpointNotValid(_))
                | Err(WebPushError::EndpointNotFound(_)) => {
                    let _ = self.store.delete_push_subscription(&sub.endpoint);
                    pruned += 1;
                }
                Err(err) => {
                    warn!(%err, endpoint = %sub.endpoint, "Web Push delivery failed");
                    failed += 1;
                }
            }
        }

        PushTestResult {
            sent,
            failed,
            pruned,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{
        DEFAULT_SUBJECT, LEGACY_DEFAULT_SUBJECT, VapidKeysFile, load_or_create_vapid, push_content,
        push_target,
    };
    use sentinel_protocol::{DaemonEvent, PendingApproval};

    #[test]
    fn link_wins_over_the_session() {
        let s = |v: &str| Some(v.to_string());
        assert_eq!(
            push_target(s("s1"), None, s("room/r1")),
            (s("#/room/r1"), None)
        );
        assert_eq!(push_target(s("s1"), None, None), (s("#/session/s1"), s("s1")));
        assert_eq!(
            push_target(None, s("https://x/pr/1"), None),
            (s("https://x/pr/1"), None)
        );
    }

    #[test]
    fn forwards_notifications_but_not_approval_requests() {
        let notification = DaemonEvent::Notification {
            event: "approvalNeeded".into(),
            title: "Approval needed".into(),
            body: "Run tests".into(),
            session_id: Some("s1".into()),
            url: None,
            link: Some("session/s1".into()),
        };
        let content = push_content(notification).unwrap();
        assert_eq!(content.tag, "sentinel:approvalNeeded");
        assert_eq!(content.target.as_deref(), Some("#/session/s1"));
        assert_eq!(content.session_id, None);

        let approval = DaemonEvent::ApprovalRequested {
            approval: PendingApproval {
                request_id: "r1".into(),
                session_id: "s1".into(),
                tool_call_id: "t1".into(),
                title: "Run tests".into(),
                raw_input: None,
                options: vec![],
                created_at_ms: 1,
            },
        };
        assert!(push_content(approval).is_none());
    }

    #[test]
    fn replaces_the_legacy_localhost_vapid_subject() {
        let dir = std::env::temp_dir().join(format!("sentinel-vapid-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("vapid.json");

        let keys = load_or_create_vapid(&path).unwrap();
        assert_eq!(keys.subject, DEFAULT_SUBJECT);

        let mut file: VapidKeysFile =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        file.subject = LEGACY_DEFAULT_SUBJECT.to_string();
        std::fs::write(&path, serde_json::to_string_pretty(&file).unwrap()).unwrap();

        let loaded = load_or_create_vapid(&path).unwrap();
        assert_eq!(loaded.subject, DEFAULT_SUBJECT);
        let on_disk: VapidKeysFile =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(on_disk.subject, DEFAULT_SUBJECT);
        assert_eq!(on_disk.private_key_b64, file.private_key_b64);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }

        // A subject the operator chose is kept.
        file.subject = "mailto:ops@example.com".into();
        std::fs::write(&path, serde_json::to_string_pretty(&file).unwrap()).unwrap();
        assert_eq!(
            load_or_create_vapid(&path).unwrap().subject,
            "mailto:ops@example.com"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
