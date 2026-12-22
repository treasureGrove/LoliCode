use super::{keys, Device, Identity, Ticket};
use crate::{
    commands::remote_assistance::revoke_remote_assistance_input,
    config::{get_device_config_dir, write_json_file_private},
    services::{
        lolicode_account::LolicodeAccountState,
        mobile_companion::{now, MobileCompanionState},
        remote_desktop_capture,
    },
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use p256::{ecdh::diffie_hellman, pkcs8::DecodePublicKey, PublicKey};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    future::Future,
    io,
    path::Path,
    sync::Arc,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{watch, Mutex, MutexGuard};

#[path = "remote_login_grant.rs"]
mod remote_login_grant;
use remote_login_grant::VerifiedGrant;

const PRESENCE: &str = "/remote/presence";
const REQUESTS: &str = "/remote/requests";
const ACCOUNT_REQUIRED: &str = "remoteAssistanceSignIn";
const PENDING: &str = "remoteAssistancePending";
const OFFLINE: &str = "remoteAssistanceOffline";
const INVALID: &str = "remoteAssistanceInvalidReply";
const UNAVAILABLE: &str = "remoteAssistanceAccountUnavailable";
const UNCONFIGURED: &str = "remoteAssistanceUnconfigured";
const RELOAD: &str = "remoteAssistanceRequestChanged";
const UNATTENDED_DISABLED: &str = "remoteAssistanceUnattendedDisabled";
const DEVICE_AUTHORIZATION_REQUIRED: &str = "remoteAssistanceDeviceAuthorizationRequired";
const DEVICE_AUTHORIZATION_DECLINED: &str = "remoteAssistanceDeviceAuthorizationDeclined";
const DEVICE_AUTHORIZATION_EXISTS: &str = "remoteAssistanceDeviceAuthorizationExists";
const ACCOUNT_LOGIN_UNAVAILABLE: &str = "remoteAssistanceAccountLoginUnavailable";
const ACCOUNT_LOGIN_DECLINED: &str = "remoteAssistanceAccountLoginDeclined";
const ACCOUNT_LOGIN_REQUIRED: &str = "remoteAssistanceAccountLoginRequired";
const ACCOUNT_AUTO_ONLY: &str = "remoteAssistanceAccountAutoOnly";
const UNATTENDED_PREFERENCE: &str = "remote-assistance-unattended.json";
const PRESENCE_LEASE: Duration = Duration::from_secs(30);
const UNATTENDED_LEASE: Duration = Duration::from_secs(60 * 60);
const REJECTION_INTERVAL: Duration = Duration::from_secs(8);
const WORKER_RESPONSE_WINDOW: Duration = Duration::from_secs(20);
#[cfg(windows)]
const HEARTBEAT: Duration = Duration::from_secs(8);
const MAX_REPLY_LIFETIME_MS: u64 = 150_000;
const MAX_CONSUMED_LOGIN_GRANTS: usize = 256;
const EXPIRED_TICKET: &str = "设备认证已过期或被撤销，请重新连接账号";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PresenceReply {
    device: Device,
    devices: Vec<Device>,
    requests: Vec<RequestReply>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RequestReply {
    request_id: String,
    account_id: String,
    challenge: String,
    host: Device,
    viewer: Device,
    status: RequestStatus,
    expires_at: u64,
    connection: Option<ConnectionReply>,
    #[serde(default, deserialize_with = "read_login_grant")]
    login_grant: LoginGrantWire,
}

#[derive(Default)]
enum LoginGrantWire {
    #[default]
    Absent,
    Invalid,
    Signed(String),
}

fn read_login_grant<'de, D>(deserializer: D) -> Result<LoginGrantWire, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(match Value::deserialize(deserializer)? {
        Value::String(envelope) => LoginGrantWire::Signed(envelope),
        _ => LoginGrantWire::Invalid,
    })
}

#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum RequestStatus {
    Pending,
    Approved,
    Rejected,
}

#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Role {
    Host,
    Viewer,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ConnectionReply {
    room: String,
    role: Role,
    ticket: String,
    server: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DeviceSummary {
    device_id: String,
    device_name: String,
    kind: String,
    online: bool,
    last_seen_at: u64,
    #[serde(skip)]
    fingerprint: String,
}

impl From<Device> for DeviceSummary {
    fn from(device: Device) -> Self {
        Self {
            device_id: device.device_id,
            device_name: device.device_name,
            kind: device.kind,
            online: device.online,
            last_seen_at: device.last_seen_at,
            fingerprint: device.fingerprint,
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteAssistancePresence {
    device: DeviceSummary,
    devices: Vec<DeviceSummary>,
    requests: Vec<RemoteAssistanceRequest>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteAssistanceRequest {
    request_id: String,
    host: DeviceSummary,
    viewer: DeviceSummary,
    status: RequestStatus,
    expires_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    connection: Option<RemoteAssistanceConnection>,
    #[serde(skip)]
    binding: RequestBinding,
}

#[derive(Clone, PartialEq, Eq)]
struct RequestBinding {
    viewer_device_id: String,
    viewer_fingerprint: String,
    challenge: [u8; 32],
    login_grant: LoginGrant,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum LoginGrant {
    Absent,
    Invalid,
    Verified(VerifiedGrant),
}

#[derive(Clone, Serialize)]
struct RemoteAssistanceConnection {
    room: String,
    role: Role,
    ticket: String,
    server: String,
    invite: String,
}

/// Site credentials are shared with the companion, but Windows desktop presence
/// has its own lifecycle so toggling mobile task transport cannot turn it off.
pub(super) struct RemoteLifecycle {
    credentials: Mutex<()>,
    runtime: Mutex<RemoteRuntime>,
    changes: watch::Sender<u64>,
    elevated_enrollment: Mutex<()>,
}

impl Default for RemoteLifecycle {
    fn default() -> Self {
        Self {
            credentials: Mutex::new(()),
            runtime: Mutex::new(RemoteRuntime::default()),
            changes: watch::channel(0).0,
            elevated_enrollment: Mutex::new(()),
        }
    }
}

#[derive(Default)]
struct RemoteRuntime {
    scope: Option<RemoteScope>,
    generation: u64,
    visible_until: Option<Instant>,
    directory: Option<RemoteAssistancePresence>,
    last_error: Option<String>,
    outgoing_request: Option<String>,
    incoming: BTreeMap<String, PendingIncoming>,
    notified_until: BTreeMap<String, u64>,
    unattended_enabled: bool,
    unattended_preference_explicitly_enabled: bool,
    unattended_generation: u64,
    unattended_request: Option<UnattendedRequest>,
    consumed_login_grants: BTreeMap<[u8; 32], Instant>,
}

#[derive(Clone, PartialEq, Eq)]
struct RemoteScope {
    account_id: String,
    generation: u64,
}

#[derive(Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteAssistanceIncoming {
    request_id: String,
    device_name: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteAssistanceUnattendedSetting {
    enabled: bool,
    available: bool,
    requires_device_authorization: bool,
    account_login_enabled: bool,
    account_login_available: bool,
    account_login_configured: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    authorized_device_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    authorized_device_ids: Vec<String>,
}

#[derive(Clone, PartialEq, Eq)]
struct ElevatedBinding {
    account_id: String,
    device_id: String,
    fingerprint: String,
    enabled: bool,
}

impl ElevatedBinding {
    fn matches(&self, scope: &RemoteScope, binding: &RequestBinding) -> bool {
        self.enabled
            && self.account_id == scope.account_id
            && self.device_id == binding.viewer_device_id
            && self.fingerprint == binding.viewer_fingerprint
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum UnattendedHost {
    Standard,
    Elevated,
    Unsupported,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum AccountLoginMode {
    Legacy,
    Required,
    VerifiedWithLegacyPeer,
    Disabled,
    Unavailable,
}

impl AccountLoginMode {
    fn permits(self, grant: &LoginGrant, legacy_permitted: bool) -> bool {
        match self {
            Self::Required => matches!(grant, LoginGrant::Verified(_)),
            Self::VerifiedWithLegacyPeer => {
                matches!(grant, LoginGrant::Verified(_))
                    || (legacy_permitted && matches!(grant, LoginGrant::Absent))
            }
            Self::Legacy => legacy_permitted && !matches!(grant, LoginGrant::Invalid),
            Self::Disabled | Self::Unavailable => false,
        }
    }

    fn allows_account_login(self) -> bool {
        matches!(self, Self::Required | Self::VerifiedWithLegacyPeer)
    }
}

struct PendingIncoming {
    summary: RemoteAssistanceIncoming,
    expires_at: u64,
    binding: RequestBinding,
    first_observed: Instant,
    next_rejection: Option<Instant>,
}

struct UnattendedRequest {
    request_id: String,
    binding: RequestBinding,
    approved_until: Option<Instant>,
}

impl RemoteRuntime {
    fn change_account(
        &mut self,
        account_id: Option<String>,
        allow_unattended: bool,
    ) -> Option<(Option<RemoteScope>, bool)> {
        if self.scope.as_ref().map(|scope| &scope.account_id) == account_id.as_ref() {
            return None;
        }
        let was_visible = self.visible_until.take().is_some();
        self.directory = None;
        self.last_error = None;
        self.outgoing_request = None;
        self.incoming.clear();
        self.notified_until.clear();
        self.set_unattended(false);
        self.generation = self.generation.wrapping_add(1);
        let previous = std::mem::replace(
            &mut self.scope,
            account_id.map(|account_id| RemoteScope {
                account_id,
                generation: self.generation,
            }),
        );
        self.set_unattended(self.scope.is_some() && allow_unattended);
        Some((previous, was_visible))
    }

    fn record_presence(
        &mut self,
        directory: &RemoteAssistancePresence,
        time: u64,
    ) -> (Vec<RemoteAssistanceIncoming>, bool) {
        let observed = Instant::now();
        self.visible_until = Some(observed + PRESENCE_LEASE);
        self.last_error = None;
        let mut snapshot = directory.clone();
        for request in &mut snapshot.requests {
            self.scope_connection(request);
        }
        self.directory = Some(snapshot);
        self.notified_until.retain(|_, expiry| *expiry > time);
        let incoming = directory
            .requests
            .iter()
            .filter(|request| {
                request.status == RequestStatus::Pending
                    && request.host.device_id == directory.device.device_id
                    && request.expires_at > time
            })
            .map(|request| {
                let previous = self
                    .incoming
                    .get(&request.request_id)
                    .filter(|pending| pending.binding == request.binding);
                (
                    request.request_id.clone(),
                    PendingIncoming {
                        summary: RemoteAssistanceIncoming {
                            request_id: request.request_id.clone(),
                            device_name: request.viewer.device_name.clone(),
                        },
                        expires_at: request.expires_at,
                        binding: request.binding.clone(),
                        first_observed: previous.map_or(observed, |pending| pending.first_observed),
                        next_rejection: previous.and_then(|pending| pending.next_rejection),
                    },
                )
            })
            .collect::<BTreeMap<_, _>>();
        let changed = incoming.keys().ne(self.incoming.keys());
        let notices = incoming
            .iter()
            .filter_map(|(id, request)| {
                if self.notified_until.contains_key(id) || self.notified_until.len() >= 128 {
                    return None;
                }
                self.notified_until.insert(id.clone(), request.expires_at);
                Some(request.summary.clone())
            })
            .collect();
        self.incoming = incoming;
        (notices, changed)
    }

    fn is_visible(&self) -> bool {
        self.visible_until
            .is_some_and(|expiry| expiry > Instant::now())
    }

    fn scope_connection(&self, request: &mut RemoteAssistanceRequest) {
        // A host receives its grant directly from its local approval command.
        // A viewer can read a grant only for a request this app actually sent.
        if self.outgoing_request.as_deref() != Some(request.request_id.as_str())
            || request
                .connection
                .as_ref()
                .is_some_and(|grant| grant.role != Role::Viewer)
        {
            request.connection = None;
        }
    }

    fn cached_directory(&self, time: u64) -> Result<RemoteAssistancePresence, String> {
        if self.scope.is_none() {
            return Err(ACCOUNT_REQUIRED.into());
        }
        if let Some(snapshot) = self.directory.as_ref().filter(|_| self.is_visible()) {
            let mut snapshot = snapshot.clone();
            snapshot
                .requests
                .retain(|request| request.expires_at > time);
            return Ok(snapshot);
        }
        Err(self.last_error.clone().unwrap_or_else(|| PENDING.into()))
    }

    fn update_request(&mut self, request: &RemoteAssistanceRequest, initiated: bool) -> bool {
        if initiated {
            self.outgoing_request = Some(request.request_id.clone());
        }
        let mut request = request.clone();
        self.scope_connection(&mut request);
        let cleared = self.incoming.remove(&request.request_id).is_some();
        if let Some(directory) = &mut self.directory {
            directory
                .requests
                .retain(|previous| previous.request_id != request.request_id);
            directory.requests.push(request);
        }
        cleared
    }

    fn remove_request(&mut self, request_id: &str) -> bool {
        if self.outgoing_request.as_deref() == Some(request_id) {
            self.outgoing_request = None;
        }
        if let Some(directory) = &mut self.directory {
            directory
                .requests
                .retain(|request| request.request_id != request_id);
        }
        let _ = self.take_unattended_request(request_id);
        self.incoming.remove(request_id).is_some()
    }

    fn take_unattended_request(&mut self, request_id: &str) -> Option<UnattendedRequest> {
        self.unattended_request
            .as_ref()
            .filter(|request| request.request_id == request_id)?;
        self.unattended_request.take()
    }

    fn set_unattended(&mut self, enabled: bool) -> Option<String> {
        if self.unattended_enabled == enabled {
            return None;
        }
        self.unattended_enabled = enabled;
        self.revoke_unattended()
            .and_then(|request| request.approved_until.map(|_| request.request_id))
    }

    fn revoke_unattended(&mut self) -> Option<UnattendedRequest> {
        self.unattended_generation = self.unattended_generation.wrapping_add(1);
        self.unattended_request.take()
    }

    fn unattended_in_use(&self) -> bool {
        self.unattended_request.as_ref().is_some_and(|request| {
            request
                .approved_until
                .is_none_or(|until| until > Instant::now())
        })
    }

    fn elevated_candidate(&self, device_id: &str) -> Result<(RemoteScope, DeviceSummary), String> {
        let scope = self.scope.clone().ok_or(ACCOUNT_REQUIRED)?;
        if self.unattended_in_use() || !self.is_visible() {
            return Err(RELOAD.into());
        }
        let device = self
            .directory
            .as_ref()
            .and_then(|directory| {
                directory
                    .devices
                    .iter()
                    .find(|device| device.device_id == device_id)
            })
            .cloned()
            .ok_or(RELOAD)?;
        Ok((scope, device))
    }

    fn elevated_binding_matches(
        &self,
        binding: Option<&RequestBinding>,
        trusted: &[ElevatedBinding],
    ) -> bool {
        self.scope
            .as_ref()
            .zip(binding)
            .is_some_and(|(scope, binding)| trusted.iter().any(|entry| entry.matches(scope, binding)))
    }

    fn reserve_unattended(
        &mut self,
        request_id: &str,
        time: u64,
    ) -> Result<(RemoteScope, u64), String> {
        if !self.unattended_enabled {
            return Err(UNATTENDED_DISABLED.into());
        }
        let scope = self.scope.clone().ok_or(ACCOUNT_REQUIRED)?;
        if !self.is_visible() {
            return Err(OFFLINE.into());
        }
        if self.unattended_in_use() {
            return Err(RELOAD.into());
        }
        let pending = self
            .incoming
            .get(request_id)
            .filter(|request| request.expires_at > time)
            .ok_or(RELOAD)?;
        let binding = pending.binding.clone();
        match &binding.login_grant {
            LoginGrant::Absent => {}
            LoginGrant::Verified(grant) if grant.is_live(time) => {
                let now = Instant::now();
                self.consumed_login_grants.retain(|_, expiry| *expiry > now);
                if self.consumed_login_grants.contains_key(&grant.digest)
                    || self.consumed_login_grants.len() >= MAX_CONSUMED_LOGIN_GRANTS
                {
                    return Err(ACCOUNT_LOGIN_REQUIRED.into());
                }
                self.consumed_login_grants.insert(
                    grant.digest,
                    now + Duration::from_millis(grant.expires_at - time),
                );
            }
            _ => return Err(ACCOUNT_LOGIN_REQUIRED.into()),
        }
        self.unattended_generation = self.unattended_generation.wrapping_add(1);
        self.unattended_request = Some(UnattendedRequest {
            request_id: request_id.into(),
            binding,
            approved_until: None,
        });
        Ok((scope, self.unattended_generation))
    }

    fn check_unattended(&self, scope: &RemoteScope, generation: u64) -> bool {
        self.unattended_enabled
            && self.unattended_generation == generation
            && self.scope.as_ref() == Some(scope)
    }

    fn unattended_pending(&self, request_id: &str, time: u64) -> bool {
        self.is_visible()
            && self.unattended_request.as_ref().is_some_and(|reserved| {
                reserved.request_id == request_id
                    && reserved.approved_until.is_none()
                    && self.incoming.get(request_id).is_some_and(|request| {
                        request.expires_at > time
                            && request.binding == reserved.binding
                            && match &request.binding.login_grant {
                                LoginGrant::Absent => true,
                                LoginGrant::Verified(grant) => grant.is_live(time),
                                LoginGrant::Invalid => false,
                            }
                    })
                    && self.trusts_unattended_peer(&reserved.binding)
            })
    }

    fn prepare_rejection(
        &mut self,
        request_id: &str,
        time: u64,
        clock: Instant,
        wait_for_worker: bool,
    ) -> Option<RequestBinding> {
        if !self.is_visible()
            || self
                .unattended_request
                .as_ref()
                .is_some_and(|reserved| reserved.request_id == request_id)
        {
            return None;
        }
        let incoming = self.incoming.get_mut(request_id)?;
        if incoming.expires_at <= time
            || incoming
                .next_rejection
                .is_some_and(|retry_at| retry_at > clock)
            || (wait_for_worker
                && clock.saturating_duration_since(incoming.first_observed)
                    < WORKER_RESPONSE_WINDOW)
        {
            return None;
        }
        incoming.next_rejection = Some(clock + REJECTION_INTERVAL);
        Some(incoming.binding.clone())
    }

    fn trusts_unattended_peer(&self, binding: &RequestBinding) -> bool {
        self.directory.as_ref().is_some_and(|directory| {
            directory.devices.iter().any(|device| {
                device.device_id == binding.viewer_device_id
                    && device.fingerprint == binding.viewer_fingerprint
            })
        })
    }

    fn record_unattended_approval(
        &mut self,
        request: &RemoteAssistanceRequest,
        request_id: &str,
    ) -> Result<bool, String> {
        if !self.is_visible()
            || request.request_id != request_id
            || request.status != RequestStatus::Approved
            || request
                .connection
                .as_ref()
                .is_none_or(|grant| grant.role != Role::Host)
        {
            return Err(INVALID.into());
        }
        let reserved = self
            .unattended_request
            .as_mut()
            .filter(|reserved| {
                reserved.request_id == request_id
                    && reserved.approved_until.is_none()
                    && reserved.binding == request.binding
            })
            .ok_or(RELOAD)?;
        reserved.approved_until = Some(Instant::now() + UNATTENDED_LEASE);
        Ok(self.update_request(request, false))
    }

    fn allows_unattended(&self, request_id: &str) -> bool {
        self.unattended_enabled
            && self.scope.is_some()
            && self.is_visible()
            && self.unattended_request.as_ref().is_some_and(|request| {
                request.request_id == request_id
                    && request
                        .approved_until
                        .is_some_and(|until| until > Instant::now())
                    && self.trusts_unattended_peer(&request.binding)
            })
    }

    fn pending(&self, time: u64) -> Vec<RemoteAssistanceIncoming> {
        if !self.is_visible() {
            return Vec::new();
        }
        self.incoming
            .values()
            .filter(|request| request.expires_at > time)
            .map(|request| request.summary.clone())
            .collect()
    }
}

impl MobileCompanionState {
    pub(crate) async fn lolicode_account_transition(&self) -> MutexGuard<'_, ()> {
        self.0.account.remote.credentials.lock().await
    }

    pub(in crate::services::mobile_companion) fn restore_remote_assistance(&self, app: &AppHandle) {
        #[cfg(windows)]
        {
            let app = app.clone();
            let state = self.clone();
            tauri::async_runtime::spawn(async move {
                let _transition = state.lolicode_account_transition().await;
                let Some(account) = app.try_state::<LolicodeAccountState>() else {
                    return;
                };
                let id = account
                    .status(false)
                    .await
                    .account
                    .map(|account| account.id);
                state.sync_remote_assistance_account(&app, id).await;
            });
        }
        #[cfg(not(windows))]
        let _ = app;
    }

    /// The caller serializes restoration and site account changes with the transition lock.
    pub(crate) async fn sync_remote_assistance_account(
        &self,
        app: &AppHandle,
        account_id: Option<String>,
    ) {
        let remote = &self.0.account.remote;
        let (previous, was_visible, scope) = {
            let mut runtime = remote.runtime.lock().await;
            let host = unattended_host();
            let preference_path = get_device_config_dir().join(UNATTENDED_PREFERENCE);
            let preference = read_unattended_choice(&preference_path);
            runtime.unattended_preference_explicitly_enabled = matches!(preference, Ok(Some(true)));
            let allow_unattended = account_id.as_deref().is_some_and(|id| {
                let (mode, _, _) = account_login_policy(
                    id,
                    host,
                    runtime.unattended_preference_explicitly_enabled,
                );
                mode == AccountLoginMode::Legacy || mode.allows_account_login()
            }) && host != UnattendedHost::Unsupported
                && preference.is_ok_and(|choice| choice.unwrap_or(true));
            let Some((previous, was_visible)) =
                runtime.change_account(account_id, allow_unattended)
            else {
                return;
            };
            remote.changes.send_replace(runtime.generation);
            (previous, was_visible, runtime.scope.clone())
        };
        if previous.is_some() {
            revoke_remote_assistance_input();
            remote_desktop_capture::revoke();
        }
        emit_remote_assistance(app, "remote-assistance-account-changed", ());
        if let Some(previous) = previous {
            if was_visible {
                let _ = tokio::time::timeout(Duration::from_secs(3), async {
                    let _gate = self.0.account.gate.lock().await;
                    let ticket = self.0.account.runtime.lock().await.ticket.clone();
                    if let Some(ticket) =
                        ticket.filter(|ticket| ticket.account_id == previous.account_id)
                    {
                        let _ = self.remove_assistance_presence(&ticket).await;
                    }
                })
                .await;
            }
        }
        #[cfg(windows)]
        if let Some(scope) = scope {
            let state = self.clone();
            let app = app.clone();
            let mut changes = remote.changes.subscribe();
            tauri::async_runtime::spawn(async move {
                let mut retry = HEARTBEAT;
                while *changes.borrow_and_update() == scope.generation {
                    let delay = match state.refresh_remote_assistance_presence(&app, &scope).await {
                        Ok(_) => {
                            state.reject_when_unavailable(&app, &scope).await;
                            retry = HEARTBEAT;
                            HEARTBEAT
                        }
                        Err(error) => {
                            let mut runtime = state.0.account.remote.runtime.lock().await;
                            if runtime.scope.as_ref() != Some(&scope) {
                                return;
                            }
                            let unconfigured = error == UNCONFIGURED;
                            runtime.last_error = Some(error);
                            if unconfigured {
                                Duration::from_secs(120)
                            } else {
                                retry = (retry * 2).min(Duration::from_secs(45));
                                retry
                            }
                        }
                    };
                    tokio::select! {
                        _ = changes.changed() => {},
                        _ = tokio::time::sleep(delay) => {},
                    }
                }
            });
        }
        #[cfg(not(windows))]
        let _ = scope;
    }

    pub(crate) async fn remote_assistance_incoming(&self) -> Vec<RemoteAssistanceIncoming> {
        self.0.account.remote.runtime.lock().await.pending(now())
    }

    pub(crate) async fn remote_assistance_unattended_setting(
        &self,
    ) -> RemoteAssistanceUnattendedSetting {
        let runtime = self.0.account.remote.runtime.lock().await;
        unattended_setting(&runtime)
    }

    pub(crate) async fn set_remote_assistance_unattended(
        &self,
        app: &AppHandle,
        enabled: bool,
    ) -> Result<RemoteAssistanceUnattendedSetting, String> {
        let _enrolling = self
            .0
            .account
            .remote
            .elevated_enrollment
            .try_lock()
            .map_err(|_| RELOAD)?;
        let (cleanup, setting, result) = {
            let mut runtime = self.0.account.remote.runtime.lock().await;
            let result = persist_unattended_preference(runtime.scope.as_ref(), enabled);
            if result.is_ok() {
                runtime.unattended_preference_explicitly_enabled = enabled;
            }
            let scope = runtime.scope.clone();
            let setting = unattended_setting(&runtime);
            let cleanup = runtime
                .set_unattended(
                    result.is_ok() && setting.enabled && setting.available && scope.is_some(),
                )
                .zip(scope);
            emit_remote_assistance(app, "remote-assistance-unattended-changed", setting.clone());
            (cleanup, setting, result)
        };
        self.end_elevated_or_standard_session(app, cleanup);
        result.map(|_| setting)
    }

    #[cfg(windows)]
    pub(crate) async fn set_remote_assistance_account_login<F, Fut>(
        &self,
        app: &AppHandle,
        enabled: bool,
        confirm: F,
    ) -> Result<RemoteAssistanceUnattendedSetting, String>
    where
        F: FnOnce(String) -> Fut,
        Fut: Future<Output = bool>,
    {
        let host = unattended_host();
        if host == UnattendedHost::Unsupported
            || (enabled && !remote_login_grant::issuer_available())
        {
            return Err(ACCOUNT_LOGIN_UNAVAILABLE.into());
        }
        let remote = &self.0.account.remote;
        let _enrolling = remote.elevated_enrollment.try_lock().map_err(|_| RELOAD)?;
        let scope = {
            let runtime = remote.runtime.lock().await;
            if enabled && (runtime.unattended_in_use() || !can_confirm_account_login()) {
                return Err(ACCOUNT_LOGIN_UNAVAILABLE.into());
            }
            runtime.scope.clone().ok_or(ACCOUNT_REQUIRED)?
        };
        if enabled && !confirm(scope.account_id.clone()).await {
            return Err(ACCOUNT_LOGIN_DECLINED.into());
        }
        let (cleanup, result) = {
            let mut runtime = remote.runtime.lock().await;
            if runtime.scope.as_ref() != Some(&scope)
                || unattended_host() != host
                || (enabled && (runtime.unattended_in_use() || !can_confirm_account_login()))
            {
                return Err(RELOAD.into());
            }
            let result = save_account_login(&scope.account_id, host, enabled).and_then(|()| {
                if enabled {
                    write_json_file_private(
                        &get_device_config_dir().join(UNATTENDED_PREFERENCE),
                        &true,
                    )
                    .map_err(|_| ACCOUNT_LOGIN_UNAVAILABLE.to_owned())?;
                }
                Ok(())
            });
            let cleanup = runtime
                .revoke_unattended()
                .map(|request| (request.request_id, scope));
            let mut setting = unattended_setting(&runtime);
            if result.is_err() {
                setting.enabled = false;
            }
            runtime.set_unattended(setting.enabled && setting.available);
            emit_remote_assistance(app, "remote-assistance-unattended-changed", setting.clone());
            (cleanup, result.map(|_| setting))
        };
        self.end_elevated_or_standard_session(app, cleanup);
        result
    }

    fn end_elevated_or_standard_session(
        &self,
        app: &AppHandle,
        cleanup: Option<(String, RemoteScope)>,
    ) {
        if let Some((request_id, scope)) = cleanup {
            revoke_unattended_session();
            let state = self.clone();
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let _ = state
                    .finish_assistance_request(&app, &scope, &request_id)
                    .await;
            });
        }
    }

    #[cfg(windows)]
    pub(crate) async fn remote_assistance_authorize_elevated_device<F, Fut>(
        &self,
        app: &AppHandle,
        device_id: &str,
        confirm: F,
    ) -> Result<RemoteAssistanceUnattendedSetting, String>
    where
        F: FnOnce(String, String) -> Fut,
        Fut: Future<Output = bool>,
    {
        if !keys::uuid(device_id) || !can_confirm_elevated_device() {
            return Err(DEVICE_AUTHORIZATION_REQUIRED.into());
        }
        let remote = &self.0.account.remote;
        let _enrolling = remote.elevated_enrollment.try_lock().map_err(|_| RELOAD)?;
        let (scope, device) = remote.runtime.lock().await.elevated_candidate(device_id)?;
        let existing = crate::remote_assistance_trust::load_elevated_peers()?;
        if existing.len() >= crate::remote_assistance_trust::MAX_ELEVATED_PEERS
            || existing
                .iter()
                .any(|peer| peer.account_id == scope.account_id && peer.device_id == device_id)
        {
            return Err(DEVICE_AUTHORIZATION_EXISTS.into());
        }
        if !confirm(device.device_name, device.fingerprint.clone()).await {
            return Err(DEVICE_AUTHORIZATION_DECLINED.into());
        }
        let runtime = remote.runtime.lock().await;
        let (current_scope, current_device) = runtime.elevated_candidate(device_id)?;
        if scope != current_scope
            || current_device.fingerprint != device.fingerprint
            || !can_confirm_elevated_device()
        {
            return Err(RELOAD.into());
        }
        let existing = crate::remote_assistance_trust::load_elevated_peers()?;
        if existing.len() >= crate::remote_assistance_trust::MAX_ELEVATED_PEERS
            || existing
                .iter()
                .any(|peer| peer.account_id == scope.account_id && peer.device_id == device_id)
        {
            return Err(DEVICE_AUTHORIZATION_EXISTS.into());
        }
        crate::remote_assistance_trust::save_elevated_peer(
            &crate::remote_assistance_trust::ElevatedPeer {
                account_id: scope.account_id,
                device_id: current_device.device_id,
                fingerprint: current_device.fingerprint,
                enabled: true,
            },
        )?;
        let setting = unattended_setting(&runtime);
        emit_remote_assistance(app, "remote-assistance-unattended-changed", setting.clone());
        Ok(setting)
    }

    #[cfg(windows)]
    pub(crate) async fn remote_assistance_revoke_elevated_device(
        &self,
        app: &AppHandle,
        device_id: Option<&str>,
    ) -> Result<RemoteAssistanceUnattendedSetting, String> {
        if let Some(id) = device_id {
            if !keys::uuid(id) {
                return Err(INVALID.into());
            }
        }
        if unattended_host() != UnattendedHost::Elevated {
            return Err(DEVICE_AUTHORIZATION_REQUIRED.into());
        }
        let remote = &self.0.account.remote;
        let _enrolling = remote.elevated_enrollment.try_lock().map_err(|_| RELOAD)?;
        let (cleanup, result) = {
            let mut runtime = remote.runtime.lock().await;
            let cleanup = runtime
                .revoke_unattended()
                .map(|request| request.request_id)
                .zip(runtime.scope.clone());
            revoke_unattended_session();
            let account_id = runtime.scope.as_ref().map(|scope| scope.account_id.as_str());
            let result = crate::remote_assistance_trust::revoke_elevated_peer(account_id, device_id);
            if result.is_err() {
                runtime.set_unattended(false);
            }
            let setting = unattended_setting(&runtime);
            emit_remote_assistance(app, "remote-assistance-unattended-changed", setting.clone());
            (cleanup, result.map(|_| setting))
        };
        self.end_elevated_or_standard_session(app, cleanup);
        result
    }

    pub(crate) async fn remote_assistance_allows_unattended(&self, request_id: &str) -> bool {
        let runtime = self.0.account.remote.runtime.lock().await;
        runtime.allows_unattended(request_id)
            && self.permits_unattended_peer(
                &runtime,
                runtime
                    .unattended_request
                    .as_ref()
                    .map(|request| &request.binding),
            )
    }

    fn permits_unattended_peer(
        &self,
        runtime: &RemoteRuntime,
        binding: Option<&RequestBinding>,
    ) -> bool {
        let (Some(scope), Some(binding)) = (runtime.scope.as_ref(), binding) else {
            return false;
        };
        let Ok(_available) = self.0.account.remote.elevated_enrollment.try_lock() else {
            return false;
        };
        let host = unattended_host();
        let (mode, legacy_peers, _) = account_login_policy(
            &scope.account_id,
            host,
            runtime.unattended_preference_explicitly_enabled,
        );
        if host == UnattendedHost::Unsupported
            || ((host == UnattendedHost::Elevated || mode.allows_account_login())
                && !active_local_desktop())
        {
            return false;
        }
        let legacy_permitted = (mode == AccountLoginMode::Legacy
            && host == UnattendedHost::Standard)
            || runtime.elevated_binding_matches(Some(binding), &legacy_peers);
        mode.permits(&binding.login_grant, legacy_permitted)
    }

    async fn remote_assistance_scope(&self) -> Result<RemoteScope, String> {
        self.0
            .account
            .remote
            .runtime
            .lock()
            .await
            .scope
            .clone()
            .ok_or_else(|| ACCOUNT_REQUIRED.into())
    }

    async fn check_remote_assistance_scope(&self, scope: &RemoteScope) -> Result<(), String> {
        if self.0.account.remote.runtime.lock().await.scope.as_ref() == Some(scope) {
            Ok(())
        } else {
            Err(ACCOUNT_REQUIRED.into())
        }
    }

    /// Acquires only native credentials. The mobile readiness setting does not gate desktop help.
    async fn assistance_identity_ticket(
        &self,
        app: &AppHandle,
        scope: &RemoteScope,
        epoch: u64,
    ) -> Result<(Arc<Identity>, Ticket), String> {
        let (account_id, bearer) = app
            .state::<LolicodeAccountState>()
            .relay_credential(Some(&scope.account_id))
            .await
            .map_err(|_| ACCOUNT_REQUIRED)?;
        self.check_epoch(epoch).map_err(|_| ACCOUNT_REQUIRED)?;
        self.check_remote_assistance_scope(scope).await?;
        {
            let runtime = self.0.account.runtime.lock().await;
            if runtime
                .account_id
                .as_ref()
                .is_some_and(|id| id != &account_id)
            {
                return Err(ACCOUNT_REQUIRED.into());
            }
        }
        let identity = self
            .identity(&account_id, epoch)
            .await
            .map_err(|_| UNAVAILABLE)?;
        self.check_epoch(epoch).map_err(|_| ACCOUNT_REQUIRED)?;
        let existing = self.0.account.runtime.lock().await.ticket.clone();
        if let Some(ticket) = existing.filter(|ticket| {
            ticket.account_id == account_id
                && identity.matches(&ticket.device)
                && ticket.expires_at > now() + 120_000
        }) {
            return Ok((identity, ticket));
        }
        let ticket = self
            .issue_desktop_ticket(&identity, &account_id, &bearer)
            .await
            .map_err(map_api_error)?;
        self.check_remote_assistance_scope(scope).await?;
        let mut runtime = self.0.account.runtime.lock().await;
        self.check_epoch(epoch).map_err(|_| ACCOUNT_REQUIRED)?;
        runtime.account_id = Some(account_id);
        runtime.ticket = Some(ticket.clone());
        Ok((identity, ticket))
    }

    async fn assistance_api(
        &self,
        app: &AppHandle,
        scope: &RemoteScope,
        epoch: u64,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<(Arc<Identity>, Ticket, Value), String> {
        let (identity, ticket) = self.assistance_identity_ticket(app, scope, epoch).await?;
        self.check_remote_assistance_scope(scope).await?;
        let first = self
            .0
            .account
            .api
            .call(method.clone(), path, &ticket.token, body.clone())
            .await;
        if first
            .as_ref()
            .err()
            .is_some_and(|error| error == EXPIRED_TICKET)
        {
            let mut runtime = self.0.account.runtime.lock().await;
            self.check_epoch(epoch).map_err(|_| ACCOUNT_REQUIRED)?;
            runtime.ticket = None;
            drop(runtime);
            let (identity, ticket) = self.assistance_identity_ticket(app, scope, epoch).await?;
            self.check_remote_assistance_scope(scope).await?;
            let result = self
                .0
                .account
                .api
                .call(method, path, &ticket.token, body)
                .await
                .map_err(map_api_error)?;
            return Ok((identity, ticket, result));
        }
        Ok((identity, ticket, first.map_err(map_api_error)?))
    }

    pub(crate) async fn remote_assistance_presence(
        &self,
        app: &AppHandle,
    ) -> Result<RemoteAssistancePresence, String> {
        if cfg!(windows) {
            return self
                .0
                .account
                .remote
                .runtime
                .lock()
                .await
                .cached_directory(now());
        }
        let scope = self.remote_assistance_scope().await?;
        self.refresh_remote_assistance_presence(app, &scope).await
    }

    async fn refresh_remote_assistance_presence(
        &self,
        app: &AppHandle,
        scope: &RemoteScope,
    ) -> Result<RemoteAssistancePresence, String> {
        let _gate = self.0.account.gate.lock().await;
        self.check_remote_assistance_scope(scope).await?;
        let (epoch, _) = self.account_lifetime();
        let options = if cfg!(windows) {
            json!({"includeViewerDevices": true})
        } else {
            json!({})
        };
        let (identity, ticket, body) = self
            .assistance_api(app, scope, epoch, Method::POST, PRESENCE, Some(options))
            .await?;
        if self.check_remote_assistance_scope(scope).await.is_err() {
            // The heartbeat may have arrived just as the account was fenced.
            self.remove_assistance_presence(&ticket).await.ok();
            return Err(ACCOUNT_REQUIRED.into());
        }
        self.check_epoch(epoch).map_err(|_| ACCOUNT_REQUIRED)?;
        let validated = serde_json::from_value(body)
            .map_err(|_| INVALID.to_owned())
            .and_then(|reply| project_presence(reply, &identity, &ticket.account_id, now()));
        let projection = match validated {
            Ok(projection) => projection,
            Err(error) => {
                self.remove_assistance_presence(&ticket).await.ok();
                return Err(error);
            }
        };
        let mut runtime = self.0.account.remote.runtime.lock().await;
        if runtime.scope.as_ref() != Some(scope) {
            drop(runtime);
            self.remove_assistance_presence(&ticket).await.ok();
            return Err(ACCOUNT_REQUIRED.into());
        }
        let (notices, changed) = runtime.record_presence(&projection, now());
        for notice in notices {
            emit_remote_assistance(app, "remote-assistance-incoming", notice);
        }
        if changed {
            emit_remote_assistance(app, "remote-assistance-incoming-changed", ());
        }
        if runtime.unattended_request.as_ref().is_some_and(|request| {
            request.approved_until.is_some() && !runtime.trusts_unattended_peer(&request.binding)
        }) {
            runtime.unattended_request = None;
            revoke_unattended_session();
        }
        Ok(projection)
    }

    pub(crate) async fn remote_assistance_offline(&self) -> Result<(), String> {
        // Retain compatibility with earlier renderers that call this when
        // their settings panel closes. Windows publication is account-owned.
        if cfg!(windows) {
            return Ok(());
        }
        let _gate = self.0.account.gate.lock().await;
        let account = {
            let mut runtime = self.0.account.remote.runtime.lock().await;
            let was_visible = runtime.visible_until.take().is_some();
            runtime.incoming.clear();
            runtime
                .scope
                .as_ref()
                .filter(|_| was_visible)
                .map(|scope| scope.account_id.clone())
        };
        if let Some(account) = account {
            let ticket = self.0.account.runtime.lock().await.ticket.clone();
            if let Some(ticket) = ticket.filter(|ticket| ticket.account_id == account) {
                self.remove_assistance_presence(&ticket).await?;
            }
        }
        Ok(())
    }

    async fn remove_assistance_presence(&self, ticket: &Ticket) -> Result<(), String> {
        let response = tokio::time::timeout(
            Duration::from_secs(3),
            self.0
                .account
                .api
                .call(Method::DELETE, PRESENCE, &ticket.token, None),
        )
        .await
        .map_err(|_| UNAVAILABLE)?
        .map_err(map_api_error)?;
        if response["ok"] != true {
            return Err(INVALID.into());
        }
        Ok(())
    }

    // Request actions are serialized by the caller on the account gate.
    async fn post_assistance_request_action(
        &self,
        app: &AppHandle,
        path: &str,
        action: Value,
        role: Role,
        scope: &RemoteScope,
    ) -> Result<RemoteAssistanceRequest, String> {
        {
            let runtime = self.0.account.remote.runtime.lock().await;
            if runtime.scope.as_ref() != Some(scope) || !runtime.is_visible() {
                return Err(OFFLINE.into());
            }
        }
        let (epoch, _) = self.account_lifetime();
        let (identity, ticket, body) = self
            .assistance_api(app, scope, epoch, Method::POST, path, Some(action))
            .await?;
        self.check_epoch(epoch).map_err(|_| ACCOUNT_REQUIRED)?;
        self.check_remote_assistance_scope(scope).await?;
        let reply: RequestReply = serde_json::from_value(body).map_err(|_| INVALID)?;
        let caller = match role {
            Role::Host => &reply.host,
            Role::Viewer => &reply.viewer,
        };
        if !identity.matches(caller) {
            return Err(INVALID.into());
        }
        project_request(reply, &identity, &ticket.account_id, now())
    }

    pub(crate) async fn remote_assistance_request(
        &self,
        app: &AppHandle,
        host_device_id: &str,
    ) -> Result<RemoteAssistanceRequest, String> {
        if !keys::uuid(host_device_id) {
            return Err(INVALID.into());
        }
        let scope = self.remote_assistance_scope().await?;
        let _gate = self.0.account.gate.lock().await;
        let host_fingerprint = {
            let runtime = self.0.account.remote.runtime.lock().await;
            if runtime.scope.as_ref() != Some(&scope) || !runtime.is_visible() {
                return Err(OFFLINE.into());
            }
            runtime
                .directory
                .as_ref()
                .and_then(|directory| {
                    directory
                        .devices
                        .iter()
                        .find(|device| {
                            device.device_id == host_device_id && device.kind == "desktop"
                        })
                        .map(|device| device.fingerprint.clone())
                })
        };
        let login_grant = if let Some(host_fingerprint) = host_fingerprint {
            let (epoch, _) = self.account_lifetime();
            let (identity, _) = self.assistance_identity_ticket(app, &scope, epoch).await?;
            app.state::<LolicodeAccountState>()
                .authorize_remote_device_connection(
                    &scope.account_id,
                    host_device_id,
                    &host_fingerprint,
                    &identity.device_id,
                    &identity.fingerprint,
                )
                .await?
        } else {
            None
        };
        let action = match login_grant {
            Some(grant) => json!({ "hostDeviceId": host_device_id, "loginGrant": grant }),
            None => json!({ "hostDeviceId": host_device_id }),
        };
        let request = self
            .post_assistance_request_action(app, REQUESTS, action, Role::Viewer, &scope)
            .await?;
        if request.host.device_id != host_device_id || request.status != RequestStatus::Pending {
            return Err(INVALID.into());
        }
        self.cache_assistance_request(app, &scope, &request, true)
            .await?;
        Ok(request)
    }

    pub(crate) async fn remote_assistance_decide(
        &self,
        app: &AppHandle,
        request_id: &str,
        accept: bool,
    ) -> Result<RemoteAssistanceRequest, String> {
        if accept {
            return Err(ACCOUNT_AUTO_ONLY.into());
        }
        if !keys::uuid(request_id) {
            return Err(INVALID.into());
        }
        let scope = self.remote_assistance_scope().await?;
        self.reject_pending_assistance(app, &scope, request_id, false)
            .await?
            .ok_or_else(|| RELOAD.into())
    }

    pub(crate) async fn remote_assistance_reject_unattended(
        &self,
        app: &AppHandle,
        request_id: &str,
    ) -> Result<(), String> {
        if !keys::uuid(request_id) {
            return Err(INVALID.into());
        }
        let scope = self.remote_assistance_scope().await?;
        self.reject_pending_assistance(app, &scope, request_id, false)
            .await?;
        Ok(())
    }

    #[cfg(windows)]
    async fn reject_when_unavailable(&self, app: &AppHandle, scope: &RemoteScope) {
        let request_id = {
            let runtime = self.0.account.remote.runtime.lock().await;
            if runtime.scope.as_ref() != Some(scope) {
                return;
            }
            // The relay allows only one live request involving this desktop.
            runtime.incoming.keys().next().cloned()
        };
        if let Some(request_id) = request_id {
            let _ = self
                .reject_pending_assistance(app, scope, &request_id, true)
                .await;
        }
    }

    async fn reject_pending_assistance(
        &self,
        app: &AppHandle,
        scope: &RemoteScope,
        request_id: &str,
        from_heartbeat: bool,
    ) -> Result<Option<RemoteAssistanceRequest>, String> {
        let _gate = self.0.account.gate.lock().await;
        let binding = {
            let mut runtime = self.0.account.remote.runtime.lock().await;
            if runtime.scope.as_ref() != Some(scope) {
                return Ok(None);
            }
            let wait_for_worker = from_heartbeat
                && runtime.unattended_enabled
                && self.permits_unattended_peer(
                    &runtime,
                    runtime
                        .incoming
                        .get(request_id)
                        .map(|request| &request.binding),
                )
                && active_local_desktop()
                && app
                    .get_webview_window(
                        crate::remote_assistance_host::REMOTE_ASSISTANCE_HOST_WINDOW,
                    )
                    .is_some();
            let Some(binding) =
                runtime.prepare_rejection(request_id, now(), Instant::now(), wait_for_worker)
            else {
                return Ok(None);
            };
            binding
        };
        let request = match self
            .post_assistance_request_action(
                app,
                &format!("{REQUESTS}/{request_id}/decision"),
                json!({"accept": false}),
                Role::Host,
                scope,
            )
            .await
        {
            Ok(request) => request,
            Err(error) if error == RELOAD => return Ok(None),
            Err(error) => return Err(error),
        };
        if request.request_id != request_id
            || request.status != RequestStatus::Rejected
            || request.binding != binding
        {
            return Err(INVALID.into());
        }
        self.cache_assistance_request(app, scope, &request, false)
            .await?;
        Ok(Some(request))
    }

    pub(crate) async fn remote_assistance_accept_unattended(
        &self,
        app: &AppHandle,
        request_id: &str,
    ) -> Result<RemoteAssistanceRequest, String> {
        if !keys::uuid(request_id) {
            return Err(INVALID.into());
        }
        if !unattended_available() {
            return Err("remoteAssistanceUnattendedPrivileges".into());
        }
        let _gate = self.0.account.gate.lock().await;
        let (scope, generation) = {
            let mut runtime = self.0.account.remote.runtime.lock().await;
            if !self.permits_unattended_peer(
                &runtime,
                runtime
                    .incoming
                    .get(request_id)
                    .map(|request| &request.binding),
            ) {
                return Err(DEVICE_AUTHORIZATION_REQUIRED.into());
            }
            runtime.reserve_unattended(request_id, now())?
        };
        let result = self
            .approve_reserved_assistance(app, &scope, generation, request_id)
            .await;
        if result.is_err() {
            let mut runtime = self.0.account.remote.runtime.lock().await;
            if runtime.check_unattended(&scope, generation) {
                runtime.unattended_request = None;
            }
        }
        result
    }

    async fn approve_reserved_assistance(
        &self,
        app: &AppHandle,
        scope: &RemoteScope,
        generation: u64,
        request_id: &str,
    ) -> Result<RemoteAssistanceRequest, String> {
        if !active_local_desktop() {
            return Err(OFFLINE.into());
        }
        {
            let runtime = self.0.account.remote.runtime.lock().await;
            if !runtime.check_unattended(scope, generation)
                || !runtime.unattended_pending(request_id, now())
                || !self.permits_unattended_peer(
                    &runtime,
                    runtime
                        .unattended_request
                        .as_ref()
                        .map(|request| &request.binding),
                )
            {
                return Err(RELOAD.into());
            }
        }
        let (epoch, _) = self.account_lifetime();
        let path = format!("{REQUESTS}/{request_id}");
        let (identity, ticket, body) = self
            .assistance_api(
                app,
                scope,
                epoch,
                Method::POST,
                &format!("{path}/decision"),
                Some(json!({"accept": true})),
            )
            .await?;
        let reply = serde_json::from_value(body)
            .map_err(|_| INVALID.to_owned())
            .and_then(|reply| project_request(reply, &identity, &ticket.account_id, now()));
        let outcome = {
            let mut runtime = self.0.account.remote.runtime.lock().await;
            if self.check_epoch(epoch).is_err()
                || !runtime.check_unattended(scope, generation)
                || !active_local_desktop()
                || !self.permits_unattended_peer(
                    &runtime,
                    runtime
                        .unattended_request
                        .as_ref()
                        .map(|request| &request.binding),
                )
            {
                Err(RELOAD.into())
            } else {
                reply.and_then(|request| {
                    if !runtime.unattended_pending(request_id, now()) {
                        return Err(RELOAD.into());
                    }
                    if runtime.record_unattended_approval(&request, request_id)? {
                        emit_remote_assistance(app, "remote-assistance-incoming-changed", ());
                    }
                    Ok(request)
                })
            }
        };
        if outcome.is_err() {
            // Never use a replacement account's credentials to cancel this approval.
            let _ = tokio::time::timeout(
                Duration::from_secs(3),
                self.0
                    .account
                    .api
                    .call(Method::DELETE, &path, &ticket.token, None),
            )
            .await;
        }
        outcome
    }

    pub(crate) async fn remote_assistance_finish(
        &self,
        app: &AppHandle,
        request_id: &str,
        unattended_only: bool,
    ) -> Result<(), String> {
        if !keys::uuid(request_id) {
            return Err(INVALID.into());
        }
        let scope = self.remote_assistance_scope().await?;
        {
            let mut runtime = self.0.account.remote.runtime.lock().await;
            if runtime.scope.as_ref() != Some(&scope) {
                return Err(ACCOUNT_REQUIRED.into());
            }
            match runtime.take_unattended_request(request_id) {
                Some(request) if request.approved_until.is_some() => revoke_unattended_session(),
                None if unattended_only => return Err(RELOAD.into()),
                _ => {}
            }
        }
        self.finish_assistance_request(app, &scope, request_id)
            .await
    }

    async fn finish_assistance_request(
        &self,
        app: &AppHandle,
        scope: &RemoteScope,
        request_id: &str,
    ) -> Result<(), String> {
        let _gate = self.0.account.gate.lock().await;
        self.check_remote_assistance_scope(scope).await?;
        let (epoch, _) = self.account_lifetime();
        let (_, _, value) = self
            .assistance_api(
                app,
                scope,
                epoch,
                Method::DELETE,
                &format!("{REQUESTS}/{request_id}"),
                None,
            )
            .await?;
        self.check_epoch(epoch).map_err(|_| ACCOUNT_REQUIRED)?;
        self.check_remote_assistance_scope(scope).await?;
        if value["ok"] != true {
            return Err(INVALID.into());
        }
        let mut runtime = self.0.account.remote.runtime.lock().await;
        if runtime.scope.as_ref() != Some(scope) {
            return Err(ACCOUNT_REQUIRED.into());
        }
        if runtime.remove_request(request_id) {
            emit_remote_assistance(app, "remote-assistance-incoming-changed", ());
        }
        Ok(())
    }

    async fn cache_assistance_request(
        &self,
        app: &AppHandle,
        scope: &RemoteScope,
        request: &RemoteAssistanceRequest,
        initiated: bool,
    ) -> Result<(), String> {
        let mut runtime = self.0.account.remote.runtime.lock().await;
        if runtime.scope.as_ref() != Some(scope) {
            return Err(ACCOUNT_REQUIRED.into());
        }
        if runtime.update_request(request, initiated) {
            emit_remote_assistance(app, "remote-assistance-incoming-changed", ());
        }
        Ok(())
    }
}

fn revoke_unattended_session() {
    #[cfg(windows)]
    crate::commands::remote_assistance::revoke_remote_assistance_window_input(
        crate::remote_assistance_host::REMOTE_ASSISTANCE_HOST_WINDOW,
    );
    remote_desktop_capture::revoke();
}

fn emit_remote_assistance(app: &AppHandle, event: &str, payload: impl Serialize + Clone) {
    #[cfg(windows)]
    let _ = app.emit_to(
        crate::remote_assistance_host::REMOTE_ASSISTANCE_HOST_WINDOW,
        event,
        payload.clone(),
    );
    let _ = app.emit_to("main", event, payload);
}

fn read_unattended_choice(path: &Path) -> Result<Option<bool>, ()> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map(Some).map_err(|_| ()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(()),
    }
}

fn read_unattended_preference(path: &Path) -> bool {
    read_unattended_choice(path).is_ok_and(|choice| choice.unwrap_or(true))
}

#[cfg(windows)]
pub(crate) fn unattended_preference_enabled() -> bool {
    read_unattended_preference(&get_device_config_dir().join(UNATTENDED_PREFERENCE))
}

fn unattended_host() -> UnattendedHost {
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::{
            RemoteDesktop::ProcessIdToSessionId, Threading::GetCurrentProcessId,
        };
        let mut session = 0;
        if crate::commands::remote_assistance::has_standard_input_privileges()
            && unsafe { ProcessIdToSessionId(GetCurrentProcessId(), &mut session) } != 0
            && session != 0
        {
            return UnattendedHost::Standard;
        }
        if crate::remote_assistance_trust::elevated_host_capable() {
            return UnattendedHost::Elevated;
        }
    }
    UnattendedHost::Unsupported
}

fn unattended_available() -> bool {
    unattended_host() != UnattendedHost::Unsupported
}

fn read_elevated_bindings() -> Vec<ElevatedBinding> {
    #[cfg(windows)]
    {
        crate::remote_assistance_trust::load_elevated_peers()
            .unwrap_or_default()
            .into_iter()
            .map(|peer| ElevatedBinding {
                account_id: peer.account_id,
                device_id: peer.device_id,
                fingerprint: peer.fingerprint,
                enabled: peer.enabled,
            })
            .collect()
    }
    #[cfg(not(windows))]
    Vec::new()
}

fn standard_account_login_path(account_id: &str) -> std::path::PathBuf {
    let channel = if crate::channel::is_development() {
        "dev"
    } else {
        "stable"
    };
    get_device_config_dir().join(format!(
        "remote-assistance-login-{channel}-{:x}.json",
        Sha256::digest(account_id.as_bytes())
    ))
}

fn account_login_preference(
    account_id: &str,
    host: UnattendedHost,
) -> Result<Option<bool>, String> {
    #[cfg(windows)]
    if host == UnattendedHost::Elevated {
        return crate::remote_assistance_trust::load_account_login(account_id);
    }
    match host {
        UnattendedHost::Standard => match fs::read(standard_account_login_path(account_id)) {
            Ok(bytes) if bytes.len() <= 16 => serde_json::from_slice(&bytes)
                .map(Some)
                .map_err(|_| ACCOUNT_LOGIN_UNAVAILABLE.into()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            _ => Err(ACCOUNT_LOGIN_UNAVAILABLE.into()),
        },
        UnattendedHost::Elevated | UnattendedHost::Unsupported => Ok(None),
    }
}

fn account_login_policy(
    account_id: &str,
    host: UnattendedHost,
    unattended_preference_explicitly_enabled: bool,
) -> (AccountLoginMode, Vec<ElevatedBinding>, bool) {
    let preference = account_login_preference(account_id, host);
    let configured = !matches!(preference, Ok(None));
    let legacy_peers = if !configured && host == UnattendedHost::Elevated {
        read_elevated_bindings()
            .into_iter()
            .filter(|binding| binding.account_id == account_id)
            .collect()
    } else {
        Vec::new()
    };
    let mode = effective_account_login_mode(
        preference,
        host,
        remote_login_grant::issuer_available(),
        unattended_preference_explicitly_enabled && legacy_peers.iter().any(|peer| peer.enabled),
    );
    (mode, legacy_peers, configured)
}

fn effective_account_login_mode(
    preference: Result<Option<bool>, String>,
    host: UnattendedHost,
    issuer_available: bool,
    previously_authorized: bool,
) -> AccountLoginMode {
    match preference {
        Ok(None)
            if host == UnattendedHost::Elevated && issuer_available && previously_authorized =>
        {
            AccountLoginMode::VerifiedWithLegacyPeer
        }
        Ok(None) if host == UnattendedHost::Standard && issuer_available => {
            AccountLoginMode::Disabled
        }
        Ok(None) => AccountLoginMode::Legacy,
        Ok(Some(false)) => AccountLoginMode::Disabled,
        Ok(Some(true)) if issuer_available => AccountLoginMode::Required,
        Ok(Some(true)) | Err(_) => AccountLoginMode::Unavailable,
    }
}

#[cfg(windows)]
fn save_account_login(account_id: &str, host: UnattendedHost, enabled: bool) -> Result<(), String> {
    match host {
        UnattendedHost::Standard => {
            write_json_file_private(&standard_account_login_path(account_id), &enabled)
                .map_err(|_| ACCOUNT_LOGIN_UNAVAILABLE.into())
        }
        UnattendedHost::Elevated => {
            crate::remote_assistance_trust::save_account_login(account_id, enabled)
        }
        UnattendedHost::Unsupported => Err(ACCOUNT_LOGIN_UNAVAILABLE.into()),
    }
}

fn unattended_setting(runtime: &RemoteRuntime) -> RemoteAssistanceUnattendedSetting {
    let host = unattended_host();
    let account_login_available =
        host != UnattendedHost::Unsupported && remote_login_grant::issuer_available();
    let (mode, legacy_peers, account_login_configured) = runtime
        .scope
        .as_ref()
        .map(|scope| {
            account_login_policy(
                &scope.account_id,
                host,
                runtime.unattended_preference_explicitly_enabled,
            )
        })
        .unwrap_or_else(|| {
            (
                effective_account_login_mode(Ok(None), host, account_login_available, false),
                Vec::new(),
                false,
            )
        });
    let requires_device_authorization =
        host == UnattendedHost::Elevated && mode == AccountLoginMode::Legacy;
    let authorized_device_ids: Vec<String> = if requires_device_authorization {
        legacy_peers
            .iter()
            .map(|binding| binding.device_id.clone())
            .collect()
    } else {
        Vec::new()
    };
    RemoteAssistanceUnattendedSetting {
        enabled: read_unattended_preference(&get_device_config_dir().join(UNATTENDED_PREFERENCE))
            && (mode == AccountLoginMode::Legacy || mode.allows_account_login())
            && (legacy_peers.is_empty() || legacy_peers.iter().any(|binding| binding.enabled)),
        available: host != UnattendedHost::Unsupported,
        requires_device_authorization,
        account_login_enabled: mode.allows_account_login(),
        account_login_available,
        account_login_configured,
        authorized_device_id: authorized_device_ids.first().cloned(),
        authorized_device_ids,
    }
}

fn persist_unattended_preference(scope: Option<&RemoteScope>, enabled: bool) -> Result<(), String> {
    let save_normal = || {
        write_json_file_private(
            &get_device_config_dir().join(UNATTENDED_PREFERENCE),
            &enabled,
        )
        .map_err(|_| UNAVAILABLE.to_owned())
    };
    #[cfg(windows)]
    if let Some(scope) = scope.filter(|_| unattended_host() == UnattendedHost::Elevated) {
        if account_login_preference(&scope.account_id, UnattendedHost::Elevated)?.is_some() {
            if !enabled {
                save_account_login(&scope.account_id, UnattendedHost::Elevated, false)?;
            }
            return save_normal();
        }
        if enabled {
            save_normal()?;
            return crate::remote_assistance_trust::set_elevated_peer_enabled(
                &scope.account_id,
                true,
            );
        }
        let protected =
            crate::remote_assistance_trust::set_elevated_peer_enabled(&scope.account_id, false);
        return protected.and(save_normal());
    }
    #[cfg(not(windows))]
    let _ = scope;
    save_normal()
}

#[cfg(windows)]
fn can_confirm_elevated_device() -> bool {
    unattended_host() == UnattendedHost::Elevated && can_confirm_account_login()
}

#[cfg(windows)]
fn can_confirm_account_login() -> bool {
    active_local_desktop() && crate::commands::remote_assistance::remote_assistance_input_is_idle()
}

fn active_local_desktop() -> bool {
    #[cfg(windows)]
    return remote_desktop_capture::active_local_desktop();
    #[cfg(not(windows))]
    false
}

fn map_api_error(error: String) -> String {
    match error.as_str() {
        UNCONFIGURED => UNCONFIGURED.into(),
        EXPIRED_TICKET => ACCOUNT_REQUIRED.into(),
        "请求状态已经改变，请刷新设备列表" => RELOAD.into(),
        _ => UNAVAILABLE.into(),
    }
}

fn valid_device(device: &Device, allowed_kinds: &[&str]) -> Result<(), String> {
    if !allowed_kinds.contains(&device.kind.as_str()) || keys::validate_device(device).is_err() {
        Err(INVALID.into())
    } else {
        Ok(())
    }
}

fn project_presence(
    reply: PresenceReply,
    identity: &Identity,
    account_id: &str,
    now: u64,
) -> Result<RemoteAssistancePresence, String> {
    if !identity.matches(&reply.device) || reply.devices.len() > 32 || reply.requests.len() > 64 {
        return Err(INVALID.into());
    }
    valid_device(&reply.device, &["desktop"])?;
    let mut device_ids = BTreeSet::new();
    let mut devices = Vec::with_capacity(reply.devices.len());
    for device in reply.devices {
        valid_device(&device, &["desktop", "phone"])?;
        if !device_ids.insert(device.device_id.clone()) {
            return Err(INVALID.into());
        }
        if device.device_id != identity.device_id {
            devices.push(device.into());
        } else if !identity.matches(&device) {
            return Err(INVALID.into());
        }
    }
    let mut requests = Vec::with_capacity(reply.requests.len());
    let mut request_ids = BTreeSet::new();
    for request in reply.requests {
        if !request_ids.insert(request.request_id.clone()) {
            return Err(INVALID.into());
        }
        if request.expires_at > now {
            requests.push(project_request(request, identity, account_id, now)?);
        }
    }
    Ok(RemoteAssistancePresence {
        device: reply.device.into(),
        devices,
        requests,
    })
}

fn project_request(
    request: RequestReply,
    identity: &Identity,
    account_id: &str,
    now: u64,
) -> Result<RemoteAssistanceRequest, String> {
    valid_device(&request.host, &["desktop"])?;
    valid_device(&request.viewer, &["desktop", "phone"])?;
    let is_host = identity.matches(&request.host);
    let is_viewer = identity.matches(&request.viewer);
    if request.account_id != account_id
        || !keys::uuid(&request.request_id)
        || is_host == is_viewer
        || request.host.device_id == request.viewer.device_id
        || request.host.fingerprint == request.viewer.fingerprint
        || request.expires_at <= now
        || request.expires_at.saturating_sub(now) > MAX_REPLY_LIFETIME_MS
    {
        return Err(INVALID.into());
    }
    let challenge: [u8; 32] = keys::decode(&request.challenge, 43)
        .map_err(|_| INVALID)?
        .try_into()
        .map_err(|_| INVALID)?;
    let login_grant = match &request.login_grant {
        LoginGrantWire::Absent => LoginGrant::Absent,
        LoginGrantWire::Signed(envelope) if is_host => remote_login_grant::verify(
            envelope,
            [
                &request.account_id,
                &request.host.device_id,
                &request.host.fingerprint,
                &request.viewer.device_id,
                &request.viewer.fingerprint,
                &request.request_id,
                &request.challenge,
            ],
            now,
        )
        .map_or(LoginGrant::Invalid, LoginGrant::Verified),
        _ => LoginGrant::Invalid,
    };
    let connection = match (&request.connection, request.status) {
        (Some(connection), RequestStatus::Approved) => {
            let (role, peer) = if is_host {
                (Role::Host, &request.viewer)
            } else {
                (Role::Viewer, &request.host)
            };
            validate_connection(connection, role, request.expires_at, now)?;
            let invite = derive_invite(identity, peer, &request, &connection.room, &challenge)?;
            Some(RemoteAssistanceConnection {
                room: connection.room.clone(),
                role,
                ticket: connection.ticket.clone(),
                server: connection.server.clone(),
                invite,
            })
        }
        (None, RequestStatus::Pending | RequestStatus::Rejected) => None,
        _ => return Err(INVALID.into()),
    };
    let binding = RequestBinding {
        viewer_device_id: request.viewer.device_id.clone(),
        viewer_fingerprint: request.viewer.fingerprint.clone(),
        challenge,
        login_grant,
    };
    Ok(RemoteAssistanceRequest {
        request_id: request.request_id,
        host: request.host.into(),
        viewer: request.viewer.into(),
        status: request.status,
        expires_at: request.expires_at,
        connection,
        binding,
    })
}

fn validate_connection(
    connection: &ConnectionReply,
    role: Role,
    expires_at: u64,
    now: u64,
) -> Result<(), String> {
    if connection.role != role || !keys::hex(&connection.room, 64) || connection.server.len() > 512
    {
        return Err(INVALID.into());
    }
    let url = url::Url::parse(&connection.server).map_err(|_| INVALID)?;
    if url.scheme() != "wss"
        || url.host_str().is_none()
        || url.path() == "/"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(INVALID.into());
    }
    let (expiry, mac) = connection
        .ticket
        .strip_prefix("lcr1.")
        .and_then(|rest| rest.split_once('.'))
        .ok_or(INVALID)?;
    let until = expiry.parse::<u64>().map_err(|_| INVALID)?;
    if expiry.len() < 10
        || expiry.len() > 13
        || until.to_string() != expiry
        || until <= now / 1000
        || until.abs_diff(expires_at / 1000) > 1
        || keys::decode(mac, 43).map_err(|_| INVALID)?.len() != 32
    {
        return Err(INVALID.into());
    }
    Ok(())
}

fn derive_invite(
    identity: &Identity,
    peer: &Device,
    request: &RequestReply,
    room: &str,
    challenge: &[u8],
) -> Result<String, String> {
    let bytes = keys::decode(&peer.public_key, 256).map_err(|_| INVALID)?;
    let public_key = PublicKey::from_public_key_der(&bytes).map_err(|_| INVALID)?;
    let shared = diffie_hellman(identity.key.to_nonzero_scalar(), public_key.as_affine());
    let transcript = [
        "lolicode-remote-assistance-account/1",
        &request.account_id,
        &request.request_id,
        room,
        &request.host.device_id,
        &request.host.fingerprint,
        &request.viewer.device_id,
        &request.viewer.fingerprint,
    ]
    .join("\n");
    let mut invite = [0u8; 32];
    hkdf::Hkdf::<Sha256>::new(Some(challenge), shared.raw_secret_bytes())
        .expand(transcript.as_bytes(), &mut invite)
        .map_err(|_| INVALID)?;
    Ok(format!("lcra1.{}", URL_SAFE_NO_PAD.encode(invite)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn device(identity: &Identity) -> Device {
        Device {
            device_id: identity.device_id.clone(),
            device_name: "test desktop".into(),
            kind: "desktop".into(),
            public_key: identity.public_key.clone(),
            fingerprint: identity.fingerprint.clone(),
            online: true,
            last_seen_at: 1_900_000_000_000,
        }
    }

    fn approved(host: &Identity, viewer: &Identity, role: Role) -> RequestReply {
        RequestReply {
            request_id: uuid::Uuid::new_v4().to_string(),
            account_id: "42".into(),
            challenge: URL_SAFE_NO_PAD.encode([17; 32]),
            host: device(host),
            viewer: device(viewer),
            status: RequestStatus::Approved,
            expires_at: 1_900_000_090_000,
            login_grant: LoginGrantWire::Absent,
            connection: Some(ConnectionReply {
                room: "a".repeat(64),
                role,
                ticket: format!("lcr1.1900000090.{}", URL_SAFE_NO_PAD.encode([19; 32])),
                server: "wss://lolicode.com/remote-assistance/signal".into(),
            }),
        }
    }

    #[test]
    fn secure_login_mode_never_falls_back_to_legacy_authorization() {
        let verified = LoginGrant::Verified(VerifiedGrant {
            digest: [42; 32],
            expires_at: 1_900_000_090_000,
        });
        assert!(
            !effective_account_login_mode(Ok(None), UnattendedHost::Standard, true, false)
                .permits(&verified, true)
        );
        assert!(
            effective_account_login_mode(Ok(None), UnattendedHost::Standard, false, false)
                .permits(&LoginGrant::Absent, true)
        );
        assert!(
            effective_account_login_mode(Ok(None), UnattendedHost::Elevated, true, false)
                .permits(&LoginGrant::Absent, true)
        );
        assert!(!AccountLoginMode::Legacy.permits(&LoginGrant::Invalid, true));
        assert!(!AccountLoginMode::Legacy.permits(&verified, false));
        let enabled =
            effective_account_login_mode(Ok(Some(true)), UnattendedHost::Elevated, true, false);
        assert!(enabled.permits(&verified, false));
        assert!(!enabled.permits(&LoginGrant::Absent, true));
        assert!(!enabled.permits(&LoginGrant::Invalid, true));
        assert!(
            !effective_account_login_mode(Ok(Some(false)), UnattendedHost::Elevated, true, true)
                .permits(&verified, true)
        );
        assert!(
            !effective_account_login_mode(Ok(Some(true)), UnattendedHost::Elevated, false, true)
                .permits(&verified, true)
        );
        assert!(
            !effective_account_login_mode(Err(INVALID.into()), UnattendedHost::Elevated, true, true)
                .permits(&verified, true)
        );
    }

    #[test]
    fn opted_in_elevated_host_accepts_newly_verified_devices_and_retains_its_pinned_peer() {
        let verified = LoginGrant::Verified(VerifiedGrant {
            digest: [42; 32],
            expires_at: 1_900_000_090_000,
        });
        let host = UnattendedHost::Elevated;
        let activated = effective_account_login_mode(Ok(None), host, true, true);
        assert!(activated.allows_account_login());
        assert!(activated.permits(&verified, false));
        assert!(activated.permits(&LoginGrant::Absent, true));
        assert!(!activated.permits(&LoginGrant::Absent, false));
        assert!(!activated.permits(&LoginGrant::Invalid, true));

        let fresh = effective_account_login_mode(Ok(None), host, true, false);
        assert!(!fresh.allows_account_login());
        assert!(!fresh.permits(&verified, false));
        let issuer_missing = effective_account_login_mode(Ok(None), host, false, true);
        assert!(!issuer_missing.allows_account_login());
        assert!(!issuer_missing.permits(&verified, false));
    }

    #[test]
    fn signed_login_grants_are_admitted_once_and_never_projected_to_the_renderer() {
        let (host, _) = Identity::generate().unwrap();
        let (viewer, _) = Identity::generate().unwrap();
        let now = 1_900_000_000_000;
        let mut reply = approved(&host, &viewer, Role::Host);
        reply.status = RequestStatus::Pending;
        reply.connection = None;
        reply.login_grant = LoginGrantWire::Signed("invalid".into());
        let mut pending = project_request(reply, &host, "42", now).unwrap();
        assert!(matches!(pending.binding.login_grant, LoginGrant::Invalid));
        assert!(serde_json::to_value(&pending)
            .unwrap()
            .get("loginGrant")
            .is_none());

        let id = pending.request_id.clone();
        let mut directory = RemoteAssistancePresence {
            device: device(&host).into(),
            devices: vec![device(&viewer).into()],
            requests: vec![pending.clone()],
        };
        let mut runtime = RemoteRuntime::default();
        runtime.change_account(Some("42".into()), true);
        runtime.record_presence(&directory, now);
        assert!(runtime.reserve_unattended(&id, now).is_err());

        pending.binding.login_grant = LoginGrant::Verified(VerifiedGrant {
            digest: [42; 32],
            expires_at: now + 1000,
        });
        directory.requests[0] = pending;
        runtime.record_presence(&directory, now);
        runtime.reserve_unattended(&id, now).unwrap();
        assert!(runtime.unattended_pending(&id, now));
        assert!(!runtime.unattended_pending(&id, now + 1000));
        runtime.take_unattended_request(&id);
        assert!(runtime.reserve_unattended(&id, now).is_err());
        assert!(runtime.reserve_unattended(&id, now + 1000).is_err());
    }

    #[test]
    fn phone_can_be_a_viewer_but_never_the_desktop_host() {
        let (host, _) = Identity::generate().unwrap();
        let (viewer, _) = Identity::generate().unwrap();
        let mut request = approved(&host, &viewer, Role::Host);
        request.viewer.kind = "phone".into();
        let result = project_request(request, &host, "42", 1_900_000_000_000).unwrap();
        assert_eq!(result.viewer.kind, "phone");
        assert!(result.connection.is_some());

        let mut invalid = approved(&host, &viewer, Role::Viewer);
        invalid.host.kind = "phone".into();
        assert!(project_request(invalid, &viewer, "42", 1_900_000_000_000).is_err());
    }

    #[test]
    fn desktop_roles_derive_the_same_invite_without_exposing_device_keys() {
        let (host, _) = Identity::generate().unwrap();
        let (viewer, _) = Identity::generate().unwrap();
        let mut request = approved(&host, &viewer, Role::Host);
        let viewer_request = RequestReply {
            connection: Some(ConnectionReply {
                role: Role::Viewer,
                ..request.connection.take().unwrap()
            }),
            ..request
        };
        let challenge = keys::decode(&viewer_request.challenge, 43).unwrap();
        let room = &viewer_request.connection.as_ref().unwrap().room;
        let expected = derive_invite(
            &host,
            &viewer_request.viewer,
            &viewer_request,
            room,
            &challenge,
        )
        .unwrap();
        let changed = derive_invite(
            &host,
            &viewer_request.viewer,
            &viewer_request,
            &"b".repeat(64),
            &challenge,
        )
        .unwrap();
        assert_ne!(expected, changed);
        let projected = project_request(viewer_request, &viewer, "42", 1_900_000_000_000).unwrap();
        let wire = serde_json::to_value(projected).unwrap();
        assert_eq!(wire["connection"]["invite"], expected);
        assert!(wire["host"].get("publicKey").is_none());
        assert!(wire["viewer"].get("fingerprint").is_none());
    }

    #[test]
    fn rejects_approved_reply_for_wrong_account_role_or_expiry() {
        let (host, _) = Identity::generate().unwrap();
        let (viewer, _) = Identity::generate().unwrap();
        let now = 1_900_000_000_000;
        assert!(project_request(approved(&host, &viewer, Role::Host), &host, "77", now).is_err());
        assert!(project_request(approved(&host, &viewer, Role::Viewer), &host, "42", now).is_err());
        assert!(project_request(
            approved(&host, &viewer, Role::Host),
            &host,
            "42",
            now + 91_000
        )
        .is_err());
    }

    #[test]
    fn incoming_cache_is_host_only_deduplicated_and_cleared_on_account_switch() {
        let (host, _) = Identity::generate().unwrap();
        let (viewer, _) = Identity::generate().unwrap();
        let now = 1_900_000_000_000;
        let mut inbound = approved(&host, &viewer, Role::Host);
        inbound.status = RequestStatus::Pending;
        inbound.connection = None;
        inbound.viewer.kind = "phone".into();
        let inbound_id = inbound.request_id.clone();
        let mut outbound = approved(&viewer, &host, Role::Viewer);
        outbound.status = RequestStatus::Pending;
        outbound.connection = None;
        let reply = PresenceReply {
            device: device(&host),
            devices: vec![inbound.viewer.clone()],
            requests: vec![inbound, outbound],
        };
        let projection = project_presence(reply, &host, "42", now).unwrap();
        assert_eq!(projection.devices[0].kind, "phone");
        let mut runtime = RemoteRuntime::default();
        assert!(runtime.change_account(Some("42".into()), false).is_some());
        let initial_generation = runtime.generation;
        let (notifications, changed) = runtime.record_presence(&projection, now);
        assert!(changed);
        assert_eq!(notifications.len(), 1);
        assert_eq!(
            serde_json::to_value(&notifications[0]).unwrap(),
            json!({"requestId": inbound_id, "deviceName": "test desktop"}),
        );
        let (duplicates, changed) = runtime.record_presence(&projection, now + 8_000);
        assert!(duplicates.is_empty());
        assert!(!changed);
        assert_eq!(runtime.pending(now + 8_000).len(), 1);
        assert!(runtime.pending(now + 91_000).is_empty());
        assert!(runtime.change_account(Some("42".into()), false).is_none());
        assert!(runtime.change_account(Some("77".into()), false).unwrap().1);
        assert!(runtime.pending(now + 8_000).is_empty());
        assert!(runtime.notified_until.is_empty());
        assert!(matches!(runtime.cached_directory(now), Err(error) if error == PENDING));
        assert_ne!(runtime.generation, initial_generation);
    }

    #[test]
    fn rejection_is_for_fresh_incoming_requests_and_limits_retries() {
        let (host, _) = Identity::generate().unwrap();
        let (viewer, _) = Identity::generate().unwrap();
        let now = 1_900_000_000_000;
        let mut incoming = approved(&host, &viewer, Role::Host);
        incoming.status = RequestStatus::Pending;
        incoming.connection = None;
        let incoming_id = incoming.request_id.clone();
        let expires_at = incoming.expires_at;
        let mut outgoing = approved(&viewer, &host, Role::Viewer);
        outgoing.status = RequestStatus::Pending;
        outgoing.connection = None;
        let outgoing_id = outgoing.request_id.clone();
        let directory = project_presence(
            PresenceReply {
                device: device(&host),
                devices: vec![device(&viewer)],
                requests: vec![incoming, outgoing],
            },
            &host,
            "42",
            now,
        )
        .unwrap();
        let mut runtime = RemoteRuntime::default();
        runtime.change_account(Some("42".into()), true);
        runtime.record_presence(&directory, now);
        let first_seen = runtime.incoming[&incoming_id].first_observed;

        assert!(runtime
            .prepare_rejection(&outgoing_id, now, first_seen, false)
            .is_none());
        assert!(runtime
            .prepare_rejection(&incoming_id, expires_at, first_seen, false)
            .is_none());
        assert!(runtime
            .prepare_rejection(&incoming_id, now, first_seen, true)
            .is_none());
        let binding = runtime
            .prepare_rejection(&incoming_id, now, first_seen, false)
            .unwrap();
        assert_eq!(binding.viewer_device_id, viewer.device_id);
        assert_eq!(binding.viewer_fingerprint, viewer.fingerprint);
        assert_eq!(binding.challenge, [17; 32]);

        runtime.record_presence(&directory, now);
        let before_retry = first_seen + REJECTION_INTERVAL - Duration::from_millis(1);
        assert!(runtime
            .prepare_rejection(&incoming_id, now, before_retry, false)
            .is_none());
        let watchdog = first_seen + WORKER_RESPONSE_WINDOW;
        assert!(runtime
            .prepare_rejection(&incoming_id, now, watchdog, true)
            .is_some());

        runtime.reserve_unattended(&incoming_id, now).unwrap();
        assert!(runtime
            .prepare_rejection(&incoming_id, now, watchdog + REJECTION_INTERVAL, false)
            .is_none());
        runtime.change_account(Some("77".into()), true);
        assert!(runtime
            .prepare_rejection(&incoming_id, now, watchdog + REJECTION_INTERVAL, false)
            .is_none());
    }

    #[test]
    fn unattended_approval_respects_local_settings_and_binds_one_verified_incoming_peer() {
        let (host, _) = Identity::generate().unwrap();
        let (viewer, _) = Identity::generate().unwrap();
        let (other, _) = Identity::generate().unwrap();
        let now = 1_900_000_000_000;
        let approved =
            project_request(approved(&host, &viewer, Role::Host), &host, "42", now).unwrap();
        let request_id = &approved.request_id;
        let mut pending = approved.clone();
        pending.status = RequestStatus::Pending;
        pending.connection = None;
        let mut other_pending = pending.clone();
        other_pending.request_id = uuid::Uuid::new_v4().to_string();
        other_pending.viewer = device(&other).into();
        other_pending.binding.viewer_device_id = other.device_id.clone();
        other_pending.binding.viewer_fingerprint = other.fingerprint.clone();
        let mut directory = RemoteAssistancePresence {
            device: device(&host).into(),
            devices: vec![device(&viewer).into(), device(&other).into()],
            requests: vec![pending.clone(), other_pending.clone()],
        };
        let mut runtime = RemoteRuntime::default();
        runtime.change_account(Some("42".into()), false);
        runtime.record_presence(&directory, now);
        assert!(
            matches!(runtime.reserve_unattended(request_id, now), Err(err) if err == UNATTENDED_DISABLED)
        );
        runtime.set_unattended(true);
        assert!(runtime
            .reserve_unattended(request_id, pending.expires_at)
            .is_err());
        assert!(runtime
            .reserve_unattended(&uuid::Uuid::new_v4().to_string(), now)
            .is_err());
        let (scope, generation) = runtime.reserve_unattended(request_id, now).unwrap();
        assert!(runtime.check_unattended(&scope, generation));
        assert!(runtime.unattended_pending(request_id, now));
        assert!(!runtime.allows_unattended(request_id));
        assert!(runtime
            .take_unattended_request(&other_pending.request_id)
            .is_none());
        assert!(runtime
            .reserve_unattended(&other_pending.request_id, now)
            .is_err());

        let mut mismatched = approved.clone();
        mismatched.binding.challenge[0] ^= 1;
        assert!(runtime
            .record_unattended_approval(&mismatched, request_id)
            .is_err());
        mismatched.binding = other_pending.binding;
        assert!(runtime
            .record_unattended_approval(&mismatched, request_id)
            .is_err());
        assert!(runtime
            .record_unattended_approval(&approved, request_id)
            .unwrap());
        assert!(runtime.allows_unattended(request_id));
        assert!(runtime
            .take_unattended_request(&other_pending.request_id)
            .is_none());
        assert!(!runtime.allows_unattended(&other_pending.request_id));
        assert!(serde_json::to_value(&approved)
            .unwrap()
            .get("binding")
            .is_none());

        directory.requests.clear();
        runtime.record_presence(&directory, approved.expires_at + 1);
        assert!(runtime.allows_unattended(request_id));
        runtime.visible_until = Some(Instant::now() - Duration::from_secs(1));
        assert!(!runtime.allows_unattended(request_id));
        directory
            .devices
            .retain(|device| device.device_id != viewer.device_id);
        runtime.record_presence(&directory, approved.expires_at + 1);
        assert!(!runtime.allows_unattended(request_id));
        assert_eq!(
            runtime.set_unattended(false).as_deref(),
            Some(request_id.as_str())
        );
        assert!(!runtime.check_unattended(&scope, generation));
        assert!(!runtime.allows_unattended(request_id));

        runtime.set_unattended(true);
        runtime.change_account(Some("77".into()), false);
        assert!(!runtime.unattended_enabled);
        assert!(!runtime.allows_unattended(request_id));
    }

    #[test]
    fn unattended_defaults_to_enabled_at_first_login_and_preserves_a_saved_disable() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("machine").join(UNATTENDED_PREFERENCE);
        let mut runtime = RemoteRuntime::default();
        assert_eq!(read_unattended_choice(&path), Ok(None));
        assert!(read_unattended_preference(&path));
        assert!(!runtime.unattended_enabled);

        runtime.change_account(Some("42".into()), read_unattended_preference(&path));
        assert!(runtime.unattended_enabled);
        runtime.change_account(None, true);
        assert!(!runtime.unattended_enabled);

        write_json_file_private(&path, &false).unwrap();
        assert!(!read_unattended_preference(&path));
        runtime.change_account(Some("42".into()), read_unattended_preference(&path));
        assert!(!runtime.unattended_enabled);
        runtime.change_account(Some("77".into()), read_unattended_preference(&path));
        assert!(!runtime.unattended_enabled);

        let mut restored = RemoteRuntime::default();
        restored.change_account(Some("77".into()), read_unattended_preference(&path));
        assert!(!restored.unattended_enabled);

        write_json_file_private(&path, &true).unwrap();
        assert_eq!(read_unattended_choice(&path), Ok(Some(true)));
        assert!(read_unattended_preference(&path));
        fs::write(&path, b"unfinished").unwrap();
        assert!(!read_unattended_preference(&path));
    }

    #[test]
    fn re_enabling_unattended_does_not_validate_an_in_flight_approval() {
        let (host, _) = Identity::generate().unwrap();
        let (viewer, _) = Identity::generate().unwrap();
        let now = 1_900_000_000_000;
        let mut reply = approved(&host, &viewer, Role::Host);
        reply.status = RequestStatus::Pending;
        reply.connection = None;
        let pending = project_request(reply, &host, "42", now).unwrap();
        let mut runtime = RemoteRuntime::default();
        runtime.change_account(Some("42".into()), false);
        runtime.record_presence(
            &RemoteAssistancePresence {
                device: device(&host).into(),
                devices: vec![device(&viewer).into()],
                requests: vec![pending.clone()],
            },
            now,
        );
        runtime.set_unattended(true);
        let (scope, first) = runtime
            .reserve_unattended(&pending.request_id, now)
            .unwrap();
        runtime.set_unattended(false);
        runtime.set_unattended(true);
        let (_, second) = runtime
            .reserve_unattended(&pending.request_id, now)
            .unwrap();
        assert!(!runtime.check_unattended(&scope, first));
        assert!(runtime.check_unattended(&scope, second));
        assert!(!runtime.allows_unattended(&pending.request_id));
        assert!(runtime
            .take_unattended_request(&pending.request_id)
            .is_some());
        assert!(!runtime.unattended_pending(&pending.request_id, now));
    }

    #[test]
    fn elevated_lease_requires_the_exact_current_enrolled_device_and_revocation_ends_it() {
        let (host, _) = Identity::generate().unwrap();
        let (viewer, _) = Identity::generate().unwrap();
        let now = 1_900_000_000_000;
        let grant =
            project_request(approved(&host, &viewer, Role::Host), &host, "42", now).unwrap();
        let mut pending = grant.clone();
        pending.status = RequestStatus::Pending;
        pending.connection = None;
        let mut runtime = RemoteRuntime::default();
        runtime.change_account(Some("42".into()), true);
        runtime.record_presence(
            &RemoteAssistancePresence {
                device: device(&host).into(),
                devices: vec![device(&viewer).into()],
                requests: vec![pending],
            },
            now,
        );

        assert!(runtime.elevated_candidate(&host.device_id).is_err());
        let (scope, candidate) = runtime.elevated_candidate(&viewer.device_id).unwrap();
        let trusted = ElevatedBinding {
            account_id: scope.account_id.clone(),
            device_id: candidate.device_id,
            fingerprint: candidate.fingerprint,
            enabled: true,
        };
        let (_, generation) = runtime.reserve_unattended(&grant.request_id, now).unwrap();
        assert!(runtime.elevated_candidate(&viewer.device_id).is_err());
        assert!(runtime
            .record_unattended_approval(&grant, &grant.request_id)
            .unwrap());
        assert!(runtime.allows_unattended(&grant.request_id));
        let (other_viewer, _) = Identity::generate().unwrap();
        let other_trusted = ElevatedBinding {
            account_id: scope.account_id.clone(),
            device_id: other_viewer.device_id,
            fingerprint: other_viewer.fingerprint,
            enabled: true,
        };
        assert!(runtime.elevated_binding_matches(
            Some(&grant.binding),
            &[other_trusted.clone(), trusted.clone()],
        ));
        assert!(!runtime.elevated_binding_matches(Some(&grant.binding), &[other_trusted]));
        assert!(!runtime.elevated_binding_matches(Some(&grant.binding), &[]));

        for other in [
            ElevatedBinding {
                device_id: uuid::Uuid::new_v4().to_string(),
                ..trusted.clone()
            },
            ElevatedBinding {
                fingerprint: "0".repeat(64),
                ..trusted.clone()
            },
            ElevatedBinding {
                account_id: "77".into(),
                ..trusted.clone()
            },
            ElevatedBinding {
                enabled: false,
                ..trusted.clone()
            },
        ] {
            assert!(!runtime.elevated_binding_matches(Some(&grant.binding), &[other]));
        }
        assert_eq!(
            runtime.revoke_unattended().unwrap().request_id,
            grant.request_id
        );
        assert!(!runtime.check_unattended(&scope, generation));
        assert!(!runtime.allows_unattended(&grant.request_id));
        runtime.change_account(Some("77".into()), true);
        assert!(!runtime.elevated_binding_matches(Some(&grant.binding), &[trusted]));
    }

    #[test]
    fn cached_directory_only_returns_locally_requested_viewer_grant() {
        let (host, _) = Identity::generate().unwrap();
        let (viewer, _) = Identity::generate().unwrap();
        let now = 1_900_000_000_000;
        let reply = PresenceReply {
            device: device(&viewer),
            devices: vec![device(&host)],
            requests: vec![approved(&host, &viewer, Role::Viewer)],
        };
        let projection = project_presence(reply, &viewer, "42", now).unwrap();
        let mut runtime = RemoteRuntime::default();
        runtime.change_account(Some("42".into()), false);
        runtime.record_presence(&projection, now);
        assert!(runtime.cached_directory(now).unwrap().requests[0]
            .connection
            .is_none());
        let request_id = projection.requests[0].request_id.clone();
        runtime.outgoing_request = Some(request_id.clone());
        runtime.record_presence(&projection, now);
        assert!(runtime.cached_directory(now).unwrap().requests[0]
            .connection
            .is_some());
        assert!(runtime
            .cached_directory(now + 91_000)
            .unwrap()
            .requests
            .is_empty());
        runtime.remove_request(&request_id);
        assert!(runtime.cached_directory(now).unwrap().requests.is_empty());
        assert!(runtime.outgoing_request.is_none());
    }
}
