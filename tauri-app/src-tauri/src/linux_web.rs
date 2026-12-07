use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    net::TcpListener,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{mpsc, Mutex},
    time::Duration,
};
use tauri::Manager;

#[derive(Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct Target {
    host: String,
    username: String,
    port: u16,
    remote: u16,
    local: u16,
}
impl Target {
    fn validate(&self) -> Result<(), String> {
        let valid_host = self.host.parse::<std::net::IpAddr>().is_ok()
            || self.host.split('.').all(|s| {
                !s.is_empty()
                    && s.len() <= 63
                    && !s.starts_with('-')
                    && !s.ends_with('-')
                    && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            });
        if !valid_host
            || self.host.len() > 253
            || self.username.is_empty()
            || self.username.len() > 64
            || self.username.starts_with('-')
            || !self
                .username
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_- .".contains(&b) && b != b' ')
            || self.port == 0
            || self.remote == 0
        {
            return Err("请检查服务器地址、用户名和端口".into());
        }
        Ok(())
    }
}
fn tool(name: &str) -> Result<Command, String> {
    #[cfg(unix)]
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
    #[cfg(windows)]
    let path = crate::account_portal::windows_explorer()
        .map_err(str::to_owned)?
        .parent()
        .ok_or("Windows 系统目录不可用")?
        .join("System32/OpenSSH")
        .join(format!("{name}.exe"));
    if !path.is_file() {
        return Err(format!("请安装系统 OpenSSH 客户端（缺少 {name}）"));
    }
    #[cfg_attr(not(windows), allow(unused_mut))]
    let mut cmd = Command::new(path);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    Ok(cmd)
}
fn inspect(t: &Target) -> Result<(String, String), String> {
    t.validate()?;
    let output = tool("ssh-keyscan")?
        .args([
            "-T",
            "5",
            "-t",
            "ed25519",
            "-p",
            &t.port.to_string(),
            &t.host,
        ])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .map_err(|_| "无法读取主机公钥")?;
    let text = String::from_utf8(output.stdout).map_err(|_| "主机公钥格式错误")?;
    let key = text
        .lines()
        .find_map(|s| {
            let mut fields = s.split_whitespace();
            fields.next()?;
            if fields.next()? != "ssh-ed25519" {
                return None;
            }
            fields.next().filter(|s| {
                s.len() <= 256
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"+/=".contains(&b))
            })
        })
        .ok_or("未收到服务器 Ed25519 主机公钥，请核对地址、端口和网络")?;
    let record = format!("biodl-pinned ssh-ed25519 {key}\n");
    let mut cmd = tool("ssh-keygen")?
        .args(["-E", "sha256", "-lf", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "无法计算指纹")?;
    let written = cmd.stdin.take().unwrap().write_all(record.as_bytes());
    let out = cmd.wait_with_output().map_err(|_| "无法读取指纹")?;
    if written.is_err() || !out.status.success() {
        return Err("服务器主机公钥无效".into());
    }
    let fingerprint = String::from_utf8_lossy(&out.stdout)
        .split_whitespace()
        .nth(1)
        .filter(|f| f.starts_with("SHA256:"))
        .ok_or("无效指纹")?
        .to_owned();
    Ok((record, fingerprint))
}
fn pin(root: &Path, t: &Target, record: &str, save: bool) -> Result<PathBuf, String> {
    let hash = Sha256::digest(format!("{}:{}", t.host.to_ascii_lowercase(), t.port));
    let dir = root.join(format!("{hash:x}"));
    let path = dir.join("known_hosts");
    match fs::read_to_string(&path) {
        Ok(old) if old != record => {
            return Err("此主机的已记录指纹已变化。请联系管理员核实。".into())
        }
        Ok(_) => (),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if save {
                fs::create_dir_all(&dir).map_err(|_| "无法建立指纹目录")?;
                let mut f = fs::OpenOptions::new()
                    .create_new(true)
                    .write(true)
                    .open(path)
                    .map_err(|_| "保存指纹失败，请重新检测")?;
                f.write_all(record.as_bytes())
                    .and_then(|_| f.sync_all())
                    .map_err(|_| "指纹记录写入失败")?;
            }
        }
        Err(_) => return Err("无法读取已有指纹".into()),
    };
    Ok(dir)
}
#[derive(Default)]
pub struct Tunnel {
    child: Option<Child>,
    port: u16,
    exiting: bool,
}
impl Tunnel {
    fn stop(&mut self) {
        if let Some(mut ch) = self.child.take() {
            let _ = ch.kill();
            let _ = ch.wait();
        }
        self.port = 0;
    }
    fn port(&mut self) -> u16 {
        if self
            .child
            .as_mut()
            .is_some_and(|c| !matches!(c.try_wait(), Ok(None)))
        {
            self.stop();
        }
        self.port
    }
}
static TUNNEL: Mutex<Tunnel> = Mutex::new(Tunnel {
    child: None,
    port: 0,
    exiting: false,
});
pub fn shutdown() {
    if let Ok(mut g) = TUNNEL.lock() {
        g.exiting = true;
        g.stop()
    }
}
#[derive(Serialize)]
pub struct Scan {
    fingerprint: String,
}
fn root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|p| p.join("linux-web-hostkeys"))
        .map_err(|_| "无法获取应用目录".into())
}
#[tauri::command]
pub async fn linux_web_scan(app: tauri::AppHandle, target: Target) -> Result<Scan, String> {
    let root = root(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let (record, fingerprint) = inspect(&target)?;
        pin(&root, &target, &record, false)?;
        Ok(Scan { fingerprint })
    })
    .await
    .map_err(|_| "主机检测中断")?
}
fn connect(root: &Path, t: Target, confirmed: String) -> Result<u16, String> {
    let mut g = TUNNEL.lock().map_err(|_| "隧道状态不可用")?;
    if g.exiting || g.port() != 0 {
        return Err("当前已有 SSH 连接或客户端正在退出".into());
    }
    let (record, fingerprint) = inspect(&t)?;
    if confirmed != fingerprint {
        return Err("主机指纹已变化，请重新核对".into());
    }
    let dir = pin(root, &t, &record, true)?;
    let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, t.local))
        .map_err(|_| "本机端口被占用")?;
    let port = listener
        .local_addr()
        .map_err(|_| "无法读取本机端口")?
        .port();
    drop(listener);
    let mut cmd = tool("ssh")?;
    cmd.current_dir(dir)
        .args([
            "-F",
            "none",
            "-N",
            "-T",
            "-o",
            "BatchMode=yes",
            "-o",
            "StrictHostKeyChecking=yes",
            "-o",
            "HostKeyAlias=biodl-pinned",
            "-o",
            "HostKeyAlgorithms=ssh-ed25519",
            "-o",
            "UserKnownHostsFile=known_hosts",
            "-o",
            "GlobalKnownHostsFile=none",
            "-o",
            "UpdateHostKeys=no",
            "-o",
            "ConnectTimeout=8",
            "-o",
            "ServerAliveInterval=15",
            "-o",
            "ServerAliveCountMax=2",
            "-o",
            "ExitOnForwardFailure=yes",
            "-o",
            "PermitLocalCommand=yes",
            "-o",
            "LocalCommand=echo BIODL_TUNNEL_READY",
            "-L",
            &format!("127.0.0.1:{port}:127.0.0.1:{}", t.remote),
            "-p",
            &t.port.to_string(),
            "-l",
            &t.username,
            &t.host,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = cmd.spawn().map_err(|_| "系统 SSH 启动失败")?;
    let stdout = child.stdout.take().unwrap();
    let (tx, rx) = mpsc::channel();
    let reader = std::thread::Builder::new().spawn(move || {
        let mut line = String::new();
        let _ = BufReader::new(stdout).read_line(&mut line);
        let _ = tx.send(line.trim() == "BIODL_TUNNEL_READY");
    });
    if reader.is_err()
        || rx.recv_timeout(Duration::from_secs(12)) != Ok(true)
        || !matches!(child.try_wait(), Ok(None))
    {
        let _ = child.kill();
        let _ = child.wait();
        return Err(
            "SSH 未能建立转发。请核对原账号授权、ssh-agent 密钥、本机端口及服务器的转发权限。"
                .into(),
        );
    }
    g.child = Some(child);
    g.port = port;
    Ok(port)
}
#[tauri::command]
pub async fn linux_web_connect(
    app: tauri::AppHandle,
    target: Target,
    fingerprint: String,
) -> Result<u16, String> {
    let root = root(&app)?;
    tauri::async_runtime::spawn_blocking(move || connect(&root, target, fingerprint))
        .await
        .map_err(|_| "SSH 连接中断")?
}
#[tauri::command]
pub async fn linux_web_status() -> Result<u16, String> {
    tauri::async_runtime::spawn_blocking(|| {
        TUNNEL
            .lock()
            .map(|mut g| g.port())
            .map_err(|_| "无法读取连接状态".to_string())
    })
    .await
    .map_err(|_| "状态检测中断")?
}
#[tauri::command]
pub async fn linux_web_disconnect() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(|| {
        TUNNEL
            .lock()
            .map(|mut g| g.stop())
            .map_err(|_| "无法断开连接".to_string())
    })
    .await
    .map_err(|_| "断开连接中断")?
}
#[tauri::command]
pub async fn linux_web_open() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(|| {
        let mut g = TUNNEL.lock().map_err(|_| "无法读取连接状态")?;
        let port = g.port();
        if port == 0 {
            return Err("请先连接 SSH 隧道".to_string());
        }
        crate::account_portal::open_loopback(port)
    })
    .await
    .map_err(|_| "打开网页中断")?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[ignore = "requires isolated loopback SSH fixture and temporary agent"]
    fn loopback_web_through_system_ssh() {
        use std::io::Read;
        let t = Target {
            host: "127.0.0.1".into(),
            username: "fixture".into(),
            port: std::env::var("FIXTURE_SSH_PORT").unwrap().parse().unwrap(),
            remote: 43280,
            local: 0,
        };
        let root = PathBuf::from(std::env::var_os("FIXTURE_PINS").unwrap());
        let (_, fp) = inspect(&t).unwrap();
        assert!(connect(&root, t.clone(), "wrong".into()).is_err());
        let local = connect(&root, t.clone(), fp.clone()).unwrap();
        let mut stream =
            std::net::TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, local)).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        stream.write_all(b"GET / HTTP/1.0\r\n\r\n").unwrap();
        let mut text = String::new();
        stream.read_to_string(&mut text).unwrap();
        assert!(text.contains("synthetic-linux-web"));
        TUNNEL.lock().unwrap().stop();
        assert!(std::net::TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, local)).is_err());
        let local = connect(&root, t, fp).unwrap();
        shutdown();
        assert!(std::net::TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, local)).is_err());
    }
}
