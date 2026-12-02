//! Narrow desktop account API. No URL, token, or generic body is accepted from UI.
use reqwest::{Client, Method};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fmt,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};

pub const BACKEND_BASE_URL: &str = "https://biodown.ye.aimeals.cn";
pub const CLIENT_VERSION: &str = env!("CARGO_PKG_VERSION");
const MAX_RESPONSE: usize = 1024 * 1024;
// Existing server byte ceiling; also below JavaScript's 2^53 - 1 safe integer.
const MAX_CONSUMPTION_BYTES: u64 = 100 * 1024_u64.pow(4);
const NATIVE_DEDUPE_PREFIX: &str = "native:";
// Client limit following the proposal, not a claim of online server enforcement.
const MAX_DEDUPE_KEY_CHARS: usize = 256;

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum ApiAction {
    Login {
        username: String,
        password: String,
    },
    Register {
        username: String,
        password: String,
        #[serde(default)]
        email: Option<String>,
        #[serde(default)]
        invite_code: Option<String>,
    },
    Info {},
    Redeem {
        code: String,
    },
    RequestEmailBindCode {
        email: String,
    },
    ConfirmEmailBind {
        email: String,
        code: String,
    },
    RequestPasswordReset {
        email: String,
    },
    ConfirmPasswordReset {
        email: String,
        code: String,
        new_password: String,
    },
    Packages {},
    CreateOrder {
        package_id: PackageId,
        pay_type: String,
        #[serde(default)]
        quantity: Option<u32>,
    },
    Checkin {},
    BalanceRecharge {
        amount: f64,
    },
    Orders {},
    Devices {},
    LoginLog {},
    ResetToken {},
    UpdateDevice {
        device_id: String,
        device_name: String,
    },
    ReportDevice {
        device_id: String,
        device_name: String,
    },
    InviteCopy {},
}

/// Existing UI/package responses may use numeric or textual IDs.
#[derive(Deserialize, Serialize)]
#[serde(untagged)]
pub enum PackageId {
    Number(u64),
    Text(String),
}

impl fmt::Debug for ApiAction {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("ApiAction([redacted])")
    }
}

#[derive(Default)]
struct Session {
    token: Option<String>,
    epoch: Option<Arc<AtomicBool>>,
}

/// Opaque process-local account binding. Not serializable and contains no token.
/// Only a successful authentication/token rotation can create its epoch.
pub struct ConsumptionSession {
    epoch: Arc<AtomicBool>,
}
impl fmt::Debug for ConsumptionSession {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("ConsumptionSession([redacted])")
    }
}

/// One-shot request with the dispatching account frozen, independent of the host
/// account mutex. Dropping/revoking a session cannot retract HTTP already sent.
/// Host-only reusable account authority. Never serialized; requests remain one-shot.
/// Revocation is shared with the original login, never with a later login.
pub struct ConsumptionAuthority {
    active: Arc<AtomicBool>,
    account: AccountClient,
    binding: ConsumptionSession,
}
impl fmt::Debug for ConsumptionAuthority {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("ConsumptionAuthority([redacted])")
    }
}
impl ConsumptionAuthority {
    pub fn request(&self, bytes: u64, id: &str) -> Result<ConsumptionRequest, ApiError> {
        self.ensure_current()?;
        let mut request = self
            .account
            .consume_transfer(&self.binding, bytes, Some(id))?;
        request.active = Some(self.active.clone());
        Ok(request)
    }
    pub fn ensure_current(&self) -> Result<(), ApiError> {
        if self.active.load(Ordering::SeqCst) && self.binding.epoch.load(Ordering::SeqCst) {
            Ok(())
        } else {
            Err(ApiError::NotAuthenticated)
        }
    }
    pub fn revoke(&self) {
        self.active.store(false, Ordering::SeqCst);
    }
}

pub struct ConsumptionRequest {
    active: Option<Arc<AtomicBool>>,
    account: AccountClient,
    body: Value,
    epoch: Arc<AtomicBool>,
}
impl fmt::Debug for ConsumptionRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("ConsumptionRequest([redacted])")
    }
}
impl ConsumptionRequest {
    pub async fn send(mut self) -> Result<UiResponse, ApiError> {
        if self
            .active
            .as_ref()
            .is_some_and(|active| !active.load(Ordering::SeqCst))
            || !self.epoch.load(Ordering::SeqCst)
        {
            return Err(ApiError::NotAuthenticated);
        }
        // This check is the local dispatch commitment, not atomic with HTTP send.
        // Revocation after it can allow even a not-yet-sent OLD-account request.
        // It can never substitute a newer account's token. No receipt replay.
        self.account
            .request(
                Method::POST,
                "/api/user/consume",
                self.body,
                Duration::from_secs(15),
                false,
            )
            .await
    }
}

/// Rust-only, bounded subscription transport. Never a UI response.
pub struct SpeedupRequest {
    #[cfg(feature = "local-test-fixture")]
    fixture_base: Option<String>,
    http: Client,
    token: String,
    epoch: Arc<AtomicBool>,
}
pub struct SpeedupPayload {
    bytes: Vec<u8>,
    epoch: Arc<AtomicBool>,
}
impl fmt::Debug for SpeedupRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SpeedupRequest([redacted])")
    }
}
impl fmt::Debug for SpeedupPayload {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SpeedupPayload([redacted])")
    }
}
impl SpeedupPayload {
    /// Synchronous trusted-host consumption, not an IPC/serialization interface.
    /// Revocation can race the callback; the host must also check before admission.
    pub fn with_bytes<T>(&self, f: impl FnOnce(&[u8]) -> T) -> Result<T, ApiError> {
        self.ensure_current()?;
        Ok(f(&self.bytes))
    }
    pub fn ensure_current(&self) -> Result<(), ApiError> {
        if self.epoch.load(Ordering::SeqCst) {
            Ok(())
        } else {
            Err(ApiError::NotAuthenticated)
        }
    }
}
impl SpeedupRequest {
    pub async fn send(self) -> Result<SpeedupPayload, ApiError> {
        if !self.epoch.load(Ordering::SeqCst) {
            return Err(ApiError::NotAuthenticated);
        }
        let base = BACKEND_BASE_URL;
        #[cfg(feature = "local-test-fixture")]
        let base = self.fixture_base.as_deref().unwrap_or(base);
        let mut response = self
            .http
            .get(format!("{base}/speedup"))
            .query(&[("token", self.token.as_str())])
            .timeout(Duration::from_secs(25))
            .send()
            .await
            .map_err(|_| ApiError::Transport)?;
        if response.status().as_u16() != 200 {
            return Err(ApiError::InvalidResponse);
        }
        if response
            .content_length()
            .is_some_and(|n| n > MAX_RESPONSE as u64)
        {
            return Err(ApiError::ResponseTooLarge);
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| ApiError::Transport)? {
            if chunk.len() > MAX_RESPONSE - bytes.len() {
                return Err(ApiError::ResponseTooLarge);
            }
            bytes.extend_from_slice(&chunk);
        }
        if !self.epoch.load(Ordering::SeqCst) {
            return Err(ApiError::NotAuthenticated);
        }
        Ok(SpeedupPayload {
            bytes,
            epoch: self.epoch,
        })
    }
}

pub struct AccountClient {
    http: Client,
    base: String,
    session: Session,
}
impl fmt::Debug for AccountClient {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AccountClient")
            .field("authenticated", &self.is_authenticated())
            .finish_non_exhaustive()
    }
}

/// Serializes directly to the sanitized backend JSON, not a new wrapper shape.
#[derive(Serialize)]
#[serde(transparent)]
pub struct UiResponse {
    data: Value,
    #[serde(skip)]
    status: u16,
}
impl UiResponse {
    pub fn data(&self) -> &Value {
        &self.data
    }
    pub fn status(&self) -> u16 {
        self.status
    }
}
impl fmt::Debug for UiResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("UiResponse")
            .field("status", &self.status)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum ApiError {
    NotAuthenticated,
    Transport,
    InvalidResponse,
    ResponseTooLarge,
    InvalidInput,
}
impl fmt::Display for ApiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::NotAuthenticated => "请先登录",
            Self::Transport => "连接服务器失败",
            Self::InvalidResponse => "服务器响应格式错误",
            Self::ResponseTooLarge => "服务器响应过大",
            Self::InvalidInput => "请求参数无效",
        })
    }
}
impl std::error::Error for ApiError {}

impl AccountClient {
    pub fn new() -> Result<Self, ApiError> {
        Self::build(BACKEND_BASE_URL)
    }
    fn build(base: &str) -> Result<Self, ApiError> {
        let http = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(15))
            .connect_timeout(Duration::from_secs(10))
            .no_proxy()
            .build()
            .map_err(|_| ApiError::Transport)?;
        Ok(Self {
            http,
            base: base.to_owned(),
            session: Session::default(),
        })
    }
    #[cfg(test)]
    fn for_test(base: &str) -> Self {
        let url = reqwest::Url::parse(base).unwrap();
        assert_eq!(url.host_str(), Some("127.0.0.1"));
        Self::build(base).unwrap()
    }
    #[cfg(feature = "local-test-fixture")]
    pub fn local_fixture(port: u16) -> Self {
        assert_ne!(port, 0);
        let mut account = Self::build(&format!("http://127.0.0.1:{port}")).unwrap();
        account.session.token = Some("synthetic-local-account".into());
        account.session.epoch = Some(Arc::new(AtomicBool::new(true)));
        account
    }
    pub fn is_authenticated(&self) -> bool {
        self.session.token.is_some()
    }
    pub fn restore_session_token(&mut self, token: String) {
        let trimmed = token.trim();
        if trimmed.is_empty() || trimmed.len() > 512 || trimmed.chars().any(char::is_control) {
            return;
        }
        self.revoke_consumption();
        self.session.token = Some(trimmed.to_owned());
        self.session.epoch = Some(Arc::new(AtomicBool::new(true)));
    }
    pub fn session_token(&self) -> Option<&str> {
        self.session.token.as_deref()
    }
    fn revoke_consumption(&mut self) {
        if let Some(epoch) = self.session.epoch.take() {
            epoch.store(false, Ordering::SeqCst);
        }
    }
    pub fn logout(&mut self) {
        self.revoke_consumption();
        self.session.token = None;
    }
    pub fn consumption_session(&self) -> Result<ConsumptionSession, ApiError> {
        let epoch = self
            .session
            .epoch
            .as_ref()
            .ok_or(ApiError::NotAuthenticated)?;
        if self.session.token.is_none() || !epoch.load(Ordering::SeqCst) {
            return Err(ApiError::NotAuthenticated);
        }
        Ok(ConsumptionSession {
            epoch: epoch.clone(),
        })
    }

    pub async fn execute(&mut self, action: ApiAction) -> Result<UiResponse, ApiError> {
        use ApiAction::*;
        let rotates = matches!(action, Login { .. } | Register { .. } | ResetToken {});
        let login = matches!(action, Login { .. } | Register { .. });
        // A new login attempt must not silently retain the previous account.
        if login {
            self.logout();
        } else if rotates {
            // Preserve the old token for the reset endpoint, but never authorize
            // consumption after an ambiguous/failed reset without reauthentication.
            self.revoke_consumption();
        }
        let mut method = Method::POST;
        let mut authenticated = true;
        let mut timeout = Duration::from_secs(15);
        let (path, mut body) = match action {
            Login { username, password } => {
                authenticated = false;
                timeout = Duration::from_secs(10);
                (
                    "/api/auth/login",
                    json!({"username":username,"password":password,"source":"desktop"}),
                )
            }
            Register {
                username,
                password,
                email,
                invite_code,
            } => {
                authenticated = false;
                timeout = Duration::from_secs(10);
                let mut b = json!({"username":username,"password":password,"source":"desktop"});
                if let Some(v) = email {
                    b["email"] = json!(v);
                }
                if let Some(v) = invite_code {
                    b["inviteCode"] = json!(v);
                }
                ("/api/auth/register", b)
            }
            Info {} => {
                method = Method::GET;
                ("/api/user/info", json!({"version":CLIENT_VERSION}))
            }
            Redeem { code } => ("/api/user/redeem", json!({"code":code})),
            RequestEmailBindCode { email } => {
                ("/api/user/email/request-code", json!({"email":email}))
            }
            ConfirmEmailBind { email, code } => (
                "/api/user/email/confirm",
                json!({"email":email,"code":code}),
            ),
            RequestPasswordReset { email } => {
                authenticated = false;
                ("/api/auth/password-reset/request", json!({"email":email}))
            }
            ConfirmPasswordReset {
                email,
                code,
                new_password,
            } => {
                authenticated = false;
                (
                    "/api/auth/password-reset/confirm",
                    json!({"email":email,"code":code,"newPassword":new_password}),
                )
            }
            Packages {} => {
                authenticated = false;
                method = Method::GET;
                ("/api/pay/packages", json!({}))
            }
            CreateOrder {
                package_id,
                pay_type,
                quantity,
            } => {
                let mut b = json!({"packageId":package_id,"payType":pay_type});
                if let Some(v) = quantity {
                    b["quantity"] = json!(v);
                }
                ("/api/pay/create", b)
            }
            Checkin {} => ("/api/user/checkin", json!({})),
            BalanceRecharge { amount } => {
                if !amount.is_finite() {
                    return Err(ApiError::InvalidInput);
                }
                ("/api/balance/recharge", json!({"amount":amount}))
            }
            Orders {} => {
                method = Method::GET;
                ("/api/user/orders", json!({}))
            }
            Devices {} => {
                method = Method::GET;
                ("/api/user/device", json!({}))
            }
            LoginLog {} => {
                method = Method::GET;
                ("/api/user/login-log", json!({}))
            }
            ResetToken {} => ("/api/user/token/reset", json!({})),
            UpdateDevice {
                device_id,
                device_name,
            }
            | ReportDevice {
                device_id,
                device_name,
            } => (
                "/api/user/device",
                json!({"deviceId":device_id,"deviceName":device_name}),
            ),
            InviteCopy {} => ("/api/user/invite/copy", json!({})),
        };
        if authenticated {
            body["token"] = json!(self
                .session
                .token
                .as_ref()
                .ok_or(ApiError::NotAuthenticated)?);
        }
        self.request(method, path, body, timeout, rotates).await
    }

    pub fn consumption_authority(&self) -> Result<ConsumptionAuthority, ApiError> {
        let binding = self.consumption_session()?;
        Ok(ConsumptionAuthority {
            active: Arc::new(AtomicBool::new(true)),
            account: AccountClient {
                http: self.http.clone(),
                base: self.base.clone(),
                session: Session {
                    token: self.session.token.clone(),
                    epoch: Some(binding.epoch.clone()),
                },
            },
            binding,
        })
    }

    pub fn prepare_speedup(
        &self,
        binding: &ConsumptionSession,
    ) -> Result<SpeedupRequest, ApiError> {
        let epoch = self
            .session
            .epoch
            .as_ref()
            .ok_or(ApiError::NotAuthenticated)?;
        if !Arc::ptr_eq(epoch, &binding.epoch) || !epoch.load(Ordering::SeqCst) {
            return Err(ApiError::NotAuthenticated);
        }
        Ok(SpeedupRequest {
            #[cfg(feature = "local-test-fixture")]
            fixture_base: if self.base.starts_with("http://127.0.0.1:") {
                Some(self.base.clone())
            } else {
                None
            },
            http: self.http.clone(),
            token: self
                .session
                .token
                .as_ref()
                .ok_or(ApiError::NotAuthenticated)?
                .clone(),
            epoch: epoch.clone(),
        })
    }

    /// Trusted transfer-owner entry only; never expose as a UI action.
    /// Caller gates eligible completed accelerated data and owns receipt replay.
    /// No automatic retry, local dedupe, or receipt acknowledgement is performed.
    /// After session authorization, reject invalid input before building a request.
    /// IDs must have no edge whitespace or control characters; never trim/normalize.
    /// The client-only 256 Unicode-scalar cap includes the `native:` prefix.
    pub fn consume_transfer(
        &self,
        binding: &ConsumptionSession,
        bytes: u64,
        native_transfer_id: Option<&str>,
    ) -> Result<ConsumptionRequest, ApiError> {
        let epoch = self
            .session
            .epoch
            .as_ref()
            .ok_or(ApiError::NotAuthenticated)?;
        if !Arc::ptr_eq(epoch, &binding.epoch) || !epoch.load(Ordering::SeqCst) {
            return Err(ApiError::NotAuthenticated);
        }
        let token = self
            .session
            .token
            .as_ref()
            .ok_or(ApiError::NotAuthenticated)?;
        if bytes > MAX_CONSUMPTION_BYTES {
            return Err(ApiError::InvalidInput);
        }
        if let Some(id) = native_transfer_id {
            if id.is_empty()
                || id.starts_with(char::is_whitespace)
                || id.ends_with(char::is_whitespace)
                || id.chars().any(char::is_control)
                || id.chars().count() > MAX_DEDUPE_KEY_CHARS - NATIVE_DEDUPE_PREFIX.chars().count()
            {
                return Err(ApiError::InvalidInput);
            }
        }
        let mut body = json!({"token":token,"bytes":bytes});
        if let Some(id) = native_transfer_id {
            body["dedupeKey"] = json!(format!("{NATIVE_DEDUPE_PREFIX}{id}"));
        }
        Ok(ConsumptionRequest {
            active: None,
            account: AccountClient {
                http: self.http.clone(),
                base: self.base.clone(),
                session: Session {
                    token: Some(token.clone()),
                    epoch: None,
                },
            },
            body,
            epoch: epoch.clone(),
        })
    }

    async fn request(
        &mut self,
        method: Method,
        path: &'static str,
        body: Value,
        timeout: Duration,
        rotates: bool,
    ) -> Result<UiResponse, ApiError> {
        let mut secrets = Vec::new();
        collect_secrets(&body, &mut secrets);
        if let Some(token) = &self.session.token {
            secrets.push(token.clone());
        }
        let mut request = self
            .http
            .request(method.clone(), format!("{}{path}", self.base))
            .timeout(timeout);
        request = if method == Method::GET {
            request.query(&body)
        } else {
            request.json(&body)
        };
        let mut response = request.send().await.map_err(|_| ApiError::Transport)?;
        let status = response.status();
        if response
            .content_length()
            .is_some_and(|n| n > MAX_RESPONSE as u64)
        {
            return Err(ApiError::ResponseTooLarge);
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| ApiError::Transport)? {
            if bytes.len() + chunk.len() > MAX_RESPONSE {
                return Err(ApiError::ResponseTooLarge);
            }
            bytes.extend_from_slice(&chunk);
        }
        let mut data: Value =
            serde_json::from_slice(&bytes).map_err(|_| ApiError::InvalidResponse)?;
        collect_secrets(&data, &mut secrets);
        if rotates
            && status.is_success()
            && data.get("success").and_then(Value::as_bool) == Some(true)
        {
            if let Some(token) = data
                .get("token")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                self.revoke_consumption();
                self.session.token = Some(token.to_owned());
                self.session.epoch = Some(Arc::new(AtomicBool::new(true)));
            }
        }
        sanitize(&mut data, &secrets);
        Ok(UiResponse {
            data,
            status: status.as_u16(),
        })
    }
}

fn sensitive_key(key: &str) -> bool {
    let key = key.to_ascii_lowercase().replace(['_', '-'], "");
    key.contains("token")
        || key.contains("password")
        || matches!(key.as_str(), "authorization" | "cookie" | "secret")
}
fn collect_secrets(value: &Value, out: &mut Vec<String>) {
    match value {
        Value::Object(map) => {
            for (key, value) in map {
                if sensitive_key(key) {
                    if let Some(s) = value.as_str().filter(|s| !s.is_empty()) {
                        out.push(s.to_owned());
                    }
                }
                collect_secrets(value, out);
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_secrets(item, out);
            }
        }
        _ => {}
    }
}
fn sanitize(value: &mut Value, secrets: &[String]) {
    match value {
        Value::Object(map) => {
            map.retain(|key, _| !sensitive_key(key));
            for item in map.values_mut() {
                sanitize(item, secrets);
            }
        }
        Value::Array(items) => {
            for item in items {
                sanitize(item, secrets);
            }
        }
        Value::String(text) => {
            for secret in secrets {
                *text = text.replace(secret, "[redacted]");
                let encoded =
                    reqwest::Url::parse_with_params("https://redacted.invalid", &[("v", secret)])
                        .expect("fixed URL");
                if let Some(query) = encoded.query() {
                    *text = text.replace(&query[2..], "[redacted]");
                }
            }
            // Never return a server-echoed token query (including unknown tokens).
            if text.to_ascii_lowercase().contains("token=") {
                *text = "[redacted URL]".into();
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests;
