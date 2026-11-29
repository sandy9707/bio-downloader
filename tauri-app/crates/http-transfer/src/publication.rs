//! Opt-in local publication protocol. No HTTP or database integration.
//! Blocking writers must run on a blocking worker. Directories must be trusted.
// Deliberately NOT used by native_identity or Guard: identity inspection alone is
// insufficient to enable the Windows publication/durability protocol.
#[cfg(all(unix, feature = "stream-publication-unix"))]
pub(crate) mod stream;
#[cfg(windows)]
pub mod windows_identity;

use crate::{CancellationToken, DownloadRequest};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{Read, Seek, SeekFrom, Write},
    path::PathBuf,
};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PublicationBinding {
    pub store_uuid: String,
    pub task_uuid: String,
    pub publication_uuid: String,
    pub origin_generation: u64,
    /// Host-owned versioned digest of immutable business metadata (never raw secrets).
    pub metadata_digest: String,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", deny_unknown_fields)]
pub enum FileIdentity {
    UnixV1 {
        device: u64,
        inode: u64,
    },
    /// Native helper can observe this identity; Windows publication remains unsupported.
    WindowsV1 {
        volume_serial: u64,
        file_id: [u8; 16],
    },
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PublicationContext {
    pub binding: PublicationBinding,
    pub destination: PathBuf,
    /// SHA256 of URL bytes, NOT a content digest.
    pub source_identity: String,
    pub expected_size: Option<u64>,
    pub expected_md5: Option<String>,
    pub parent_identity: FileIdentity,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PublishedReceipt {
    pub schema: u32,
    pub context: PublicationContext,
    pub bytes: u64,
    pub observed_total: Option<u64>,
    pub md5_verified: bool,
    pub content_sha256: String,
    pub anchor_identity: FileIdentity,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stream_cleanup: Option<StreamCleanupProof>,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StreamCleanupProof {
    pub version: u32,
    pub part_identity: FileIdentity,
    pub journal_identity: FileIdentity,
    pub journal_len: u64,
    pub journal_sha256: String,
    pub receipt_identity: FileIdentity,
}
/// Host assertion, not cryptographic evidence of a DB commit. Construct only AFTER CAS.
#[derive(Clone, Debug)]
pub struct CommittedPublicationAck {
    pub receipt: PublishedReceipt,
    pub committed_revision: u64,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RecoveryDecision {
    NoEvidence,
    PreparedNotPublished(PublishedReceipt),
    OwnedPublished(PublishedReceipt),
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CleanupOutcome {
    Cleaned,
    AlreadyClean,
}
#[derive(Debug, thiserror::Error)]
pub enum PublicationError {
    #[error("invalid publication context")]
    InvalidContext,
    #[error("publication target conflicts with existing data")]
    Conflict,
    #[error("another operation owns the directory or destination")]
    Busy,
    #[error("incomplete publication; preserve for explicit recovery")]
    IncompletePublication,
    #[error("corrupt or unsupported receipt")]
    CorruptReceipt,
    #[error("receipt belongs to another binding")]
    ForeignReceipt,
    #[error("ACK requires a positive committed revision")]
    InvalidAck,
    #[error("receipt is unsupported by this protocol")]
    UnsupportedReceipt,
    #[error("native file identity differs")]
    IdentityMismatch,
    #[error("current full content differs")]
    ContentMismatch,
    #[error("native identity/durability protocol unsupported on this platform")]
    UnsupportedIdentity,
    #[error("hardlink publication unsupported by filesystem")]
    UnsupportedFilesystem,
    #[error("publication may be visible; offline inspection required")]
    PublicationUncertain,
    #[error("cancelled before publication")]
    Cancelled,
    #[error("filesystem operation failed: {0}")]
    Io(#[from] std::io::Error),
    #[error("blocking worker failed")]
    Worker,
}
type Result<T> = std::result::Result<T, PublicationError>;
fn hex(s: &str, n: usize) -> bool {
    s.len() == n
        && s.bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}
fn uuid(s: &str) -> bool {
    s.len() == 36
        && s.bytes().enumerate().all(|(i, b)| {
            if [8, 13, 18, 23].contains(&i) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit() && !b.is_ascii_uppercase()
            }
        })
}
impl PublicationContext {
    /// No binding is issued on unsupported platforms, even if identity inspection works.
    /// Reject before resolving or opening any caller-supplied path.
    #[cfg(not(unix))]
    pub async fn bind(_: PublicationBinding, _: &DownloadRequest) -> Result<Self> {
        Err(PublicationError::UnsupportedIdentity)
    }

    /// Call before committing the binding. The caller supplies durable, random UUIDs.
    #[cfg(unix)]
    pub async fn bind(binding: PublicationBinding, request: &DownloadRequest) -> Result<Self> {
        let request = request.clone();
        blocking(move || {
            let parent = request
                .destination
                .parent()
                .ok_or(PublicationError::InvalidContext)?;
            let parent = std::fs::canonicalize(parent)?;
            let name = request
                .destination
                .file_name()
                .ok_or(PublicationError::InvalidContext)?;
            let directory = File::open(&parent)?;
            let c = Self {
                binding,
                destination: parent.join(name),
                source_identity: format!("{:x}", Sha256::digest(request.url.as_bytes())),
                expected_size: request.size,
                expected_md5: request.md5.map(|s| s.to_ascii_lowercase()),
                parent_identity: native_identity(&directory)?,
            };
            c.validate()?;
            Ok(c)
        })
        .await
    }
    fn validate(&self) -> Result<()> {
        if !uuid(&self.binding.store_uuid)
            || !uuid(&self.binding.task_uuid)
            || !uuid(&self.binding.publication_uuid)
            || !hex(&self.binding.metadata_digest, 64)
            || !hex(&self.source_identity, 64)
            || self.expected_md5.as_ref().is_some_and(|s| !hex(s, 32))
            || !self.destination.is_absolute()
            || self
                .destination
                .file_name()
                .and_then(|s| s.to_str())
                .is_none()
            || self
                .destination
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir))
        {
            return Err(PublicationError::InvalidContext);
        }
        let name = self.destination.file_name().unwrap().to_str().unwrap();
        if name.starts_with(".http-publication-")
            || name == ".http-publication.lock"
            || [
                ".http-transfer.lock",
                ".http-transfer.part",
                ".http-transfer.json",
            ]
            .iter()
            .any(|s| name.ends_with(s))
        {
            return Err(PublicationError::InvalidContext);
        }
        Ok(())
    }
    fn anchor_name(&self) -> String {
        format!(".http-publication-{}.anchor", self.binding.publication_uuid)
    }
    fn receipt_name(&self) -> String {
        format!(".http-publication-{}.json", self.binding.publication_uuid)
    }
    pub fn anchor_path(&self) -> PathBuf {
        self.destination.with_file_name(self.anchor_name())
    }
    pub fn receipt_path(&self) -> PathBuf {
        self.destination.with_file_name(self.receipt_name())
    }
}
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|_| PublicationError::Worker)?
}
#[cfg(unix)]
fn native_identity(f: &File) -> Result<FileIdentity> {
    use std::os::unix::fs::MetadataExt;
    let m = f.metadata()?;
    Ok(FileIdentity::UnixV1 {
        device: m.dev(),
        inode: m.ino(),
    })
}
#[cfg(not(unix))]
fn native_identity(_: &File) -> Result<FileIdentity> {
    Err(PublicationError::UnsupportedIdentity)
}

#[cfg(unix)]
mod platform {
    use super::*;
    use std::{
        ffi::CString,
        os::fd::{AsRawFd, FromRawFd},
    };
    pub(super) struct Guard {
        pub dir: File,
        _directory_lock: Option<File>,
        _target_lock: File,
    }
    fn name(s: &str) -> Result<CString> {
        CString::new(s).map_err(|_| PublicationError::InvalidContext)
    }
    impl Guard {
        pub fn open(c: &PublicationContext) -> Result<Self> {
            use std::os::unix::fs::OpenOptionsExt;
            c.validate()?;
            let dir = std::fs::OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
                .open(
                    c.destination
                        .parent()
                        .ok_or(PublicationError::InvalidContext)?,
                )?;
            if native_identity(&dir)? != c.parent_identity {
                return Err(PublicationError::IdentityMismatch);
            }
            let lock = |n: &str| -> Result<File> {
                let f = Self::open_at(&dir, n, libc::O_RDWR | libc::O_CREAT)?;
                fs2::FileExt::try_lock_exclusive(&f).map_err(|e| {
                    if e.kind() == std::io::ErrorKind::WouldBlock {
                        #[cfg(test)]
                        eprintln!(
                            "publication lock Busy: scope={} cloexec={}",
                            if n == ".http-publication.lock" {
                                "directory"
                            } else {
                                "target"
                            },
                            unsafe { libc::fcntl(f.as_raw_fd(), libc::F_GETFD) } & libc::FD_CLOEXEC
                                != 0
                        );
                        PublicationError::Busy
                    } else {
                        e.into()
                    }
                })?;
                Ok(f)
            };
            let directory_lock = lock(".http-publication.lock")?;
            let target_lock = lock(&format!(
                "{}.http-transfer.lock",
                c.destination.file_name().unwrap().to_str().unwrap()
            ))?;
            Ok(Self {
                dir,
                _directory_lock: Some(directory_lock),
                _target_lock: target_lock,
            })
        }
        #[cfg(feature = "stream-publication-unix")]
        pub fn recheck_parent(&self, c: &PublicationContext) -> Result<()> {
            use std::os::unix::fs::OpenOptionsExt;
            let current = std::fs::OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
                .open(
                    c.destination
                        .parent()
                        .ok_or(PublicationError::InvalidContext)?,
                )
                .map_err(|_| PublicationError::IdentityMismatch)?;
            let held = native_identity(&self.dir)?;
            if held != c.parent_identity || native_identity(&current)? != held {
                return Err(PublicationError::IdentityMismatch);
            }
            Ok(())
        }
        #[cfg(feature = "stream-publication-unix")]
        pub fn release_directory(&mut self) {
            self._directory_lock = None;
        }
        // All participants use try-lock: a public guard encountering our target
        // releases its directory lease immediately. No wait cycle is possible.
        #[cfg(feature = "stream-publication-unix")]
        pub fn try_directory(&mut self) -> Result<()> {
            if self._directory_lock.is_none() {
                let f = Self::open_at(
                    &self.dir,
                    ".http-publication.lock",
                    libc::O_RDWR | libc::O_CREAT,
                )?;
                fs2::FileExt::try_lock_exclusive(&f).map_err(|e| {
                    if e.kind() == std::io::ErrorKind::WouldBlock {
                        PublicationError::Busy
                    } else {
                        e.into()
                    }
                })?;
                self._directory_lock = Some(f);
            }
            Ok(())
        }
        #[cfg(feature = "stream-publication-unix")]
        pub fn append(&self, n: &str) -> Result<File> {
            Self::open_at(&self.dir, n, libc::O_RDWR | libc::O_APPEND)
        }
        fn open_at(dir: &File, n: &str, flags: i32) -> Result<File> {
            let n = name(n)?;
            // SAFETY: owned directory fd and NUL-terminated single-component name.
            let fd = unsafe {
                libc::openat(
                    dir.as_raw_fd(),
                    n.as_ptr(),
                    flags | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK,
                    0o600,
                )
            };
            if fd < 0 {
                return Err(std::io::Error::last_os_error().into());
            }
            let f = unsafe { File::from_raw_fd(fd) };
            if !f.metadata()?.is_file() {
                return Err(PublicationError::Conflict);
            }
            Ok(f)
        }
        pub fn read(&self, n: &str) -> Result<Option<File>> {
            match Self::open_at(&self.dir, n, libc::O_RDONLY) {
                Err(PublicationError::Io(e)) if e.kind() == std::io::ErrorKind::NotFound => {
                    Ok(None)
                }
                other => other.map(Some),
            }
        }
        pub fn create(&self, n: &str) -> Result<File> {
            Self::open_at(&self.dir, n, libc::O_RDWR | libc::O_CREAT | libc::O_EXCL)
        }
        pub fn link(&self, a: &str, b: &str) -> Result<()> {
            let (a, b) = (name(a)?, name(b)?);
            if unsafe {
                libc::linkat(
                    self.dir.as_raw_fd(),
                    a.as_ptr(),
                    self.dir.as_raw_fd(),
                    b.as_ptr(),
                    0,
                )
            } != 0
            {
                let e = std::io::Error::last_os_error();
                if e.kind() == std::io::ErrorKind::AlreadyExists {
                    return Err(PublicationError::Conflict);
                }
                if matches!(
                    e.raw_os_error(),
                    Some(libc::EOPNOTSUPP) | Some(libc::EXDEV) | Some(libc::ENOSYS)
                ) {
                    return Err(PublicationError::UnsupportedFilesystem);
                }
                return Err(e.into());
            }
            Ok(())
        }
        pub fn unlink(&self, n: &str) -> Result<()> {
            let n = name(n)?;
            if unsafe { libc::unlinkat(self.dir.as_raw_fd(), n.as_ptr(), 0) } != 0 {
                return Err(std::io::Error::last_os_error().into());
            }
            Ok(())
        }
        pub fn sync(&self) -> Result<()> {
            self.dir.sync_all()?;
            Ok(())
        }
    }
}
#[cfg(not(unix))]
mod platform {
    use super::*;
    pub(super) struct Guard;
    impl Guard {
        pub fn open(_: &PublicationContext) -> Result<Self> {
            Err(PublicationError::UnsupportedIdentity)
        }
        pub fn read(&self, _: &str) -> Result<Option<File>> {
            Err(PublicationError::UnsupportedIdentity)
        }
        pub fn create(&self, _: &str) -> Result<File> {
            Err(PublicationError::UnsupportedIdentity)
        }
        pub fn link(&self, _: &str, _: &str) -> Result<()> {
            Err(PublicationError::UnsupportedIdentity)
        }
        pub fn unlink(&self, _: &str) -> Result<()> {
            Err(PublicationError::UnsupportedIdentity)
        }
        pub fn sync(&self) -> Result<()> {
            Err(PublicationError::UnsupportedIdentity)
        }
    }
}
use platform::Guard;
fn final_name(c: &PublicationContext) -> &str {
    c.destination.file_name().unwrap().to_str().unwrap()
}
#[cfg(test)]
thread_local! { static FINGERPRINT_COUNT: std::cell::Cell<usize> = const { std::cell::Cell::new(0) }; }
fn fingerprint(f: &mut File) -> Result<(u64, String, String)> {
    #[cfg(test)]
    FINGERPRINT_COUNT.with(|n| n.set(n.get() + 1));
    let before = f.metadata()?;
    let identity = native_identity(f)?;
    f.seek(SeekFrom::Start(0))?;
    let mut sha = Sha256::new();
    let mut md5 = md5::Md5::new();
    let mut size = 0;
    let mut buf = [0u8; 65536];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        size += n as u64;
        sha.update(&buf[..n]);
        md5.update(&buf[..n]);
    }
    let after = f.metadata()?;
    if identity != native_identity(f)?
        || before.len() != after.len()
        || before.modified()? != after.modified()?
        || size != after.len()
    {
        return Err(PublicationError::ContentMismatch);
    }
    Ok((
        size,
        format!("{:x}", sha.finalize()),
        format!("{:x}", md5.finalize()),
    ))
}
fn verify(f: &mut File, r: &PublishedReceipt) -> Result<()> {
    if native_identity(f)? != r.anchor_identity {
        return Err(PublicationError::IdentityMismatch);
    }
    let (size, sha, md5) = fingerprint(f)?;
    if size != r.bytes
        || sha != r.content_sha256
        || r.context.expected_size.is_some_and(|n| n != size)
        || r.observed_total.is_some_and(|n| n != size)
        || r.context.expected_md5.as_ref().is_some_and(|s| s != &md5)
        || r.md5_verified != r.context.expected_md5.is_some()
    {
        return Err(PublicationError::ContentMismatch);
    }
    Ok(())
}
fn validate_receipt(r: &PublishedReceipt) -> Result<()> {
    if !hex(&r.content_sha256, 64)
        || serde_json::to_vec(r)
            .map_err(|_| PublicationError::CorruptReceipt)?
            .len()
            > 65536
    {
        return Err(PublicationError::CorruptReceipt);
    }
    match (r.schema, &r.stream_cleanup) {
        (1, None) => Ok(()),
        (2, Some(p)) => {
            if p.version != 1 {
                return Err(PublicationError::UnsupportedReceipt);
            }
            if !(1..=65536).contains(&p.journal_len) || !hex(&p.journal_sha256, 64) {
                return Err(PublicationError::CorruptReceipt);
            }
            if p.part_identity != r.anchor_identity {
                return Err(PublicationError::IdentityMismatch);
            }
            let FileIdentity::UnixV1 { device, .. } = r.context.parent_identity else {
                return Err(PublicationError::UnsupportedReceipt);
            };
            for id in [&p.part_identity, &p.journal_identity, &p.receipt_identity] {
                if !matches!(id, FileIdentity::UnixV1 { device: d, .. } if *d == device) {
                    return Err(PublicationError::IdentityMismatch);
                }
            }
            Ok(())
        }
        _ => Err(PublicationError::UnsupportedReceipt),
    }
}
fn read_receipt(g: &Guard, c: &PublicationContext) -> Result<Option<(File, PublishedReceipt)>> {
    let Some(mut f) = g.read(&c.receipt_name())? else {
        return Ok(None);
    };
    if f.metadata()?.len() > 65536 {
        return Err(PublicationError::CorruptReceipt);
    }
    let mut bytes = Vec::new();
    (&mut f).take(65537).read_to_end(&mut bytes)?;
    if bytes.len() > 65536 {
        return Err(PublicationError::CorruptReceipt);
    }
    let r: PublishedReceipt =
        serde_json::from_slice(&bytes).map_err(|_| PublicationError::CorruptReceipt)?;
    if r.context != *c {
        return Err(PublicationError::ForeignReceipt);
    }
    validate_receipt(&r)?;
    if let Some(proof) = &r.stream_cleanup {
        if native_identity(&f)? != proof.receipt_identity {
            return Err(PublicationError::IdentityMismatch);
        }
    }
    Ok(Some((f, r)))
}
fn inspect(g: &Guard, c: &PublicationContext) -> Result<RecoveryDecision> {
    let Some((_, r)) = read_receipt(g, c)? else {
        if g.read(final_name(c))?.is_some() {
            return Err(PublicationError::Conflict);
        }
        if g.read(&c.anchor_name())?.is_some() {
            return Err(PublicationError::IncompletePublication);
        }
        return Ok(RecoveryDecision::NoEvidence);
    };
    let mut anchor = g
        .read(&c.anchor_name())?
        .ok_or(PublicationError::IncompletePublication)?;
    verify(&mut anchor, &r)?;
    if let Some(mut final_file) = g.read(final_name(c))? {
        verify(&mut final_file, &r)?;
        g.sync()?;
        Ok(RecoveryDecision::OwnedPublished(r))
    } else {
        Ok(RecoveryDecision::PreparedNotPublished(r))
    }
}
/// Offline, no cleanup, no HTTP, no final creation. Directory fsync confirms visible links.
pub async fn inspect_publication(c: &PublicationContext) -> Result<RecoveryDecision> {
    let c = c.clone();
    blocking(move || {
        let g = Guard::open(&c)?;
        inspect(&g, &c)
    })
    .await
}

/// Fresh owned anchor. Keep on a blocking worker; never wraps/adopts a legacy partial.
/// Drop preserves all bytes, including incomplete anchors. No automatic cleanup.
pub struct OwnedPublication {
    guard: Guard,
    context: PublicationContext,
    file: File,
}
impl OwnedPublication {
    pub fn create(context: PublicationContext) -> Result<Self> {
        let guard = Guard::open(&context)?;
        if !matches!(inspect(&guard, &context)?, RecoveryDecision::NoEvidence) {
            return Err(PublicationError::Conflict);
        }
        // Never migrate old HTTP engine state into the ownership protocol.
        for suffix in [".http-transfer.part", ".http-transfer.json"] {
            if guard
                .read(&format!("{}{suffix}", final_name(&context)))?
                .is_some()
            {
                return Err(PublicationError::Conflict);
            }
        }
        let file = guard.create(&context.anchor_name())?;
        guard.sync()?;
        Ok(Self {
            guard,
            context,
            file,
        })
    }
    /// Durable prepared receipt BEFORE any final hardlink. Full re-read SHA256 + optional MD5.
    pub fn prepare(mut self, observed_total: Option<u64>) -> Result<PublishedReceipt> {
        self.file.flush()?;
        self.file.sync_all()?;
        let (bytes, content_sha256, actual_md5) = fingerprint(&mut self.file)?;
        if self.context.expected_size.is_some_and(|n| n != bytes)
            || observed_total.is_some_and(|n| n != bytes)
            || self
                .context
                .expected_md5
                .as_ref()
                .is_some_and(|m| m != &actual_md5)
        {
            return Err(PublicationError::ContentMismatch);
        }
        let r = PublishedReceipt {
            schema: 1,
            md5_verified: self.context.expected_md5.is_some(),
            context: self.context.clone(),
            bytes,
            observed_total,
            content_sha256,
            anchor_identity: native_identity(&self.file)?,
            stream_cleanup: None,
        };
        let mut receipt = self.guard.create(&self.context.receipt_name())?;
        receipt
            .write_all(&serde_json::to_vec(&r).map_err(|_| PublicationError::CorruptReceipt)?)?;
        receipt.sync_all()?;
        self.guard.sync()?;
        Ok(r)
    }
}
impl Write for OwnedPublication {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.file.write(buf)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.file.flush()
    }
}
/// Explicit local continuation, never HTTP. Cancellation is checked before hardlink;
/// a link already created wins over late cancellation.
pub async fn publish_prepared(
    c: &PublicationContext,
    token: &CancellationToken,
) -> Result<PublishedReceipt> {
    let c = c.clone();
    let token = token.clone();
    blocking(move || {
        let g = Guard::open(&c)?;
        let r = match inspect(&g, &c)? {
            RecoveryDecision::OwnedPublished(r) => return Ok(r),
            RecoveryDecision::PreparedNotPublished(r) => r,
            RecoveryDecision::NoEvidence => return Err(PublicationError::IncompletePublication),
        };
        if token.is_cancelled() {
            return Err(PublicationError::Cancelled);
        }
        // A recovered receipt must be durable again before link, even if its prior sync failed.
        let (receipt, _) = read_receipt(&g, &c)?.ok_or(PublicationError::IncompletePublication)?;
        receipt.sync_all()?;
        g.read(&c.anchor_name())?
            .ok_or(PublicationError::IncompletePublication)?
            .sync_all()?;
        g.sync()?;
        if token.is_cancelled() {
            return Err(PublicationError::Cancelled);
        }
        g.link(&c.anchor_name(), final_name(&c))?;
        match inspect(&g, &c) {
            Ok(RecoveryDecision::OwnedPublished(_)) => Ok(r),
            _ => Err(PublicationError::PublicationUncertain),
        }
    })
    .await
}
/// Offline stream cleanup after caller has durably committed the complete schema-2 receipt.
/// Non-Unix rejects before validation, locks, path access or worker creation.
#[cfg(feature = "stream-publication-unix")]
pub async fn ack_stream_publication(
    c: &PublicationContext,
    ack: &CommittedPublicationAck,
) -> Result<CleanupOutcome> {
    #[cfg(not(unix))]
    {
        let _ = (c, ack);
        Err(PublicationError::UnsupportedIdentity)
    }
    #[cfg(unix)]
    {
        let c = c.clone();
        let ack = ack.clone();
        blocking(move || stream::ack(&c, &ack)).await
    }
}

/// Idempotent after host commit. Never removes final. Requires the full committed receipt
/// so crashes between either unlink can be retried without trusting a missing sidecar.
pub async fn ack_publication(ack: &CommittedPublicationAck) -> Result<CleanupOutcome> {
    let ack = ack.clone();
    blocking(move || {
        if ack.committed_revision == 0 {
            return Err(PublicationError::InvalidAck);
        }
        let r = &ack.receipt;
        let c = &r.context;
        c.validate()?;
        if r.schema != 1 || r.stream_cleanup.is_some() {
            return Err(PublicationError::UnsupportedReceipt);
        }
        validate_receipt(r)?;
        let g = Guard::open(c)?;
        for suffix in [".http-transfer.part", ".http-transfer.json"] {
            if g.read(&format!("{}{suffix}", final_name(c)))?.is_some() {
                return Err(PublicationError::UnsupportedReceipt);
            }
        }
        let mut final_file = g.read(final_name(c))?.ok_or(PublicationError::Conflict)?;
        verify(&mut final_file, r)?;
        let receipt = read_receipt(&g, c)?;
        if receipt.as_ref().is_some_and(|(_, stored)| stored != r) {
            return Err(PublicationError::ForeignReceipt);
        }
        let anchor = g.read(&c.anchor_name())?;
        if let Some(mut f) = anchor.as_ref().map(File::try_clone).transpose()? {
            verify(&mut f, r)?;
        }
        let changed = anchor.is_some() || receipt.is_some();
        // Re-open each entry immediately before deletion under cooperative directory lock.
        if let Some(f) = anchor {
            let current = g
                .read(&c.anchor_name())?
                .ok_or(PublicationError::IdentityMismatch)?;
            if native_identity(&current)? != native_identity(&f)? {
                return Err(PublicationError::IdentityMismatch);
            }
            g.unlink(&c.anchor_name())?;
            g.sync()?;
        }
        if let Some((f, _)) = receipt {
            let current = g
                .read(&c.receipt_name())?
                .ok_or(PublicationError::IdentityMismatch)?;
            if native_identity(&current)? != native_identity(&f)? {
                return Err(PublicationError::IdentityMismatch);
            }
            g.unlink(&c.receipt_name())?;
            g.sync()?;
        }
        g.sync()?;
        Ok(if changed {
            CleanupOutcome::Cleaned
        } else {
            CleanupOutcome::AlreadyClean
        })
    })
    .await
}
