//! Diagnostic download logging, 7-day retention, secret redaction, and cloud upload.
use crate::commands::SessionPersistence;
use serde::Serialize;
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        OnceLock,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::State;

const UPLOAD_LOG_ENDPOINT: &str = "https://biodown.ye.aimeals.cn/api/user/upload-log";
const MAX_LOG_RETENTION_SECS: u64 = 7 * 24 * 60 * 60;
const MAX_LOG_BYTES: usize = 2 * 1024 * 1024;

static LOGGING_ENABLED: AtomicBool = AtomicBool::new(false);
static LOG_DIR: OnceLock<PathBuf> = OnceLock::new();

pub fn init(data_dir: &Path, enabled: bool) {
    let dir = data_dir.join("logs");
    let _ = fs::create_dir_all(&dir);
    let _ = LOG_DIR.set(dir.clone());
    LOGGING_ENABLED.store(enabled, Ordering::SeqCst);
    prune_old_logs(&dir);
}

pub fn set_enabled(enabled: bool) {
    LOGGING_ENABLED.store(enabled, Ordering::SeqCst);
}

pub fn is_enabled() -> bool {
    LOGGING_ENABLED.load(Ordering::SeqCst)
}

fn log_dir() -> Result<&'static PathBuf, String> {
    LOG_DIR
        .get()
        .ok_or_else(|| "诊断日志目录尚未初始化".to_string())
}

fn safe_file_stem(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .take(64)
        .collect();
    if cleaned.is_empty() {
        "task".to_string()
    } else {
        cleaned
    }
}

pub fn redact(input: &str) -> String {
    let mut out = input.to_string();
    for key in [
        "token=",
        "auth=",
        "auth_code=",
        "key=",
        "signature=",
        "sig=",
        "X-Amz-Signature=",
        "X-Amz-Credential=",
        "X-Amz-Security-Token=",
        "password=",
        "cookie=",
    ] {
        let lower = out.to_ascii_lowercase();
        let needle = key.to_ascii_lowercase();
        let mut cursor = 0usize;
        let mut rebuilt = String::with_capacity(out.len());
        while let Some(pos) = lower[cursor..].find(&needle) {
            let abs = cursor + pos;
            rebuilt.push_str(&out[cursor..abs + key.len()]);
            rebuilt.push_str("[REDACTED]");
            let rest = &out[abs + key.len()..];
            let end = rest
                .find(|c: char| matches!(c, '&' | ' ' | '\t' | '\r' | '\n' | '"' | '\'' | ';'))
                .unwrap_or(rest.len());
            cursor = abs + key.len() + end;
        }
        if cursor > 0 {
            rebuilt.push_str(&out[cursor..]);
            out = rebuilt;
        }
    }
    out
}

fn now_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

fn prune_old_logs(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let cutoff = SystemTime::now()
        .checked_sub(Duration::from_secs(MAX_LOG_RETENTION_SECS))
        .unwrap_or(UNIX_EPOCH);
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("log") {
            continue;
        }
        if let Ok(meta) = entry.metadata() {
            if let Ok(modified) = meta.modified() {
                if modified < cutoff {
                    let _ = fs::remove_file(path);
                }
            }
        }
    }
}

/// Append a redacted diagnostic record for a transfer task if diagnostic logging is enabled.
pub fn record_task_event(task_id: &str, name: &str, event_type: &str, detail: &str) {
    if !is_enabled() {
        return;
    }
    let Ok(dir) = log_dir() else {
        return;
    };
    let _ = fs::create_dir_all(dir);
    let safe_name = safe_file_stem(name);
    let safe_id = safe_file_stem(&task_id.chars().take(12).collect::<String>());
    let file_path = dir.join(format!("download_{safe_name}_{safe_id}.log"));
    let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&file_path) else {
        return;
    };
    if f.metadata().map(|m| m.len()).unwrap_or(0) > MAX_LOG_BYTES as u64 {
        return;
    }
    let ts = now_millis();
    let line = serde_json::json!({
        "ts": ts,
        "version": env!("CARGO_PKG_VERSION"),
        "os": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "taskId": safe_id,
        "fileName": name,
        "type": event_type,
        "detail": redact(detail),
    });
    let _ = writeln!(f, "{line}");
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogEntryDto {
    pub name: String,
    pub size: u64,
    pub time: u64,
}

fn resolve_safe_log_path(filename: &str) -> Result<PathBuf, String> {
    let dir = log_dir()?;
    let trimmed = filename.trim();
    if trimmed.is_empty()
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || !trimmed.ends_with(".log")
    {
        return Err("无效的日志文件名".into());
    }
    Ok(dir.join(trimmed))
}

#[tauri::command]
pub async fn get_logs_list() -> Result<Vec<LogEntryDto>, String> {
    let dir = log_dir()?.clone();
    tauri::async_runtime::spawn_blocking(move || {
        prune_old_logs(&dir);
        let mut logs = Vec::new();
        let Ok(entries) = fs::read_dir(&dir) else {
            return Ok(logs);
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() || path.extension().and_then(|e| e.to_str()) != Some("log") {
                continue;
            }
            let Some(name) = path.file_name().and_then(|n| n.to_str()).map(str::to_owned) else {
                continue;
            };
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            let time = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            logs.push(LogEntryDto {
                name,
                size: meta.len(),
                time,
            });
        }
        logs.sort_by(|a, b| b.time.cmp(&a.time));
        Ok(logs)
    })
    .await
    .map_err(|_| "读取日志列表中断".to_string())?
}

#[tauri::command]
pub async fn read_log_content(filename: String) -> Result<String, String> {
    let path = resolve_safe_log_path(&filename)?;
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = fs::read(&path).map_err(|_| "日志文件不存在或无法读取".to_string())?;
        let slice = if bytes.len() > MAX_LOG_BYTES {
            &bytes[bytes.len() - MAX_LOG_BYTES..]
        } else {
            &bytes[..]
        };
        Ok(redact(&String::from_utf8_lossy(slice)))
    })
    .await
    .map_err(|_| "读取日志内容中断".to_string())?
}

#[tauri::command]
pub async fn delete_log(filename: String) -> Result<bool, String> {
    let path = resolve_safe_log_path(&filename)?;
    tauri::async_runtime::spawn_blocking(move || {
        if path.exists() {
            fs::remove_file(&path).map_err(|_| "删除日志文件失败".to_string())?;
        }
        Ok(true)
    })
    .await
    .map_err(|_| "删除日志中断".to_string())?
}

#[tauri::command]
pub async fn upload_log_content(
    session: State<'_, std::sync::Arc<SessionPersistence>>,
    filename: String,
    content: Option<String>,
) -> Result<serde_json::Value, String> {
    let token = SessionPersistence::load_token(
        session
            .path
            .parent()
            .ok_or_else(|| "会话目录不可用".to_string())?,
    )
    .ok_or_else(|| "上报日志前请先在「我的」中登录您的账户".to_string())?;
    let safe_path = resolve_safe_log_path(&filename)?;
    let raw_content = match content {
        Some(text) if !text.trim().is_empty() => text,
        _ => fs::read_to_string(&safe_path).map_err(|_| "日志文件不存在或无法读取".to_string())?,
    };
    let redacted = redact(&raw_content);
    let truncated = if redacted.len() > 512 * 1024 {
        let mut start = redacted.len() - 512 * 1024;
        while start < redacted.len() && !redacted.is_char_boundary(start) {
            start += 1;
        }
        redacted[start..].to_string()
    } else {
        redacted
    };
    let payload = serde_json::json!({
        "token": token,
        "filename": format!("pro_{}", filename.trim()),
        "content": truncated,
    });
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .user_agent(format!("BioDownloader-Pro/{}", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|_| "无法初始化日志上报网络客户端".to_string())?;
    let response = client
        .post(UPLOAD_LOG_ENDPOINT)
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("日志上报网络请求失败：{e}"))?;
    let status = response.status();
    let body: serde_json::Value = response
        .json()
        .await
        .unwrap_or_else(|_| serde_json::json!({ "success": status.is_success() }));
    if !status.is_success() {
        let msg = body
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("日志上报被服务端拒绝");
        return Err(msg.to_string());
    }
    Ok(body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redact_masks_sensitive_query_tokens() {
        let raw = "GET https://example.com/file?token=abc123&auth_code=secret99&keep=ok";
        let clean = redact(raw);
        assert!(!clean.contains("abc123"));
        assert!(!clean.contains("secret99"));
        assert!(clean.contains("token=[REDACTED]"));
        assert!(clean.contains("auth_code=[REDACTED]"));
        assert!(clean.contains("keep=ok"));
    }
}
