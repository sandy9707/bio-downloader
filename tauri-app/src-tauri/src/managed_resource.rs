//! Frozen byte identities, not upstream signatures or distribution approval.
use sha2::{Digest, Sha256};
#[cfg(not(target_os = "linux"))]
use std::path::Component;
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
};

pub(super) struct VerifiedBinary {
    pub(super) path: PathBuf,
    pub(super) digest: [u8; 32],
}
#[derive(Clone, Copy)]
pub(super) struct Manifest {
    pub(super) name: &'static str,
    pub(super) sha256: &'static str,
    pub(super) size: u64,
    pub(super) architecture: &'static str,
}
pub(super) const MAC: Manifest = Manifest {
    name: "mihomo-darwin-arm64",
    sha256: "55b7286331cb30a54b2564013b02b84a0c280e8b690bd1e5da4b9d4f4ca007ac",
    size: 43418754,
    architecture: "macho-arm64",
};
pub(super) const WINDOWS: Manifest = Manifest {
    name: "mihomo-windows-amd64.exe",
    sha256: "84f8bcd390ee146cba87746fe5447eb1bfa534c8f03c52dd965ef207ae4f0eeb",
    size: 47898112,
    architecture: "pe-amd64",
};
pub(super) const LINUX: Manifest = Manifest {
    name: "mihomo-linux-amd64",
    sha256: "3c77dc4fd0146da0b62f7ea8d5e69f3552abd5c1e5ab8955a570e62ded935ea8",
    size: 47460478,
    architecture: "elf-amd64",
};
pub(super) fn selected() -> Result<Manifest, &'static str> {
    if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        Ok(MAC)
    } else if cfg!(all(
        target_os = "windows",
        target_arch = "x86_64",
        target_env = "msvc"
    )) {
        Ok(WINDOWS)
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        Ok(LINUX)
    } else {
        Err("unsupported resource target")
    }
}
// Fail closed even for symlinked ancestor directories. No canonicalize-and-trust
// fallback. Trusted installed bundle only; this is not an adversarial filesystem sandbox.
#[cfg(not(target_os = "linux"))]
fn no_links(path: &Path) -> Result<(), &'static str> {
    if !path.is_absolute() {
        return Err("resource path unavailable");
    }
    let mut part = PathBuf::new();
    for c in path.components() {
        if matches!(c, Component::ParentDir | Component::CurDir) {
            return Err("resource path unavailable");
        }
        part.push(c.as_os_str());
        #[cfg(windows)]
        if matches!(c, Component::Prefix(_)) {
            continue; // Check full drive root, not a drive-relative prefix.
        }
        let m = fs::symlink_metadata(&part).map_err(|_| "resource missing")?;
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if m.file_attributes() & 0x400 != 0 {
                return Err("resource reparse rejected");
            }
        }
        if m.file_type().is_symlink() {
            return Err("resource symlink rejected");
        }
    }
    Ok(())
}
fn same(a: &fs::Metadata, b: &fs::Metadata) -> bool {
    let basic = a.len() == b.len() && a.modified().ok() == b.modified().ok();
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        basic
            && a.dev() == b.dev()
            && a.ino() == b.ino()
            && a.mode() == b.mode()
            && a.ctime() == b.ctime()
            && a.ctime_nsec() == b.ctime_nsec()
    }
    #[cfg(not(unix))]
    {
        basic
    }
}
fn architecture(bytes: &[u8], kind: &str) -> bool {
    match kind {
        "macho-arm64" => bytes.get(..8) == Some(&[0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0, 0, 1]),
        "pe-amd64" => {
            if bytes.get(..2) != Some(b"MZ") {
                return false;
            }
            let Some(offset) = bytes.get(60..64) else {
                return false;
            };
            let offset = u32::from_le_bytes(offset.try_into().unwrap()) as usize;
            offset.checked_add(6).and_then(|end| bytes.get(offset..end))
                == Some(&[0x50, 0x45, 0, 0, 0x64, 0x86])
        }
        "elf-amd64" => {
            bytes.get(..6) == Some(&[0x7f, b'E', b'L', b'F', 2, 1])
                && bytes.get(18..20) == Some(&[0x3e, 0x00])
        }
        _ => false,
    }
}
pub(super) fn resolve(root: &Path) -> Result<VerifiedBinary, &'static str> {
    verify(root, selected()?)
}

/// Linux fd-relative verification using `openat` + `O_NOFOLLOW | O_CLOEXEC`.
/// Allows canonicalized symlinked HPC `$HOME` ancestors above `resource_dir`,
/// while strictly forbidding symlinks inside `managed-mihomo/` and verifying
/// size, mode, ELF64 header, and SHA-256 directly from the opened file fd.
/// Note: spawning from a user-owned install directory still assumes trusted
/// install-directory ownership (same boundary documented in `managed_mihomo.rs`).
#[cfg(target_os = "linux")]
fn verify(root: &Path, manifest: Manifest) -> Result<VerifiedBinary, &'static str> {
    use std::ffi::CString;
    use std::os::fd::FromRawFd;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::PermissionsExt;

    let canon_root = fs::canonicalize(root).map_err(|_| "resource missing")?;
    if !canon_root.is_dir() {
        return Err("resource missing");
    }
    let root_c = CString::new(canon_root.as_os_str().as_bytes())
        .map_err(|_| "resource path unavailable")?;
    let sub_c = CString::new("managed-mihomo").map_err(|_| "resource path unavailable")?;
    let bin_c = CString::new(manifest.name).map_err(|_| "resource path unavailable")?;

    let root_fd = unsafe {
        libc::open(
            root_c.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
        )
    };
    if root_fd < 0 {
        return Err("resource missing");
    }
    let sub_fd = unsafe {
        let fd = libc::openat(
            root_fd,
            sub_c.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        );
        libc::close(root_fd);
        fd
    };
    if sub_fd < 0 {
        return Err("resource symlink rejected");
    }
    let bin_fd = unsafe {
        let fd = libc::openat(
            sub_fd,
            bin_c.as_ptr(),
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        );
        libc::close(sub_fd);
        fd
    };
    if bin_fd < 0 {
        return Err("resource missing");
    }
    let mut file = unsafe { fs::File::from_raw_fd(bin_fd) };
    let opened = file.metadata().map_err(|_| "resource unreadable")?;
    if !opened.is_file() || opened.len() != manifest.size {
        return Err("resource file rejected");
    }
    let mode = opened.permissions().mode();
    if mode & 0o022 != 0 || (manifest.architecture == "elf-amd64" && mode & 0o111 == 0) {
        return Err("resource permission rejected");
    }
    let mut bytes = Vec::new();
    (&mut file)
        .take(manifest.size + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "resource unreadable")?;
    let after = file.metadata().map_err(|_| "resource unreadable")?;
    if !same(&opened, &after) || bytes.len() as u64 != manifest.size {
        return Err("resource changed");
    }
    if !architecture(&bytes, manifest.architecture) {
        return Err("resource architecture rejected");
    }
    let digest: [u8; 32] = Sha256::digest(&bytes).into();
    if format!("{:x}", Sha256::digest(&bytes)) != manifest.sha256 {
        return Err("resource hash rejected");
    }
    let path = canon_root.join("managed-mihomo").join(manifest.name);
    let pathname = fs::symlink_metadata(&path).map_err(|_| "resource changed")?;
    if pathname.file_type().is_symlink() || !same(&after, &pathname) {
        return Err("resource changed");
    }
    Ok(VerifiedBinary { path, digest })
}

#[cfg(not(target_os = "linux"))]
fn verify(root: &Path, manifest: Manifest) -> Result<VerifiedBinary, &'static str> {
    let path = root.join("managed-mihomo").join(manifest.name);
    no_links(&path)?;
    let before = fs::symlink_metadata(&path).map_err(|_| "resource missing")?;
    if !before.is_file() || before.len() != manifest.size {
        return Err("resource file rejected");
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = before.permissions().mode();
        if mode & 0o022 != 0
            || (matches!(manifest.architecture, "macho-arm64" | "elf-amd64") && mode & 0o111 == 0)
        {
            return Err("resource permission rejected");
        }
    }
    let mut file = fs::File::open(&path).map_err(|_| "resource unreadable")?;
    let opened = file.metadata().map_err(|_| "resource unreadable")?;
    if !same(&before, &opened) {
        return Err("resource changed");
    }
    let mut bytes = Vec::new();
    (&mut file)
        .take(manifest.size + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "resource unreadable")?;
    let after = file.metadata().map_err(|_| "resource unreadable")?;
    no_links(&path)?;
    let pathname = fs::symlink_metadata(&path).map_err(|_| "resource changed")?;
    if !same(&opened, &after) || !same(&after, &pathname) || bytes.len() as u64 != manifest.size {
        return Err("resource changed");
    }
    if !architecture(&bytes, manifest.architecture) {
        return Err("resource architecture rejected");
    }
    let digest: [u8; 32] = Sha256::digest(&bytes).into();
    if format!("{:x}", Sha256::digest(&bytes)) != manifest.sha256 {
        return Err("resource hash rejected");
    }
    Ok(VerifiedBinary { path, digest })
}
