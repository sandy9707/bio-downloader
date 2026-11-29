//! Display-only legacy partitions. Execution roots and raw bytes stay in the host.
//! Only the user-selected root is echoed as inert display text.
use legacy_import::{
    self as legacy, DestinationRoot, DisplayPolicy, ExplicitSource, ImportPreview,
};
use serde::{Deserialize, Serialize};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
    time::{Duration, Instant},
};

const TTL: Duration = Duration::from_secs(900);
const BUSY: &str = "导入操作正在处理，请等待完成；尚未取消";
const STALE: &str = "预览已取消、过期或被替换，请重新选择旧目录";
pub const WINDOWS_BLOCK: &str =
    "Windows 仅支持预览；提交需后续程序 ACL 验证和用户权限证明，本阶段禁用";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChooseRequest {
    pub policy: DisplayPolicy,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PageRequest {
    pub preview_id: String,
    pub offset: usize,
    pub limit: usize,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HistoryRequest {
    pub partition_index: usize,
    pub expected_import_id: Option<String>,
    pub offset: usize,
    pub limit: usize,
    pub show_local_labels: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommitRequest {
    pub preview_id: String,
    pub plan_digest: String,
    pub acknowledge_history_only: bool,
    pub acknowledge_no_auto_resume: bool,
    pub acknowledge_relogin: bool,
    pub acknowledge_settings_display_only: bool,
    pub source_application_stopped: bool,
    pub ack_local_labels: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    pub projection_schema: u32,
    pub display_policy: DisplayPolicy,
    pub original_text_categories: Vec<String>,
    pub omitted_categories: Vec<String>,
    pub settings: legacy::SafeSettings,
    pub rows: Vec<legacy::DisplayRecord>,
    pub total_rows: usize,
    pub offset: usize,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewDto {
    pub preview_id: String,
    pub plan_digest: String,
    pub expires_in_seconds: u64,
    pub source_root_display: String,
    pub page: Page,
    pub commit_supported: bool,
    pub commit_disabled_reason: Option<&'static str>,
    pub directory_durability_not_guaranteed: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryDto {
    pub namespace: &'static str,
    pub import_id: Option<String>,
    pub partition_count: usize,
    pub partition_index: usize,
    pub page: Option<Page>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    pub import_id: String,
    pub history_records: usize,
    pub already_imported: bool,
}
pub const COMPATIBILITY_PREVIEW_ONLY: &str = "有限兼容模式仅预览，不支持保存";
#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CompatibilityMode {
    PersistedEngineEnvelopeV1,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompatibilityChooseRequest {
    pub policy: DisplayPolicy,
    pub compatibility_mode: CompatibilityMode,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompatibilityPreviewDto {
    pub preview_kind: &'static str,
    pub preview_id: String,
    pub plan_digest: String,
    pub expires_in_seconds: u64,
    pub source_root_display: String,
    pub page: Page,
    pub compatibility_mode: CompatibilityMode,
    pub warnings: Vec<legacy::SettingsWarning>,
    pub commit_supported: bool,
    pub commit_disabled_reason: &'static str,
}
enum ActivePlan {
    Strict(ImportPreview),
    CompatibilityPreviewOnly(legacy::CompatibilityPreview),
    #[cfg(feature = "experimental-compatibility-migration")]
    CompatibilityCommit {
        plan: legacy::CompatibilityPreview,
        confirmed: Option<Box<legacy::ConfirmedCompatibilityPlan>>,
        confirmed_request: Option<CompatibilityCommitRequest>,
    },
}
impl ActivePlan {
    fn projection(&self) -> &legacy::SafeProjection {
        match self {
            Self::Strict(plan) => plan.projection(),
            Self::CompatibilityPreviewOnly(plan) => plan.projection(),
            #[cfg(feature = "experimental-compatibility-migration")]
            Self::CompatibilityCommit { plan, .. } => plan.projection(),
        }
    }
}
struct Active {
    id: String,
    created: Instant,
    source: ExplicitSource,
    plan: ActivePlan,
}
#[derive(Default)]
struct State {
    selection: u64,
    active: Option<Active>,
    terminal_outcomes: std::collections::BTreeMap<String, CommitOutcomeDto>,
}
pub struct MigrationService {
    destination: DestinationRoot,
    state: Mutex<State>,
}
fn failure(error: legacy::ImportError) -> String {
    // Fixed categories only: no Debug of plans, projections, paths or source bytes.
    match error {
        legacy::ImportError::UnsupportedSchema => "旧数据或导入分区版本不支持；原文件保留",
        legacy::ImportError::UnsafePath => "目录不安全、重叠或包含链接，请选择独立旧目录",
        legacy::ImportError::SourceChanged => "旧数据在预览后改变，请退出旧应用并重新预览",
        legacy::ImportError::ConfirmationMismatch => "逐项确认或计划摘要不匹配",
        legacy::ImportError::UnsupportedPlatform => "当前平台不支持提交导入",
        legacy::ImportError::Io => "导入读取或保存失败；原文件和预览保留，可检查后重试",
        _ => "旧数据或导入分区格式无效、冲突或超限；原文件保留",
    }
    .into()
}
fn page(
    p: &legacy::SafeProjection,
    offset: usize,
    limit: usize,
    labels: bool,
) -> Result<Page, String> {
    if !(1..=50).contains(&limit) || offset > p.records.len() {
        return Err("分页范围无效（每页最多50项）".into());
    }
    let mut rows: Vec<_> = p.records.iter().skip(offset).take(limit).cloned().collect();
    let mut settings = p.settings.clone();
    if !labels {
        for row in &mut rows {
            row.name = "旧版历史记录（脱敏）".into();
            row.source_name = "旧来源（省略）".into();
            row.destination_display = "旧目标（省略）".into();
            row.local_labels = Default::default();
            row.file_obj_labels = Default::default();
        }
        settings.default_directory_display = None;
        settings.default_directory_omitted = true;
    }
    Ok(Page {
        projection_schema: p.projection_schema,
        display_policy: p.display_policy,
        original_text_categories: p.original_text_categories.clone(),
        omitted_categories: p.omitted_categories.clone(),
        settings,
        rows,
        total_rows: p.records.len(),
        offset,
    })
}
impl MigrationService {
    pub fn new(directory: &Path) -> Self {
        Self {
            destination: DestinationRoot::new(directory.to_path_buf()),
            state: Mutex::new(State::default()),
        }
    }
    fn lock(&self) -> Result<MutexGuard<'_, State>, String> {
        self.state.try_lock().map_err(|_| BUSY.to_string())
    }
    fn expire(state: &mut State) {
        if state
            .active
            .as_ref()
            .is_some_and(|a| a.created.elapsed() >= TTL)
        {
            state.active = None;
        }
    }
    pub fn start_expiry(service: &Arc<Self>) {
        let weak = Arc::downgrade(service);
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(5)).await;
                let Some(service) = weak.upgrade() else {
                    break;
                };
                if let Ok(mut state) = service.lock() {
                    Self::expire(&mut state);
                };
            }
        });
    }
    pub fn begin_selection(&self) -> Result<u64, String> {
        let mut state = self.lock()?;
        state.selection = state
            .selection
            .checked_add(1)
            .ok_or("选择次数超限，请重启应用")?;
        state.active = None;
        Ok(state.selection)
    }
    pub fn finish_selection(
        &self,
        nonce: u64,
        path: Option<PathBuf>,
        policy: DisplayPolicy,
    ) -> Result<Option<PreviewDto>, String> {
        let mut state = self.lock()?;
        if state.selection != nonce {
            return Err(STALE.into());
        }
        let Some(path) = path else {
            return Ok(None);
        };
        let source = ExplicitSource::new(path.clone());
        let plan = legacy::preview_import_with_policy(
            &source,
            &self.destination,
            legacy::Limits::default(),
            policy,
        )
        .map_err(failure)?;
        let id = uuid::Uuid::new_v4().to_string();
        let dto = PreviewDto {
            preview_id: id.clone(),
            plan_digest: plan.plan_digest(),
            expires_in_seconds: TTL.as_secs(),
            source_root_display: path.to_str().ok_or("旧目录无法显示")?.into(),
            page: page(
                plan.projection(),
                0,
                50,
                policy == DisplayPolicy::LocalHistoryLabels,
            )?,
            commit_supported: cfg!(any(target_os = "macos", target_os = "linux")),
            commit_disabled_reason: if cfg!(windows) {
                Some(WINDOWS_BLOCK)
            } else if cfg!(any(target_os = "macos", target_os = "linux")) {
                None
            } else {
                Some("当前平台仅支持预览")
            },
            directory_durability_not_guaranteed: plan.directory_durability_not_guaranteed(),
        };
        state.active = Some(Active {
            id,
            created: Instant::now(),
            source,
            plan: ActivePlan::Strict(plan),
        });
        Ok(Some(dto))
    }
    pub fn finish_compatibility_selection(
        &self,
        nonce: u64,
        path: Option<PathBuf>,
        request: CompatibilityChooseRequest,
    ) -> Result<Option<CompatibilityPreviewDto>, String> {
        let mut state = self.lock()?;
        if state.selection != nonce {
            return Err(STALE.into());
        }
        let Some(path) = path else { return Ok(None) };
        let source = ExplicitSource::new(path.clone());
        let compatibility = match request.compatibility_mode {
            CompatibilityMode::PersistedEngineEnvelopeV1 => {
                legacy::SettingsCompatibility::PersistedEngineEnvelopeV1
            }
        };
        let plan = legacy::preview_compatibility_from_files(
            &source,
            &self.destination,
            legacy::Limits::default(),
            request.policy,
            compatibility,
        )
        .map_err(failure)?;
        let id = uuid::Uuid::new_v4().to_string();
        let dto = CompatibilityPreviewDto {
            preview_kind: "compatibility_preview_only",
            preview_id: id.clone(),
            plan_digest: plan.plan_digest().into(),
            expires_in_seconds: TTL.as_secs(),
            source_root_display: path.to_str().ok_or("旧目录无法显示")?.into(),
            page: page(
                plan.projection(),
                0,
                50,
                request.policy == DisplayPolicy::LocalHistoryLabels,
            )?,
            compatibility_mode: request.compatibility_mode,
            warnings: plan.warnings().to_vec(),
            commit_supported: false,
            commit_disabled_reason: COMPATIBILITY_PREVIEW_ONLY,
        };
        state.active = Some(Active {
            id,
            created: Instant::now(),
            source,
            plan: ActivePlan::CompatibilityPreviewOnly(plan),
        });
        Ok(Some(dto))
    }
    pub fn preview_page(&self, request: PageRequest) -> Result<Page, String> {
        let mut state = self.lock()?;
        Self::expire(&mut state);
        let a = state
            .active
            .as_ref()
            .filter(|a| a.id == request.preview_id)
            .ok_or(STALE)?;
        page(
            a.plan.projection(),
            request.offset,
            request.limit,
            a.plan.projection().display_policy == DisplayPolicy::LocalHistoryLabels,
        )
    }
    pub fn cancel(&self, id: &str) -> Result<(), String> {
        let mut state = self.lock()?;
        Self::expire(&mut state);
        if state.terminal_outcomes.contains_key(id) {
            return Err(CONSUMED.into());
        }
        if !state.active.as_ref().is_some_and(|a| a.id == id) {
            return Err(STALE.into());
        }
        state.active = None;
        Ok(())
    }
    pub fn commit(&self, r: CommitRequest) -> Result<Receipt, String> {
        let mut state = self.lock()?;
        Self::expire(&mut state);
        let a = state
            .active
            .as_ref()
            .filter(|a| a.id == r.preview_id)
            .ok_or(STALE)?;
        let plan = match &a.plan {
            ActivePlan::Strict(plan) => plan,
            ActivePlan::CompatibilityPreviewOnly(_) => {
                return Err(COMPATIBILITY_PREVIEW_ONLY.into())
            }
            #[cfg(feature = "experimental-compatibility-migration")]
            ActivePlan::CompatibilityCommit { .. } => {
                return Err("请使用兼容计划确认与保存入口".into())
            }
        };
        if cfg!(windows) {
            return Err(WINDOWS_BLOCK.into());
        }
        let receipt = legacy::commit_copy_only(
            plan,
            legacy::ExplicitConfirmation {
                plan_digest: r.plan_digest,
                acknowledge_history_only: r.acknowledge_history_only,
                acknowledge_no_auto_resume: r.acknowledge_no_auto_resume,
                acknowledge_relogin: r.acknowledge_relogin,
                acknowledge_settings_display_only: r.acknowledge_settings_display_only,
                source_application_stopped: r.source_application_stopped,
                ack_local_labels: r.ack_local_labels,
                ack_windows_directory_durability: false,
            },
            &a.source,
            &self.destination,
        )
        .map_err(failure)?;
        state.active = None;
        Ok(Receipt {
            import_id: receipt.import_id,
            history_records: receipt.history_records,
            already_imported: receipt.already_imported,
        })
    }
    pub fn history(&self, r: HistoryRequest) -> Result<HistoryDto, String> {
        if !(1..=50).contains(&r.limit) {
            return Err("每页最多50项".into());
        }
        let _state = self.lock()?;
        let partitions =
            legacy::list_imported_history_identified(&self.destination).map_err(failure)?;
        let identity = partitions
            .get(r.partition_index)
            .map(|p| p.import_id().to_string());
        if r.expected_import_id.is_some() && r.expected_import_id != identity {
            return Err("历史身份已改变，请重新读取".into());
        }
        let selected = if partitions.is_empty() && r.partition_index == 0 && r.offset == 0 {
            None
        } else {
            Some(page(
                partitions
                    .get(r.partition_index)
                    .ok_or("历史分区不存在")?
                    .projection(),
                r.offset,
                r.limit,
                r.show_local_labels,
            )?)
        };
        Ok(HistoryDto {
            namespace: "strict",
            import_id: identity,
            partition_count: partitions.len(),
            partition_index: r.partition_index,
            page: selected,
        })
    }
}

const CONSUMED: &str = "already_consumed：提交已结束，不能撤回；请查询本次结果";
const UNSUPPORTED: &str = "有限兼容保存与历史读取不可用";
const TERMINAL_LIMIT: usize = 128;
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationCapabilities {
    contract_version: u8,
    compatibility_commit: bool,
    compatibility_history_read: bool,
    compatibility_commit_disabled_reason: Option<&'static str>,
}
fn capability_policy(feature: bool, supported: bool, validation: bool) -> MigrationCapabilities {
    let reason = if validation {
        Some("validation_host")
    } else if !feature {
        Some("feature_disabled")
    } else if !supported {
        Some("platform_unsupported")
    } else {
        None
    };
    MigrationCapabilities {
        contract_version: 1,
        compatibility_commit: reason.is_none(),
        compatibility_history_read: reason.is_none(),
        compatibility_commit_disabled_reason: reason,
    }
}
pub fn migration_capabilities() -> MigrationCapabilities {
    capability_policy(
        cfg!(feature = "experimental-compatibility-migration"),
        cfg!(any(target_os = "macos", target_os = "linux")),
        cfg!(feature = "native-ui-validation"),
    )
}
fn compatibility_gate() -> Result<(), String> {
    if migration_capabilities().compatibility_commit {
        Ok(())
    } else {
        Err(UNSUPPORTED.into())
    }
}
#[derive(Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
pub enum CommitPreviewMode {
    #[serde(rename = "compatibility_commit_v1")]
    CompatibilityCommitV1,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompatibilityCommitChooseRequest {
    pub policy: DisplayPolicy,
    pub compatibility_mode: CompatibilityMode,
    pub preview_mode: CommitPreviewMode,
}
#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompatibilityCommitRequest {
    pub preview_id: String,
    pub plan_digest: String,
    pub preview_mode: CommitPreviewMode,
    pub acknowledge_history_only: bool,
    pub acknowledge_no_auto_resume: bool,
    pub acknowledge_relogin: bool,
    pub acknowledge_settings_display_only: bool,
    pub source_application_stopped: bool,
    pub acknowledge_engine_settings_not_migrated: bool,
    pub ack_local_labels: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitPreviewDto {
    pub preview_kind: &'static str,
    pub preview_mode: CommitPreviewMode,
    pub preview_id: String,
    pub plan_digest: String,
    pub expires_in_seconds: u64,
    pub source_root_display: String,
    pub page: Page,
    pub compatibility_mode: CompatibilityMode,
    pub warnings: Vec<legacy::SettingsWarning>,
    pub commit_supported: bool,
    pub commit_disabled_reason: Option<&'static str>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmationDto {
    preview_id: String,
    plan_digest: String,
    preview_mode: CommitPreviewMode,
    status: &'static str,
}
#[derive(Clone, Serialize)]
#[serde(
    tag = "status",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
// The wire contract remains registered when its producer is compiled out.
#[cfg_attr(
    not(feature = "experimental-compatibility-migration"),
    allow(dead_code)
)]
pub enum CommitOutcomeDto {
    Published {
        import_id: String,
        durability: &'static str,
        already_imported: bool,
    },
    PublishedDurabilityUnconfirmed {
        import_id: String,
        durability: &'static str,
    },
    NotPublished {
        error_code: &'static str,
    },
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommitStatusRequest {
    pub preview_id: String,
}
#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum CommitStatusDto {
    #[cfg(feature = "experimental-compatibility-migration")]
    Pending,
    Terminal {
        outcome: CommitOutcomeDto,
    },
    Unknown,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompatibilityHistoryRequest {
    pub import_id: Option<String>,
    pub offset: usize,
    pub limit: usize,
    pub show_local_labels: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompatibilityHistoryDto {
    namespace: &'static str,
    partition_count: usize,
    partition_index: usize,
    import_id: Option<String>,
    previous_import_id: Option<String>,
    next_import_id: Option<String>,
    page: Option<Page>,
    warnings: Vec<legacy::SettingsWarning>,
    durability: &'static str,
}
#[cfg(feature = "experimental-compatibility-migration")]
fn acknowledgements(r: &CompatibilityCommitRequest) -> legacy::CompatibilityAcknowledgements {
    legacy::CompatibilityAcknowledgements {
        plan_digest: r.plan_digest.clone(),
        acknowledge_history_only: r.acknowledge_history_only,
        acknowledge_no_auto_resume: r.acknowledge_no_auto_resume,
        acknowledge_relogin: r.acknowledge_relogin,
        acknowledge_settings_display_only: r.acknowledge_settings_display_only,
        source_application_stopped: r.source_application_stopped,
        acknowledge_engine_settings_not_migrated: r.acknowledge_engine_settings_not_migrated,
        ack_local_labels: r.ack_local_labels,
    }
}
// This reducer is used by the real writer path; tests inject outcomes only here.
#[cfg(feature = "experimental-compatibility-migration")]
fn consume_outcome(
    state: &mut State,
    id: String,
    result: Result<legacy::CompatibilityImportReceipt, legacy::CompatibilityCommitError>,
) -> CommitOutcomeDto {
    let outcome = match result {
        Ok(receipt) => match receipt.publication_outcome {
            legacy::CompatibilityPublicationOutcome::DirectorySyncCompleted => {
                CommitOutcomeDto::Published {
                    import_id: receipt.import_id,
                    durability: "directory_sync_completed",
                    already_imported: receipt.already_imported,
                }
            }
        },
        Err(legacy::CompatibilityCommitError::PublishedDurabilityUnconfirmed { import_id }) => {
            CommitOutcomeDto::PublishedDurabilityUnconfirmed {
                import_id,
                durability: "unconfirmed",
            }
        }
        Err(legacy::CompatibilityCommitError::NotPublished(_)) => CommitOutcomeDto::NotPublished {
            error_code: "not_published",
        },
    };
    state.active = None;
    state.terminal_outcomes.insert(id, outcome.clone());
    outcome
}
impl MigrationService {
    pub fn begin_compatibility_commit_selection(&self) -> Result<u64, String> {
        compatibility_gate()?;
        let mut state = self.lock()?;
        if state.terminal_outcomes.len() >= TERMINAL_LIMIT {
            return Err("本进程提交记录已满，请重启后先读取历史".into());
        }
        state.selection = state
            .selection
            .checked_add(1)
            .ok_or("选择次数超限，请重启应用")?;
        state.active = None;
        Ok(state.selection)
    }
    pub fn finish_compatibility_commit_selection(
        &self,
        nonce: u64,
        path: Option<PathBuf>,
        request: CompatibilityCommitChooseRequest,
    ) -> Result<Option<CommitPreviewDto>, String> {
        compatibility_gate()?;
        #[cfg(not(feature = "experimental-compatibility-migration"))]
        {
            let _ = (
                nonce,
                path,
                request.policy,
                request.compatibility_mode,
                request.preview_mode,
            );
            Err(UNSUPPORTED.into())
        }
        #[cfg(feature = "experimental-compatibility-migration")]
        {
            let mut state = self.lock()?;
            if state.selection != nonce {
                return Err(STALE.into());
            }
            if state.terminal_outcomes.len() >= TERMINAL_LIMIT {
                return Err("本进程提交记录已满，请重启后先读取历史".into());
            }
            let Some(path) = path else { return Ok(None) };
            let source = ExplicitSource::new(path.clone());
            let compatibility = match request.compatibility_mode {
                CompatibilityMode::PersistedEngineEnvelopeV1 => {
                    legacy::SettingsCompatibility::PersistedEngineEnvelopeV1
                }
            };
            let plan = legacy::preview_compatibility_from_files(
                &source,
                &self.destination,
                legacy::Limits::default(),
                request.policy,
                compatibility,
            )
            .map_err(failure)?;
            let id = uuid::Uuid::new_v4().to_string();
            let dto = CommitPreviewDto {
                preview_kind: "compatibility_commit_capable",
                preview_mode: request.preview_mode,
                preview_id: id.clone(),
                plan_digest: plan.plan_digest().into(),
                expires_in_seconds: TTL.as_secs(),
                source_root_display: path.to_str().ok_or("旧目录无法显示")?.into(),
                page: page(
                    plan.projection(),
                    0,
                    50,
                    request.policy == DisplayPolicy::LocalHistoryLabels,
                )?,
                compatibility_mode: request.compatibility_mode,
                warnings: plan.warnings().to_vec(),
                commit_supported: true,
                commit_disabled_reason: None,
            };
            state.active = Some(Active {
                id,
                created: Instant::now(),
                source,
                plan: ActivePlan::CompatibilityCommit {
                    plan,
                    confirmed: None,
                    confirmed_request: None,
                },
            });
            Ok(Some(dto))
        }
    }
    pub fn confirm_compatibility(
        &self,
        r: CompatibilityCommitRequest,
    ) -> Result<ConfirmationDto, String> {
        compatibility_gate()?;
        #[cfg(not(feature = "experimental-compatibility-migration"))]
        {
            let _ = r;
            Err(UNSUPPORTED.into())
        }
        #[cfg(feature = "experimental-compatibility-migration")]
        {
            let mut state = self.lock()?;
            Self::expire(&mut state);
            if state.terminal_outcomes.contains_key(&r.preview_id) {
                return Err(CONSUMED.into());
            }
            let a = state
                .active
                .as_mut()
                .filter(|a| a.id == r.preview_id)
                .ok_or(STALE)?;
            match &mut a.plan {
                ActivePlan::Strict(_) | ActivePlan::CompatibilityPreviewOnly(_) => {
                    Err("预览类型不支持兼容提交".into())
                }
                ActivePlan::CompatibilityCommit {
                    plan,
                    confirmed,
                    confirmed_request,
                } => {
                    *confirmed = None;
                    *confirmed_request = None;
                    let c = legacy::confirm_compatibility_plan(plan, acknowledgements(&r))
                        .map_err(|_| "逐项确认或计划摘要不匹配".to_string())?;
                    *confirmed = Some(Box::new(c));
                    *confirmed_request = Some(r.clone());
                    Ok(ConfirmationDto {
                        preview_id: r.preview_id,
                        plan_digest: r.plan_digest,
                        preview_mode: r.preview_mode,
                        status: "confirmed",
                    })
                }
            }
        }
    }
    pub fn commit_compatibility(
        &self,
        r: CompatibilityCommitRequest,
    ) -> Result<CommitOutcomeDto, String> {
        compatibility_gate()?;
        #[cfg(not(feature = "experimental-compatibility-migration"))]
        {
            let _ = r;
            Err(UNSUPPORTED.into())
        }
        #[cfg(feature = "experimental-compatibility-migration")]
        {
            let mut state = self.lock()?;
            Self::expire(&mut state);
            if state.terminal_outcomes.contains_key(&r.preview_id) {
                return Err(CONSUMED.into());
            }
            let a = state
                .active
                .as_ref()
                .filter(|a| a.id == r.preview_id)
                .ok_or(STALE)?;
            let result = match &a.plan {
                ActivePlan::Strict(_) | ActivePlan::CompatibilityPreviewOnly(_) => {
                    return Err("预览类型不支持兼容提交".into())
                }
                ActivePlan::CompatibilityCommit {
                    plan,
                    confirmed,
                    confirmed_request,
                } => {
                    if confirmed_request.as_ref() != Some(&r) {
                        return Err("请重新逐项确认此兼容计划".into());
                    }
                    let c = confirmed.as_ref().ok_or("尚未确认此兼容计划")?;
                    legacy::commit_compatibility_copy_only(
                        c,
                        &a.source,
                        &self.destination,
                        legacy::CompatibilityCommitOptions {
                            limits: plan.limits(),
                            display: plan.display_policy(),
                            compatibility: plan.settings_compatibility(),
                        },
                    )
                }
            };
            Ok(consume_outcome(&mut state, r.preview_id, result))
        }
    }
    pub fn compatibility_status(&self, r: CommitStatusRequest) -> Result<CommitStatusDto, String> {
        compatibility_gate()?;
        let mut state = self.lock()?;
        Self::expire(&mut state);
        if let Some(outcome) = state.terminal_outcomes.get(&r.preview_id) {
            return Ok(CommitStatusDto::Terminal {
                outcome: outcome.clone(),
            });
        }
        #[cfg(feature = "experimental-compatibility-migration")]
        if let Some(a) = state.active.as_ref().filter(|a| a.id == r.preview_id) {
            return Ok(match &a.plan {
                ActivePlan::Strict(_) | ActivePlan::CompatibilityPreviewOnly(_) => {
                    CommitStatusDto::Unknown
                }
                ActivePlan::CompatibilityCommit { .. } => CommitStatusDto::Pending,
            });
        }
        Ok(CommitStatusDto::Unknown)
    }
    pub fn compatibility_history(
        &self,
        r: CompatibilityHistoryRequest,
    ) -> Result<CompatibilityHistoryDto, String> {
        compatibility_gate()?;
        if !(1..=50).contains(&r.limit)
            || r.import_id.as_ref().is_some_and(|s| {
                s.len() != 64
                    || !s
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            })
        {
            return Err("兼容历史请求无效".into());
        }
        #[cfg(not(feature = "experimental-compatibility-migration"))]
        {
            let _ = (r.offset, r.show_local_labels);
            Err(UNSUPPORTED.into())
        }
        #[cfg(feature = "experimental-compatibility-migration")]
        {
            let _state = self.lock()?;
            let partitions = legacy::list_compatibility_imported_history(&self.destination)
                .map_err(|_| "兼容历史读取失败；不是空历史".to_string())?;
            let index = match r.import_id {
                Some(id) => partitions
                    .iter()
                    .position(|p| p.import_id() == id)
                    .ok_or("兼容历史身份不存在")?,
                None => 0,
            };
            let selected = partitions.get(index);
            if selected.is_none() && r.offset != 0 {
                return Err("分页范围无效".into());
            }
            Ok(CompatibilityHistoryDto {
                namespace: "compatibility",
                partition_count: partitions.len(),
                partition_index: index,
                import_id: selected.map(|s| s.import_id().into()),
                previous_import_id: index
                    .checked_sub(1)
                    .and_then(|i| partitions.get(i))
                    .map(|s| s.import_id().into()),
                next_import_id: partitions.get(index + 1).map(|s| s.import_id().into()),
                page: selected
                    .map(|s| page(s.projection(), r.offset, r.limit, r.show_local_labels))
                    .transpose()?,
                warnings: selected.map(|s| s.warnings().to_vec()).unwrap_or_default(),
                durability: "not_verified_by_read",
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn stage2_capabilities() {
        for feature in [false, true] {
            for supported in [false, true] {
                for validation in [false, true] {
                    let c = capability_policy(feature, supported, validation);
                    assert_eq!(c.compatibility_commit, feature && supported && !validation);
                    assert_eq!(c.compatibility_history_read, c.compatibility_commit);
                }
            }
        }
        let s = MigrationService::new(Path::new("/must-not-read"));
        if !migration_capabilities().compatibility_commit {
            assert!(s.begin_compatibility_commit_selection().is_err());
            assert!(s
                .compatibility_status(CommitStatusRequest {
                    preview_id: "unknown".into()
                })
                .is_err());
            assert!(s
                .compatibility_history(CompatibilityHistoryRequest {
                    import_id: None,
                    offset: 0,
                    limit: 50,
                    show_local_labels: false
                })
                .is_err());
        }
    }
    fn stage2_request_value() -> serde_json::Value {
        serde_json::json!({"previewId":"12345678-1234-4234-8234-123456789abc","planDigest":"a".repeat(64),"previewMode":"compatibility_commit_v1","acknowledgeHistoryOnly":true,"acknowledgeNoAutoResume":true,"acknowledgeRelogin":true,"acknowledgeSettingsDisplayOnly":true,"sourceApplicationStopped":true,"acknowledgeEngineSettingsNotMigrated":true,"ackLocalLabels":true})
    }
    #[test]
    fn stage2_confirmation_serde() {
        let v = stage2_request_value();
        assert!(serde_json::from_value::<CompatibilityCommitRequest>(v.clone()).is_ok());
        for key in [
            "acknowledgeHistoryOnly",
            "acknowledgeNoAutoResume",
            "acknowledgeRelogin",
            "acknowledgeSettingsDisplayOnly",
            "sourceApplicationStopped",
            "acknowledgeEngineSettingsNotMigrated",
            "ackLocalLabels",
        ] {
            let mut missing = v.clone();
            missing.as_object_mut().unwrap().remove(key);
            assert!(serde_json::from_value::<CompatibilityCommitRequest>(missing).is_err());
            let mut wrong = v.clone();
            wrong[key] = serde_json::json!("true");
            assert!(serde_json::from_value::<CompatibilityCommitRequest>(wrong).is_err());
        }
        for key in [
            "sourceRoot",
            "destination",
            "limits",
            "context",
            "rawSettings",
            "confirmToken",
        ] {
            let mut bad = v.clone();
            bad[key] = serde_json::json!("PRIVATE");
            assert!(serde_json::from_value::<CompatibilityCommitRequest>(bad).is_err());
        }
        let mut bad = v;
        bad["previewMode"] = serde_json::json!("persisted_engine_envelope_v1");
        assert!(serde_json::from_value::<CompatibilityCommitRequest>(bad).is_err());
    }
    #[cfg(feature = "experimental-compatibility-migration")]
    mod stage2 {
        use super::*;
        fn fixture() -> (PathBuf, PathBuf) {
            let expected = Path::new(env!("CARGO_MANIFEST_DIR"))
                .ancestors()
                .nth(3)
                .unwrap()
                .join("pro-tauri-3.0.0-20261121/product-compatibility-commit-evidence/synthetic")
                .canonicalize()
                .unwrap();
            let root = PathBuf::from(
                std::env::var_os("BIODL_PREVIEW_SYNTHETIC_ROOT")
                    .expect("explicit synthetic root required"),
            )
            .canonicalize()
            .unwrap();
            assert_eq!(root, expected);
            let root = root.join(uuid::Uuid::new_v4().to_string());
            std::fs::create_dir(&root).unwrap();
            let old = root.join("old");
            let new = root.join("new");
            std::fs::create_dir(&old).unwrap();
            std::fs::create_dir(&new).unwrap();
            std::fs::write(old.join("settings.json"),br#"{"downloadEngineSchema":2,"downloadEngines":{"http":"aria2","bio":"inherit","ftp":"aria2","sftp":"curl","ftps":"curl"},"nativeDownloadEngines":{"http":"native","bio":"native","ftp":"aria2","sftp":"curl","ftps":"curl"},"token":"PRIVATE_SENTINEL"}"#).unwrap();
            std::fs::write(old.join("transfers.json"),br#"{"version":2,"completed":[{"name":"private-name","url":"https://fixture.invalid/?token=PRIVATE_SENTINEL"}],"failed":[],"active":[],"extraction":[]}"#).unwrap();
            std::fs::write(old.join("sidecar"), b"untouched").unwrap();
            (old, new)
        }
        fn choose(s: &MigrationService, old: &Path, policy: DisplayPolicy) -> CommitPreviewDto {
            s.finish_compatibility_commit_selection(
                s.begin_compatibility_commit_selection().unwrap(),
                Some(old.into()),
                CompatibilityCommitChooseRequest {
                    policy,
                    compatibility_mode: CompatibilityMode::PersistedEngineEnvelopeV1,
                    preview_mode: CommitPreviewMode::CompatibilityCommitV1,
                },
            )
            .unwrap()
            .unwrap()
        }
        fn request(p: &CommitPreviewDto) -> CompatibilityCommitRequest {
            let mut v = stage2_request_value();
            v["previewId"] = serde_json::json!(p.preview_id);
            v["planDigest"] = serde_json::json!(p.plan_digest);
            serde_json::from_value(v).unwrap()
        }
        fn history(s: &MigrationService, id: Option<String>) -> CompatibilityHistoryDto {
            s.compatibility_history(CompatibilityHistoryRequest {
                import_id: id,
                offset: 0,
                limit: 50,
                show_local_labels: false,
            })
            .unwrap()
        }
        fn publish(s: &MigrationService, p: &CommitPreviewDto) -> CommitOutcomeDto {
            s.confirm_compatibility(request(p)).unwrap();
            s.commit_compatibility(request(p)).unwrap()
        }
        #[test]
        fn stage2_preview_modes() {
            let (old, new) = fixture();
            let s = MigrationService::new(&new);
            let p = s
                .finish_compatibility_selection(
                    s.begin_selection().unwrap(),
                    Some(old.clone()),
                    CompatibilityChooseRequest {
                        policy: DisplayPolicy::MinimalRedacted,
                        compatibility_mode: CompatibilityMode::PersistedEngineEnvelopeV1,
                    },
                )
                .unwrap()
                .unwrap();
            assert!(!p.commit_supported);
            let mut v = stage2_request_value();
            v["previewId"] = serde_json::json!(p.preview_id);
            v["planDigest"] = serde_json::json!(p.plan_digest);
            assert!(s
                .confirm_compatibility(serde_json::from_value(v.clone()).unwrap())
                .is_err());
            assert!(s
                .commit_compatibility(serde_json::from_value(v).unwrap())
                .is_err());
            assert!(s
                .commit(CommitRequest {
                    preview_id: p.preview_id.clone(),
                    plan_digest: p.plan_digest,
                    acknowledge_history_only: true,
                    acknowledge_no_auto_resume: true,
                    acknowledge_relogin: true,
                    acknowledge_settings_display_only: true,
                    source_application_stopped: true,
                    ack_local_labels: true
                })
                .is_err());
            assert_eq!(std::fs::read_dir(&new).unwrap().count(), 0);
            let fresh = choose(&s, &old, DisplayPolicy::MinimalRedacted);
            assert_ne!(fresh.preview_id, p.preview_id);
        }
        #[test]
        fn stage2_confirmation_binding() {
            let (old, new) = fixture();
            let s = MigrationService::new(&new);
            let p = choose(&s, &old, DisplayPolicy::LocalHistoryLabels);
            assert!(s.commit_compatibility(request(&p)).is_err());
            for key in [
                "acknowledgeHistoryOnly",
                "acknowledgeNoAutoResume",
                "acknowledgeRelogin",
                "acknowledgeSettingsDisplayOnly",
                "sourceApplicationStopped",
                "acknowledgeEngineSettingsNotMigrated",
                "ackLocalLabels",
            ] {
                let mut v = stage2_request_value();
                v["previewId"] = serde_json::json!(p.preview_id);
                v["planDigest"] = serde_json::json!(p.plan_digest);
                v[key] = serde_json::json!(false);
                assert!(s
                    .confirm_compatibility(serde_json::from_value(v).unwrap())
                    .is_err());
            }
            for digest in [true, false] {
                let mut r = request(&p);
                if digest {
                    r.plan_digest = "a".repeat(64);
                } else {
                    r.preview_id = "forged".into();
                }
                assert!(s.confirm_compatibility(r).is_err());
            }
            let before = s.state.lock().unwrap().active.as_ref().unwrap().created;
            s.confirm_compatibility(request(&p)).unwrap();
            assert_eq!(
                s.state.lock().unwrap().active.as_ref().unwrap().created,
                before
            );
            assert_eq!(std::fs::read_dir(&new).unwrap().count(), 0);
            let mut changed = request(&p);
            changed.ack_local_labels = false;
            assert!(s.commit_compatibility(changed).is_err());
        }
        #[test]
        fn stage2_lifecycle() {
            let (old, new) = fixture();
            let s = MigrationService::new(&new);
            let p = choose(&s, &old, DisplayPolicy::MinimalRedacted);
            s.confirm_compatibility(request(&p)).unwrap();
            s.state.lock().unwrap().active.as_mut().unwrap().created = Instant::now() - TTL;
            assert!(s.commit_compatibility(request(&p)).is_err());
            let p = choose(&s, &old, DisplayPolicy::MinimalRedacted);
            s.cancel(&p.preview_id).unwrap();
            assert!(s.confirm_compatibility(request(&p)).is_err());
            let p = choose(&s, &old, DisplayPolicy::MinimalRedacted);
            let q = choose(&s, &old, DisplayPolicy::MinimalRedacted);
            assert!(s.cancel(&p.preview_id).is_err());
            assert_eq!(
                s.state.lock().unwrap().active.as_ref().unwrap().id,
                q.preview_id
            );
            assert!(MigrationService::new(&new)
                .confirm_compatibility(request(&q))
                .is_err());
            {
                let _guard = s.state.lock().unwrap();
                assert_eq!(s.cancel(&q.preview_id).unwrap_err(), BUSY);
            }
            let nonce = s.begin_compatibility_commit_selection().unwrap();
            s.begin_selection().unwrap();
            assert!(s
                .finish_compatibility_commit_selection(
                    nonce,
                    Some(old),
                    CompatibilityCommitChooseRequest {
                        policy: DisplayPolicy::MinimalRedacted,
                        compatibility_mode: CompatibilityMode::PersistedEngineEnvelopeV1,
                        preview_mode: CommitPreviewMode::CompatibilityCommitV1
                    }
                )
                .is_err());
        }
        #[test]
        fn stage2_publish_visible() {
            let (old, new) = fixture();
            let s = MigrationService::new(&new);
            let originals = ["settings.json", "transfers.json", "sidecar"]
                .map(|n| std::fs::read(old.join(n)).unwrap());
            let p = choose(&s, &old, DisplayPolicy::MinimalRedacted);
            let o = publish(&s, &p);
            assert!(matches!(
                o,
                CommitOutcomeDto::Published {
                    already_imported: false,
                    ..
                }
            ));
            let h = history(&s, Some(p.plan_digest.clone()));
            assert_eq!(h.import_id, Some(p.plan_digest));
            assert_eq!(h.page.unwrap().total_rows, 1);
            assert_eq!(h.warnings.len(), 1);
            assert!(legacy::list_imported_history(&s.destination)
                .unwrap()
                .is_empty());
            assert!(s.state.lock().unwrap().active.is_none());
            for (n, bytes) in ["settings.json", "transfers.json", "sidecar"]
                .iter()
                .zip(originals)
            {
                assert_eq!(std::fs::read(old.join(n)).unwrap(), bytes);
            }
            assert!(!new.join("tasks.sqlite3").exists());
            assert!(!new.join("settings.sqlite3").exists());
        }
        #[test]
        fn stage2_existing_and_choices() {
            let (old, new) = fixture();
            let s = MigrationService::new(&new);
            let p = choose(&s, &old, DisplayPolicy::MinimalRedacted);
            publish(&s, &p);
            let q = choose(&s, &old, DisplayPolicy::MinimalRedacted);
            assert_ne!(p.preview_id, q.preview_id);
            assert_eq!(p.plan_digest, q.plan_digest);
            assert!(matches!(
                publish(&s, &q),
                CommitOutcomeDto::Published {
                    already_imported: true,
                    durability: "directory_sync_completed",
                    ..
                }
            ));
            let q = choose(&s, &old, DisplayPolicy::LocalHistoryLabels);
            assert_ne!(p.plan_digest, q.plan_digest);
            publish(&s, &q);
            assert_eq!(history(&s, None).partition_count, 2);
            let q = choose(&s, &old, DisplayPolicy::MinimalRedacted);
            s.confirm_compatibility(request(&q)).unwrap();
            std::fs::write(old.join("settings.json"), b"{}").unwrap();
            assert!(matches!(
                s.commit_compatibility(request(&q)).unwrap(),
                CommitOutcomeDto::NotPublished { .. }
            ));
            let q = choose(&s, &old, DisplayPolicy::MinimalRedacted);
            let target = new.join("legacy-compat-imports").join(&q.plan_digest);
            std::fs::create_dir(&target).unwrap();
            std::fs::write(target.join("obstacle"), b"keep").unwrap();
            assert!(matches!(
                publish(&s, &q),
                CommitOutcomeDto::NotPublished { .. }
            ));
            assert_eq!(std::fs::read(target.join("obstacle")).unwrap(), b"keep");
        }
        #[test]
        fn stage2_published_unconfirmed() {
            let (old, new) = fixture();
            let s = MigrationService::new(&new);
            let p = choose(&s, &old, DisplayPolicy::MinimalRedacted);
            s.confirm_compatibility(request(&p)).unwrap();
            let o = consume_outcome(
                &mut s.state.lock().unwrap(),
                p.preview_id.clone(),
                Err(
                    legacy::CompatibilityCommitError::PublishedDurabilityUnconfirmed {
                        import_id: p.plan_digest.clone(),
                    },
                ),
            );
            assert!(matches!(
                o,
                CommitOutcomeDto::PublishedDurabilityUnconfirmed { .. }
            ));
            assert!(s.state.lock().unwrap().active.is_none());
            assert!(s.commit_compatibility(request(&p)).is_err());
            assert!(s.confirm_compatibility(request(&p)).is_err());
            assert_eq!(std::fs::read_dir(&new).unwrap().count(), 0);
            assert!(matches!(
                s.compatibility_status(CommitStatusRequest {
                    preview_id: p.preview_id
                })
                .unwrap(),
                CommitStatusDto::Terminal {
                    outcome: CommitOutcomeDto::PublishedDurabilityUnconfirmed { .. }
                }
            ));
        }
        #[test]
        fn stage2_late_cancel_and_lost_reply() {
            let (old, new) = fixture();
            let s = MigrationService::new(&new);
            let p = choose(&s, &old, DisplayPolicy::MinimalRedacted);
            publish(&s, &p);
            let q = choose(&s, &old, DisplayPolicy::MinimalRedacted);
            assert!(s.cancel(&p.preview_id).is_err());
            assert_eq!(
                s.state.lock().unwrap().active.as_ref().unwrap().id,
                q.preview_id
            );
            assert!(matches!(
                s.compatibility_status(CommitStatusRequest {
                    preview_id: p.preview_id.clone()
                })
                .unwrap(),
                CommitStatusDto::Terminal { .. }
            ));
            {
                let mut state = s.state.lock().unwrap();
                for i in 0..126 {
                    state.terminal_outcomes.insert(
                        format!("synthetic-{i}"),
                        CommitOutcomeDto::NotPublished {
                            error_code: "not_published",
                        },
                    );
                }
            }
            assert_eq!(s.state.lock().unwrap().terminal_outcomes.len(), 127);
            let nonce = s.begin_compatibility_commit_selection().unwrap();
            let r = choose(&s, &old, DisplayPolicy::MinimalRedacted);
            publish(&s, &r);
            assert_eq!(s.state.lock().unwrap().terminal_outcomes.len(), 128);
            assert!(s.begin_compatibility_commit_selection().is_err());
            assert!(s
                .finish_compatibility_commit_selection(
                    nonce,
                    Some(old),
                    CompatibilityCommitChooseRequest {
                        policy: DisplayPolicy::MinimalRedacted,
                        compatibility_mode: CompatibilityMode::PersistedEngineEnvelopeV1,
                        preview_mode: CommitPreviewMode::CompatibilityCommitV1
                    }
                )
                .is_err());
            assert!(matches!(
                s.compatibility_status(CommitStatusRequest {
                    preview_id: p.preview_id
                })
                .unwrap(),
                CommitStatusDto::Terminal { .. }
            ));
            assert!(s.cancel("unknown").is_err());
            assert!(matches!(
                s.compatibility_status(CommitStatusRequest {
                    preview_id: "unknown".into()
                })
                .unwrap(),
                CommitStatusDto::Unknown
            ));
            assert!(s.begin_selection().is_ok());
        }
        #[test]
        fn stage2_restart_durability() {
            let (old, new) = fixture();
            let s = MigrationService::new(&new);
            let p = choose(&s, &old, DisplayPolicy::MinimalRedacted);
            publish(&s, &p);
            let restarted = MigrationService::new(&new);
            assert!(matches!(
                restarted
                    .compatibility_status(CommitStatusRequest {
                        preview_id: p.preview_id.clone()
                    })
                    .unwrap(),
                CommitStatusDto::Unknown
            ));
            assert!(restarted.confirm_compatibility(request(&p)).is_err());
            std::fs::rename(
                old.join("settings.json"),
                old.join("settings-unavailable.synthetic"),
            )
            .unwrap();
            assert_eq!(
                history(&restarted, Some(p.plan_digest)).durability,
                "not_verified_by_read"
            );
            assert!(restarted
                .finish_compatibility_commit_selection(
                    restarted.begin_compatibility_commit_selection().unwrap(),
                    Some(old),
                    CompatibilityCommitChooseRequest {
                        policy: DisplayPolicy::MinimalRedacted,
                        compatibility_mode: CompatibilityMode::PersistedEngineEnvelopeV1,
                        preview_mode: CommitPreviewMode::CompatibilityCommitV1
                    }
                )
                .is_err());
        }
        fn strict(s: &MigrationService, old: &Path) -> String {
            std::fs::write(old.join("settings.json"), b"{}").unwrap();
            let p = s
                .finish_selection(
                    s.begin_selection().unwrap(),
                    Some(old.into()),
                    DisplayPolicy::MinimalRedacted,
                )
                .unwrap()
                .unwrap();
            s.commit(consent(&p)).unwrap().import_id
        }
        #[test]
        fn stage2_namespace_identity() {
            let (old, new) = fixture();
            let s = MigrationService::new(&new);
            let p = choose(&s, &old, DisplayPolicy::MinimalRedacted);
            publish(&s, &p);
            let id = strict(&s, &old);
            let h = s.history(super::history(false)).unwrap();
            assert_eq!(h.namespace, "strict");
            assert_eq!(h.import_id, Some(id));
            let mut req = super::history(false);
            req.expected_import_id = Some("f".repeat(64));
            assert!(s.history(req).is_err());
            assert_eq!(history(&s, None).namespace, "compatibility");
        }
        #[test]
        fn stage2_namespace_faults() {
            for reverse in [false, true] {
                let (old, new) = fixture();
                let s = MigrationService::new(&new);
                let p = choose(&s, &old, DisplayPolicy::MinimalRedacted);
                publish(&s, &p);
                let id = strict(&s, &old);
                let target = if reverse {
                    new.join("legacy-imports").join(id)
                } else {
                    new.join("legacy-compat-imports").join(p.plan_digest)
                };
                std::fs::write(target.join("manifest.json"), b"{}").unwrap();
                if reverse {
                    assert!(s.history(super::history(false)).is_err());
                    assert_eq!(history(&s, None).partition_count, 1);
                } else {
                    assert!(s
                        .compatibility_history(CompatibilityHistoryRequest {
                            import_id: None,
                            offset: 0,
                            limit: 50,
                            show_local_labels: false
                        })
                        .is_err());
                    assert_eq!(s.history(super::history(false)).unwrap().partition_count, 1);
                }
            }
            for field in [
                "manifest_version",
                "history_sha256",
                "warnings",
                "unexpected_field",
            ] {
                let (old, new) = fixture();
                let s = MigrationService::new(&new);
                let p = choose(&s, &old, DisplayPolicy::MinimalRedacted);
                publish(&s, &p);
                strict(&s, &old);
                let path = new
                    .join("legacy-compat-imports")
                    .join(p.plan_digest)
                    .join("manifest.json");
                let mut manifest: serde_json::Value =
                    serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
                manifest[field] = match field {
                    "manifest_version" => serde_json::json!(99),
                    "history_sha256" => serde_json::json!("0".repeat(64)),
                    "warnings" => serde_json::json!([]),
                    _ => serde_json::json!(true),
                };
                std::fs::write(path, serde_json::to_vec(&manifest).unwrap()).unwrap();
                assert!(s
                    .compatibility_history(CompatibilityHistoryRequest {
                        import_id: None,
                        offset: 0,
                        limit: 50,
                        show_local_labels: false
                    })
                    .is_err());
                assert_eq!(s.history(super::history(false)).unwrap().partition_count, 1);
            }
            let (_, new) = fixture();
            let s = MigrationService::new(&new);
            assert_eq!(history(&s, None).partition_count, 0);
            for limit in [0, 51] {
                assert!(s
                    .compatibility_history(CompatibilityHistoryRequest {
                        import_id: None,
                        offset: 0,
                        limit,
                        show_local_labels: false
                    })
                    .is_err());
            }
        }
        #[test]
        fn stage2_privacy_and_regression() {
            let (old, new) = fixture();
            let s = MigrationService::new(&new);
            let p = choose(&s, &old, DisplayPolicy::MinimalRedacted);
            let v = serde_json::to_value(&p).unwrap();
            assert!(!v.to_string().contains("PRIVATE_SENTINEL"));
            assert!(!v.to_string().contains("private-name"));
            assert_eq!(v.as_object().unwrap().len(), 11);
            assert!(v.get("previewMode").is_some());
            for forbidden in ["source", "context", "stamps", "rawSettings", "limits"] {
                assert!(v.get(forbidden).is_none());
            }
            std::fs::write(old.join("settings.json"), br#"{"theme":"dark"}"#).unwrap();
            assert!(s
                .finish_compatibility_commit_selection(
                    s.begin_compatibility_commit_selection().unwrap(),
                    Some(old),
                    CompatibilityCommitChooseRequest {
                        policy: DisplayPolicy::MinimalRedacted,
                        compatibility_mode: CompatibilityMode::PersistedEngineEnvelopeV1,
                        preview_mode: CommitPreviewMode::CompatibilityCommitV1
                    }
                )
                .is_err());
        }
    }

    struct Fixture {
        root: PathBuf,
        old: PathBuf,
        new: PathBuf,
    }
    impl Fixture {
        fn new() -> Self {
            // Canonical temp parent avoids macOS /var symlink components.
            let root = std::env::temp_dir()
                .canonicalize()
                .unwrap()
                .join(format!("biodl-import-host-{}", uuid::Uuid::new_v4()));
            let old = root.join("old");
            let new = root.join("new");
            std::fs::create_dir_all(&old).unwrap();
            std::fs::create_dir(&new).unwrap();
            std::fs::write(
                old.join("settings.json"),
                br#"{"maxConcurrent":4,"token":"SECRET_SENTINEL"}"#,
            )
            .unwrap();
            std::fs::write(old.join("transfers.json"), br#"{"version":2,"completed":[{"name":"<img>private-label</img>","url":"https://example.test/?token=SECRET_SENTINEL"}],"failed":[],"active":[],"extraction":[]}"#).unwrap();
            Self { root, old, new }
        }
        fn preview(&self, s: &MigrationService, policy: DisplayPolicy) -> PreviewDto {
            s.finish_selection(s.begin_selection().unwrap(), Some(self.old.clone()), policy)
                .unwrap()
                .unwrap()
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            assert!(self
                .root
                .file_name()
                .unwrap()
                .to_str()
                .unwrap()
                .starts_with("biodl-import-host-"));
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }
    fn consent(p: &PreviewDto) -> CommitRequest {
        CommitRequest {
            preview_id: p.preview_id.clone(),
            plan_digest: p.plan_digest.clone(),
            acknowledge_history_only: true,
            acknowledge_no_auto_resume: true,
            acknowledge_relogin: true,
            acknowledge_settings_display_only: true,
            source_application_stopped: true,
            ack_local_labels: true,
        }
    }
    fn history(labels: bool) -> HistoryRequest {
        HistoryRequest {
            partition_index: 0,
            expected_import_id: None,
            offset: 0,
            limit: 50,
            show_local_labels: labels,
        }
    }
    #[test]
    fn selection_nonce_cancel_expiry_and_paths_are_host_owned() {
        let f = Fixture::new();
        let s = MigrationService::new(&f.new);
        let n = s.begin_selection().unwrap();
        s.begin_selection().unwrap();
        assert!(s
            .finish_selection(n, Some(f.old.clone()), DisplayPolicy::MinimalRedacted)
            .is_err());
        let p = f.preview(&s, DisplayPolicy::MinimalRedacted);
        assert!(!serde_json::to_string(&p)
            .unwrap()
            .contains("SECRET_SENTINEL"));
        assert!(s.cancel("forged").is_err());
        s.cancel(&p.preview_id).unwrap();
        assert!(s.commit(consent(&p)).is_err());
        assert_eq!(std::fs::read_dir(&f.new).unwrap().count(), 0);
        let p = f.preview(&s, DisplayPolicy::MinimalRedacted);
        s.state.lock().unwrap().active.as_mut().unwrap().created = Instant::now() - TTL;
        assert!(s.commit(consent(&p)).is_err());
        assert!(s.state.lock().unwrap().active.is_none());
        assert!(serde_json::from_str::<CommitRequest>(r#"{"sourceRoot":"/forged"}"#).is_err());
    }
    #[test]
    fn preview_pages_bounded_and_overlap_rejected() {
        let f = Fixture::new();
        let s = MigrationService::new(&f.new);
        let p = f.preview(&s, DisplayPolicy::MinimalRedacted);
        assert!(s
            .preview_page(PageRequest {
                preview_id: p.preview_id.clone(),
                offset: 0,
                limit: 51
            })
            .is_err());
        assert!(s
            .preview_page(PageRequest {
                preview_id: "forged".into(),
                offset: 0,
                limit: 1
            })
            .is_err());
        for path in [&f.new, &f.root] {
            assert!(s
                .finish_selection(
                    s.begin_selection().unwrap(),
                    Some(path.clone()),
                    DisplayPolicy::MinimalRedacted
                )
                .is_err());
        }
    }
    #[test]
    fn busy_never_claims_cancel_or_new_selection() {
        let f = Fixture::new();
        let s = MigrationService::new(&f.new);
        let p = f.preview(&s, DisplayPolicy::MinimalRedacted);
        let _guard = s.state.lock().unwrap();
        assert_eq!(s.cancel(&p.preview_id).unwrap_err(), BUSY);
        assert_eq!(s.begin_selection().unwrap_err(), BUSY);
    }
    #[test]
    fn malformed_input_and_partition_never_become_empty_history() {
        let f = Fixture::new();
        let s = MigrationService::new(&f.new);
        assert_eq!(s.history(history(false)).unwrap().partition_count, 0);
        std::fs::write(f.old.join("transfers.json"), br#"{"version":999}"#).unwrap();
        assert!(s
            .finish_selection(
                s.begin_selection().unwrap(),
                Some(f.old.clone()),
                DisplayPolicy::MinimalRedacted
            )
            .is_err());
        std::fs::create_dir(f.new.join("legacy-imports")).unwrap();
        std::fs::create_dir(f.new.join("legacy-imports").join("a".repeat(64))).unwrap();
        assert!(s.history(history(false)).is_err());
    }
    #[cfg(not(windows))]
    #[test]
    fn every_ack_digest_save_failure_and_read_only_partition() {
        let f = Fixture::new();
        let s = MigrationService::new(&f.new);
        let p = f.preview(&s, DisplayPolicy::LocalHistoryLabels);
        for index in 0..6 {
            let mut r = consent(&p);
            match index {
                0 => r.acknowledge_history_only = false,
                1 => r.acknowledge_no_auto_resume = false,
                2 => r.acknowledge_relogin = false,
                3 => r.acknowledge_settings_display_only = false,
                4 => r.source_application_stopped = false,
                _ => r.ack_local_labels = false,
            };
            assert!(s.commit(r).is_err());
            assert!(s.state.lock().unwrap().active.is_some());
        }
        let mut r = consent(&p);
        r.plan_digest = "bad".into();
        assert!(s.commit(r).is_err());
        let original = std::fs::read(f.old.join("settings.json")).unwrap();
        std::fs::write(f.new.join("legacy-imports"), b"obstacle").unwrap();
        assert!(s.commit(consent(&p)).is_err());
        assert!(s.state.lock().unwrap().active.is_some());
        let obstacle = f.new.join("legacy-imports");
        assert_eq!(obstacle.parent(), Some(f.new.as_path()));
        std::fs::remove_file(obstacle).unwrap();
        assert_eq!(s.commit(consent(&p)).unwrap().history_records, 1);
        assert!(s.state.lock().unwrap().active.is_none());
        let hidden = s.history(history(false)).unwrap();
        assert!(!serde_json::to_string(&hidden).unwrap().contains("<img"));
        let shown = s.history(history(true)).unwrap();
        assert!(shown.page.unwrap().rows[0].name.contains("<img"));
        assert_eq!(
            std::fs::read(f.old.join("settings.json")).unwrap(),
            original
        );
        assert!(!f.new.join("settings.sqlite3").exists());
        assert!(!f.new.join("tasks.sqlite3").exists());
    }
    #[cfg(not(windows))]
    #[test]
    fn changed_source_keeps_preview_and_never_commits() {
        let f = Fixture::new();
        let s = MigrationService::new(&f.new);
        let p = f.preview(&s, DisplayPolicy::MinimalRedacted);
        std::fs::write(f.old.join("settings.json"), b"{}").unwrap();
        assert!(s.commit(consent(&p)).is_err());
        assert!(s.state.lock().unwrap().active.is_some());
        assert_eq!(std::fs::read_dir(&f.new).unwrap().count(), 0);
    }
    #[cfg(windows)]
    #[test]
    fn windows_preview_available_commit_disabled() {
        let f = Fixture::new();
        let s = MigrationService::new(&f.new);
        let p = f.preview(&s, DisplayPolicy::MinimalRedacted);
        assert!(!p.commit_supported);
        assert_eq!(s.commit(consent(&p)).err().unwrap(), WINDOWS_BLOCK);
        assert_eq!(std::fs::read_dir(&f.new).unwrap().count(), 0);
    }
}

#[cfg(test)]
mod compatibility_preview_tests {
    use super::*;
    const ENVELOPE: &str = r#"{"downloadEngineSchema":2,"downloadEngines":{"http":"aria2","bio":"inherit","ftp":"aria2","sftp":"curl","ftps":"curl"},"nativeDownloadEngines":{"http":"native","bio":"native","ftp":"aria2","sftp":"curl","ftps":"curl"},"token":"SYNTHETIC_PRIVATE_MARKER"}"#;
    fn request() -> CompatibilityChooseRequest {
        serde_json::from_str(
            r#"{"policy":"minimal_redacted","compatibilityMode":"persisted_engine_envelope_v1"}"#,
        )
        .unwrap()
    }
    fn fixture() -> (PathBuf, PathBuf) {
        let expected = Path::new(env!("CARGO_MANIFEST_DIR"))
            .ancestors()
            .nth(3)
            .unwrap()
            .join("pro-tauri-3.0.0-20261121/product-migration-preview-evidence/synthetic")
            .canonicalize()
            .unwrap();
        let parent = PathBuf::from(
            std::env::var_os("BIODL_PREVIEW_SYNTHETIC_ROOT")
                .expect("explicit synthetic root required"),
        )
        .canonicalize()
        .unwrap();
        let current = expected
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .join("product-compatibility-commit-evidence/synthetic");
        assert!(parent == expected || parent == current.canonicalize().unwrap());
        let root = parent.join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&root).unwrap();
        let old = root.join("old");
        let new = root.join("new");
        std::fs::create_dir(&old).unwrap();
        std::fs::create_dir(&new).unwrap();
        std::fs::write(old.join("settings.json"), ENVELOPE).unwrap();
        std::fs::write(old.join("transfers.json"), br#"{"version":2,"completed":[{"name":"private-label","url":"https://fixture.invalid/?token=SYNTHETIC_PRIVATE_MARKER"}],"failed":[],"active":[],"extraction":[]}"#).unwrap();
        (old, new)
    }
    fn choose(s: &MigrationService, old: &Path) -> CompatibilityPreviewDto {
        s.finish_compatibility_selection(s.begin_selection().unwrap(), Some(old.into()), request())
            .unwrap()
            .unwrap()
    }
    fn commit(p: &CompatibilityPreviewDto) -> CommitRequest {
        CommitRequest {
            preview_id: p.preview_id.clone(),
            plan_digest: p.plan_digest.clone(),
            acknowledge_history_only: true,
            acknowledge_no_auto_resume: true,
            acknowledge_relogin: true,
            acknowledge_settings_display_only: true,
            source_application_stopped: true,
            ack_local_labels: true,
        }
    }
    fn page_request(id: &str, limit: usize) -> PageRequest {
        PageRequest {
            preview_id: id.into(),
            offset: 0,
            limit,
        }
    }
    #[test]
    fn serde_request_exact_opt_in() {
        let value = serde_json::to_value(serde_json::json!({"policy":"minimal_redacted","compatibilityMode":"persisted_engine_envelope_v1"})).unwrap();
        assert!(serde_json::from_value::<CompatibilityChooseRequest>(value.clone()).is_ok());
        assert!(serde_json::from_str::<ChooseRequest>(r#"{"policy":"minimal_redacted"}"#).is_ok());
        for key in ["path", "sourceRoot", "destination", "rawSettings", "limits"] {
            let mut v = value.clone();
            v[key] = serde_json::json!("synthetic");
            assert!(serde_json::from_value::<CompatibilityChooseRequest>(v).is_err());
        }
        for mode in ["strict", "unknown", ""] {
            let mut v = value.clone();
            v["compatibilityMode"] = serde_json::json!(mode);
            assert!(serde_json::from_value::<CompatibilityChooseRequest>(v).is_err());
        }
        let mut v = value;
        v["policy"] = serde_json::json!({"minimal_redacted":true});
        assert!(serde_json::from_value::<CompatibilityChooseRequest>(v).is_err());
    }
    #[test]
    fn dto_fixed_warning_and_no_write_or_old_commit() {
        let (old, new) = fixture();
        let s = MigrationService::new(&new);
        assert!(s
            .finish_selection(
                s.begin_selection().unwrap(),
                Some(old.clone()),
                DisplayPolicy::MinimalRedacted
            )
            .is_err());
        let original = std::fs::read(old.join("settings.json")).unwrap();
        let p = choose(&s, &old);
        let json = serde_json::to_value(&p).unwrap();
        let mut keys: Vec<_> = json
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort();
        let mut expected = vec![
            "previewKind",
            "previewId",
            "planDigest",
            "expiresInSeconds",
            "sourceRootDisplay",
            "page",
            "compatibilityMode",
            "warnings",
            "commitSupported",
            "commitDisabledReason",
        ];
        expected.sort();
        assert_eq!(keys, expected);
        assert_eq!(
            json["warnings"],
            serde_json::json!([{"category":"legacy_engine_settings_not_migrated","dropped_top_level_fields":3,"validated_engine_entries":10}])
        );
        assert_eq!(json["expiresInSeconds"], 900);
        assert_eq!(json["commitSupported"], false);
        assert!(!json.to_string().contains("SYNTHETIC_PRIVATE_MARKER"));
        assert!(!json.to_string().contains("private-label"));
        assert_eq!(
            s.commit(commit(&p)).err().unwrap(),
            COMPATIBILITY_PREVIEW_ONLY
        );
        assert_eq!(std::fs::read_dir(&new).unwrap().count(), 0);
        assert_eq!(std::fs::read(old.join("settings.json")).unwrap(), original);
        std::fs::write(old.join("settings.json"), b"{}").unwrap();
        let p = choose(&s, &old);
        assert!(p.warnings.is_empty());
        assert!(!p.commit_supported);
        assert!(s
            .finish_selection(
                s.begin_selection().unwrap(),
                Some(old),
                DisplayPolicy::MinimalRedacted
            )
            .is_ok());
    }
    #[test]
    fn lifecycle_policy_nonce_and_scope() {
        let (old, new) = fixture();
        let s = MigrationService::new(&new);
        let nonce = s.begin_selection().unwrap();
        s.begin_selection().unwrap();
        assert!(s
            .finish_compatibility_selection(nonce, Some(old.clone()), request())
            .is_err());
        let p = choose(&s, &old);
        for limit in [0, 51] {
            assert!(s.preview_page(page_request(&p.preview_id, limit)).is_err());
        }
        assert!(s.preview_page(page_request("forged", 1)).is_err());
        assert!(MigrationService::new(&new)
            .preview_page(page_request(&p.preview_id, 1))
            .is_err());
        let guard = s.state.lock().unwrap();
        let plan = &guard.active.as_ref().unwrap().plan;
        match plan {
            ActivePlan::CompatibilityPreviewOnly(p) => {
                assert_eq!(p.display_policy(), DisplayPolicy::MinimalRedacted);
                assert_eq!(
                    p.settings_compatibility(),
                    legacy::SettingsCompatibility::PersistedEngineEnvelopeV1
                );
            }
            _ => panic!("wrong plan kind"),
        };
    }
    #[test]
    fn labels_busy_cancel_and_strict_commit_regression() {
        let (old, new) = fixture();
        let s = MigrationService::new(&new);
        let mut r = request();
        r.policy = DisplayPolicy::LocalHistoryLabels;
        let p = s
            .finish_compatibility_selection(s.begin_selection().unwrap(), Some(old.clone()), r)
            .unwrap()
            .unwrap();
        assert!(serde_json::to_string(&p).unwrap().contains("private-label"));
        assert!(!serde_json::to_string(&p)
            .unwrap()
            .contains("SYNTHETIC_PRIVATE_MARKER"));
        assert_eq!(
            s.preview_page(page_request(&p.preview_id, 1))
                .unwrap()
                .display_policy,
            DisplayPolicy::LocalHistoryLabels
        );
        {
            let _guard = s.state.lock().unwrap();
            assert_eq!(s.cancel(&p.preview_id).unwrap_err(), BUSY);
            assert_eq!(s.begin_selection().unwrap_err(), BUSY);
        }
        assert!(s
            .finish_compatibility_selection(s.begin_selection().unwrap(), None, request())
            .unwrap()
            .is_none());
        assert!(s.commit(commit(&p)).is_err());
        for path in [&new, old.parent().unwrap()] {
            assert!(s
                .finish_compatibility_selection(
                    s.begin_selection().unwrap(),
                    Some(path.to_path_buf()),
                    request()
                )
                .is_err());
        }
        std::fs::write(old.join("settings.json"), b"{}").unwrap();
        let p = s
            .finish_selection(
                s.begin_selection().unwrap(),
                Some(old.clone()),
                DisplayPolicy::MinimalRedacted,
            )
            .unwrap()
            .unwrap();
        let r = CommitRequest {
            preview_id: p.preview_id,
            plan_digest: p.plan_digest,
            acknowledge_history_only: true,
            acknowledge_no_auto_resume: true,
            acknowledge_relogin: true,
            acknowledge_settings_display_only: true,
            source_application_stopped: true,
            ack_local_labels: false,
        };
        if cfg!(windows) {
            assert_eq!(s.commit(r).err().unwrap(), WINDOWS_BLOCK);
        } else {
            assert_eq!(s.commit(r).unwrap().history_records, 1);
        }
        assert!(!new.join("legacy-compat-imports").exists());
        assert!(!new.join("settings.sqlite3").exists());
        assert!(!new.join("tasks.sqlite3").exists());
    }
    #[test]
    fn expiry_cancel_replacement_and_rejection_clear_capability() {
        let (old, new) = fixture();
        let s = MigrationService::new(&new);
        let p = choose(&s, &old);
        s.state.lock().unwrap().active.as_mut().unwrap().created = Instant::now() - TTL;
        assert!(s.preview_page(page_request(&p.preview_id, 1)).is_err());
        let p = choose(&s, &old);
        s.cancel(&p.preview_id).unwrap();
        assert!(s.commit(commit(&p)).is_err());
        let p = choose(&s, &old);
        let replacement = choose(&s, &old);
        assert_ne!(p.preview_id, replacement.preview_id);
        assert!(s.commit(commit(&p)).is_err());
        for invalid in [
            r#"{"unknown":1}"#,
            r#"{"maxConcurrent":1,"maxConcurrent":2}"#,
            r#"{"downloadEngineSchema":2}"#,
            r#"{"theme":"dark"}"#,
        ] {
            std::fs::write(old.join("settings.json"), invalid).unwrap();
            assert!(s
                .finish_compatibility_selection(
                    s.begin_selection().unwrap(),
                    Some(old.clone()),
                    request()
                )
                .is_err());
            assert!(s.state.lock().unwrap().active.is_none());
        }
        for invalid in [
            ENVELOPE.replace("\"downloadEngineSchema\":2", "\"downloadEngineSchema\":99"),
            ENVELOPE.replace("\"native\"", "\"INVALID_ENGINE_MARKER\""),
        ] {
            std::fs::write(old.join("settings.json"), invalid).unwrap();
            let error = s
                .finish_compatibility_selection(
                    s.begin_selection().unwrap(),
                    Some(old.clone()),
                    request(),
                )
                .err()
                .unwrap();
            assert!(!error.contains("MARKER"));
        }
        assert_eq!(std::fs::read_dir(&new).unwrap().count(), 0);
    }
}
