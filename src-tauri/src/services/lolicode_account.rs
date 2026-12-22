//! LoliCode forum identity, independent of model-provider authentication.
//! Only public profile data crosses IPC; credentials live in the OS vault.
use std::{future::Future, pin::Pin, sync::Arc, time::Duration};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use futures::StreamExt;
use p256::pkcs8::EncodePublicKey;
use reqwest::{Client, Response, StatusCode};
use ring::{
    rand::SystemRandom,
    signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_ASN1_SIGNING},
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::Mutex;
use url::Url;

const ORIGIN: &str = "https://lolicode.com";
const DEVICE_LOGIN_CONTEXT: &str = "lolicode-device-login-v1";
const DEVICE_AUTHORIZE_CONTEXT: &str = "lolicode-device-authorize-v1";
const VAULT_SERVICE: &str = "com.lolicode.desktop.forum-account.v1";
const VAULT_USER: &str = "current-account";
const VAULT_WARNING: &str = "系统凭据库不可用，本次登录仅在当前应用会话中保留。";
const VAULT_REPLACEMENT_WARNING: &str = "本次登录仅在当前应用会话中保留，系统凭据未能更新或删除；下次启动可能恢复之前的账户。请在系统凭据管理器移除 LoliCode 账户凭据。";
const LOGOUT_WARNING: &str = "已退出当前会话，但未能删除系统凭据。请在系统凭据管理器移除 LoliCode 账户凭据，避免下次启动恢复登录。";

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LolicodeAccount {
    pub id: String,
    pub username: String,
    pub display_name: String,
    pub email: Option<String>,
    pub avatar_url: Option<String>,
    pub profile_url: String,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LolicodeAccountStatus {
    pub account: Option<LolicodeAccount>,
    pub persistent: bool,
    pub warning: Option<String>,
}

// Deliberately neither Debug nor exposed through commands/events.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RemoteDeviceEnrollment {
    receipt: String,
    private_key: String,
}

// Deliberately neither Debug nor exposed through commands/events.
#[derive(Clone, Serialize, Deserialize)]
struct Credential {
    id: String,
    token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    remote_device: Option<RemoteDeviceEnrollment>,
}

enum RemoteDeviceAuthFailure {
    SignInAgain,
    Unavailable,
}

fn generate_device_login_key() -> Result<(String, String), ()> {
    let rng = SystemRandom::new();
    let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &rng).map_err(|_| ())?;
    let pair =
        EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, pkcs8.as_ref(), &rng)
            .map_err(|_| ())?;
    let public = p256::PublicKey::from_sec1_bytes(pair.public_key().as_ref()).map_err(|_| ())?;
    let spki = public.to_public_key_der().map_err(|_| ())?;
    Ok((
        URL_SAFE_NO_PAD.encode(pkcs8.as_ref()),
        URL_SAFE_NO_PAD.encode(spki.as_bytes()),
    ))
}

fn sign_device_login_transcript(private_key_b64: &str, transcript: &str) -> Result<String, ()> {
    if private_key_b64.is_empty()
        || private_key_b64.len() > 512
        || private_key_b64.contains('=')
    {
        return Err(());
    }
    let pkcs8 = URL_SAFE_NO_PAD.decode(private_key_b64).map_err(|_| ())?;
    if URL_SAFE_NO_PAD.encode(&pkcs8) != private_key_b64 {
        return Err(());
    }
    let rng = SystemRandom::new();
    let pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &pkcs8, &rng)
        .map_err(|_| ())?;
    let signature = pair.sign(&rng, transcript.as_bytes()).map_err(|_| ())?;
    Ok(URL_SAFE_NO_PAD.encode(signature.as_ref()))
}

fn valid_device_login_receipt(value: &str) -> bool {
    (1..=4096).contains(&value.len())
        && value.starts_with("lcd1.")
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.'))
}

fn valid_challenge_nonce(value: &str) -> bool {
    if value.contains('=') {
        return false;
    }
    URL_SAFE_NO_PAD
        .decode(value)
        .is_ok_and(|bytes| bytes.len() == 32 && URL_SAFE_NO_PAD.encode(&bytes) == value)
}

#[derive(Clone, Copy)]
enum ForumFailure {
    Unauthorized,
    Network,
    InvalidResponse,
}

impl ForumFailure {
    fn message(self) -> &'static str {
        match self {
            Self::Unauthorized => "账号或密码不正确，或登录已失效。请重新登录 LoliCode。",
            Self::Network => "暂时无法连接 LoliCode，请检查网络后重试。",
            Self::InvalidResponse => "LoliCode 返回的账户资料无效，请稍后重试。",
        }
    }
}

type ForumFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, ForumFailure>> + Send + 'a>>;

trait ForumApi: Send + Sync {
    fn login<'a>(
        &'a self,
        identification: &'a str,
        password: &'a str,
    ) -> ForumFuture<'a, Credential>;
    fn profile<'a>(&'a self, credential: &'a Credential) -> ForumFuture<'a, LolicodeAccount>;
    fn authorize_remote_device<'a>(
        &'a self,
        _credential: &'a Credential,
        _host_device_id: &'a str,
        _host_fingerprint: &'a str,
        _viewer_device_id: &'a str,
        _viewer_fingerprint: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<Option<String>, RemoteDeviceAuthFailure>> + Send + 'a>>
    {
        Box::pin(async { Ok(None) })
    }
}

trait CredentialVault: Send + Sync {
    fn read(&self) -> Result<Option<Credential>, ()>;
    fn write(&self, credential: &Credential) -> Result<(), ()>;
    fn delete(&self) -> Result<(), ()>;
}

struct SystemVault;

impl CredentialVault for SystemVault {
    fn read(&self) -> Result<Option<Credential>, ()> {
        let entry = keyring::Entry::new(
            &crate::channel::credential_service(VAULT_SERVICE),
            VAULT_USER,
        )
        .map_err(|_| ())?;
        match entry.get_password() {
            Ok(secret) => {
                let credential: Credential = serde_json::from_str(&secret).map_err(|_| ())?;
                validate_credential(&credential).map_err(|_| ())?;
                Ok(Some(credential))
            }
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(()),
        }
    }

    fn write(&self, credential: &Credential) -> Result<(), ()> {
        let secret = serde_json::to_string(credential).map_err(|_| ())?;
        keyring::Entry::new(
            &crate::channel::credential_service(VAULT_SERVICE),
            VAULT_USER,
        )
        .map_err(|_| ())?
        .set_password(&secret)
        .map_err(|_| ())
    }

    fn delete(&self) -> Result<(), ()> {
        match keyring::Entry::new(
            &crate::channel::credential_service(VAULT_SERVICE),
            VAULT_USER,
        )
        .map_err(|_| ())?
        .delete_credential()
        {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(()),
        }
    }
}

struct LiveForum {
    origin: String,
    https_only: bool,
}

impl LiveForum {
    fn production() -> Self {
        Self {
            origin: ORIGIN.to_owned(),
            https_only: true,
        }
    }

    #[cfg(test)]
    fn for_test(origin: String) -> Self {
        let parsed = Url::parse(&origin).expect("valid test origin");
        assert!(
            matches!(parsed.host_str(), Some("127.0.0.1" | "localhost")),
            "test origin must be loopback"
        );
        Self {
            origin: origin.trim_end_matches('/').to_owned(),
            https_only: false,
        }
    }

    fn client(&self) -> Result<Client, ForumFailure> {
        let mut builder = Client::builder()
            .https_only(self.https_only)
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(8))
            .timeout(Duration::from_secs(15))
            .user_agent(concat!("LoliCodeDesktop/", env!("CARGO_PKG_VERSION")));
        if !self.https_only {
            builder = builder.no_proxy();
        }
        builder.build().map_err(|_| ForumFailure::Network)
    }
}

fn forum_client() -> Result<Client, ForumFailure> {
    LiveForum::production().client()
}

async fn response_json(response: Response, limit: usize) -> Result<Value, ForumFailure> {
    match response.status() {
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => return Err(ForumFailure::Unauthorized),
        status if !status.is_success() => return Err(ForumFailure::Network),
        _ => {}
    }
    if response
        .content_length()
        .is_some_and(|length| length > limit as u64)
    {
        return Err(ForumFailure::InvalidResponse);
    }
    let mut stream = response.bytes_stream();
    let mut bytes = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| ForumFailure::Network)?;
        if chunk.len() > limit.saturating_sub(bytes.len()) {
            return Err(ForumFailure::InvalidResponse);
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| ForumFailure::InvalidResponse)
}

fn login_request_at(
    client: &Client,
    origin: &str,
    identification: &str,
    password: &str,
) -> reqwest::RequestBuilder {
    client
        .post(format!("{origin}/api/token"))
        .header("Accept", "application/json")
        // Flarum's ordinary session token expires after one hour. The desktop
        // stores a remember token in the OS vault to support persistent login.
        .json(&json!({ "identification": identification, "password": password, "remember": true }))
}

fn login_request(client: &Client, identification: &str, password: &str) -> reqwest::RequestBuilder {
    login_request_at(client, ORIGIN, identification, password)
}

fn issuer_missing(status: StatusCode) -> bool {
    matches!(
        status,
        StatusCode::NOT_FOUND
            | StatusCode::METHOD_NOT_ALLOWED
            | StatusCode::NOT_IMPLEMENTED
            | StatusCode::BAD_GATEWAY
    )
}

impl ForumApi for LiveForum {
    fn login<'a>(
        &'a self,
        identification: &'a str,
        password: &'a str,
    ) -> ForumFuture<'a, Credential> {
        Box::pin(async move {
            let client = self.client()?;
            let challenge_response = client
                .post(format!("{}/api/remote-device/challenge", self.origin))
                .header("Accept", "application/json")
                .json(&json!({ "purpose": "login" }))
                .send()
                .await
                .map_err(|_| ForumFailure::Network)?;
            if issuer_missing(challenge_response.status()) {
                let response = login_request_at(&client, &self.origin, identification, password)
                    .send()
                    .await
                    .map_err(|_| ForumFailure::Network)?;
                if matches!(
                    response.status(),
                    StatusCode::BAD_REQUEST | StatusCode::UNPROCESSABLE_ENTITY
                ) {
                    return Err(ForumFailure::Unauthorized);
                }
                let value = response_json(response, 16_384).await?;
                let id = value
                    .get("userId")
                    .and_then(value_id)
                    .ok_or(ForumFailure::InvalidResponse)?;
                let token = value
                    .get("token")
                    .and_then(Value::as_str)
                    .ok_or(ForumFailure::InvalidResponse)?;
                let credential = Credential {
                    id,
                    token: token.to_owned(),
                    remote_device: None,
                };
                validate_credential(&credential)?;
                return Ok(credential);
            }
            let challenge_value = response_json(challenge_response, 16_384).await?;
            let nonce = challenge_value
                .get("nonce")
                .and_then(Value::as_str)
                .filter(|value| valid_challenge_nonce(value))
                .ok_or(ForumFailure::InvalidResponse)?;
            let (private_key, public_key) =
                generate_device_login_key().map_err(|_| ForumFailure::InvalidResponse)?;
            let transcript = format!("{DEVICE_LOGIN_CONTEXT}\n{nonce}\n{public_key}");
            let proof = sign_device_login_transcript(&private_key, &transcript)
                .map_err(|_| ForumFailure::InvalidResponse)?;
            let response = client
                .post(format!("{}/api/remote-device/login", self.origin))
                .header("Accept", "application/json")
                .json(&json!({
                    "identification": identification,
                    "password": password,
                    "publicKey": public_key,
                    "nonce": nonce,
                    "proof": proof,
                }))
                .send()
                .await
                .map_err(|_| ForumFailure::Network)?;
            if matches!(
                response.status(),
                StatusCode::BAD_REQUEST
                    | StatusCode::UNAUTHORIZED
                    | StatusCode::FORBIDDEN
                    | StatusCode::UNPROCESSABLE_ENTITY
            ) {
                return Err(ForumFailure::Unauthorized);
            }
            let value = response_json(response, 16_384).await?;
            let id = value
                .get("userId")
                .and_then(value_id)
                .ok_or(ForumFailure::InvalidResponse)?;
            let token = value
                .get("token")
                .and_then(Value::as_str)
                .ok_or(ForumFailure::InvalidResponse)?;
            let enrollment = value
                .get("enrollment")
                .and_then(Value::as_str)
                .filter(|receipt| valid_device_login_receipt(receipt))
                .ok_or(ForumFailure::InvalidResponse)?;
            let credential = Credential {
                id,
                token: token.to_owned(),
                remote_device: Some(RemoteDeviceEnrollment {
                    receipt: enrollment.to_owned(),
                    private_key,
                }),
            };
            validate_credential(&credential)?;
            Ok(credential)
        })
    }

    fn profile<'a>(&'a self, credential: &'a Credential) -> ForumFuture<'a, LolicodeAccount> {
        Box::pin(async move {
            validate_credential(credential)?;
            let response = self
                .client()?
                .get(format!("{}/api/users/{}", self.origin, credential.id))
                .header("Accept", "application/json")
                .header("Authorization", format!("Token {}", credential.token))
                .send()
                .await
                .map_err(|_| ForumFailure::Network)?;
            parse_profile(response_json(response, 131_072).await?, &credential.id)
        })
    }

    fn authorize_remote_device<'a>(
        &'a self,
        credential: &'a Credential,
        host_device_id: &'a str,
        host_fingerprint: &'a str,
        viewer_device_id: &'a str,
        viewer_fingerprint: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<Option<String>, RemoteDeviceAuthFailure>> + Send + 'a>>
    {
        Box::pin(async move {
            let Some(enrollment) = credential.remote_device.as_ref() else {
                return Ok(None);
            };
            if !valid_device_login_receipt(&enrollment.receipt)
                || enrollment.private_key.is_empty()
            {
                return Err(RemoteDeviceAuthFailure::SignInAgain);
            }
            let client = self
                .client()
                .map_err(|_| RemoteDeviceAuthFailure::Unavailable)?;
            let challenge_response = client
                .post(format!("{}/api/remote-device/challenge", self.origin))
                .header("Accept", "application/json")
                .json(&json!({ "purpose": "authorize" }))
                .send()
                .await
                .map_err(|_| RemoteDeviceAuthFailure::Unavailable)?;
            if issuer_missing(challenge_response.status()) {
                return Ok(None);
            }
            if !challenge_response.status().is_success() {
                return Err(RemoteDeviceAuthFailure::Unavailable);
            }
            let challenge_value = response_json(challenge_response, 16_384)
                .await
                .map_err(|_| RemoteDeviceAuthFailure::Unavailable)?;
            let nonce = challenge_value
                .get("nonce")
                .and_then(Value::as_str)
                .filter(|value| valid_challenge_nonce(value))
                .ok_or(RemoteDeviceAuthFailure::Unavailable)?;
            let transcript = [
                DEVICE_AUTHORIZE_CONTEXT,
                nonce,
                &credential.id,
                host_device_id,
                host_fingerprint,
                viewer_device_id,
                viewer_fingerprint,
            ]
            .join("\n");
            let proof = sign_device_login_transcript(&enrollment.private_key, &transcript)
                .map_err(|_| RemoteDeviceAuthFailure::SignInAgain)?;
            let response = client
                .post(format!("{}/api/remote-device/authorize", self.origin))
                .header("Accept", "application/json")
                .header(
                    "Authorization",
                    format!("Bearer lc1.{}.{}", credential.id, credential.token),
                )
                .json(&json!({
                    "enrollment": enrollment.receipt,
                    "hostDeviceId": host_device_id,
                    "hostFingerprint": host_fingerprint,
                    "viewerDeviceId": viewer_device_id,
                    "viewerFingerprint": viewer_fingerprint,
                    "nonce": nonce,
                    "proof": proof,
                }))
                .send()
                .await
                .map_err(|_| RemoteDeviceAuthFailure::Unavailable)?;
            if matches!(
                response.status(),
                StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN
            ) {
                return Err(RemoteDeviceAuthFailure::SignInAgain);
            }
            if !response.status().is_success() {
                return Err(RemoteDeviceAuthFailure::Unavailable);
            }
            let value = response_json(response, 16_384)
                .await
                .map_err(|_| RemoteDeviceAuthFailure::Unavailable)?;
            let grant = value
                .get("grant")
                .and_then(Value::as_str)
                .filter(|receipt| valid_device_login_receipt(receipt))
                .ok_or(RemoteDeviceAuthFailure::Unavailable)?;
            Ok(Some(grant.to_owned()))
        })
    }
}

fn value_id(value: &Value) -> Option<String> {
    let text = match value {
        Value::String(text) => text.clone(),
        Value::Number(number) => number.as_u64()?.to_string(),
        _ => return None,
    };
    // Flarum IDs are positive database integers, never paths or arbitrary URL input.
    (text.parse::<u64>().ok().is_some_and(|id| id > 0)
        && text.bytes().all(|byte| byte.is_ascii_digit())
        && !text.starts_with('0'))
    .then_some(text)
}

fn validate_credential(credential: &Credential) -> Result<(), ForumFailure> {
    if value_id(&Value::String(credential.id.clone())).is_none()
        || credential.token.len() != 40
        || !credential
            .token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric())
    {
        return Err(ForumFailure::InvalidResponse);
    }
    Ok(())
}

fn public_text(value: Option<&Value>, max: usize) -> Option<String> {
    let text = value?.as_str()?.trim();
    (!text.is_empty() && text.len() <= max && !text.chars().any(char::is_control))
        .then(|| text.to_owned())
}

fn forum_profile_url(attrs: &Value, username: &str) -> Result<String, ForumFailure> {
    // Flarum's public user route uses the site's configured slug driver, not
    // the numeric database ID used by /api/users/{id} and authentication.
    let slug = match attrs.get("slug") {
        None | Some(Value::Null) => username,
        Some(Value::String(slug)) => slug.as_str(),
        Some(_) => return Err(ForumFailure::InvalidResponse),
    };
    if slug.trim().is_empty()
        || slug.len() > 512
        || slug.chars().any(char::is_control)
        || matches!(slug, "." | "..")
    {
        return Err(ForumFailure::InvalidResponse);
    }
    let mut url = Url::parse(ORIGIN).map_err(|_| ForumFailure::InvalidResponse)?;
    url.path_segments_mut()
        .map_err(|_| ForumFailure::InvalidResponse)?
        .push("u")
        .push(slug);
    Ok(url.into())
}

fn safe_avatar(value: Option<&Value>) -> Option<String> {
    let text = value?.as_str()?;
    if text.len() > 4096 || text.chars().any(char::is_control) || text.contains('\\') {
        return None;
    }
    let mut url = if text.starts_with('/') && !text.starts_with("//") {
        Url::parse(ORIGIN).ok()?.join(text).ok()?
    } else {
        Url::parse(text).ok()?
    };
    if url.scheme() != "https"
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    url.set_fragment(None);
    Some(url.into())
}

fn parse_profile(value: Value, expected_id: &str) -> Result<LolicodeAccount, ForumFailure> {
    let user = value.get("data").ok_or(ForumFailure::InvalidResponse)?;
    if user.get("type").and_then(Value::as_str) != Some("users")
        || user.get("id").and_then(value_id).as_deref() != Some(expected_id)
    {
        return Err(ForumFailure::InvalidResponse);
    }
    let attrs = user
        .get("attributes")
        .ok_or(ForumFailure::InvalidResponse)?;
    // Flarum 1.x ignores an invalid Authorization token and may still return a
    // public user resource with HTTP 200. ShowUserController selects the
    // CurrentUserSerializer (including isAdmin) only when actor.id == user.id.
    // Public profile data alone must never restore a desktop login.
    if !attrs.get("isEmailConfirmed").is_some_and(Value::is_boolean)
        || !attrs.get("email").is_some_and(Value::is_string)
        || !attrs.get("isAdmin").is_some_and(Value::is_boolean)
    {
        return Err(ForumFailure::Unauthorized);
    }
    let username = public_text(attrs.get("username"), 512).ok_or(ForumFailure::InvalidResponse)?;
    let display_name = public_text(attrs.get("displayName"), 512)
        .or_else(|| public_text(attrs.get("nickname"), 512))
        .unwrap_or_else(|| username.clone());
    let profile_url = forum_profile_url(attrs, &username)?;
    Ok(LolicodeAccount {
        id: expected_id.to_owned(),
        username,
        display_name,
        email: public_text(attrs.get("email"), 512),
        avatar_url: safe_avatar(attrs.get("avatarUrl")),
        profile_url,
    })
}

#[derive(Default)]
struct AccountSession {
    initialized: bool,
    credential: Option<Credential>,
    status: LolicodeAccountStatus,
    vault_warning: Option<String>,
}

pub struct LolicodeAccountState {
    // Serialize all account operations, including vault I/O. A refresh that began
    // before logout must finish first and cannot later restore the old identity.
    session: Mutex<AccountSession>,
    api: Arc<dyn ForumApi>,
    vault: Arc<dyn CredentialVault>,
}

impl Default for LolicodeAccountState {
    fn default() -> Self {
        Self {
            session: Mutex::default(),
            api: Arc::new(LiveForum::production()),
            vault: Arc::new(SystemVault),
        }
    }
}

impl LolicodeAccountState {
    /// Native transport only. Never expose the credential or enrollment through renderer IPC.
    pub(crate) async fn authorize_remote_device_connection(
        &self,
        expected_account_id: &str,
        host_device_id: &str,
        host_fingerprint: &str,
        viewer_device_id: &str,
        viewer_fingerprint: &str,
    ) -> Result<Option<String>, String> {
        self.status(false).await;
        let credential = {
            let session = self.session.lock().await;
            let credential = session
                .credential
                .as_ref()
                .filter(|credential| credential.id == expected_account_id)
                .cloned()
                .ok_or_else(|| "remoteAssistanceSignIn".to_owned())?;
            validate_credential(&credential).map_err(|_| "remoteAssistanceSignIn".to_owned())?;
            credential
        };
        self.api
            .authorize_remote_device(
                &credential,
                host_device_id,
                host_fingerprint,
                viewer_device_id,
                viewer_fingerprint,
            )
            .await
            .map_err(|error| match error {
                RemoteDeviceAuthFailure::SignInAgain => "remoteAssistanceSignInAgain".into(),
                RemoteDeviceAuthFailure::Unavailable => "remoteAssistanceAccountUnavailable".into(),
            })
    }

    /// Native transport only. Never expose this bearer through renderer IPC.
    pub(crate) async fn relay_credential(
        &self,
        expected_id: Option<&str>,
    ) -> Result<(String, String), String> {
        self.status(false).await;
        let session = self.session.lock().await;
        let credential = session
            .credential
            .as_ref()
            .ok_or("请先登录 LoliCode 账号。")?;
        if expected_id.is_some_and(|id| id != credential.id) {
            return Err("公益模型绑定的账号已切换，请刷新公益模型后重试。".into());
        }
        validate_credential(credential).map_err(|_| "LoliCode 登录凭据无效，请重新登录。")?;
        Ok((
            credential.id.clone(),
            format!("lc1.{}.{}", credential.id, credential.token),
        ))
    }

    async fn delete_credential(&self) -> bool {
        let vault = self.vault.clone();
        matches!(
            tokio::task::spawn_blocking(move || vault.delete()).await,
            Ok(Ok(()))
        )
    }

    pub async fn status(&self, refresh: bool) -> LolicodeAccountStatus {
        let mut session = self.session.lock().await;
        if !session.initialized {
            session.initialized = true;
            let vault = self.vault.clone();
            match tokio::task::spawn_blocking(move || vault.read()).await {
                Ok(Ok(credential)) => {
                    session.status.persistent = credential.is_some();
                    session.credential = credential;
                }
                _ => {
                    session.status.warning =
                        Some("无法读取系统凭据库，请重新登录 LoliCode。".to_owned())
                }
            }
        } else if !refresh && session.status.account.is_some() {
            return session.status.clone();
        }
        let Some(credential) = session.credential.clone() else {
            return session.status.clone();
        };
        match self.api.profile(&credential).await {
            Ok(account) => {
                session.status.account = Some(account);
                session.status.warning = session.vault_warning.clone();
            }
            Err(ForumFailure::Unauthorized) => {
                let removed = self.delete_credential().await;
                session.credential = None;
                session.status = LolicodeAccountStatus {
                    warning: Some(
                        if removed {
                            ForumFailure::Unauthorized.message()
                        } else {
                            LOGOUT_WARNING
                        }
                        .to_owned(),
                    ),
                    ..Default::default()
                };
            }
            Err(error) => session.status.warning = Some(error.message().to_owned()),
        }
        session.status.clone()
    }

    pub async fn login(
        &self,
        identification: String,
        password: String,
    ) -> Result<LolicodeAccountStatus, String> {
        let identification = identification.trim();
        if identification.is_empty()
            || identification.len() > 320
            || identification.chars().any(char::is_control)
            || password.is_empty()
            || password.len() > 4096
        {
            return Err("请输入有效的 LoliCode 用户名或邮箱及密码。".to_owned());
        }
        let mut session = self.session.lock().await;
        let credential = self
            .api
            .login(identification, &password)
            .await
            .map_err(|error| error.message().to_owned())?;
        let account = self
            .api
            .profile(&credential)
            .await
            .map_err(|error| error.message().to_owned())?;
        let vault = self.vault.clone();
        let stored = credential.clone();
        let persistent = matches!(
            tokio::task::spawn_blocking(move || vault.write(&stored)).await,
            Ok(Ok(()))
        );
        let vault_warning = if persistent {
            None
        } else {
            // A failed replacement must not intentionally leave another account
            // stored as this session's persistent identity.
            let removed = self.delete_credential().await;
            Some(
                if removed {
                    VAULT_WARNING
                } else {
                    VAULT_REPLACEMENT_WARNING
                }
                .to_owned(),
            )
        };
        *session = AccountSession {
            initialized: true,
            credential: Some(credential),
            status: LolicodeAccountStatus {
                account: Some(account),
                persistent,
                warning: vault_warning.clone(),
            },
            vault_warning,
        };
        Ok(session.status.clone())
    }

    pub async fn logout(&self) -> LolicodeAccountStatus {
        let mut session = self.session.lock().await;
        let removed = self.delete_credential().await;
        *session = AccountSession {
            initialized: true,
            status: LolicodeAccountStatus {
                warning: (!removed).then(|| LOGOUT_WARNING.to_owned()),
                ..Default::default()
            },
            ..Default::default()
        };
        session.status.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        collections::VecDeque,
        sync::{
            atomic::{AtomicBool, AtomicUsize, Ordering},
            Mutex as SyncMutex,
        },
    };

    fn credential() -> Credential {
        Credential {
            id: "42".to_owned(),
            token: "a".repeat(40),
            remote_device: None,
        }
    }

    fn profile_document() -> Value {
        json!({"data":{"type":"users","id":"42","attributes":{
            "username":"test-user","displayName":"昵称","avatarUrl":"/assets/avatars/test.png",
            "isEmailConfirmed":true,"email":"fixture@example.invalid","isAdmin":false
        }}})
    }

    fn account() -> LolicodeAccount {
        parse_profile(profile_document(), "42").unwrap_or_else(|_| panic!("valid profile"))
    }

    #[derive(Default)]
    struct FakeVault {
        value: SyncMutex<Option<Credential>>,
        fail: AtomicBool,
        fail_write: AtomicBool,
        fail_delete: AtomicBool,
        reads: AtomicUsize,
    }
    impl CredentialVault for FakeVault {
        fn read(&self) -> Result<Option<Credential>, ()> {
            self.reads.fetch_add(1, Ordering::SeqCst);
            if self.fail.load(Ordering::SeqCst) {
                return Err(());
            }
            Ok(self.value.lock().unwrap().clone())
        }
        fn write(&self, value: &Credential) -> Result<(), ()> {
            if self.fail.load(Ordering::SeqCst) || self.fail_write.load(Ordering::SeqCst) {
                return Err(());
            }
            *self.value.lock().unwrap() = Some(value.clone());
            Ok(())
        }
        fn delete(&self) -> Result<(), ()> {
            if self.fail.load(Ordering::SeqCst) || self.fail_delete.load(Ordering::SeqCst) {
                return Err(());
            }
            *self.value.lock().unwrap() = None;
            Ok(())
        }
    }

    #[derive(Default)]
    struct FakeForum {
        profiles: SyncMutex<VecDeque<Result<LolicodeAccount, ForumFailure>>>,
        calls: AtomicUsize,
    }
    impl ForumApi for FakeForum {
        fn login<'a>(&'a self, _: &'a str, _: &'a str) -> ForumFuture<'a, Credential> {
            Box::pin(async { Ok(credential()) })
        }
        fn profile<'a>(&'a self, _: &'a Credential) -> ForumFuture<'a, LolicodeAccount> {
            Box::pin(async {
                self.calls.fetch_add(1, Ordering::SeqCst);
                self.profiles
                    .lock()
                    .unwrap()
                    .pop_front()
                    .unwrap_or_else(|| Ok(account()))
            })
        }
    }

    fn service(api: Arc<FakeForum>, vault: Arc<FakeVault>) -> LolicodeAccountState {
        LolicodeAccountState {
            session: Mutex::default(),
            api,
            vault,
        }
    }

    #[test]
    fn profile_is_public_and_bound_to_authenticated_id() {
        let profile = account();
        assert_eq!(profile.display_name, "昵称");
        assert_eq!(
            profile.avatar_url.as_deref(),
            Some("https://lolicode.com/assets/avatars/test.png")
        );
        assert_eq!(profile.profile_url, "https://lolicode.com/u/test-user");
        assert!(parse_profile(
            json!({"data":{"type":"users","id":"43","attributes":{"username":"other"}}}),
            "42"
        )
        .is_err());
        assert!(parse_profile(
            json!({"data":{"type":"posts","id":"42","attributes":{"username":"other"}}}),
            "42"
        )
        .is_err());
        let serialized = serde_json::to_string(&profile).unwrap();
        assert!(serialized.contains("displayName") && serialized.contains("avatarUrl"));
        assert!(!serialized.contains("token") && !serialized.contains("password"));
    }

    #[test]
    fn profile_uses_the_public_slug_and_keeps_numeric_identity_for_authentication() {
        let mut document = profile_document();
        document["data"]["attributes"]["slug"] = json!("public-handle");
        let profile = parse_profile(document, "42").unwrap_or_else(|_| panic!("valid slug"));
        assert_eq!(profile.profile_url, "https://lolicode.com/u/public-handle");
        assert_eq!(profile.id, "42");
        assert_eq!(profile.username, "test-user");
        let mut missing_slug = profile_document();
        missing_slug["data"]["attributes"]["slug"] = Value::Null;
        let profile =
            parse_profile(missing_slug, "42").unwrap_or_else(|_| panic!("legacy profile"));
        assert_eq!(profile.profile_url, "https://lolicode.com/u/test-user");
    }

    #[test]
    fn profile_slug_is_one_encoded_segment_including_unicode_spaces_and_reserved_characters() {
        for (slug, encoded) in [
            ("萌 新", "%E8%90%8C%20%E6%96%B0"),
            ("user/name?#%", "user%2Fname%3F%23%25"),
            (" leading and trailing ", "%20leading%20and%20trailing%20"),
        ] {
            let mut document = profile_document();
            document["data"]["attributes"]["slug"] = json!(slug);
            let profile = parse_profile(document, "42").unwrap_or_else(|_| panic!("valid slug"));
            assert_eq!(profile.profile_url, format!("{ORIGIN}/u/{encoded}"));
        }
        let mut document = profile_document();
        document["data"]["attributes"]["username"] = json!("社区 用户");
        let profile = parse_profile(document, "42").unwrap_or_else(|_| panic!("valid username"));
        assert_eq!(
            profile.profile_url,
            "https://lolicode.com/u/%E7%A4%BE%E5%8C%BA%20%E7%94%A8%E6%88%B7"
        );
    }

    #[test]
    fn profile_slug_cannot_replace_the_origin_or_add_query_fragment_or_path_segments() {
        for slug in [
            "https://other.invalid/a?token=x#anchor",
            "//other.invalid/profile",
            "../admin",
            "\\other.invalid\\profile",
        ] {
            let mut document = profile_document();
            document["data"]["attributes"]["slug"] = json!(slug);
            let profile = parse_profile(document, "42").unwrap_or_else(|_| panic!("encoded slug"));
            let url = Url::parse(&profile.profile_url).unwrap();
            assert_eq!(url.origin().ascii_serialization(), ORIGIN);
            assert!(url.username().is_empty() && url.password().is_none());
            assert!(url.query().is_none() && url.fragment().is_none());
            let parts = url.path_segments().unwrap().collect::<Vec<_>>();
            assert_eq!(parts.len(), 2);
            assert_eq!(parts[0], "u");
        }
    }

    #[test]
    fn profile_rejects_invalid_present_slugs_instead_of_hiding_them_with_a_fallback() {
        for slug in [
            json!(""),
            json!(" "),
            json!("\nvalid"),
            json!("valid\r\n"),
            json!("."),
            json!(".."),
            json!(42),
            json!([]),
            json!("x".repeat(513)),
        ] {
            let mut document = profile_document();
            document["data"]["attributes"]["slug"] = slug;
            assert!(matches!(
                parse_profile(document, "42"),
                Err(ForumFailure::InvalidResponse)
            ));
        }
    }

    #[test]
    fn desktop_login_requests_a_persistent_flarum_token_from_the_fixed_origin() {
        let request = login_request(
            &forum_client().unwrap_or_else(|_| panic!("client")),
            "fixture@example.invalid",
            "fixture password",
        )
        .build()
        .unwrap();
        assert_eq!(request.url().as_str(), "https://lolicode.com/api/token");
        assert_eq!(request.method(), reqwest::Method::POST);
        let body: Value =
            serde_json::from_slice(request.body().unwrap().as_bytes().unwrap()).unwrap();
        assert_eq!(
            body,
            json!({"identification":"fixture@example.invalid", "password":"fixture password", "remember":true})
        );
    }

    #[test]
    fn unsafe_avatar_urls_and_non_numeric_ids_are_rejected() {
        for invalid in [
            "http://example.com/a.png",
            "javascript:alert(1)",
            "data:image/png;base64,aaaa",
            "https://user:pass@example.com/a",
            "//elsewhere.test/a",
            "/\\elsewhere.test/a",
        ] {
            assert!(safe_avatar(Some(&json!(invalid))).is_none(), "{invalid}");
        }
        assert!(safe_avatar(Some(&json!("https://cdn.example.com/a.png"))).is_some());
        for invalid in ["../users/1", "0", "-1", "01", "42?x=1"] {
            assert!(value_id(&json!(invalid)).is_none());
        }
        let mut secret = credential();
        secret.token = "\r".repeat(40);
        assert!(validate_credential(&secret).is_err());
    }

    #[test]
    fn public_profile_returned_for_invalid_token_does_not_count_as_login() {
        let public_profile = json!({"data":{"type":"users","id":"42","attributes":{
            "username":"test-user","displayName":"Public name","canEdit":false
        }}});
        assert!(matches!(
            parse_profile(public_profile, "42"),
            Err(ForumFailure::Unauthorized)
        ));
    }

    #[tokio::test]
    async fn relay_transport_is_account_bound_and_logout_revokes_local_access() {
        let state = service(
            Arc::new(FakeForum::default()),
            Arc::new(FakeVault::default()),
        );
        assert!(state.relay_credential(None).await.is_err());
        state
            .login("member".into(), "fixture password".into())
            .await
            .unwrap();
        assert!(state.relay_credential(Some("7")).await.is_err());
        let (id, bearer) = state.relay_credential(Some("42")).await.unwrap();
        assert_eq!(id, "42");
        assert_eq!(bearer, format!("lc1.42.{}", "a".repeat(40)));
        let public = serde_json::to_string(&state.status(false).await).unwrap();
        assert!(!public.contains(&bearer) && !public.contains(&"a".repeat(40)));
        state.logout().await;
        assert!(state.relay_credential(Some("42")).await.is_err());
    }

    #[tokio::test]
    async fn signed_out_status_does_not_query_the_site() {
        let api = Arc::new(FakeForum::default());
        let vault = Arc::new(FakeVault::default());
        let state = service(api.clone(), vault.clone());
        assert!(state.status(false).await.account.is_none());
        assert!(state.status(true).await.account.is_none());
        assert_eq!(api.calls.load(Ordering::SeqCst), 0);
        assert_eq!(vault.reads.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn network_responses_are_bounded_and_never_surface_server_bodies() {
        let response = |status, body: &'static str| {
            Response::from(http::Response::builder().status(status).body(body).unwrap())
        };
        assert!(response_json(response(200, "{\"large\":\"value\"}"), 4)
            .await
            .is_err());
        assert!(matches!(
            response_json(response(401, "secret server error"), 1024).await,
            Err(ForumFailure::Unauthorized)
        ));
        assert!(matches!(
            response_json(response(302, "redirect to another site"), 1024).await,
            Err(ForumFailure::Network)
        ));
        assert!(response_json(response(200, "not json"), 1024)
            .await
            .is_err());
    }

    #[tokio::test]
    async fn restored_credentials_are_validated_and_network_errors_keep_profile() {
        let api = Arc::new(FakeForum::default());
        let vault = Arc::new(FakeVault::default());
        *vault.value.lock().unwrap() = Some(credential());
        let state = service(api.clone(), vault.clone());
        let initial = state.status(false).await;
        assert_eq!(initial.account, Some(account()));
        assert!(initial.persistent);
        api.profiles
            .lock()
            .unwrap()
            .push_back(Err(ForumFailure::Network));
        let failed = state.status(true).await;
        assert_eq!(failed.account, initial.account);
        assert!(failed.warning.is_some());
        api.profiles
            .lock()
            .unwrap()
            .push_back(Err(ForumFailure::Unauthorized));
        let expired = state.status(true).await;
        assert!(expired.account.is_none() && !expired.persistent);
        assert!(vault.value.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn failed_vault_keeps_only_current_session_and_logout_cannot_restore_it() {
        let api = Arc::new(FakeForum::default());
        let vault = Arc::new(FakeVault::default());
        vault.fail.store(true, Ordering::SeqCst);
        let state = service(api.clone(), vault.clone());
        let status = state
            .login(" user@example.com ".to_owned(), "test password".to_owned())
            .await
            .unwrap();
        assert!(status.account.is_some() && !status.persistent && status.warning.is_some());
        let status = state.logout().await;
        assert!(status.account.is_none() && status.warning.is_some());
        let calls = api.calls.load(Ordering::SeqCst);
        assert!(state.status(true).await.account.is_none());
        assert_eq!(api.calls.load(Ordering::SeqCst), calls);
    }

    #[tokio::test]
    async fn login_persists_without_password_and_logout_removes_only_own_vault_entry() {
        let api = Arc::new(FakeForum::default());
        let vault = Arc::new(FakeVault::default());
        let state = service(api, vault.clone());
        let status = state
            .login("test-user".to_owned(), "not stored".to_owned())
            .await
            .unwrap();
        assert!(status.persistent && status.warning.is_none());
        let stored = serde_json::to_string(vault.value.lock().unwrap().as_ref().unwrap()).unwrap();
        assert!(!stored.contains("password") && !stored.contains("not stored"));
        assert!(state.logout().await.account.is_none());
        assert!(vault.value.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn failed_replacement_and_delete_warn_that_previous_account_can_return() {
        let api = Arc::new(FakeForum::default());
        let vault = Arc::new(FakeVault::default());
        let mut previous = credential();
        previous.id = "7".to_owned();
        previous.token = "b".repeat(40);
        *vault.value.lock().unwrap() = Some(previous);
        vault.fail_write.store(true, Ordering::SeqCst);
        vault.fail_delete.store(true, Ordering::SeqCst);
        let state = service(api.clone(), vault.clone());
        let status = state
            .login("test-user".to_owned(), "fixture password".to_owned())
            .await
            .unwrap();
        assert_eq!(status.account.as_ref().unwrap().id, "42");
        assert!(!status.persistent);
        assert_eq!(status.warning.as_deref(), Some(VAULT_REPLACEMENT_WARNING));
        assert_eq!(vault.value.lock().unwrap().as_ref().unwrap().id, "7");
        // Successful profile refresh must not erase the unresolved storage warning.
        assert_eq!(
            state.status(true).await.warning.as_deref(),
            Some(VAULT_REPLACEMENT_WARNING)
        );
        let mut old_account = account();
        old_account.id = "7".to_owned();
        api.profiles.lock().unwrap().push_back(Ok(old_account));
        let restarted = service(api, vault);
        assert_eq!(restarted.status(false).await.account.unwrap().id, "7");
    }

    #[tokio::test]
    async fn failed_replacement_with_successful_delete_does_not_claim_old_credentials_remain() {
        let api = Arc::new(FakeForum::default());
        let vault = Arc::new(FakeVault::default());
        *vault.value.lock().unwrap() = Some(credential());
        vault.fail_write.store(true, Ordering::SeqCst);
        let state = service(api, vault.clone());
        let status = state
            .login("test-user".to_owned(), "fixture password".to_owned())
            .await
            .unwrap();
        assert!(status.account.is_some() && !status.persistent);
        assert_eq!(status.warning.as_deref(), Some(VAULT_WARNING));
        assert!(vault.value.lock().unwrap().is_none());
    }

    #[tokio::test]
    async fn logout_waits_for_inflight_refresh_and_old_profile_cannot_sign_in_again() {
        struct SlowForum {
            entered: tokio::sync::Notify,
            release: tokio::sync::Notify,
        }
        impl ForumApi for SlowForum {
            fn login<'a>(&'a self, _: &'a str, _: &'a str) -> ForumFuture<'a, Credential> {
                Box::pin(async { Ok(credential()) })
            }
            fn profile<'a>(&'a self, _: &'a Credential) -> ForumFuture<'a, LolicodeAccount> {
                Box::pin(async {
                    self.entered.notify_one();
                    self.release.notified().await;
                    Ok(account())
                })
            }
        }
        let api = Arc::new(SlowForum {
            entered: tokio::sync::Notify::new(),
            release: tokio::sync::Notify::new(),
        });
        let vault = Arc::new(FakeVault::default());
        *vault.value.lock().unwrap() = Some(credential());
        let state = Arc::new(LolicodeAccountState {
            session: Mutex::default(),
            api: api.clone(),
            vault,
        });
        let refresh_state = state.clone();
        let refresh = tokio::spawn(async move { refresh_state.status(true).await });
        api.entered.notified().await;
        let logout_state = state.clone();
        let logout = tokio::spawn(async move { logout_state.logout().await });
        api.release.notify_one();
        assert!(refresh.await.unwrap().account.is_some());
        assert!(logout.await.unwrap().account.is_none());
        assert!(state.status(false).await.account.is_none());
    }

    #[test]
    fn device_login_keygen_and_signing_produce_verifiable_p256_proofs() {
        let (private_key, public_key) = generate_device_login_key().unwrap();
        let spki_bytes = URL_SAFE_NO_PAD.decode(&public_key).unwrap();
        assert!((80..=160).contains(&spki_bytes.len()));
        let transcript = format!("{DEVICE_LOGIN_CONTEXT}\n{}\n{public_key}", URL_SAFE_NO_PAD.encode([7u8; 32]));
        let sig_b64 = sign_device_login_transcript(&private_key, &transcript).unwrap();
        let sig_bytes = URL_SAFE_NO_PAD.decode(&sig_b64).unwrap();
        assert!((8..=72).contains(&sig_bytes.len()));

        let parsed_pub =
            <p256::PublicKey as p256::pkcs8::DecodePublicKey>::from_public_key_der(&spki_bytes)
                .unwrap();
        let sec1 = parsed_pub.to_sec1_bytes();
        ring::signature::UnparsedPublicKey::new(
            &ring::signature::ECDSA_P256_SHA256_ASN1,
            sec1.as_ref(),
        )
        .verify(transcript.as_bytes(), &sig_bytes)
        .unwrap();

        assert!(valid_device_login_receipt("lcd1.abc-123_def.sig"));
        assert!(!valid_device_login_receipt("bad.abc"));
        assert!(valid_challenge_nonce(&URL_SAFE_NO_PAD.encode([3u8; 32])));
        assert!(!valid_challenge_nonce("short"));
    }

    #[test]
    fn legacy_credential_json_without_remote_device_deserializes() {
        let legacy = json!({ "id": "42", "token": "a".repeat(40) }).to_string();
        let parsed: Credential = serde_json::from_str(&legacy).unwrap();
        assert_eq!(parsed.id, "42");
        assert!(parsed.remote_device.is_none());
        let encoded = serde_json::to_value(&parsed).unwrap();
        assert!(encoded.get("remote_device").is_none());
        assert!(encoded.get("remoteDevice").is_none());
    }

    #[tokio::test]
    async fn live_forum_supports_issuer_login_authorize_and_legacy_fallback() {
        use axum::{
            extract::State,
            http::HeaderMap,
            routing::{get, post},
            Json, Router,
        };

        #[derive(Clone)]
        struct MockIssuer {
            issuer_enabled: Arc<AtomicBool>,
            auth_status: Arc<SyncMutex<StatusCode>>,
            last_nonce: Arc<SyncMutex<String>>,
            enrolled_pubkey: Arc<SyncMutex<Option<String>>>,
        }

        fn verify_sig(spki_b64: &str, proof_b64: &str, transcript: &str) -> bool {
            let Ok(spki) = URL_SAFE_NO_PAD.decode(spki_b64) else {
                return false;
            };
            let Ok(sig) = URL_SAFE_NO_PAD.decode(proof_b64) else {
                return false;
            };
            let Ok(pk) =
                <p256::PublicKey as p256::pkcs8::DecodePublicKey>::from_public_key_der(&spki)
            else {
                return false;
            };
            ring::signature::UnparsedPublicKey::new(
                &ring::signature::ECDSA_P256_SHA256_ASN1,
                pk.to_sec1_bytes().as_ref(),
            )
            .verify(transcript.as_bytes(), &sig)
            .is_ok()
        }

        let state = MockIssuer {
            issuer_enabled: Arc::new(AtomicBool::new(false)),
            auth_status: Arc::new(SyncMutex::new(StatusCode::OK)),
            last_nonce: Arc::new(SyncMutex::new(String::new())),
            enrolled_pubkey: Arc::new(SyncMutex::new(None)),
        };

        let app = Router::new()
            .route(
                "/api/token",
                post(|| async { Json(json!({ "userId": 42, "token": "a".repeat(40) })) }),
            )
            .route(
                "/api/users/42",
                get(|| async { Json(profile_document()) }),
            )
            .route(
                "/api/remote-device/challenge",
                post(|State(st): State<MockIssuer>, Json(body): Json<Value>| async move {
                    if !st.issuer_enabled.load(Ordering::SeqCst) {
                        return (StatusCode::NOT_FOUND, Json(json!({ "code": "not_found" })));
                    }
                    let purpose = body.get("purpose").and_then(Value::as_str).unwrap_or("");
                    assert!(purpose == "login" || purpose == "authorize");
                    let nonce = URL_SAFE_NO_PAD.encode([9u8; 32]);
                    *st.last_nonce.lock().unwrap() = nonce.clone();
                    (StatusCode::OK, Json(json!({ "nonce": nonce })))
                }),
            )
            .route(
                "/api/remote-device/login",
                post(|State(st): State<MockIssuer>, Json(body): Json<Value>| async move {
                    let pubkey = body["publicKey"].as_str().unwrap().to_owned();
                    let nonce = body["nonce"].as_str().unwrap();
                    let proof = body["proof"].as_str().unwrap();
                    assert_eq!(nonce, *st.last_nonce.lock().unwrap());
                    let transcript = format!("{DEVICE_LOGIN_CONTEXT}\n{nonce}\n{pubkey}");
                    assert!(verify_sig(&pubkey, proof, &transcript));
                    *st.enrolled_pubkey.lock().unwrap() = Some(pubkey);
                    Json(json!({
                        "userId": "42",
                        "token": "b".repeat(40),
                        "enrollment": "lcd1.enrollment-payload.sig",
                    }))
                }),
            )
            .route(
                "/api/remote-device/authorize",
                post(
                    |State(st): State<MockIssuer>, headers: HeaderMap, Json(body): Json<Value>| async move {
                        let status = *st.auth_status.lock().unwrap();
                        if status != StatusCode::OK {
                            return (status, Json(json!({ "code": "unauthorized" })));
                        }
                        assert_eq!(
                            headers.get("authorization").and_then(|v| v.to_str().ok()),
                            Some(format!("Bearer lc1.42.{}", "b".repeat(40)).as_str())
                        );
                        let pubkey = st.enrolled_pubkey.lock().unwrap().clone().unwrap();
                        let nonce = body["nonce"].as_str().unwrap();
                        let proof = body["proof"].as_str().unwrap();
                        let transcript = [
                            DEVICE_AUTHORIZE_CONTEXT,
                            nonce,
                            "42",
                            body["hostDeviceId"].as_str().unwrap(),
                            body["hostFingerprint"].as_str().unwrap(),
                            body["viewerDeviceId"].as_str().unwrap(),
                            body["viewerFingerprint"].as_str().unwrap(),
                        ]
                        .join("\n");
                        assert!(verify_sig(&pubkey, proof, &transcript));
                        (
                            StatusCode::OK,
                            Json(json!({ "grant": "lcd1.connection-grant.sig" })),
                        )
                    },
                ),
            )
            .with_state(state.clone());

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let origin = format!("http://{addr}");

        // 1) Legacy fallback when issuer returns 404
        let api = Arc::new(LiveForum::for_test(origin.clone()));
        let vault = Arc::new(FakeVault::default());
        let account_state = LolicodeAccountState {
            session: Mutex::default(),
            api: api.clone(),
            vault: vault.clone(),
        };
        let status = account_state
            .login("user".into(), "pass".into())
            .await
            .unwrap();
        assert_eq!(status.account.as_ref().unwrap().id, "42");
        assert!(vault.value.lock().unwrap().as_ref().unwrap().remote_device.is_none());
        assert_eq!(
            account_state
                .authorize_remote_device_connection("42", "h", "hf", "v", "vf")
                .await
                .unwrap(),
            None
        );

        // 2) Full device-login enrollment + connection grant signing
        state.issuer_enabled.store(true, Ordering::SeqCst);
        let status = account_state
            .login("user".into(), "pass".into())
            .await
            .unwrap();
        let status_json = serde_json::to_string(&status).unwrap();
        assert!(!status_json.contains("remoteDevice"));
        assert!(!status_json.contains("remote_device"));
        assert!(!status_json.contains("lcd1."));
        assert!(!status_json.contains("privateKey"));
        assert!(vault.value.lock().unwrap().as_ref().unwrap().remote_device.is_some());

        let grant = account_state
            .authorize_remote_device_connection(
                "42",
                "11111111-1111-4111-8111-111111111111",
                &"1".repeat(64),
                "22222222-2222-4222-8222-222222222222",
                &"2".repeat(64),
            )
            .await
            .unwrap();
        assert_eq!(grant.as_deref(), Some("lcd1.connection-grant.sig"));

        // 3) 401 on authorize maps to remoteAssistanceSignInAgain
        *state.auth_status.lock().unwrap() = StatusCode::UNAUTHORIZED;
        let err = account_state
            .authorize_remote_device_connection(
                "42",
                "11111111-1111-4111-8111-111111111111",
                &"1".repeat(64),
                "22222222-2222-4222-8222-222222222222",
                &"2".repeat(64),
            )
            .await
            .unwrap_err();
        assert_eq!(err, "remoteAssistanceSignInAgain");

        server.abort();
    }
}
