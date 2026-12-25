//! Headless JSON-RPC command dispatcher shared by the pure-Rust Linux Web server.
//! Preserves exact mixed camelCase/snake_case invoke parameter names used by `tauri-app/ui/`,
//! returns `{ ok, result, sideEffect }` envelopes, and enforces minimal browse roots +
//! dot-component + `O_NOFOLLOW` directory safety for `headless_list_dir`.

use crate::host::HostContext;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SideEffect {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub open_url: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DispatchOutcome {
    pub result: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub side_effect: Option<SideEffect>,
}

impl DispatchOutcome {
    fn ok(value: Value) -> Result<Self, String> {
        Ok(Self {
            result: value,
            side_effect: None,
        })
    }

    fn ok_ser<T: Serialize>(value: T) -> Result<Self, String> {
        serde_json::to_value(value)
            .map(|v| Self {
                result: v,
                side_effect: None,
            })
            .map_err(|_| "结果序列化失败".to_string())
    }

    fn open_url(url: String, result: Value) -> Result<Self, String> {
        Ok(Self {
            result,
            side_effect: Some(SideEffect {
                open_url: Some(url),
            }),
        })
    }
}

#[derive(Debug)]
pub struct DispatchError {
    pub status: u16,
    pub message: String,
}

impl DispatchError {
    pub fn bad_request(msg: impl Into<String>) -> Self {
        Self {
            status: 400,
            message: msg.into(),
        }
    }
    pub fn forbidden(msg: impl Into<String>) -> Self {
        Self {
            status: 403,
            message: msg.into(),
        }
    }
    pub fn business(msg: impl Into<String>) -> Self {
        Self {
            status: 200,
            message: msg.into(),
        }
    }
}

impl From<String> for DispatchError {
    fn from(message: String) -> Self {
        Self::business(message)
    }
}

fn decode<T: for<'de> Deserialize<'de>>(args: Value) -> Result<T, DispatchError> {
    let normalized = if args.is_null() { json!({}) } else { args };
    serde_json::from_value(normalized)
        .map_err(|e| DispatchError::bad_request(format!("参数格式无效：{e}")))
}

/// Compute minimal canonicalized allowlisted browse roots for `headless_list_dir`.
/// Explicitly excludes `$HOME` itself per Revision 3 security contract:
/// `[configured defaultDownloadDirectory, $HOME/Downloads, data_dir, explicit --browse-root ...]`.
pub fn effective_browse_roots(ctx: &HostContext) -> Vec<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(snap) = ctx.preferences.get() {
        if let Some(dir) = snap.preferences.default_download_directory {
            candidates.push(PathBuf::from(dir));
        }
        if let Some(dir) = snap.preferences.staging_dir {
            candidates.push(PathBuf::from(dir));
        }
    }
    if let Some(dl) = crate::host::os_default_download_directory() {
        candidates.push(PathBuf::from(dl));
    }
    candidates.push(ctx.data_dir.clone());
    candidates.extend(ctx.browse_roots.iter().cloned());

    let mut roots: Vec<PathBuf> = Vec::new();
    for cand in candidates {
        if let Ok(canon) = std::fs::canonicalize(&cand) {
            if canon.is_dir() && !roots.iter().any(|r| r == &canon) {
                roots.push(canon);
            }
        }
    }
    roots
}

/// Validate that `requested` is strictly contained within one of `roots`, contains no
/// dot-prefixed relative components, and traverses zero symlinks under the matched root.
/// When `allow_missing_tail` is true, non-existent trailing path components inside an
/// otherwise verified ancestor are permitted (for creatable target subdirectories).
fn validate_dir_within_roots_impl(
    roots: &[PathBuf],
    requested: &Path,
    allow_missing_tail: bool,
) -> Result<(PathBuf, PathBuf), DispatchError> {
    if !requested.is_absolute() {
        return Err(DispatchError::forbidden("仅允许访问已授权根目录下的绝对路径"));
    }
    if requested.to_string_lossy().contains('\0') {
        return Err(DispatchError::forbidden("路径包含非法字符"));
    }
    let matched_root = roots
        .iter()
        .filter(|r| requested.starts_with(r))
        .max_by_key(|r| r.as_os_str().len())
        .cloned()
        .ok_or_else(|| DispatchError::forbidden("目录不在允许访问的根目录范围内"))?;

    let rel = requested
        .strip_prefix(&matched_root)
        .map_err(|_| DispatchError::forbidden("目录不在允许访问的根目录范围内"))?;

    for comp in rel.components() {
        match comp {
            Component::Normal(seg) => {
                let s = seg.to_string_lossy();
                if s.is_empty() || s.starts_with('.') {
                    return Err(DispatchError::forbidden("不允许访问隐藏目录"));
                }
            }
            _ => return Err(DispatchError::forbidden("路径包含非法相对跳转")),
        }
    }

    #[cfg(target_os = "linux")]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        let root_c = CString::new(matched_root.as_os_str().as_bytes())
            .map_err(|_| DispatchError::forbidden("路径编码无效"))?;
        let mut cur_fd = unsafe {
            libc::open(
                root_c.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
            )
        };
        if cur_fd < 0 {
            return Err(DispatchError::forbidden("无法打开已授权根目录"));
        }
        for comp in rel.components() {
            let Component::Normal(seg) = comp else {
                unsafe { libc::close(cur_fd) };
                return Err(DispatchError::forbidden("路径包含非法组件"));
            };
            let seg_c = match CString::new(seg.as_bytes()) {
                Ok(c) => c,
                Err(_) => {
                    unsafe { libc::close(cur_fd) };
                    return Err(DispatchError::forbidden("路径编码无效"));
                }
            };
            let next_fd = unsafe {
                libc::openat(
                    cur_fd,
                    seg_c.as_ptr(),
                    libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                )
            };
            let errno = std::io::Error::last_os_error().raw_os_error();
            unsafe { libc::close(cur_fd) };
            if next_fd < 0 {
                if allow_missing_tail && errno == Some(libc::ENOENT) {
                    return Ok((matched_root, requested.to_path_buf()));
                }
                return Err(DispatchError::forbidden(
                    "目标目录不存在、非目录或包含符号链接",
                ));
            }
            cur_fd = next_fd;
        }
        unsafe { libc::close(cur_fd) };
    }

    #[cfg(not(target_os = "linux"))]
    {
        let mut cursor = matched_root.clone();
        for comp in rel.components() {
            let Component::Normal(seg) = comp else {
                return Err(DispatchError::forbidden("路径包含非法组件"));
            };
            cursor.push(seg);
            match std::fs::symlink_metadata(&cursor) {
                Ok(meta) => {
                    if meta.file_type().is_symlink() || !meta.is_dir() {
                        return Err(DispatchError::forbidden("不允许穿越符号链接或非目录路径"));
                    }
                }
                Err(e) if allow_missing_tail && e.kind() == std::io::ErrorKind::NotFound => {
                    return Ok((matched_root, requested.to_path_buf()));
                }
                Err(_) => return Err(DispatchError::forbidden("目标目录不存在或无法访问")),
            }
        }
    }

    Ok((matched_root, requested.to_path_buf()))
}

pub fn validate_dir_within_roots(
    roots: &[PathBuf],
    requested: &Path,
) -> Result<(PathBuf, PathBuf), DispatchError> {
    validate_dir_within_roots_impl(roots, requested, false)
}

pub fn validate_creatable_dir_within_roots(
    roots: &[PathBuf],
    requested: &Path,
) -> Result<(PathBuf, PathBuf), DispatchError> {
    validate_dir_within_roots_impl(roots, requested, true)
}

fn validate_safe_file_name(name: &str) -> Result<(), DispatchError> {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('.')
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains('\0')
    {
        return Err(DispatchError::forbidden("文件名包含非法或隐藏路径字符"));
    }
    Ok(())
}

fn validate_optional_subfolder(
    roots: &[PathBuf],
    base_dir: &Path,
    folder: Option<&str>,
) -> Result<(), DispatchError> {
    let Some(raw) = folder.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(());
    };
    if raw.contains('\\') || raw.contains('\0') || Path::new(raw).is_absolute() {
        return Err(DispatchError::forbidden("子目录名包含非法路径字符"));
    }
    let joined = base_dir.join(raw);
    validate_creatable_dir_within_roots(roots, &joined)?;
    Ok(())
}

fn validate_submit_request_target(
    roots: &[PathBuf],
    req: &crate::transfers::SubmitRequest,
    allow_missing_dir: bool,
) -> Result<(), DispatchError> {
    validate_dir_within_roots_impl(roots, &req.directory, allow_missing_dir)?;
    validate_optional_subfolder(roots, &req.directory, req.folder.as_deref())?;
    validate_safe_file_name(&req.name)?;
    Ok(())
}

fn list_allowed_dir(ctx: &HostContext, path: Option<String>) -> Result<Value, DispatchError> {
    let roots = effective_browse_roots(ctx);
    let root_strings: Vec<String> = roots.iter().map(|p| p.display().to_string()).collect();

    let Some(raw) = path.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(json!({
            "current": null,
            "parent": null,
            "roots": root_strings,
            "entries": root_strings.iter().map(|r| json!({ "name": r, "path": r })).collect::<Vec<_>>(),
        }));
    };

    let (matched_root, target) = validate_dir_within_roots(&roots, Path::new(raw))?;
    let mut dirs: Vec<(String, String)> = Vec::new();
    let rd = std::fs::read_dir(&target)
        .map_err(|_| DispatchError::forbidden("无法读取目标目录"))?;
    for entry in rd.flatten() {
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_symlink() || !ft.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        let full = target.join(&name).display().to_string();
        dirs.push((name, full));
    }
    dirs.sort_by(|a, b| a.0.cmp(&b.0));
    dirs.truncate(500);

    let parent = if target == matched_root {
        None
    } else {
        target.parent().map(|p| p.display().to_string())
    };
    Ok(json!({
        "current": target.display().to_string(),
        "parent": parent,
        "roots": root_strings,
        "entries": dirs.into_iter().map(|(name, path)| json!({ "name": name, "path": path })).collect::<Vec<_>>(),
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CheckProReleaseArgs {
    silent: Option<bool>,
    include_preview: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CheckRunSourceArgs {
    run: String,
    source_col: String,
    format_mode: String,
    project_accession: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExternalSetAssignmentArgs {
    slot: String,
    engine: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExternalDirectArgs {
    kind: String,
    request: crate::transfers::SubmitRequest,
    proxy_url: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExternalInstallPluginArgs {
    kind: String,
    archive_path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SubmitTransfersArgs {
    requests: Vec<crate::transfers::SubmitRequest>,
    repair_md5: Option<Vec<Option<String>>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VerifyMd5Args {
    epoch: String,
    key: crate::transfers::TaskKeyDto,
    token: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ForgetHistoryArgs {
    epoch: String,
    keys: Vec<crate::transfers::TaskKeyDto>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RedownloadArgs {
    epoch: String,
    key: crate::transfers::TaskKeyDto,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadLogArgs {
    filename: String,
    content: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenOrderCashierArgs {
    order_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuthorizeTransferArgs {
    key: crate::transfers::TaskKeyDto,
    request: crate::transfers::SubmitRequest,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResolveProjectArgs {
    accession: String,
    mode: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CancelLegacyImportArgs {
    preview_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HeadlessListDirArgs {
    path: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HeadlessAuthorizeToolArgs {
    kind: String,
    path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HeadlessValidateDirArgs {
    path: String,
}

/// Dispatch an exact Tauri-compatible command name against the shared pure-Rust `HostContext`.
pub async fn dispatch_command(
    ctx: &Arc<HostContext>,
    command: &str,
    args: Value,
) -> Result<DispatchOutcome, DispatchError> {
    match command {
        "runtime_info" => DispatchOutcome::ok_ser(ctx.runtime_info()).map_err(Into::into),
        "transfer_summary" => DispatchOutcome::ok(ctx.transfers.summary()).map_err(Into::into),

        // --- Preferences & Reset ---
        "inspect_storage_location" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                path: String,
                #[serde(default)]
                compare_to: Option<String>,
            }
            let a: Args = decode(args)?;
            let roots = effective_browse_roots(ctx);
            validate_creatable_dir_within_roots(&roots, Path::new(a.path.trim()))?;
            if let Some(cmp) = a
                .compare_to
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                validate_creatable_dir_within_roots(&roots, Path::new(cmp))?;
            }
            let info = crate::commands::inspect_storage_location(a.path, a.compare_to).await?;
            DispatchOutcome::ok_ser(info).map_err(Into::into)
        }
        "get_preferences" => {
            let snap = crate::commands::get_preferences(&ctx.preferences).await?;
            DispatchOutcome::ok_ser(snap).map_err(Into::into)
        }
        "update_preferences" => {
            #[derive(Deserialize)]
            struct Args {
                request: crate::preferences::UpdateRequest,
            }
            let a: Args = decode(args)?;
            let roots = effective_browse_roots(ctx);
            if let Some(dir) = a
                .request
                .preferences
                .default_download_directory
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                validate_dir_within_roots(&roots, Path::new(dir))?;
            }
            if let Some(dir) = a
                .request
                .preferences
                .staging_dir
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                validate_dir_within_roots(&roots, Path::new(dir))?;
            }
            let snap =
                crate::commands::update_preferences(&ctx.transfers, &ctx.preferences, a.request)
                    .await?;
            DispatchOutcome::ok_ser(snap).map_err(Into::into)
        }
        "reset_local_settings" => {
            let snap = crate::commands::reset_local_settings(
                &ctx.data_dir,
                &ctx.account,
                &ctx.session,
                &ctx.transfers,
                &ctx.preferences,
            )
            .await?;
            DispatchOutcome::ok_ser(snap).map_err(Into::into)
        }

        // --- Account & Acceleration ---
        "account_action" => {
            #[derive(Deserialize)]
            struct Args {
                action: account_client::ApiAction,
            }
            let a: Args = decode(args)?;
            let res = crate::commands::account_action(
                &ctx.account,
                &ctx.session,
                &ctx.transfers,
                a.action,
            )
            .await?;
            DispatchOutcome::ok_ser(res).map_err(Into::into)
        }
        "account_logout" => {
            crate::commands::account_logout(&ctx.account, &ctx.session, &ctx.transfers).await?;
            DispatchOutcome::ok(Value::Null).map_err(Into::into)
        }
        "acceleration_status" => {
            let val = crate::commands::acceleration_status(&ctx.transfers).await?;
            DispatchOutcome::ok(val).map_err(Into::into)
        }
        "enable_acceleration" => {
            let cache_dir = ctx.data_dir.join("cache");
            crate::commands::enable_acceleration(
                &ctx.account,
                &ctx.transfers,
                &cache_dir,
                Arc::clone(&ctx.events),
            )
            .await?;
            DispatchOutcome::ok(Value::Null).map_err(Into::into)
        }
        "optimize_acceleration" => {
            let val =
                crate::commands::optimize_acceleration(&ctx.transfers, Arc::clone(&ctx.events))
                    .await?;
            DispatchOutcome::ok(val).map_err(Into::into)
        }
        "disable_acceleration" => {
            crate::commands::disable_acceleration(&ctx.transfers).await?;
            DispatchOutcome::ok(Value::Null).map_err(Into::into)
        }
        "inspect_engine_resources" => {
            let val = crate::managed_mihomo::inspect_engine_resources_core(
                ctx.resource_dir.clone(),
            )
            .await?;
            DispatchOutcome::ok(val).map_err(Into::into)
        }

        // --- Source Resolution & Speedtest & Guided Page ---
        "resolve_accession" => {
            #[derive(Deserialize)]
            struct Args {
                accession: String,
            }
            let a: Args = decode(args)?;
            let res = crate::commands::resolve_accession(&ctx.route_owner, a.accession).await?;
            DispatchOutcome::ok_ser(res).map_err(Into::into)
        }
        "resolve_project_index" => {
            let a: ResolveProjectArgs = decode(args)?;
            let res =
                crate::commands::resolve_project_index(&ctx.route_owner, a.accession, a.mode)
                    .await?;
            DispatchOutcome::ok_ser(res).map_err(Into::into)
        }
        "check_run_source" => {
            let a: CheckRunSourceArgs = decode(args)?;
            let res = crate::commands::check_run_source(
                &ctx.route_owner,
                a.run,
                a.source_col,
                a.format_mode,
                a.project_accession,
            )
            .await?;
            DispatchOutcome::ok_ser(res).map_err(Into::into)
        }
        "fetch_hra_md5" => {
            #[derive(Deserialize)]
            struct Args {
                accession: String,
            }
            let a: Args = decode(args)?;
            let res = crate::commands::fetch_hra_md5(&ctx.route_owner, a.accession).await?;
            DispatchOutcome::ok_ser(res).map_err(Into::into)
        }
        "probe_source" => {
            #[derive(Deserialize)]
            struct Args {
                request: source_resolver::ProbeRequest,
            }
            let a: Args = decode(args)?;
            let res = crate::commands::probe_source(&ctx.route_owner, a.request).await?;
            DispatchOutcome::ok_ser(res).map_err(Into::into)
        }
        "read_guided_public_page" => {
            #[derive(Deserialize)]
            struct Args {
                url: String,
            }
            let a: Args = decode(args)?;
            let html = crate::guided_page::read_guided_public_page_core(a.url).await?;
            DispatchOutcome::ok(Value::String(html)).map_err(Into::into)
        }
        "measure_direct_speed" => {
            #[derive(Deserialize)]
            struct Args {
                target: crate::speedtest::Target,
            }
            let a: Args = decode(args)?;
            let sample =
                crate::speedtest::measure_direct_speed_core(&ctx.transfers, a.target).await?;
            DispatchOutcome::ok_ser(sample).map_err(Into::into)
        }

        // --- Transfers & Repair ---
        "submit_transfers" => {
            let a: SubmitTransfersArgs = decode(args)?;
            let roots = effective_browse_roots(ctx);
            for req in &a.requests {
                validate_submit_request_target(&roots, req, false)?;
            }
            let res =
                crate::commands::submit_transfers(&ctx.transfers, a.requests, a.repair_md5)
                    .await?;
            DispatchOutcome::ok_ser(res).map_err(Into::into)
        }
        "submit_official_download" => {
            #[derive(Deserialize)]
            struct Args {
                request: crate::commands::OfficialDownloadRequest,
            }
            let a: Args = decode(args)?;
            let roots = effective_browse_roots(ctx);
            validate_safe_file_name(&a.request.name)?;
            let fallback = crate::host::os_default_download_directory()
                .map(PathBuf::from)
                .or_else(|| Some(ctx.data_dir.join("downloads")));
            let resolved_dir = if let Some(custom_dir) = a
                .request
                .directory
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                PathBuf::from(custom_dir)
            } else if let Some(saved) = ctx
                .preferences
                .get()
                .ok()
                .and_then(|s| s.preferences.default_download_directory)
                .filter(|p| Path::new(p).is_dir())
            {
                PathBuf::from(saved)
            } else if let Some(ref fb) = fallback {
                fb.clone()
            } else {
                return Err(DispatchError::forbidden("无法定位允许的默认下载目录"));
            };
            validate_creatable_dir_within_roots(&roots, &resolved_dir)?;
            validate_optional_subfolder(&roots, &resolved_dir, a.request.folder.as_deref())?;
            let res = crate::commands::submit_official_download(
                fallback,
                &ctx.transfers,
                &ctx.preferences,
                a.request,
            )
            .await?;
            DispatchOutcome::ok_ser(res).map_err(Into::into)
        }
        "list_transfers" => {
            let res = crate::commands::list_transfers(&ctx.transfers).await?;
            DispatchOutcome::ok_ser(res).map_err(Into::into)
        }
        "list_transfer_snapshot" => {
            let res = crate::commands::list_transfer_snapshot(&ctx.transfers).await?;
            DispatchOutcome::ok_ser(res).map_err(Into::into)
        }
        "verify_transfer_md5" => {
            let a: VerifyMd5Args = decode(args)?;
            let res =
                crate::commands::verify_transfer_md5(&ctx.transfers, a.epoch, a.key, a.token)
                    .await?;
            DispatchOutcome::ok(Value::String(res.to_string())).map_err(Into::into)
        }
        "begin_history_md5" => {
            let tok = crate::commands::begin_history_md5();
            DispatchOutcome::ok(Value::String(tok)).map_err(Into::into)
        }
        "stop_history_md5" => {
            #[derive(Deserialize)]
            struct Args {
                token: String,
            }
            let a: Args = decode(args)?;
            crate::commands::stop_history_md5(a.token);
            DispatchOutcome::ok(Value::Null).map_err(Into::into)
        }
        "redownload_mismatch" => {
            let a: RedownloadArgs = decode(args)?;
            let res =
                crate::commands::redownload_mismatch(&ctx.transfers, a.epoch, a.key).await?;
            DispatchOutcome::ok_ser(res).map_err(Into::into)
        }
        "forget_transfer_history" => {
            let a: ForgetHistoryArgs = decode(args)?;
            crate::commands::forget_transfer_history(&ctx.transfers, a.epoch, a.keys).await?;
            DispatchOutcome::ok(Value::Null).map_err(Into::into)
        }
        "forget_transfer_history_and_files" => {
            let a: ForgetHistoryArgs = decode(args)?;
            let res = crate::commands::forget_transfer_history_and_files(
                &ctx.transfers,
                a.epoch,
                a.keys,
            )
            .await?;
            DispatchOutcome::ok_ser(res).map_err(Into::into)
        }
        "pause_transfer" => {
            #[derive(Deserialize)]
            struct Args {
                key: crate::transfers::TaskKeyDto,
            }
            let a: Args = decode(args)?;
            let res = crate::commands::pause_transfer(&ctx.transfers, a.key).await?;
            DispatchOutcome::ok_ser(res).map_err(Into::into)
        }
        "resume_transfer" => {
            #[derive(Deserialize)]
            struct Args {
                key: crate::transfers::TaskKeyDto,
            }
            let a: Args = decode(args)?;
            let res = crate::commands::resume_transfer(&ctx.transfers, a.key).await?;
            DispatchOutcome::ok_ser(res).map_err(Into::into)
        }
        "cancel_transfer" => {
            #[derive(Deserialize)]
            struct Args {
                key: crate::transfers::TaskKeyDto,
            }
            let a: Args = decode(args)?;
            let res = crate::commands::cancel_transfer(&ctx.transfers, a.key).await?;
            DispatchOutcome::ok_ser(res).map_err(Into::into)
        }
        "retry_transfer" => {
            #[derive(Deserialize)]
            struct Args {
                key: crate::transfers::TaskKeyDto,
            }
            let a: Args = decode(args)?;
            let res = crate::commands::retry_transfer(&ctx.transfers, a.key).await?;
            DispatchOutcome::ok_ser(res).map_err(Into::into)
        }
        "retry_transfer_persistence" => {
            crate::commands::retry_transfer_persistence(&ctx.transfers).await?;
            DispatchOutcome::ok(Value::Null).map_err(Into::into)
        }
        "authorize_transfer" => {
            let a: AuthorizeTransferArgs = decode(args)?;
            let roots = effective_browse_roots(ctx);
            validate_submit_request_target(&roots, &a.request, false)?;
            crate::commands::authorize_transfer(&ctx.transfers, a.key, a.request).await?;
            DispatchOutcome::ok(Value::Null).map_err(Into::into)
        }
        "reauthorize_transfer_source" => {
            #[derive(Deserialize)]
            struct Args {
                request: crate::commands::SourceAuthorizationRequest,
            }
            let a: Args = decode(args)?;
            crate::commands::reauthorize_transfer_source(&ctx.transfers, a.request).await?;
            DispatchOutcome::ok(Value::Null).map_err(Into::into)
        }
        "start_fastq_repair" => {
            #[derive(Deserialize)]
            struct Args {
                key: crate::transfers::TaskKeyDto,
            }
            let a: Args = decode(args)?;
            crate::fastq_repair::start_fastq_repair_core(
                &ctx.transfers,
                &ctx.fastq_repair,
                a.key,
            )
            .await?;
            DispatchOutcome::ok(Value::Null).map_err(Into::into)
        }
        "fastq_repair_status" => {
            let rep = crate::fastq_repair::fastq_repair_status_core(&ctx.fastq_repair);
            DispatchOutcome::ok_ser(rep).map_err(Into::into)
        }

        // --- External Engines & Plugins ---
        "external_tool_paths" => {
            let map = crate::external_engine::external_tool_paths_core(&ctx.data_dir)?;
            DispatchOutcome::ok_ser(map).map_err(Into::into)
        }
        "external_inspect_tools" => {
            let list = crate::external_engine::external_inspect_tools_core(
                ctx.data_dir.clone(),
                ctx.resource_dir.clone(),
            )
            .await?;
            DispatchOutcome::ok_ser(list).map_err(Into::into)
        }
        "external_engine_assignments" => {
            let map = crate::external_engine::external_engine_assignments_core(&ctx.data_dir)?;
            DispatchOutcome::ok_ser(map).map_err(Into::into)
        }
        "external_set_engine_assignment" => {
            let a: ExternalSetAssignmentArgs = decode(args)?;
            crate::external_engine::external_set_engine_assignment_core(
                &ctx.data_dir,
                a.slot,
                a.engine,
            )?;
            DispatchOutcome::ok(Value::Null).map_err(Into::into)
        }
        "external_direct" => {
            let a: ExternalDirectArgs = decode(args)?;
            let roots = effective_browse_roots(ctx);
            validate_submit_request_target(&roots, &a.request, false)?;
            let bytes = crate::external_engine::external_direct_core(
                &ctx.data_dir,
                ctx.resource_dir.as_deref(),
                &ctx.transfers,
                a.kind,
                a.request,
                a.proxy_url,
            )
            .await?;
            DispatchOutcome::ok(json!(bytes)).map_err(Into::into)
        }
        "external_stop" => {
            crate::external_engine::external_stop_core();
            DispatchOutcome::ok(Value::Null).map_err(Into::into)
        }
        "external_plugin_download_spec" => {
            #[derive(Deserialize)]
            struct Args {
                kind: String,
            }
            let a: Args = decode(args)?;
            let spec =
                crate::external_engine::external_plugin_download_spec_core(&ctx.data_dir, a.kind)
                    .await?;
            DispatchOutcome::ok_ser(spec).map_err(Into::into)
        }
        "external_install_downloaded_plugin" => {
            let a: ExternalInstallPluginArgs = decode(args)?;
            let roots = effective_browse_roots(ctx);
            let archive = Path::new(a.archive_path.trim());
            let parent = archive
                .parent()
                .ok_or_else(|| DispatchError::forbidden("插件压缩包路径无效"))?;
            validate_dir_within_roots(&roots, parent)?;
            let fname = archive
                .file_name()
                .and_then(|s| s.to_str())
                .ok_or_else(|| DispatchError::forbidden("插件文件名无效"))?;
            validate_safe_file_name(fname)?;
            let meta = std::fs::symlink_metadata(archive)
                .map_err(|_| DispatchError::forbidden("无法读取插件压缩包"))?;
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(DispatchError::forbidden("不允许安装符号链接或非普通文件插件包"));
            }
            let path = crate::external_engine::external_install_downloaded_plugin_core(
                ctx.data_dir.clone(),
                a.kind,
                a.archive_path,
            )
            .await?;
            DispatchOutcome::ok(Value::String(path)).map_err(Into::into)
        }
        "headless_authorize_tool" => {
            let a: HeadlessAuthorizeToolArgs = decode(args)?;
            let saved = crate::external_engine::authorize_tool_path(
                &ctx.data_dir,
                &a.kind,
                Path::new(a.path.trim()),
            )?;
            DispatchOutcome::ok(Value::String(saved)).map_err(Into::into)
        }

        // --- Diagnostics Logs ---
        "get_logs_list" => {
            let list = crate::diagnostics_log::get_logs_list_core().await?;
            DispatchOutcome::ok_ser(list).map_err(Into::into)
        }
        "read_log_content" => {
            #[derive(Deserialize)]
            struct Args {
                filename: String,
            }
            let a: Args = decode(args)?;
            let text = crate::diagnostics_log::read_log_content_core(a.filename).await?;
            DispatchOutcome::ok(Value::String(text)).map_err(Into::into)
        }
        "delete_log" => {
            #[derive(Deserialize)]
            struct Args {
                filename: String,
            }
            let a: Args = decode(args)?;
            let ok = crate::diagnostics_log::delete_log_core(a.filename).await?;
            DispatchOutcome::ok(Value::Bool(ok)).map_err(Into::into)
        }
        "upload_log_content" => {
            let a: UploadLogArgs = decode(args)?;
            let res = crate::diagnostics_log::upload_log_content_core(
                &ctx.session,
                a.filename,
                a.content,
            )
            .await?;
            DispatchOutcome::ok(res).map_err(Into::into)
        }

        // --- Cloud Download & Releases ---
        "cloud_download_action" => {
            #[derive(Deserialize)]
            struct Args {
                request: Value,
            }
            let a: Args = decode(args)?;
            let res =
                crate::cloud_download::cloud_download_action_core(&ctx.account, a.request).await?;
            DispatchOutcome::ok(res).map_err(Into::into)
        }
        "check_pro_release" => {
            let a: CheckProReleaseArgs = decode(args)?;
            let res = crate::account_portal::check_pro_release_core(
                &ctx.preferences,
                Some(ctx.events.as_ref()),
                a.silent,
                a.include_preview,
            )
            .await?;
            DispatchOutcome::ok(res).map_err(Into::into)
        }

        // --- External URL commands: preserve exact per-command validation + sideEffect.openUrl ---
        "open_external_url" => {
            #[derive(Deserialize)]
            struct Args {
                url: String,
            }
            let a: Args = decode(args)?;
            let safe = crate::commands::validate_public_http_url(&a.url)?;
            DispatchOutcome::open_url(safe, Value::Null).map_err(Into::into)
        }
        "open_account_portal" => {
            #[derive(Deserialize)]
            struct Args {
                #[allow(dead_code)]
                request: crate::account_portal::OpenRequest,
            }
            let _: Args = decode(args)?;
            DispatchOutcome::open_url(
                crate::account_portal::PORTAL_URL.to_string(),
                Value::Null,
            )
            .map_err(Into::into)
        }
        "open_cloud_workspace" => {
            #[derive(Deserialize)]
            struct Args {
                #[allow(dead_code)]
                request: crate::account_portal::OpenRequest,
            }
            let _: Args = decode(args)?;
            DispatchOutcome::open_url(
                crate::account_portal::CLOUD_URL.to_string(),
                Value::Null,
            )
            .map_err(Into::into)
        }
        "open_pro_downloads" => {
            #[derive(Deserialize)]
            struct Args {
                #[allow(dead_code)]
                request: crate::account_portal::OpenRequest,
            }
            let _: Args = decode(args)?;
            DispatchOutcome::open_url(
                crate::account_portal::DOWNLOAD_PAGE.to_string(),
                Value::Null,
            )
            .map_err(Into::into)
        }
        "open_order_cashier" => {
            let a: OpenOrderCashierArgs = decode(args)?;
            let url =
                crate::account_portal::resolve_order_cashier_url(&ctx.account, a.order_id).await?;
            DispatchOutcome::open_url(url, Value::Null).map_err(Into::into)
        }
        "open_cloud_external_url" => {
            #[derive(Deserialize)]
            struct Args {
                url: String,
            }
            let a: Args = decode(args)?;
            let live_token = {
                let guard = ctx.account.lock().await;
                guard.session_token().map(str::to_owned)
            };
            let safe = crate::cloud_download::validate_cloud_external_url(&a.url, live_token.as_deref())?;
            DispatchOutcome::open_url(safe, Value::Null).map_err(Into::into)
        }
        "external_open_download" => {
            #[derive(Deserialize)]
            struct Args {
                kind: String,
            }
            let a: Args = decode(args)?;
            let url = crate::external_engine::external_download_url(&a.kind)?.to_string();
            DispatchOutcome::open_url(url.clone(), Value::String(url)).map_err(Into::into)
        }

        // --- Safe Server Directory Picker (Revision 3 P1-4) ---
        "headless_list_dir" => {
            let a: HeadlessListDirArgs = decode(args)?;
            let val = list_allowed_dir(ctx, a.path)?;
            DispatchOutcome::ok(val).map_err(Into::into)
        }
        "headless_validate_dir" => {
            let a: HeadlessValidateDirArgs = decode(args)?;
            let trimmed = a.path.trim();
            if trimmed.is_empty() || trimmed.len() > 4096 || trimmed.contains('\0') {
                return Err(DispatchError::business("请输入有效的服务器绝对目录路径"));
            }
            let roots = effective_browse_roots(ctx);
            let (_, validated) = validate_dir_within_roots(&roots, Path::new(trimmed))?;
            DispatchOutcome::ok(Value::String(validated.display().to_string())).map_err(Into::into)
        }

        // --- Legacy Migration & Read-Only Status (no OS dialog) ---
        "get_legacy_preview_page" => {
            #[derive(Deserialize)]
            struct Args {
                request: crate::migration::PageRequest,
            }
            let a: Args = decode(args)?;
            let res = crate::commands::get_legacy_preview_page(&ctx.migration, a.request).await?;
            DispatchOutcome::ok_ser(res).map_err(Into::into)
        }
        "commit_legacy_import" => {
            #[derive(Deserialize)]
            struct Args {
                request: crate::migration::CommitRequest,
            }
            let a: Args = decode(args)?;
            let res = crate::commands::commit_legacy_import(&ctx.migration, a.request).await?;
            DispatchOutcome::ok_ser(res).map_err(Into::into)
        }
        "cancel_legacy_import" => {
            let a: CancelLegacyImportArgs = decode(args)?;
            crate::commands::cancel_legacy_import(&ctx.migration, a.preview_id).await?;
            DispatchOutcome::ok(Value::Null).map_err(Into::into)
        }
        "get_imported_history" => {
            #[derive(Deserialize)]
            struct Args {
                request: crate::migration::HistoryRequest,
            }
            let a: Args = decode(args)?;
            let res = crate::commands::get_imported_history(&ctx.migration, a.request).await?;
            DispatchOutcome::ok_ser(res).map_err(Into::into)
        }
        "confirm_legacy_compatibility_import" => {
            #[derive(Deserialize)]
            struct Args {
                request: crate::migration::CompatibilityCommitRequest,
            }
            let a: Args = decode(args)?;
            let res = crate::commands::confirm_legacy_compatibility_import(
                &ctx.migration,
                a.request,
            )
            .await?;
            DispatchOutcome::ok_ser(res).map_err(Into::into)
        }
        "commit_legacy_compatibility_import" => {
            #[derive(Deserialize)]
            struct Args {
                request: crate::migration::CompatibilityCommitRequest,
            }
            let a: Args = decode(args)?;
            let res = crate::commands::commit_legacy_compatibility_import(
                &ctx.migration,
                a.request,
            )
            .await?;
            DispatchOutcome::ok_ser(res).map_err(Into::into)
        }
        "get_compatibility_imported_history" => {
            #[derive(Deserialize)]
            struct Args {
                request: crate::migration::CompatibilityHistoryRequest,
            }
            let a: Args = decode(args)?;
            let res = crate::commands::get_compatibility_imported_history(
                &ctx.migration,
                a.request,
            )
            .await?;
            DispatchOutcome::ok_ser(res).map_err(Into::into)
        }
        "get_legacy_compatibility_commit_status" => {
            #[derive(Deserialize)]
            struct Args {
                request: crate::migration::CommitStatusRequest,
            }
            let a: Args = decode(args)?;
            let res = crate::commands::get_legacy_compatibility_commit_status(
                &ctx.migration,
                a.request,
            )
            .await?;
            DispatchOutcome::ok_ser(res).map_err(Into::into)
        }
        "legacy_aria2_status" => {
            let status = crate::legacy_aria2::legacy_aria2_status_core(&ctx.legacy_aria2);
            DispatchOutcome::ok_ser(status).map_err(Into::into)
        }
        "cancel_legacy_aria2" => {
            #[derive(Deserialize)]
            struct Args {
                id: String,
            }
            let a: Args = decode(args)?;
            crate::legacy_aria2::cancel_legacy_aria2_core(&ctx.legacy_aria2, a.id)?;
            DispatchOutcome::ok(Value::Null).map_err(Into::into)
        }
        "start_legacy_aria2" => {
            #[derive(Deserialize)]
            struct Args {
                request: crate::legacy_aria2::Start,
            }
            let a: Args = decode(args)?;
            let id = crate::legacy_aria2::start_legacy_aria2_core(&ctx.legacy_aria2, a.request)?;
            DispatchOutcome::ok(Value::String(id)).map_err(Into::into)
        }

        // --- Explicit Headless Responses for Desktop-Only Commands ---
        "open_transfer_directory" => {
            #[derive(Deserialize)]
            struct Args {
                key: crate::transfers::TaskKeyDto,
                epoch: String,
            }
            let a: Args = decode(args)?;
            let dir =
                crate::commands::resolve_transfer_directory(&ctx.transfers, a.key, a.epoch)
                    .await?;
            Err(DispatchError::business(format!(
                "服务器保存目录：{}（Linux 网页端无本地文件管理器，请通过 SSH 查看）",
                dir.display()
            )))
        }
        "open_directory_path" => {
            #[derive(Deserialize)]
            struct Args {
                path: String,
            }
            let a: Args = decode(args)?;
            Err(DispatchError::business(format!(
                "服务器目录：{}（Linux 网页端无本地文件管理器，请通过 SSH 查看）",
                a.path.trim()
            )))
        }
        "prepare_pro_release" | "install_pro_release" => Err(DispatchError::business(
            "Linux 端请直接下载最新 .deb 安装包并在原安装目录执行 dpkg-deb -x 覆盖解包升级（历史记录与已下载文件会自动保留）",
        )),
        "launch_extraction_browser" => DispatchOutcome::ok(json!({
            "installed": false,
            "message": "内置图形浏览器插件仅支持 Windows / macOS 桌面端；Linux 服务器端请直接使用综合查询或粘贴链接下载"
        }))
        .map_err(Into::into),
        "choose_download_directory"
        | "external_choose_tool"
        | "choose_legacy_settings"
        | "choose_legacy_aria2"
        | "choose_legacy_import_preview"
        | "choose_legacy_compatibility_preview"
        | "choose_legacy_compatibility_commit_preview" => Err(DispatchError::business(
            "Linux 无头网页端不支持桌面系统文件弹窗；请使用网页内路径选择器或直接输入路径",
        )),
        "linux_web_status" => DispatchOutcome::ok(json!({
            "connected": false,
            "message": "当前已运行在 Linux 网页服务端"
        }))
        .map_err(Into::into),
        "linux_web_scan" | "linux_web_connect" | "linux_web_disconnect" | "linux_web_open" => {
            Err(DispatchError::business(
                "SSH 隧道管理插件仅用于 Windows / macOS 桌面客户端连接远程 Linux 服务器",
            ))
        }
        _ => Err(DispatchError::bad_request(format!("未知命令：{command}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_dir_rejects_outside_root_dot_dirs_and_symlinks() {
        let tmp = std::env::temp_dir().join(format!("biodl-dir-test-{}", uuid::Uuid::new_v4()));
        let allowed = tmp.join("allowed");
        let sub = allowed.join("sub");
        let hidden = allowed.join(".ssh");
        let outside = tmp.join("outside");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::create_dir_all(&hidden).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        let canon_allowed = std::fs::canonicalize(&allowed).unwrap();
        let canon_sub = std::fs::canonicalize(&sub).unwrap();
        let canon_hidden = std::fs::canonicalize(&hidden).unwrap();
        let canon_outside = std::fs::canonicalize(&outside).unwrap();
        let roots = vec![canon_allowed.clone()];

        assert!(validate_dir_within_roots(&roots, &canon_allowed).is_ok());
        assert!(validate_dir_within_roots(&roots, &canon_sub).is_ok());
        assert_eq!(
            validate_dir_within_roots(&roots, &canon_outside).unwrap_err().status,
            403
        );
        assert_eq!(
            validate_dir_within_roots(&roots, &canon_hidden).unwrap_err().status,
            403
        );
        assert_eq!(
            validate_dir_within_roots(&roots, Path::new("relative/path")).unwrap_err().status,
            403
        );
        #[cfg(unix)]
        {
            let link = canon_allowed.join("escape_link");
            std::os::unix::fs::symlink(&canon_outside, &link).unwrap();
            assert_eq!(
                validate_dir_within_roots(&roots, &link).unwrap_err().status,
                403
            );
            assert_eq!(
                validate_creatable_dir_within_roots(&roots, &link.join("nested"))
                    .unwrap_err()
                    .status,
                403
            );
        }
        // Creatable non-existent subdir inside allowed root is permitted, but dot-prefixed is denied.
        assert!(validate_creatable_dir_within_roots(&roots, &canon_allowed.join("new_sub/deep")).is_ok());
        assert_eq!(
            validate_creatable_dir_within_roots(&roots, &canon_allowed.join(".hidden_new"))
                .unwrap_err()
                .status,
            403
        );
        assert_eq!(validate_safe_file_name(".bashrc").unwrap_err().status, 403);
        assert_eq!(validate_safe_file_name("../evil").unwrap_err().status, 403);
        assert!(validate_safe_file_name("md5sum.txt").is_ok());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn every_ui_invoked_command_is_registered_in_headless_dispatcher() {
        let src = include_str!("headless_dispatch.rs");
        let ui_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../ui");
        let mut missing = Vec::new();
        for entry in std::fs::read_dir(&ui_dir).unwrap().flatten() {
            let p = entry.path();
            let ext = p.extension().and_then(|e| e.to_str()).unwrap_or("");
            if ext != "js" && ext != "mjs" {
                continue;
            }
            let text = std::fs::read_to_string(&p).unwrap_or_default();
            let mut rest = text.as_str();
            while let Some(idx) = rest.find("invoke('") {
                rest = &rest[idx + 8..];
                if let Some(end) = rest.find('\'') {
                    let cmd = &rest[..end];
                    if cmd.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
                        && !cmd.is_empty()
                    {
                        let needle = format!("\"{cmd}\"");
                        if !src.contains(&needle) && !missing.contains(&cmd.to_string()) {
                            missing.push(cmd.to_string());
                        }
                    }
                }
            }
        }
        assert!(
            missing.is_empty(),
            "UI commands missing from headless_dispatch.rs: {missing:?}"
        );
    }
}
