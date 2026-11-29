//! Windows private directories. Trusted local parent, not an adversarial filesystem sandbox.
use std::{
    ffi::c_void,
    fs::File,
    io,
    os::windows::{
        ffi::OsStrExt,
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    },
    path::Path,
};
/// Keep the child isolated from proxy/user environment, but supply the Windows
/// directory required by Windows child-process compatibility conventions.
/// Never trust inherited SystemRoot/WINDIR or change the parent's environment.
pub(super) fn configure_child_environment(command: &mut std::process::Command) -> io::Result<()> {
    use std::os::windows::ffi::OsStringExt;
    command.env_clear();
    let mut buffer = vec![0u16; 32768];
    // SAFETY: writable UTF-16 buffer and exact element count passed to WinAPI.
    let length = unsafe { GetWindowsDirectoryW(buffer.as_mut_ptr(), buffer.len() as u32) } as usize;
    if length == 0 || length >= buffer.len() {
        return Err(io::Error::other("Windows child environment unavailable"));
    }
    let directory = std::path::PathBuf::from(std::ffi::OsString::from_wide(&buffer[..length]));
    if !directory.is_absolute() {
        return Err(io::Error::other("Windows child environment unavailable"));
    }
    command
        .env("SystemRoot", &directory)
        .env("WINDIR", &directory);
    Ok(())
}

#[cfg(test)]
mod environment_tests {
    use super::*;

    #[test]
    fn managed_windows_child_environment_is_api_derived_and_minimal() {
        use std::os::windows::ffi::OsStringExt;
        // Independent API observation; no global environment mutation or spawn.
        let mut buffer = vec![0u16; 32768];
        let length =
            unsafe { GetWindowsDirectoryW(buffer.as_mut_ptr(), buffer.len() as u32) } as usize;
        assert!(length > 0 && length < buffer.len());
        let expected = std::ffi::OsString::from_wide(&buffer[..length]);
        assert!(Path::new(&expected).is_absolute());
        let mut command = std::process::Command::new("not-executed.exe");
        command
            .env("HTTP_PROXY", "untrusted")
            .env("PATH", "untrusted")
            .env("SystemRoot", "untrusted")
            .env("WINDIR", "untrusted");
        configure_child_environment(&mut command).unwrap();
        let entries: Vec<_> = command.get_envs().collect();
        assert_eq!(entries.len(), 2);
        for key in ["SystemRoot", "WINDIR"] {
            assert!(entries.iter().any(|(name, value)| name
                .to_string_lossy()
                .eq_ignore_ascii_case(key)
                && *value == Some(expected.as_os_str())));
        }
    }
}

type Handle = *mut c_void;
#[repr(C)]
struct Attributes {
    len: u32,
    descriptor: Handle,
    inherit: i32,
}
#[repr(C)]
#[derive(Default)]
struct Info {
    attributes: u32,
    times: [u32; 6],
    volume: u32,
    size: [u32; 2],
    links: u32,
    high: u32,
    low: u32,
}
#[link(name = "kernel32")]
extern "system" {
    fn GetCurrentProcess() -> Handle;
    fn GetWindowsDirectoryW(buffer: *mut u16, size: u32) -> u32;
    fn CloseHandle(h: Handle) -> i32;
    fn LocalFree(p: Handle) -> Handle;
    fn CreateDirectoryW(p: *const u16, a: *const Attributes) -> i32;
    fn CreateFileW(
        p: *const u16,
        access: u32,
        share: u32,
        a: *const Attributes,
        disposition: u32,
        flags: u32,
        template: Handle,
    ) -> Handle;
    fn GetFileInformationByHandle(h: Handle, i: *mut Info) -> i32;
}
#[link(name = "advapi32")]
extern "system" {
    fn OpenProcessToken(h: Handle, access: u32, token: *mut Handle) -> i32;
    fn GetTokenInformation(h: Handle, class: u32, p: Handle, len: u32, needed: *mut u32) -> i32;
    fn ConvertSidToStringSidW(sid: Handle, out: *mut *mut u16) -> i32;
    fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
        s: *const u16,
        revision: u32,
        out: *mut Handle,
        size: *mut u32,
    ) -> i32;
    fn GetNamedSecurityInfoW(
        path: *const u16,
        kind: u32,
        flags: u32,
        owner: *mut Handle,
        group: *mut Handle,
        dacl: *mut Handle,
        sacl: *mut Handle,
        sd: *mut Handle,
    ) -> u32;
    fn GetSecurityDescriptorControl(sd: Handle, control: *mut u16, revision: *mut u32) -> i32;
    fn GetAce(acl: Handle, index: u32, ace: *mut Handle) -> i32;
    fn EqualSid(a: Handle, b: Handle) -> i32;
}
struct Local(Handle);
impl Drop for Local {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                LocalFree(self.0);
            }
        }
    }
}
struct Token(Handle);
impl Drop for Token {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}
fn wide(p: &Path) -> io::Result<Vec<u16>> {
    let mut v: Vec<_> = p.as_os_str().encode_wide().collect();
    if v.contains(&0) {
        return Err(io::Error::other("invalid path"));
    }
    v.push(0);
    Ok(v)
}
fn user() -> io::Result<Vec<usize>> {
    let mut t = Token(std::ptr::null_mut());
    if unsafe { OpenProcessToken(GetCurrentProcess(), 8, &mut t.0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let mut n = 0;
    unsafe {
        GetTokenInformation(t.0, 1, std::ptr::null_mut(), 0, &mut n);
    }
    if n == 0 {
        return Err(io::Error::last_os_error());
    }
    let mut b = vec![
        0usize;
        (n as usize + std::mem::size_of::<usize>() - 1) / std::mem::size_of::<usize>()
    ];
    if unsafe { GetTokenInformation(t.0, 1, b.as_mut_ptr().cast(), n, &mut n) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(b)
}
fn sid(b: &[usize]) -> Handle {
    b[0] as Handle
}
fn sid_text(s: Handle) -> io::Result<String> {
    let mut p = std::ptr::null_mut();
    if unsafe { ConvertSidToStringSidW(s, &mut p) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let _guard = Local(p.cast());
    let mut n = 0;
    unsafe {
        while *p.add(n) != 0 {
            n += 1;
        }
        Ok(String::from_utf16_lossy(std::slice::from_raw_parts(p, n)))
    }
}
pub(super) fn no_reparse(path: &Path) -> io::Result<()> {
    if !path.is_absolute() {
        return Err(io::Error::other("absolute local path required"));
    }
    let mut part = std::path::PathBuf::new();
    for c in path.components() {
        part.push(c.as_os_str());
        // A disk prefix alone (especially \\?\C:) is not a directory path.
        // Check the volume root after RootDir is appended, never drive-relative C:.
        if matches!(c, std::path::Component::Prefix(_)) {
            continue;
        }
        if std::fs::symlink_metadata(&part)?.file_attributes() & 0x400 != 0 {
            return Err(io::Error::other("reparse path rejected"));
        }
    }
    Ok(())
}
pub(super) fn identity(path: &Path) -> io::Result<(u32, u32, u32)> {
    no_reparse(path)?;
    let f = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(0x02000000 | 0x00200000)
        .open(path)?;
    identity_handle(&f)
}
pub(super) fn regular_identity(f: &File) -> io::Result<(u32, u32, u32)> {
    let mut i = Info::default();
    // SAFETY: File owns a live handle and Info has the Win32 information layout.
    if unsafe { GetFileInformationByHandle(f.as_raw_handle(), &mut i) } == 0 {
        return Err(io::Error::last_os_error());
    }
    if i.attributes & (0x400 | 0x10) != 0 || i.links != 1 {
        return Err(io::Error::other("regular single-link file required"));
    }
    Ok((i.volume, i.high, i.low))
}
fn identity_handle(f: &File) -> io::Result<(u32, u32, u32)> {
    let mut i = Info::default();
    if unsafe { GetFileInformationByHandle(f.as_raw_handle(), &mut i) } == 0 {
        return Err(io::Error::last_os_error());
    }
    if i.attributes & 0x400 != 0 || i.attributes & 0x10 == 0 {
        return Err(io::Error::other("not an owned directory"));
    }
    Ok((i.volume, i.high, i.low))
}
pub(super) fn create(path: &Path) -> io::Result<(u32, u32, u32)> {
    no_reparse(
        path.parent()
            .ok_or_else(|| io::Error::other("parent missing"))?,
    )?;
    let u = user()?;
    let current = sid_text(sid(&u))?;
    let s = format!("O:{current}D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;{current})");
    let s: Vec<u16> = s.encode_utf16().chain(Some(0)).collect();
    let mut sd = Local(std::ptr::null_mut());
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            s.as_ptr(),
            1,
            &mut sd.0,
            std::ptr::null_mut(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let a = Attributes {
        len: std::mem::size_of::<Attributes>() as u32,
        descriptor: sd.0,
        inherit: 0,
    };
    if unsafe { CreateDirectoryW(wide(path)?.as_ptr(), &a) } == 0 {
        return Err(io::Error::last_os_error());
    }
    // No secrets have been written if identity/ACL verification fails; retain evidence.
    let id = identity(path)?;
    verify_acl(path, false)?;
    Ok(id)
}
pub(super) fn create_config(path: &Path) -> io::Result<File> {
    use std::os::windows::io::FromRawHandle;
    let u = user()?;
    let text: Vec<u16> = format!("O:{}", sid_text(sid(&u))?)
        .encode_utf16()
        .chain(Some(0))
        .collect();
    let mut sd = Local(std::ptr::null_mut());
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            text.as_ptr(),
            1,
            &mut sd.0,
            std::ptr::null_mut(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    // Set only owner explicitly: absent DACL inherits the private parent DACL.
    // Elevated tokens may otherwise default file owner to Administrators.
    let a = Attributes {
        len: std::mem::size_of::<Attributes>() as u32,
        descriptor: sd.0,
        inherit: 0,
    };
    let h = unsafe {
        CreateFileW(
            wide(path)?.as_ptr(),
            0x40000000,
            1 | 2 | 4,
            &a,
            1,
            0x00200000,
            std::ptr::null_mut(),
        )
    };
    if h == (-1isize) as Handle {
        return Err(io::Error::last_os_error());
    }
    let file = unsafe { File::from_raw_handle(h) };
    verify_acl(path, true)?;
    Ok(file)
}
pub(super) fn verify_acl(path: &Path, inherited_file: bool) -> io::Result<()> {
    let u = user()?;
    let mut owner = std::ptr::null_mut();
    let mut acl = std::ptr::null_mut();
    let mut sd = Local(std::ptr::null_mut());
    let code = unsafe {
        GetNamedSecurityInfoW(
            wide(path)?.as_ptr(),
            1,
            1 | 4,
            &mut owner,
            std::ptr::null_mut(),
            &mut acl,
            std::ptr::null_mut(),
            &mut sd.0,
        )
    };
    if code != 0 {
        return Err(io::Error::from_raw_os_error(code as i32));
    }
    if acl.is_null() || unsafe { EqualSid(owner, sid(&u)) } == 0 {
        return Err(io::Error::other("ACL owner mismatch"));
    }
    let mut control = 0;
    let mut revision = 0;
    if unsafe { GetSecurityDescriptorControl(sd.0, &mut control, &mut revision) } == 0
        || (!inherited_file && control & 0x1000 == 0)
    {
        return Err(io::Error::other("ACL not protected"));
    }
    // ACL header: revision:u8, reserved:u8, size:u16, ace_count:u16.
    let count = unsafe { *acl.cast::<u16>().add(2) };
    if count != 2 {
        return Err(io::Error::other("unexpected ACL entries"));
    }
    let mut users = 0;
    let mut systems = 0;
    for n in 0..count {
        let mut ace: Handle = std::ptr::null_mut();
        if unsafe { GetAce(acl, n as u32, &mut ace) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let p = ace.cast::<u8>();
        let (kind, flags, mask) = unsafe { (*p, *p.add(1), *p.add(4).cast::<u32>()) };
        if kind != 0
            || mask != 0x001f01ff
            || (inherited_file && flags & 0x10 == 0)
            || (!inherited_file && flags & 3 != 3)
        {
            return Err(io::Error::other("ACL rights/inheritance mismatch"));
        }
        let s = unsafe { p.add(8).cast::<c_void>() };
        if unsafe { EqualSid(s, sid(&u)) } != 0 {
            users += 1;
        } else if sid_text(s)? == "S-1-5-18" {
            systems += 1;
        } else {
            return Err(io::Error::other("unexpected ACL principal"));
        }
    }
    if users != 1 || systems != 1 {
        return Err(io::Error::other("ACL principals mismatch"));
    }
    Ok(())
}
