use http_transfer::{CancellationToken, Progress};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::Duration,
};
use url::Url;

pub(super) fn matches(raw: &str) -> bool {
    raw.starts_with("ftp://") || raw.starts_with("sftp://")
}

fn decode(path: &str) -> Result<String, String> {
    let mut bytes = Vec::new();
    let mut input = path.as_bytes().iter().copied();
    while let Some(byte) = input.next() {
        bytes.push(if byte == b'%' {
            let mut digit = || {
                input
                    .next()
                    .and_then(|b| (b as char).to_digit(16))
                    .ok_or("无效的路径编码")
            };
            (digit()? * 16 + digit()?) as u8
        } else {
            byte
        });
    }
    String::from_utf8(bytes).map_err(|_| "文件路径应为 UTF-8".into())
}
pub(super) fn validate(url: &Url) -> Result<String, String> {
    let host = url.host_str().ok_or("缺少服务器地址")?;
    if !matches!(url.scheme(), "ftp" | "sftp")
        || host.starts_with('-')
        || !host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".-:[]".contains(&b))
        || url.port() == Some(0)
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("请输入无密码的 FTP 或 SFTP 文件地址".into());
    }
    if (url.scheme() == "ftp" && !url.username().is_empty())
        || url.username().starts_with('-')
        || !url
            .username()
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    {
        return Err("FTP 使用匿名访问，SFTP 使用系统 SSH 密钥身份".into());
    }
    let path = decode(url.path())?;
    if !path.starts_with('/')
        || path.ends_with('/')
        || path.split('/').any(|c| c == ".." || c == ".")
        || path
            .chars()
            .any(|c| c.is_control() || "\\\"*?[]{};".contains(c))
    {
        return Err("请输入单个文件的绝对路径".into());
    }
    Ok(path)
}
fn program(name: &str) -> Result<PathBuf, String> {
    #[cfg(windows)]
    let base = crate::account_portal::windows_explorer()
        .map_err(str::to_owned)?
        .parent()
        .ok_or("Windows 系统目录不可用")?
        .join("System32");
    #[cfg(windows)]
    let path = if name == "curl" {
        base.join("curl.exe")
    } else {
        base.join("OpenSSH").join(format!("{name}.exe"))
    };
    #[cfg(not(windows))]
    let path = {
        let usr = Path::new("/usr/bin").join(name);
        if usr.is_file() {
            usr
        } else {
            std::env::var_os("PATH")
                .and_then(|pv| {
                    std::env::split_paths(&pv)
                        .map(|d| d.join(name))
                        .find(|p| p.is_file())
                })
                .unwrap_or(usr)
        }
    };
    path.is_file()
        .then_some(path)
        .ok_or_else(|| format!("系统未安装 {name}，请安装后重试"))
}
struct Stage(PathBuf);
impl Drop for Stage {
    fn drop(&mut self) {
        let _ = fs::remove_file(self.0.join("payload"));
        let _ = fs::remove_dir(&self.0);
    }
}
struct Guard(Child);
impl Drop for Guard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

pub(super) fn download(
    url: &Url,
    destination: &Path,
    token: &CancellationToken,
    mut progress: impl FnMut(Progress),
) -> Result<Option<u64>, String> {
    let remote = validate(url)?;
    if destination.exists() {
        return Err("目标文件已存在，请选择其他文件名".into());
    }
    let root = destination.parent().ok_or("无效下载目录")?;
    let tmp = root.join(format!(".biodl-{}", uuid::Uuid::new_v4()));
    let mut dir = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        dir.mode(0o700);
    }
    dir.create(&tmp).map_err(|_| "无法创建临时下载目录")?;
    let stage = Stage(tmp);
    let payload = stage.0.join("payload");
    let is_sftp = url.scheme() == "sftp";
    let mut cmd = Command::new(program(if is_sftp { "sftp" } else { "curl" })?);
    if is_sftp {
        let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
            .ok_or("无法定位用户的已知主机文件")?;
        let known = Path::new(&home).join(".ssh/known_hosts");
        if !known.is_file() {
            return Err("请先通过系统 SSH 核实并保存服务器指纹，再使用 SFTP".into());
        }
        let host = url.host_str().unwrap();
        let target = if url.username().is_empty() {
            host.to_owned()
        } else {
            format!("{}@{}", url.username(), host)
        };
        cmd.arg("-S").arg(program("ssh")?).args([
            "-F",
            "none",
            "-b",
            "-",
            "-o",
            "BatchMode=yes",
            "-o",
            "StrictHostKeyChecking=yes",
            "-o",
            "GlobalKnownHostsFile=none",
            "-o",
            "UpdateHostKeys=no",
            "-o",
            "ConnectTimeout=15",
            "-o",
            "ServerAliveInterval=20",
            "-o",
            "ServerAliveCountMax=3",
            "-o",
            "ClearAllForwardings=yes",
            "-o",
            "ForwardAgent=no",
        ]);
        let known = known
            .to_str()
            .ok_or("已知主机文件路径无效")?
            .replace('\\', "/");
        if known.contains(['\n', '\r', '\"', '%', '$']) {
            return Err("已知主机文件路径无法传给 OpenSSH".into());
        }
        cmd.arg("-o").arg(format!("UserKnownHostsFile=\"{known}\""));
        cmd.arg("-P")
            .arg(url.port().unwrap_or(22).to_string())
            .arg("--")
            .arg(target)
            .stdin(Stdio::piped());
    } else {
        cmd.args([
            "-q",
            "--globoff",
            "--proto",
            "=ftp",
            "--noproxy",
            "*",
            "--ftp-skip-pasv-ip",
            "--connect-timeout",
            "15",
            "--speed-limit",
            "1",
            "--speed-time",
            "90",
            "--fail",
            "--silent",
            "--output",
            "payload",
            "--",
        ])
        .arg(url.as_str())
        .stdin(Stdio::null());
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = Guard(
        cmd.current_dir(&stage.0)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| "系统传输组件无法启动")?,
    );
    if is_sftp {
        let mut input = child.0.stdin.take().ok_or("无法打开 SFTP 输入")?;
        writeln!(input, "get \"{remote}\" payload").map_err(|_| "SFTP 会话未启动")?;
    }
    let mut previous = 0;
    loop {
        if token.is_cancelled() {
            return Ok(None);
        }
        let bytes = fs::metadata(&payload).map(|m| m.len()).unwrap_or(0);
        if bytes != previous {
            progress(Progress {
                bytes,
                total: None,
                resumed_from: 0,
            });
            previous = bytes;
        }
        if let Some(status) = child.0.try_wait().map_err(|_| "无法读取传输进程状态")? {
            if !status.success() {
                return Err(if is_sftp {
                    "SFTP 失败，请核对服务器指纹、SSH 密钥权限和文件路径"
                } else {
                    "FTP 失败，请核对匿名访问权限、网络和文件路径"
                }
                .into());
            }
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let file = fs::File::open(&payload).map_err(|_| "下载未生成文件")?;
    file.sync_all().map_err(|_| "保存下载文件失败")?;
    let bytes = file.metadata().map_err(|_| "读取文件大小失败")?.len();
    if token.is_cancelled() {
        return Ok(None);
    }
    if fs::hard_link(&payload, destination).is_err()
        && fs::rename(&payload, destination).is_err()
    {
        fs::copy(&payload, destination)
            .map_err(|_| "无法发布文件，请确认目标目录权限与磁盘空间且同名文件不存在")?;
    }
    Ok(Some(bytes))
}
