//! Persistent single-process DeepSeek Harness daemon manager.
//!
//! One `@deepseek-ai/dsh --profile sdk` process serves all local interactive
//! sessions, hot-swaps models through `HarnessGatewayHub`, isolates per-session
//! cwd/skills/memory/tools in the JS bridge, and serves cold/warm history reads.
use crate::services::{
    harness_gateway::{HarnessGatewayHub, SyncedModelDescriptor},
    harness_paths::HarnessPaths,
    harness_plugins::PluginSelection,
    harness_runtime::{HarnessClient, HarnessEvent, HarnessRuntime},
};
use crate::store::AppState;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex as StdMutex, OnceLock},
    time::Instant,
};
use tokio::sync::{mpsc, watch, Mutex};

const MAX_RESIDENT_SESSIONS: usize = 12;
const TURN_EVENT_CAPACITY: usize = 2048;
const MIGRATION_MARKER: &str = ".migrated-to-daemon";

pub(super) fn daemon_root(profile: &Path) -> PathBuf {
    profile.join("agent/harness-desktop/daemon")
}

pub(super) fn daemon_home(profile: &Path) -> PathBuf {
    daemon_root(profile).join("home")
}

pub(super) fn daemon_sessions_dir(profile: &Path) -> PathBuf {
    daemon_home(profile).join("sessions")
}

static MIGRATED_SESSIONS: OnceLock<StdMutex<HashSet<(PathBuf, String)>>> = OnceLock::new();

fn legacy_session_home(profile: &Path, session_id: &str) -> Option<PathBuf> {
    let raw = session_id.strip_prefix("lc:")?;
    let uuid = uuid::Uuid::parse_str(raw).ok()?;
    if raw != uuid.to_string() {
        return None;
    }
    Some(
        profile
            .join("agent/harness-desktop")
            .join(uuid.to_string())
            .join("home"),
    )
}

/// Idempotently copy/merge a legacy per-session `home/` into the shared daemon
/// `DSH_HOME` without overwriting existing newer files in the daemon directory.
pub(super) fn migrate_session_home_to_daemon(profile: &Path, session_id: &str) -> Result<(), String> {
    let key = (profile.to_path_buf(), session_id.to_owned());
    {
        let cache = MIGRATED_SESSIONS.get_or_init(Default::default).lock().unwrap();
        if cache.contains(&key) {
            return Ok(());
        }
    }
    let Some(legacy_home) = legacy_session_home(profile, session_id) else {
        return Ok(());
    };
    let marker = legacy_home.join(MIGRATION_MARKER);
    if !legacy_home.is_dir() || marker.is_file() {
        MIGRATED_SESSIONS
            .get_or_init(Default::default)
            .lock()
            .unwrap()
            .insert(key);
        return Ok(());
    }
    let target_home = daemon_home(profile);
    for subdir in ["sessions", "attachments"] {
        let src = legacy_home.join(subdir);
        if src.is_dir() {
            merge_directory_missing(&src, &target_home.join(subdir))?;
        }
    }
    let _ = fs::write(&marker, b"1");
    MIGRATED_SESSIONS
        .get_or_init(Default::default)
        .lock()
        .unwrap()
        .insert(key);
    Ok(())
}

fn merge_directory_missing(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|_| "无法创建 Harness 共享数据目录")?;
    for entry in fs::read_dir(src).map_err(|_| "无法读取旧 Harness 会话目录")? {
        let entry = entry.map_err(|_| "无法枚举旧 Harness 会话文件")?;
        let file_type = entry
            .file_type()
            .map_err(|_| "无法检查旧 Harness 会话文件")?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if file_type.is_dir() {
            merge_directory_missing(&from, &to)?;
        } else if file_type.is_file() && !to.exists() {
            fs::copy(&from, &to).map_err(|_| "无法迁移旧 Harness 会话文件")?;
        }
    }
    Ok(())
}

/// Remove persisted JSONL directories for one deleted session from the shared
/// daemon home without touching other sessions.
pub(super) fn delete_daemon_session_data(profile: &Path, sdk_id: &str) -> Result<(), String> {
    let sessions_dir = daemon_sessions_dir(profile);
    if !sessions_dir.is_dir() {
        return Ok(());
    }
    let encoded = sdk_id.replace(['/', '\\', ':', '~'], "_");
    for project in fs::read_dir(&sessions_dir).map_err(|_| "无法读取 Harness 会话目录")? {
        let project = project.map_err(|_| "无法枚举 Harness 项目目录")?;
        let project_dir = project.path();
        if !project_dir.is_dir() {
            continue;
        }
        let target = project_dir.join(&encoded);
        if target.is_dir() {
            fs::remove_dir_all(&target).map_err(|_| "无法删除 Harness 会话日志")?;
        }
    }
    Ok(())
}

#[derive(Default)]
struct EventRouter {
    routes: HashMap<String, mpsc::Sender<HarnessEvent>>,
    child_to_root: HashMap<String, String>,
}

impl EventRouter {
    fn resolve_root(&self, id: &str) -> Option<String> {
        let mut cursor = id;
        for _ in 0..16 {
            if self.routes.contains_key(cursor) {
                return Some(cursor.to_owned());
            }
            let Some(parent) = self.child_to_root.get(cursor) else {
                return None;
            };
            cursor = parent.as_str();
        }
        None
    }

    fn record_child(&mut self, parent_id: &str, child_id: &str) {
        if parent_id == child_id {
            return;
        }
        let root = self
            .resolve_root(parent_id)
            .unwrap_or_else(|| parent_id.to_owned());
        self.child_to_root.insert(child_id.to_owned(), root);
    }

    fn resolve_target(&mut self, event: &HarnessEvent) -> Option<(mpsc::Sender<HarnessEvent>, bool)> {
        let (target, transient) = match event {
            HarnessEvent::Notification(notification) => {
                let method = notification["method"].as_str().unwrap_or_default();
                let params = &notification["params"];
                let is_stream = method == "lolicode/session.assistant-stream";
                let root = if matches!(method, "subagent.started" | "lolicode/subagent.directory") {
                    if let (Some(parent), Some(child)) = (
                        params["parentSessionId"].as_str(),
                        params["childSessionId"].as_str(),
                    ) {
                        self.record_child(parent, child);
                    }
                    params["parentSessionId"]
                        .as_str()
                        .or_else(|| params["sessionId"].as_str())
                        .and_then(|id| self.resolve_root(id))
                } else {
                    params["sessionId"]
                        .as_str()
                        .or_else(|| params["parentSessionId"].as_str())
                        .and_then(|id| self.resolve_root(id))
                };
                (root, is_stream)
            }
            HarnessEvent::Request(request) => (
                request.params["sessionId"]
                    .as_str()
                    .or_else(|| request.params["parentSessionId"].as_str())
                    .and_then(|id| self.resolve_root(id)),
                false,
            ),
        };
        let root = target?;
        self.routes.get(&root).cloned().map(|tx| (tx, transient))
    }

    #[cfg(test)]
    fn route_event(&mut self, event: HarnessEvent) {
        if let Some((tx, _)) = self.resolve_target(&event) {
            let _ = tx.try_send(event);
        }
    }

    fn remove_root(&mut self, root_id: &str) {
        self.routes.remove(root_id);
        self.child_to_root.retain(|_, root| root != root_id);
    }

    fn clear(&mut self) {
        self.routes.clear();
        self.child_to_root.clear();
    }
}

pub(super) struct EventRouteGuard {
    root_id: String,
    router: Arc<StdMutex<EventRouter>>,
}

impl Drop for EventRouteGuard {
    fn drop(&mut self) {
        self.router.lock().unwrap().remove_root(&self.root_id);
    }
}

pub(super) struct LiveDaemon {
    pub(super) client: HarnessClient,
    pub(super) hub: Arc<HarnessGatewayHub>,
    plugin_fingerprint: String,
    router: Arc<StdMutex<EventRouter>>,
    synced_models: Mutex<HashMap<String, Value>>,
    resident_sessions: Mutex<HashMap<String, Instant>>,
}

impl LiveDaemon {
    pub(super) fn register_turn(&self, sdk_id: &str) -> (EventRouteGuard, mpsc::Receiver<HarnessEvent>) {
        let (tx, rx) = mpsc::channel(TURN_EVENT_CAPACITY);
        self.router.lock().unwrap().routes.insert(sdk_id.to_owned(), tx);
        let guard = EventRouteGuard {
            root_id: sdk_id.to_owned(),
            router: self.router.clone(),
        };
        (guard, rx)
    }

    pub(super) async fn touch_resident(&self, sdk_id: &str) {
        self.resident_sessions
            .lock()
            .await
            .insert(sdk_id.to_owned(), Instant::now());
    }

    pub(super) async fn remove_resident(&self, sdk_id: &str) {
        self.resident_sessions.lock().await.remove(sdk_id);
    }

    pub(super) async fn evict_lru_if_needed(&self, active_sdk_ids: &HashSet<String>) {
        let candidates = {
            let resident = self.resident_sessions.lock().await;
            if resident.len() <= MAX_RESIDENT_SESSIONS {
                return;
            }
            let overflow = resident.len() - MAX_RESIDENT_SESSIONS;
            let mut idle: Vec<(String, Instant)> = resident
                .iter()
                .filter(|(id, _)| !active_sdk_ids.contains(*id))
                .map(|(id, at)| (id.clone(), *at))
                .collect();
            idle.sort_by_key(|(_, at)| *at);
            idle.into_iter().take(overflow).map(|(id, _)| id).collect::<Vec<_>>()
        };
        for id in candidates {
            if self.client.daemon_close_session(&id).await.unwrap_or(false) {
                self.resident_sessions.lock().await.remove(&id);
            }
        }
    }
}

fn plugin_fingerprint(version: &str, plugins: &PluginSelection) -> String {
    let bytes = serde_json::to_vec(&serde_json::json!({
        "version": version,
        "plugins": plugins,
    }))
    .unwrap_or_default();
    format!("{:x}", Sha256::digest(bytes))
}

#[derive(Default)]
struct DaemonState {
    hub: Option<Arc<HarnessGatewayHub>>,
    live: Option<Arc<LiveDaemon>>,
    booting: Option<(String, watch::Receiver<Option<Result<(), String>>>)>,
    closing: bool,
}

#[derive(Clone, Default)]
pub(super) struct DaemonManager(Arc<Mutex<DaemonState>>);

impl DaemonManager {
    pub(super) async fn ensure_ready(
        &self,
        profile: &Path,
        paths: &HarnessPaths,
        plugins: &PluginSelection,
    ) -> Result<Arc<LiveDaemon>, String> {
        let fingerprint = plugin_fingerprint(&paths.version, plugins);
        for _attempt in 0..2 {
            let waiter = {
                let mut state = self.0.lock().await;
                if state.closing {
                    return Err("Harness 正在关闭".into());
                }
                if let Some(live) = &state.live {
                    if live.client.is_alive() && live.plugin_fingerprint == fingerprint {
                        return Ok(live.clone());
                    }
                }
                if let Some((_, rx)) = &state.booting {
                    Some(rx.clone())
                } else {
                    let (tx, rx) = watch::channel(None);
                    let old = state.live.take();
                    state.booting = Some((fingerprint.clone(), rx));
                    let hub = state.hub.clone();
                    drop(state);
                    if let Some(old) = old {
                        let _ = old.client.shutdown().await;
                    }
                    let result = self
                        .boot_daemon(profile, paths, plugins, fingerprint.clone(), hub)
                        .await;
                    let mut state = self.0.lock().await;
                    state.booting = None;
                    return match result {
                        Ok(live) => {
                            state.live = Some(live.clone());
                            tx.send_replace(Some(Ok(())));
                            Ok(live)
                        }
                        Err(error) => {
                            tx.send_replace(Some(Err(error.clone())));
                            Err(error)
                        }
                    };
                }
            };
            if let Some(mut rx) = waiter {
                loop {
                    if let Some(result) = rx.borrow_and_update().clone() {
                        let _ = result;
                        break;
                    }
                    rx.changed()
                        .await
                        .map_err(|_| "Harness 守护进程启动中断".to_owned())?;
                }
            }
        }
        let state = self.0.lock().await;
        if let Some(live) = &state.live {
            if live.client.is_alive() && live.plugin_fingerprint == fingerprint {
                return Ok(live.clone());
            }
        }
        Err("Harness 守护进程正在切换插件，请重试".into())
    }

    async fn boot_daemon(
        &self,
        profile: &Path,
        paths: &HarnessPaths,
        plugins: &PluginSelection,
        fingerprint: String,
        existing_hub: Option<Arc<HarnessGatewayHub>>,
    ) -> Result<Arc<LiveDaemon>, String> {
        let hub = match existing_hub {
            Some(hub) => hub,
            None => {
                let started = Arc::new(HarnessGatewayHub::start().await?);
                self.0.lock().await.hub = Some(started.clone());
                started
            }
        };
        let home = daemon_home(profile);
        plugins.sync_home(profile, &home)?;
        let patches = plugins.patches(paths);
        let (client, mut events) =
            HarnessRuntime::start_daemon(&paths.node, &paths.package, &home, &hub, &patches)
                .await?;
        let router = Arc::new(StdMutex::new(EventRouter::default()));
        let router_task = router.clone();
        tokio::spawn(async move {
            while let Some(event) = events.recv().await {
                let target = router_task.lock().unwrap().resolve_target(&event);
                if let Some((tx, transient)) = target {
                    if transient {
                        let _ = tx.try_send(event);
                    } else {
                        let _ = tokio::time::timeout(
                            std::time::Duration::from_secs(10),
                            tx.send(event),
                        )
                        .await;
                    }
                }
            }
            router_task.lock().unwrap().clear();
        });
        Ok(Arc::new(LiveDaemon {
            client,
            hub,
            plugin_fingerprint: fingerprint,
            router,
            synced_models: Mutex::new(HashMap::new()),
            resident_sessions: Mutex::new(HashMap::new()),
        }))
    }

    pub(super) async fn sync_model(
        &self,
        live: &LiveDaemon,
        state: &AppState,
        selected_model: &str,
        accounts: &[(String, String)],
    ) -> Result<SyncedModelDescriptor, String> {
        let descriptor = live
            .hub
            .upsert_model(state, selected_model, accounts)
            .await?;
        let sdk_json = descriptor.to_sdk_model_json();
        let all_models = {
            let mut synced = live.synced_models.lock().await;
            if synced.get(&descriptor.id) == Some(&sdk_json) {
                return Ok(descriptor);
            }
            synced.insert(descriptor.id.clone(), sdk_json);
            synced.values().cloned().collect::<Vec<_>>()
        };
        live.client
            .daemon_sync_models(&live.hub.base_url, &all_models)
            .await?;
        Ok(descriptor)
    }

    pub(super) async fn close_session(&self, sdk_id: &str) -> Result<(), String> {
        let live = self.0.lock().await.live.clone();
        if let Some(live) = live {
            if live.client.is_alive() {
                let _ = live.client.daemon_close_session(sdk_id).await;
            }
            live.remove_resident(sdk_id).await;
        }
        Ok(())
    }

    pub(super) async fn retire_daemon(&self) {
        let live = self.0.lock().await.live.take();
        if let Some(live) = live {
            let _ = live.client.shutdown().await;
        }
    }

    pub(super) async fn shutdown(&self) {
        let live = {
            let mut state = self.0.lock().await;
            state.closing = true;
            state.live.take()
        };
        if let Some(live) = live {
            let _ = live.client.shutdown().await;
        }
        self.0.lock().await.hub = None;
    }

    pub(super) async fn try_live(&self) -> Option<Arc<LiveDaemon>> {
        self.0
            .lock()
            .await
            .live
            .clone()
            .filter(|live| live.client.is_alive())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn migrate_session_home_copies_sessions_and_attachments_idempotently() {
        let temp = tempfile::tempdir().unwrap();
        let profile = temp.path();
        let uuid = uuid::Uuid::new_v4();
        let session_id = format!("lc:{uuid}");
        let legacy_home = profile
            .join("agent/harness-desktop")
            .join(uuid.to_string())
            .join("home");
        let legacy_journal = legacy_home.join("sessions/--proj--/abc/session.jsonl");
        let legacy_blob = legacy_home.join("attachments/v1/objects/aa/aabb");
        fs::create_dir_all(legacy_journal.parent().unwrap()).unwrap();
        fs::create_dir_all(legacy_blob.parent().unwrap()).unwrap();
        fs::write(&legacy_journal, b"legacy-journal").unwrap();
        fs::write(&legacy_blob, b"legacy-image").unwrap();

        migrate_session_home_to_daemon(profile, &session_id).unwrap();
        let target_journal = daemon_home(profile).join("sessions/--proj--/abc/session.jsonl");
        let target_blob = daemon_home(profile).join("attachments/v1/objects/aa/aabb");
        assert_eq!(fs::read(&target_journal).unwrap(), b"legacy-journal");
        assert_eq!(fs::read(&target_blob).unwrap(), b"legacy-image");
        assert!(legacy_home.join(MIGRATION_MARKER).is_file());

        // Existing newer data in daemon home must never be overwritten.
        fs::write(&target_journal, b"newer-daemon-journal").unwrap();
        let _ = fs::remove_file(legacy_home.join(MIGRATION_MARKER));
        MIGRATED_SESSIONS
            .get_or_init(Default::default)
            .lock()
            .unwrap()
            .clear();
        migrate_session_home_to_daemon(profile, &session_id).unwrap();
        assert_eq!(fs::read(&target_journal).unwrap(), b"newer-daemon-journal");
    }

    #[test]
    fn event_router_multiplexes_roots_and_nested_subagents() {
        let mut router = EventRouter::default();
        let (tx_a, mut rx_a) = mpsc::channel(8);
        let (tx_b, mut rx_b) = mpsc::channel(8);
        router.routes.insert("root-a".into(), tx_a);
        router.routes.insert("root-b".into(), tx_b);

        router.route_event(HarnessEvent::Notification(json!({
            "method": "subagent.started",
            "params": {"parentSessionId": "root-a", "childSessionId": "child-a1"}
        })));
        router.route_event(HarnessEvent::Notification(json!({
            "method": "lolicode/subagent.directory",
            "params": {"parentSessionId": "child-a1", "childSessionId": "grandchild-a2"}
        })));
        router.route_event(HarnessEvent::Notification(json!({
            "method": "session.event",
            "params": {"sessionId": "grandchild-a2", "event": {"type": "test"}}
        })));
        router.route_event(HarnessEvent::Notification(json!({
            "method": "session.event",
            "params": {"sessionId": "root-b", "event": {"type": "other"}}
        })));

        assert_eq!(rx_a.try_recv().unwrap().kind_method(), "subagent.started");
        assert_eq!(
            rx_a.try_recv().unwrap().kind_method(),
            "lolicode/subagent.directory"
        );
        assert_eq!(rx_a.try_recv().unwrap().kind_method(), "session.event");
        assert!(rx_a.try_recv().is_err());
        assert_eq!(rx_b.try_recv().unwrap().kind_method(), "session.event");
        assert!(rx_b.try_recv().is_err());

        router.remove_root("root-a");
        assert!(router.child_to_root.is_empty());
    }

    trait EventMethodExt {
        fn kind_method(&self) -> &str;
    }
    impl EventMethodExt for HarnessEvent {
        fn kind_method(&self) -> &str {
            match self {
                HarnessEvent::Notification(v) => v["method"].as_str().unwrap_or_default(),
                HarnessEvent::Request(r) => &r.method,
            }
        }
    }
}
