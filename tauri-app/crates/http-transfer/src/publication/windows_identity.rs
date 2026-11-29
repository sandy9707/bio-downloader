//! Experimental read-only Windows identity inspection, NOT a publication backend.
//!
//! `open_nofollow` opens the final component itself and rejects every reparse tag
//! (including symlinks, junctions and cloud placeholders). Ancestors MUST be trusted:
//! OPEN_REPARSE_POINT does not prevent traversal of an ancestor junction. This is
//! deliberately not an openat substitute, directory guard, lock or durability API.
//! No path is reopened after obtaining the handle. Denying write/delete sharing
//! pins this object while held, but does not establish ownership of its ancestors.
//!
//! FILE_ID_INFO is an identity observation, not a filesystem capability certificate.
//! IDs can be reused after all references disappear; remote/remounted volumes are
//! outside the publication trust model. Success here does NOT authorize publication,
//! recovery, ACK, or exFAT use. The publication entry points remain fail-closed.
use super::{FileIdentity, PublicationError, Result};
use std::{
    ffi::c_void,
    fs::{File, OpenOptions},
    mem::{size_of, MaybeUninit},
    os::windows::{fs::OpenOptionsExt, io::AsRawHandle},
    path::Path,
};

// Small, explicit Windows SDK ABI surface; never use the legacy 64-bit file index.
// FILE_INFO_BY_HANDLE_CLASS: FileAttributeTagInfo = 9, FileIdInfo = 18.
// FILE_ID_INFO consists of ULONGLONG VolumeSerialNumber and FILE_ID_128.
#[repr(C)]
struct FileIdInfo {
    volume_serial_number: u64,
    file_id: [u8; 16],
}
#[repr(C)]
struct FileAttributeTagInfo {
    file_attributes: u32,
    reparse_tag: u32,
}
#[link(name = "kernel32")]
extern "system" {
    fn GetFileInformationByHandleEx(
        file: *mut c_void,
        class: i32,
        info: *mut c_void,
        size: u32,
    ) -> i32;
    fn GetFileType(file: *mut c_void) -> u32;
}
// FILE_READ_DATA (files) / FILE_LIST_DIRECTORY (directories) participates in
// share-access arbitration. An attributes-only handle does NOT enforce the
// write/delete sharing restriction: native regression caught that distinction.
const FILE_READ_DATA_OR_LIST_DIRECTORY: u32 = 0x1;
const FILE_READ_ATTRIBUTES: u32 = 0x80;
const FILE_SHARE_READ: u32 = 1;
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x10;
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
const FILE_TYPE_DISK: u32 = 1;

#[derive(Clone, Copy, Debug)]
pub enum ObjectKind {
    File,
    Directory,
}

/// Keeps a reference to the inspected object, not just its recyclable ID number.
/// Read-only; cannot be used to create/link/delete/flush publication artifacts.
#[derive(Debug)]
pub struct IdentityHandle {
    file: File,
    kind: ObjectKind,
}
impl IdentityHandle {
    /// Read FILE_ID_INFO from the SAME held handle, never from a reopened path.
    pub fn identity(&self) -> Result<FileIdentity> {
        query_identity(&self.file, self.kind)
    }
}

/// Opens an existing final component without following reparse points.
///
/// Caller must control the entire ancestor chain; paths through hostile ancestor
/// junctions are not safe. This API provides no ancestor validation or publication
/// capability. Data-read access (directory-list access for directories), not just
/// attribute access, makes the handle participate in share-access arbitration.
/// Sharing excludes writers and deletion of this object while the handle is held.
/// A directory handle does NOT prevent creating/writing/deleting its children.
/// Incompatible existing handles cause an IO error, never a permissive retry.
pub fn open_nofollow(path: &Path, kind: ObjectKind) -> Result<IdentityHandle> {
    let file = OpenOptions::new()
        .access_mode(FILE_READ_DATA_OR_LIST_DIRECTORY | FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
        .open(path)?;
    query_identity(&file, kind)?;
    Ok(IdentityHandle { file, kind })
}

fn query_identity(file: &File, kind: ObjectKind) -> Result<FileIdentity> {
    let handle = file.as_raw_handle();
    // SAFETY: File owns a live handle throughout these synchronous Win32 calls.
    if unsafe { GetFileType(handle) } != FILE_TYPE_DISK {
        return Err(PublicationError::UnsupportedIdentity);
    }
    let mut tag = MaybeUninit::<FileAttributeTagInfo>::uninit();
    // SAFETY: correctly aligned SDK-layout buffer; initialized only on BOOL success.
    if unsafe {
        GetFileInformationByHandleEx(
            handle,
            9,
            tag.as_mut_ptr().cast(),
            size_of::<FileAttributeTagInfo>() as u32,
        )
    } == 0
    {
        return Err(std::io::Error::last_os_error().into());
    }
    let tag = unsafe { tag.assume_init() };
    if tag.file_attributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 || tag.reparse_tag != 0 {
        return Err(PublicationError::Conflict);
    }
    let is_directory = tag.file_attributes & FILE_ATTRIBUTE_DIRECTORY != 0;
    if is_directory != matches!(kind, ObjectKind::Directory) {
        return Err(PublicationError::Conflict);
    }
    let mut id = MaybeUninit::<FileIdInfo>::uninit();
    // SAFETY: FILE_ID_INFO has the SDK C layout, including all 128 identifier bits.
    if unsafe {
        GetFileInformationByHandleEx(
            handle,
            18,
            id.as_mut_ptr().cast(),
            size_of::<FileIdInfo>() as u32,
        )
    } == 0
    {
        // Unsupported/unstable identity providers must not fall back to metadata,
        // BY_HANDLE_FILE_INFORMATION's legacy index, size, or a content hash.
        return Err(PublicationError::UnsupportedIdentity);
    }
    let id = unsafe { id.assume_init() };
    if id.file_id == [0; 16] {
        return Err(PublicationError::UnsupportedIdentity);
    }
    Ok(FileIdentity::WindowsV1 {
        volume_serial: id.volume_serial_number,
        file_id: id.file_id,
    })
}
