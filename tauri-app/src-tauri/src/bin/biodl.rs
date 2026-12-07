//! Pure-Rust BioDownloader Pro headless Linux Web server & CLI (`biodl`).
//! Zero GUI / Tauri / Node.js dependencies; shares 100% of Pro 3.x Rust services & UI.

use biodownloader_pro::headless_server::{
    generate_session_token, start_server, BroadcastEventSink, ServerConfig,
};
use biodownloader_pro::host::{HostContext, NoopEventSink};
use biodownloader_pro::transfers::{NetworkMode, SubmitRequest};
use std::io::{self, Write};
use std::net::{IpAddr, Ipv4Addr};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

static SHUTDOWN_REQUESTED: AtomicBool = AtomicBool::new(false);

#[cfg(unix)]
extern "C" fn handle_unix_signal(_sig: libc::c_int) {
    SHUTDOWN_REQUESTED.store(true, Ordering::SeqCst);
}

#[cfg(unix)]
fn install_signal_handlers() {
    unsafe {
        let mut sa: libc::sigaction = std::mem::zeroed();
        sa.sa_sigaction = handle_unix_signal as *const () as usize;
        libc::sigemptyset(&mut sa.sa_mask);
        sa.sa_flags = 0;
        libc::sigaction(libc::SIGINT, &sa, std::ptr::null_mut());
        libc::sigaction(libc::SIGTERM, &sa, std::ptr::null_mut());
    }
}

#[cfg(not(unix))]
fn install_signal_handlers() {}

fn default_data_dir() -> PathBuf {
    if let Some(custom) = std::env::var_os("BIODL_PRO_DATA_DIR") {
        let p = PathBuf::from(custom);
        if !p.as_os_str().is_empty() {
            return p;
        }
    }
    if let Some(xdg) = std::env::var_os("XDG_DATA_HOME") {
        let p = PathBuf::from(xdg);
        if p.is_absolute() {
            return p.join("biodownloader-pro").join("data");
        }
    }
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/tmp"));
    home.join(".local/share/biodownloader-pro/data")
}

fn discover_exe_sibling(name: &str) -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    let candidate = dir.join(name);
    if candidate.is_dir() {
        return Some(candidate);
    }
    // Development cargo target fallback: target/debug/biodl -> ../../ui
    if name == "ui" {
        for ancestor in dir.ancestors().take(4) {
            let dev = ancestor.join("ui");
            if dev.join("index.html").is_file() {
                return Some(dev);
            }
        }
    }
    None
}

fn print_help() {
    println!(
        "BioDownloader Pro {} (pure-Rust Linux headless Web + CLI)\n\n\
         用法:\n  \
           biodl start [--host 127.0.0.1] [--port 43280] [--allow-remote] [--data-dir <dir>] [--browse-root <dir>]\n  \
           biodl login [--username <user>]\n  \
           biodl auth\n  \
           biodl logout\n  \
           biodl whoami\n  \
           biodl get <编号或链接...> [--output <dir>] [--mode direct|accelerated] [--format auto|fastq|sra]\n  \
           biodl status\n  \
           biodl doctor\n  \
           biodl --version",
        env!("CARGO_PKG_VERSION")
    );
}

fn parse_data_dir_and_roots(args: &[String]) -> (PathBuf, Vec<PathBuf>) {
    let mut data_dir = default_data_dir();
    let mut browse_roots = Vec::new();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--data-dir" if i + 1 < args.len() => {
                data_dir = PathBuf::from(&args[i + 1]);
                i += 2;
            }
            "--browse-root" if i + 1 < args.len() => {
                browse_roots.push(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            _ => i += 1,
        }
    }
    (data_dir, browse_roots)
}

async fn cmd_start(args: &[String]) -> Result<(), String> {
    let mut host_str = "127.0.0.1".to_owned();
    let mut port: u16 = 43280;
    let mut allow_remote = false;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--host" if i + 1 < args.len() => {
                host_str = args[i + 1].clone();
                i += 2;
            }
            "-p" | "--port" if i + 1 < args.len() => {
                port = args[i + 1]
                    .parse::<u16>()
                    .map_err(|_| format!("端口无效：{}", args[i + 1]))?;
                i += 2;
            }
            "--allow-remote" => {
                allow_remote = true;
                i += 1;
            }
            "--data-dir" | "--browse-root" if i + 1 < args.len() => {
                i += 2;
            }
            "--help" | "-h" => {
                print_help();
                return Ok(());
            }
            other => return Err(format!("未知参数：{other}")),
        }
    }
    let bind_ip: IpAddr = if host_str.eq_ignore_ascii_case("localhost") {
        IpAddr::V4(Ipv4Addr::LOCALHOST)
    } else {
        host_str
            .parse::<IpAddr>()
            .map_err(|_| format!("监听地址无效：{host_str}"))?
    };
    if !bind_ip.is_loopback() && !allow_remote {
        return Err(
            "默认仅监听 127.0.0.1（推荐配合 ssh -L 端口转发访问）；如确需监听非本机地址请显式添加 --allow-remote"
                .into(),
        );
    }

    let (data_dir, browse_roots) = parse_data_dir_and_roots(args);
    let resource_dir = discover_exe_sibling("resources");
    let ui_dir = discover_exe_sibling("ui");
    let (sink, events_tx) = BroadcastEventSink::new(256);
    let ctx = HostContext::open(
        data_dir.clone(),
        resource_dir.clone(),
        ui_dir.clone(),
        browse_roots,
        "headless-web",
        false,
        sink,
    )?;

    let token = generate_session_token();
    let running = start_server(
        Arc::clone(&ctx),
        events_tx,
        ServerConfig {
            bind_ip,
            port,
            allow_remote,
            session_token: token.clone(),
        },
    )
    .await?;

    let bound_port = running.local_addr.port();
    let user = std::env::var("USER").unwrap_or_else(|_| "用户名".into());
    println!(
        "BioDownloader Pro {} Linux 服务端已启动（PID {}）",
        env!("CARGO_PKG_VERSION"),
        std::process::id()
    );
    println!("  监听地址: http://{}", running.local_addr);
    println!("  数据目录: {}", data_dir.display());
    if let Some(res) = &resource_dir {
        println!("  内置资源: {}", res.display());
    }
    if allow_remote && !bind_ip.is_loopback() {
        eprintln!("  [警告] 已启用 --allow-remote 监听非回环地址，请仅在受信任网络下使用并妥善保管访问令牌！");
    }
    println!();
    println!("  1) 若安装在远程服务器，在自己电脑的新终端运行：");
    println!("     ssh -L {bound_port}:127.0.0.1:{bound_port} {user}@服务器地址");
    println!("  2) 在浏览器直接打开以下一次性解锁链接（自动写入 HttpOnly 会话并隐藏令牌）：");
    println!("     http://127.0.0.1:{bound_port}/?access_token={token}");
    println!("  3) 或打开 http://127.0.0.1:{bound_port}/ 后粘贴访问令牌：{token}");
    println!();
    println!("按 Ctrl+C 或发送 SIGTERM 可安全停止服务。");
    let _ = io::stdout().flush();

    install_signal_handlers();
    while !SHUTDOWN_REQUESTED.load(Ordering::SeqCst) {
        tokio::time::sleep(Duration::from_millis(120)).await;
    }

    println!("\n正在停止 BioDownloader Pro 服务端并清理子进程…");
    running.shutdown().await;
    ctx.shutdown();
    println!("已安全退出。");
    Ok(())
}

fn read_line_prompt(prompt: &str) -> Result<String, String> {
    print!("{prompt}");
    let _ = io::stdout().flush();
    let mut line = String::new();
    io::stdin()
        .read_line(&mut line)
        .map_err(|e| format!("读取输入失败：{e}"))?;
    Ok(line.trim().to_owned())
}

#[cfg(unix)]
fn read_secret_prompt(prompt: &str) -> Result<String, String> {
    print!("{prompt}");
    let _ = io::stdout().flush();
    let is_tty = unsafe { libc::isatty(libc::STDIN_FILENO) == 1 };
    let mut orig: libc::termios = unsafe { std::mem::zeroed() };
    let mut disabled = false;
    if is_tty && unsafe { libc::tcgetattr(libc::STDIN_FILENO, &mut orig) == 0 } {
        let mut raw = orig;
        raw.c_lflag &= !libc::ECHO;
        if unsafe { libc::tcsetattr(libc::STDIN_FILENO, libc::TCSANOW, &raw) == 0 } {
            disabled = true;
        }
    }
    let mut line = String::new();
    let res = io::stdin().read_line(&mut line);
    if disabled {
        unsafe {
            libc::tcsetattr(libc::STDIN_FILENO, libc::TCSANOW, &orig);
        }
        println!();
    }
    res.map_err(|e| format!("读取密钥失败：{e}"))?;
    Ok(line.trim().to_owned())
}

#[cfg(not(unix))]
fn read_secret_prompt(prompt: &str) -> Result<String, String> {
    read_line_prompt(prompt)
}

fn open_cli_context(args: &[String]) -> Result<Arc<HostContext>, String> {
    let (data_dir, browse_roots) = parse_data_dir_and_roots(args);
    HostContext::open(
        data_dir,
        discover_exe_sibling("resources"),
        discover_exe_sibling("ui"),
        browse_roots,
        "headless-web",
        false,
        Arc::new(NoopEventSink),
    )
}

async fn cmd_login(args: &[String]) -> Result<(), String> {
    let mut username = None;
    let mut i = 0;
    while i < args.len() {
        if (args[i] == "--username" || args[i] == "-u") && i + 1 < args.len() {
            username = Some(args[i + 1].clone());
            i += 2;
        } else {
            i += 1;
        }
    }
    let user = match username {
        Some(u) if !u.trim().is_empty() => u,
        _ => read_line_prompt("账号用户名或邮箱: ")?,
    };
    let password = read_secret_prompt("登录密码: ")?;
    if user.is_empty() || password.is_empty() {
        return Err("用户名与密码均不能为空".into());
    }
    let ctx = open_cli_context(args)?;
    let res = biodownloader_pro::commands::account_action(
        &ctx.account,
        &ctx.session,
        &ctx.transfers,
        account_client::ApiAction::Login {
            username: user,
            password,
        },
    )
    .await?;
    if res.status() < 400 {
        println!("登录成功，会话已保存至 {}", ctx.session.path.display());
        Ok(())
    } else {
        Err(format!(
            "登录失败（HTTP {}）：{}",
            res.status(),
            res.data()
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("请核对账号与密码")
        ))
    }
}

async fn cmd_auth(args: &[String]) -> Result<(), String> {
    let token = read_secret_prompt("粘贴账号 Token: ")?;
    if token.is_empty() || token.len() > 512 || token.chars().any(char::is_control) {
        return Err("Token 格式无效".into());
    }
    let ctx = open_cli_context(args)?;
    ctx.session.save_token(&token);
    println!("Token 已安全保存（0600）：{}", ctx.session.path.display());
    Ok(())
}

async fn cmd_logout(args: &[String]) -> Result<(), String> {
    let ctx = open_cli_context(args)?;
    biodownloader_pro::commands::account_logout(&ctx.account, &ctx.session, &ctx.transfers).await?;
    println!("已退出登录并清理本地会话。");
    Ok(())
}

async fn cmd_whoami(args: &[String]) -> Result<(), String> {
    let ctx = open_cli_context(args)?;
    let res = biodownloader_pro::commands::account_action(
        &ctx.account,
        &ctx.session,
        &ctx.transfers,
        account_client::ApiAction::Info {},
    )
    .await?;
    if res.status() < 400 {
        println!(
            "{}",
            serde_json::to_string_pretty(res.data()).unwrap_or_default()
        );
        Ok(())
    } else {
        Err("当前未登录或会话已失效，请运行 biodl login".into())
    }
}

async fn cmd_status(args: &[String]) -> Result<(), String> {
    let ctx = open_cli_context(args)?;
    let tasks = biodownloader_pro::commands::list_transfers(&ctx.transfers).await?;
    if tasks.is_empty() {
        println!("当前无传输记录。");
        return Ok(());
    }
    for t in tasks {
        println!(
            "[{}] {} ({} / {}) -> {}",
            t.state,
            t.name,
            t.received_bytes,
            t.total
                .map(|b| b.to_string())
                .unwrap_or_else(|| "?".into()),
            t.destination
        );
    }
    Ok(())
}

async fn cmd_doctor(args: &[String]) -> Result<(), String> {
    let ctx = open_cli_context(args)?;
    println!("BioDownloader Pro {} Linux 环境诊断", env!("CARGO_PKG_VERSION"));
    println!("  数据目录: {}", ctx.data_dir.display());
    println!(
        "  资源目录: {}",
        ctx.resource_dir
            .as_ref()
            .map(|p| p.display().to_string())
            .unwrap_or_else(|| "(未发现)".into())
    );
    println!(
        "  前端 UI : {}",
        ctx.ui_dir
            .as_ref()
            .map(|p| p.display().to_string())
            .unwrap_or_else(|| "(未发现)".into())
    );
    let accel = biodownloader_pro::commands::acceleration_status(&ctx.transfers).await?;
    println!(
        "  Mihomo  : supported={} ({})",
        accel["supported"], accel["message"]
    );
    let tools = biodownloader_pro::external_engine::external_inspect_tools_core(
        ctx.data_dir.clone(),
        ctx.resource_dir.clone(),
    )
    .await?;
    for tool in tools {
        println!(
            "  引擎 {:13}: {} [{}] {}",
            tool.kind,
            if tool.available { "OK" } else { "MISSING" },
            tool.source,
            tool.detail
        );
    }
    Ok(())
}

async fn cmd_get(args: &[String]) -> Result<(), String> {
    let mut targets: Vec<String> = Vec::new();
    let mut output_dir: Option<PathBuf> = None;
    let mut accelerated = false;
    let mut format = "auto".to_owned();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "-o" | "--output" if i + 1 < args.len() => {
                output_dir = Some(PathBuf::from(&args[i + 1]));
                i += 2;
            }
            "--mode" if i + 1 < args.len() => {
                accelerated = args[i + 1].eq_ignore_ascii_case("accelerated");
                i += 2;
            }
            "--format" if i + 1 < args.len() => {
                format = args[i + 1].to_ascii_lowercase();
                i += 2;
            }
            "--data-dir" | "--browse-root" if i + 1 < args.len() => {
                i += 2;
            }
            other if !other.starts_with('-') => {
                targets.push(other.to_owned());
                i += 1;
            }
            other => return Err(format!("未知参数：{other}")),
        }
    }
    if targets.is_empty() {
        return Err("请至少提供一个编号（如 SRR390728）或 HTTP(S) 直链".into());
    }
    let dir = output_dir
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建输出目录：{e}"))?;
    let dir = std::fs::canonicalize(&dir).map_err(|e| format!("输出目录无效：{e}"))?;

    let ctx = open_cli_context(args)?;
    if accelerated {
        let cache_dir = ctx.data_dir.join("cache");
        biodownloader_pro::commands::enable_acceleration(
            &ctx.account,
            &ctx.transfers,
            &cache_dir,
            Arc::clone(&ctx.events),
        )
        .await?;
    }

    let mode = if accelerated {
        NetworkMode::Accelerated
    } else {
        NetworkMode::Direct
    };
    let mut submit_reqs: Vec<SubmitRequest> = Vec::new();

    for target in targets {
        if target.starts_with("http://") || target.starts_with("https://") {
            let parsed = reqwest::Url::parse(&target).map_err(|_| format!("无效链接：{target}"))?;
            let name = parsed
                .path_segments()
                .and_then(|mut segs| segs.next_back())
                .filter(|s| !s.is_empty())
                .unwrap_or("download.bin")
                .to_owned();
            submit_reqs.push(SubmitRequest {
                url: target,
                directory: dir.clone(),
                folder: None,
                name,
                size: None,
                md5: None,
                network_mode: mode.clone(),
                billing_exempt: false,
            });
        } else {
            let query = if format == "sra"
                && !target.to_ascii_uppercase().starts_with("RAW")
                && (target.to_ascii_uppercase().starts_with("SRR")
                    || target.to_ascii_uppercase().starts_with("ERR")
                    || target.to_ascii_uppercase().starts_with("DRR"))
            {
                format!("RAW{}", target.to_ascii_uppercase())
            } else {
                target.clone()
            };
            let manifest =
                biodownloader_pro::commands::resolve_accession(&ctx.route_owner, query).await?;
            for f in manifest.files {
                let lower = f.filename.to_ascii_lowercase();
                if format == "fastq" && !lower.contains("fastq") && !lower.ends_with(".fq.gz") {
                    continue;
                }
                if format == "sra" && (lower.contains("fastq") || lower.ends_with(".fq.gz")) {
                    continue;
                }
                if let Some(src) = f
                    .sources
                    .iter()
                    .find(|s| s.url.starts_with("http://") || s.url.starts_with("https://"))
                {
                    submit_reqs.push(SubmitRequest {
                        url: src.url.clone(),
                        directory: dir.clone(),
                        folder: None,
                        name: f.filename.clone(),
                        size: f.size,
                        md5: f.md5.clone(),
                        network_mode: mode.clone(),
                        billing_exempt: false,
                    });
                }
            }
        }
    }

    if submit_reqs.is_empty() {
        ctx.shutdown();
        return Err("未解析到可下载的 HTTP(S) 文件".into());
    }

    let submitted =
        biodownloader_pro::commands::submit_transfers(&ctx.transfers, submit_reqs, None).await?;
    let ids: Vec<String> = submitted.iter().map(|t| t.key.id.clone()).collect();
    println!("已提交 {} 个下载任务至 {}", ids.len(), dir.display());

    install_signal_handlers();
    let mut failed;
    loop {
        if SHUTDOWN_REQUESTED.load(Ordering::SeqCst) {
            ctx.shutdown();
            return Err("用户中断下载".into());
        }
        let snaps = biodownloader_pro::commands::list_transfers(&ctx.transfers).await?;
        let mut done_count = 0usize;
        failed = 0;
        for id in &ids {
            if let Some(s) = snaps.iter().find(|t| &t.key.id == id) {
                match s.state.to_ascii_lowercase().as_str() {
                    "completed" => done_count += 1,
                    "failed" | "cancelled" | "canceled" => {
                        done_count += 1;
                        failed += 1;
                        eprintln!(
                            "任务失败 {}: {}",
                            s.name,
                            s.error.as_deref().unwrap_or("未知错误")
                        );
                    }
                    _ => {}
                }
            }
        }
        if done_count == ids.len() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(400)).await;
    }

    ctx.shutdown();
    if failed > 0 {
        return Err(format!("{failed} 个任务下载失败"));
    }
    println!("全部 {} 个任务已完成。", ids.len());
    Ok(())
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = match args.first().map(String::as_str) {
        None | Some("-h") | Some("--help") | Some("help") => {
            print_help();
            Ok(())
        }
        Some("-V") | Some("--version") | Some("version") => {
            println!(
                "BioDownloader Pro {} ({}-{}-rust)",
                env!("CARGO_PKG_VERSION"),
                std::env::consts::OS,
                std::env::consts::ARCH
            );
            Ok(())
        }
        Some("start") => cmd_start(&args[1..]).await,
        Some("login") => cmd_login(&args[1..]).await,
        Some("auth") => cmd_auth(&args[1..]).await,
        Some("logout") => cmd_logout(&args[1..]).await,
        Some("whoami") => cmd_whoami(&args[1..]).await,
        Some("status") => cmd_status(&args[1..]).await,
        Some("doctor") => cmd_doctor(&args[1..]).await,
        Some("get") => cmd_get(&args[1..]).await,
        Some(other) => Err(format!("未知子命令：{other}（运行 biodl --help 查看用法）")),
    };
    if let Err(err) = result {
        eprintln!("错误: {err}");
        std::process::exit(1);
    }
}
