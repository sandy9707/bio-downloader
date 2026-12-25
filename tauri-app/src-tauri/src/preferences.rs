//! Isolated settings, never imported from legacy profiles or the transfer DB.
use rusqlite::{Connection, OpenFlags, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::{
    path::{Path, PathBuf},
    sync::Mutex,
};

const MAX_REVISION: u64 = 9_007_199_254_740_991;
const STORAGE_ERROR: &str = "设置存储不可用或格式无效；原文件已保留";
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
    #[default]
    System,
    Light,
    Dark,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Preferences {
    pub theme: Theme,
    pub default_download_directory: Option<String>,
    pub verify_md5_default: bool,
    #[serde(default = "default_concurrency")]
    pub max_concurrent_files: usize,
    #[serde(default)]
    pub show_advanced_download_options: bool,
    #[serde(default)]
    pub logging_enabled: bool,
    #[serde(default)]
    pub staging_enabled: bool,
    #[serde(default)]
    pub staging_dir: Option<String>,
    #[serde(default)]
    pub dismissed_staging_volumes: Vec<String>,
    #[serde(default)]
    pub preview_channel_enabled: bool,
}
const MAX_CONCURRENT_FILES: usize = 32;
const MAX_DISMISSED_STAGING_VOLUMES: usize = 64;
fn default_concurrency() -> usize { 5 }
impl Default for Preferences {
    fn default() -> Self {
        Self {
            theme: Theme::System,
            default_download_directory: None,
            verify_md5_default: false,
            max_concurrent_files: default_concurrency(),
            show_advanced_download_options: false,
            logging_enabled: false,
            staging_enabled: false,
            staging_dir: None,
            dismissed_staging_volumes: Vec::new(),
            preview_channel_enabled: false,
        }
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Snapshot {
    pub revision: u64,
    pub preferences: Preferences,
}
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateRequest {
    pub expected_revision: u64,
    pub preferences: Preferences,
}

// Registered only after TransferService acquired the profile owner lock. No cached
// snapshot: every read and CAS consults disk under this host-wide mutex.
pub struct PreferencesService {
    path: PathBuf,
    lock: Mutex<()>,
}
impl PreferencesService {
    pub fn new(directory: &Path) -> Self {
        Self {
            path: directory.join("settings.sqlite3"),
            lock: Mutex::new(()),
        }
    }
    fn exists(&self) -> Result<bool, String> {
        match std::fs::symlink_metadata(&self.path) {
            Ok(m) if m.is_file() && !m.file_type().is_symlink() => Ok(true),
            Ok(_) => Err(STORAGE_ERROR.into()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(_) => Err(STORAGE_ERROR.into()),
        }
    }
    fn open(&self, write: bool) -> Result<Connection, String> {
        Connection::open_with_flags(
            &self.path,
            if write {
                OpenFlags::SQLITE_OPEN_READ_WRITE
            } else {
                OpenFlags::SQLITE_OPEN_READ_ONLY
            },
        )
        .map_err(|_| STORAGE_ERROR.into())
    }
    pub fn get(&self) -> Result<Snapshot, String> {
        let _guard = self.lock.lock().map_err(|_| STORAGE_ERROR)?;
        if !self.exists()? {
            return Ok(Snapshot::default());
        }
        read_snapshot(&self.open(false)?)
    }
    pub fn update(&self, request: UpdateRequest) -> Result<Snapshot, String> {
        self.update_and_apply(request, false, |_| Ok(()))
    }
    pub fn reset(&self) -> Result<Snapshot, String> {
        let _guard = self.lock.lock().map_err(|_| STORAGE_ERROR)?;
        if self.exists()? {
            std::fs::remove_file(&self.path).map_err(|_| STORAGE_ERROR)?;
        }
        Ok(Snapshot::default())
    }
    pub fn update_and_apply(&self, request: UpdateRequest, fail_write: bool, apply: impl FnOnce(usize) -> Result<(), String>) -> Result<Snapshot, String> {
        let _guard = self.lock.lock().map_err(|_| STORAGE_ERROR)?;
        if request.expected_revision >= MAX_REVISION {
            return Err("设置修订号超出范围".into());
        }
        if !(1..=MAX_CONCURRENT_FILES).contains(&request.preferences.max_concurrent_files) { return Err(format!("同时下载文件数须为 1 至 {MAX_CONCURRENT_FILES}")); }
        validate_directory(&request.preferences)?;
        let exists = self.exists()?;
        if !exists && request.expected_revision != 0 {
            return Err("设置已变更，请重新读取后再保存".into());
        }
        // create_new reserves the name; existing zero-byte/arbitrary DBs are never initialized.
        // A failed first transaction intentionally leaves evidence, not fake defaults.
        if !exists {
            std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&self.path)
                .map_err(|_| STORAGE_ERROR)?;
        }
        let mut db = self.open(true)?;
        db.pragma_update(None, "synchronous", "FULL")
            .map_err(|_| STORAGE_ERROR)?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|_| STORAGE_ERROR)?;
        let current = if exists {
            read_snapshot(&tx)?
        } else {
            tx.execute_batch("CREATE TABLE preferences (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, payload TEXT NOT NULL); PRAGMA user_version=1;").map_err(|_| STORAGE_ERROR)?;
            Snapshot::default()
        };
        if current.revision != request.expected_revision {
            return Err("设置已变更，请重新读取后再保存；输入未丢弃".into());
        }
        let next = Snapshot {
            revision: current.revision + 1,
            preferences: request.preferences,
        };
        let payload = serde_json::to_string(&next.preferences).map_err(|_| STORAGE_ERROR)?;
        tx.execute("INSERT INTO preferences(id, revision, payload) VALUES(1, ?1, ?2) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,payload=excluded.payload", rusqlite::params![next.revision, payload]).map_err(|_| STORAGE_ERROR)?;
        if fail_write {
            return Err("设置保存失败（测试注入）".into());
        }
        tx.commit().map_err(|_| STORAGE_ERROR)?;
        // Apply while holding the same mutex as the revision commit: concurrent saves cannot reorder the live limits.
        if current.preferences.max_concurrent_files != next.preferences.max_concurrent_files {
            apply(next.preferences.max_concurrent_files)?;
        }
        Ok(next)
    }
}
fn read_snapshot(db: &Connection) -> Result<Snapshot, String> {
    let version: u32 = db
        .pragma_query_value(None, "user_version", |r| r.get(0))
        .map_err(|_| STORAGE_ERROR)?;
    if version != 1 {
        return Err("设置版本不支持；原文件已保留".into());
    }
    let count: i64 = db
        .query_row("SELECT count(*) FROM preferences", [], |r| r.get(0))
        .map_err(|_| STORAGE_ERROR)?;
    if count != 1 {
        return Err(STORAGE_ERROR.into());
    }
    let (revision, payload): (u64, String) = db
        .query_row(
            "SELECT revision,payload FROM preferences WHERE id=1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|_| STORAGE_ERROR)?;
    if revision == 0 || revision > MAX_REVISION {
        return Err(STORAGE_ERROR.into());
    }
    let preferences: Preferences = serde_json::from_str(&payload).map_err(|_| STORAGE_ERROR)?;
    if !(1..=MAX_CONCURRENT_FILES).contains(&preferences.max_concurrent_files) { return Err(STORAGE_ERROR.into()); }
    Ok(Snapshot {
        revision,
        preferences,
    })
}
fn validate_directory(preferences: &Preferences) -> Result<(), String> {
    if let Some(value) = &preferences.default_download_directory {
        let path = Path::new(value);
        if value.is_empty()
            || !path.is_absolute()
            || value.contains('\0')
            || !std::fs::metadata(path).is_ok_and(|m| m.is_dir())
        {
            return Err("请选择已存在、可访问的绝对路径文件夹，或明确清除默认目录".into());
        }
    }
    if preferences.staging_enabled && preferences.staging_dir.as_deref().unwrap_or("").is_empty() {
        return Err("启用中转目录下载前，请先选择已存在的中转目录".into());
    }
    if let Some(value) = &preferences.staging_dir {
        let path = Path::new(value);
        if value.is_empty()
            || !path.is_absolute()
            || value.contains('\0')
            || !std::fs::metadata(path).is_ok_and(|m| m.is_dir())
        {
            return Err("请选择已存在、可访问的绝对路径中转目录，或清除中转目录".into());
        }
    }
    if preferences.dismissed_staging_volumes.len() > MAX_DISMISSED_STAGING_VOLUMES
        || preferences
            .dismissed_staging_volumes
            .iter()
            .any(|v| v.is_empty() || v.len() > 512 || v.contains('\0'))
    {
        return Err("忽略提醒磁盘列表格式无效".into());
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    struct Temp(PathBuf);
    impl Temp {
        fn new() -> Self {
            let p =
                std::env::temp_dir().join(format!("biodl-preferences-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir(&p).unwrap();
            Self(p)
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn request(revision: u64) -> UpdateRequest {
        UpdateRequest {
            expected_revision: revision,
            preferences: Preferences::default(),
        }
    }
    #[test]
    fn concurrency_upgrade_save_and_reopen() {
        let old: Preferences = serde_json::from_str(r#"{"theme":"system","defaultDownloadDirectory":null,"verifyMd5Default":false}"#).unwrap();
        assert_eq!(old.max_concurrent_files, 5);
        let root = Temp::new();
        let service = PreferencesService::new(&root.0);
        let mut req = request(0);
        req.preferences.max_concurrent_files = 12;
        let mut applied = 0;
        service.update_and_apply(req, false, |n| { applied = n; Ok(()) }).unwrap();
        assert_eq!(applied, 12);
        assert_eq!(PreferencesService::new(&root.0).get().unwrap().preferences.max_concurrent_files, 12);
        let mut invalid = request(1);
        invalid.preferences.max_concurrent_files = MAX_CONCURRENT_FILES + 1;
        assert!(service.update_and_apply(invalid, false, |_| panic!("invalid value applied")).is_err());
    }
    #[test]
    fn concurrent_same_host_writers_cannot_overwrite() {
        let t = Temp::new();
        let s = std::sync::Arc::new(PreferencesService::new(&t.0));
        s.update(request(0)).unwrap();
        let workers: Vec<_> = (0..2)
            .map(|_| {
                let s = s.clone();
                std::thread::spawn(move || s.update(request(1)))
            })
            .collect();
        let success = workers
            .into_iter()
            .map(|w| w.join().unwrap().is_ok() as usize)
            .sum::<usize>();
        assert_eq!(success, 1);
        assert_eq!(s.get().unwrap().revision, 2);
    }
    #[test]
    fn missing_is_read_only_and_defaults_off() {
        let t = Temp::new();
        let s = PreferencesService::new(&t.0);
        assert_eq!(s.get().unwrap(), Snapshot::default());
        assert!(!s.path.exists());
    }
    #[test]
    fn save_restart_cas_clear_and_rollback() {
        let t = Temp::new();
        let s = PreferencesService::new(&t.0);
        let mut r = request(0);
        r.preferences.default_download_directory = Some(t.0.to_str().unwrap().into());
        r.preferences.verify_md5_default = true;
        let saved = s.update(r).unwrap();
        assert_eq!(PreferencesService::new(&t.0).get().unwrap(), saved);
        assert!(s.update(request(0)).is_err());
        assert!(s.update_and_apply(request(1), true, |_| Ok(())).is_err());
        assert_eq!(s.get().unwrap(), saved);
        let cleared = s.update(request(1)).unwrap();
        assert_eq!(cleared.revision, 2);
        assert_eq!(cleared.preferences, Preferences::default());
    }
    #[test]
    fn corrupt_empty_and_future_never_overwritten() {
        for data in [b"bad json".as_slice(), b""] {
            let t = Temp::new();
            let s = PreferencesService::new(&t.0);
            std::fs::write(&s.path, data).unwrap();
            assert!(s.get().is_err());
            assert!(s.update(request(0)).is_err());
            assert_eq!(std::fs::read(&s.path).unwrap(), data);
        }
        let t = Temp::new();
        let s = PreferencesService::new(&t.0);
        s.update(request(0)).unwrap();
        let db = s.open(true).unwrap();
        db.pragma_update(None, "user_version", 2).unwrap();
        assert!(s.get().is_err());
        assert!(s.update(request(1)).is_err());
        assert_eq!(
            db.pragma_query_value(None, "user_version", |r| r.get::<_, u32>(0))
                .unwrap(),
            2
        );
    }
    #[test]
    fn malformed_payload_and_unknown_fields_rejected() {
        let t = Temp::new();
        let s = PreferencesService::new(&t.0);
        s.update(request(0)).unwrap();
        s.open(true)
            .unwrap()
            .execute("UPDATE preferences SET payload='not json'", [])
            .unwrap();
        assert!(s.get().is_err());
        assert!(s.update(request(1)).is_err());
        assert!(serde_json::from_str::<UpdateRequest>(r#"{"expectedRevision":0,"preferences":{"theme":"system","defaultDownloadDirectory":null,"verifyMd5Default":false,"token":"x"}}"#).is_err());
    }
    #[test]
    fn vanished_saved_directory_is_readable_but_requires_explicit_clear() {
        let t = Temp::new();
        let chosen = Temp::new();
        let s = PreferencesService::new(&t.0);
        let mut r = request(0);
        r.preferences.default_download_directory = Some(chosen.0.to_str().unwrap().into());
        let saved = s.update(r).unwrap();
        drop(chosen);
        assert_eq!(s.get().unwrap(), saved);
        assert!(s
            .update(UpdateRequest {
                expected_revision: 1,
                preferences: saved.preferences
            })
            .is_err());
        assert!(s
            .update(request(1))
            .unwrap()
            .preferences
            .default_download_directory
            .is_none());
    }
    #[test]
    fn invalid_directory_does_not_create_settings() {
        let t = Temp::new();
        let s = PreferencesService::new(&t.0);
        for dir in [
            "relative".to_string(),
            t.0.join("missing").to_str().unwrap().into(),
        ] {
            let mut r = request(0);
            r.preferences.default_download_directory = Some(dir);
            assert!(s.update(r).is_err());
            assert!(!s.path.exists());
        }
        assert!(s.update(request(MAX_REVISION)).is_err());
    }
}
