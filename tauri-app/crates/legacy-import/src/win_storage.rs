//! Narrow experimental Windows backend. No ACL verification or directory durability claim.
use crate::ImportError;
use std::ffi::c_void;
use std::fs::{File, Metadata, OpenOptions};
use std::os::windows::{ffi::OsStrExt, fs::MetadataExt, io::AsRawHandle};
use std::path::{Component, Path, Prefix};

#[repr(C)]
#[derive(Default, Clone, Copy)]
struct FileTime {
    low: u32,
    high: u32,
}
#[repr(C)]
#[derive(Default)]
struct Info {
    attributes: u32,
    creation: FileTime,
    access: FileTime,
    write: FileTime,
    volume: u32,
    size_high: u32,
    size_low: u32,
    links: u32,
    index_high: u32,
    index_low: u32,
}
#[link(name = "kernel32")]
extern "system" {
    fn GetVolumePathNameW(path: *const u16, volume: *mut u16, size: u32) -> i32;
    fn GetDriveTypeW(root: *const u16) -> u32;
    fn GetVolumeInformationW(
        root: *const u16,
        name: *mut u16,
        name_size: u32,
        serial: *mut u32,
        max_component: *mut u32,
        flags: *mut u32,
        filesystem: *mut u16,
        filesystem_size: u32,
    ) -> i32;
    fn GetFileInformationByHandle(handle: *mut c_void, info: *mut Info) -> i32;
    fn MoveFileExW(from: *const u16, to: *const u16, flags: u32) -> i32;
}
fn wide(path: &Path) -> Result<Vec<u16>, ImportError> {
    let mut v: Vec<u16> = path.as_os_str().encode_wide().collect();
    if v.contains(&0) {
        return Err(ImportError::UnsafePath);
    }
    v.push(0);
    Ok(v)
}
pub(crate) fn reparse(m: &Metadata) -> bool {
    m.file_attributes() & 0x400 != 0
}

pub(crate) fn supported(path: &Path) -> Result<(), ImportError> {
    // Reject UNC, device namespaces, volume GUID aliases and drive-relative paths.
    if !path.is_absolute()
        || !matches!(path.components().next(),
        Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)))
    {
        return Err(ImportError::UnsupportedPlatform);
    }
    let path = wide(path)?;
    let mut root = vec![0u16; 32768];
    // SAFETY: owned NUL-terminated input and writable buffer with stated length.
    if unsafe { GetVolumePathNameW(path.as_ptr(), root.as_mut_ptr(), root.len() as u32) } == 0 {
        return Err(ImportError::UnsupportedPlatform);
    }
    // DRIVE_FIXED excludes remote and removable filesystems.
    // SAFETY: successful preceding API initialized a NUL-terminated root.
    if unsafe { GetDriveTypeW(root.as_ptr()) } != 3 {
        return Err(ImportError::UnsupportedPlatform);
    }
    let mut flags = 0;
    let mut fs = [0u16; 32];
    // SAFETY: valid root and output buffers; optional outputs are null.
    let ok = unsafe {
        GetVolumeInformationW(
            root.as_ptr(),
            std::ptr::null_mut(),
            0,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut flags,
            fs.as_mut_ptr(),
            fs.len() as u32,
        )
    };
    let len = fs.iter().position(|c| *c == 0).unwrap_or(fs.len());
    if ok == 0 || String::from_utf16_lossy(&fs[..len]) != "NTFS" || flags & 8 == 0 {
        return Err(ImportError::UnsupportedPlatform);
    }
    Ok(())
}
#[derive(PartialEq, Eq)]
pub(crate) struct Identity {
    volume: u32,
    high: u32,
    low: u32,
    write: (u32, u32),
    size: (u32, u32),
}
pub(crate) fn identity(file: &File) -> Result<Identity, ImportError> {
    let mut info = Info::default();
    // SAFETY: File owns a live handle; info has the Win32 BY_HANDLE_FILE_INFORMATION layout.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(ImportError::UnsafePath);
    }
    if info.attributes & (0x400 | 0x10) != 0 || info.links != 1 {
        return Err(ImportError::UnsafePath);
    }
    Ok(Identity {
        volume: info.volume,
        high: info.index_high,
        low: info.index_low,
        write: (info.write.high, info.write.low),
        size: (info.size_high, info.size_low),
    })
}
pub(crate) fn open_read(path: &Path) -> Result<File, ImportError> {
    use std::os::windows::fs::OpenOptionsExt;
    Ok(OpenOptions::new()
        .read(true)
        .custom_flags(0x00200000)
        .open(path)?)
}
pub(crate) fn disjoint(a: &Path, b: &Path) -> bool {
    // Conservatively reject case aliases, including on case-sensitive NTFS directories.
    let a = a.to_string_lossy().to_uppercase();
    let b = b.to_string_lossy().to_uppercase();
    !Path::new(&a).starts_with(&b) && !Path::new(&b).starts_with(&a)
}
pub(crate) fn no_replace(from: &Path, to: &Path) -> Result<(), ImportError> {
    if from.parent() != to.parent() {
        return Err(ImportError::UnsafePath);
    }
    supported(from.parent().ok_or(ImportError::UnsafePath)?)?;
    let a = wide(from)?;
    let b = wide(to)?;
    // No REPLACE_EXISTING and no COPY_ALLOWED: same-volume native directory move only.
    // WRITE_THROUGH documents copy/delete flushing, NOT same-volume directory fsync.
    // SAFETY: both buffers are live, NUL-terminated Windows paths.
    if unsafe { MoveFileExW(a.as_ptr(), b.as_ptr(), 0) } == 0 {
        Err(ImportError::Io)
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn windows_native_move_refuses_existing_empty_and_nonempty_directories() {
        let t = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(t.path()).unwrap();
        supported(&root).unwrap(); // unsupported fixture FS FAILS, never silently skips
        let from = root.join("stage");
        let to = root.join("target");
        std::fs::create_dir(&from).unwrap();
        std::fs::write(from.join("payload"), b"new").unwrap();
        std::fs::create_dir(&to).unwrap();
        assert!(no_replace(&from, &to).is_err());
        assert!(std::fs::read_dir(&to).unwrap().next().is_none());
        std::fs::write(to.join("keep"), b"old").unwrap();
        assert!(no_replace(&from, &to).is_err());
        assert_eq!(std::fs::read(to.join("keep")).unwrap(), b"old");
        assert_eq!(std::fs::read(from.join("payload")).unwrap(), b"new");
        no_replace(&from, &root.join("fresh")).unwrap();
        assert!(!from.exists());
        assert_eq!(std::fs::read(root.join("fresh/payload")).unwrap(), b"new");
    }
    #[test]
    fn windows_nonlocal_namespaces_fail_closed() {
        for p in [
            r"\\server\share\root",
            r"\\?\UNC\server\share\root",
            r"\\.\C:\root",
            r"C:relative",
        ] {
            assert_eq!(
                supported(Path::new(p)),
                Err(ImportError::UnsupportedPlatform)
            );
        }
    }
}
