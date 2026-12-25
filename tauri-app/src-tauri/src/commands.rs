//! Pure-Rust command business logic shared by both the Tauri desktop adapter
//! (`tauri_adapter.rs`) and the headless Linux Web/CLI host (`headless_dispatch.rs`).
//! Zero GUI / Tauri dependencies belong in this module.

use crate::host::EventSink;
use crate::transfers::{
    NetworkMode, SubmitRequest, TaskKeyDto, TaskSnapshotDto, TransferService, TransferSnapshotDto,
};
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub type AccountState = tokio::sync::Mutex<account_client::AccountClient>;

pub static HAS_ACCOUNT_SESSION: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

pub struct SessionPersistence {
    pub path: PathBuf,
}

impl SessionPersistence {
    pub fn load_token(directory: &Path) -> Option<String> {
        let path = directory.join("account-session.json");
        let meta = std::fs::symlink_metadata(&path).ok()?;
        if !meta.is_file() || meta.file_type().is_symlink() || meta.len() > 4096 {
            return None;
        }
        let raw = std::fs::read_to_string(&path).ok()?;
        let parsed: serde_json::Value = serde_json::from_str(&raw).ok()?;
        parsed
            .get("token")
            .and_then(serde_json::Value::as_str)
            .filter(|s| !s.is_empty() && s.len() <= 512 && !s.chars().any(char::is_control))
            .map(str::to_owned)
    }

    pub fn save_token(&self, token: &str) {
        let payload = serde_json::json!({ "token": token }).to_string();
        let tmp = self.path.with_extension("json.tmp");
        let _ = std::fs::remove_file(&tmp);
        #[cfg(unix)]
        let opened = {
            use std::os::unix::fs::OpenOptionsExt;
            std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&tmp)
        };
        #[cfg(not(unix))]
        let opened = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp);
        if let Ok(mut file) = opened {
            use std::io::Write;
            if file.write_all(payload.as_bytes()).is_ok() && file.sync_all().is_ok() {
                drop(file);
                if std::fs::rename(&tmp, &self.path).is_ok() {
                    HAS_ACCOUNT_SESSION.store(true, std::sync::atomic::Ordering::SeqCst);
                    return;
                }
            }
        }
        let _ = std::fs::remove_file(&tmp);
    }

    pub fn clear_token(&self) {
        let _ = std::fs::remove_file(&self.path);
        HAS_ACCOUNT_SESSION.store(false, std::sync::atomic::Ordering::SeqCst);
    }
}

pub async fn get_legacy_preview_page(
    service: &Arc<crate::migration::MigrationService>,
    request: crate::migration::PageRequest,
) -> Result<crate::migration::Page, String> {
    let service = Arc::clone(service);
    tokio::task::spawn_blocking(move || service.preview_page(request))
        .await
        .map_err(|_| "预览分页未完成".to_string())?
}

pub async fn commit_legacy_import(
    service: &Arc<crate::migration::MigrationService>,
    request: crate::migration::CommitRequest,
) -> Result<crate::migration::Receipt, String> {
    let service = Arc::clone(service);
    tokio::task::spawn_blocking(move || service.commit(request))
        .await
        .map_err(|_| "导入保存未确认；请先读取已导入历史后核对".to_string())?
}

pub async fn cancel_legacy_import(
    service: &Arc<crate::migration::MigrationService>,
    preview_id: String,
) -> Result<(), String> {
    service.cancel(&preview_id)
}

pub async fn get_imported_history(
    service: &Arc<crate::migration::MigrationService>,
    request: crate::migration::HistoryRequest,
) -> Result<crate::migration::HistoryDto, String> {
    let service = Arc::clone(service);
    tokio::task::spawn_blocking(move || service.history(request))
        .await
        .map_err(|_| "历史读取未完成".to_string())?
}

pub async fn confirm_legacy_compatibility_import(
    service: &Arc<crate::migration::MigrationService>,
    request: crate::migration::CompatibilityCommitRequest,
) -> Result<crate::migration::ConfirmationDto, String> {
    let service = Arc::clone(service);
    tokio::task::spawn_blocking(move || service.confirm_compatibility(request))
        .await
        .map_err(|_| "本次操作结果尚未确认，请查询结果或读取兼容历史核对".to_string())?
}

pub async fn commit_legacy_compatibility_import(
    service: &Arc<crate::migration::MigrationService>,
    request: crate::migration::CompatibilityCommitRequest,
) -> Result<crate::migration::CommitOutcomeDto, String> {
    let service = Arc::clone(service);
    tokio::task::spawn_blocking(move || service.commit_compatibility(request))
        .await
        .map_err(|_| "本次操作结果尚未确认，请查询结果或读取兼容历史核对".to_string())?
}

pub async fn get_compatibility_imported_history(
    service: &Arc<crate::migration::MigrationService>,
    request: crate::migration::CompatibilityHistoryRequest,
) -> Result<crate::migration::CompatibilityHistoryDto, String> {
    let service = Arc::clone(service);
    tokio::task::spawn_blocking(move || service.compatibility_history(request))
        .await
        .map_err(|_| "本次操作结果尚未确认，请查询结果或读取兼容历史核对".to_string())?
}

pub async fn get_legacy_compatibility_commit_status(
    service: &Arc<crate::migration::MigrationService>,
    request: crate::migration::CommitStatusRequest,
) -> Result<crate::migration::CommitStatusDto, String> {
    let service = Arc::clone(service);
    tokio::task::spawn_blocking(move || service.compatibility_status(request))
        .await
        .map_err(|_| "本次操作结果尚未确认，请查询结果或读取兼容历史核对".to_string())?
}

pub async fn get_preferences(
    service: &Arc<crate::preferences::PreferencesService>,
) -> Result<crate::preferences::Snapshot, String> {
    let service = Arc::clone(service);
    tokio::task::spawn_blocking(move || service.get())
        .await
        .map_err(|_| "设置读取未完成".to_string())?
}

pub async fn inspect_storage_location(
    path: String,
    compare_to: Option<String>,
) -> Result<crate::storage::StorageInspection, String> {
    let target = PathBuf::from(path.trim());
    let compare = compare_to
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    tokio::task::spawn_blocking(move || {
        crate::storage::inspect_location(&target, compare.as_deref())
    })
    .await
    .map_err(|_| "磁盘类型检测未完成".to_string())
}

pub async fn update_preferences(
    transfers: &Arc<TransferService>,
    service: &Arc<crate::preferences::PreferencesService>,
    request: crate::preferences::UpdateRequest,
) -> Result<crate::preferences::Snapshot, String> {
    let service = Arc::clone(service);
    let transfers = Arc::clone(transfers);
    let snap = tokio::task::spawn_blocking(move || {
        let transfers_for_apply = transfers.clone();
        let snap = service.update_and_apply(request, false, |n| {
            transfers_for_apply.set_max_running(n)
        })?;
        crate::diagnostics_log::set_enabled(snap.preferences.logging_enabled);
        let staging = if snap.preferences.staging_enabled {
            snap.preferences
                .staging_dir
                .as_deref()
                .map(PathBuf::from)
        } else {
            None
        };
        transfers.set_staging_dir(staging);
        Ok::<_, String>(snap)
    })
    .await
    .map_err(|_| "设置保存未完成，请重新读取确认".to_string())??;
    Ok(snap)
}

pub async fn reset_local_settings(
    data_dir: &Path,
    account: &AccountState,
    session: &SessionPersistence,
    transfers: &Arc<TransferService>,
    prefs: &Arc<crate::preferences::PreferencesService>,
) -> Result<crate::preferences::Snapshot, String> {
    account.lock().await.logout();
    crate::cloud_download::invalidate_checkout_urls();
    session.clear_token();
    HAS_ACCOUNT_SESSION.store(false, std::sync::atomic::Ordering::SeqCst);
    transfers.route_owner().revoke();
    transfers.cancel_accelerated();
    transfers.route_owner().shutdown();
    crate::diagnostics_log::set_enabled(false);
    transfers.set_staging_dir(None);
    crate::external_engine::reset_assignments_core(data_dir);
    let prefs = Arc::clone(prefs);
    let transfers = Arc::clone(transfers);
    tokio::task::spawn_blocking(move || {
        let snap = prefs.reset()?;
        let _ = transfers.set_max_running(snap.preferences.max_concurrent_files);
        Ok::<_, String>(snap)
    })
    .await
    .map_err(|_| "重置本地配置失败".to_string())?
}

pub async fn account_action(
    account: &AccountState,
    session: &SessionPersistence,
    service: &Arc<TransferService>,
    action: account_client::ApiAction,
) -> Result<account_client::UiResponse, String> {
    let rotates = matches!(
        &action,
        account_client::ApiAction::Login { .. }
            | account_client::ApiAction::Register { .. }
            | account_client::ApiAction::ResetToken {}
    );
    if rotates {
        crate::cloud_download::invalidate_checkout_urls();
        service.route_owner().revoke();
        service.cancel_accelerated();
        service.route_owner().shutdown();
    }
    let mut guard = account.lock().await;
    let result = guard.execute(action).await.map_err(|e| e.to_string())?;
    if rotates {
        if let Some(tok) = guard.session_token() {
            session.save_token(tok);
        } else {
            session.clear_token();
        }
    } else if result.status() == 401 {
        guard.logout();
        crate::cloud_download::invalidate_checkout_urls();
        session.clear_token();
        service.route_owner().revoke();
        service.cancel_accelerated();
        service.route_owner().shutdown();
    }
    Ok(result)
}

pub async fn account_logout(
    account: &AccountState,
    session: &SessionPersistence,
    service: &Arc<TransferService>,
) -> Result<(), String> {
    account.lock().await.logout();
    crate::cloud_download::invalidate_checkout_urls();
    session.clear_token();
    service.route_owner().revoke();
    service.cancel_accelerated();
    service.route_owner().shutdown();
    Ok(())
}

pub(crate) fn build_acceleration_status(
    owner: &Arc<crate::managed_mihomo::RouteOwner>,
) -> serde_json::Value {
    let resource_status = owner.resource_status();
    let supported = matches!(
        resource_status,
        crate::managed_mihomo::ResourceStatus::ResourceVerified {
            launch_supported: true
        }
    );
    let ready = owner.task_authority().is_ok() && owner.lease().is_ok();
    let counts = owner.subscription_counts();
    let tier = owner.tier_snapshot();
    let mut message = if ready {
        if let Some(t) = &tier {
            if t.optimizing {
                format!(
                    "加速已启用（全量 {} 个节点已秒开），后台正在异步测速优选（{}/{}）",
                    t.total_count, t.tested_count, t.total_count
                )
            } else {
                format!(
                    "加速已启用 · 当前使用{}（{} / 共 {} 个节点：优选 {} · 次选 {} · 保底 {}）",
                    t.tier_label,
                    t.active_count,
                    t.total_count,
                    t.preferred_count,
                    t.secondary_count,
                    t.fallback_count
                )
            }
        } else {
            "加速已启用；仅新加速任务使用".to_owned()
        }
    } else if supported {
        "加速未启用".to_owned()
    } else if let crate::managed_mihomo::ResourceStatus::Unavailable(reason) = resource_status {
        format!("加速资源未就绪（{reason}）；不会自动直连")
    } else {
        "此平台或加速资源尚未就绪；不会自动直连".to_owned()
    };
    if let Some((parsed, hardened)) = counts {
        if tier.is_none() {
            message.push_str(&format!(
                "。已安全解析 {parsed} 个节点（不代表可连接）；其中 {hardened} 个已强制启用 TLS 证书验证"
            ));
        }
    }
    serde_json::json!({
        "supported": supported,
        "ready": ready,
        "message": message,
        "parsedNodeCount": counts.map(|c| c.0),
        "tlsHardenedNodeCount": counts.map(|c| c.1),
        "tier": tier.as_ref().map(|t| t.tier),
        "tierLabel": tier.as_ref().map(|t| t.tier_label),
        "activeNodeCount": tier.as_ref().map(|t| t.active_count).or_else(|| counts.map(|c| c.0)),
        "totalNodeCount": tier.as_ref().map(|t| t.total_count).or_else(|| counts.map(|c| c.0)),
        "preferredNodeCount": tier.as_ref().map(|t| t.preferred_count).unwrap_or(0),
        "secondaryNodeCount": tier.as_ref().map(|t| t.secondary_count).unwrap_or(0),
        "fallbackNodeCount": tier.as_ref().map(|t| t.fallback_count).unwrap_or(0),
        "optimizing": tier.as_ref().map(|t| t.optimizing).unwrap_or(false),
        "testedNodeCount": tier.as_ref().map(|t| t.tested_count).unwrap_or(0)
    })
}

pub async fn acceleration_status(
    service: &Arc<TransferService>,
) -> Result<serde_json::Value, String> {
    let owner = service.route_owner();
    Ok(build_acceleration_status(&owner))
}

pub async fn enable_acceleration(
    account: &AccountState,
    service: &Arc<TransferService>,
    cache_dir: &Path,
    events: Arc<dyn EventSink>,
) -> Result<(), String> {
    let owner = service.route_owner();
    if owner.lease().is_ok() {
        return Ok(());
    }
    owner.revoke();
    let generation = owner.begin_enable().map_err(str::to_owned)?;
    let (request, authority) = {
        let account = account.lock().await;
        let binding = account.consumption_session().map_err(|e| e.to_string())?;
        (
            account
                .prepare_speedup(&binding)
                .map_err(|e| e.to_string())?,
            account.consumption_authority().map_err(|e| e.to_string())?,
        )
    };
    std::fs::create_dir_all(cache_dir).map_err(|_| "加速缓存位置不可用".to_owned())?;
    match crate::managed_mihomo::start_account_subscription(
        request, authority, &owner, cache_dir, generation,
    )
    .await
    {
        Ok(()) => {
            let owner_bg = owner.clone();
            let cb = std::sync::Arc::new(move || {
                let payload = build_acceleration_status(&owner_bg);
                events.emit_json("acceleration-status-changed", payload);
            });
            crate::managed_mihomo::spawn_background_tier_optimization(
                owner.clone(),
                generation,
                Some(cb),
            );
            Ok(())
        }
        Err("managed route already active") => Ok(()),
        Err("unsupported subscription definition") => Err(
            "当前版本暂不支持此订阅的节点定义；加速未启动，请联系支持确认协议范围".into(),
        ),
        Err(other) => Err(format!("加速未启动（{other}）；未切换为直连")),
    }
}

pub async fn optimize_acceleration(
    service: &Arc<TransferService>,
    events: Arc<dyn EventSink>,
) -> Result<serde_json::Value, String> {
    let owner = service.route_owner();
    if owner.lease().is_err() || owner.task_authority().is_err() {
        return Err("请先开启加速器后再执行节点优选".into());
    }
    let generation = owner.current_generation();
    let owner_bg = owner.clone();
    let cb = std::sync::Arc::new(move || {
        let payload = build_acceleration_status(&owner_bg);
        events.emit_json("acceleration-status-changed", payload);
    });
    crate::managed_mihomo::spawn_background_tier_optimization(
        owner.clone(),
        generation,
        Some(cb),
    );
    Ok(build_acceleration_status(&owner))
}

pub async fn disable_acceleration(service: &Arc<TransferService>) -> Result<(), String> {
    service.route_owner().revoke();
    service.cancel_accelerated();
    service.route_owner().shutdown();
    Ok(())
}

/// Query cancellation is UI generation invalidation; it never controls transfers.
/// Pro ALWAYS routes through the active accelerator proxy when enabled (including CNCB/GSA).
pub async fn resolve_accession(
    route_owner: &Arc<crate::managed_mihomo::RouteOwner>,
    accession: String,
) -> Result<source_resolver::Manifest, String> {
    let proxy_url = route_owner.active_proxy_url();
    resolve_accession_with_proxy(accession, proxy_url).await
}

async fn resolve_accession_with_proxy(
    accession: String,
    proxy_url: Option<String>,
) -> Result<source_resolver::Manifest, String> {
    let hf = accession.starts_with("HF:") && accession.len() <= 220;
    if !hf && (accession.len() > 32 || !accession.bytes().all(|b| b.is_ascii_alphanumeric())) {
        return Err("请输入有效的项目、样本、实验、Run 或数据记录编号".into());
    }
    let timeout = std::time::Duration::from_secs(20);
    let network = if let Some(proxy) = proxy_url {
        source_resolver::NetworkConfig::proxy(proxy, timeout)
    } else if hf {
        source_resolver::NetworkConfig::system(timeout)
    } else {
        source_resolver::NetworkConfig::direct(timeout)
    };
    let resolver = source_resolver::Resolver::new(network)
        .map_err(|e| safe_resolve_error(&e))?;
    resolver
        .resolve(&accession)
        .await
        .map_err(|e| safe_resolve_error(&e))
}

/// IPC allowlist: never format resolver payloads, sources, URLs or reasons.
fn safe_resolve_error(error: &source_resolver::Error) -> String {
    use source_resolver::Error;
    match error {
        Error::Unsupported => "编号类型暂不支持，请核对编号".into(),
        Error::Schema(_) => "来源清单格式无法识别，未提交下载".into(),
        Error::TooLarge => "来源清单超过安全大小限制，已停止查询".into(),
        Error::Blocked => "来源返回访问限制或验证提示，已停止查询；请到官方页面核对".into(),
        Error::Http(_) => "来源连接失败，未提交下载".into(),
        Error::Denied {
            status: 200,
            reason: source_resolver::DenialReason::BrowserVerification,
            ..
        } => "来源要求浏览器验证，暂时无法自动查询；这不代表文件损坏或下载零速。".into(),
        Error::Denied { status: 200, .. } => "来源返回访问限制或验证提示，具体类型尚未确认".into(),
        Error::Status(status) | Error::Denied { status, .. } => match status {
            401 => "来源要求身份认证（HTTP 401）；不等同于人机验证".into(),
            403 => "来源拒绝访问（HTTP 403），具体原因未确认".into(),
            429 => "来源返回请求频率限制（HTTP 429）".into(),
            300..=399 => "来源返回跳转，当前查询未跟随".into(),
            100..=599 => format!("来源未返回可用清单（HTTP {status}）"),
            _ => "来源响应状态无法识别".into(),
        },
    }
}

#[cfg(test)]
mod safe_resolve_error_tests {
    use super::*;
    use source_resolver::Error;

    const URL: &str = "https://fixture.invalid/private/path?token=synthetic_querytoken";
    const REASON: &str = "authorization=synthetic_authorization password=synthetic_password /synthetic/localpath synthetic_supplierreason synthetic_secret_marker";

    fn assert_safe(error: Error, expected: &str) {
        let output = safe_resolve_error(&error);
        for sentinel in [
            "https://",
            "fixture.invalid",
            "/private/path",
            "token=",
            "synthetic_querytoken",
            "authorization",
            "synthetic_password",
            "/synthetic/localpath",
            "synthetic_supplierreason",
            "synthetic_secret_marker",
        ] {
            assert!(
                !output.contains(sentinel),
                "resolver output leaked a synthetic sentinel"
            );
        }
        assert!(
            output == expected,
            "resolver output is not the fixed allowlist message"
        );
    }

    #[test]
    fn safe_resolve_error_legacy_display_leaks_but_boundary_does_not() {
        let error = Error::Denied {
            url: URL.into(),
            status: 403,
            reason: source_resolver::DenialReason::ResponseHeader,
        };
        assert!(error.to_string().contains("/private/path"));
        assert_safe(error, "来源拒绝访问（HTTP 403），具体原因未确认");
    }

    #[test]
    fn safe_resolve_error_all_non_status_variants() {
        for (error, expected) in [
            (Error::Unsupported, "编号类型暂不支持，请核对编号"),
            (
                Error::Schema(format!("{URL} {REASON}")),
                "来源清单格式无法识别，未提交下载",
            ),
            (Error::TooLarge, "来源清单超过安全大小限制，已停止查询"),
            (
                Error::Blocked,
                "来源返回访问限制或验证提示，已停止查询；请到官方页面核对",
            ),
        ] {
            assert_safe(error, expected);
        }
    }

    #[test]
    fn safe_resolve_error_status_and_denied_allowlist() {
        for (status, expected) in [
            (0, "来源响应状态无法识别"),
            (99, "来源响应状态无法识别"),
            (100, "来源未返回可用清单（HTTP 100）"),
            (200, "来源未返回可用清单（HTTP 200）"),
            (299, "来源未返回可用清单（HTTP 299）"),
            (300, "来源返回跳转，当前查询未跟随"),
            (302, "来源返回跳转，当前查询未跟随"),
            (399, "来源返回跳转，当前查询未跟随"),
            (401, "来源要求身份认证（HTTP 401）；不等同于人机验证"),
            (403, "来源拒绝访问（HTTP 403），具体原因未确认"),
            (429, "来源返回请求频率限制（HTTP 429）"),
            (503, "来源未返回可用清单（HTTP 503）"),
            (599, "来源未返回可用清单（HTTP 599）"),
            (600, "来源响应状态无法识别"),
            (u16::MAX, "来源响应状态无法识别"),
        ] {
            assert_safe(Error::Status(status), expected);
            assert_safe(
                Error::Denied {
                    url: URL.into(),
                    status,
                    reason: source_resolver::DenialReason::ResponseHeader,
                },
                if status == 200 {
                    "来源返回访问限制或验证提示，具体类型尚未确认"
                } else {
                    expected
                },
            );
        }
    }

    #[test]
    fn safe_resolve_error_browser_verification_requires_200_and_typed_reason() {
        use source_resolver::DenialReason;
        for reason in [
            DenialReason::BrowserVerification,
            DenialReason::ResponseHeader,
            DenialReason::OtherChallenge,
            DenialReason::HttpStatus,
        ] {
            for (status, expected) in [
                (
                    200,
                    if reason == DenialReason::BrowserVerification {
                        "来源要求浏览器验证，暂时无法自动查询；这不代表文件损坏或下载零速。"
                    } else {
                        "来源返回访问限制或验证提示，具体类型尚未确认"
                    },
                ),
                (403, "来源拒绝访问（HTTP 403），具体原因未确认"),
                (429, "来源返回请求频率限制（HTTP 429）"),
                (302, "来源返回跳转，当前查询未跟随"),
            ] {
                assert_safe(
                    Error::Denied {
                        url: URL.into(),
                        status,
                        reason,
                    },
                    expected,
                );
            }
        }
    }

    #[test]
    fn safe_resolve_error_http_builder_only_no_network() {
        let result = source_resolver::Resolver::new(source_resolver::NetworkConfig::proxy(
            "https://synthetic_authorization:synthetic_password@fixture.invalid:bad/private/path?token=synthetic_querytoken",
            std::time::Duration::from_secs(20),
        ));
        let Err(Error::Http(error)) = result else {
            panic!("expected a pure HTTP builder error")
        };
        let mut url = url::Url::parse(URL).expect("synthetic URL");
        url.query_pairs_mut().append_pair("reason", REASON);
        let error = error.with_url(url);
        assert_safe(Error::Http(error), "来源连接失败，未提交下载");
    }

    #[test]
    fn safe_resolve_error_both_command_routes_are_wired() {
        let source = include_str!("commands.rs");
        let route = source
            .split("pub async fn resolve_accession(")
            .nth(1)
            .unwrap()
            .split("/// IPC allowlist:")
            .next()
            .unwrap();
        assert_eq!(
            route
                .matches(".map_err(|e| safe_resolve_error(&e))")
                .count(),
            2
        );
        assert!(!route.contains("e.to_string()"));
    }

    #[tokio::test]
    async fn safe_resolve_error_invalid_accession_is_fixed() {
        let result = resolve_accession_with_proxy(format!("{URL} {REASON}"), None).await;
        assert!(
            matches!(result, Err(message) if message == "请输入有效的项目、样本、实验、Run 或数据记录编号")
        );
    }
}

/// Shared validator preserving exact public HTTP(S) URL rules for `open_external_url`.
pub(crate) fn validate_public_http_url(url: &str) -> Result<String, String> {
    let trimmed = url.trim();
    if trimmed.is_empty()
        || trimmed.len() > 2048
        || trimmed.chars().any(char::is_control)
    {
        return Err("链接格式无效".into());
    }
    let parsed = reqwest::Url::parse(trimmed).map_err(|_| "链接格式无效".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err("仅支持打开公开的 HTTP(S) 网页链接".into());
    }
    Ok(parsed.to_string())
}

#[cfg(feature = "desktop")]
pub async fn open_external_url_desktop(url: String) -> Result<(), String> {
    let safe = validate_public_http_url(&url)?;
    tokio::task::spawn_blocking(move || crate::account_portal::open_validated_url(&safe))
        .await
        .map_err(|_| "无法打开系统浏览器".to_string())?
}

/// One explicit candidate only; caller isolates stale results by query generation
/// and must stop the query on stopQuery. This never changes transfer state.
pub async fn probe_source(
    route_owner: &Arc<crate::managed_mihomo::RouteOwner>,
    request: source_resolver::ProbeRequest,
) -> Result<source_resolver::ProbeResult, String> {
    let proxy_url = route_owner.active_proxy_url();
    Ok(source_resolver::probe_source_with_proxy(request, proxy_url.as_deref()).await)
}

/// Stage 1 lightweight index lookup: returns Run-ID list or HRA/GSA/GEO file skeleton immediately
/// without per-Run directory crawling or blocking HEAD probes.
pub async fn resolve_project_index(
    route_owner: &Arc<crate::managed_mihomo::RouteOwner>,
    accession: String,
    mode: Option<String>,
) -> Result<source_resolver::Manifest, String> {
    let trimmed = accession.trim().to_owned();
    let hf = trimmed.starts_with("HF:") && trimmed.len() <= 220;
    if !hf && (trimmed.len() > 32 || !trimmed.bytes().all(|b| b.is_ascii_alphanumeric())) {
        return Err("请输入有效的项目、样本、实验、Run 或数据记录编号".into());
    }
    let proxy_url = route_owner.active_proxy_url();
    let timeout = std::time::Duration::from_secs(20);
    let network = if let Some(proxy) = proxy_url {
        source_resolver::NetworkConfig::proxy(proxy, timeout)
    } else if hf {
        source_resolver::NetworkConfig::system(timeout)
    } else {
        source_resolver::NetworkConfig::direct(timeout)
    };
    let resolver =
        source_resolver::Resolver::new(network).map_err(|e| safe_resolve_error(&e))?;
    let query_mode = source_resolver::QueryMode::from_opt(mode.as_deref());
    resolver
        .resolve_index_with_mode(&trimmed, query_mode)
        .await
        .map_err(|e| safe_resolve_error(&e))
}

/// Stage 2 on-demand per-Run, per-column probe respecting strict SRA vs FASTQ separation.
pub async fn check_run_source(
    route_owner: &Arc<crate::managed_mihomo::RouteOwner>,
    run: String,
    source_col: String,
    format_mode: String,
    project_accession: Option<String>,
) -> Result<source_resolver::RunSourceCheckResult, String> {
    let col = source_col.trim().to_ascii_lowercase();
    let proxy_url = route_owner.active_proxy_url();
    Ok(source_resolver::check_run_source_with_context(
        &run,
        &col,
        &format_mode,
        project_accession.as_deref(),
        proxy_url.as_deref(),
    )
    .await)
}

/// On-demand official MD5 manifest fetch for HRA projects when starting full-column verification.
pub async fn fetch_hra_md5(
    route_owner: &Arc<crate::managed_mihomo::RouteOwner>,
    accession: String,
) -> Result<std::collections::BTreeMap<String, String>, String> {
    let timeout = std::time::Duration::from_secs(15);
    let network = match route_owner.active_proxy_url() {
        Some(proxy) => source_resolver::NetworkConfig::proxy(proxy, timeout),
        None => source_resolver::NetworkConfig::direct(timeout),
    };
    let resolver =
        source_resolver::Resolver::new(network).map_err(|e| safe_resolve_error(&e))?;
    resolver
        .fetch_hra_md5(&accession)
        .await
        .map_err(|e| safe_resolve_error(&e))
}

pub async fn submit_transfers(
    service: &Arc<TransferService>,
    requests: Vec<SubmitRequest>,
    repair_md5: Option<Vec<Option<String>>>,
) -> Result<Vec<TaskSnapshotDto>, String> {
    if requests.is_empty() || requests.len() > 1000 {
        return Err("一次提交须为 1–1000 个文件".into());
    }
    if requests
        .iter()
        .any(|r| matches!(r.network_mode, NetworkMode::Proxy { .. }))
    {
        return Err("请使用内置加速通道，不支持手动指定第三方代理".into());
    }
    let service = Arc::clone(service);
    let refs = repair_md5.unwrap_or_default();
    if (!refs.is_empty() && refs.len() != requests.len())
        || refs
            .iter()
            .flatten()
            .any(|v| v.len() != 32 || !v.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return Err("参考 MD5 格式无效".into());
    }
    tokio::task::spawn_blocking(move || {
        let tasks = service.submit(requests)?;
        for (t, md5) in tasks.iter().zip(refs) {
            if let Some(v) = md5 {
                service.record_repair_hint(&t.key.id, "md5", &v);
            }
        }
        Ok(tasks)
    })
    .await
    .map_err(|_| "transfer command failed".to_string())?
}

pub async fn list_transfers(
    service: &Arc<TransferService>,
) -> Result<Vec<TaskSnapshotDto>, String> {
    let service = Arc::clone(service);
    tokio::task::spawn_blocking(move || service.snapshots())
        .await
        .map_err(|_| "transfer snapshot unavailable".to_string())
}

pub async fn list_transfer_snapshot(
    service: &Arc<TransferService>,
) -> Result<TransferSnapshotDto, String> {
    let service = Arc::clone(service);
    tokio::task::spawn_blocking(move || service.list_transfer_snapshot())
        .await
        .map_err(|_| "transfer snapshot unavailable".to_string())
}

pub async fn forget_transfer_history(
    service: &Arc<TransferService>,
    epoch: String,
    keys: Vec<TaskKeyDto>,
) -> Result<(), String> {
    let service = Arc::clone(service);
    tokio::task::spawn_blocking(move || service.forget_history(&epoch, &keys))
        .await
        .map_err(|_| "清理失败".to_string())?
}

pub async fn forget_transfer_history_and_files(
    service: &Arc<TransferService>,
    epoch: String,
    keys: Vec<TaskKeyDto>,
) -> Result<crate::transfers::ForgetHistoryFilesDto, String> {
    let service = Arc::clone(service);
    tokio::task::spawn_blocking(move || service.forget_history_with_files(&epoch, &keys, true))
        .await
        .map_err(|_| "清理记录和文件失败".to_string())?
}

pub async fn verify_transfer_md5(
    service: &Arc<TransferService>,
    epoch: String,
    key: TaskKeyDto,
    token: Option<String>,
) -> Result<&'static str, String> {
    let service = Arc::clone(service);
    tokio::task::spawn_blocking(move || {
        service.verify_history_md5(&epoch, &key, token.as_deref())
    })
    .await
    .map_err(|_| "核验失败".to_string())?
}

pub fn begin_history_md5() -> String {
    crate::transfers::begin_history_scan()
}

pub fn stop_history_md5(token: String) {
    crate::transfers::end_history_scan(&token);
}

pub async fn redownload_mismatch(
    service: &Arc<TransferService>,
    epoch: String,
    key: TaskKeyDto,
) -> Result<TaskSnapshotDto, String> {
    let service = Arc::clone(service);
    tokio::task::spawn_blocking(move || service.redownload_mismatch(&epoch, &key))
        .await
        .map_err(|_| "重下任务提交未确认".to_string())?
}

pub async fn resolve_transfer_directory(
    service: &Arc<TransferService>,
    key: TaskKeyDto,
    epoch: String,
) -> Result<PathBuf, String> {
    let service = Arc::clone(service);
    tokio::task::spawn_blocking(move || {
        let task = service.snapshot(&key)?;
        if task.process_epoch != epoch {
            return Err("任务所属进程已变更".into());
        }
        let destination = Path::new(&task.destination);
        let dir = destination
            .parent()
            .filter(|p| p.is_absolute() && p.is_dir())
            .ok_or("下载目录不存在或无法访问")?;
        Ok(dir.to_path_buf())
    })
    .await
    .map_err(|_| "无法读取任务目录".to_string())?
}

#[cfg(feature = "desktop")]
pub async fn open_transfer_directory_desktop(
    service: &Arc<TransferService>,
    key: TaskKeyDto,
    epoch: String,
) -> Result<(), String> {
    let dir = resolve_transfer_directory(service, key, epoch).await?;
    open_directory_path_desktop(dir.display().to_string()).await
}

#[cfg(feature = "desktop")]
pub async fn open_directory_path_desktop(path: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let trimmed = path.trim();
        if trimmed.is_empty() || trimmed.len() > 4096 || trimmed.contains('\0') {
            return Err("请先设置或选择有效的下载目录".into());
        }
        let dir = Path::new(trimmed);
        if !dir.is_absolute() || !dir.is_dir() {
            return Err("下载目录不存在或无法访问".into());
        }
        #[cfg(windows)]
        {
            use std::path::{Component, Prefix};
            if !matches!(dir.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))) {
                return Err("仅支持打开本机磁盘目录".into());
            }
        }
        #[cfg(windows)]
        let program = crate::account_portal::windows_explorer()?;
        #[cfg(target_os = "macos")]
        let program = "/usr/bin/open";
        #[cfg(all(not(windows), not(target_os = "macos")))]
        let program = "/usr/bin/xdg-open";
        let mut command = std::process::Command::new(program);
        command
            .arg(dir)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        crate::account_portal::launch(command).map_err(|_| "系统文件管理器未能打开目录".to_string())
    })
    .await
    .map_err(|_| "无法打开目录".to_string())?
}

pub async fn pause_transfer(
    service: &Arc<TransferService>,
    key: TaskKeyDto,
) -> Result<TaskSnapshotDto, String> {
    let service = Arc::clone(service);
    tokio::task::spawn_blocking(move || service.pause(&key))
        .await
        .map_err(|_| "transfer command failed".to_string())?
}

pub async fn resume_transfer(
    service: &Arc<TransferService>,
    key: TaskKeyDto,
) -> Result<TaskSnapshotDto, String> {
    let service = Arc::clone(service);
    tokio::task::spawn_blocking(move || service.resume(&key))
        .await
        .map_err(|_| "transfer command failed".to_string())?
}

pub async fn cancel_transfer(
    service: &Arc<TransferService>,
    key: TaskKeyDto,
) -> Result<TaskSnapshotDto, String> {
    let service = Arc::clone(service);
    tokio::task::spawn_blocking(move || service.cancel(&key))
        .await
        .map_err(|_| "transfer command failed".to_string())?
}

pub async fn retry_transfer(
    service: &Arc<TransferService>,
    key: TaskKeyDto,
) -> Result<TaskSnapshotDto, String> {
    let service = Arc::clone(service);
    tokio::task::spawn_blocking(move || service.retry(&key))
        .await
        .map_err(|_| "transfer command failed".to_string())?
}

pub async fn authorize_transfer(
    service: &Arc<TransferService>,
    key: TaskKeyDto,
    request: SubmitRequest,
) -> Result<(), String> {
    if !matches!(request.network_mode, NetworkMode::Direct) {
        return Err("请使用内置加速通道重新提交任务".into());
    }
    let service = Arc::clone(service);
    tokio::task::spawn_blocking(move || service.authorize(&key, request))
        .await
        .map_err(|_| "transfer command failed".to_string())?
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SourceAuthorizationKey {
    pub id: String,
    pub generation: u64,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SourceAuthorizationRequest {
    pub key: SourceAuthorizationKey,
    pub url: String,
}

#[cfg(test)]
#[test]
fn source_authorization_dto_rejects_extra_fields() {
    let good = serde_json::json!({"key":{"id":"fixture","generation":2},"url":"https://example.invalid/file"});
    assert!(serde_json::from_value::<SourceAuthorizationRequest>(good.clone()).is_ok());
    let mut extra = good.clone();
    extra["size"] = 123.into();
    assert!(serde_json::from_value::<SourceAuthorizationRequest>(extra).is_err());
    let mut extra = good;
    extra["key"]["unexpected"] = true.into();
    assert!(serde_json::from_value::<SourceAuthorizationRequest>(extra).is_err());
}

pub async fn reauthorize_transfer_source(
    service: &Arc<TransferService>,
    request: SourceAuthorizationRequest,
) -> Result<(), String> {
    let service = Arc::clone(service);
    tokio::task::spawn_blocking(move || {
        service.reauthorize_source(
            &TaskKeyDto {
                id: request.key.id,
                generation: request.key.generation,
            },
            request.url,
        )
    })
    .await
    .map_err(|_| "来源授权未确认；原文件保留，请同步任务后重试".to_string())?
}

pub async fn retry_transfer_persistence(service: &Arc<TransferService>) -> Result<(), String> {
    let service = Arc::clone(service);
    tokio::task::spawn_blocking(move || service.retry_persistence())
        .await
        .map_err(|_| "transfer command failed".to_string())?
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OfficialDownloadRequest {
    pub url: String,
    pub name: String,
    pub directory: Option<String>,
    pub folder: Option<String>,
    pub size: Option<u64>,
}

/// Submit an official BioDownloader plugin archive or app installer directly through Pro's
/// transfer queue. Uses the active Mihomo accelerator with ZERO traffic billing when available,
/// falling back to Direct when the accelerator is off so plugins/updates always work.
pub async fn submit_official_download(
    default_fallback_dir: Option<PathBuf>,
    service: &Arc<TransferService>,
    prefs: &Arc<crate::preferences::PreferencesService>,
    request: OfficialDownloadRequest,
) -> Result<TaskSnapshotDto, String> {
    if !crate::transfers::is_official_free_asset_url(&request.url) {
        return Err("仅允许通过免流量通道下载官方插件或软件安装包".into());
    }
    let dir = if let Some(custom) = request
        .directory
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        PathBuf::from(custom)
    } else if let Some(saved) = prefs
        .get()
        .ok()
        .and_then(|s| s.preferences.default_download_directory)
        .filter(|p| Path::new(p).is_dir())
    {
        PathBuf::from(saved)
    } else if let Some(fallback) = default_fallback_dir {
        fallback
    } else {
        return Err("无法定位默认下载目录".to_string());
    };
    let _ = std::fs::create_dir_all(&dir);
    let can_accelerate = service.route_owner().task_grant().is_ok();
    let submit_req = SubmitRequest {
        url: request.url,
        directory: dir,
        folder: request.folder,
        name: request.name,
        size: request.size,
        md5: None,
        network_mode: if can_accelerate {
            NetworkMode::Accelerated
        } else {
            NetworkMode::Direct
        },
        billing_exempt: true,
    };
    let service = Arc::clone(service);
    tokio::task::spawn_blocking(move || {
        let mut tasks = service.submit(vec![submit_req])?;
        tasks
            .pop()
            .ok_or_else(|| "未能创建官方组件下载任务".to_string())
    })
    .await
    .map_err(|_| "提交官方组件下载失败".to_string())?
}
