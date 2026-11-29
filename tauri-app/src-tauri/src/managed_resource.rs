//! Frozen byte identities, not upstream signatures or distribution approval.
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Read,
    path::{Component, Path, PathBuf},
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
pub(super) fn selected() -> Result<Manifest, &'static str> {
    if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        Ok(MAC)
    } else if cfg!(all(
        target_os = "windows",
        target_arch = "x86_64",
        target_env = "msvc"
    )) {
        Ok(WINDOWS)
    } else {
        Err("unsupported resource target")
    }
}
// Fail closed even for symlinked ancestor directories. No canonicalize-and-trust
// fallback. Trusted installed bundle only; this is not an adversarial filesystem sandbox.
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
        _ => false,
    }
}
pub(super) fn resolve(root: &Path) -> Result<VerifiedBinary, &'static str> {
    verify(root, selected()?)
}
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
        if mode & 0o022 != 0 || (manifest.architecture == "macho-arm64" && mode & 0o111 == 0) {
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
