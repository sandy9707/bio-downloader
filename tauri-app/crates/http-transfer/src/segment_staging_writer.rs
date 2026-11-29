//! Isolated staging experiment, NOT a production writer. An explicit default-off
//! feature offers an experimental directory factory; path checks are not authorization.
//! Synchronous syscalls block the polling thread and cannot be interrupted by cancel.
//! Proof describes one held inode at verification time, not directory durability,
//! trusted source content, whole-file MD5, recovery, or publication. Drop only closes.
use super::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StagingError {
    UnsupportedWindowsBeforeIo,
    UnsupportedPlatformBeforeIo,
    Cancelled,
    RootCreate,
    RootOwnership,
    Identity,
    PartExists,
    PartCreate,
    Write,
    Flush,
    SyncData,
    Reread,
    LengthMismatch,
    DigestMismatch,
    FileChanged,
    Planning,
    Budget,
    Reader(ReaderError),
}
pub fn platform_gate() -> Result<(), StagingError> {
    #[cfg(windows)]
    {
        Err(StagingError::UnsupportedWindowsBeforeIo)
    }
    #[cfg(all(not(unix), not(windows)))]
    {
        Err(StagingError::UnsupportedPlatformBeforeIo)
    }
    #[cfg(unix)]
    {
        Ok(())
    }
}
#[cfg(unix)]
pub use unix::{
    AssemblyError, FreshRoot, HeldAssemblyVerified, HeldPair, HeldStageError, Md5Evidence,
    PairError, PublicationStagingOwner, SegmentDiskVerified, SyntheticTempOwner,
};

#[cfg(all(unix, feature = "experimental-segmented-runner"))]
pub use unix::ExperimentalOutputError;

#[cfg(unix)]
mod unix {
    use super::*;
    use crate::range_foundation::{
        BodyCoverageComplete, CoverageCollector, CoverageError, SegmentPlan,
    };
    use sha2::{Digest, Sha256};
    use std::{
        ffi::{CStr, CString},
        fs::File,
        io::{Read, Seek, SeekFrom, Write},
        os::{
            fd::{AsRawFd, FromRawFd},
            unix::fs::MetadataExt,
        },
    };
    fn cancelled(t: &CancellationToken) -> Result<(), StagingError> {
        if t.is_cancelled() {
            Err(StagingError::Cancelled)
        } else {
            Ok(())
        }
    }
    fn name(s: &str) -> CString {
        CString::new(s).expect("internal basename")
    }
    fn open_at(parent: &File, n: &CStr, flags: i32, mode: u32) -> std::io::Result<File> {
        // SAFETY: live directory fd, NUL-terminated basename, owned returned fd.
        let fd = unsafe {
            libc::openat(
                parent.as_raw_fd(),
                n.as_ptr(),
                flags | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                mode as libc::c_uint,
            )
        };
        if fd < 0 {
            Err(std::io::Error::last_os_error())
        } else {
            Ok(unsafe { File::from_raw_fd(fd) })
        }
    }
    fn identity(f: &File) -> Result<(u64, u64), StagingError> {
        let m = f.metadata().map_err(|_| StagingError::Identity)?;
        Ok((m.dev(), m.ino()))
    }
    fn entry(parent: &File, n: &CStr, held: &File) -> Result<(), StagingError> {
        // Metadata-only nofollow check; never reopen a part for content I/O.
        let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
        let rc = unsafe {
            libc::fstatat(
                parent.as_raw_fd(),
                n.as_ptr(),
                stat.as_mut_ptr(),
                libc::AT_SYMLINK_NOFOLLOW,
            )
        };
        if rc != 0 {
            return Err(StagingError::Identity);
        }
        let stat = unsafe { stat.assume_init() };
        if stat.st_mode & libc::S_IFMT == libc::S_IFLNK
            || (stat.st_dev as u64, stat.st_ino) != identity(held)?
        {
            return Err(StagingError::Identity);
        }
        Ok(())
    }
    fn directory(f: &File) -> Result<(), StagingError> {
        let m = f.metadata().map_err(|_| StagingError::RootOwnership)?;
        if !m.is_dir() || m.uid() != unsafe { libc::geteuid() } || m.mode() & 0o777 != 0o700 {
            return Err(StagingError::RootOwnership);
        }
        Ok(())
    }
    fn new_dir(parent: &File, n: &CStr) -> Result<File, StagingError> {
        if unsafe { libc::mkdirat(parent.as_raw_fd(), n.as_ptr(), 0o700) } != 0 {
            return Err(StagingError::RootCreate);
        }
        let f = open_at(parent, n, libc::O_RDONLY | libc::O_DIRECTORY, 0)
            .map_err(|_| StagingError::RootCreate)?;
        directory(&f)?;
        entry(parent, n, &f)?;
        Ok(f)
    }
    #[cfg(feature = "experimental-segmented-runner")]
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub enum ExperimentalOutputError {
        InvalidParent,
        UnsafePath,
        ParentOwnership,
        ParentChain,
        Entropy,
        LeafCreate,
        Identity,
    }
    #[cfg(feature = "experimental-segmented-runner")]
    fn experimental_directory(f: &File, final_parent: bool) -> Result<(), StagingError> {
        let m = f.metadata().map_err(|_| StagingError::RootOwnership)?;
        let uid = unsafe { libc::geteuid() };
        if !m.is_dir()
            || (final_parent && (m.uid() != uid || m.mode() & 0o7777 != 0o700))
            || (!final_parent && ((m.uid() != 0 && m.uid() != uid) || m.mode() & 0o022 != 0))
        {
            return Err(StagingError::RootOwnership);
        }
        Ok(())
    }
    /// No From, Deserialize, path getter, or writable fd escape. The default-off
    /// experimental factory expresses caller intent, not production authorization.
    pub struct SyntheticTempOwner {
        anchor: File,
        anchor_chain: Vec<(File, CString, File)>,
        parent: File,
        parent_name: CString,
    }
    impl SyntheticTempOwner {
        #[cfg(feature = "experimental-segmented-runner")]
        pub fn create_experimental_output(
            explicit_parent: &std::path::Path,
        ) -> Result<Self, ExperimentalOutputError> {
            use ExperimentalOutputError as E;
            let raw = explicit_parent.as_os_str().as_encoded_bytes();
            if raw.len() > 4096 || !raw.starts_with(b"/") || raw.len() == 1 {
                return Err(E::InvalidParent);
            }
            let components: Vec<_> = raw[1..].split(|b| *b == b'/').collect();
            if components.len() > 64
                || components
                    .iter()
                    .any(|c| c.is_empty() || *c == b"." || *c == b".." || c.contains(&0))
            {
                return Err(E::InvalidParent);
            }
            let mut anchor = File::open("/").map_err(|_| E::ParentChain)?;
            experimental_directory(&anchor, false).map_err(|_| E::UnsafePath)?;
            let mut anchor_chain = Vec::new();
            for c in components {
                let n = CString::new(c).map_err(|_| E::InvalidParent)?;
                let next = open_at(&anchor, &n, libc::O_RDONLY | libc::O_DIRECTORY, 0)
                    .map_err(|_| E::ParentChain)?;
                experimental_directory(&next, false).map_err(|_| E::UnsafePath)?;
                entry(&anchor, &n, &next).map_err(|_| E::Identity)?;
                anchor_chain.push((anchor, n, next.try_clone().map_err(|_| E::ParentChain)?));
                anchor = next;
            }
            experimental_directory(&anchor, true).map_err(|_| E::ParentOwnership)?;
            let mut nonce = [0u8; 16];
            // OS entropy only; one attempt, no caller-selected name or reuse.
            if unsafe { libc::getentropy(nonce.as_mut_ptr().cast(), nonce.len()) } != 0 {
                return Err(E::Entropy);
            }
            let label = format!(
                "segmented-experiment-{}",
                nonce.iter().map(|b| format!("{b:02x}")).collect::<String>()
            );
            let parent_name = name(&label);
            let parent = new_dir(&anchor, &parent_name).map_err(|_| E::LeafCreate)?;
            let owner = Self {
                anchor,
                anchor_chain,
                parent,
                parent_name,
            };
            owner.check().map_err(|_| E::Identity)?;
            Ok(owner)
        }
        #[cfg(feature = "experimental-segmented-runner")]
        pub fn experimental_leaf_label(&self) -> &str {
            // Every normal constructor creates this ASCII basename internally.
            self.parent_name
                .to_str()
                .unwrap_or("invalid-internal-label")
        }
        fn check(&self) -> Result<(), StagingError> {
            #[cfg(feature = "experimental-segmented-runner")]
            if self
                .parent_name
                .as_bytes()
                .starts_with(b"segmented-experiment-")
            {
                // Private constructor provenance; old test-only owners keep their
                // original checks. There is no public switch to disable this path.
                for (parent, _, held) in &self.anchor_chain {
                    experimental_directory(parent, false)?;
                    experimental_directory(held, false)?;
                }
                experimental_directory(&self.anchor, true)?;
                experimental_directory(&self.parent, true)?;
            }
            for (parent, name, held) in &self.anchor_chain {
                entry(parent, name, held)?;
            }
            directory(&self.parent)?;
            entry(&self.anchor, &self.parent_name, &self.parent)
        }
        pub fn fresh_root(&self, token: &CancellationToken) -> Result<FreshRoot<'_>, StagingError> {
            platform_gate()?;
            cancelled(token)?;
            self.check()?;
            // Exactly one root per owner: even an empty existing root is rejected.
            let n = name("run");
            let dir = new_dir(&self.parent, &n)?;
            Ok(FreshRoot {
                owner: self,
                dir,
                name: n,
                resource_key: std::sync::Mutex::new(None),
                #[cfg(test)]
                fault: std::cell::Cell::new(Fault::None),
                #[cfg(test)]
                writes: std::cell::Cell::new(0),
                #[cfg(test)]
                assembly_fault: std::cell::Cell::new(AssemblyFault::None),
            })
        }
    }
    // Separate capability: issued only by the trusted explicit-store host. The
    // path is appdata, never a task destination or an IPC-selected staging path.
    pub struct PublicationStagingOwner {
        chain: Vec<(File, CString, File)>,
        store: File,
        staging: File,
    }
    trait StagingOwner {
        fn check(&self) -> Result<(), StagingError>;
        fn parent(&self) -> &File;
    }
    impl StagingOwner for SyntheticTempOwner {
        fn check(&self) -> Result<(), StagingError> {
            SyntheticTempOwner::check(self)
        }
        fn parent(&self) -> &File {
            &self.parent
        }
    }
    fn trusted_directory(f: &File, owned: bool) -> Result<(), StagingError> {
        let m = f.metadata().map_err(|_| StagingError::RootOwnership)?;
        let uid = unsafe { libc::geteuid() };
        if !m.is_dir() || (m.uid() != uid && (owned || m.uid() != 0)) || m.mode() & 0o022 != 0 {
            return Err(StagingError::RootOwnership);
        }
        Ok(())
    }
    fn trusted_child(parent: &File, child: &File) -> Result<(), StagingError> {
        if trusted_directory(child, false).is_ok() {
            return Ok(());
        }
        // macOS root:wheel mount roots may be 0775. This trusts privileged
        // root/wheel administrators; it is not a sandbox against them.
        #[cfg(target_os = "macos")]
        {
            let p = parent.metadata().map_err(|_| StagingError::Identity)?;
            let m = child.metadata().map_err(|_| StagingError::Identity)?;
            if m.is_dir()
                && m.uid() == 0
                && m.gid() == 0
                && m.mode() & 0o002 == 0
                && p.dev() != m.dev()
            {
                return Ok(());
            }
        }
        Err(StagingError::RootOwnership)
    }
    impl PublicationStagingOwner {
        pub fn open_store(appdata: &std::path::Path) -> Result<Self, StagingError> {
            let raw = appdata.as_os_str().as_encoded_bytes();
            if !raw.starts_with(b"/") || raw.len() < 2 || raw.len() > 4096 {
                return Err(StagingError::RootOwnership);
            }
            let mut held = File::open("/").map_err(|_| StagingError::RootOwnership)?;
            trusted_directory(&held, false)?;
            let mut chain = Vec::new();
            for c in raw[1..].split(|b| *b == b'/') {
                if c.is_empty() || c == b"." || c == b".." {
                    return Err(StagingError::RootOwnership);
                }
                let n = CString::new(c).map_err(|_| StagingError::RootOwnership)?;
                let next = open_at(&held, &n, libc::O_RDONLY | libc::O_DIRECTORY, 0)
                    .map_err(|_| StagingError::RootOwnership)?;
                trusted_child(&held, &next)?;
                entry(&held, &n, &next)?;
                chain.push((
                    held,
                    n,
                    next.try_clone().map_err(|_| StagingError::Identity)?,
                ));
                held = next;
            }
            directory(&held)?;
            let n = name(".staging");
            let rc = unsafe { libc::mkdirat(held.as_raw_fd(), n.as_ptr(), 0o700) };
            if rc != 0
                && std::io::Error::last_os_error().kind() != std::io::ErrorKind::AlreadyExists
            {
                return Err(StagingError::RootCreate);
            }
            let staging = open_at(&held, &n, libc::O_RDONLY | libc::O_DIRECTORY, 0)
                .map_err(|_| StagingError::RootOwnership)?;
            directory(&staging)?;
            entry(&held, &n, &staging)?;
            let owner = Self {
                chain,
                store: held,
                staging,
            };
            owner.check()?;
            Ok(owner)
        }
        fn check(&self) -> Result<(), StagingError> {
            for (p, n, child) in &self.chain {
                trusted_child(p, child)?;
                entry(p, n, child)?;
            }
            directory(&self.store)?;
            directory(&self.staging)?;
            entry(&self.store, &name(".staging"), &self.staging)
        }
        pub fn fresh_task(
            &self,
            token: &CancellationToken,
        ) -> Result<PublicationTaskStaging<'_>, StagingError> {
            cancelled(token)?;
            self.check()?;
            let mut nonce = [0u8; 16];
            if unsafe { libc::getentropy(nonce.as_mut_ptr().cast(), nonce.len()) } != 0 {
                return Err(StagingError::RootCreate);
            }
            let label = name(&nonce.iter().map(|b| format!("{b:02x}")).collect::<String>());
            let leaf = new_dir(&self.staging, &label)?;
            Ok(PublicationTaskStaging {
                owner: self,
                label,
                leaf,
            })
        }
    }
    pub struct PublicationTaskStaging<'a> {
        owner: &'a PublicationStagingOwner,
        label: CString,
        leaf: File,
    }
    impl StagingOwner for PublicationTaskStaging<'_> {
        fn check(&self) -> Result<(), StagingError> {
            self.owner.check()?;
            directory(&self.leaf)?;
            entry(&self.owner.staging, &self.label, &self.leaf)
        }
        fn parent(&self) -> &File {
            &self.leaf
        }
    }
    impl PublicationTaskStaging<'_> {
        pub fn fresh_root(&self, token: &CancellationToken) -> Result<FreshRoot<'_>, StagingError> {
            cancelled(token)?;
            self.check()?;
            let n = name("run");
            let dir = new_dir(&self.leaf, &n)?;
            Ok(FreshRoot {
                owner: self,
                dir,
                name: n,
                resource_key: std::sync::Mutex::new(None),
                #[cfg(test)]
                fault: std::cell::Cell::new(Fault::None),
                #[cfg(test)]
                writes: std::cell::Cell::new(0),
                #[cfg(test)]
                assembly_fault: std::cell::Cell::new(AssemblyFault::None),
            })
        }
    }
    pub struct FreshRoot<'a> {
        owner: &'a dyn StagingOwner,
        dir: File,
        name: CString,
        resource_key: std::sync::Mutex<Option<String>>,
        #[cfg(test)]
        fault: std::cell::Cell<Fault>,
        #[cfg(test)]
        writes: std::cell::Cell<usize>,
        #[cfg(test)]
        assembly_fault: std::cell::Cell<AssemblyFault>,
    }
    impl FreshRoot<'_> {
        fn bind_resource(&self, key: &str) -> Result<(), StagingError> {
            let mut bound = self
                .resource_key
                .lock()
                .map_err(|_| StagingError::Identity)?;
            match bound.as_ref() {
                Some(existing) if existing != key => Err(StagingError::Identity),
                Some(_) => Ok(()),
                None => {
                    *bound = Some(key.to_owned());
                    Ok(())
                }
            }
        }
        fn check(&self) -> Result<(), StagingError> {
            self.owner.check()?;
            directory(&self.dir)?;
            entry(self.owner.parent(), &self.name, &self.dir)
        }
        fn part(&self, index: usize) -> Result<HeldSink<'_>, StagingError> {
            self.check()?;
            let slot = match index {
                0 => SegmentSlot::Zero,
                1 => SegmentSlot::One,
                _ => return Err(StagingError::Planning),
            };
            let n = name(match slot {
                SegmentSlot::Zero => "seg-0.part",
                SegmentSlot::One => "seg-1.part",
            });
            let file = open_at(
                &self.dir,
                &n,
                libc::O_RDWR | libc::O_CREAT | libc::O_EXCL,
                0o600,
            )
            .map_err(|e| {
                if e.kind() == std::io::ErrorKind::AlreadyExists {
                    StagingError::PartExists
                } else {
                    StagingError::PartCreate
                }
            })?;
            regular(&file)?;
            if file.metadata().map_err(|_| StagingError::Identity)?.len() != 0 {
                return Err(StagingError::Identity);
            }
            Ok(HeldSink {
                root: self,
                file,
                name: n,
                slot,
                #[cfg(test)]
                fault: self.fault.get(),
                #[cfg(test)]
                writes: 0,
            })
        }
    }
    fn regular(f: &File) -> Result<(), StagingError> {
        let m = f.metadata().map_err(|_| StagingError::Identity)?;
        if !m.is_file() || m.nlink() != 1 || m.uid() != unsafe { libc::geteuid() } {
            return Err(StagingError::Identity);
        }
        Ok(())
    }
    #[derive(PartialEq, Eq)]
    enum SegmentSlot {
        Zero,
        One,
    }
    struct HeldSink<'r> {
        root: &'r FreshRoot<'r>,
        file: File,
        name: CString,
        slot: SegmentSlot,
        #[cfg(test)]
        fault: Fault,
        #[cfg(test)]
        writes: usize,
    }
    impl ChunkSink for HeldSink<'_> {
        type Error = StagingError;
        fn check(&self, t: &CancellationToken) -> Result<(), StagingError> {
            cancelled(t)
        }
        fn write_accepted(&mut self, bytes: &[u8]) -> Result<(), StagingError> {
            #[cfg(test)]
            {
                self.writes += 1;
                self.root.writes.set(self.root.writes.get() + 1);
                if self.fault == Fault::Write {
                    self.file
                        .write_all(&bytes[..bytes.len().min(1)])
                        .map_err(|_| StagingError::Write)?;
                    // Test-only fd replacement: preserve actual prefix/inode, then a
                    // real write syscall on a read-only descriptor must fail EBADF.
                    self.file = open_at(&self.root.dir, &self.name, libc::O_RDONLY, 0).unwrap();
                }
            }
            self.file.write_all(bytes).map_err(|_| StagingError::Write)
        }
    }
    /// Owns the closed-to-callers file and borrows both original resource and root.
    /// Not Clone/Copy/Debug/Serialize; no public constructor or From<ValidatedSegment>.
    pub struct SegmentDiskVerified<'o, 'r> {
        body: ValidatedSegment<'o>,
        _root: &'r FreshRoot<'r>,
        _file: File,
        slot: SegmentSlot,
        disk_sha: [u8; 32],
        inode: (u64, u64),
    }
    impl SegmentDiskVerified<'_, '_> {
        pub fn range(&self) -> ByteRange {
            self.body.range()
        }
        pub fn length(&self) -> u64 {
            self.body.observed_body_length()
        }
        pub fn disk_sha256(&self) -> &[u8; 32] {
            &self.disk_sha
        }
        pub fn file_identity(&self) -> (u64, u64) {
            self.inode
        }
    }
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum PairError {
        RootMismatch,
        DuplicateFile,
        SlotMismatch,
        LengthMismatch,
        DigestBindingMismatch,
        Coverage(CoverageError),
    }
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum HeldStageError {
        Stage(StagingError),
        Pair(PairError),
    }
    struct HeldSegment<'r> {
        _root: &'r FreshRoot<'r>,
        _file: File,
        _slot: SegmentSlot,
        range: ByteRange,
        length: u64,
        _disk_sha: [u8; 32],
        _inode: (u64, u64),
    }
    /// Owns the original files and borrows the original root and capability.
    /// Pairing is not a freshness check: no assembly or whole-file digest exists.
    /// No public constructor, Clone, handle/path escape, or mutable access.
    pub struct HeldPair<'o, 'r> {
        owner: &'o OwnedProbedResource,
        coverage: BodyCoverageComplete<'o>,
        _root: &'r FreshRoot<'r>,
        segments: [HeldSegment<'r>; 2],
    }
    impl HeldPair<'_, '_> {
        pub fn ranges(&self) -> [ByteRange; 2] {
            self.segments.each_ref().map(|s| s.range)
        }
        pub fn lengths(&self) -> [u64; 2] {
            self.segments.each_ref().map(|s| s.length)
        }
        pub fn total(&self) -> u64 {
            self.coverage.total()
        }
    }
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum AssemblyError {
        Cancelled,
        RootIdentity,
        SourceIdentity,
        OutputIdentity,
        InvalidPair,
        OutputExists,
        OutputCreate,
        SourceRead,
        SourceLengthMismatch,
        SourceDigestMismatch,
        SourceChanged,
        Write,
        Flush,
        SyncData,
        OutputRead,
        OutputLengthMismatch,
        OutputDigestMismatch,
        OutputChanged,
        ExpectedMd5Mismatch,
        Arithmetic,
    }
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum Md5Evidence {
        NotRequested,
        Verified { actual: [u8; 16] },
    }
    /// One verification-time observation, not publication or immutable storage.
    /// Holds the original output and capability/root borrows; drop only closes.
    pub struct HeldAssemblyVerified<'o, 'r> {
        owner: &'o OwnedProbedResource,
        _file: File,
        _root: &'r FreshRoot<'r>,
        coverage: BodyCoverageComplete<'o>,
        sha: [u8; 32],
        md5: Md5Evidence,
        _inode: (u64, u64),
    }
    impl HeldAssemblyVerified<'_, '_> {
        pub fn total(&self) -> u64 {
            self.coverage.total()
        }
        pub fn sha256(&self) -> &[u8; 32] {
            &self.sha
        }
        pub fn md5_evidence(&self) -> Md5Evidence {
            self.md5
        }
        /// Consumes the original held proof. Blocking disk I/O; no database commit,
        /// cleanup, HTTP retry or adoption of arbitrary paths. All artifacts retained.
        #[cfg(feature = "stream-publication-unix")]
        pub fn publish(
            mut self,
            request: &crate::DownloadRequest,
            context: &crate::publication::PublicationContext,
            token: &CancellationToken,
        ) -> Result<crate::PublishedDownload, crate::PublicationDownloadError> {
            use crate::publication::{stream::OwnedPartSession, PublicationError};
            let source_identity = format!("{:x}", Sha256::digest(request.url.as_bytes()));
            let md5_matches = match (&context.expected_md5, self.md5) {
                (None, Md5Evidence::NotRequested) => true,
                (Some(expected), Md5Evidence::Verified { actual }) => {
                    expected
                        == &actual
                            .iter()
                            .map(|b| format!("{b:02x}"))
                            .collect::<String>()
                }
                _ => false,
            };
            if !self
                .owner
                .resource
                .bound
                .matches_locator_identity(&source_identity)
                || source_identity != context.source_identity
                || self.owner.capability.total() != self.total()
                || context.expected_size != Some(self.total())
                || request.size != context.expected_size
                || request.md5 != context.expected_md5
                || !md5_matches
            {
                return Err(PublicationError::ForeignReceipt.into());
            }
            let etag = std::str::from_utf8(&self.owner.if_range)
                .map_err(|_| PublicationError::InvalidContext)?;
            let root = self._root;
            let inode = self._inode;
            let total = self.total();
            OwnedPartSession::accept_held_assembly(
                context.clone(),
                request.clone(),
                &mut self._file,
                &self.sha,
                total,
                etag,
                token,
                |file| {
                    assembly_output(root, file, inode, token).map_err(|error| {
                        match error {
                            AssemblyError::Cancelled => PublicationError::Cancelled,
                            _ => PublicationError::IdentityMismatch,
                        }
                        .into()
                    })
                },
            )
        }
    }
    fn assembly_cancel(t: &CancellationToken) -> Result<(), AssemblyError> {
        if t.is_cancelled() {
            Err(AssemblyError::Cancelled)
        } else {
            Ok(())
        }
    }
    fn assembly_root(root: &FreshRoot<'_>, t: &CancellationToken) -> Result<(), AssemblyError> {
        assembly_cancel(t)?;
        root.check().map_err(|_| AssemblyError::RootIdentity)
    }
    fn assembly_output(
        root: &FreshRoot<'_>,
        output: &File,
        id: (u64, u64),
        t: &CancellationToken,
    ) -> Result<(), AssemblyError> {
        assembly_root(root, t)?;
        regular(output).map_err(|_| AssemblyError::OutputIdentity)?;
        entry(&root.dir, &name("assembly.tmp"), output)
            .map_err(|_| AssemblyError::OutputIdentity)?;
        if identity(output).map_err(|_| AssemblyError::OutputIdentity)? != id {
            return Err(AssemblyError::OutputIdentity);
        }
        Ok(())
    }
    fn assembly_source(root: &FreshRoot<'_>, s: &HeldSegment<'_>) -> Result<(), AssemblyError> {
        if !std::ptr::eq(root, s._root) {
            return Err(AssemblyError::SourceIdentity);
        }
        regular(&s._file).map_err(|_| AssemblyError::SourceIdentity)?;
        let n = name(match s._slot {
            SegmentSlot::Zero => "seg-0.part",
            SegmentSlot::One => "seg-1.part",
        });
        entry(&root.dir, &n, &s._file).map_err(|_| AssemblyError::SourceIdentity)?;
        if identity(&s._file).map_err(|_| AssemblyError::SourceIdentity)? != s._inode {
            return Err(AssemblyError::SourceIdentity);
        }
        Ok(())
    }
    fn file_stamp(m: &std::fs::Metadata) -> (u64, u64, u64, i64, i64, i64, i64) {
        (
            m.dev(),
            m.ino(),
            m.len(),
            m.mtime(),
            m.mtime_nsec(),
            m.ctime(),
            m.ctime_nsec(),
        )
    }
    fn assembly_read(
        file: &mut File,
        buf: &mut [u8],
        error: AssemblyError,
    ) -> Result<usize, AssemblyError> {
        loop {
            match file.read(buf) {
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                r => return r.map_err(|_| error),
            }
        }
    }
    impl<'o, 'r> HeldPair<'o, 'r> {
        /// Synchronous blocking I/O. Cancellation is observed between chunks;
        /// an in-flight syscall cannot be interrupted. Errors retain partial output.
        /// The final token observation after output identity checks is the cancellation
        /// linearization point; later cancellation does not revoke proof issuance.
        pub fn assemble(
            mut self,
            expected_md5: Option<[u8; 16]>,
            t: &CancellationToken,
        ) -> Result<HeldAssemblyVerified<'o, 'r>, AssemblyError> {
            let root = self._root;
            assembly_root(root, t)?;
            self.segments.sort_by_key(|s| s.range.start());
            let [a, b] = &self.segments;
            if a.range.start() != 0
                || a.range.end_exclusive() != b.range.start()
                || b.range.end_exclusive() != self.total()
                || a.length != a.range.length()
                || b.length != b.range.length()
                || a._slot == b._slot
                || a._inode == b._inode
            {
                return Err(AssemblyError::InvalidPair);
            }
            for s in &self.segments {
                assembly_source(root, s)?;
            }
            assembly_root(root, t)?;
            let mut output = open_at(
                &root.dir,
                &name("assembly.tmp"),
                libc::O_RDWR | libc::O_CREAT | libc::O_EXCL,
                0o600,
            )
            .map_err(|e| {
                if e.kind() == std::io::ErrorKind::AlreadyExists {
                    AssemblyError::OutputExists
                } else {
                    AssemblyError::OutputCreate
                }
            })?;
            let id = identity(&output).map_err(|_| AssemblyError::OutputIdentity)?;
            assembly_output(root, &output, id, t)?;
            if output
                .metadata()
                .map_err(|_| AssemblyError::OutputIdentity)?
                .len()
                != 0
            {
                return Err(AssemblyError::OutputIdentity);
            }
            let mut whole = Sha256::new();
            let mut md5 = expected_md5.map(|_| md5::Md5::new());
            let mut count = 0u64;
            let mut buf = [0u8; 4096];
            for s in &mut self.segments {
                assembly_output(root, &output, id, t)?;
                assembly_source(root, s)?;
                let before = s._file.metadata().map_err(|_| AssemblyError::SourceRead)?;
                if before.len() != s.length {
                    return Err(AssemblyError::SourceLengthMismatch);
                }
                s._file
                    .seek(SeekFrom::Start(0))
                    .map_err(|_| AssemblyError::SourceRead)?;
                let mut len = 0u64;
                let mut sha = Sha256::new();
                loop {
                    assembly_output(root, &output, id, t)?;
                    assembly_source(root, s)?;
                    #[cfg(test)]
                    if root.assembly_fault.get() == AssemblyFault::SourceRead {
                        return Err(AssemblyError::SourceRead);
                    }
                    let n = assembly_read(&mut s._file, &mut buf, AssemblyError::SourceRead)?;
                    if n == 0 {
                        break;
                    }
                    len = len.checked_add(n as u64).ok_or(AssemblyError::Arithmetic)?;
                    if len > s.length {
                        return Err(AssemblyError::SourceLengthMismatch);
                    }
                    sha.update(&buf[..n]);
                    assembly_output(root, &output, id, t)?;
                    #[cfg(test)]
                    if root.assembly_fault.get() == AssemblyFault::Write {
                        output
                            .write_all(&buf[..1])
                            .map_err(|_| AssemblyError::Write)?;
                        return Err(AssemblyError::Write);
                    }
                    output
                        .write_all(&buf[..n])
                        .map_err(|_| AssemblyError::Write)?;
                    count = count
                        .checked_add(n as u64)
                        .ok_or(AssemblyError::Arithmetic)?;
                    whole.update(&buf[..n]);
                    if let Some(m) = md5.as_mut() {
                        m.update(&buf[..n]);
                    }
                    #[cfg(test)]
                    if root.assembly_fault.get() == AssemblyFault::CancelChunk {
                        t.cancel();
                    }
                }
                if len != s.length {
                    return Err(AssemblyError::SourceLengthMismatch);
                }
                if <[u8; 32]>::from(sha.finalize()) != s._disk_sha {
                    return Err(AssemblyError::SourceDigestMismatch);
                }
                if file_stamp(&before)
                    != file_stamp(&s._file.metadata().map_err(|_| AssemblyError::SourceRead)?)
                {
                    return Err(AssemblyError::SourceChanged);
                }
                assembly_output(root, &output, id, t)?;
                assembly_source(root, s)?;
            }
            if count != self.total() {
                return Err(AssemblyError::OutputLengthMismatch);
            }
            let sha: [u8; 32] = whole.finalize().into();
            let streaming_md5: Option<[u8; 16]> = md5.map(|m| m.finalize().into());
            if streaming_md5 != expected_md5 {
                return Err(AssemblyError::ExpectedMd5Mismatch);
            }
            assembly_output(root, &output, id, t)?;
            #[cfg(test)]
            if root.assembly_fault.get() == AssemblyFault::Flush {
                return Err(AssemblyError::Flush);
            }
            output.flush().map_err(|_| AssemblyError::Flush)?;
            assembly_output(root, &output, id, t)?;
            #[cfg(test)]
            if root.assembly_fault.get() == AssemblyFault::Sync {
                return Err(AssemblyError::SyncData);
            }
            output.sync_data().map_err(|_| AssemblyError::SyncData)?;
            #[cfg(test)]
            assembly_after_sync(root, &mut output, t);
            assembly_output(root, &output, id, t)?;
            let before = output.metadata().map_err(|_| AssemblyError::OutputRead)?;
            if before.len() != count {
                return Err(AssemblyError::OutputLengthMismatch);
            }
            output
                .seek(SeekFrom::Start(0))
                .map_err(|_| AssemblyError::OutputRead)?;
            let mut read = 0u64;
            let mut reread_sha = Sha256::new();
            let mut reread_md5 = expected_md5.map(|_| md5::Md5::new());
            loop {
                assembly_output(root, &output, id, t)?;
                #[cfg(test)]
                if root.assembly_fault.get() == AssemblyFault::OutputRead {
                    return Err(AssemblyError::OutputRead);
                }
                let n = assembly_read(&mut output, &mut buf, AssemblyError::OutputRead)?;
                if n == 0 {
                    break;
                }
                read = read
                    .checked_add(n as u64)
                    .ok_or(AssemblyError::Arithmetic)?;
                if read > count {
                    return Err(AssemblyError::OutputLengthMismatch);
                }
                reread_sha.update(&buf[..n]);
                if let Some(m) = reread_md5.as_mut() {
                    m.update(&buf[..n]);
                }
                #[cfg(test)]
                if root.assembly_fault.get() == AssemblyFault::CancelReread {
                    t.cancel();
                }
            }
            if read != count {
                return Err(AssemblyError::OutputLengthMismatch);
            }
            if <[u8; 32]>::from(reread_sha.finalize()) != sha {
                return Err(AssemblyError::OutputDigestMismatch);
            }
            if reread_md5.map(|m| <[u8; 16]>::from(m.finalize())) != streaming_md5 {
                return Err(AssemblyError::OutputDigestMismatch);
            }
            if file_stamp(&before)
                != file_stamp(&output.metadata().map_err(|_| AssemblyError::OutputRead)?)
            {
                return Err(AssemblyError::OutputChanged);
            }
            assembly_output(root, &output, id, t)?;
            #[cfg(test)]
            if root.assembly_fault.get() == AssemblyFault::CancelFinalIdentity {
                t.cancel();
            }
            // Final observation: all synchronous identity checks have returned.
            assembly_cancel(t)?;
            Ok(HeldAssemblyVerified {
                owner: self.owner,
                _file: output,
                _root: root,
                coverage: self.coverage,
                sha,
                md5: match streaming_md5 {
                    None => Md5Evidence::NotRequested,
                    Some(actual) => Md5Evidence::Verified { actual },
                },
                _inode: id,
            })
        }
    }
    #[cfg(test)]
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum AssemblyFault {
        None,
        Write,
        SourceRead,
        OutputRead,
        Flush,
        Sync,
        CancelChunk,
        CancelSync,
        CancelReread,
        CancelFinalIdentity,
        Digest,
        Short,
        Long,
        RootMoved,
    }
    #[cfg(test)]
    fn assembly_after_sync(root: &FreshRoot<'_>, output: &mut File, t: &CancellationToken) {
        match root.assembly_fault.get() {
            AssemblyFault::CancelSync => t.cancel(),
            AssemblyFault::Digest => {
                output.seek(SeekFrom::Start(0)).unwrap();
                output.write_all(b"X").unwrap();
            }
            AssemblyFault::Short => output.set_len(0).unwrap(),
            AssemblyFault::Long => output.set_len(6).unwrap(),
            AssemblyFault::RootMoved => assert_eq!(
                unsafe {
                    libc::renameat(
                        root.owner.parent().as_raw_fd(),
                        name("run").as_ptr(),
                        root.owner.parent().as_raw_fd(),
                        name("retained-root").as_ptr(),
                    )
                },
                0
            ),
            _ => {}
        }
    }
    // Pure field checks and ownership moves only. On error, close held files;
    // never unlink, reopen, stat, read, sync, or contact the network.
    fn pair_consume<'o, 'r>(
        owner: &'o OwnedProbedResource,
        root: &'r FreshRoot<'r>,
        plan: SegmentPlan<'o>,
        segments: [SegmentDiskVerified<'o, 'r>; 2],
    ) -> Result<HeldPair<'o, 'r>, PairError> {
        for s in &segments {
            if !std::ptr::eq(s._root, root) {
                return Err(PairError::RootMismatch);
            }
            if s.length() != s.range().length() {
                return Err(PairError::LengthMismatch);
            }
            if &s.disk_sha != s.body.actual_segment_sha256() {
                return Err(PairError::DigestBindingMismatch);
            }
        }
        if segments[0].slot == segments[1].slot {
            return Err(PairError::SlotMismatch);
        }
        if segments[0].inode == segments[1].inode {
            return Err(PairError::DuplicateFile);
        }
        let mut collector =
            CoverageCollector::new(&owner.capability, plan).map_err(PairError::Coverage)?;
        let mut held = segments.map(|s| {
            let range = s.range();
            let length = s.length();
            (
                s.body,
                HeldSegment {
                    _root: s._root,
                    _file: s._file,
                    _slot: s.slot,
                    range,
                    length,
                    _disk_sha: s.disk_sha,
                    _inode: s.inode,
                },
            )
        });
        held.sort_by_key(|(_, s)| s.range.start());
        let [(a, first), (b, second)] = held;
        collector.accept(a).map_err(PairError::Coverage)?;
        collector.accept(b).map_err(PairError::Coverage)?;
        let coverage = collector.finish().map_err(PairError::Coverage)?;
        Ok(HeldPair {
            owner,
            coverage,
            _root: root,
            segments: [first, second],
        })
    }
    impl<'r> HeldSink<'r> {
        fn verify<'o>(
            mut self,
            body: ValidatedSegment<'o>,
            t: &CancellationToken,
        ) -> Result<SegmentDiskVerified<'o, 'r>, StagingError> {
            cancelled(t)?;
            #[cfg(test)]
            if self.fault == Fault::Flush {
                return Err(StagingError::Flush);
            }
            self.file.flush().map_err(|_| StagingError::Flush)?;
            cancelled(t)?;
            #[cfg(test)]
            if self.fault == Fault::Sync {
                return Err(StagingError::SyncData);
            }
            self.file.sync_data().map_err(|_| StagingError::SyncData)?;
            #[cfg(test)]
            self.after_sync(t)?;
            cancelled(t)?;
            self.root.check()?;
            regular(&self.file)?;
            entry(&self.root.dir, &self.name, &self.file)?;
            let before = self.file.metadata().map_err(|_| StagingError::Reread)?;
            let expected = body.observed_body_length();
            if before.len() != expected {
                return Err(StagingError::LengthMismatch);
            }
            self.file
                .seek(SeekFrom::Start(0))
                .map_err(|_| StagingError::Reread)?;
            let mut sha = Sha256::new();
            let mut read = 0u64;
            let mut buf = [0u8; 4096];
            loop {
                cancelled(t)?;
                #[cfg(test)]
                if self.fault == Fault::Read {
                    return Err(StagingError::Reread);
                }
                let n = self.file.read(&mut buf).map_err(|_| StagingError::Reread)?;
                if n == 0 {
                    break;
                }
                read = read
                    .checked_add(n as u64)
                    .ok_or(StagingError::LengthMismatch)?;
                if read > expected {
                    return Err(StagingError::LengthMismatch);
                }
                sha.update(&buf[..n]);
                #[cfg(test)]
                if self.fault == Fault::CancelRead {
                    t.cancel();
                }
                #[cfg(test)]
                if self.fault == Fault::Change {
                    use std::os::unix::fs::FileExt;
                    self.file.write_at(b"Q", 0).unwrap();
                    self.fault = Fault::None;
                }
            }
            cancelled(t)?;
            let after = self.file.metadata().map_err(|_| StagingError::Reread)?;
            if (
                before.dev(),
                before.ino(),
                before.len(),
                before.mtime(),
                before.mtime_nsec(),
                before.ctime(),
                before.ctime_nsec(),
            ) != (
                after.dev(),
                after.ino(),
                after.len(),
                after.mtime(),
                after.mtime_nsec(),
                after.ctime(),
                after.ctime_nsec(),
            ) {
                return Err(StagingError::FileChanged);
            }
            if read != expected {
                return Err(StagingError::LengthMismatch);
            }
            let disk_sha: [u8; 32] = sha.finalize().into();
            if &disk_sha != body.actual_segment_sha256() {
                return Err(StagingError::DigestMismatch);
            }
            self.root.check()?;
            regular(&self.file)?;
            entry(&self.root.dir, &self.name, &self.file)?;
            cancelled(t)?;
            Ok(SegmentDiskVerified {
                body,
                _root: self.root,
                inode: identity(&self.file)?,
                _file: self.file,
                slot: self.slot,
                disk_sha,
            })
        }
    }
    impl OwnedProbedResource {
        pub async fn stage_segment<'o, 'r>(
            &'o self,
            root: &'r FreshRoot<'r>,
            range: ByteRange,
            index: u8,
            t: &CancellationToken,
        ) -> Result<SegmentDiskVerified<'o, 'r>, StagingError> {
            platform_gate()?;
            cancelled(t)?;
            root.check()?;
            if self.resource.bound.key() != self.capability.object_key() {
                return Err(StagingError::Identity);
            }
            if index > 1 || range.end_exclusive() > self.capability.total() {
                return Err(StagingError::Planning);
            }
            root.bind_resource(self.resource.bound.key())?;
            let response = self
                .resource
                .bound
                .send_bound(
                    BoundRange::Segment {
                        range,
                        validator: &self.if_range,
                    },
                    t,
                )
                .await
                .map_err(|e| StagingError::Reader(transport(e)))?;
            let snapshot = response
                .selected_metadata(&self.resource.bound)
                .map_err(|e| StagingError::Reader(transport(e)))?;
            let ticket = with_metadata(&snapshot, |m| {
                validate_segment(&self.capability, self.resource.bound.key(), range, m)
            })
            .map_err(|_| StagingError::Reader(ReaderError::Metadata))?;
            cancelled(t)?;
            let mut sink = root.part(index as usize)?;
            let body = consume(response, SegmentBodyVerifier::new(ticket), &mut sink, t)
                .await
                .map_err(|e| match e {
                    ConsumeError::Reader(e) => StagingError::Reader(e),
                    ConsumeError::Sink(e) => e,
                })?;
            sink.verify(body, t)
        }
        pub async fn stage_two<'o, 'r>(
            &'o self,
            root: &'r FreshRoot<'r>,
            policy: crate::range_foundation::PlanPolicy,
            t: &CancellationToken,
        ) -> Result<[SegmentDiskVerified<'o, 'r>; 2], StagingError> {
            let (_, ranges) = self.stage_plan(policy, t)?;
            self.stage_ranges(root, ranges, t).await
        }
        /// Real network + synchronous disk staging, followed by pure pairing.
        pub async fn stage_two_held<'o, 'r>(
            &'o self,
            root: &'r FreshRoot<'r>,
            policy: crate::range_foundation::PlanPolicy,
            t: &CancellationToken,
        ) -> Result<HeldPair<'o, 'r>, HeldStageError> {
            let (plan, ranges) = self.stage_plan(policy, t).map_err(HeldStageError::Stage)?;
            let segments = self
                .stage_ranges(root, ranges, t)
                .await
                .map_err(HeldStageError::Stage)?;
            pair_consume(self, root, plan, segments).map_err(HeldStageError::Pair)
        }
        fn stage_plan(
            &self,
            policy: crate::range_foundation::PlanPolicy,
            t: &CancellationToken,
        ) -> Result<(SegmentPlan<'_>, [ByteRange; 2]), StagingError> {
            use crate::range_foundation::{plan, BudgetSnapshot, PlanDecision};
            platform_gate()?;
            cancelled(t)?;
            let b = self
                .resource
                .bound
                .current_budget()
                .map_err(|_| StagingError::Budget)?;
            if b.file_available < 2 {
                return Err(StagingError::Budget);
            }
            let PlanDecision::Split(p) = plan(
                Some(&self.capability),
                Some(self.capability.total()),
                policy,
                BudgetSnapshot {
                    global_available: b.global_available,
                    source_available: b.source_available,
                },
            )
            .map_err(|_| StagingError::Planning)?
            else {
                return Err(StagingError::Planning);
            };
            let ranges = p.ranges().try_into().map_err(|_| StagingError::Planning)?;
            Ok((p, ranges))
        }
        async fn stage_ranges<'o, 'r>(
            &'o self,
            root: &'r FreshRoot<'r>,
            ranges: [ByteRange; 2],
            t: &CancellationToken,
        ) -> Result<[SegmentDiskVerified<'o, 'r>; 2], StagingError> {
            let mut a = Some(Box::pin(self.stage_segment(root, ranges[0], 0, t)));
            let mut b = Some(Box::pin(self.stage_segment(root, ranges[1], 1, t)));
            let mut results = [None, None];
            while a.is_some() || b.is_some() {
                let (i, r) = tokio::select! {biased;
                    _=t.cancelled()=>{drop(a.take());drop(b.take());return Err(StagingError::Cancelled);},
                    r=async{a.as_mut().expect("enabled").as_mut().await},if a.is_some()=>(0,r),
                    r=async{b.as_mut().expect("enabled").as_mut().await},if b.is_some()=>(1,r),
                };
                if i == 0 {
                    drop(a.take());
                } else {
                    drop(b.take());
                }
                match r {
                    Ok(v) => results[i] = Some(v),
                    Err(e) => {
                        drop(a.take());
                        drop(b.take());
                        return Err(e);
                    }
                }
            }
            cancelled(t)?;
            let [a, b] = results;
            Ok([a.expect("completed"), b.expect("completed")])
        }
    }
    #[cfg(test)]
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Fault {
        None,
        Write,
        Flush,
        Sync,
        Digest,
        Short,
        Long,
        Read,
        Change,
        CancelSync,
        CancelRead,
    }
    #[cfg(test)]
    impl HeldSink<'_> {
        fn after_sync(&mut self, t: &CancellationToken) -> Result<(), StagingError> {
            match self.fault {
                Fault::Digest => {
                    self.file.seek(SeekFrom::Start(0)).unwrap();
                    self.file.write_all(b"X").unwrap();
                }
                Fault::Short => self.file.set_len(0).unwrap(),
                Fault::Long => {
                    let n = self.file.metadata().unwrap().len();
                    self.file.set_len(n + 1).unwrap();
                }
                Fault::CancelSync => t.cancel(),
                _ => {}
            }
            Ok(())
        }
    }
    #[cfg(test)]
    mod tests {
        include!("segment_staging_writer_tests.rs");
    }
}
