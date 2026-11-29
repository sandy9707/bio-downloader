//! Reads one JSON config from stdin (keeps signed URLs/proxy credentials out of argv).
//! JSONL output intentionally omits URL, destination, proxy, and raw transport errors.
use http_transfer::{CancellationToken, DownloadRequest, Downloader, Error, NetworkRoute};
use serde::Deserialize;
use serde_json::json;
use std::{
    io::Read,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    request: DownloadRequest,
    /// Must be explicitly "direct" or "proxy".
    mode: String,
    proxy: Option<String>,
    /// Cancel after progress reaches this absolute partial byte count. A write piece
    /// is at most 64 KiB, so this is a soft limit with at most 65535 bytes overshoot.
    stop_after_bytes: Option<u64>,
    /// Required upper wall-clock bound; cancellation awaits flush, not process kill.
    timeout_seconds: u64,
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let code = match run().await {
        Ok(code) => code,
        Err(()) => {
            println!("{}", json!({"event":"error", "kind":"invalid_config"}));
            2
        }
    };
    std::process::exit(code);
}

async fn run() -> Result<i32, ()> {
    let mut input = String::new();
    std::io::stdin()
        .take(1024 * 1024)
        .read_to_string(&mut input)
        .map_err(|_| ())?;
    let cfg: Config = serde_json::from_str(&input).map_err(|_| ())?;
    if cfg.timeout_seconds == 0 {
        return Err(());
    }
    let route = match (cfg.mode.as_str(), cfg.proxy) {
        ("direct", None) => NetworkRoute::Direct,
        ("proxy", Some(proxy)) => NetworkRoute::Proxy(proxy),
        _ => return Err(()),
    };
    let engine = Downloader::new(route).map_err(|_| ())?;
    let token = CancellationToken::new();
    let timer_token = token.clone();
    let timer = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(cfg.timeout_seconds)).await;
        timer_token.cancel();
    });
    let started = Instant::now();
    let observed = Arc::new(AtomicU64::new(0));
    let bytes = observed.clone();
    let progress_token = token.clone();
    let result = engine.download(&cfg.request, &token, move |p| {
        bytes.store(p.bytes, Ordering::Relaxed);
        println!("{}", json!({"event":"progress", "bytes":p.bytes, "total":p.total, "resumedFrom":p.resumed_from}));
        if cfg.stop_after_bytes.is_some_and(|limit| p.bytes >= limit) { progress_token.cancel(); }
    }).await;
    timer.abort();
    let _ = timer.await;
    let elapsed_ms = started.elapsed().as_millis();
    match result {
        Ok(done) => {
            println!(
                "{}",
                json!({"event":"complete", "bytes":done.bytes, "md5Verified":done.md5_verified, "elapsedMs":elapsed_ms})
            );
            Ok(0)
        }
        Err(error) => {
            let (kind, status) = match &error {
                Error::Cancelled { .. } => ("cancelled", None),
                Error::Retryable { status, .. } => ("retryable_http", Some(*status)),
                Error::HttpStatus(status) => ("http_status", Some(*status)),
                Error::Transport(_) => ("transport", None),
                Error::DestinationExists => ("destination_exists", None),
                Error::Busy => ("busy", None),
                Error::ResumeRejected(_) => ("resume_rejected", None),
                Error::InvalidRequest(_) => ("invalid_request", None),
                Error::SizeMismatch { .. } => ("size_mismatch", None),
                Error::Md5Mismatch { .. } => ("md5_mismatch", None),
                Error::Io(_) => ("io", None),
                Error::Journal(_) => ("journal", None),
            };
            let transport = match &error {
                Error::Transport(source) => {
                    Some(http_transfer::TransportDiagnostics::from_reqwest(source))
                }
                _ => None,
            };
            // Raw source chains stay available to Rust callers, not printed by this
            // probe: errors may embed URL credentials or signed query strings.
            println!(
                "{}",
                json!({"event":"error", "kind":kind, "status":status, "transport":transport, "bytes":observed.load(Ordering::Relaxed), "elapsedMs":elapsed_ms})
            );
            Ok(if matches!(error, Error::Cancelled { .. }) {
                3
            } else {
                1
            })
        }
    }
}
