//! Durable storage boundary. No source resolution, network, or legacy-profile import.
#[cfg(all(unix, feature = "experimental-publication-unix"))]
mod publication_host;
#[cfg(all(unix, feature = "experimental-publication-unix"))]
mod publication_transaction;
#[cfg(all(test, unix, feature = "experimental-publication-unix"))]
mod publication_transaction_tests;
use fs2::FileExt;
use sha2::{Digest, Sha256};
use std::{
    fs::{File, OpenOptions},
    path::Path,
};
use task_store::{Store, StoredSource, StoredTask, AUTHORIZATION_REQUIRED_LABEL};

enum Storage {
    Legacy(Store),
    #[cfg(all(unix, feature = "experimental-publication-unix"))]
    Publication {
        store: task_store::publication::PublicationStore,
        snapshot: task_store::publication::PublicationSnapshot,
    },
}
/// Keep the ledger and store identity intact at the startup boundary.
pub enum StartupSnapshot {
    Legacy(Vec<StoredTask>),
    #[cfg(all(unix, feature = "experimental-publication-unix"))]
    Publication(task_store::publication::PublicationSnapshot),
}
pub struct Persistence {
    store: Storage,
    // Held for the entire service lifetime, never unlink the lock inode.
    _owner: File,
    pub revision: u64,
    #[cfg(test)]
    pub fail_commits: bool,
    #[cfg(test)]
    pub fail_at_revision: Option<u64>,
}
impl Drop for Persistence {
    fn drop(&mut self) {
        // Explicit unlock also releases a transient inherited description during
        // a concurrent fork/exec; the service no longer owns execution at Drop.
        let _ = FileExt::unlock(&self._owner);
    }
}
impl Persistence {
    pub fn open(directory: &Path) -> Result<(Self, Vec<StoredTask>), String> {
        let owner = Self::owner(directory)?;
        let store = Store::open(directory.join("transfers-v2.sqlite3"))
            .map_err(|_| "persistence open failed; existing data retained")?;
        let snapshot = store
            .snapshot()
            .map_err(|_| "persistence snapshot invalid; existing data retained")?;
        Ok((
            Self::new(Storage::Legacy(store), owner, snapshot.revision),
            snapshot.tasks,
        ))
    }
    fn new(store: Storage, owner: File, revision: u64) -> Self {
        Self {
            store,
            _owner: owner,
            revision,
            #[cfg(test)]
            fail_commits: false,
            #[cfg(test)]
            fail_at_revision: None,
        }
    }
    fn owner(directory: &Path) -> Result<File, String> {
        if !directory.is_absolute()
            || directory
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir))
        {
            return Err("persistence directory must be explicit and absolute".into());
        }
        std::fs::create_dir_all(directory).map_err(|_| "persistence directory unavailable")?;
        let lock_path = directory.join("transfers.owner.lock");
        if std::fs::symlink_metadata(&lock_path).is_ok_and(|m| m.file_type().is_symlink()) {
            return Err("persistence lock must not be a symlink".into());
        }
        let owner = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(lock_path)
            .map_err(|_| "persistence owner lock unavailable")?;
        owner
            .try_lock_exclusive()
            .map_err(|_| "OwnerBusy: another process owns this transfer store")?;
        Ok(owner)
    }
    #[cfg(all(unix, feature = "experimental-publication-unix"))]
    pub fn open_publication(
        directory: &Path,
        legacy: &Path,
    ) -> Result<(Self, StartupSnapshot), String> {
        use task_store::publication::*;
        // Explicit caller must identify its normal profile. No environmental activation.
        // Reject aliases and symlink ancestors before creating the experimental directory.
        for path in [directory, legacy] {
            if !path.is_absolute()
                || path
                    .components()
                    .any(|c| matches!(c, std::path::Component::ParentDir))
            {
                return Err("CannotRead: explicit absolute profiles required".into());
            }
            for ancestor in path.ancestors() {
                if std::fs::symlink_metadata(ancestor).is_ok_and(|m| m.file_type().is_symlink()) {
                    return Err("CannotRead: symlink profile rejected".into());
                }
            }
        }
        // A real legacy root is mandatory: two missing case-folded tails cannot
        // be proven distinct portably without creating them.
        use std::os::unix::fs::MetadataExt;
        let legacy_meta =
            std::fs::metadata(legacy).map_err(|_| "CannotRead: legacy root must exist")?;
        if !legacy_meta.is_dir() {
            return Err("CannotRead: legacy root must be a directory".into());
        }
        let legacy_canonical =
            std::fs::canonicalize(legacy).map_err(|_| "CannotRead: legacy root unavailable")?;
        let nearest = directory
            .ancestors()
            .find(|p| p.exists())
            .ok_or("CannotRead: profile ancestor unavailable")?;
        let nearest_canonical = std::fs::canonicalize(nearest)
            .map_err(|_| "CannotRead: profile ancestor unavailable")?;
        let resolved = nearest_canonical.join(
            directory
                .strip_prefix(nearest)
                .map_err(|_| "CannotRead: profile ancestor invalid")?,
        );
        let same_identity =
            |a: &std::fs::Metadata, b: &std::fs::Metadata| a.dev() == b.dev() && a.ino() == b.ino();
        let inside_legacy = nearest
            .ancestors()
            .any(|p| std::fs::metadata(p).is_ok_and(|m| same_identity(&m, &legacy_meta)));
        let contains_legacy = std::fs::metadata(directory).is_ok_and(|d| {
            legacy
                .ancestors()
                .any(|p| std::fs::metadata(p).is_ok_and(|m| same_identity(&m, &d)))
        });
        if inside_legacy
            || contains_legacy
            || resolved.starts_with(&legacy_canonical)
            || legacy_canonical.starts_with(&resolved)
            || directory
                .file_name()
                .is_some_and(|n| n == "pro3-isolated-v2")
        {
            return Err("CannotRead: legacy profile rejected".into());
        }
        let db = directory.join("transfers-v2.sqlite3");
        if directory.exists() && !db.exists() {
            let mut entries =
                std::fs::read_dir(directory).map_err(|_| "CannotRead: profile unavailable")?;
            if entries.next().is_some() {
                return Err("CannotRead: new profile must be empty".into());
            }
        }
        // Validate existing DB before touching even the owner inode. Retain a
        // no-follow handle for before/after SQLite identity checks. SQLite itself
        // opens by path: this is a trusted/cooperative-directory guard, not an
        // adversarial rename-race sandbox.
        let db_guard = Self::single_link_file(&db)?;
        let owner_path = directory.join("transfers.owner.lock");
        let existing_owner = Self::single_link_file(&owner_path)?;
        std::fs::create_dir_all(directory).map_err(|_| "CannotRead: profile unavailable")?;
        use std::os::unix::fs::OpenOptionsExt;
        let owner = match existing_owner {
            Some(file) => file,
            None => OpenOptions::new()
                .read(true)
                .write(true)
                .create_new(true)
                .custom_flags(libc::O_NOFOLLOW)
                .open(&owner_path)
                .map_err(|_| "CannotRead: owner unavailable")?,
        };
        Self::check_file_identity(&owner_path, &owner)?;
        owner
            .try_lock_exclusive()
            .map_err(|_| "OwnerBusy: another process owns this transfer store")?;
        Self::check_file_identity(&owner_path, &owner)?;
        if db.exists() {
            // An existing file is never treated as a new database, including a
            // zero-byte or schema0 file. Inspect read-only before the store opener.
            let connection = rusqlite::Connection::open_with_flags(
                &db,
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
            )
            .map_err(|_| "CannotRead: existing database retained")?;
            let version: i64 = connection
                .pragma_query_value(None, "user_version", |r| r.get(0))
                .map_err(|_| "CannotRead: existing database retained")?;
            match version {
                4 => {}
                2 | 3 => return Err("CannotRead: MigrationRequired; data retained".into()),
                _ => return Err("CannotRead: SchemaMismatch; data retained".into()),
            }
        }
        if let Some(file) = &db_guard {
            Self::check_file_identity(&db, file)?;
        }
        let store = PublicationStore::open(&db, PublicationOpenPolicy::CreateOrOpenV4).map_err(
            |e| match e {
                task_store::StoreError::MigrationRequired => {
                    "CannotRead: MigrationRequired; data retained"
                }
                task_store::StoreError::UnsupportedSchema(_) => {
                    "CannotRead: SchemaMismatch; data retained"
                }
                _ => "CannotRead: publication store invalid; data retained",
            },
        )?;
        if let Some(file) = &db_guard {
            Self::check_file_identity(&db, file)?;
        } else {
            Self::single_link_file(&db)?.ok_or("CannotRead: database disappeared")?;
        }
        let snapshot = store
            .snapshot()
            .map_err(|_| "CannotRead: publication snapshot invalid; data retained")?;
        Ok((
            Self::new(
                Storage::Publication {
                    store,
                    snapshot: snapshot.clone(),
                },
                owner,
                snapshot.revision,
            ),
            StartupSnapshot::Publication(snapshot),
        ))
    }
    #[cfg(all(unix, feature = "experimental-publication-unix"))]
    fn single_link_file(path: &Path) -> Result<Option<File>, String> {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        let before = match std::fs::symlink_metadata(path) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err("CannotRead: file metadata unavailable".into()),
        };
        if !before.is_file() || before.nlink() != 1 {
            return Err("CannotRead: linked or nonregular file rejected".into());
        }
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(path)
            .map_err(|_| "CannotRead: nofollow file unavailable")?;
        let after = file
            .metadata()
            .map_err(|_| "CannotRead: file metadata unavailable")?;
        if before.dev() != after.dev() || before.ino() != after.ino() {
            return Err("CannotRead: file changed".into());
        }
        Self::check_file_identity(path, &file)?;
        Ok(Some(file))
    }
    #[cfg(all(unix, feature = "experimental-publication-unix"))]
    fn check_file_identity(path: &Path, file: &File) -> Result<(), String> {
        use std::os::unix::fs::MetadataExt;
        let current =
            std::fs::symlink_metadata(path).map_err(|_| "CannotRead: file metadata unavailable")?;
        let held = file
            .metadata()
            .map_err(|_| "CannotRead: file metadata unavailable")?;
        if !current.is_file()
            || !held.is_file()
            || current.nlink() != 1
            || held.nlink() != 1
            || current.dev() != held.dev()
            || current.ino() != held.ino()
        {
            return Err("CannotRead: file identity or link count changed".into());
        }
        Ok(())
    }
    pub fn is_publication(&self) -> bool {
        match &self.store {
            Storage::Legacy(_) => false,
            #[cfg(all(unix, feature = "experimental-publication-unix"))]
            Storage::Publication { .. } => true,
        }
    }
    pub fn commit(&mut self, tasks: &[StoredTask]) -> Result<u64, String> {
        #[cfg(test)]
        if self.fail_commits || self.fail_at_revision == Some(self.revision) {
            return Err("persistence commit failed (injected)".into());
        }
        let revision = match &mut self.store {
            Storage::Legacy(store) => store
                .commit(self.revision, tasks)
                .map_err(|_| "persistence commit failed; admission stopped")?,
            #[cfg(all(unix, feature = "experimental-publication-unix"))]
            Storage::Publication { store, snapshot } => {
                // B2a cannot admit tasks or discard an existing ledger. B2b must
                // introduce complete typed candidates before relaxing this guard.
                if !tasks.is_empty()
                    || !snapshot.tasks.is_empty()
                    || !snapshot.publications.is_empty()
                {
                    return Err("PublicationNotEnabled: nonempty commit prohibited".into());
                }
                let committed = store
                    .commit(
                        self.revision,
                        &task_store::publication::PublicationCandidate {
                            tasks: vec![],
                            publications: vec![],
                        },
                    )
                    .map_err(|_| "persistence commit failed; admission stopped")?;
                snapshot.revision = committed.revision;
                snapshot.publications = committed.publications;
                committed.revision
            }
        };
        self.revision = revision;
        Ok(revision)
    }
}

/// Only known public archive layouts are executable after restart. Never redact
/// a URL and then execute it. Unknown paths (including localhost) are auth-only.
pub fn classify_source(raw: &str) -> StoredSource {
    if is_public_source(raw) {
        StoredSource::PublicUrl(raw.into())
    } else {
        StoredSource::NeedsAuthorization {
            display_label: AUTHORIZATION_REQUIRED_LABEL.into(),
            source_identity: format!("{:x}", Sha256::digest(raw.as_bytes())),
        }
    }
}
pub fn is_public_source(raw: &str) -> bool {
    let Ok(url) = url::Url::parse(raw) else {
        return false;
    };
    if raw != url.as_str()
        || raw.trim() != raw
        || raw.chars().any(char::is_control)
        || !matches!(url.scheme(), "https" | "http")
        || url.port().is_some()
        || !url.username().is_empty()
        || url[url::Position::BeforeUsername..url::Position::BeforeHost].contains('@')
        || raw
            .split_once("://")
            .is_some_and(|(_, s)| s.split('/').next().unwrap_or("").contains('@'))
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return false;
    }
    let parts: Vec<_> = url.path().trim_start_matches('/').split('/').collect();
    if parts.iter().any(|p| {
        p.is_empty()
            || !p
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    }) {
        return false;
    }
    fn accession(s: &str, prefixes: &[&str]) -> bool {
        prefixes.iter().any(|p| {
            s.strip_prefix(p)
                .is_some_and(|n| n.len() >= 6 && n.bytes().all(|b| b.is_ascii_digit()))
        })
    }
    fn fastq(run: &str, name: &str) -> bool {
        name.strip_prefix(run).is_some_and(|suffix| {
            matches!(
                suffix,
                ".fastq.gz"
                    | "_1.fastq.gz"
                    | "_2.fastq.gz"
                    | ".fq.gz"
                    | "_1.fq.gz"
                    | "_2.fq.gz"
                    | "_f1.fq.gz"
                    | "_r2.fq.gz"
                    | "_f1.fastq.gz"
                    | "_r2.fastq.gz"
            )
        })
    }
    fn gsa_bucket(seg: &str) -> bool {
        seg == "gsa-human"
            || seg == "gsa"
            || seg
                .strip_prefix("gsa")
                .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
    }
    fn insdc_bucket(seg: &str) -> bool {
        seg == "INSDC"
            || seg
                .strip_prefix("INSDC")
                .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
    }
    match url.host_str().unwrap_or("") {
        "download.cncb.ac.cn" | "download2.cncb.ac.cn" | "download.big.ac.cn" => {
            (parts.len() == 4
                && gsa_bucket(parts[0])
                && accession(parts[1], &["HRA", "CRA"])
                && accession(parts[2], &["HRR", "CRR"])
                && !parts[3].is_empty())
                || (parts.len() >= 5 && insdc_bucket(parts[0]))
        }
        "ftp.sra.ebi.ac.uk" => {
            (parts.len() == 5 || parts.len() == 6)
                && parts[0] == "vol1"
                && parts[1] == "fastq"
                && accession(parts[parts.len() - 2], &["SRR", "ERR", "DRR"])
                && fastq(parts[parts.len() - 2], parts[parts.len() - 1])
                && parts[2].len() == 6
                && parts[parts.len() - 2].starts_with(parts[2])
                && parts[2][3..].bytes().all(|b| b.is_ascii_digit())
                && (parts.len() == 5
                    || (parts[3].len() == 3 && parts[3].bytes().all(|b| b.is_ascii_digit())))
        }
        "sra-pub-run-odp.s3.amazonaws.com" => {
            parts.len() == 3
                && parts[0] == "sra"
                && accession(parts[1], &["SRR", "ERR", "DRR"])
                && parts[2] == parts[1]
        }
        "ftp.ncbi.nlm.nih.gov" => parts.len() >= 3 && parts[0] == "geo",
        "zenodo.org" => {
            (parts.len() >= 4 && parts[0] == "records")
                || (parts.len() >= 5 && parts[0] == "api" && parts[1] == "records")
        }
        "huggingface.co" => parts.len() >= 4 && parts.contains(&"resolve"),
        "biodown.ye.aimeals.cn" | "biodown-pro.ye.aimeals.cn" => {
            parts.len() >= 2 && parts[0] == "downloads"
        }
        "github.com" => {
            parts.len() >= 5
                && parts[2] == "releases"
                && parts[3] == "download"
                && matches!(
                    (parts[0], parts[1]),
                    ("sandy9707", "bio-downloader")
                        | ("sandy9707", "BioDownloader-Engine")
                        | ("aria2", "aria2")
                        | ("axel-download-accelerator", "axel")
                )
        }
        "gh-proxy.org" => {
            raw.starts_with("https://gh-proxy.org/https://github.com/sandy9707/bio-downloader/releases/download/")
                || raw.starts_with("https://gh-proxy.org/https://github.com/sandy9707/BioDownloader-Engine/releases/download/")
                || raw.starts_with("https://gh-proxy.org/https://github.com/aria2/aria2/releases/download/")
                || raw.starts_with("https://gh-proxy.org/https://github.com/axel-download-accelerator/axel/releases/download/")
        }
        "curl.se" => parts.len() >= 2 && parts[0] == "windows",
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[cfg(all(unix, feature = "experimental-publication-unix"))]
    fn publication_empty_cas_failure_keeps_snapshot_and_revision() {
        let path = std::fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!("b2a-cas-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(path.with_extension("legacy")).unwrap();
        let (mut persistence, _) =
            Persistence::open_publication(&path, &path.with_extension("legacy")).unwrap();
        assert_eq!(persistence.commit(&[]).unwrap(), 1);
        let before = match &persistence.store {
            Storage::Publication { snapshot, .. } => snapshot.clone(),
            _ => unreachable!(),
        };
        persistence.fail_commits = true;
        assert!(persistence.commit(&[]).is_err());
        assert_eq!(persistence.revision, 1);
        persistence.fail_commits = false;
        let mut competing = task_store::publication::PublicationStore::open(
            path.join("transfers-v2.sqlite3"),
            task_store::publication::PublicationOpenPolicy::CreateOrOpenV4,
        )
        .unwrap();
        competing
            .commit(
                1,
                &task_store::publication::PublicationCandidate {
                    tasks: vec![],
                    publications: vec![],
                },
            )
            .unwrap();
        assert!(persistence.commit(&[]).is_err());
        assert_eq!(persistence.revision, 1);
        match &persistence.store {
            Storage::Publication { snapshot, .. } => assert_eq!(snapshot, &before),
            _ => unreachable!(),
        }
    }
    #[test]
    fn source_allowlist_never_turns_redaction_into_execution() {
        let public = "https://ftp.sra.ebi.ac.uk/vol1/fastq/SRR390/SRR390728/SRR390728_1.fastq.gz";
        assert!(is_public_source(public));
        for raw in [format!("{public}?token=secret"), format!("{public}#secret"), "https://unknown.test/token-secret/file".into(), "https://user:secret@download.cncb.ac.cn/gsa-human/HRA006275/HRR1476867/HRR1476867_f1.fq.gz".into()] {
            let source = classify_source(&raw);
            assert!(matches!(source, StoredSource::NeedsAuthorization { .. }));
            let json = serde_json::to_string(&source).unwrap();
            assert!(!json.contains("secret"));
            assert!(!json.contains("https:"));
        }
    }
}
