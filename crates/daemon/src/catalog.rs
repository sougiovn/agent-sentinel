//! Per-agent model/effort catalogs for the UI's pickers, so forms offer valid choices before a
//! session exists. A catalog comes from a daily probe (a throwaway ACP session, see
//! `AcpRuntimeManager::probe`), else from the agent's latest session, else it is empty.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::Result;
use async_trait::async_trait;
use sentinel_core::config::SentinelConfig;
use sentinel_core::db::Store;
use sentinel_protocol::{
    AgentCatalogSource, AgentKind, AgentModelCatalog, DaemonEvent, SessionConfigChoice,
    SessionConfigOptionInfo,
};
use tokio::sync::{Mutex, RwLock, broadcast};
use tracing::{info, warn};

use crate::acp::detect_available_agents;

pub const ALL_AGENTS: [AgentKind; 4] = [
    AgentKind::Claude,
    AgentKind::Codex,
    AgentKind::Agy,
    AgentKind::Opencode,
];

/// A probed catalog is refreshed once it is this old.
pub const PROBE_MAX_AGE_MS: i64 = 24 * 60 * 60 * 1000;
/// After a failed probe, the next try waits this long instead of running on every app open.
pub const PROBE_RETRY_AFTER_FAILURE_MS: i64 = 60 * 60 * 1000;

/// What a probe saw: the options a new session starts with, and the thinking levels offered
/// after switching to each model.
#[derive(Debug, Clone, Default)]
pub struct ProbeResult {
    pub options: Vec<SessionConfigOptionInfo>,
    pub efforts_by_model: BTreeMap<String, Vec<SessionConfigChoice>>,
}

#[async_trait]
pub trait CatalogProber: Send + Sync {
    async fn probe(&self, agent: AgentKind) -> Result<ProbeResult>;
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn find_category<'a>(
    opts: &'a [SessionConfigOptionInfo],
    category: &str,
) -> Option<&'a SessionConfigOptionInfo> {
    opts.iter().find(|o| {
        o.category
            .as_deref()
            .is_some_and(|c| c.eq_ignore_ascii_case(category))
            || o.id.eq_ignore_ascii_case(category)
    })
}

/// Builds a catalog from a session's config options (model and `thought_level` categories).
pub fn catalog_from_options(
    agent: AgentKind,
    options: &[SessionConfigOptionInfo],
    efforts_by_model: BTreeMap<String, Vec<SessionConfigChoice>>,
    source: AgentCatalogSource,
    updated_at_ms: Option<i64>,
) -> AgentModelCatalog {
    let model = find_category(options, "model");
    let effort = find_category(options, "thought_level");
    let mode = find_category(options, "mode");
    AgentModelCatalog {
        agent,
        models: model.map(|m| m.options.clone()).unwrap_or_default(),
        default_model: model.map(|m| m.current_value.clone()),
        efforts_by_model,
        efforts: effort.map(|e| e.options.clone()).unwrap_or_default(),
        default_effort: effort.map(|e| e.current_value.clone()),
        modes: mode.map(|m| m.options.clone()).unwrap_or_default(),
        default_mode: mode.map(|m| m.current_value.clone()),
        source,
        updated_at_ms,
        probing: false,
    }
}

pub fn empty_catalog(agent: AgentKind) -> AgentModelCatalog {
    catalog_from_options(agent, &[], BTreeMap::new(), AgentCatalogSource::None, None)
}

#[derive(Default, Clone, Copy)]
struct ProbeState {
    running: bool,
    last_failure_ms: Option<i64>,
}

/// The agents worth probing: installed and speaking ACP.
pub type InstalledAgents = fn(&SentinelConfig) -> Vec<AgentKind>;

pub fn installed_acp_agents(cfg: &SentinelConfig) -> Vec<AgentKind> {
    detect_available_agents(cfg)
        .into_iter()
        .filter(|a| a.available && a.acp_supported)
        .map(|a| a.agent)
        .collect()
}

pub struct AgentCatalogs {
    store: Store,
    config: Arc<RwLock<SentinelConfig>>,
    events: broadcast::Sender<DaemonEvent>,
    prober: Arc<dyn CatalogProber>,
    /// Off with `--no-pollers`: tests and hand-run daemons never spawn agents to probe.
    probing_enabled: bool,
    installed: InstalledAgents,
    probes: Mutex<HashMap<AgentKind, ProbeState>>,
}

impl AgentCatalogs {
    pub fn new(
        store: Store,
        config: Arc<RwLock<SentinelConfig>>,
        events: broadcast::Sender<DaemonEvent>,
        prober: Arc<dyn CatalogProber>,
        probing_enabled: bool,
        installed: InstalledAgents,
    ) -> Self {
        Self {
            store,
            config,
            events,
            prober,
            probing_enabled,
            installed,
            probes: Mutex::new(HashMap::new()),
        }
    }

    /// Every agent's catalog; starts a probe for each stale one first, so opening the app
    /// keeps them fresh.
    pub async fn list(self: &Arc<Self>) -> Vec<AgentModelCatalog> {
        self.refresh_stale().await;
        let probes = self.probes.lock().await.clone();
        ALL_AGENTS
            .into_iter()
            .map(|agent| {
                let mut catalog = self.stored(agent);
                catalog.probing = probes.get(&agent).is_some_and(|p| p.running);
                catalog
            })
            .collect()
    }

    fn stored(&self, agent: AgentKind) -> AgentModelCatalog {
        if let Ok(Some((catalog, _))) = self.store.get_agent_catalog(agent)
            && !catalog.models.is_empty()
        {
            return catalog;
        }
        match self.store.latest_session_config_options(agent) {
            Ok(Some((opts, at))) => catalog_from_options(
                agent,
                &opts,
                BTreeMap::new(),
                AgentCatalogSource::Session,
                Some(at),
            ),
            _ => empty_catalog(agent),
        }
    }

    fn is_stale(&self, agent: AgentKind, now: i64) -> bool {
        match self.store.get_agent_catalog(agent) {
            Ok(Some((_, probed_at))) => now - probed_at >= PROBE_MAX_AGE_MS,
            _ => true,
        }
    }

    /// Probes, in the background, each installed agent whose catalog is missing or older than a
    /// day, unless a probe for it is running or failed within the last hour.
    pub async fn refresh_stale(self: &Arc<Self>) {
        if !self.probing_enabled {
            return;
        }
        let cfg = self.config.read().await.clone();
        let installed = (self.installed)(&cfg);
        let now = now_ms();
        let mut started = Vec::new();
        {
            let mut probes = self.probes.lock().await;
            for agent in installed {
                let st = probes.entry(agent).or_default();
                let backing_off = st
                    .last_failure_ms
                    .is_some_and(|at| now - at < PROBE_RETRY_AFTER_FAILURE_MS);
                if st.running || backing_off || !self.is_stale(agent, now) {
                    continue;
                }
                st.running = true;
                started.push(agent);
            }
        }
        for agent in started {
            let this = Arc::clone(self);
            tokio::spawn(async move { this.run_probe(agent).await });
        }
    }

    async fn run_probe(self: Arc<Self>, agent: AgentKind) {
        info!(?agent, "probing agent models and efforts");
        let result = self.prober.probe(agent).await;
        let now = now_ms();
        let ok = match result {
            Ok(probe) if find_category(&probe.options, "model").is_some() => {
                let catalog = catalog_from_options(
                    agent,
                    &probe.options,
                    probe.efforts_by_model,
                    AgentCatalogSource::Probe,
                    Some(now),
                );
                match self.store.put_agent_catalog(&catalog, now) {
                    Ok(()) => true,
                    Err(err) => {
                        warn!(?agent, %err, "failed to store probed catalog");
                        false
                    }
                }
            }
            Ok(_) => {
                warn!(?agent, "agent reported no model option; keeping the stored catalog");
                false
            }
            Err(err) => {
                warn!(?agent, %err, "agent probe failed; keeping the stored catalog");
                false
            }
        };
        {
            let mut probes = self.probes.lock().await;
            let st = probes.entry(agent).or_default();
            st.running = false;
            st.last_failure_ms = if ok { None } else { Some(now) };
        }
        let _ = self.events.send(DaemonEvent::AgentCatalogsChanged);
    }

    #[cfg(test)]
    async fn idle(&self) -> bool {
        self.probes.lock().await.values().all(|p| !p.running)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sentinel_protocol::RuntimeKind;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn choice(value: &str) -> SessionConfigChoice {
        SessionConfigChoice {
            value: value.into(),
            name: value.to_uppercase(),
            description: None,
            group: None,
        }
    }

    fn option(id: &str, category: &str, current: &str, values: &[&str]) -> SessionConfigOptionInfo {
        SessionConfigOptionInfo {
            id: id.into(),
            name: id.into(),
            description: None,
            category: Some(category.into()),
            current_value: current.into(),
            options: values.iter().map(|v| choice(v)).collect(),
        }
    }

    fn options() -> Vec<SessionConfigOptionInfo> {
        vec![
            option("model", "model", "opus", &["opus", "sonnet"]),
            option("effort", "thought_level", "high", &["low", "high"]),
            option("mode", "mode", "default", &["default", "acceptEdits", "plan"]),
        ]
    }

    struct FakeProber {
        calls: AtomicUsize,
        fail: bool,
    }

    #[async_trait]
    impl CatalogProber for FakeProber {
        async fn probe(&self, _agent: AgentKind) -> Result<ProbeResult> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            if self.fail {
                anyhow::bail!("adapter crashed");
            }
            let mut efforts_by_model = BTreeMap::new();
            efforts_by_model.insert("opus".into(), vec![choice("low"), choice("high")]);
            efforts_by_model.insert("sonnet".into(), vec![choice("low")]);
            Ok(ProbeResult {
                options: options(),
                efforts_by_model,
            })
        }
    }

    fn catalogs(prober: Arc<FakeProber>, enabled: bool) -> (Arc<AgentCatalogs>, Store) {
        let store = Store::open_in_memory().unwrap();
        let (events, _) = broadcast::channel(16);
        let svc = AgentCatalogs::new(
            store.clone(),
            Arc::new(RwLock::new(SentinelConfig::default())),
            events,
            prober,
            enabled,
            |_| vec![AgentKind::Claude],
        );
        (Arc::new(svc), store)
    }

    async fn settle(svc: &AgentCatalogs) {
        for _ in 0..100 {
            if svc.idle().await {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        panic!("probe never finished");
    }

    #[test]
    fn builds_a_catalog_from_session_options() {
        let c = catalog_from_options(
            AgentKind::Claude,
            &options(),
            BTreeMap::new(),
            AgentCatalogSource::Session,
            Some(5),
        );
        assert_eq!(c.models.iter().map(|m| m.value.as_str()).collect::<Vec<_>>(), ["opus", "sonnet"]);
        assert_eq!(c.default_model.as_deref(), Some("opus"));
        assert_eq!(c.efforts.len(), 2);
        assert_eq!(c.default_effort.as_deref(), Some("high"));
        assert_eq!(c.modes.len(), 3);
        assert_eq!(c.default_mode.as_deref(), Some("default"));
        let empty = empty_catalog(AgentKind::Codex);
        assert!(empty.models.is_empty() && empty.default_model.is_none());
        assert_eq!(empty.source, AgentCatalogSource::None);
    }

    #[tokio::test]
    async fn falls_back_to_the_latest_session_without_a_probe() {
        let prober = Arc::new(FakeProber { calls: AtomicUsize::new(0), fail: false });
        let (svc, store) = catalogs(Arc::clone(&prober), false);
        store
            .upsert_session(
                "s1",
                AgentKind::Codex,
                RuntimeKind::Acp,
                "/tmp",
                None,
                None,
                None,
                None,
                None,
                None,
                true,
                1,
            )
            .unwrap();
        store.update_session_config_options("s1", &options(), 7).unwrap();

        let list = svc.list().await;
        assert_eq!(list.len(), 4);
        let codex = list.iter().find(|c| c.agent == AgentKind::Codex).unwrap();
        assert_eq!(codex.source, AgentCatalogSource::Session);
        assert_eq!(codex.models.len(), 2);
        let claude = list.iter().find(|c| c.agent == AgentKind::Claude).unwrap();
        assert_eq!(claude.source, AgentCatalogSource::None);
        assert_eq!(prober.calls.load(Ordering::SeqCst), 0, "probing is off");
    }

    #[tokio::test]
    async fn probes_once_a_day_and_stores_efforts_per_model() {
        let prober = Arc::new(FakeProber { calls: AtomicUsize::new(0), fail: false });
        let (svc, store) = catalogs(Arc::clone(&prober), true);

        let first = svc.list().await;
        assert!(first.iter().find(|c| c.agent == AgentKind::Claude).unwrap().probing);
        settle(&svc).await;
        let claude = svc
            .list()
            .await
            .into_iter()
            .find(|c| c.agent == AgentKind::Claude)
            .unwrap();
        assert_eq!(claude.source, AgentCatalogSource::Probe);
        assert_eq!(claude.efforts_by_model["sonnet"], vec![choice("low")]);
        let calls = prober.calls.load(Ordering::SeqCst);
        assert!(calls >= 1);

        // Fresh: opening the app again doesn't probe.
        svc.list().await;
        settle(&svc).await;
        assert_eq!(prober.calls.load(Ordering::SeqCst), calls);

        // A day later it does.
        let (catalog, at) = store.get_agent_catalog(AgentKind::Claude).unwrap().unwrap();
        store.put_agent_catalog(&catalog, at - PROBE_MAX_AGE_MS).unwrap();
        svc.list().await;
        settle(&svc).await;
        assert!(prober.calls.load(Ordering::SeqCst) > calls);
    }

    #[tokio::test]
    async fn a_failed_probe_waits_before_retrying() {
        let prober = Arc::new(FakeProber { calls: AtomicUsize::new(0), fail: true });
        let (svc, _) = catalogs(Arc::clone(&prober), true);
        svc.list().await;
        settle(&svc).await;
        let calls = prober.calls.load(Ordering::SeqCst);
        assert!(calls >= 1);
        let claude = svc
            .list()
            .await
            .into_iter()
            .find(|c| c.agent == AgentKind::Claude)
            .unwrap();
        assert_eq!(claude.source, AgentCatalogSource::None);
        settle(&svc).await;
        assert_eq!(prober.calls.load(Ordering::SeqCst), calls, "backs off after a failure");
    }
}
