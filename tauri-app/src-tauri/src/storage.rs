//! Cross-platform read-only storage location inspector for external / removable / USB / network disk detection.
//! Strictly read-only: never creates probe files, never mutates the target directory, and fails safe (`is_external = false`).

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const CACHE_TTL: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageInspection {
    pub path: String,
    pub is_external: bool,
    pub kind: String,
    pub volume_key: String,
    pub volume_label: String,
    pub filesystem: String,
    pub bus_type: String,
    pub free_bytes: Option<u64>,
    pub same_volume_as: Option<bool>,
    pub reason: String,
}

#[derive(Debug, Clone)]
struct CachedVolumeInfo {
    is_external: bool,
    kind: String,
    volume_key: String,
    volume_label: String,
    filesystem: String,
    bus_type: String,
    reason: String,
    expires_at: Instant,
}

static VOLUME_CACHE: OnceLock<Mutex<HashMap<String, CachedVolumeInfo>>> = OnceLock::new();

fn cache_map() -> &'static Mutex<HashMap<String, CachedVolumeInfo>> {
    VOLUME_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cache_get(key: &str) -> Option<CachedVolumeInfo> {
    let mut guard = cache_map().lock().unwrap_or_else(|e| e.into_inner());
    let now = Instant::now();
    if let Some(entry) = guard.get(key) {
        if entry.expires_at > now {
            return Some(entry.clone());
        }
    }
    guard.remove(key);
    None
}

fn cache_put(key: String, mut info: CachedVolumeInfo) {
    info.expires_at = Instant::now() + CACHE_TTL;
    let mut guard = cache_map().lock().unwrap_or_else(|e| e.into_inner());
    if guard.len() > 64 {
        let now = Instant::now();
        guard.retain(|_, v| v.expires_at > now);
    }
    guard.insert(key, info);
}

/// Resolve the nearest existing ancestor so paths targeting a not-yet-created subfolder can still be inspected safely.
pub fn nearest_existing_ancestor(path: &Path) -> PathBuf {
    let mut cur = path;
    loop {
        if cur.exists() {
            return std::fs::canonicalize(cur).unwrap_or_else(|_| cur.to_path_buf());
        }
        match cur.parent() {
            Some(parent) if parent != cur => cur = parent,
            _ => return path.to_path_buf(),
        }
    }
}

/// Fast, subprocess-free volume key suitable for UI dismissal and same-volume comparison.
pub fn volume_key_for_path(path: &Path) -> String {
    let existing = nearest_existing_ancestor(path);
    #[cfg(windows)]
    {
        windows_volume_key(&existing)
    }
    #[cfg(target_os = "macos")]
    {
        if let Some((mount_on, _fs_type, _mnt_from)) = macos_statfs_info(&existing) {
            return mount_on;
        }
        unix_dev_key(&existing)
    }
    #[cfg(target_os = "linux")]
    {
        if let Ok(mounts) = std::fs::read_to_string("/proc/self/mounts") {
            if let Some(entry) = match_linux_mount(&mounts, &existing) {
                return entry.mount_point;
            }
        }
        unix_dev_key(&existing)
    }
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    {
        let _ = existing;
        "default".to_string()
    }
}

/// Physical filesystem lock key for per-volume sequential staging delivery sharding.
/// On Unix, uses `st_dev` so bind mounts or multiple mount points pointing to the same
/// physical filesystem share one serialized writer lock.
pub fn delivery_lock_key_for_path(path: &Path) -> String {
    let existing = nearest_existing_ancestor(path);
    #[cfg(windows)]
    {
        windows_volume_key(&existing)
    }
    #[cfg(unix)]
    {
        unix_dev_key(&existing)
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = existing;
        "default".to_string()
    }
}

#[cfg(unix)]
fn unix_dev_key(path: &Path) -> String {
    use std::os::unix::fs::MetadataExt;
    if let Ok(meta) = std::fs::metadata(path) {
        return format!("dev:{}", meta.dev());
    }
    "default".to_string()
}

pub fn inspect_location(path: &Path, compare_to: Option<&Path>) -> StorageInspection {
    let raw = path.to_string_lossy().to_string();
    if raw.trim().is_empty() || raw.contains('\0') {
        return StorageInspection {
            path: raw,
            is_external: false,
            kind: "unknown".into(),
            volume_key: String::new(),
            volume_label: String::new(),
            filesystem: String::new(),
            bus_type: String::new(),
            free_bytes: None,
            same_volume_as: None,
            reason: String::new(),
        };
    }

    let existing = nearest_existing_ancestor(path);
    let free_bytes = fs2::available_space(&existing).ok();

    let info = inspect_platform(&existing);
    let same_volume_as = compare_to.map(|other| {
        let other_key = volume_key_for_path(other);
        if !info.volume_key.is_empty() && !other_key.is_empty() {
            info.volume_key.eq_ignore_ascii_case(&other_key)
        } else {
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                let a = std::fs::metadata(&existing).ok().map(|m| m.dev());
                let b = std::fs::metadata(nearest_existing_ancestor(other))
                    .ok()
                    .map(|m| m.dev());
                a.is_some() && a == b
            }
            #[cfg(not(unix))]
            {
                false
            }
        }
    });

    StorageInspection {
        path: raw,
        is_external: info.is_external,
        kind: info.kind,
        volume_key: info.volume_key,
        volume_label: info.volume_label,
        filesystem: info.filesystem,
        bus_type: info.bus_type,
        free_bytes,
        same_volume_as,
        reason: info.reason,
    }
}

fn unknown_info(volume_key: String) -> CachedVolumeInfo {
    CachedVolumeInfo {
        is_external: false,
        kind: "internal".into(),
        volume_key,
        volume_label: String::new(),
        filesystem: String::new(),
        bus_type: String::new(),
        reason: String::new(),
        expires_at: Instant::now(),
    }
}

// ================================
// macOS implementation
// ================================
#[cfg(target_os = "macos")]
fn macos_statfs_info(path: &Path) -> Option<(String, String, String)> {
    use std::ffi::{CStr, CString};
    use std::os::unix::ffi::OsStrExt;
    let c_path = CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut stat: libc::statfs = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::statfs(c_path.as_ptr(), &mut stat) };
    if rc != 0 {
        return None;
    }
    let mnt_on = unsafe { CStr::from_ptr(stat.f_mntonname.as_ptr()) }
        .to_string_lossy()
        .into_owned();
    let fs_type = unsafe { CStr::from_ptr(stat.f_fstypename.as_ptr()) }
        .to_string_lossy()
        .into_owned();
    let mnt_from = unsafe { CStr::from_ptr(stat.f_mntfromname.as_ptr()) }
        .to_string_lossy()
        .into_owned();
    Some((mnt_on, fs_type, mnt_from))
}

#[cfg(target_os = "macos")]
fn inspect_platform(existing: &Path) -> CachedVolumeInfo {
    let Some((mount_on, fs_type, _mnt_from)) = macos_statfs_info(existing) else {
        return unknown_info(unix_dev_key(existing));
    };
    if let Some(hit) = cache_get(&mount_on) {
        return hit;
    }

    let fs_lower = fs_type.to_ascii_lowercase();
    let vol_name = Path::new(&mount_on)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(&mount_on)
        .to_string();

    if matches!(
        fs_lower.as_str(),
        "smbfs" | "nfs" | "webdav" | "afpfs" | "cifs" | "osxfuse" | "macfuse" | "fuse-t"
    ) {
        let info = CachedVolumeInfo {
            is_external: true,
            kind: "network".into(),
            volume_key: mount_on.clone(),
            volume_label: vol_name,
            filesystem: fs_type.to_ascii_uppercase(),
            bus_type: "Network".into(),
            reason: format!("网络挂载卷（{}）", fs_type.to_ascii_uppercase()),
            expires_at: Instant::now(),
        };
        cache_put(mount_on, info.clone());
        return info;
    }

    if mount_on == "/" || mount_on.starts_with("/System/Volumes/") {
        let info = CachedVolumeInfo {
            is_external: false,
            kind: "internal".into(),
            volume_key: mount_on.clone(),
            volume_label: "本机系统盘".into(),
            filesystem: fs_type.to_ascii_uppercase(),
            bus_type: "Internal".into(),
            reason: String::new(),
            expires_at: Instant::now(),
        };
        cache_put(mount_on, info.clone());
        return info;
    }

    // Query `diskutil info -plist` with strict bounded timeout (1.5s) only for non-root mounts.
    let parsed = run_command_with_timeout(
        "/usr/sbin/diskutil",
        &["info", "-plist", &mount_on],
        Duration::from_millis(1500),
    )
    .and_then(|out| parse_diskutil_plist(&out, &mount_on, &fs_type));

    let info = parsed.unwrap_or_else(|| {
        let looks_external = mount_on.starts_with("/Volumes/");
        CachedVolumeInfo {
            is_external: looks_external,
            kind: if looks_external {
                "removable".into()
            } else {
                "internal".into()
            },
            volume_key: mount_on.clone(),
            volume_label: vol_name,
            filesystem: fs_type.to_ascii_uppercase(),
            bus_type: String::new(),
            reason: if looks_external {
                "外置挂载卷（/Volumes）".into()
            } else {
                String::new()
            },
            expires_at: Instant::now(),
        }
    });

    cache_put(mount_on, info.clone());
    info
}

/// Pure XML plist parser for `diskutil info -plist` (testable on all platforms).
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn parse_diskutil_plist(plist: &str, mount_on: &str, fallback_fs: &str) -> Option<CachedVolumeInfo> {
    if !plist.contains("<plist") {
        return None;
    }
    let internal = plist_bool(plist, "Internal");
    let removable_or_ext = plist_bool(plist, "RemovableMediaOrExternalDevice");
    let ejectable = plist_bool(plist, "Ejectable");
    let bus = plist_string(plist, "BusProtocol").unwrap_or_default();
    let media_name = plist_string(plist, "MediaName").unwrap_or_default();
    let vol_name = plist_string(plist, "VolumeName")
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            Path::new(mount_on)
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or(mount_on)
                .to_string()
        });
    let fs_name = plist_string(plist, "FilesystemName")
        .or_else(|| plist_string(plist, "FilesystemType"))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| fallback_fs.to_ascii_uppercase());

    let bus_lower = bus.to_ascii_lowercase();
    let bus_is_external = matches!(
        bus_lower.as_str(),
        "usb" | "thunderbolt" | "firewire" | "sd" | "secure digital"
    );
    let is_external = internal == Some(false)
        || removable_or_ext == Some(true)
        || ejectable == Some(true)
        || bus_is_external;

    let kind = if !is_external {
        "internal".to_string()
    } else if bus_lower.contains("usb") {
        "usb".to_string()
    } else if bus_lower.contains("thunderbolt") {
        "thunderbolt".to_string()
    } else {
        "removable".to_string()
    };

    let label = if !media_name.is_empty() && media_name != vol_name {
        format!("{vol_name} ({media_name})")
    } else {
        vol_name
    };
    let reason = if is_external {
        if !bus.is_empty() {
            format!("{bus} 外置存储（{fs_name}）")
        } else {
            format!("外置/可移动磁盘（{fs_name}）")
        }
    } else {
        String::new()
    };

    Some(CachedVolumeInfo {
        is_external,
        kind,
        volume_key: mount_on.to_string(),
        volume_label: label,
        filesystem: fs_name,
        bus_type: bus,
        reason,
        expires_at: Instant::now(),
    })
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn plist_bool(xml: &str, key: &str) -> Option<bool> {
    let needle = format!("<key>{key}</key>");
    let pos = xml.find(&needle)?;
    let rest = xml[pos + needle.len()..].trim_start();
    if rest.starts_with("<true/>") {
        Some(true)
    } else if rest.starts_with("<false/>") {
        Some(false)
    } else {
        None
    }
}

#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
fn plist_string(xml: &str, key: &str) -> Option<String> {
    let needle = format!("<key>{key}</key>");
    let pos = xml.find(&needle)?;
    let rest = xml[pos + needle.len()..].trim_start();
    let after_open = rest.strip_prefix("<string>")?;
    let end = after_open.find("</string>")?;
    Some(after_open[..end].trim().to_string())
}

#[cfg(target_os = "macos")]
fn run_command_with_timeout(program: &str, args: &[&str], timeout: Duration) -> Option<String> {
    use std::io::Read;
    use std::process::{Command, Stdio};
    let mut child = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut buf = String::new();
        let _ = stdout.read_to_string(&mut buf);
        buf
    });
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let text = reader.join().unwrap_or_default();
                return status.success().then_some(text);
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = reader.join();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = reader.join();
                return None;
            }
        }
    }
}

// ================================
// Linux implementation (zero subprocess!)
// ================================
#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
#[derive(Debug, Clone, PartialEq, Eq)]
struct LinuxMountEntry {
    source: String,
    mount_point: String,
    fs_type: String,
}

#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
fn unescape_mount_field(raw: &str) -> String {
    raw.replace("\\040", " ")
        .replace("\\011", "\t")
        .replace("\\012", "\n")
        .replace("\\134", "\\")
}

#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
fn match_linux_mount(mounts_content: &str, path: &Path) -> Option<LinuxMountEntry> {
    let target = path.to_string_lossy();
    let mut best: Option<LinuxMountEntry> = None;
    for line in mounts_content.lines() {
        let mut parts = line.split_whitespace();
        let (Some(src), Some(mp_raw), Some(fs_type)) = (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        let mp = unescape_mount_field(mp_raw);
        let matches = if mp == "/" {
            target.starts_with('/')
        } else {
            target == mp || target.starts_with(&format!("{mp}/"))
        };
        if matches {
            let replace = best
                .as_ref()
                .is_none_or(|cur| mp.len() >= cur.mount_point.len());
            if replace {
                best = Some(LinuxMountEntry {
                    source: unescape_mount_field(src),
                    mount_point: mp,
                    fs_type: fs_type.to_string(),
                });
            }
        }
    }
    best
}

#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
fn linux_base_block_device(source: &str) -> Option<String> {
    let dev = source.strip_prefix("/dev/")?;
    if dev.contains('/') {
        return None;
    }
    if let Some(idx) = dev.rfind('p') {
        let (prefix, suffix) = dev.split_at(idx);
        if (prefix.starts_with("nvme") || prefix.starts_with("mmcblk"))
            && suffix.len() > 1
            && suffix[1..].bytes().all(|b| b.is_ascii_digit())
        {
            return Some(prefix.to_string());
        }
    }
    let trimmed = dev.trim_end_matches(|c: char| c.is_ascii_digit());
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
fn classify_linux_mount(
    entry: &LinuxMountEntry,
    removable_flag: Option<&str>,
    sysfs_target: Option<&str>,
) -> CachedVolumeInfo {
    let fs_lower = entry.fs_type.to_ascii_lowercase();
    let vol_label = Path::new(&entry.mount_point)
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(&entry.mount_point)
        .to_string();

    if matches!(
        fs_lower.as_str(),
        "cifs"
            | "smb3"
            | "nfs"
            | "nfs4"
            | "fuse.sshfs"
            | "fuse.rclone"
            | "davfs"
            | "9p"
            | "glusterfs"
            | "ceph"
    ) {
        return CachedVolumeInfo {
            is_external: true,
            kind: "network".into(),
            volume_key: entry.mount_point.clone(),
            volume_label: vol_label,
            filesystem: entry.fs_type.to_ascii_uppercase(),
            bus_type: "Network".into(),
            reason: format!("网络共享盘（{}）", entry.fs_type),
            expires_at: Instant::now(),
        };
    }

    let is_usb = sysfs_target.is_some_and(|t| t.contains("/usb"));
    let is_mmc = sysfs_target.is_some_and(|t| t.contains("/mmc"));
    let is_removable = removable_flag.is_some_and(|v| v.trim() == "1");
    if is_usb || is_mmc || is_removable {
        let (kind, bus) = if is_usb {
            ("usb", "USB")
        } else if is_mmc {
            ("removable", "SD/MMC")
        } else {
            ("removable", "Removable")
        };
        return CachedVolumeInfo {
            is_external: true,
            kind: kind.into(),
            volume_key: entry.mount_point.clone(),
            volume_label: vol_label,
            filesystem: entry.fs_type.to_ascii_uppercase(),
            bus_type: bus.into(),
            reason: format!("{bus} 外置/可移动磁盘（{}）", entry.fs_type),
            expires_at: Instant::now(),
        };
    }

    CachedVolumeInfo {
        is_external: false,
        kind: "internal".into(),
        volume_key: entry.mount_point.clone(),
        volume_label: vol_label,
        filesystem: entry.fs_type.to_ascii_uppercase(),
        bus_type: "Internal".into(),
        reason: String::new(),
        expires_at: Instant::now(),
    }
}

#[cfg(target_os = "linux")]
fn inspect_platform(existing: &Path) -> CachedVolumeInfo {
    let Ok(mounts) = std::fs::read_to_string("/proc/self/mounts") else {
        return unknown_info(unix_dev_key(existing));
    };
    let Some(entry) = match_linux_mount(&mounts, existing) else {
        return unknown_info(unix_dev_key(existing));
    };
    if let Some(hit) = cache_get(&entry.mount_point) {
        return hit;
    }

    let resolved_src = if entry.source.starts_with("/dev/") {
        std::fs::canonicalize(&entry.source)
            .ok()
            .and_then(|p| p.to_str().map(str::to_string))
            .unwrap_or_else(|| entry.source.clone())
    } else {
        entry.source.clone()
    };

    let (removable_flag, sysfs_target) = if let Some(base) = linux_base_block_device(&resolved_src)
    {
        let rem = std::fs::read_to_string(format!("/sys/block/{base}/removable")).ok();
        let link = std::fs::read_link(format!("/sys/block/{base}"))
            .ok()
            .map(|p| p.to_string_lossy().into_owned());
        (rem, link)
    } else {
        (None, None)
    };

    let info = classify_linux_mount(&entry, removable_flag.as_deref(), sysfs_target.as_deref());
    cache_put(entry.mount_point, info.clone());
    info
}

// ================================
// Windows implementation (native Win32 FFI: GetDriveTypeW + IOCTL_STORAGE_QUERY_PROPERTY, zero PowerShell!)
// ================================
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn parse_windows_root(raw: &str) -> Option<(String, Option<char>, bool)> {
    let s = raw.trim();
    let stripped = s.strip_prefix(r"\\?\UNC\").map(|rest| format!(r"\\{rest}"));
    let normalized = stripped
        .as_deref()
        .or_else(|| s.strip_prefix(r"\\?\"))
        .unwrap_or(s);
    if normalized.starts_with(r"\\") || normalized.starts_with("//") {
        let rest = normalized.trim_start_matches(['\\', '/']);
        let mut parts = rest.split(['\\', '/']).filter(|p| !p.is_empty());
        let server = parts.next()?;
        let share = parts.next().unwrap_or("");
        let key = if share.is_empty() {
            format!(r"\\{server}").to_ascii_lowercase()
        } else {
            format!(r"\\{server}\{share}").to_ascii_lowercase()
        };
        return Some((key, None, true));
    }
    let bytes = normalized.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        let drive = (bytes[0] as char).to_ascii_uppercase();
        return Some((format!("{drive}:\\"), Some(drive), false));
    }
    None
}

#[cfg(windows)]
fn windows_volume_key(existing: &Path) -> String {
    parse_windows_root(&existing.to_string_lossy())
        .map(|(key, _, _)| key)
        .unwrap_or_else(|| "default".to_string())
}

#[cfg(windows)]
fn inspect_platform(existing: &Path) -> CachedVolumeInfo {
    let raw = existing.to_string_lossy();
    let Some((vol_key, drive_letter, is_unc)) = parse_windows_root(&raw) else {
        return unknown_info("default".into());
    };
    if let Some(hit) = cache_get(&vol_key) {
        return hit;
    }

    if is_unc {
        let info = CachedVolumeInfo {
            is_external: true,
            kind: "network".into(),
            volume_key: vol_key.clone(),
            volume_label: vol_key.clone(),
            filesystem: "SMB/UNC".into(),
            bus_type: "Network".into(),
            reason: "网络共享路径（UNC/SMB）".into(),
            expires_at: Instant::now(),
        };
        cache_put(vol_key, info.clone());
        return info;
    }

    let Some(letter) = drive_letter else {
        return unknown_info(vol_key);
    };

    let info = win32_inspect_drive(letter, &vol_key);
    cache_put(vol_key, info.clone());
    info
}

#[cfg(windows)]
fn win32_inspect_drive(letter: char, vol_key: &str) -> CachedVolumeInfo {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;

    const DRIVE_REMOVABLE: u32 = 2;
    const DRIVE_FIXED: u32 = 3;
    const DRIVE_REMOTE: u32 = 4;
    const DRIVE_CDROM: u32 = 5;

    const FILE_SHARE_READ: u32 = 0x0000_0001;
    const FILE_SHARE_WRITE: u32 = 0x0000_0002;
    const OPEN_EXISTING: u32 = 3;
    const INVALID_HANDLE_VALUE: isize = -1;
    const IOCTL_STORAGE_QUERY_PROPERTY: u32 = 0x002D_1400;

    #[repr(C)]
    struct StoragePropertyQuery {
        property_id: u32,
        query_type: u32,
        additional_parameters: [u8; 1],
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetDriveTypeW(root_path: *const u16) -> u32;
        fn GetVolumeInformationW(
            root_path: *const u16,
            vol_name_buf: *mut u16,
            vol_name_size: u32,
            serial_num: *mut u32,
            max_comp_len: *mut u32,
            fs_flags: *mut u32,
            fs_name_buf: *mut u16,
            fs_name_size: u32,
        ) -> i32;
        fn CreateFileW(
            file_name: *const u16,
            desired_access: u32,
            share_mode: u32,
            security_attrs: *const core::ffi::c_void,
            creation_disp: u32,
            flags_and_attrs: u32,
            template_file: isize,
        ) -> isize;
        fn DeviceIoControl(
            device: isize,
            io_control_code: u32,
            in_buffer: *const core::ffi::c_void,
            in_buffer_size: u32,
            out_buffer: *mut core::ffi::c_void,
            out_buffer_size: u32,
            bytes_returned: *mut u32,
            overlapped: *mut core::ffi::c_void,
        ) -> i32;
        fn CloseHandle(handle: isize) -> i32;
    }

    let to_wide = |s: &str| -> Vec<u16> {
        OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    };

    let root_wide = to_wide(vol_key);
    let drive_type = unsafe { GetDriveTypeW(root_wide.as_ptr()) };

    let mut vol_name_buf = [0u16; 256];
    let mut fs_name_buf = [0u16; 64];
    let got_vol = unsafe {
        GetVolumeInformationW(
            root_wide.as_ptr(),
            vol_name_buf.as_mut_ptr(),
            vol_name_buf.len() as u32,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            fs_name_buf.as_mut_ptr(),
            fs_name_buf.len() as u32,
        )
    } != 0;
    let from_wide = |buf: &[u16]| -> String {
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf16_lossy(&buf[..len]).trim().to_string()
    };
    let vol_name = if got_vol { from_wide(&vol_name_buf) } else { String::new() };
    let fs_name = if got_vol { from_wide(&fs_name_buf) } else { String::new() };

    if drive_type == DRIVE_REMOTE {
        return CachedVolumeInfo {
            is_external: true,
            kind: "network".into(),
            volume_key: vol_key.to_string(),
            volume_label: if vol_name.is_empty() {
                format!("{letter}: 网络驱动器")
            } else {
                format!("{letter}: {vol_name}")
            },
            filesystem: fs_name,
            bus_type: "Network".into(),
            reason: "映射网络驱动器".into(),
            expires_at: Instant::now(),
        };
    }

    // Query STORAGE_DEVICE_DESCRIPTOR via zero-access CreateFileW (no admin rights needed!)
    // so USB external HDDs reporting DRIVE_FIXED (like WD Elements SE 2622) are accurately detected.
    let mut bus_type_id: Option<u8> = None;
    let mut product_id = String::new();
    let device_path = to_wide(&format!(r"\\.\{letter}:"));
    let handle = unsafe {
        CreateFileW(
            device_path.as_ptr(),
            0, // zero desired access: metadata-only IOCTL works for standard users without UAC
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            std::ptr::null(),
            OPEN_EXISTING,
            0,
            0,
        )
    };
    if handle != INVALID_HANDLE_VALUE && handle != 0 {
        let query = StoragePropertyQuery {
            property_id: 0, // StorageDeviceProperty
            query_type: 0,  // PropertyStandardQuery
            additional_parameters: [0],
        };
        let mut out_buf = [0u8; 1024];
        let mut returned: u32 = 0;
        let ok = unsafe {
            DeviceIoControl(
                handle,
                IOCTL_STORAGE_QUERY_PROPERTY,
                &query as *const _ as *const core::ffi::c_void,
                std::mem::size_of::<StoragePropertyQuery>() as u32,
                out_buf.as_mut_ptr() as *mut core::ffi::c_void,
                out_buf.len() as u32,
                &mut returned,
                std::ptr::null_mut(),
            )
        } != 0;
        unsafe { CloseHandle(handle) };
        if ok && returned >= 36 {
            // STORAGE_DEVICE_DESCRIPTOR layout:
            // offset 16: ProductIdOffset (u32), offset 28: BusType (u32 enum)
            let bus_val = u32::from_le_bytes([out_buf[28], out_buf[29], out_buf[30], out_buf[31]]);
            bus_type_id = u8::try_from(bus_val).ok();
            let prod_off =
                u32::from_le_bytes([out_buf[16], out_buf[17], out_buf[18], out_buf[19]]) as usize;
            if prod_off > 0 && prod_off < (returned as usize) {
                let slice = &out_buf[prod_off..returned as usize];
                let end = slice.iter().position(|&b| b == 0).unwrap_or(slice.len());
                product_id = String::from_utf8_lossy(&slice[..end]).trim().to_string();
            }
        }
    }

    let (bus_label, bus_is_external, bus_kind) = match bus_type_id {
        Some(7) => ("USB", true, "usb"),
        Some(4) => ("1394", true, "removable"),
        Some(12) => ("SD", true, "removable"),
        Some(13) => ("MMC", true, "removable"),
        Some(17) => ("NVMe", false, "internal"),
        Some(11) => ("SATA", false, "internal"),
        Some(3) => ("ATA", false, "internal"),
        Some(10) => ("SAS", false, "internal"),
        _ => ("", false, "internal"),
    };

    let is_external = bus_is_external
        || drive_type == DRIVE_REMOVABLE
        || drive_type == DRIVE_CDROM
        || (drive_type != DRIVE_FIXED && drive_type != 0);

    let kind = if !is_external {
        "internal".to_string()
    } else if bus_is_external {
        bus_kind.to_string()
    } else {
        "removable".to_string()
    };

    let mut label = format!("{letter}:");
    if !vol_name.is_empty() {
        label.push(' ');
        label.push_str(&vol_name);
    }
    if !product_id.is_empty() && !vol_name.eq_ignore_ascii_case(&product_id) {
        label.push_str(&format!(" ({product_id})"));
    }

    let reason = if is_external {
        let bus_desc = if !bus_label.is_empty() {
            format!("{bus_label} 外置磁盘")
        } else {
            "可移动外置磁盘".into()
        };
        if !fs_name.is_empty() {
            format!("{bus_desc}（{fs_name}）")
        } else {
            bus_desc
        }
    } else {
        String::new()
    };

    CachedVolumeInfo {
        is_external,
        kind,
        volume_key: vol_key.to_string(),
        volume_label: label,
        filesystem: fs_name,
        bus_type: bus_label.to_string(),
        reason,
        expires_at: Instant::now(),
    }
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
fn inspect_platform(_existing: &Path) -> CachedVolumeInfo {
    unknown_info("default".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_macos_usb_diskutil_plist() {
        let sample = r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>BusProtocol</key><string>USB</string>
  <key>FilesystemName</key><string>ExFAT</string>
  <key>Internal</key><false/>
  <key>MediaName</key><string>WD Elements SE 2622</string>
  <key>RemovableMediaOrExternalDevice</key><true/>
  <key>VolumeName</key><string>Elements</string>
</dict></plist>"#;
        let info = parse_diskutil_plist(sample, "/Volumes/Elements", "exfat").unwrap();
        assert!(info.is_external);
        assert_eq!(info.kind, "usb");
        assert_eq!(info.bus_type, "USB");
        assert_eq!(info.filesystem, "ExFAT");
        assert!(info.volume_label.contains("WD Elements SE 2622"));
    }

    #[test]
    fn parses_macos_internal_apfs_plist() {
        let sample = r#"<plist version="1.0"><dict>
  <key>BusProtocol</key><string>Apple Fabric</string>
  <key>FilesystemName</key><string>APFS</string>
  <key>Internal</key><true/>
  <key>RemovableMediaOrExternalDevice</key><false/>
  <key>VolumeName</key><string>Macintosh HD</string>
</dict></plist>"#;
        let info = parse_diskutil_plist(sample, "/Volumes/lev", "apfs").unwrap();
        assert!(!info.is_external);
        assert_eq!(info.kind, "internal");
    }

    #[test]
    fn matches_linux_longest_mount_and_classifies_usb_and_smb() {
        let mounts = "\
/dev/nvme0n1p2 / ext4 rw,relatime 0 0
/dev/sdb1 /media/user/WD\\0404TB exfat rw,nosuid 0 0
//192.168.50.114/bio /mnt/nas cifs rw 0 0
";
        let m_usb = match_linux_mount(mounts, Path::new("/media/user/WD 4TB/fastq")).unwrap();
        assert_eq!(m_usb.mount_point, "/media/user/WD 4TB");
        assert_eq!(linux_base_block_device(&m_usb.source).as_deref(), Some("sdb"));
        let usb_info = classify_linux_mount(
            &m_usb,
            Some("0\n"),
            Some("../devices/pci0000:00/0000:00:14.0/usb2/2-1/host3/target3:0:0/block/sdb"),
        );
        assert!(usb_info.is_external);
        assert_eq!(usb_info.kind, "usb");

        let m_nas = match_linux_mount(mounts, Path::new("/mnt/nas/project")).unwrap();
        let nas_info = classify_linux_mount(&m_nas, None, None);
        assert!(nas_info.is_external);
        assert_eq!(nas_info.kind, "network");

        let m_root = match_linux_mount(mounts, Path::new("/home/user/Downloads")).unwrap();
        assert_eq!(
            linux_base_block_device(&m_root.source).as_deref(),
            Some("nvme0n1")
        );
        let root_info = classify_linux_mount(&m_root, Some("0"), Some("../devices/pci0/nvme0"));
        assert!(!root_info.is_external);
    }

    #[test]
    fn parses_windows_drive_and_unc_roots() {
        assert_eq!(
            parse_windows_root(r"F:\data\project"),
            Some((r"F:\".into(), Some('F'), false))
        );
        assert_eq!(
            parse_windows_root(r"\\?\d:\Downloads"),
            Some((r"D:\".into(), Some('D'), false))
        );
        assert_eq!(
            parse_windows_root(r"\\192.168.50.114\share\bio"),
            Some((r"\\192.168.50.114\share".into(), None, true))
        );
    }

    #[test]
    fn inspect_local_temp_dir_reports_free_bytes_and_same_volume() {
        let tmp = std::env::temp_dir();
        let res = inspect_location(&tmp, Some(&tmp));
        assert!(res.free_bytes.is_some());
        assert_eq!(res.same_volume_as, Some(true));
    }

    #[cfg(windows)]
    #[test]
    fn win32_live_drives_probe_non_panicking() {
        for drive in [r"C:\", r"D:\", r"F:\"] {
            let p = Path::new(drive);
            if p.exists() {
                let info = inspect_location(p, Some(Path::new(r"C:\")));
                eprintln!(
                    "WIN32_FFI_PROBE {} => external={} kind={} bus={} fs={} label={} free={:?}",
                    drive,
                    info.is_external,
                    info.kind,
                    info.bus_type,
                    info.filesystem,
                    info.volume_label,
                    info.free_bytes
                );
                assert!(info.free_bytes.is_some(), "free_bytes missing on {drive}");
                assert!(!info.volume_key.is_empty(), "volume_key empty on {drive}");
            }
        }
    }
}
