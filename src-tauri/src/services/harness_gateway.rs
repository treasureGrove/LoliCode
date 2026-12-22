//! A single-route lease owned by the Harness child's transport lifetime. The
//! existing channel gateway keeps upstream credentials and translates protocols.
use super::{agent_host, channel_center};
use crate::{proxy::request_attribution, store::AppState};
use axum::{
    body::Body,
    extract::{DefaultBodyLimit, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
    Json, Router,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, RwLock as StdRwLock,
    },
    time::Duration,
};
use tokio::{net::TcpListener, task::JoinHandle};

pub(super) const PROVIDER: &str = "lolicode-gateway";
pub(super) const TOKEN_ENV: &str = "DSH_LOLICODE_GATEWAY_TOKEN";

pub(super) struct HarnessGateway {
    pub model: String,
    pub profile_patch: Value,
    pub token: String,
    /// Stable private route identity; never includes the disposable listener.
    pub reuse_fingerprint: String,
    active: Arc<AtomicBool>,
    task: JoinHandle<()>,
}

impl Drop for HarnessGateway {
    fn drop(&mut self) {
        self.active.store(false, Ordering::Release);
        self.task.abort();
    }
}

struct Lease {
    token: String,
    active: Arc<AtomicBool>,
    model: String,
    route: String,
    upstream: reqwest::Url,
    gateway_bearer: String,
    client: reqwest::Client,
}

pub(super) const BOOTSTRAP_MODEL_ID: &str = "__lolicode_bootstrap__";

#[derive(Clone, Debug)]
struct DynamicRoute {
    upstream_model: String,
    upstream: reqwest::Url,
    gateway_bearer: String,
}

#[derive(Clone, Debug)]
pub(super) struct SyncedModelDescriptor {
    pub id: String,
    pub name: String,
    pub input: Vec<&'static str>,
    pub context_window: Option<u64>,
    pub max_tokens: Option<u64>,
    pub route_fingerprint: String,
}

impl SyncedModelDescriptor {
    pub(super) fn to_sdk_model_json(&self) -> Value {
        let mut value = json!({
            "id": self.id,
            "name": self.name,
            "input": self.input,
        });
        if let Some(limit) = self.context_window {
            value["contextWindow"] = json!(limit);
        }
        if let Some(limit) = self.max_tokens {
            value["maxTokens"] = json!(limit);
        }
        value
    }
}

struct HubState {
    token: String,
    active: Arc<AtomicBool>,
    routes: Arc<StdRwLock<HashMap<String, DynamicRoute>>>,
    client: reqwest::Client,
}

pub(super) struct HarnessGatewayHub {
    pub base_url: String,
    pub token: String,
    routes: Arc<StdRwLock<HashMap<String, DynamicRoute>>>,
    active: Arc<AtomicBool>,
    task: JoinHandle<()>,
}

impl Drop for HarnessGatewayHub {
    fn drop(&mut self) {
        self.active.store(false, Ordering::Release);
        self.task.abort();
    }
}

impl HarnessGatewayHub {
    pub(super) async fn start() -> Result<Self, String> {
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .map_err(|_| "无法创建 Harness 常驻渠道网关")?;
        let base_url = format!(
            "http://{}/v1",
            listener
                .local_addr()
                .map_err(|_| "无法读取 Harness 渠道网关地址")?
        );
        let token = uuid::Uuid::new_v4().simple().to_string();
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .pool_idle_timeout(Duration::from_secs(90))
            .user_agent(request_attribution::USER_AGENT)
            .default_headers(HeaderMap::from_iter([(
                header::HeaderName::from_static(request_attribution::CLIENT_HEADER),
                header::HeaderValue::from_static(request_attribution::CLIENT_NAME),
            )]))
            .build()
            .map_err(|_| "无法创建 Harness 渠道客户端")?;
        let active = Arc::new(AtomicBool::new(true));
        let routes = Arc::new(StdRwLock::new(HashMap::new()));
        let state = Arc::new(HubState {
            token: token.clone(),
            active: active.clone(),
            routes: routes.clone(),
            client,
        });
        let task = serve_hub(listener, state);
        Ok(Self {
            base_url,
            token,
            routes,
            active,
            task,
        })
    }

    pub(super) fn bootstrap_patch(&self) -> Value {
        json!([
            {
                "id": "llm-pi-ai",
                "config": {"providers": {(PROVIDER): {
                    "apiKeyEnv": TOKEN_ENV,
                    "api": "openai-completions",
                    "baseURL": self.base_url,
                    "compat": {"supportsDeveloperRole": false, "maxTokensField": "max_tokens"},
                    "models": [{
                        "id": BOOTSTRAP_MODEL_ID,
                        "name": "Bootstrap",
                        "input": ["text", "image"]
                    }]
                }}}
            },
            {"id": "session-title-llm", "disabled": false}
        ])
    }

    pub(super) async fn upsert_model(
        &self,
        state: &AppState,
        selected_model: &str,
        accounts: &[(String, String)],
    ) -> Result<SyncedModelDescriptor, String> {
        let binding = agent_host::prepare_native_binding(state, accounts).await?;
        let selected = binding
            .catalog
            .models
            .iter()
            .find(|model| model.id == selected_model)
            .ok_or("选中的渠道模型已不可用")?;
        let catalog = channel_center::load_catalog(state.db.as_ref(), binding.catalog.revision)
            .map_err(|error| error.to_string())?;
        let model = catalog
            .channels
            .iter()
            .filter(|channel| channel.enabled)
            .find_map(|channel| {
                channel.models.iter().find(|model| {
                    model.available()
                        && channel_center::route_id(channel, model) == selected.model_id
                })
            })
            .ok_or("渠道版本缺少选中的模型")?;
        let upstream = reqwest::Url::parse(&format!("{}/chat/completions", binding.base_url))
            .map_err(|_| "本机渠道网关地址无效")?;
        if upstream.scheme() != "http" || upstream.host_str() != Some("127.0.0.1") {
            return Err("Harness 只接受本机渠道网关".into());
        }
        let route_id = selected.model_id.clone();
        let route_fingerprint = format!(
            "{:x}",
            Sha256::digest(
                serde_json::to_vec(&json!({
                    "revision": binding.catalog.revision,
                    "route": route_id,
                    "model": selected_model,
                    "upstream": upstream.as_str(),
                    "bearer": binding.bearer_token,
                    "accounts": accounts,
                }))
                .map_err(|_| "无法校验 Harness 渠道配置")?
            )
        );
        self.routes.write().unwrap().insert(
            selected_model.to_owned(),
            DynamicRoute {
                upstream_model: route_id,
                upstream,
                gateway_bearer: binding.bearer_token,
            },
        );
        Ok(SyncedModelDescriptor {
            id: selected_model.to_owned(),
            name: selected.name.clone(),
            input: vec!["text", "image"],
            context_window: model.reported_context_limit().map(u64::from),
            max_tokens: model.output_limit.map(u64::from),
            route_fingerprint,
        })
    }

    #[cfg(test)]
    fn insert_test_route(&self, key: &str, upstream_model: &str, upstream: reqwest::Url, bearer: &str) {
        self.routes.write().unwrap().insert(
            key.to_owned(),
            DynamicRoute {
                upstream_model: upstream_model.to_owned(),
                upstream,
                gateway_bearer: bearer.to_owned(),
            },
        );
    }
}

fn serve_hub(listener: TcpListener, state: Arc<HubState>) -> JoinHandle<()> {
    tokio::spawn(async move {
        let router = Router::new()
            .route("/v1/chat/completions", post(complete_dynamic))
            .layer(DefaultBodyLimit::max(
                channel_center::MAX_MODEL_REQUEST_BYTES as usize,
            ))
            .with_state(state);
        let _ = axum::serve(listener, router).await;
    })
}

fn valid_session_header(value: &str) -> bool {
    let raw = value.strip_prefix("lc:").unwrap_or(value);
    !raw.is_empty()
        && raw.len() <= 128
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

async fn complete_dynamic(
    State(state): State<Arc<HubState>>,
    headers: HeaderMap,
    Json(mut body): Json<Value>,
) -> Response {
    let authorized = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .is_some_and(|supplied| {
            crate::proxy::channel_gateway::constant_time_equal(
                supplied.as_bytes(),
                state.token.as_bytes(),
            )
        });
    if !authorized || !state.active.load(Ordering::Acquire) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let Some(requested_model) = body.get("model").and_then(Value::as_str) else {
        return (StatusCode::BAD_REQUEST, "missing model").into_response();
    };
    let route = state.routes.read().unwrap().get(requested_model).cloned();
    let Some(route) = route else {
        return (StatusCode::BAD_REQUEST, "model not registered in Harness hub").into_response();
    };
    body["model"] = json!(route.upstream_model);
    let mut request = state
        .client
        .post(route.upstream)
        .bearer_auth(&route.gateway_bearer);
    if let Some(session_header) = headers
        .get("x-lolicode-session-id")
        .and_then(|value| value.to_str().ok())
        .filter(|value| valid_session_header(value))
    {
        if let Ok(value) = header::HeaderValue::from_str(session_header) {
            request = request.header("x-lolicode-session-id", value);
        }
    }
    let Ok(result) = request.json(&body).send().await else {
        return StatusCode::BAD_GATEWAY.into_response();
    };
    let status = result.status();
    let content_type = result.headers().get(header::CONTENT_TYPE).cloned();
    let mut response = Response::new(Body::from_stream(result.bytes_stream()));
    *response.status_mut() = status;
    if let Some(content_type) = content_type {
        response
            .headers_mut()
            .insert(header::CONTENT_TYPE, content_type);
    }
    response
}

impl HarnessGateway {
    pub(super) async fn open(
        state: &AppState,
        selected_model: &str,
        session_id: &str,
        accounts: &[(String, String)],
    ) -> Result<Self, String> {
        let session_uuid = session_id
            .strip_prefix("lc:")
            .and_then(|id| uuid::Uuid::parse_str(id).ok())
            .filter(|uuid| session_id == format!("lc:{uuid}"))
            .ok_or("无效的 LoliCode 会话编号")?;
        let binding = agent_host::prepare_native_binding(state, accounts).await?;
        let selected = binding
            .catalog
            .models
            .iter()
            .find(|model| model.id == selected_model)
            .ok_or("选中的渠道模型已不可用")?;
        let catalog = channel_center::load_catalog(state.db.as_ref(), binding.catalog.revision)
            .map_err(|error| error.to_string())?;
        let model = catalog
            .channels
            .iter()
            .filter(|channel| channel.enabled)
            .find_map(|channel| {
                channel.models.iter().find(|model| {
                    model.available()
                        && channel_center::route_id(channel, model) == selected.model_id
                })
            })
            .ok_or("渠道版本缺少选中的模型")?;
        let upstream = reqwest::Url::parse(&format!("{}/chat/completions", binding.base_url))
            .map_err(|_| "本机渠道网关地址无效")?;
        if upstream.scheme() != "http" || upstream.host_str() != Some("127.0.0.1") {
            return Err("Harness 只接受本机渠道网关".into());
        }
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .map_err(|_| "无法创建 Harness 渠道连接")?;
        let base_url = format!(
            "http://{}/v1",
            listener
                .local_addr()
                .map_err(|_| "无法读取 Harness 渠道地址")?
        );
        let token = uuid::Uuid::new_v4().simple().to_string();
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .user_agent(request_attribution::USER_AGENT)
            .default_headers(HeaderMap::from_iter([
                (
                    header::HeaderName::from_static(request_attribution::CLIENT_HEADER),
                    header::HeaderValue::from_static(request_attribution::CLIENT_NAME),
                ),
                (
                    header::HeaderName::from_static("x-lolicode-session-id"),
                    header::HeaderValue::from_str(&format!("lc:{session_uuid}"))
                        .map_err(|_| "无效的 LoliCode 会话编号")?,
                ),
            ]))
            .build()
            .map_err(|_| "无法创建 Harness 渠道客户端")?;
        let profile_patch = profile_patch(&base_url, &model.id, selected, model);
        let reuse_fingerprint = format!(
            "{:x}",
            Sha256::digest(
                serde_json::to_vec(&json!({
                    "revision": binding.catalog.revision,
                    "route": selected.model_id,
                    "model": selected_model,
                    "upstream": upstream.as_str(),
                    "bearer": binding.bearer_token,
                    "accounts": accounts,
                }))
                .map_err(|_| "无法校验 Harness 渠道配置")?
            )
        );
        let active = Arc::new(AtomicBool::new(true));
        let lease = Arc::new(Lease {
            token: token.clone(),
            active: active.clone(),
            model: model.id.clone(),
            route: selected.model_id.clone(),
            upstream,
            gateway_bearer: binding.bearer_token,
            client,
        });
        let task = serve_lease(listener, lease);
        Ok(Self {
            model: model.id.clone(),
            profile_patch,
            token,
            reuse_fingerprint,
            active,
            task,
        })
    }
}

fn serve_lease(listener: TcpListener, lease: Arc<Lease>) -> JoinHandle<()> {
    tokio::spawn(async move {
        let router = Router::new()
            .route("/v1/chat/completions", post(complete))
            .layer(DefaultBodyLimit::max(
                channel_center::MAX_MODEL_REQUEST_BYTES as usize,
            ))
            .with_state(lease);
        let _ = axum::serve(listener, router).await;
    })
}

fn profile_patch(
    base_url: &str,
    model_id: &str,
    selected: &channel_center::AgentCatalogModel,
    raw: &channel_center::ChannelModel,
) -> Value {
    // The desktop forwards attachments to the selected channel, whose
    // endpoint decides whether it can process the image.
    let mut model = json!({"id": model_id, "name": selected.name, "input": ["text", "image"]});
    if let Some(limit) = raw.reported_context_limit() {
        model["contextWindow"] = json!(limit);
    }
    if let Some(limit) = raw.output_limit {
        model["maxTokens"] = json!(limit);
    }
    json!([{
        "id": "llm-pi-ai",
        "config": {"providers": {(PROVIDER): {
            "apiKeyEnv": TOKEN_ENV,
            "api": "openai-completions",
            "baseURL": base_url,
            "compat": {"supportsDeveloperRole": false, "maxTokensField": "max_tokens"},
            "models": [model]
        }}}
    }])
}

async fn complete(
    State(lease): State<Arc<Lease>>,
    headers: HeaderMap,
    Json(mut body): Json<Value>,
) -> Response {
    let authorized = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .is_some_and(|supplied| {
            crate::proxy::channel_gateway::constant_time_equal(
                supplied.as_bytes(),
                lease.token.as_bytes(),
            )
        });
    // The transport task owns HarnessGateway until the child stops. A long
    // active turn can outlive any fixed TTL; revocation belongs to owner Drop,
    // including requests arriving on already accepted keep-alive connections.
    if !authorized || !lease.active.load(Ordering::Acquire) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if body.get("model").and_then(Value::as_str) != Some(lease.model.as_str()) {
        return (StatusCode::BAD_REQUEST, "model outside Harness lease").into_response();
    }
    body["model"] = json!(lease.route);
    let result = lease
        .client
        .post(lease.upstream.clone())
        .bearer_auth(&lease.gateway_bearer)
        .json(&body)
        .send()
        .await;
    let Ok(result) = result else {
        return StatusCode::BAD_GATEWAY.into_response();
    };
    let status = result.status();
    let content_type = result.headers().get(header::CONTENT_TYPE).cloned();
    let mut response = Response::new(Body::from_stream(result.bytes_stream()));
    *response.status_mut() = status;
    if let Some(content_type) = content_type {
        response
            .headers_mut()
            .insert(header::CONTENT_TYPE, content_type);
    }
    response
}

#[cfg(test)]
#[path = "harness_gateway_tests.rs"]
mod tests;
