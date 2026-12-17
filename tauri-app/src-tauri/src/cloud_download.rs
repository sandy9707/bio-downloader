//! Native in-app Cloud Download IPC bridge for BioDownloader Pro.
//!
//! Mirrors BioDownloader Lite's `lite-cloud.js` contract against `BACKEND_BASE_URL`,
//! keeping the user's authentication token strictly inside Rust (never exposed to JS).

use serde_json::{json, Value};
use std::collections::hash_map::DefaultHasher;
use std::collections::HashSet;
use std::hash::{Hash, Hasher};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

const ALLOWED_TYPES: &[&str] = &[
    "bioproject",
    "sra_raw",
    "ebi_raw",
    "ena_raw",
    "geo_suppl",
    "links",
    "zenodo",
    "huggingface",
    "ftp",
    "sftp",
    "bioproject_runs",
    "bioproject_ebi_runs",
];
const PAY_TYPES: &[&str] = &["balance", "alipay", "wxpay"];
const CONVERT_FASTQ_MODES: &[&str] = &["none", "split3", "include_technical"];
const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;

struct CheckoutUrlCache {
    epoch: u64,
    owner_hash: Option<u64>,
    urls: HashSet<String>,
}

static ALLOWED_CHECKOUT_URLS: OnceLock<Mutex<CheckoutUrlCache>> = OnceLock::new();

fn allowed_checkout_urls() -> &'static Mutex<CheckoutUrlCache> {
    ALLOWED_CHECKOUT_URLS.get_or_init(|| {
        Mutex::new(CheckoutUrlCache {
            epoch: 1,
            owner_hash: None,
            urls: HashSet::new(),
        })
    })
}

fn token_digest(token: Option<&str>) -> Option<u64> {
    let tok = token.filter(|t| !t.is_empty())?;
    let mut hasher = DefaultHasher::new();
    tok.hash(&mut hasher);
    Some(hasher.finish())
}

pub(crate) fn invalidate_checkout_urls() {
    let mut cache = allowed_checkout_urls()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    cache.epoch = cache.epoch.wrapping_add(1).max(1);
    cache.owner_hash = None;
    cache.urls.clear();
}

fn sync_checkout_url_owner(token: Option<&str>) -> u64 {
    let next_owner = token_digest(token);
    let mut cache = allowed_checkout_urls()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if cache.owner_hash != next_owner {
        cache.epoch = cache.epoch.wrapping_add(1).max(1);
        cache.urls.clear();
        cache.owner_hash = next_owner;
    }
    cache.epoch
}

fn remember_checkout_url_if_current(
    url: &str,
    expected_token: Option<&str>,
    live_token: Option<&str>,
    expected_epoch: u64,
) -> Result<(), String> {
    let expected_owner = token_digest(expected_token);
    let live_owner = token_digest(live_token);
    if expected_owner.is_none() || expected_owner != live_owner {
        return Err("账号状态已变更，请重试".into());
    }
    let mut cache = allowed_checkout_urls()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if cache.epoch != expected_epoch || cache.owner_hash != expected_owner {
        return Err("账号状态已变更，请重试".into());
    }
    if cache.urls.len() > 64 {
        cache.urls.clear();
    }
    cache.urls.insert(url.to_owned());
    Ok(())
}

fn is_safe_id(s: &str, max_len: usize) -> bool {
    !s.is_empty()
        && s.len() <= max_len
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn is_valid_project(s: &str) -> bool {
    let up = s.to_ascii_uppercase();
    let rest = if let Some(r) = up.strip_prefix("PRJNA") {
        r
    } else if let Some(r) = up.strip_prefix("PRJEB") {
        r
    } else if let Some(r) = up.strip_prefix("PRJDB") {
        r
    } else {
        return false;
    };
    !rest.is_empty() && rest.len() <= 20 && rest.bytes().all(|b| b.is_ascii_digit())
}

fn sanitize_text(raw: &str, token: Option<&str>) -> String {
    let mut text: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    text = text.trim().to_owned();
    if let Some(tok) = token {
        if !tok.is_empty() && text.contains(tok) {
            text = text.replace(tok, "[REDACTED]");
        }
    }
    text.chars().take(200).collect()
}

fn sanitize_task(task: &Value) -> Option<Value> {
    let obj = task.as_object()?;
    let id = obj.get("id").and_then(Value::as_str).unwrap_or("");
    if id.is_empty() {
        return None;
    }
    let files: Vec<Value> = obj
        .get("files")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .enumerate()
                .map(|(idx, f)| {
                    let size = f.get("size").and_then(Value::as_u64).unwrap_or(0);
                    let total_bytes = f
                        .get("totalBytes")
                        .and_then(Value::as_u64)
                        .filter(|&v| v > 0)
                        .unwrap_or(size);
                    let converted_outputs: Vec<Value> = f
                        .get("convertedOutputs")
                        .and_then(Value::as_array)
                        .map(|outs| {
                            outs.iter()
                                .filter_map(|o| {
                                    let oname = o.get("name").and_then(Value::as_str).unwrap_or("");
                                    if oname.is_empty() {
                                        return None;
                                    }
                                    Some(json!({
                                        "name": oname,
                                        "size": o.get("size").and_then(Value::as_u64).unwrap_or(0),
                                        "uploaded": o.get("uploaded").and_then(Value::as_bool).unwrap_or(false),
                                        "remotePath": o.get("remotePath").and_then(Value::as_str).unwrap_or(""),
                                        "remoteStatus": o.get("remoteStatus").and_then(Value::as_str).unwrap_or(""),
                                    }))
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    json!({
                        "index": f.get("index").and_then(Value::as_u64).unwrap_or(idx as u64),
                        "name": f.get("name").and_then(Value::as_str).unwrap_or(""),
                        "status": f.get("status").and_then(Value::as_str).unwrap_or(""),
                        "size": size,
                        "totalBytes": total_bytes,
                        "receivedBytes": f.get("receivedBytes").and_then(Value::as_u64).unwrap_or(0),
                        "percentage": f.get("percentage").and_then(Value::as_f64).unwrap_or(0.0),
                        "bytesPerSecond": f.get("bytesPerSecond").and_then(Value::as_f64).unwrap_or(0.0),
                        "speed": f.get("speed").and_then(Value::as_str).unwrap_or(""),
                        "remotePath": f.get("remotePath").and_then(Value::as_str).unwrap_or(""),
                        "outputTotalBytes": f.get("outputTotalBytes").and_then(Value::as_u64).unwrap_or(0),
                        "convertedOutputs": converted_outputs,
                        "error": f.get("error").and_then(Value::as_str).unwrap_or(""),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    let convert_mode = obj
        .get("convertFastqMode")
        .and_then(Value::as_str)
        .filter(|m| CONVERT_FASTQ_MODES.contains(m))
        .unwrap_or("none");

    Some(json!({
        "id": id,
        "accessKey": obj.get("accessKey").and_then(Value::as_str).unwrap_or(""),
        "taskName": obj.get("taskName").and_then(Value::as_str).unwrap_or(""),
        "projectName": obj.get("projectName").and_then(Value::as_str).unwrap_or(""),
        "type": obj.get("type").and_then(Value::as_str).unwrap_or(""),
        "convertFastqMode": convert_mode,
        "status": obj.get("status").and_then(Value::as_str).unwrap_or(""),
        "createdAt": obj.get("createdAt").cloned().unwrap_or(Value::Null),
        "updatedAt": obj.get("updatedAt").cloned().unwrap_or(Value::Null),
        "completedAt": obj.get("completedAt").cloned().unwrap_or(Value::Null),
        "averageDownloadSpeed": obj.get("averageDownloadSpeed").and_then(Value::as_f64).unwrap_or(0.0),
        "totalBytes": obj.get("totalBytes").and_then(Value::as_u64).unwrap_or(0),
        "billedBytes": obj.get("billedBytes").and_then(Value::as_u64).unwrap_or(0),
        "shareLink": obj.get("shareLink").and_then(Value::as_str).unwrap_or(""),
        "shareError": obj.get("shareError").and_then(Value::as_str).unwrap_or(""),
        "localDeleted": obj.get("localDeleted").and_then(Value::as_bool).unwrap_or(false),
        "remoteDeleted": obj.get("remoteDeleted").and_then(Value::as_bool).unwrap_or(false),
        "files": files,
    }))
}

fn validate_https_no_creds(raw: &str) -> Option<url::Url> {
    let parsed = url::Url::parse(raw).ok()?;
    if parsed.scheme() != "https" || !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }
    Some(parsed)
}

fn build_http_client(timeout_secs: u64) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(12))
        .timeout(Duration::from_secs(timeout_secs))
        .build()
        .map_err(|_| "网络客户端初始化失败".to_string())
}

fn is_valid_signature(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_valid_sso_ticket(s: &str) -> bool {
    s.strip_prefix("csso_").is_some_and(|hex| {
        hex.len() == 48 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    })
}

fn normalize_convert_fastq_mode(val: Option<&Value>) -> Result<&'static str, String> {
    match val {
        None | Some(Value::Null) => Ok("none"),
        Some(Value::String(s)) => {
            let trimmed = s.trim().to_ascii_lowercase();
            match trimmed.as_str() {
                "" | "none" => Ok("none"),
                "split3" => Ok("split3"),
                "include_technical" => Ok("include_technical"),
                _ => Err("不支持的云端转 FASTQ 模式".into()),
            }
        }
        _ => Err("不支持的云端转 FASTQ 模式".into()),
    }
}

fn project_cloud_file(f: &Value) -> Option<Value> {
    let obj = f.as_object()?;
    let name = obj.get("name").and_then(Value::as_str)?;
    let url = obj.get("url").and_then(Value::as_str)?;
    if name.trim().is_empty() || url.trim().is_empty() || name.len() > 500 || url.len() > 2048 {
        return None;
    }
    let mut item = serde_json::Map::new();
    item.insert("name".into(), json!(name));
    item.insert("url".into(), json!(url));
    item.insert("size".into(), json!(obj.get("size").and_then(Value::as_u64).unwrap_or(0)));
    for key in ["folder", "md5", "checksum", "accession", "source", "contentType"] {
        if let Some(val) = obj.get(key).and_then(Value::as_str) {
            item.insert(key.into(), json!(val));
        }
    }
    if let Some(accept_ranges) = obj.get("acceptRanges").and_then(Value::as_bool) {
        item.insert("acceptRanges".into(), json!(accept_ranges));
    }
    if let Some(sig) = obj.get("signature").and_then(Value::as_str).filter(|s| is_valid_signature(s)) {
        item.insert("signature".into(), json!(sig));
    }
    Some(Value::Object(item))
}

pub(crate) async fn cloud_download_action_core(
    account: &super::commands::AccountState,
    request: Value,
) -> Result<Value, String> {
    let input = request
        .as_object()
        .ok_or_else(|| "请求参数无效".to_string())?;
    let action = input
        .get("action")
        .and_then(Value::as_str)
        .ok_or_else(|| "缺少云下载操作类型".to_string())?;

    let token_opt: Option<String> = {
        let guard = account.lock().await;
        guard.session_token().map(str::to_owned)
    };
    let start_checkout_epoch = sync_checkout_url_owner(token_opt.as_deref());
    let require_token = || -> Result<String, String> {
        token_opt
            .clone()
            .filter(|t| !t.is_empty())
            .ok_or_else(|| "请先在「我的」登录账号".to_string())
    };

    let base = account_client::BACKEND_BASE_URL;
    let mut method = reqwest::Method::POST;
    let path: String;
    let mut query_pairs: Vec<(&str, String)> = Vec::new();
    let mut payload: Option<Value> = None;
    let mut timeout_secs: u64 = 25;

    match action {
        "quota" => {
            let tok = require_token()?;
            method = reqwest::Method::GET;
            path = "/api/user/info".into();
            query_pairs.push(("token", tok));
        }
        "ssoTicket" => {
            let tok = require_token()?;
            path = "/api/user/cloud-sso-ticket".into();
            payload = Some(json!({ "token": tok }));
            timeout_secs = 20;
        }
        "projectRuns" => {
            let project: String = input
                .get("project")
                .and_then(Value::as_str)
                .unwrap_or("")
                .chars()
                .filter(|c| !c.is_whitespace())
                .collect::<String>()
                .to_ascii_uppercase();
            if !is_valid_project(&project) {
                return Err("请输入正确的 BioProject 编号（PRJNA / PRJEB / PRJDB）".into());
            }
            path = "/api/cloud/project/runs".into();
            payload = Some(json!({ "project": project }));
            timeout_secs = 60;
        }
        "resolve" => {
            let kind = input.get("type").and_then(Value::as_str).unwrap_or("").trim();
            if !ALLOWED_TYPES.contains(&kind) {
                return Err("不支持的数据源类型".into());
            }
            let ids: Vec<String> = input
                .get("ids")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(|s| s.trim().to_owned())
                        .filter(|s| !s.is_empty())
                        .collect()
                })
                .unwrap_or_default();
            if ids.is_empty() || ids.len() > 500 {
                return Err("请提供 1 到 500 条有效编号或链接".into());
            }
            let project: String = input
                .get("project")
                .and_then(Value::as_str)
                .unwrap_or("")
                .chars()
                .filter(|c| !c.is_whitespace())
                .collect::<String>()
                .to_ascii_uppercase();
            if !project.is_empty() && !is_valid_project(&project) {
                return Err("BioProject 编号格式无效".into());
            }
            path = "/api/cloud/resolve".into();
            payload = Some(json!({ "type": kind, "ids": ids, "project": project }));
            timeout_secs = 75;
        }
        "start" => {
            let tok = require_token()?;
            let kind = input.get("type").and_then(Value::as_str).unwrap_or("").trim();
            if !ALLOWED_TYPES.contains(&kind) {
                return Err("不支持的数据源类型".into());
            }
            let raw_files = input
                .get("files")
                .and_then(Value::as_array)
                .ok_or_else(|| "请至少勾选 1 个有效文件".to_string())?;
            if raw_files.is_empty() || raw_files.len() > 500 {
                return Err("请至少勾选 1 个有效文件（单次上限 500 项）".into());
            }
            let concurrent = input
                .get("concurrent")
                .and_then(Value::as_u64)
                .unwrap_or(3)
                .clamp(1, 5);
            let files: Vec<Value> = raw_files.iter().filter_map(project_cloud_file).collect();
            if files.is_empty() {
                return Err("选中的文件信息不完整".into());
            }
            let convert_mode = normalize_convert_fastq_mode(input.get("convertFastqMode"))?;
            path = "/api/cloud/download/start".into();
            let mut body = serde_json::Map::new();
            body.insert("type".into(), json!(kind));
            body.insert("files".into(), json!(files));
            body.insert("concurrent".into(), json!(concurrent));
            body.insert("token".into(), json!(tok));
            if convert_mode != "none" {
                body.insert("convertFastqMode".into(), json!(convert_mode));
            }
            payload = Some(Value::Object(body));
            timeout_secs = 40;
        }
        "tasks" => {
            let tok = require_token()?;
            path = "/api/cloud/tasks/list".into();
            payload = Some(json!({ "token": tok }));
        }
        "taskStatus" => {
            let _ = require_token()?;
            let task_id = input.get("taskId").and_then(Value::as_str).unwrap_or("").trim();
            let key = input.get("key").and_then(Value::as_str).unwrap_or("").trim();
            if !is_safe_id(task_id, 96) || !is_safe_id(key, 128) {
                return Err("任务标识无效".into());
            }
            method = reqwest::Method::GET;
            path = format!("/api/cloud/task/{task_id}/access/{key}");
        }
        "retryFile" => {
            let tok = require_token()?;
            let task_id = input.get("taskId").and_then(Value::as_str).unwrap_or("").trim();
            let key = input.get("key").and_then(Value::as_str).unwrap_or("").trim();
            let index = input
                .get("index")
                .and_then(Value::as_u64)
                .ok_or_else(|| "重试参数无效".to_string())?;
            if !is_safe_id(task_id, 96) || !is_safe_id(key, 128) || index > 5000 {
                return Err("重试参数无效".into());
            }
            path = format!("/api/cloud/task/{task_id}/file/{index}/retry");
            payload = Some(json!({ "token": tok, "key": key }));
        }
        "cancelTask" => {
            let tok = require_token()?;
            let task_id = input.get("taskId").and_then(Value::as_str).unwrap_or("").trim();
            let key = input.get("key").and_then(Value::as_str).unwrap_or("").trim();
            if !is_safe_id(task_id, 96) || !is_safe_id(key, 128) {
                return Err("任务标识无效".into());
            }
            path = format!("/api/cloud/task/{task_id}/cancel");
            payload = Some(json!({ "token": tok, "key": key }));
        }
        "refreshShare" => {
            let tok = require_token()?;
            let task_id = input.get("taskId").and_then(Value::as_str).unwrap_or("").trim();
            let key = input.get("key").and_then(Value::as_str).unwrap_or("").trim();
            if !is_safe_id(task_id, 96) || !is_safe_id(key, 128) {
                return Err("任务标识无效".into());
            }
            path = format!("/api/cloud/task/{task_id}/share/refresh");
            payload = Some(json!({ "token": tok, "key": key }));
            timeout_secs = 40;
        }
        "packages" => {
            method = reqwest::Method::GET;
            path = "/api/pay/packages".into();
        }
        "buyPackage" => {
            let tok = require_token()?;
            let pkg_id = input
                .get("packageId")
                .filter(|v| v.is_string() || v.is_u64())
                .cloned()
                .ok_or_else(|| "套餐参数无效".to_string())?;
            let pay_type = input.get("payType").and_then(Value::as_str).unwrap_or("").trim();
            let quantity = input.get("quantity").and_then(Value::as_u64).unwrap_or(1);
            if !PAY_TYPES.contains(&pay_type) || !(1..=99).contains(&quantity) {
                return Err("支付方式或数量无效".into());
            }
            path = "/api/pay/create".into();
            payload = Some(json!({
                "token": tok,
                "packageId": pkg_id,
                "payType": pay_type,
                "quantity": quantity,
            }));
        }
        _ => return Err("未知云下载操作".into()),
    }

    let client = build_http_client(timeout_secs)?;
    let url = format!("{base}{path}");
    let mut req = client.request(method, &url);
    if !query_pairs.is_empty() {
        req = req.query(&query_pairs);
    }
    if let Some(body) = payload {
        let bytes = serde_json::to_vec(&body).map_err(|_| "请求编码失败".to_string())?;
        req = req.header("Content-Type", "application/json").body(bytes);
    }

    let mut resp = req
        .send()
        .await
        .map_err(|_| "云下载服务暂不可用，请检查网络后重试".to_string())?;
    let status = resp.status().as_u16();
    let mut buf = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|_| "读取云下载响应中断".to_string())?
    {
        if buf.len() + chunk.len() > MAX_RESPONSE_BYTES {
            return Err("云下载返回数据过大".into());
        }
        buf.extend_from_slice(&chunk);
    }

    if status == 401 {
        return Err("登录状态已失效，请重新登录".into());
    }

    let result: Value = serde_json::from_slice(&buf).unwrap_or_else(|_| json!({}));
    if status >= 400
        || result.get("success") == Some(&Value::Bool(false))
        || result.get("ok") == Some(&Value::Bool(false))
        || result.get("error").is_some_and(|v| v.is_string() && !v.as_str().unwrap_or("").is_empty())
    {
        let raw_msg = result
            .get("error")
            .and_then(Value::as_str)
            .or_else(|| result.get("message").and_then(Value::as_str))
            .unwrap_or("操作失败");
        let clean = sanitize_text(raw_msg, token_opt.as_deref());
        return Err(if clean.is_empty() {
            format!("云下载服务返回异常（HTTP {status}）")
        } else {
            clean
        });
    }

    match action {
        "quota" => {
            let rem = result
                .get("remainingTraffic")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let lim_limit = result.get("limitedTrafficLimit").and_then(Value::as_u64).unwrap_or(0);
            let lim_used = result.get("limitedTrafficConsumed").and_then(Value::as_u64).unwrap_or(0);
            let perm_limit = result.get("permanentTrafficLimit").and_then(Value::as_u64).unwrap_or(0);
            let perm_used = result.get("permanentTrafficConsumed").and_then(Value::as_u64).unwrap_or(0);
            Ok(json!({
                "username": result.get("username").and_then(Value::as_str).unwrap_or(""),
                "uid": result.get("uid").and_then(Value::as_str).unwrap_or(""),
                "balance": result.get("balance").and_then(Value::as_f64).unwrap_or(0.0),
                "remainingTraffic": rem,
                "actualCloudBytes": rem / 2,
                "limitedRemaining": lim_limit.saturating_sub(lim_used),
                "permanentRemaining": perm_limit.saturating_sub(perm_used),
                "expireAt": result.get("expireAt").cloned().unwrap_or(Value::Null),
                "isActive": result.get("isActive").and_then(Value::as_bool).unwrap_or(false),
            }))
        }
        "ssoTicket" => {
            let ticket = result
                .get("ticket")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if !is_valid_sso_ticket(ticket) {
                return Err("云下载一次性票据格式无效".into());
            }
            let expires_in = result
                .get("expiresIn")
                .and_then(Value::as_u64)
                .unwrap_or(30)
                .clamp(5, 120);
            Ok(json!({
                "ok": true,
                "ticket": ticket,
                "expiresIn": expires_in,
            }))
        }
        "projectRuns" => {
            let runs: Vec<String> = result
                .get("runs")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(str::to_owned))
                        .collect()
                })
                .unwrap_or_default();
            Ok(json!({
                "project": result.get("project").and_then(Value::as_str).unwrap_or("").to_ascii_uppercase(),
                "runs": runs,
                "cached": result.get("cached").and_then(Value::as_bool).unwrap_or(false),
            }))
        }
        "resolve" => {
            let files: Vec<Value> = result
                .get("files")
                .and_then(Value::as_array)
                .map(|arr| arr.iter().filter_map(project_cloud_file).collect())
                .unwrap_or_default();
            Ok(json!({
                "resolvedType": result.get("resolvedType").and_then(Value::as_str).unwrap_or(""),
                "totalBytes": result.get("totalBytes").and_then(Value::as_u64).unwrap_or(0),
                "files": files,
            }))
        }
        "start" => Ok(json!({
            "taskId": result.get("taskId").and_then(Value::as_str).unwrap_or(""),
            "accessKey": result.get("accessKey").and_then(Value::as_str).unwrap_or(""),
            "status": result.get("status").and_then(Value::as_str).unwrap_or("pending"),
        })),
        "tasks" => {
            let tasks: Vec<Value> = result
                .get("tasks")
                .and_then(Value::as_array)
                .map(|arr| arr.iter().filter_map(sanitize_task).collect())
                .unwrap_or_default();
            Ok(json!({ "tasks": tasks }))
        }
        "taskStatus" => Ok(json!({
            "task": result.get("task").and_then(sanitize_task).unwrap_or(Value::Null),
        })),
        "refreshShare" => {
            let link = result
                .get("link")
                .and_then(Value::as_str)
                .or_else(|| result.get("shareLink").and_then(Value::as_str))
                .unwrap_or("");
            Ok(json!({ "ok": true, "link": link }))
        }
        "packages" => {
            let packages: Vec<Value> = result
                .get("packages")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .map(|p| {
                            json!({
                                "id": p.get("id").cloned().unwrap_or(Value::Null),
                                "name": p.get("name").and_then(Value::as_str).unwrap_or(""),
                                "price": p.get("price").and_then(Value::as_f64).unwrap_or(0.0),
                                "days": p.get("days").and_then(Value::as_u64).unwrap_or(0),
                                "trafficBytes": p.get("trafficBytes").and_then(Value::as_u64).unwrap_or(0),
                                "maxDevices": p.get("maxDevices").and_then(Value::as_u64).unwrap_or(2),
                                "permanent": p.get("permanent").and_then(Value::as_bool).unwrap_or(false),
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            Ok(json!({ "packages": packages }))
        }
        "buyPackage" => {
            let live_token: Option<String> = {
                let guard = account.lock().await;
                guard.session_token().map(str::to_owned)
            };
            if token_digest(live_token.as_deref()) != token_digest(token_opt.as_deref()) {
                return Err("账号状态已变更，请重试".into());
            }
            let checkout = result
                .get("checkoutUrl")
                .and_then(Value::as_str)
                .and_then(validate_https_no_creds)
                .map(|u| u.to_string())
                .unwrap_or_default();
            if !checkout.is_empty() {
                remember_checkout_url_if_current(
                    &checkout,
                    token_opt.as_deref(),
                    live_token.as_deref(),
                    start_checkout_epoch,
                )?;
            }
            Ok(json!({
                "isBalancePay": result.get("isBalancePay").and_then(Value::as_bool).unwrap_or(false),
                "orderId": result.get("orderId").and_then(Value::as_str).unwrap_or(""),
                "checkoutUrl": checkout,
                "message": sanitize_text(
                    result.get("message").and_then(Value::as_str).unwrap_or(""),
                    token_opt.as_deref()
                ),
            }))
        }
        _ => Ok(json!({ "ok": true })),
    }
}

pub(crate) fn validate_cloud_external_url(
    url: &str,
    current_token: Option<&str>,
) -> Result<String, String> {
    let trimmed = url.trim();
    let parsed = validate_https_no_creds(trimmed).ok_or_else(|| "仅支持安全 HTTPS 链接".to_string())?;
    let host = parsed.host_str().unwrap_or("").to_ascii_lowercase();
    let allowed_host = host == "biodown.ye.aimeals.cn"
        || host == "biodown-pro.ye.aimeals.cn"
        || host == "pan.baidu.com"
        || host == "yun.baidu.com";
    let is_known_checkout = {
        let cur_owner = token_digest(current_token);
        let cache = allowed_checkout_urls()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        cur_owner.is_some() && cache.owner_hash == cur_owner && cache.urls.contains(parsed.as_str())
    };
    if !allowed_host && !is_known_checkout {
        return Err("不支持打开此外部域名".into());
    }
    Ok(parsed.to_string())
}

#[cfg(feature = "desktop")]
pub(crate) async fn open_cloud_external_url_desktop(
    account: &super::commands::AccountState,
    url: String,
) -> Result<(), String> {
    let live_token = {
        let guard = account.lock().await;
        guard.session_token().map(str::to_owned)
    };
    let href = validate_cloud_external_url(&url, live_token.as_deref())?;
    tokio::task::spawn_blocking(move || super::account_portal::open_validated_url(&href))
        .await
        .map_err(|_| "打开浏览器失败".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_cloud_file_preserves_signed_direct_nonrange_and_omits_absent_keys() {
        let sig = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
        let resolved = json!({
            "name": "human_immune_health_atlas_full.h5ad",
            "url": "https://allenimmunology.org/data/human_immune_health_atlas_full.h5ad",
            "size": 42828229795u64,
            "contentType": "application/octet-stream",
            "acceptRanges": false,
            "signature": sig,
            "unexpected": "must-drop"
        });
        let out = project_cloud_file(&resolved).expect("must project valid direct link");
        let obj = out.as_object().unwrap();
        assert_eq!(obj.get("name").and_then(Value::as_str), Some("human_immune_health_atlas_full.h5ad"));
        assert_eq!(obj.get("size").and_then(Value::as_u64), Some(42828229795));
        assert_eq!(obj.get("contentType").and_then(Value::as_str), Some("application/octet-stream"));
        assert_eq!(obj.get("acceptRanges").and_then(Value::as_bool), Some(false));
        assert_eq!(obj.get("signature").and_then(Value::as_str), Some(sig));
        assert!(!obj.contains_key("folder"), "absent optional keys must not be fabricated");
        assert!(!obj.contains_key("md5"));
        assert!(!obj.contains_key("unexpected"));

        // Verify canonical sorted-key serialization (sans signature) matches Node canonicalStringify exactly!
        let mut unsigned = obj.clone();
        unsigned.remove("signature");
        let canonical = serde_json::to_string(&Value::Object(unsigned)).unwrap();
        assert_eq!(
            canonical,
            r#"{"acceptRanges":false,"contentType":"application/octet-stream","name":"human_immune_health_atlas_full.h5ad","size":42828229795,"url":"https://allenimmunology.org/data/human_immune_health_atlas_full.h5ad"}"#
        );
    }

    #[test]
    fn project_cloud_file_preserves_present_empty_checksum_and_strips_bad_signature() {
        let zenodo = json!({
            "name": "counts.tsv.gz",
            "url": "https://zenodo.org/api/records/12345/files/counts.tsv.gz/content",
            "size": 8192u64,
            "folder": "zenodo_12345",
            "checksum": "",
            "signature": "not-a-valid-hex-sig"
        });
        let out = project_cloud_file(&zenodo).expect("valid zenodo item");
        let obj = out.as_object().unwrap();
        assert_eq!(obj.get("folder").and_then(Value::as_str), Some("zenodo_12345"));
        assert_eq!(obj.get("checksum").and_then(Value::as_str), Some(""), "present empty checksum must stay intact for HMAC");
        assert!(!obj.contains_key("signature"), "malformed signature must be dropped");
    }

    #[test]
    fn project_cloud_file_handles_single_sra_without_folder() {
        let sig = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let sra = json!({
            "name": "SRR390728",
            "url": "https://sra-pub-run-odp.s3.amazonaws.com/sra/SRR390728/SRR390728",
            "size": 195174182u64,
            "signature": sig
        });
        let out = project_cloud_file(&sra).expect("valid sra item");
        let obj = out.as_object().unwrap();
        assert_eq!(obj.len(), 4);
        assert_eq!(obj.get("signature").and_then(Value::as_str), Some(sig));
        assert!(!obj.contains_key("folder"));
    }

    #[test]
    fn convert_fastq_mode_validation_and_sanitize_task_preserve_outputs() {
        assert_eq!(normalize_convert_fastq_mode(None).unwrap(), "none");
        assert_eq!(normalize_convert_fastq_mode(Some(&json!(""))).unwrap(), "none");
        assert_eq!(normalize_convert_fastq_mode(Some(&json!("split3"))).unwrap(), "split3");
        assert_eq!(
            normalize_convert_fastq_mode(Some(&json!("include_technical"))).unwrap(),
            "include_technical"
        );
        assert!(normalize_convert_fastq_mode(Some(&json!("bad_mode"))).is_err());

        let raw_task = json!({
            "id": "task_abc",
            "taskName": "20261214_downsra2fq_SRR390728_1files_a1b2c3",
            "type": "sra_raw",
            "convertFastqMode": "include_technical",
            "status": "completed",
            "files": [{
                "index": 0,
                "name": "SRR390728",
                "status": "uploaded",
                "size": 1024,
                "outputTotalBytes": 2048,
                "convertedOutputs": [
                    { "name": "SRR390728_1.fastq.gz", "size": 1000, "uploaded": true, "remotePath": "/apps/baidupcs/cloud_download/u/t", "remoteStatus": "stored" },
                    { "name": "SRR390728_2.fastq.gz", "size": 1048, "uploaded": true, "remotePath": "/apps/baidupcs/cloud_download/u/t", "remoteStatus": "stored" }
                ]
            }]
        });
        let sanitized = sanitize_task(&raw_task).expect("sanitized task");
        assert_eq!(sanitized["convertFastqMode"], "include_technical");
        assert_eq!(sanitized["files"][0]["outputTotalBytes"], 2048);
        assert_eq!(sanitized["files"][0]["convertedOutputs"].as_array().unwrap().len(), 2);
        assert_eq!(sanitized["files"][0]["convertedOutputs"][0]["name"], "SRR390728_1.fastq.gz");
    }

    #[test]
    fn sso_ticket_format_and_external_url_allowlist_enforce_strict_bounds() {
        let valid_ticket = format!("csso_{}", "a1b2c3d4".repeat(6));
        assert!(is_valid_sso_ticket(&valid_ticket));
        assert!(!is_valid_sso_ticket("csso_short"));
        assert!(!is_valid_sso_ticket("other_0123456789abcdef0123456789abcdef0123456789abcdef"));
        assert!(!is_valid_sso_ticket(&format!("csso_{}", "G".repeat(48))));

        assert!(validate_cloud_external_url("https://biodown-pro.ye.aimeals.cn/user", None).is_ok());
        assert!(validate_cloud_external_url("https://biodown.ye.aimeals.cn/downloads/lite/user.html", None).is_ok());
        assert!(validate_cloud_external_url("https://pan.baidu.com/s/1test", None).is_ok());
        assert!(validate_cloud_external_url("http://biodown-pro.ye.aimeals.cn/user", None).is_err());
        assert!(validate_cloud_external_url("https://evil.example/phish", None).is_err());
        assert!(validate_cloud_external_url("https://zpayz.cn/unregistered", Some("tok_user_a")).is_err());

        // Account A purchases -> remembered under epoch_a and valid ONLY for Account A
        let exact_checkout = "https://zpayz.cn/submit.php?out_trade_no=ORD_TEST_1";
        let epoch_a = sync_checkout_url_owner(Some("tok_user_a"));
        assert!(remember_checkout_url_if_current(exact_checkout, Some("tok_user_a"), Some("tok_user_a"), epoch_a).is_ok());
        assert!(validate_cloud_external_url(exact_checkout, Some("tok_user_a")).is_ok());
        assert!(validate_cloud_external_url("https://zpayz.cn/submit.php?out_trade_no=ORD_OTHER", Some("tok_user_a")).is_err());
        // Logged-out or different user MUST be rejected even before cache clear
        assert!(validate_cloud_external_url(exact_checkout, None).is_err());
        assert!(validate_cloud_external_url(exact_checkout, Some("tok_user_b")).is_err());

        // Native logout invalidates cache and bumps epoch, blocking any late Account A purchase completion
        invalidate_checkout_urls();
        assert!(validate_cloud_external_url(exact_checkout, Some("tok_user_a")).is_err());
        let epoch_b = sync_checkout_url_owner(Some("tok_user_b"));
        assert_ne!(epoch_a, epoch_b);
        assert!(remember_checkout_url_if_current(exact_checkout, Some("tok_user_a"), Some("tok_user_b"), epoch_a).is_err());
        assert!(remember_checkout_url_if_current(exact_checkout, Some("tok_user_a"), Some("tok_user_a"), epoch_a).is_err());
        assert!(validate_cloud_external_url(exact_checkout, Some("tok_user_b")).is_err());
    }
}
