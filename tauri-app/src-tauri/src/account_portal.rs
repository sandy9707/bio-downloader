//! Fixed external account portal; never receives URLs or account credentials.
use sha2::{Digest, Sha256};
use std::io::Write;
use std::process::{Command, Stdio};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex,
};
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};

const PORTAL_URL: &str = "https://biodown.ye.aimeals.cn/user/orders";
const CLOUD_URL: &str = "https://biodown.ye.aimeals.cn/user/cloud";
const OPEN_FAILED: &str = "无法打开系统浏览器，请检查默认浏览器设置后重试。";
const OPEN_BUSY: &str = "正在请求打开浏览器，请稍候再试。";
static OPEN_GATE: Mutex<Option<Instant>> = Mutex::new(None);

#[derive(serde::Deserialize)]
#[serde(try_from = "serde_json::Value")]
pub struct OpenRequest {}

impl TryFrom<serde_json::Value> for OpenRequest {
    type Error = &'static str;
    fn try_from(value: serde_json::Value) -> Result<Self, Self::Error> {
        match value {
            serde_json::Value::Object(fields) if fields.is_empty() => Ok(Self {}),
            _ => Err("官网入口不接受外部参数"),
        }
    }
}

fn fixed_command(os: &str, destination: &str) -> Result<Command, &'static str> {
    let program = match os {
        "macos" => "/usr/bin/open",
        "windows" => "explorer.exe",
        "linux" => "xdg-open",
        _ => return Err(OPEN_FAILED),
    };
    #[cfg(target_os = "windows")]
    let program = if os == "windows" {
        windows_explorer()?
    } else {
        program.into()
    };
    let mut command = Command::new(program);
    command.arg(destination);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    Ok(command)
}

fn guarded_open(
    gate: &Mutex<Option<Instant>>,
    destination: &str,
    launch: impl FnOnce(Command) -> Result<(), ()>,
) -> Result<(), &'static str> {
    // Hold through spawn acknowledgement; throttle rapid sequential clicks too.
    let mut last = gate.try_lock().map_err(|_| OPEN_BUSY)?;
    if last.is_some_and(|time| time.elapsed() < Duration::from_secs(2)) {
        return Err(OPEN_BUSY);
    }
    *last = Some(Instant::now());
    launch(fixed_command(std::env::consts::OS, destination)?).map_err(|_| OPEN_FAILED)
}

#[cfg(target_os = "windows")]
pub(crate) fn windows_explorer() -> Result<std::path::PathBuf, &'static str> {
    use std::os::windows::ffi::OsStringExt;
    #[link(name = "kernel32")]
    extern "system" {
        fn GetWindowsDirectoryW(buffer: *mut u16, size: u32) -> u32;
    }
    let mut buffer = vec![0u16; 32768];
    // SAFETY: writable UTF-16 buffer with the exact capacity passed to WinAPI.
    let length = unsafe { GetWindowsDirectoryW(buffer.as_mut_ptr(), buffer.len() as u32) } as usize;
    if length == 0 || length >= buffer.len() {
        return Err(OPEN_FAILED);
    }
    let directory = std::path::PathBuf::from(std::ffi::OsString::from_wide(&buffer[..length]));
    if !directory.is_absolute() {
        return Err(OPEN_FAILED);
    }
    Ok(directory.join("explorer.exe"))
}

fn launch_with<C: Send + 'static>(
    spawn: impl FnOnce() -> Result<C, ()> + Send + 'static,
    reap: impl FnOnce(C) + Send + 'static,
) -> Result<(), ()> {
    let (sent, received) = std::sync::mpsc::sync_channel(1);
    // Create the owner thread BEFORE the child: thread failure cannot orphan it.
    std::thread::Builder::new()
        .name("account-portal-reaper".into())
        .spawn(move || {
            match spawn() {
                Ok(child) => {
                    let _ = sent.send(Ok(()));
                    // Only this owner waits. Never kill a launcher that may become a browser.
                    reap(child);
                }
                Err(()) => {
                    let _ = sent.send(Err(()));
                }
            }
        })
        .map_err(|_| ())?;
    // Wait only for spawn acknowledgement, not child exit/page load.
    received.recv().map_err(|_| ())?
}

pub(crate) fn launch(mut command: Command) -> Result<(), ()> {
    launch_with(
        move || command.spawn().map_err(|_| ()),
        |mut child| {
            let _ = child.wait();
        },
    )
}

pub(crate) fn open_validated_url(destination: &str) -> Result<(), String> {
    guarded_open(&OPEN_GATE, destination, launch).map_err(str::to_string)
}

#[tauri::command]
pub async fn open_account_portal(request: OpenRequest) -> Result<(), String> {
    let _ = request;
    tauri::async_runtime::spawn_blocking(|| guarded_open(&OPEN_GATE, PORTAL_URL, launch))
        .await
        .map_err(|_| OPEN_FAILED.to_string())?
        .map_err(str::to_string)
}

#[tauri::command]
pub async fn open_cloud_workspace(request: OpenRequest) -> Result<(), String> {
    let _ = request;
    tauri::async_runtime::spawn_blocking(|| guarded_open(&OPEN_GATE, CLOUD_URL, launch))
        .await
        .map_err(|_| OPEN_FAILED.to_string())?
        .map_err(str::to_string)
}

// The UI supplies an order number only. Fetch the payable URL from the current account.
#[tauri::command]
pub async fn open_order_cashier(
    account: tauri::State<'_, super::commands::AccountState>,
    order_id: String,
) -> Result<(), String> {
    if order_id.len() > 80
        || !order_id.starts_with("ORD_")
        || !order_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_')
    {
        return Err("订单号无效".into());
    }
    let list = account
        .lock()
        .await
        .execute(account_client::ApiAction::Orders {})
        .await
        .map_err(|_| "无法读取当前账号的订单")?;
    let order = list.data()["orders"]
        .as_array()
        .and_then(|orders| {
            orders
                .iter()
                .find(|o| o["orderId"].as_str() == Some(&order_id) && o["status"] == "pending")
        })
        .ok_or("未找到待付款订单，请刷新订单记录")?;
    let url = reqwest::Url::parse(order["checkoutUrl"].as_str().unwrap_or(""))
        .map_err(|_| "收银台地址无效")?;
    if url.origin().ascii_serialization() != "https://zpayz.cn"
        || url.path() != "/submit.php"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || !url
            .query_pairs()
            .any(|(k, v)| k == "out_trade_no" && v == order_id.as_str())
    {
        return Err("收银台地址未确认，请通过官网钱包查看订单".into());
    }
    tauri::async_runtime::spawn_blocking(move || guarded_open(&OPEN_GATE, url.as_str(), launch))
        .await
        .map_err(|_| OPEN_FAILED.to_string())?
        .map_err(str::to_string)
}

const DOWNLOAD_PAGE: &str = "https://biodown-pro.ye.aimeals.cn/download";

#[tauri::command]
pub async fn open_pro_downloads(request: OpenRequest) -> Result<(), String> {
    let _ = request;
    tauri::async_runtime::spawn_blocking(|| guarded_open(&OPEN_GATE, DOWNLOAD_PAGE, launch))
        .await
        .map_err(|_| OPEN_FAILED.to_string())?
        .map_err(str::to_string)
}

fn release_version(page: &str, suffix: &str) -> Option<(u64, u64, u64)> {
    const PREFIX: &str = "https://biodown.ye.aimeals.cn/downloads/pro3/";
    page.split("href=\"")
        .skip(1)
        .filter_map(|rest| {
            let href = rest.split_once('"')?.0.strip_prefix(PREFIX)?;
            let (version, file) = href.split_once('/')?;
            if file != format!("BioDownloader-Pro-{version}-{suffix}") {
                return None;
            }
            let mut parts = version.split('.');
            let tuple = (
                parts.next()?.parse().ok()?,
                parts.next()?.parse().ok()?,
                parts.next()?.parse().ok()?,
            );
            parts.next().is_none().then_some(tuple)
        })
        .max()
}

struct ReleaseMeta {
    current: String,
    latest: String,
    available: bool,
    file_name: String,
    download_url: String,
    mirror_url: String,
    sha256_url: String,
}

async fn fetch_latest_release(app: &tauri::AppHandle) -> Result<ReleaseMeta, String> {
    let suffix = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => "macos-arm64.dmg",
        ("windows", "x86_64") => "windows-x64-setup.exe",
        _ => return Err("请在官网确认当前平台支持情况".into()),
    };
    let client = reqwest::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(8))
        .build()
        .map_err(|_| "更新检查初始化失败")?;
    let mut response = client
        .get(DOWNLOAD_PAGE)
        .send()
        .await
        .map_err(|_| "无法连接 Pro 官网")?
        .error_for_status()
        .map_err(|_| "下载页暂时不可用")?;
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "下载页读取中断")? {
        if body.len() + chunk.len() > 512 * 1024 {
            return Err("下载页超出预期大小".into());
        }
        body.extend_from_slice(&chunk);
    }
    let latest = release_version(
        std::str::from_utf8(&body).map_err(|_| "下载页格式无效")?,
        suffix,
    )
    .ok_or("未找到本平台的正式安装包，请前往官网下载页")?;
    let current = &app.package_info().version;
    let latest_str = format!("{}.{}.{}", latest.0, latest.1, latest.2);
    let file_name = format!("BioDownloader-Pro-{latest_str}-{suffix}");
    Ok(ReleaseMeta {
        current: current.to_string(),
        available: latest > (current.major, current.minor, current.patch),
        download_url: format!("https://biodown.ye.aimeals.cn/downloads/pro3/{latest_str}/{file_name}"),
        mirror_url: format!(
            "https://gh-proxy.org/https://github.com/sandy9707/bio-downloader/releases/download/v{latest_str}/{file_name}"
        ),
        sha256_url: format!("https://biodown.ye.aimeals.cn/downloads/pro3/{latest_str}/SHA256SUMS.txt"),
        latest: latest_str,
        file_name,
    })
}

fn parse_sha256_sums(body: &str, file_name: &str) -> Option<String> {
    body.lines().find_map(|line| {
        let mut parts = line.split_whitespace();
        let hash = parts.next()?.trim();
        let name = parts.next()?.trim().trim_start_matches('*');
        if name == file_name && hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            Some(hash.to_ascii_lowercase())
        } else {
            None
        }
    })
}

static UPDATE_IN_PROGRESS: AtomicBool = AtomicBool::new(false);

struct UpdateGuard;
impl UpdateGuard {
    fn acquire() -> Result<Self, String> {
        if UPDATE_IN_PROGRESS
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Err("后台更新任务正在进行中，请稍候…".into());
        }
        Ok(Self)
    }
}
impl Drop for UpdateGuard {
    fn drop(&mut self) {
        UPDATE_IN_PROGRESS.store(false, Ordering::SeqCst);
    }
}

fn emit_update_progress(app: &tauri::AppHandle, payload: serde_json::Value) {
    let _ = app.emit("pro-update-progress", payload);
}

#[allow(dead_code)]
fn strip_windows_verbatim_prefix(path: &std::path::Path) -> std::path::PathBuf {
    let raw = path.to_string_lossy();
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        std::path::PathBuf::from(format!(r"\\{unc}"))
    } else if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        std::path::PathBuf::from(stripped)
    } else {
        path.to_path_buf()
    }
}

#[allow(dead_code)]
fn resolve_macos_target_app(exe_path: Option<&std::path::Path>) -> std::path::PathBuf {
    if let Some(exe) = exe_path {
        for ancestor in exe.ancestors() {
            if ancestor.extension().and_then(|e| e.to_str()) == Some("app") {
                let raw = ancestor.to_string_lossy();
                if !raw.starts_with("/Volumes/") {
                    return ancestor.to_path_buf();
                }
            }
        }
    }
    std::path::PathBuf::from("/Applications/BioDownloader Pro.app")
}

#[allow(dead_code)]
const WINDOWS_CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[allow(dead_code)]
const WINDOWS_CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
// Win32 CreateProcessW forbids combining CREATE_NO_WINDOW with DETACHED_PROCESS (0x0000_0008):
// combining them causes powershell.exe to exit 0 immediately without executing -File.
#[allow(dead_code)]
const WINDOWS_HELPER_CREATION_FLAGS: u32 =
    WINDOWS_CREATE_NO_WINDOW | WINDOWS_CREATE_NEW_PROCESS_GROUP;

#[allow(dead_code)]
fn normalize_windows_install_dir(path: &std::path::Path) -> String {
    let raw = path.to_string_lossy();
    let trimmed = raw.trim_end_matches('\\');
    if trimmed.len() == 2 && trimmed.as_bytes()[1] == b':' {
        format!("{trimmed}\\")
    } else {
        trimmed.to_string()
    }
}

#[allow(dead_code)]
fn build_windows_update_job_json(
    old_pid: u32,
    installer: &std::path::Path,
    install_dir: &str,
    exe_path: &std::path::Path,
    target_version: &str,
    old_sha256: Option<&str>,
    log_path: &std::path::Path,
) -> serde_json::Value {
    serde_json::json!({
        "oldPid": old_pid,
        "installer": installer.to_string_lossy(),
        "installDir": install_dir,
        "exePath": exe_path.to_string_lossy(),
        "targetVersion": target_version,
        "oldSha256": old_sha256.unwrap_or(""),
        "logPath": log_path.to_string_lossy(),
    })
}

#[allow(dead_code)]
fn windows_updater_script() -> &'static str {
    concat!(
        "\u{FEFF}",
        "param(\r\n",
        "  [string]$JobFile = ''\r\n",
        ")\r\n",
        "$ErrorActionPreference = 'Continue'\r\n",
        "if ([string]::IsNullOrWhiteSpace($JobFile)) {\r\n",
        "  $JobFile = Join-Path $PSScriptRoot 'update-job.json'\r\n",
        "}\r\n",
        "$jobRaw = [System.IO.File]::ReadAllText($JobFile, [System.Text.Encoding]::UTF8)\r\n",
        "$job = $jobRaw | ConvertFrom-Json\r\n",
        "$OldPid = [int]$job.oldPid\r\n",
        "$Installer = [string]$job.installer\r\n",
        "$InstallDir = ([string]$job.installDir).TrimEnd('\\')\r\n",
        "if ($InstallDir -match '^[A-Za-z]:$') { $InstallDir = \"$InstallDir\\\" }\r\n",
        "$ExePath = [string]$job.exePath\r\n",
        "$TargetVersion = ([string]$job.targetVersion).Trim()\r\n",
        "$OldSha256 = ([string]$job.oldSha256).Trim().ToLowerInvariant()\r\n",
        "$LogPath = [string]$job.logPath\r\n",
        "function Write-Log([string]$msg) {\r\n",
        "  $line = '[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss.fff'), $msg\r\n",
        "  Add-Content -LiteralPath $LogPath -Value $line -Encoding UTF8 -ErrorAction SilentlyContinue\r\n",
        "}\r\n",
        "function Get-FileSha256Hex([string]$path) {\r\n",
        "  if (-not (Test-Path -LiteralPath $path)) { return '' }\r\n",
        "  $sha = [System.Security.Cryptography.SHA256]::Create()\r\n",
        "  $stream = $null\r\n",
        "  try {\r\n",
        "    $stream = [System.IO.File]::OpenRead($path)\r\n",
        "    $bytes = $sha.ComputeHash($stream)\r\n",
        "    return ([System.BitConverter]::ToString($bytes)).Replace('-', '').ToLowerInvariant()\r\n",
        "  } catch {\r\n",
        "    return ''\r\n",
        "  } finally {\r\n",
        "    if ($null -ne $stream) { $stream.Dispose() }\r\n",
        "    $sha.Dispose()\r\n",
        "  }\r\n",
        "}\r\n",
        "function Get-ExeVersion([string]$path) {\r\n",
        "  if (-not (Test-Path -LiteralPath $path)) { return '' }\r\n",
        "  try {\r\n",
        "    $vi = (Get-Item -LiteralPath $path).VersionInfo\r\n",
        "    $pv = if ($null -ne $vi.ProductVersion) { $vi.ProductVersion.Trim() } else { '' }\r\n",
        "    if (-not [string]::IsNullOrWhiteSpace($pv)) { return $pv }\r\n",
        "    $fv = if ($null -ne $vi.FileVersion) { $vi.FileVersion.Trim() } else { '' }\r\n",
        "    return $fv\r\n",
        "  } catch {\r\n",
        "    return ''\r\n",
        "  }\r\n",
        "}\r\n",
        "function Test-TargetInstalled([string]$path, [string]$targetVer, [string]$prevSha) {\r\n",
        "  if (-not (Test-Path -LiteralPath $path)) { return $false }\r\n",
        "  $ver = Get-ExeVersion $path\r\n",
        "  if (-not [string]::IsNullOrWhiteSpace($targetVer) -and -not [string]::IsNullOrWhiteSpace($ver)) {\r\n",
        "    if ($ver -eq $targetVer -or $ver.StartsWith(\"$targetVer.\") -or $ver.StartsWith(\"$targetVer-\")) {\r\n",
        "      return $true\r\n",
        "    }\r\n",
        "    return $false\r\n",
        "  }\r\n",
        "  if (-not [string]::IsNullOrWhiteSpace($prevSha)) {\r\n",
        "    $curSha = Get-FileSha256Hex $path\r\n",
        "    if (-not [string]::IsNullOrWhiteSpace($curSha) -and $curSha -ne $prevSha) {\r\n",
        "      return $true\r\n",
        "    }\r\n",
        "  }\r\n",
        "  return $false\r\n",
        "}\r\n",
        "function Wait-FileUnlocked([string]$path, [int]$maxChecks) {\r\n",
        "  for ($i = 0; $i -lt $maxChecks; $i++) {\r\n",
        "    if (-not (Test-Path -LiteralPath $path)) { return $true }\r\n",
        "    try {\r\n",
        "      $fs = [System.IO.File]::Open($path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)\r\n",
        "      $fs.Close()\r\n",
        "      return $true\r\n",
        "    } catch {\r\n",
        "      Start-Sleep -Milliseconds 250\r\n",
        "    }\r\n",
        "  }\r\n",
        "  return $false\r\n",
        "}\r\n",
        "function Start-UpdatedApp([string]$exe) {\r\n",
        "  $launchDir = Split-Path -Parent $exe\r\n",
        "  Write-Log \"Launching updated application: $exe (cwd=$launchDir)\"\r\n",
        "  try {\r\n",
        "    $launched = Start-Process -FilePath $exe -WorkingDirectory $launchDir -WindowStyle Normal -PassThru -ErrorAction Stop\r\n",
        "    Start-Sleep -Milliseconds 1200\r\n",
        "    if ($null -ne $launched) {\r\n",
        "      try {\r\n",
        "        if (-not $launched.HasExited) {\r\n",
        "          Write-Log \"Launch confirmed (PID=$($launched.Id) running)\"\r\n",
        "          return $true\r\n",
        "        }\r\n",
        "        Write-Log \"Launched PID=$($launched.Id) exited quickly with code $($launched.ExitCode)\"\r\n",
        "      } catch {\r\n",
        "        Write-Log \"Launch started (PID=$($launched.Id))\"\r\n",
        "        return $true\r\n",
        "      }\r\n",
        "    }\r\n",
        "  } catch {\r\n",
        "    Write-Log \"Start-Process launch failed: $($_.Exception.Message)\"\r\n",
        "  }\r\n",
        "  try {\r\n",
        "    $existing = Get-Process -Name 'biodownloader-pro' -ErrorAction SilentlyContinue\r\n",
        "    if ($existing) {\r\n",
        "      Write-Log 'Updated application process already running'\r\n",
        "      return $true\r\n",
        "    }\r\n",
        "  } catch {}\r\n",
        "  try {\r\n",
        "    Write-Log \"Fallback launch via explorer.exe: $exe\"\r\n",
        "    Start-Process -FilePath \"$env:SystemRoot\\explorer.exe\" -ArgumentList ('\"' + $exe + '\"') -WindowStyle Normal\r\n",
        "    Write-Log 'Fallback explorer launch requested'\r\n",
        "    return $true\r\n",
        "  } catch {\r\n",
        "    Write-Log \"ERROR: Fallback explorer launch failed: $($_.Exception.Message)\"\r\n",
        "    return $false\r\n",
        "  }\r\n",
        "}\r\n",
        "Write-Log \"Helper started: OldPid=$OldPid Target=$TargetVersion Installer=$Installer InstallDir=$InstallDir ExePath=$ExePath\"\r\n",
        "if ($OldPid -gt 0) {\r\n",
        "  $deadline = (Get-Date).AddSeconds(30)\r\n",
        "  while ((Get-Date) -lt $deadline) {\r\n",
        "    if (-not (Get-Process -Id $OldPid -ErrorAction SilentlyContinue)) { break }\r\n",
        "    Start-Sleep -Milliseconds 200\r\n",
        "  }\r\n",
        "  if (Get-Process -Id $OldPid -ErrorAction SilentlyContinue) {\r\n",
        "    Write-Log \"OldPid=$OldPid still running after 30s; stopping forcefully\"\r\n",
        "    Stop-Process -Id $OldPid -Force -ErrorAction SilentlyContinue\r\n",
        "    Start-Sleep -Milliseconds 600\r\n",
        "  }\r\n",
        "}\r\n",
        "try {\r\n",
        "  $normDir = $InstallDir.TrimEnd('\\') + '\\'\r\n",
        "  $procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue\r\n",
        "  if (-not $procs) {\r\n",
        "    $procs = Get-WmiObject Win32_Process -ErrorAction SilentlyContinue\r\n",
        "  }\r\n",
        "  if ($procs) {\r\n",
        "    $procs | Where-Object {\r\n",
        "      $_.ExecutablePath -and $_.ExecutablePath.StartsWith($normDir, [StringComparison]::OrdinalIgnoreCase)\r\n",
        "    } | ForEach-Object {\r\n",
        "      Write-Log \"Stopping lingering bundled child PID=$($_.ProcessId) ($($_.Name))\"\r\n",
        "      Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue\r\n",
        "    }\r\n",
        "  }\r\n",
        "} catch {}\r\n",
        "$unlockedExe = Wait-FileUnlocked $ExePath 40\r\n",
        "Write-Log \"Main binary unlock check: $unlockedExe\"\r\n",
        "foreach ($rel in @('managed-mihomo\\mihomo-windows-amd64.exe', 'legacy-aria2\\aria2c.exe')) {\r\n",
        "  $sub = Join-Path $InstallDir $rel\r\n",
        "  if (Test-Path -LiteralPath $sub) {\r\n",
        "    $null = Wait-FileUnlocked $sub 16\r\n",
        "  }\r\n",
        "}\r\n",
        "$nsisArgs = \"/S /UPDATE /D=$InstallDir\"\r\n",
        "$exitCode = -1\r\n",
        "$upgraded = $false\r\n",
        "$launchExe = $ExePath\r\n",
        "$fallbackExe = Join-Path $env:LOCALAPPDATA 'BioDownloader Pro\\biodownloader-pro.exe'\r\n",
        "for ($attempt = 1; $attempt -le 2; $attempt++) {\r\n",
        "  Write-Log \"Running NSIS attempt $attempt : $Installer $nsisArgs\"\r\n",
        "  try {\r\n",
        "    $psi = New-Object System.Diagnostics.ProcessStartInfo\r\n",
        "    $psi.FileName = $Installer\r\n",
        "    $psi.Arguments = $nsisArgs\r\n",
        "    $psi.WorkingDirectory = Split-Path -Parent $Installer\r\n",
        "    $psi.UseShellExecute = $false\r\n",
        "    $psi.CreateNoWindow = $true\r\n",
        "    $proc = [System.Diagnostics.Process]::Start($psi)\r\n",
        "    if ($null -eq $proc) {\r\n",
        "      Write-Log \"NSIS attempt $attempt failed to start process\"\r\n",
        "    } else {\r\n",
        "      $finished = $proc.WaitForExit(180000)\r\n",
        "      if (-not $finished) {\r\n",
        "        Write-Log \"NSIS attempt $attempt timed out after 180s; terminating\"\r\n",
        "        try { $proc.Kill() } catch {}\r\n",
        "        $exitCode = -2\r\n",
        "      } else {\r\n",
        "        $exitCode = $proc.ExitCode\r\n",
        "        Write-Log \"NSIS attempt $attempt exited with code $exitCode\"\r\n",
        "      }\r\n",
        "      $proc.Dispose()\r\n",
        "    }\r\n",
        "  } catch {\r\n",
        "    Write-Log \"NSIS attempt $attempt threw: $($_.Exception.Message)\"\r\n",
        "  }\r\n",
        "  Start-Sleep -Milliseconds 600\r\n",
        "  if (Test-TargetInstalled $ExePath $TargetVersion $OldSha256) {\r\n",
        "    $launchExe = $ExePath\r\n",
        "    $upgraded = $true\r\n",
        "    break\r\n",
        "  }\r\n",
        "  if ((Test-Path -LiteralPath $fallbackExe) -and (Test-TargetInstalled $fallbackExe $TargetVersion $OldSha256)) {\r\n",
        "    $launchExe = $fallbackExe\r\n",
        "    $upgraded = $true\r\n",
        "    break\r\n",
        "  }\r\n",
        "  Write-Log \"Post-attempt $attempt version check not yet target ($TargetVersion): current=$(Get-ExeVersion $ExePath)\"\r\n",
        "  Start-Sleep -Seconds 2\r\n",
        "}\r\n",
        "if ($upgraded) {\r\n",
        "  Write-Log \"Verified upgraded binary: $launchExe (version=$(Get-ExeVersion $launchExe))\"\r\n",
        "  $null = Start-UpdatedApp $launchExe\r\n",
        "} else {\r\n",
        "  Write-Log \"WARN: Silent install did not reach target $TargetVersion (exit=$exitCode, current=$(Get-ExeVersion $ExePath)); falling back to interactive passive installer\"\r\n",
        "  try {\r\n",
        "    Start-Process -FilePath $Installer -ArgumentList \"/P /UPDATE /R /D=$InstallDir\" -WorkingDirectory (Split-Path -Parent $Installer) -WindowStyle Normal\r\n",
        "    Write-Log 'Fallback passive installer (/P /UPDATE /R) launched'\r\n",
        "  } catch {\r\n",
        "    Write-Log \"Fallback passive installer failed: $($_.Exception.Message); launching plain installer\"\r\n",
        "    try {\r\n",
        "      Start-Process -FilePath $Installer -WindowStyle Normal\r\n",
        "    } catch {\r\n",
        "      Write-Log \"ERROR: Plain installer launch failed: $($_.Exception.Message)\"\r\n",
        "    }\r\n",
        "  }\r\n",
        "}\r\n"
    )
}

#[allow(dead_code)]
fn macos_updater_script() -> &'static str {
    concat!(
        "#!/bin/sh\n",
        "set -u\n",
        "OLD_PID=\"$1\"\n",
        "DMG_PATH=\"$2\"\n",
        "TARGET_APP=\"$3\"\n",
        "MOUNT_DIR=\"$4\"\n",
        "log() { printf '[%s] %s\\n' \"$(date '+%Y-%m-%d %H:%M:%S')\" \"$1\"; }\n",
        "log \"Helper started: OLD_PID=$OLD_PID DMG=$DMG_PATH TARGET=$TARGET_APP\"\n",
        "i=0\n",
        "while kill -0 \"$OLD_PID\" 2>/dev/null && [ \"$i\" -lt 120 ]; do\n",
        "  sleep 0.25\n",
        "  i=$((i + 1))\n",
        "done\n",
        "if kill -0 \"$OLD_PID\" 2>/dev/null; then\n",
        "  log \"OLD_PID=$OLD_PID still running after 30s; sending TERM\"\n",
        "  kill -TERM \"$OLD_PID\" 2>/dev/null || true\n",
        "  sleep 1\n",
        "fi\n",
        "mkdir -p \"$MOUNT_DIR\"\n",
        "/usr/bin/hdiutil detach -force \"$MOUNT_DIR\" >/dev/null 2>&1 || true\n",
        "if ! /usr/bin/hdiutil attach -nobrowse -readonly -mountpoint \"$MOUNT_DIR\" \"$DMG_PATH\" >/dev/null; then\n",
        "  log 'ERROR: hdiutil attach failed; reopening existing app'\n",
        "  /usr/bin/open -n -a \"$TARGET_APP\" >/dev/null 2>&1 || true\n",
        "  exit 1\n",
        "fi\n",
        "SRC_APP=\"$MOUNT_DIR/BioDownloader Pro.app\"\n",
        "PARENT_DIR=\"$(dirname \"$TARGET_APP\")\"\n",
        "STAGE_APP=\"$PARENT_DIR/.BioDownloader-Pro-update-$$.app\"\n",
        "BACKUP_APP=\"$PARENT_DIR/.BioDownloader-Pro-backup-$$.app\"\n",
        "rm -rf \"$STAGE_APP\" \"$BACKUP_APP\"\n",
        "if [ ! -d \"$SRC_APP\" ]; then\n",
        "  log 'ERROR: BioDownloader Pro.app missing inside DMG'\n",
        "  /usr/bin/hdiutil detach -force \"$MOUNT_DIR\" >/dev/null 2>&1 || true\n",
        "  /usr/bin/open -n -a \"$TARGET_APP\" >/dev/null 2>&1 || true\n",
        "  exit 1\n",
        "fi\n",
        "if ! /usr/bin/ditto \"$SRC_APP\" \"$STAGE_APP\"; then\n",
        "  log 'ERROR: ditto staging failed; cleaning up'\n",
        "  rm -rf \"$STAGE_APP\"\n",
        "  /usr/bin/hdiutil detach -force \"$MOUNT_DIR\" >/dev/null 2>&1 || true\n",
        "  /usr/bin/open -n -a \"$TARGET_APP\" >/dev/null 2>&1 || true\n",
        "  exit 1\n",
        "fi\n",
        "if [ -d \"$TARGET_APP\" ]; then\n",
        "  if ! mv \"$TARGET_APP\" \"$BACKUP_APP\"; then\n",
        "    log 'ERROR: failed moving existing app to backup'\n",
        "    rm -rf \"$STAGE_APP\"\n",
        "    /usr/bin/hdiutil detach -force \"$MOUNT_DIR\" >/dev/null 2>&1 || true\n",
        "    /usr/bin/open -n -a \"$TARGET_APP\" >/dev/null 2>&1 || true\n",
        "    exit 1\n",
        "  fi\n",
        "fi\n",
        "if ! mv \"$STAGE_APP\" \"$TARGET_APP\"; then\n",
        "  log 'ERROR: failed activating staged app; rolling back'\n",
        "  if [ -d \"$BACKUP_APP\" ]; then mv \"$BACKUP_APP\" \"$TARGET_APP\" || true; fi\n",
        "  rm -rf \"$STAGE_APP\"\n",
        "  /usr/bin/hdiutil detach -force \"$MOUNT_DIR\" >/dev/null 2>&1 || true\n",
        "  /usr/bin/open -n -a \"$TARGET_APP\" >/dev/null 2>&1 || true\n",
        "  exit 1\n",
        "fi\n",
        "rm -rf \"$BACKUP_APP\"\n",
        "/usr/bin/xattr -dr com.apple.quarantine \"$TARGET_APP\" >/dev/null 2>&1 || true\n",
        "/usr/bin/hdiutil detach -force \"$MOUNT_DIR\" >/dev/null 2>&1 || true\n",
        "rmdir \"$MOUNT_DIR\" >/dev/null 2>&1 || true\n",
        "log \"Update swap complete; launching $TARGET_APP\"\n",
        "sleep 0.5\n",
        "/usr/bin/open -n -a \"$TARGET_APP\" >/dev/null 2>&1 || /usr/bin/open \"$TARGET_APP\" >/dev/null 2>&1 || true\n",
        "log 'Launch invoked successfully'\n"
    )
}

#[cfg(target_os = "windows")]
fn windows_powershell() -> std::path::PathBuf {
    use std::os::windows::ffi::OsStringExt;
    #[link(name = "kernel32")]
    extern "system" {
        fn GetWindowsDirectoryW(buffer: *mut u16, size: u32) -> u32;
    }
    let mut buffer = vec![0u16; 32768];
    let length = unsafe { GetWindowsDirectoryW(buffer.as_mut_ptr(), buffer.len() as u32) } as usize;
    if length > 0 && length < buffer.len() {
        let candidate = std::path::PathBuf::from(std::ffi::OsString::from_wide(&buffer[..length]))
            .join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
        if candidate.is_file() {
            return candidate;
        }
    }
    std::path::PathBuf::from("powershell.exe")
}

async fn download_verified_installer(
    app: &tauri::AppHandle,
    version: &str,
    client: &reqwest::Client,
    url: &str,
    dest: &std::path::Path,
    expected_sha256: &str,
) -> Result<(), String> {
    let part = dest.with_extension("part");
    let mut resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("下载更新包失败: {e}"))?
        .error_for_status()
        .map_err(|e| format!("更新包服务器返回错误: {e}"))?;
    let total = resp.content_length().unwrap_or(0);
    let mut file = std::fs::File::create(&part).map_err(|_| "无法创建本地更新缓存文件")?;
    let mut hasher = Sha256::new();
    let mut downloaded: u64 = 0;
    let mut last_emit = Instant::now() - Duration::from_secs(1);
    emit_update_progress(
        app,
        serde_json::json!({
            "stage": "downloading",
            "version": version,
            "downloaded": 0,
            "total": total,
            "percent": 0,
        }),
    );
    while let Some(chunk) = resp.chunk().await.map_err(|_| "更新包下载中断")? {
        file.write_all(&chunk).map_err(|_| "写入本地更新包失败")?;
        hasher.update(&chunk);
        downloaded += chunk.len() as u64;
        if last_emit.elapsed() >= Duration::from_millis(200) {
            last_emit = Instant::now();
            let percent = if total > 0 {
                ((downloaded.saturating_mul(100)) / total).min(100)
            } else {
                0
            };
            emit_update_progress(
                app,
                serde_json::json!({
                    "stage": "downloading",
                    "version": version,
                    "downloaded": downloaded,
                    "total": total,
                    "percent": percent,
                }),
            );
        }
    }
    file.sync_all().map_err(|_| "刷新更新包磁盘缓存失败")?;
    drop(file);
    emit_update_progress(
        app,
        serde_json::json!({
            "stage": "verifying",
            "version": version,
            "downloaded": downloaded,
            "total": total.max(downloaded),
            "percent": 100,
        }),
    );
    let actual: String = hasher.finalize().iter().map(|b| format!("{b:02x}")).collect();
    if actual != expected_sha256 {
        let _ = std::fs::remove_file(&part);
        return Err(format!("安装包 SHA-256 校验失败（期望 {expected_sha256}，实际 {actual}）"));
    }
    if dest.exists() {
        let _ = std::fs::remove_file(dest);
    }
    std::fs::rename(&part, dest).map_err(|_| "保存已校验更新包失败")?;
    Ok(())
}

async fn ensure_verified_release(
    app: &tauri::AppHandle,
) -> Result<(ReleaseMeta, std::path::PathBuf, std::path::PathBuf, bool), String> {
    emit_update_progress(app, serde_json::json!({ "stage": "checking" }));
    let meta = fetch_latest_release(app).await?;
    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|_| "无法获取应用缓存目录")?
        .join("updates");
    if !meta.available {
        return Ok((meta, cache_dir, std::path::PathBuf::new(), false));
    }
    let client = reqwest::Client::builder()
        .https_only(true)
        .timeout(Duration::from_secs(240))
        .build()
        .map_err(|_| "更新下载器初始化失败")?;
    let sums_text = client
        .get(&meta.sha256_url)
        .send()
        .await
        .map_err(|_| "无法获取更新包 SHA-256 校验文件")?
        .error_for_status()
        .map_err(|_| "校验文件暂不可用")?
        .text()
        .await
        .map_err(|_| "读取校验文件失败")?;
    let expected_sha = parse_sha256_sums(&sums_text, &meta.file_name)
        .ok_or("校验文件中缺少当前平台安装包的 SHA-256 摘要")?;

    std::fs::create_dir_all(&cache_dir).map_err(|_| "无法创建更新缓存目录")?;
    let installer_path = cache_dir.join(&meta.file_name);

    let cached = match std::fs::read(&installer_path) {
        Ok(bytes) => {
            let actual: String = Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect();
            actual == expected_sha
        }
        Err(_) => false,
    };
    if !cached {
        if let Err(primary_err) = download_verified_installer(
            app,
            &meta.latest,
            &client,
            &meta.download_url,
            &installer_path,
            &expected_sha,
        )
        .await
        {
            download_verified_installer(
                app,
                &meta.latest,
                &client,
                &meta.mirror_url,
                &installer_path,
                &expected_sha,
            )
            .await
            .map_err(|mirror_err| format!("{primary_err}；镜像亦失败：{mirror_err}"))?;
        }
    }
    emit_update_progress(
        app,
        serde_json::json!({
            "stage": "ready",
            "version": meta.latest,
            "percent": 100,
            "cached": cached,
        }),
    );
    Ok((meta, cache_dir, installer_path, cached))
}

fn teardown_children_before_update(app: &tauri::AppHandle) {
    crate::external_engine::shutdown();
    crate::linux_web::shutdown();
    if let Some(owner) = app.try_state::<std::sync::Arc<crate::legacy_aria2::Owner>>() {
        owner.shutdown();
    }
    if let Some(owner) = app.try_state::<std::sync::Arc<crate::managed_mihomo::RouteOwner>>() {
        owner.shutdown();
    }
}

#[tauri::command]
pub async fn check_pro_release(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    let meta = fetch_latest_release(&app).await?;
    Ok(serde_json::json!({
        "current": meta.current,
        "latest": meta.latest,
        "available": meta.available,
        "downloadUrl": meta.download_url,
    }))
}

#[tauri::command]
pub async fn prepare_pro_release(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    let _guard = UpdateGuard::acquire()?;
    let (meta, _cache_dir, installer_path, cached) = ensure_verified_release(&app).await?;
    if !meta.available {
        return Ok(serde_json::json!({
            "ok": true,
            "available": false,
            "ready": false,
            "current": meta.current,
            "latest": meta.latest,
        }));
    }
    Ok(serde_json::json!({
        "ok": true,
        "available": true,
        "ready": true,
        "cached": cached,
        "current": meta.current,
        "latest": meta.latest,
        "path": installer_path.display().to_string(),
    }))
}

#[tauri::command]
pub async fn install_pro_release(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    let _guard = UpdateGuard::acquire()?;
    let (meta, cache_dir, installer_path, _cached) = ensure_verified_release(&app).await?;
    if !meta.available {
        return Ok(serde_json::json!({
            "ok": true,
            "upToDate": true,
            "current": meta.current,
            "latest": meta.latest,
        }));
    }

    emit_update_progress(
        &app,
        serde_json::json!({
            "stage": "applying",
            "version": meta.latest,
        }),
    );

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;

        let exe_path = std::env::current_exe()
            .map(|p| strip_windows_verbatim_prefix(&p))
            .map_err(|_| "无法定位当前运行程序路径")?;
        let install_dir_path = exe_path
            .parent()
            .ok_or("无法定位当前安装目录")?
            .to_path_buf();
        let install_dir_str = normalize_windows_install_dir(&install_dir_path);
        let installer_clean = strip_windows_verbatim_prefix(&installer_path);
        let cache_clean = strip_windows_verbatim_prefix(&cache_dir);
        let script_path = cache_clean.join("apply-update.ps1");
        let job_path = cache_clean.join("update-job.json");
        let log_path = cache_clean.join("update-helper.log");
        let boot_log_path = cache_clean.join("update-helper-bootstrap.log");

        let old_sha256 = std::fs::read(&exe_path).ok().map(|bytes| {
            Sha256::digest(&bytes)
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>()
        });
        let job_json = build_windows_update_job_json(
            std::process::id(),
            &installer_clean,
            &install_dir_str,
            &exe_path,
            &meta.latest,
            old_sha256.as_deref(),
            &log_path,
        );
        let job_bytes = serde_json::to_vec_pretty(&job_json)
            .map_err(|e| format!("无法序列化静默更新参数: {e}"))?;
        std::fs::write(&job_path, job_bytes)
            .map_err(|e| format!("无法写入静默更新参数文件: {e}"))?;
        std::fs::write(&script_path, windows_updater_script())
            .map_err(|e| format!("无法写入静默更新脚本: {e}"))?;
        let _ = std::fs::remove_file(&log_path);

        let (boot_stdout, boot_stderr) = match std::fs::File::create(&boot_log_path) {
            Ok(f) => match f.try_clone() {
                Ok(f2) => (Stdio::from(f), Stdio::from(f2)),
                Err(_) => (Stdio::null(), Stdio::from(f)),
            },
            Err(_) => (Stdio::null(), Stdio::null()),
        };

        let helper_spawn = Command::new(windows_powershell())
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-WindowStyle",
                "Hidden",
                "-File",
            ])
            .arg(&script_path)
            .creation_flags(WINDOWS_HELPER_CREATION_FLAGS)
            .stdin(Stdio::null())
            .stdout(boot_stdout)
            .stderr(boot_stderr)
            .spawn();

        let mut launched_via_helper = false;
        if let Ok(mut child) = helper_spawn {
            let deadline = Instant::now() + Duration::from_millis(1500);
            loop {
                match child.try_wait() {
                    Ok(Some(_status)) => {
                        // A healthy helper waits for OldPid (this running process) before exiting;
                        // an immediate exit means powershell.exe failed to run apply-update.ps1.
                        launched_via_helper = false;
                        break;
                    }
                    Ok(None) => {
                        let log_ready = std::fs::metadata(&log_path)
                            .map(|m| m.len() > 0)
                            .unwrap_or(false);
                        if log_ready || Instant::now() >= deadline {
                            launched_via_helper = true;
                            break;
                        }
                    }
                    Err(_) => {
                        launched_via_helper = true;
                        break;
                    }
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        }

        if !launched_via_helper {
            teardown_children_before_update(&app);
            // Direct NSIS native passive update + auto-relaunch fallback.
            // NSIS requires /D= to be last and unquoted even when the path contains spaces.
            let mut fallback = Command::new(&installer_clean);
            fallback
                .args(["/P", "/UPDATE", "/R"])
                .raw_arg(format!("/D={install_dir_str}"))
                .creation_flags(WINDOWS_CREATE_NEW_PROCESS_GROUP)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            fallback
                .spawn()
                .map_err(|e| format!("无法启动后台更新进程与安装程序: {e}"))?;
        } else {
            teardown_children_before_update(&app);
        }

        let app_handle = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(350));
            app_handle.exit(0);
        });
        return Ok(serde_json::json!({
            "ok": true,
            "version": meta.latest,
            "action": "launched_installer",
            "restarting": true,
            "mode": if launched_via_helper { "silent_helper" } else { "passive_fallback" },
            "path": installer_clean.display().to_string(),
            "logPath": log_path.display().to_string(),
        }));
    }

    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::PermissionsExt;
        let current_exe = std::env::current_exe().ok();
        let target_app = resolve_macos_target_app(current_exe.as_deref());
        let parent_dir = target_app
            .parent()
            .unwrap_or_else(|| std::path::Path::new("/Applications"));
        let probe_file = parent_dir.join(format!(".biodl-update-probe-{}", std::process::id()));
        let can_write_target = std::fs::File::create(&probe_file)
            .map(|_| {
                let _ = std::fs::remove_file(&probe_file);
                true
            })
            .unwrap_or(false);

        if can_write_target {
            let script_path = cache_dir.join("apply-update.sh");
            let log_path = cache_dir.join("update-helper.log");
            let mount_dir = cache_dir.join(format!("mnt-{}-{}", meta.latest, std::process::id()));
            std::fs::write(&script_path, macos_updater_script())
                .map_err(|e| format!("无法写入静默更新脚本: {e}"))?;
            let _ = std::fs::set_permissions(&script_path, std::fs::Permissions::from_mode(0o700));

            teardown_children_before_update(&app);

            let pid_str = std::process::id().to_string();
            Command::new("/bin/sh")
                .args([
                    "-c",
                    "nohup /bin/sh \"$1\" \"$2\" \"$3\" \"$4\" \"$5\" </dev/null >>\"$6\" 2>&1 &",
                    "--",
                    &script_path.to_string_lossy(),
                    &pid_str,
                    &installer_path.to_string_lossy(),
                    &target_app.to_string_lossy(),
                    &mount_dir.to_string_lossy(),
                    &log_path.to_string_lossy(),
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|e| format!("无法启动后台静默更新进程: {e}"))?;

            let app_handle = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(450));
                app_handle.exit(0);
            });
            return Ok(serde_json::json!({
                "ok": true,
                "version": meta.latest,
                "action": "replaced_and_relaunching",
                "restarting": true,
                "logPath": log_path.display().to_string(),
            }));
        }

        Command::new("/usr/bin/open")
            .arg(&installer_path)
            .spawn()
            .map_err(|e| format!("无法打开更新镜像: {e}"))?;
        return Ok(serde_json::json!({
            "ok": true,
            "version": meta.latest,
            "action": "opened_dmg",
            "restarting": false,
            "path": installer_path.display().to_string(),
        }));
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        Ok(serde_json::json!({
            "ok": true,
            "version": meta.latest,
            "action": "downloaded",
            "restarting": false,
            "path": installer_path.display().to_string(),
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fixed_command_and_request_reject_external_parameters() {
        for (os, program) in [
            ("macos", "/usr/bin/open"),
            ("windows", "explorer.exe"),
            ("linux", "xdg-open"),
        ] {
            let command = fixed_command(os, PORTAL_URL).unwrap();
            #[cfg(not(target_os = "windows"))]
            assert_eq!(command.get_program(), program);
            #[cfg(target_os = "windows")]
            if os == "windows" {
                assert_eq!(command.get_program(), windows_explorer().unwrap());
            } else {
                assert_eq!(command.get_program(), program);
            }
            assert_eq!(command.get_args().collect::<Vec<_>>(), vec![PORTAL_URL]);
        }
        assert!(fixed_command("other", PORTAL_URL).is_err());
        assert!(serde_json::from_str::<OpenRequest>("{}").is_ok());
        for value in [
            r#"{"url":"https://evil.invalid"}"#,
            r#"{"token":"secret"}"#,
            r#"{"query":"x"}"#,
            r#"{"autologin":true}"#,
            "null",
            "[]",
        ] {
            assert!(
                serde_json::from_str::<OpenRequest>(value).is_err(),
                "{value}"
            );
        }
    }

    #[test]
    fn mock_worker_reports_spawn_and_reaps_without_blocking_ack() {
        let (finish, wait) = std::sync::mpsc::channel();
        let (reaped, done) = std::sync::mpsc::channel();
        assert_eq!(
            launch_with(
                || Ok(7),
                move |child| {
                    assert_eq!(child, 7);
                    wait.recv().unwrap();
                    reaped.send(()).unwrap();
                }
            ),
            Ok(())
        );
        // Ack has returned while the synthetic child has not exited.
        assert!(done.try_recv().is_err());
        finish.send(()).unwrap();
        done.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(
            launch_with(|| Err::<(), _>(()), |_| panic!("no child to reap")),
            Err(())
        );
    }

    #[test]
    fn mock_open_is_single_flight_throttled_and_errors_are_safe() {
        let gate = Mutex::new(None);
        assert_eq!(
            guarded_open(&gate, PORTAL_URL, |_| {
                assert_eq!(
                    guarded_open(&gate, PORTAL_URL, |_| panic!("duplicate launch")),
                    Err(OPEN_BUSY)
                );
                Ok(())
            }),
            Ok(())
        );
        assert_eq!(
            guarded_open(&gate, PORTAL_URL, |_| panic!("rapid duplicate")),
            Err(OPEN_BUSY)
        );
        let gate = Mutex::new(None);
        assert_eq!(
            guarded_open(&gate, PORTAL_URL, |_| Err(())),
            Err(OPEN_FAILED)
        );
        // A failed launch is throttled too, then can be explicitly retried.
        *gate.lock().unwrap() = Some(Instant::now() - Duration::from_secs(3));
        assert_eq!(guarded_open(&gate, PORTAL_URL, |_| Ok(())), Ok(()));
    }

    #[test]
    fn updater_helpers_preserve_paths_and_scripts() {
        assert_eq!(
            strip_windows_verbatim_prefix(std::path::Path::new(r"\\?\C:\Users\we\BioDownloader Pro")),
            std::path::PathBuf::from(r"C:\Users\we\BioDownloader Pro")
        );
        assert_eq!(
            strip_windows_verbatim_prefix(std::path::Path::new(r"\\?\UNC\srv\share\dir")),
            std::path::PathBuf::from(r"\\srv\share\dir")
        );
        assert_eq!(
            resolve_macos_target_app(Some(std::path::Path::new(
                "/Applications/BioDownloader Pro.app/Contents/MacOS/biodownloader-pro"
            ))),
            std::path::PathBuf::from("/Applications/BioDownloader Pro.app")
        );
        assert_eq!(
            resolve_macos_target_app(Some(std::path::Path::new(
                "/Volumes/BioDownloader Pro/BioDownloader Pro.app/Contents/MacOS/biodownloader-pro"
            ))),
            std::path::PathBuf::from("/Applications/BioDownloader Pro.app")
        );
        let win_script = windows_updater_script();
        assert!(win_script.starts_with('\u{FEFF}'));
        assert!(win_script.contains("update-job.json"));
        assert!(win_script.contains("Get-Process -Id $OldPid"));
        assert!(win_script.contains("/S /UPDATE /D=$InstallDir"));
        assert!(win_script.contains("/P /UPDATE /R /D=$InstallDir"));
        assert!(win_script.contains("Test-TargetInstalled"));
        assert!(win_script.contains("Start-Process -FilePath $exe -WorkingDirectory $launchDir -WindowStyle Normal"));
        // Guard against regressing into mutually exclusive Win32 flags (DETACHED_PROCESS = 0x8).
        assert_eq!(WINDOWS_HELPER_CREATION_FLAGS & 0x0000_0008, 0);
        assert_eq!(WINDOWS_HELPER_CREATION_FLAGS, 0x0800_0200);
        assert_eq!(
            normalize_windows_install_dir(std::path::Path::new(r"C:\Users\we\BioDownloader Pro\")),
            r"C:\Users\we\BioDownloader Pro"
        );
        assert_eq!(
            normalize_windows_install_dir(std::path::Path::new(r"C:\")),
            r"C:\"
        );
        let job = build_windows_update_job_json(
            4242,
            std::path::Path::new(r"C:\tmp\setup.exe"),
            r"C:\Users\测试\BioDownloader Pro",
            std::path::Path::new(r"C:\Users\测试\BioDownloader Pro\biodownloader-pro.exe"),
            "3.0.18",
            Some("deadbeef"),
            std::path::Path::new(r"C:\tmp\update-helper.log"),
        );
        assert_eq!(job["oldPid"], 4242);
        assert_eq!(job["targetVersion"], "3.0.18");
        assert_eq!(job["installDir"], r"C:\Users\测试\BioDownloader Pro");
        let mac_script = macos_updater_script();
        assert!(mac_script.contains("kill -0 \"$OLD_PID\""));
        assert!(mac_script.contains("/usr/bin/ditto \"$SRC_APP\" \"$STAGE_APP\""));
        assert!(mac_script.contains("/usr/bin/open -n -a \"$TARGET_APP\""));
        assert_eq!(
            release_version(
                r#"<a href="https://biodown.ye.aimeals.cn/downloads/pro3/3.0.16/BioDownloader-Pro-3.0.16-windows-x64-setup.exe">dl</a>"#,
                "windows-x64-setup.exe"
            ),
            Some((3, 0, 16))
        );
    }
}

pub(crate) fn open_loopback(port: u16) -> Result<(), String> {
    let url = format!("http://127.0.0.1:{port}/");
    launch(fixed_command(std::env::consts::OS, &url)?).map_err(|_| OPEN_FAILED.to_owned())
}
