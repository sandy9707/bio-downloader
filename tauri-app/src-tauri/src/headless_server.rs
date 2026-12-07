//! Pure-Rust HTTP/1.1 + SSE server for headless Linux BioDownloader Pro.
//! Security contract (aligned with Codex 6.2 Astra Revision 3):
//! - Loopback-only by default (`127.0.0.1:43280`); non-loopback requires explicit `--allow-remote`.
//! - Per-run 256-bit random session token, constant-time compared (`ct_eq`).
//! - Strict `Host` validation on every request (anti-DNS-rebinding).
//! - Cookie unlock via `GET /?access_token=<tok>` -> `HttpOnly; SameSite=Strict` + `302 /`
//!   or `POST /api/auth/unlock`.
//! - Protected routes (`/api/invoke`, `/api/events`, `/__biodl_web_bridge.js`, static UI) require
//!   either `Authorization: Bearer <token>` OR valid `biodl_session` cookie (plus exact
//!   same-origin `Origin == http://<Host>` on every `POST`).
//! - `Content-Type: application/json` (`415`), 2 MiB body cap (`413`), security headers on all responses.

use crate::headless_dispatch::{dispatch_command, DispatchError};
use crate::host::{EventSink, HostContext};
use bytes::Bytes;
use futures_util::stream;
use http::{header, Method, Request, Response, StatusCode};
use http_body_util::{BodyExt, Full, Limited, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use serde::Deserialize;
use serde_json::{json, Value};
use std::convert::Infallible;
use std::net::{IpAddr, SocketAddr};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::broadcast;

const MAX_BODY_BYTES: usize = 2 * 1024 * 1024;
const SESSION_COOKIE: &str = "biodl_session";
const BRIDGE_JS: &str = include_str!("headless_bridge.js");

const UNLOCK_HTML: &str = r#"<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>BioDownloader Pro · 解锁本地控制台</title>
  <style>
    body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f4f6f9;color:#1e293b;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;padding:16px}
    .card{width:min(440px,100%);background:#fff;border:1px solid #e2e8f0;border-radius:14px;padding:28px;box-shadow:0 16px 40px -16px rgba(15,23,42,.18)}
    h1{margin:0 0 8px;font-size:20px}
    p{margin:0 0 18px;font-size:13.5px;color:#475569;line-height:1.65}
    input{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #cbd5e1;border-radius:8px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px}
    button{margin-top:12px;width:100%;padding:10px;border:none;border-radius:8px;background:#4f46e5;color:#fff;font-weight:600;font-size:14px;cursor:pointer}
    button:disabled{opacity:.6;cursor:default}
    .err{margin-top:10px;font-size:13px;color:#dc2626;min-height:18px}
  </style>
</head>
<body>
  <main class="card">
    <h1>BioDownloader Pro Linux 控制台</h1>
    <p>为保护多用户服务器上的账号与下载安全，请粘贴终端启动 <code>biodl start</code> 时显示的访问令牌（或直接打开终端打印的免输入链接）。</p>
    <form id="f">
      <input id="tok" type="password" autocomplete="off" placeholder="粘贴 64 位访问令牌…" required>
      <button id="btn" type="submit">解锁控制台</button>
      <div class="err" id="err" role="alert"></div>
    </form>
  </main>
  <script>
    const f=document.getElementById('f'),tok=document.getElementById('tok'),err=document.getElementById('err'),btn=document.getElementById('btn');
    f.addEventListener('submit',async e=>{
      e.preventDefault();err.textContent='';btn.disabled=true;
      try{
        const r=await fetch('/api/auth/unlock',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:tok.value.trim()})});
        const j=await r.json().catch(()=>({}));
        if(!r.ok||!j.ok){err.textContent=j.error||'令牌无效，请核对终端输出';return;}
        location.replace('/');
      }catch(_){err.textContent='连接服务失败，请确认 biodl start 与 SSH 端口转发仍在运行';}
      finally{btn.disabled=false;}
    });
  </script>
</body>
</html>"#;

#[derive(Clone, Debug)]
pub struct SseEvent {
    pub event: String,
    pub payload_json: String,
}

pub struct BroadcastEventSink {
    tx: broadcast::Sender<SseEvent>,
}

impl BroadcastEventSink {
    pub fn new(capacity: usize) -> (Arc<Self>, broadcast::Sender<SseEvent>) {
        let (tx, _) = broadcast::channel(capacity);
        (Arc::new(Self { tx: tx.clone() }), tx)
    }
}

impl EventSink for BroadcastEventSink {
    fn emit_json(&self, event: &str, payload: Value) {
        if let Ok(payload_json) = serde_json::to_string(&payload) {
            let _ = self.tx.send(SseEvent {
                event: event.to_owned(),
                payload_json,
            });
        }
    }
}

pub fn generate_session_token() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub struct ServerConfig {
    pub bind_ip: IpAddr,
    pub port: u16,
    pub allow_remote: bool,
    pub session_token: String,
}

struct ServerState {
    ctx: Arc<HostContext>,
    events_tx: broadcast::Sender<SseEvent>,
    session_token: String,
    bind_ip: IpAddr,
    allow_remote: bool,
}

type BoxBody = http_body_util::combinators::BoxBody<Bytes, Infallible>;

fn full_body(data: impl Into<Bytes>) -> BoxBody {
    Full::new(data.into()).boxed()
}

fn with_security_headers(mut builder: http::response::Builder) -> http::response::Builder {
    builder = builder
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(header::REFERRER_POLICY, "no-referrer")
        .header(header::X_FRAME_OPTIONS, "DENY");
    builder
}

fn json_response(status: StatusCode, value: Value) -> Response<BoxBody> {
    let body = serde_json::to_vec(&value).unwrap_or_else(|_| b"{}".to_vec());
    with_security_headers(Response::builder())
        .status(status)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .body(full_body(body))
        .unwrap()
}

fn text_response(status: StatusCode, content_type: &'static str, body: impl Into<Bytes>) -> Response<BoxBody> {
    with_security_headers(Response::builder())
        .status(status)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CACHE_CONTROL, "no-store")
        .body(full_body(body))
        .unwrap()
}

fn host_without_port(host_header: &str) -> Option<&str> {
    let trimmed = host_header.trim();
    if trimmed.is_empty() || trimmed.contains('/') || trimmed.contains('@') || trimmed.chars().any(char::is_whitespace) {
        return None;
    }
    if let Some(rest) = trimmed.strip_prefix('[') {
        let end = rest.find(']')?;
        let after = &rest[end + 1..];
        if !after.is_empty() && !after.starts_with(':') {
            return None;
        }
        return Some(&trimmed[..=end + 1]);
    }
    Some(trimmed.split(':').next().unwrap_or(trimmed))
}

fn is_allowed_host(state: &ServerState, host_header: &str) -> bool {
    let Some(host_only) = host_without_port(host_header) else {
        return false;
    };
    let lower = host_only.to_ascii_lowercase();
    if matches!(lower.as_str(), "127.0.0.1" | "localhost" | "[::1]") {
        return true;
    }
    if state.allow_remote {
        let bound = match state.bind_ip {
            IpAddr::V4(v4) => v4.to_string(),
            IpAddr::V6(v6) => format!("[{v6}]"),
        };
        if state.bind_ip.is_unspecified() {
            // When bound to 0.0.0.0 / :: with --allow-remote, accept numeric IPs or clean hostnames
            // (still strictly rejecting malformed/control/path strings).
            return host_only.len() <= 253
                && host_only
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b".-:[]".contains(&b));
        }
        return lower == bound.to_ascii_lowercase();
    }
    false
}

fn extract_cookie_token<'a>(req: &'a Request<Incoming>) -> Option<&'a str> {
    for val in req.headers().get_all(header::COOKIE) {
        let Ok(s) = val.to_str() else { continue };
        for part in s.split(';') {
            let trimmed = part.trim();
            if let Some((k, v)) = trimmed.split_once('=') {
                if k.trim() == SESSION_COOKIE {
                    return Some(v.trim());
                }
            }
        }
    }
    None
}

fn extract_bearer_token<'a>(req: &'a Request<Incoming>) -> Option<&'a str> {
    let raw = req.headers().get(header::AUTHORIZATION)?.to_str().ok()?;
    let rest = raw.strip_prefix("Bearer ").or_else(|| raw.strip_prefix("bearer "))?;
    Some(rest.trim())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum AuthKind {
    Bearer,
    Cookie,
}

fn check_auth(state: &ServerState, req: &Request<Incoming>) -> Option<AuthKind> {
    if let Some(tok) = extract_bearer_token(req) {
        if ct_eq(tok.as_bytes(), state.session_token.as_bytes()) {
            return Some(AuthKind::Bearer);
        }
    }
    if let Some(tok) = extract_cookie_token(req) {
        if ct_eq(tok.as_bytes(), state.session_token.as_bytes()) {
            return Some(AuthKind::Cookie);
        }
    }
    None
}

fn origin_matches_host(origin: &str, host_header: &str) -> bool {
    let expected_http = format!("http://{}", host_header.trim());
    origin.eq_ignore_ascii_case(&expected_http)
}

fn verify_origin_for_request(
    req: &Request<Incoming>,
    host_header: &str,
    auth: Option<AuthKind>,
    require_same_origin_on_post: bool,
) -> bool {
    let origin = req.headers().get(header::ORIGIN).and_then(|v| v.to_str().ok());
    if let Some(orig) = origin {
        return origin_matches_host(orig, host_header);
    }
    if require_same_origin_on_post && req.method() == Method::POST {
        // Bearer-authenticated CLI/automation requests do not carry browser Origin;
        // cookie-authenticated POST requests MUST carry a matching same-origin Origin header.
        return matches!(auth, Some(AuthKind::Bearer));
    }
    true
}

fn query_param(query: Option<&str>, key: &str) -> Option<String> {
    let q = query?;
    for pair in q.split('&') {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        if k == key {
            return Some(v.to_owned());
        }
    }
    None
}

fn mime_for_path(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("html") | Some("htm") => "text/html; charset=utf-8",
        Some("js") | Some("mjs") => "application/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        _ => "application/octet-stream",
    }
}

fn safe_ui_file(ui_dir: &Path, req_path: &str) -> Result<PathBuf, StatusCode> {
    let rel = req_path.trim_start_matches('/');
    let rel = if rel.is_empty() { "index.html" } else { rel };
    if rel.contains('\0') {
        return Err(StatusCode::FORBIDDEN);
    }
    let canon_root = std::fs::canonicalize(ui_dir).map_err(|_| StatusCode::NOT_FOUND)?;
    let mut joined = canon_root.clone();
    for comp in Path::new(rel).components() {
        match comp {
            Component::Normal(seg) => {
                let s = seg.to_string_lossy();
                if s.starts_with('.') || s == "tests" {
                    return Err(StatusCode::FORBIDDEN);
                }
                joined.push(seg);
            }
            _ => return Err(StatusCode::FORBIDDEN),
        }
    }
    let canon = std::fs::canonicalize(&joined).map_err(|_| StatusCode::NOT_FOUND)?;
    if !canon.starts_with(&canon_root) || !canon.is_file() {
        return Err(StatusCode::FORBIDDEN);
    }
    Ok(canon)
}

fn inject_bridge_into_html(html: &str) -> String {
    let tag = "<script src=\"/__biodl_web_bridge.js\"></script>\n  ";
    if let Some(pos) = html.find("<script type=\"module\" src=\"./app.js\">") {
        let mut out = String::with_capacity(html.len() + tag.len());
        out.push_str(&html[..pos]);
        out.push_str(tag);
        out.push_str(&html[pos..]);
        out
    } else if let Some(pos) = html.find("</head>") {
        let mut out = String::with_capacity(html.len() + tag.len());
        out.push_str(&html[..pos]);
        out.push_str(tag);
        out.push_str(&html[pos..]);
        out
    } else {
        format!("{tag}{html}")
    }
}

async fn read_json_body(req: Request<Incoming>) -> Result<Value, (StatusCode, String)> {
    let ct = req
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !ct
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .eq_ignore_ascii_case("application/json")
    {
        return Err((
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Content-Type 必须为 application/json".into(),
        ));
    }
    let collected = Limited::new(req.into_body(), MAX_BODY_BYTES)
        .collect()
        .await
        .map_err(|_| (StatusCode::PAYLOAD_TOO_LARGE, "请求体超过 2 MiB 限制".into()))?;
    let bytes = collected.to_bytes();
    serde_json::from_slice(&bytes)
        .map_err(|_| (StatusCode::BAD_REQUEST, "请求 JSON 格式无效".into()))
}

async fn handle_request(
    state: Arc<ServerState>,
    req: Request<Incoming>,
) -> Result<Response<BoxBody>, Infallible> {
    let Some(host_header) = req
        .headers()
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned)
    else {
        return Ok(json_response(
            StatusCode::BAD_REQUEST,
            json!({ "ok": false, "error": "缺少 Host 请求头" }),
        ));
    };
    if !is_allowed_host(&state, &host_header) {
        return Ok(json_response(
            StatusCode::FORBIDDEN,
            json!({ "ok": false, "error": "拒绝非法 Host 请求头" }),
        ));
    }

    let method = req.method().clone();
    let path = req.uri().path().to_owned();
    let query = req.uri().query().map(str::to_owned);

    // 1. One-click terminal URL unlock: GET /?access_token=<tok> -> Set-Cookie + 302 /
    if method == Method::GET && path == "/" {
        if let Some(token) = query_param(query.as_deref(), "access_token") {
            if ct_eq(token.as_bytes(), state.session_token.as_bytes()) {
                let cookie = format!(
                    "{SESSION_COOKIE}={}; HttpOnly; SameSite=Strict; Path=/",
                    state.session_token
                );
                return Ok(with_security_headers(Response::builder())
                    .status(StatusCode::FOUND)
                    .header(header::SET_COOKIE, cookie)
                    .header(header::LOCATION, "/")
                    .header(header::CACHE_CONTROL, "no-store")
                    .body(full_body(Bytes::new()))
                    .unwrap());
            }
            return Ok(text_response(
                StatusCode::UNAUTHORIZED,
                "text/html; charset=utf-8",
                UNLOCK_HTML,
            ));
        }
    }

    // 2. Manual unlock form endpoint: POST /api/auth/unlock
    if method == Method::POST && path == "/api/auth/unlock" {
        if !verify_origin_for_request(&req, &host_header, None, false) {
            return Ok(json_response(
                StatusCode::FORBIDDEN,
                json!({ "ok": false, "error": "跨站 Origin 被拒绝" }),
            ));
        }
        let body = match read_json_body(req).await {
            Ok(v) => v,
            Err((status, msg)) => {
                return Ok(json_response(status, json!({ "ok": false, "error": msg })));
            }
        };
        let submitted = body
            .get("token")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        if !ct_eq(submitted.as_bytes(), state.session_token.as_bytes()) {
            return Ok(json_response(
                StatusCode::UNAUTHORIZED,
                json!({ "ok": false, "error": "访问令牌无效" }),
            ));
        }
        let cookie = format!(
            "{SESSION_COOKIE}={}; HttpOnly; SameSite=Strict; Path=/",
            state.session_token
        );
        return Ok(with_security_headers(Response::builder())
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
            .header(header::SET_COOKIE, cookie)
            .header(header::CACHE_CONTROL, "no-store")
            .body(full_body(r#"{"ok":true}"#))
            .unwrap());
    }

    // 3. Enforce session auth on all remaining routes
    let auth = check_auth(&state, &req);
    if auth.is_none() {
        if method == Method::GET && (path == "/" || path == "/index.html") {
            return Ok(text_response(
                StatusCode::OK,
                "text/html; charset=utf-8",
                UNLOCK_HTML,
            ));
        }
        return Ok(json_response(
            StatusCode::UNAUTHORIZED,
            json!({ "ok": false, "error": "未认证：请先使用终端令牌解锁或提供 Bearer Token" }),
        ));
    }

    if !verify_origin_for_request(&req, &host_header, auth, true) {
        return Ok(json_response(
            StatusCode::FORBIDDEN,
            json!({ "ok": false, "error": "Origin 校验失败" }),
        ));
    }

    // 4. Protected JSON-RPC invoke endpoint
    if method == Method::POST && path == "/api/invoke" {
        let body = match read_json_body(req).await {
            Ok(v) => v,
            Err((status, msg)) => {
                return Ok(json_response(status, json!({ "ok": false, "error": msg })));
            }
        };
        #[derive(Deserialize)]
        struct InvokeReq {
            command: String,
            #[serde(default)]
            args: Value,
        }
        let parsed: InvokeReq = match serde_json::from_value(body) {
            Ok(v) => v,
            Err(_) => {
                return Ok(json_response(
                    StatusCode::BAD_REQUEST,
                    json!({ "ok": false, "error": "缺少有效 command 字段" }),
                ));
            }
        };
        return Ok(match dispatch_command(&state.ctx, &parsed.command, parsed.args).await {
            Ok(outcome) => {
                let mut obj = json!({
                    "ok": true,
                    "result": outcome.result,
                });
                if let Some(se) = outcome.side_effect {
                    obj["sideEffect"] = serde_json::to_value(se).unwrap_or(Value::Null);
                }
                json_response(StatusCode::OK, obj)
            }
            Err(DispatchError { status, message }) => {
                let http_status =
                    StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
                json_response(http_status, json!({ "ok": false, "error": message }))
            }
        });
    }

    // 5. Protected SSE event stream
    if method == Method::GET && path == "/api/events" {
        let rx = state.events_tx.subscribe();
        let initial = stream::once(async {
            Ok::<Frame<Bytes>, Infallible>(Frame::data(Bytes::from_static(b": connected\n\n")))
        });
        let live = stream::unfold(rx, |mut rx| async move {
            loop {
                match tokio::time::timeout(Duration::from_secs(20), rx.recv()).await {
                    Ok(Ok(msg)) => {
                        let frame = format!("event: {}\ndata: {}\n\n", msg.event, msg.payload_json);
                        return Some((Ok::<Frame<Bytes>, Infallible>(Frame::data(Bytes::from(frame))), rx));
                    }
                    Ok(Err(broadcast::error::RecvError::Lagged(_))) => {
                        let frame = ": lagged\n\n";
                        return Some((Ok(Frame::data(Bytes::from_static(frame.as_bytes()))), rx));
                    }
                    Ok(Err(broadcast::error::RecvError::Closed)) => return None,
                    Err(_) => {
                        return Some((Ok(Frame::data(Bytes::from_static(b": keepalive\n\n"))), rx));
                    }
                }
            }
        });
        let combined = futures_util::StreamExt::chain(initial, live);
        let body = BodyExt::boxed(StreamBody::new(combined));
        return Ok(with_security_headers(Response::builder())
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/event-stream; charset=utf-8")
            .header(header::CACHE_CONTROL, "no-cache")
            .header("x-accel-buffering", "no")
            .body(body)
            .unwrap());
    }

    // 6. Protected server-injected bridge script
    if method == Method::GET && path == "/__biodl_web_bridge.js" {
        return Ok(text_response(
            StatusCode::OK,
            "application/javascript; charset=utf-8",
            BRIDGE_JS,
        ));
    }

    // 7. Protected static UI files from ui_dir
    if method == Method::GET {
        let Some(ui_dir) = state.ctx.ui_dir.as_deref() else {
            return Ok(text_response(
                StatusCode::NOT_FOUND,
                "text/plain; charset=utf-8",
                "UI 资源目录未配置",
            ));
        };
        let file_path = match safe_ui_file(ui_dir, &path) {
            Ok(p) => p,
            Err(code) => {
                return Ok(text_response(
                    code,
                    "text/plain; charset=utf-8",
                    if code == StatusCode::FORBIDDEN {
                        "Forbidden"
                    } else {
                        "Not Found"
                    },
                ));
            }
        };
        let Ok(raw) = tokio::fs::read(&file_path).await else {
            return Ok(text_response(
                StatusCode::NOT_FOUND,
                "text/plain; charset=utf-8",
                "Not Found",
            ));
        };
        if path == "/" || path == "/index.html" {
            let html = String::from_utf8_lossy(&raw);
            let injected = inject_bridge_into_html(&html);
            return Ok(text_response(
                StatusCode::OK,
                "text/html; charset=utf-8",
                injected,
            ));
        }
        let mime = mime_for_path(&file_path);
        return Ok(with_security_headers(Response::builder())
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, mime)
            .header(header::CACHE_CONTROL, "no-cache")
            .body(full_body(raw))
            .unwrap());
    }

    Ok(json_response(
        StatusCode::METHOD_NOT_ALLOWED,
        json!({ "ok": false, "error": "Method Not Allowed" }),
    ))
}

pub struct RunningServer {
    pub local_addr: SocketAddr,
    shutdown_tx: Option<tokio::sync::oneshot::Sender<()>>,
    join: tokio::task::JoinHandle<()>,
}

impl RunningServer {
    pub async fn shutdown(mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        let _ = self.join.await;
    }
}

pub async fn start_server(
    ctx: Arc<HostContext>,
    events_tx: broadcast::Sender<SseEvent>,
    config: ServerConfig,
) -> Result<RunningServer, String> {
    if !config.bind_ip.is_loopback() && !config.allow_remote {
        return Err("拒绝监听非本机回环地址；如确需局域网/公网监听请显式附加 --allow-remote".into());
    }
    let addr = SocketAddr::new(config.bind_ip, config.port);
    let listener = TcpListener::bind(addr)
        .await
        .map_err(|e| format!("无法监听 {addr}（端口可能被占用）：{e}"))?;
    let local_addr = listener
        .local_addr()
        .map_err(|e| format!("无法获取监听地址：{e}"))?;

    let state = Arc::new(ServerState {
        ctx,
        events_tx,
        session_token: config.session_token,
        bind_ip: config.bind_ip,
        allow_remote: config.allow_remote,
    });

    let (shutdown_tx, mut shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let join = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = &mut shutdown_rx => break,
                accepted = listener.accept() => {
                    let Ok((stream, _peer)) = accepted else { continue };
                    let io = TokioIo::new(stream);
                    let state_conn = Arc::clone(&state);
                    tokio::spawn(async move {
                        let service = service_fn(move |req| {
                            handle_request(Arc::clone(&state_conn), req)
                        });
                        let _ = http1::Builder::new()
                            .keep_alive(true)
                            .serve_connection(io, service)
                            .await;
                    });
                }
            }
        }
    });

    Ok(RunningServer {
        local_addr,
        shutdown_tx: Some(shutdown_tx),
        join,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;

    async fn spawn_test_server() -> (RunningServer, String, PathBuf) {
        let tmp = std::env::temp_dir().join(format!("biodl-srv-test-{}", uuid::Uuid::new_v4()));
        let data_dir = tmp.join("data");
        let ui_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../ui");
        let (sink, tx) = BroadcastEventSink::new(64);
        let ctx = HostContext::open(
            data_dir,
            None,
            Some(ui_dir),
            vec![],
            "headless-web",
            false,
            sink,
        )
        .unwrap();
        let token = generate_session_token();
        let srv = start_server(
            ctx,
            tx,
            ServerConfig {
                bind_ip: IpAddr::V4(Ipv4Addr::LOCALHOST),
                port: 0,
                allow_remote: false,
                session_token: token.clone(),
            },
        )
        .await
        .unwrap();
        (srv, token, tmp)
    }

    #[tokio::test]
    async fn auth_csrf_host_and_invoke_security_boundaries() {
        let (srv, token, tmp) = spawn_test_server().await;
        let base = format!("http://127.0.0.1:{}", srv.local_addr.port());
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .build()
            .unwrap();

        // 1. Unauthenticated /api/invoke -> 401
        let r = client
            .post(format!("{base}/api/invoke"))
            .header("Content-Type", "application/json")
            .body(r#"{"command":"runtime_info","args":{}}"#)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status().as_u16(), 401);

        // 2. Unauthenticated GET / -> 200 unlock HTML (does NOT expose bridge)
        let r = client.get(format!("{base}/")).send().await.unwrap();
        assert_eq!(r.status().as_u16(), 200);
        let unlock = r.text().await.unwrap();
        assert!(unlock.contains("/api/auth/unlock"));
        assert!(!unlock.contains("__biodl_web_bridge.js"));

        // 3. One-click unlock GET /?access_token=<tok> -> 302 / + HttpOnly SameSite=Strict cookie
        let r = client
            .get(format!("{base}/?access_token={token}"))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status().as_u16(), 302);
        assert_eq!(r.headers().get("location").unwrap(), "/");
        let set_cookie = r.headers().get("set-cookie").unwrap().to_str().unwrap().to_owned();
        assert!(set_cookie.contains("HttpOnly") && set_cookie.contains("SameSite=Strict"));
        let cookie_pair = set_cookie.split(';').next().unwrap().to_owned();

        // 4. Authenticated GET / -> injects /__biodl_web_bridge.js
        let r = client
            .get(format!("{base}/"))
            .header("Cookie", &cookie_pair)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status().as_u16(), 200);
        let html = r.text().await.unwrap();
        assert!(html.contains("/__biodl_web_bridge.js"));

        // 5. Cookie-authenticated POST WITHOUT Origin -> 403 (CSRF blocked!)
        let r = client
            .post(format!("{base}/api/invoke"))
            .header("Cookie", &cookie_pair)
            .header("Content-Type", "application/json")
            .body(r#"{"command":"runtime_info","args":{}}"#)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status().as_u16(), 403);

        // 6. Cookie-authenticated POST WITH evil Origin -> 403
        let r = client
            .post(format!("{base}/api/invoke"))
            .header("Cookie", &cookie_pair)
            .header("Origin", "https://evil.example")
            .header("Content-Type", "application/json")
            .body(r#"{"command":"runtime_info","args":{}}"#)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status().as_u16(), 403);

        // 6b. HTTPS scheme mismatch on Origin -> 403 (strict http://<Host> per Revision 3)
        let https_origin = base.replacen("http://", "https://", 1);
        let r = client
            .post(format!("{base}/api/invoke"))
            .header("Cookie", &cookie_pair)
            .header("Origin", &https_origin)
            .header("Content-Type", "application/json")
            .body(r#"{"command":"runtime_info","args":{}}"#)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status().as_u16(), 403);

        // 7. DNS-rebinding foreign Host -> 403
        let r = client
            .get(format!("{base}/"))
            .header("Host", "rebind.evil.example")
            .header("Authorization", format!("Bearer {token}"))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status().as_u16(), 403);

        // 8. Wrong Content-Type -> 415
        let r = client
            .post(format!("{base}/api/invoke"))
            .header("Authorization", format!("Bearer {token}"))
            .header("Content-Type", "text/plain")
            .body("{}")
            .send()
            .await
            .unwrap();
        assert_eq!(r.status().as_u16(), 415);

        // 9. Valid Cookie + matching same-origin Origin -> 200 runtime_info preserves runtime="tauri-rust"
        let r = client
            .post(format!("{base}/api/invoke"))
            .header("Cookie", &cookie_pair)
            .header("Origin", &base)
            .header("Content-Type", "application/json")
            .body(r#"{"command":"runtime_info","args":{}}"#)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status().as_u16(), 200);
        let body: Value = r.json().await.unwrap();
        assert_eq!(body["ok"], true);
        assert_eq!(body["result"]["runtime"], "tauri-rust");
        assert_eq!(body["result"]["hostMode"], "headless-web");

        // 10. External URL side effect preserves public http/https and rejects javascript:
        let r = client
            .post(format!("{base}/api/invoke"))
            .header("Authorization", format!("Bearer {token}"))
            .header("Content-Type", "application/json")
            .body(r#"{"command":"open_external_url","args":{"url":"http://ftp.sra.ebi.ac.uk/vol1/"}}"#)
            .send()
            .await
            .unwrap();
        let body: Value = r.json().await.unwrap();
        assert_eq!(body["ok"], true);
        assert_eq!(body["result"], Value::Null);
        assert_eq!(body["sideEffect"]["openUrl"], "http://ftp.sra.ebi.ac.uk/vol1/");

        let r = client
            .post(format!("{base}/api/invoke"))
            .header("Authorization", format!("Bearer {token}"))
            .header("Content-Type", "application/json")
            .body(r#"{"command":"open_external_url","args":{"url":"javascript:alert(1)"}}"#)
            .send()
            .await
            .unwrap();
        let body: Value = r.json().await.unwrap();
        assert_eq!(body["ok"], false);

        // 10b. Direct JSON API directory-boundary enforcement (P1-4):
        // submit_transfers, submit_official_download, and update_preferences must all reject
        // directories outside allowlisted roots with HTTP 403.
        let outside = tmp.join("forbidden_outside");
        std::fs::create_dir_all(&outside).unwrap();
        let outside_str = std::fs::canonicalize(&outside).unwrap().display().to_string();

        let r = client
            .post(format!("{base}/api/invoke"))
            .header("Authorization", format!("Bearer {token}"))
            .header("Content-Type", "application/json")
            .body(serde_json::to_string(&serde_json::json!({
                "command": "submit_transfers",
                "args": {
                    "requests": [{
                        "url": "https://download.cncb.ac.cn/gsa5/CRA029136/md5sum.txt",
                        "directory": outside_str,
                        "name": "md5sum.txt",
                        "network_mode": { "mode": "direct" }
                    }]
                }
            })).unwrap())
            .send()
            .await
            .unwrap();
        assert_eq!(r.status().as_u16(), 403);

        let r = client
            .post(format!("{base}/api/invoke"))
            .header("Authorization", format!("Bearer {token}"))
            .header("Content-Type", "application/json")
            .body(serde_json::to_string(&serde_json::json!({
                "command": "submit_official_download",
                "args": {
                    "request": {
                        "url": "https://biodown.ye.aimeals.cn/downloads/pro3/3.0.21/SHA256SUMS.txt",
                        "directory": outside_str,
                        "name": "SHA256SUMS.txt"
                    }
                }
            })).unwrap())
            .send()
            .await
            .unwrap();
        assert_eq!(r.status().as_u16(), 403);

        let r = client
            .post(format!("{base}/api/invoke"))
            .header("Authorization", format!("Bearer {token}"))
            .header("Content-Type", "application/json")
            .body(serde_json::to_string(&serde_json::json!({
                "command": "update_preferences",
                "args": {
                    "request": {
                        "expectedRevision": 0,
                        "preferences": {
                            "theme": "system",
                            "defaultDownloadDirectory": outside_str,
                            "verifyMd5Default": false
                        }
                    }
                }
            })).unwrap())
            .send()
            .await
            .unwrap();
        assert_eq!(r.status().as_u16(), 403);

        // 11. SSE /api/events responds 200 with X-Accel-Buffering: no
        let r = client
            .get(format!("{base}/api/events"))
            .header("Authorization", format!("Bearer {token}"))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status().as_u16(), 200);
        assert_eq!(r.headers().get("x-accel-buffering").unwrap(), "no");
        drop(r);

        srv.shutdown().await;
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
