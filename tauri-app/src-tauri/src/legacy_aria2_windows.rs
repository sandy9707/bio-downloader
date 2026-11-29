//! Narrow Windows recovery backend. Trusted local parents, not a hostile-user sandbox.
use super::*;
use std::os::windows::{
    fs::OpenOptionsExt,
    io::AsRawHandle,
};
#[path = "managed_windows.rs"]
mod security;


pub(super) fn path(path: &Path) -> Result<()> {
    use std::path::{Component, Prefix};
    if !path.is_absolute()
        || !matches!(path.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(),Prefix::Disk(_) | Prefix::VerbatimDisk(_)))
    {
        return Err(error());
    }
    for c in path.components() {
        if matches!(c, Component::ParentDir | Component::CurDir) { return Err(error()); }
        if let Component::Normal(n) = c {
            if n.to_string_lossy().contains(':') {
                return Err(error());
            }
        }
    }
    security::no_reparse(path).map_err(|_| error())
}
pub(super) fn identity(file: &File) -> Result<(u32, u32, u32)> {
    security::regular_identity(file).map_err(|_| error())
}
pub(super) fn read(path: &Path, locked: bool) -> Result<File> {
    self::path(path)?;
    let mut o = OpenOptions::new();
    o.read(true).custom_flags(0x00200000);
    if locked {
        o.share_mode(1);
    }
    let f = o.open(path).map_err(|_| error())?;
    identity(&f)?;
    Ok(f)
}
pub(super) fn private(path: &Path) -> Result<()> {
    self::path(path.parent().ok_or_else(error)?)?;
    if path.exists() {
        self::path(path)?;
        security::verify_acl(path, false).map_err(|_| error())?;
    } else {
        security::create(path).map_err(|_| error())?;
    }
    Ok(())
}
pub(super) fn new_private(path: &Path) -> Result<()> {
    security::create(path).map(|_| ()).map_err(|_| error())
}
pub(super) fn create_file(path: &Path) -> Result<File> {
    security::create_config(path).map_err(|_| error())
}
pub(super) fn configure(cmd: &mut Command, binary: &Path) -> Result<()> {
    security::configure_child_environment(cmd).map_err(|_| error())?;
    let root = binary.parent().ok_or_else(error)?;
    cmd.current_dir(root).env("OPENSSL_MODULES", root);
    Ok(())
}

pub(super) struct Runtime {
    pub binary: PathBuf,
    root: PathBuf,
    id: (u32, u32, u32),
    held: Vec<File>,
}
impl Runtime {
    pub fn prepare(owner: &Path, source: &Path) -> Result<Self> {
        let root = owner.join(format!("runtime-{}", uuid::Uuid::new_v4()));
        new_private(&root)?;
        let id = security::identity(&root).map_err(|_| error())?;
        let mut runtime = Self {
            binary: root.join("aria2c.exe"),
            root,
            id,
            held: Vec::new(),
        };
        for (relative, _, _) in MANIFEST {
            let mut input = read(&source.join(relative), true)?;
            let before = stamp(&input)?;
            let mut output = create_file(&runtime.root.join(relative))?;
            std::io::copy(&mut input, &mut output).map_err(|_| error())?;
            output.sync_all().map_err(|_| error())?;
            drop(output);
            if stamp(&input)? != before {
                return Err(error());
            }
            runtime.held.push(read(&runtime.root.join(relative), true)?);
        }
        if !super::valid_resources(&runtime.root) {
            return Err(RESOURCE_UNAVAILABLE.into());
        }
        Ok(runtime)
    }
    pub fn valid(&self) -> bool {
        security::identity(&self.root).ok() == Some(self.id)
            && security::verify_acl(&self.root, false).is_ok()
            && super::valid_resources(&self.root)
    }
}
impl Drop for Runtime {
    fn drop(&mut self) {
        self.held.clear();
        if security::identity(&self.root).ok() != Some(self.id) {
            return;
        }
        // Exact whitelist only; never recursively remove unknown files or follow replacements.
        for (name, _, _) in MANIFEST {
            let p = self.root.join(name);
            if path(&p).is_ok() {
                let _ = fs::remove_file(p);
            }
        }
        let _ = fs::remove_dir(&self.root);
    }
}
#[cfg(test)]
pub(super) fn test_child_modules(child: &std::process::Child, binary: &Path) -> Result<()> {
    use std::os::windows::ffi::OsStringExt;
    #[link(name="psapi")]
    extern "system" {
        fn EnumProcessModulesEx(process:*mut std::ffi::c_void, modules:*mut *mut std::ffi::c_void, size:u32, needed:*mut u32, filter:u32)->i32;
        fn GetModuleFileNameExW(process:*mut std::ffi::c_void, module:*mut std::ffi::c_void, path:*mut u16, size:u32)->u32;
    }
    // Test-only observation of this exact owned Child, never process-name discovery.
    std::thread::sleep(Duration::from_millis(150));
    let mut modules=[std::ptr::null_mut();256]; let mut needed=0;
    if unsafe { EnumProcessModulesEx(child.as_raw_handle(),modules.as_mut_ptr(),std::mem::size_of_val(&modules) as u32,&mut needed,3) }==0 || needed as usize>std::mem::size_of_val(&modules) { return Err("module observation unavailable".into()); }
    let runtime=binary.parent().ok_or_else(error)?.canonicalize().map_err(|_|error())?;
    let mut observed=Vec::new();
    for module in modules.iter().take(needed as usize/std::mem::size_of::<*mut std::ffi::c_void>()) {
        let mut buffer=[0u16;32768];
        let n=unsafe { GetModuleFileNameExW(child.as_raw_handle(),*module,buffer.as_mut_ptr(),buffer.len() as u32) } as usize;
        if n==0 || n>=buffer.len() { return Err(error()); }
        let path=PathBuf::from(std::ffi::OsString::from_wide(&buffer[..n]));
        let canonical=path.canonicalize().map_err(|_|error())?;
        let name=path.file_name().ok_or_else(error)?.to_string_lossy().to_ascii_lowercase();
        if let Some((_,_,expected))=MANIFEST.iter().find(|(n,_,_)|n.to_ascii_lowercase()==name) {
            if canonical.parent()!=Some(runtime.as_path()) || small_binary_hash(&path).as_deref()!=Some(*expected) { return Err("unexpected private module source".into()); }
        } else if !canonical.to_string_lossy().to_ascii_lowercase().contains("\\windows\\system32\\") { return Err("unexpected system module source".into()); }
        observed.push(path);
    }
    if !observed.iter().any(|p|p.file_name().is_some_and(|n|n.to_string_lossy().eq_ignore_ascii_case("libaria2-0.dll"))) { return Err("aria2 modules not ready".into()); }
    if let Some(root)=std::env::var_os("BIODL_ARIA2_EVIDENCE") {
        fs::write(PathBuf::from(root).join(format!("modules-{}.json",child.id())),serde_json::to_vec_pretty(&observed).map_err(|_|error())?).map_err(|_|error())?;
    }
    Ok(())
}
// Fixed trusted identities, not read from a caller-controlled package manifest.
pub(super) const MANIFEST: [(&str, u64, &str); 16] = [
    ("legacy.dll", 141429, "bded5aeba6e9ee061c01904009cfb0bad86fd9b4a74ee2aeec2646a9a9e09342"),
    (
        "aria2c.exe",
        29020,
        "45c48dbf03e001be672dbf2aa82d35936fcdfa694e2068a60ad8c5aa4860e931",
    ),
    (
        "ca-certificates.crt",
        181724,
        "028fca5150ee1915c4474489985d55c54fceaa680c754cc8d1301734f01b2232",
    ),
    (
        "libaria2-0.dll",
        3427334,
        "456f0904fad2c072dbc33dbb20d1b2185db9acd9d3e6c1dc36f5c18f1eb9e8a7",
    ),
    (
        "libcares-2.dll",
        275156,
        "a6eedc7793f680bed89808341f4169fc86c6a09594453fb8a76b09ff4078a140",
    ),
    (
        "libcrypto-3-x64.dll",
        5501287,
        "97308feea369b305e562c0098638a1b02a06f52ee9fcc4b8cf3da362ff563cf4",
    ),
    (
        "libgcc_s_seh-1.dll",
        150537,
        "791ebf66e99c7c1b4ed3666468cec45a0172b4c8942ac6c84c3e9cab3e1b5270",
    ),
    (
        "libiconv-2.dll",
        1141951,
        "94ec68fb8d342b6c91b6b48a8d95092819cdcd006a7166e0b68062f946afd08a",
    ),
    (
        "libintl-8.dll",
        298164,
        "0e5a178731e6be6d115442a6ade3df7f03265cd1fc4338f8b6f86a8001cbf582",
    ),
    (
        "libsqlite3-0.dll",
        1602869,
        "706dc94f86e64a84763d337811a85bd9185c92846015f094193e7275a9517978",
    ),
    (
        "libssh2-1.dll",
        311537,
        "7c9b4edb678b738b919950492c4a390482fdd644d1276d4728990fdd3c3ea989",
    ),
    (
        "libssl-3-x64.dll",
        998449,
        "8b71cd694f8edfbddc76674111278db6bcdcde0dcd63b99238420193848e6dbf",
    ),
    (
        "libstdc++-6.dll",
        2659194,
        "4e4822dc4aaa99383f581dae7ab9464ae89346c5ca742f7efbcdebe20b0fe7b5",
    ),
    (
        "libwinpthread-1.dll",
        64574,
        "e765ee6109a0080a7c42848911f4349099b3c15aa734d845cb0e438f6f5a91b5",
    ),
    (
        "libxml2-16.dll",
        1247040,
        "b30887288a3ab17f2fa983b512630d3aa20ceca2e29c2c26113c6e0f4e2b643a",
    ),
    (
        "zlib1.dll",
        127291,
        "11cd91171765cd65f1c3362e3df67e5f5a618a6b88c8cdec899b802eaf1c7b0d",
    ),
];
