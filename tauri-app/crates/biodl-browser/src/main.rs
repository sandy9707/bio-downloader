#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::{Deserialize, Serialize};
use std::{
    io::{Read, Write},
    net::{SocketAddr, TcpStream},
    path::PathBuf,
    sync::Mutex,
    time::Duration,
};
use tauri::{
    webview::DownloadEvent, Emitter, LogicalPosition, LogicalSize, Manager, WebviewBuilder,
    WebviewUrl, WindowBuilder,
};

struct BridgeConfig {
    bridge_url: String,
    token: String,
    proxy_url: Option<String>,
    profile_dir: Option<PathBuf>,
    theme: String,
    child_created: Mutex<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct EnqueueItem {
    url: String,
    name: String,
}

const SNIFFER_SCRIPT: &str = r#"
(function() {
  if (window.__biodlSnifferInstalled) return;
  window.__biodlSnifferInstalled = true;
  const IMPORTANT_RE = /\.(?:fastq|fq|sra|bam|cram|vcf|bcf|h5|h5ad|rds|rdata|tar|tgz|gz|bz2|xz|zip|csv|tsv|bed|gtf|gff|fa|fna|fasta)(?:[?#].*)?$|zip_download|efetch|sviewer|generate_curl_config|\/files\/[^/?#]+/i;
  const seen = new Set();
  function report(url, kind) {
    try {
      if (!url || typeof url !== 'string') return;
      const abs = new URL(url, location.href).href;
      if (!/^https?:\/\//i.test(abs) || abs.length > 4096 || seen.has(abs)) return;
      const important = IMPORTANT_RE.test(abs);
      if (!important && kind !== 'download') return;
      seen.add(abs);
      const name = decodeURIComponent((new URL(abs).pathname.split('/').pop() || '') || 'resource');
      if (window.__TAURI_INTERNALS__ && typeof window.__TAURI_INTERNALS__.invoke === 'function') {
        window.__TAURI_INTERNALS__.invoke('report_sniffed', { url: abs, name, kind, important }).catch(() => {});
      }
    } catch {}
  }
  function scanLinks() {
    try {
      document.querySelectorAll('a[href]').forEach(a => report(a.getAttribute('href'), 'link'));
    } catch {}
  }
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function(input, init) {
      try { report(typeof input === 'string' ? input : input?.url, 'fetch'); } catch {}
      return origFetch.apply(this, arguments);
    };
  }
  const origOpen = XMLHttpRequest.prototype.open;
  if (typeof origOpen === 'function') {
    XMLHttpRequest.prototype.open = function(method, url) {
      try { report(String(url || ''), 'xhr'); } catch {}
      return origOpen.apply(this, arguments);
    };
  }
  window.addEventListener('DOMContentLoaded', scanLinks);
  setInterval(scanLinks, 2500);
})();
"#;

fn require_chrome(webview: &tauri::Webview) -> Result<(), String> {
    if webview.label() != "chrome" {
        return Err("forbidden".into());
    }
    Ok(())
}

fn looks_like_data_url(raw: &str) -> bool {
    let lower = raw.to_ascii_lowercase();
    let base = lower.split(['?', '#']).next().unwrap_or(&lower);
    [
        ".fastq", ".fq", ".sra", ".bam", ".cram", ".vcf", ".bcf", ".h5", ".h5ad", ".rds",
        ".rdata", ".tar", ".tgz", ".gz", ".bz2", ".xz", ".zip", ".csv", ".tsv", ".bed",
        ".gtf", ".gff", ".fa", ".fna", ".fasta",
    ]
    .iter()
    .any(|ext| base.ends_with(ext))
        || lower.contains("zip_download")
        || lower.contains("efetch")
        || lower.contains("generate_curl_config")
}

fn parse_args() -> BridgeConfig {
    let mut args = std::env::args().skip(1);
    let mut bridge_url = String::new();
    let mut token = String::new();
    let mut proxy_url = None;
    let mut profile_dir = None;
    let mut theme = "light".to_string();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--bridge" => bridge_url = args.next().unwrap_or_default(),
            "--token" => token = args.next().unwrap_or_default(),
            "--proxy" => proxy_url = args.next().filter(|s| !s.trim().is_empty()),
            "--profile" => profile_dir = args.next().map(PathBuf::from),
            "--theme" => theme = args.next().unwrap_or_else(|| "light".into()),
            _ => {}
        }
    }
    BridgeConfig {
        bridge_url,
        token,
        proxy_url,
        profile_dir,
        theme,
        child_created: Mutex::new(false),
    }
}

fn post_to_pro(bridge_url: &str, token: &str, items: &[EnqueueItem]) -> Result<(), String> {
    if bridge_url.is_empty() || token.is_empty() {
        return Err("未连接到 BioDownloader Pro 主窗口".into());
    }
    let parsed = url::Url::parse(bridge_url).map_err(|e| format!("桥接地址无效：{e}"))?;
    let host = parsed.host_str().unwrap_or("");
    if host != "127.0.0.1" && host != "localhost" {
        return Err("仅允许连接本机 BioDownloader Pro 主窗口".into());
    }
    let port = parsed
        .port_or_known_default()
        .ok_or_else(|| "缺少桥接端口".to_string())?;
    let path = match parsed.query() {
        Some(q) => format!("{}?{}", parsed.path(), q),
        None => parsed.path().to_string(),
    };
    let body = serde_json::to_vec(&serde_json::json!({ "items": items }))
        .map_err(|e| format!("序列化失败：{e}"))?;
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(3))
        .map_err(|e| format!("无法联系主窗口：{e}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
    let req = format!(
        "POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nX-BioDL-Token: {token}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream
        .write_all(req.as_bytes())
        .and_then(|_| stream.write_all(&body))
        .map_err(|e| format!("发送请求失败：{e}"))?;
    let mut resp = String::new();
    let _ = stream.read_to_string(&mut resp);
    let status = resp.lines().next().unwrap_or("");
    if !status.contains(" 200 ") && !status.contains(" 204 ") {
        return Err(format!(
            "主窗口拒绝请求（{}）",
            if status.is_empty() { "无响应" } else { status }
        ));
    }
    Ok(())
}

#[tauri::command]
fn browser_init_info(
    webview: tauri::Webview,
    cfg: tauri::State<'_, BridgeConfig>,
) -> Result<serde_json::Value, String> {
    require_chrome(&webview)?;
    Ok(serde_json::json!({
        "theme": cfg.theme,
        "proxyActive": cfg.proxy_url.is_some(),
        "bridgeConnected": !cfg.bridge_url.is_empty() && !cfg.token.is_empty(),
    }))
}

#[tauri::command]
fn report_sniffed(
    app: tauri::AppHandle,
    url: String,
    name: String,
    kind: String,
    important: bool,
) {
    if url.len() > 4096 || (!url.starts_with("http://") && !url.starts_with("https://")) {
        return;
    }
    let _ = app.emit_to(
        "chrome",
        "sniffed-resource",
        serde_json::json!({ "url": url, "name": name, "kind": kind, "important": important }),
    );
}

#[tauri::command]
async fn send_to_pro(
    webview: tauri::Webview,
    cfg: tauri::State<'_, BridgeConfig>,
    items: Vec<EnqueueItem>,
) -> Result<(), String> {
    require_chrome(&webview)?;
    let bridge_url = cfg.bridge_url.clone();
    let token = cfg.token.clone();
    tauri::async_runtime::spawn_blocking(move || post_to_pro(&bridge_url, &token, &items))
        .await
        .map_err(|e| format!("内部转发失败：{e}"))?
}

#[tauri::command]
fn browser_navigate(
    webview: tauri::Webview,
    app: tauri::AppHandle,
    cfg: tauri::State<'_, BridgeConfig>,
    url: String,
) -> Result<(), String> {
    require_chrome(&webview)?;
    let parsed = url::Url::parse(&url).map_err(|_| "无效网址".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("仅支持 HTTP/HTTPS 网页地址".into());
    }
    if let Some(wv) = app.get_webview("content") {
        wv.navigate(parsed).map_err(|e| format!("导航失败：{e}"))?;
        let _ = wv.show();
        return Ok(());
    }
    let window = app
        .get_window("main")
        .ok_or_else(|| "主窗口不存在".to_string())?;
    let bridge_url = cfg.bridge_url.clone();
    let token = cfg.token.clone();
    let app_for_dl = app.clone();
    let app_for_nav = app.clone();
    let mut builder = WebviewBuilder::new("content", WebviewUrl::External(parsed))
        .initialization_script(SNIFFER_SCRIPT)
        .on_navigation(move |nav_url| {
            let raw = nav_url.as_str();
            let _ = app_for_nav.emit_to("chrome", "browser-url", raw);
            if looks_like_data_url(raw) {
                let name = nav_url
                    .path_segments()
                    .and_then(|s| s.last())
                    .filter(|s| !s.is_empty())
                    .unwrap_or("resource")
                    .to_string();
                let _ = app_for_nav.emit_to(
                    "chrome",
                    "sniffed-resource",
                    serde_json::json!({ "url": raw, "name": name, "kind": "nav", "important": true }),
                );
            }
            true
        })
        .on_download(move |_wv, event| {
            if let DownloadEvent::Requested { url, .. } = event {
                let raw = url.as_str().to_string();
                let name = url
                    .path_segments()
                    .and_then(|s| s.last())
                    .filter(|s| !s.is_empty())
                    .unwrap_or("download")
                    .to_string();
                let bridge = bridge_url.clone();
                let tok = token.clone();
                let app_handle = app_for_dl.clone();
                std::thread::spawn(move || {
                    match post_to_pro(
                        &bridge,
                        &tok,
                        &[EnqueueItem {
                            url: raw.clone(),
                            name: name.clone(),
                        }],
                    ) {
                        Ok(()) => {
                            let _ = app_handle.emit_to(
                                "chrome",
                                "download-intercepted",
                                serde_json::json!({ "url": raw, "name": name }),
                            );
                        }
                        Err(err) => {
                            let _ = app_handle.emit_to(
                                "chrome",
                                "download-intercept-failed",
                                serde_json::json!({ "url": raw, "name": name, "error": err }),
                            );
                        }
                    }
                });
                return false;
            }
            true
        });
    if let Some(proxy) = &cfg.proxy_url {
        if let Ok(proxy_parsed) = url::Url::parse(proxy) {
            builder = builder.proxy_url(proxy_parsed);
        }
    }
    if let Some(dir) = &cfg.profile_dir {
        builder = builder.data_directory(dir.clone());
    }
    let size = window
        .inner_size()
        .unwrap_or(tauri::PhysicalSize::new(1180, 760));
    let scale = window.scale_factor().unwrap_or(1.0);
    let logical_w = (size.width as f64 / scale - 320.0).max(320.0);
    let logical_h = (size.height as f64 / scale - 52.0).max(240.0);
    window
        .add_child(
            builder,
            LogicalPosition::new(0.0, 52.0),
            LogicalSize::new(logical_w, logical_h),
        )
        .map_err(|e| format!("创建内置浏览视图失败：{e}"))?;
    if let Ok(mut flag) = cfg.child_created.lock() {
        *flag = true;
    }
    Ok(())
}

#[tauri::command]
fn browser_resize(
    webview: tauri::Webview,
    app: tauri::AppHandle,
    visible: bool,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    require_chrome(&webview)?;
    if let Some(wv) = app.get_webview("content") {
        if visible && width > 10.0 && height > 10.0 {
            let _ = wv.set_position(LogicalPosition::new(x, y));
            let _ = wv.set_size(LogicalSize::new(width, height));
            let _ = wv.show();
        } else {
            let _ = wv.hide();
        }
    }
    Ok(())
}

#[tauri::command]
fn browser_eval(
    webview: tauri::Webview,
    app: tauri::AppHandle,
    script: String,
) -> Result<(), String> {
    require_chrome(&webview)?;
    if let Some(wv) = app.get_webview("content") {
        wv.eval(&script).map_err(|e| format!("操作失败：{e}"))?;
    }
    Ok(())
}

#[tauri::command]
fn browser_clear_session(webview: tauri::Webview, app: tauri::AppHandle) -> Result<(), String> {
    require_chrome(&webview)?;
    if let Some(wv) = app.get_webview("content") {
        let _ = wv.clear_all_browsing_data();
    }
    Ok(())
}

fn main() {
    if std::env::args().any(|a| a == "--version" || a == "-V") {
        println!("biodl-browser {}", env!("CARGO_PKG_VERSION"));
        return;
    }
    let cfg = parse_args();
    tauri::Builder::default()
        .manage(cfg)
        .setup(|app| {
            let window = WindowBuilder::new(app, "main")
                .title("内置浏览器 · 引导式提取（BioDownloader Pro 插件）")
                .inner_size(1180.0, 760.0)
                .min_inner_size(860.0, 560.0)
                .build()?;
            let size = window.inner_size()?;
            let scale = window.scale_factor()?;
            let chrome = WebviewBuilder::new("chrome", WebviewUrl::App("index.html".into()));
            window.add_child(
                chrome,
                LogicalPosition::new(0.0, 0.0),
                LogicalSize::new(size.width as f64 / scale, size.height as f64 / scale),
            )?;
            let win_clone = window.clone();
            window.on_window_event(move |event| {
                if let tauri::WindowEvent::Resized(new_size) = event {
                    let scale = win_clone.scale_factor().unwrap_or(1.0);
                    let w = new_size.width as f64 / scale;
                    let h = new_size.height as f64 / scale;
                    if let Some(ch) = win_clone.get_webview("chrome") {
                        let _ = ch.set_size(LogicalSize::new(w, h));
                    }
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            browser_init_info,
            browser_navigate,
            browser_resize,
            browser_eval,
            browser_clear_session,
            report_sniffed,
            send_to_pro
        ])
        .run(tauri::generate_context!())
        .expect("failed to run BioDownloader Browser plugin");
}
