//! Host-owned lifecycle and bounded subscription compilation. No IPC launch API or billing.
//! Setup verifies resources only; subscription acquisition/start requires explicit authorization.
use std::sync::{Arc, Mutex};
#[path = "managed_resource.rs"]
mod resource;
use resource::VerifiedBinary;
#[path = "managed_subscription.rs"]
mod subscription;
#[cfg(windows)]
#[path = "managed_windows.rs"]
mod windows;

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NodeTierSnapshot {
    pub tier: &'static str,
    pub tier_label: &'static str,
    pub active_count: usize,
    pub total_count: usize,
    pub preferred_count: usize,
    pub secondary_count: usize,
    pub fallback_count: usize,
    pub optimizing: bool,
    pub tested_count: usize,
}

impl NodeTierSnapshot {
    pub(crate) fn initial_all(total: usize) -> Self {
        Self {
            tier: "all",
            tier_label: "全量节点",
            active_count: total,
            total_count: total,
            preferred_count: 0,
            secondary_count: 0,
            fallback_count: 0,
            optimizing: total > 1,
            tested_count: 0,
        }
    }
}

/// Minimum active node pool size for a higher tier to be selected on its own.
/// If a tier has fewer than 5 nodes, step down cumulatively (preserving faster nodes)
/// so parallel downloads always have enough round-robin proxies instead of pinning on 1-4 nodes.
const MIN_TIER_POOL_SIZE: usize = 5;

/// Classify node probe results into 3 user-facing tiers:
/// - 优选节点 (`preferred`): delay <= 550ms (low-RTT Asia / QUIC dedicated lines)
/// - 次选节点 (`secondary`): 551ms..=1500ms (trans-Pacific US dedicated lines, 15-38 Mbps)
/// - 保底节点 (`fallback`): reachable with delay > 1500ms
///
/// Selection requires at least `MIN_TIER_POOL_SIZE` (5) nodes before restricting to
/// `preferred` or `preferred + secondary`; otherwise falls back to all reachable nodes
/// (`保底节点`, even if fewer than 5 are reachable), and only falls back to `all` when 0 pass.
pub(crate) fn classify_node_tiers(
    all_names: &[String],
    results: &[(String, Option<u64>)],
) -> (NodeTierSnapshot, Vec<String>) {
    let mut preferred = Vec::new();
    let mut secondary = Vec::new();
    let mut fallback = Vec::new();
    for (name, delay_ms) in results {
        let Some(ms) = delay_ms else { continue; };
        if *ms == 0 { continue; }
        if *ms <= 550 {
            preferred.push((name.clone(), *ms));
        } else if *ms <= 1500 {
            secondary.push((name.clone(), *ms));
        } else {
            fallback.push((name.clone(), *ms));
        }
    }
    preferred.sort_by_key(|(_, ms)| *ms);
    secondary.sort_by_key(|(_, ms)| *ms);
    fallback.sort_by_key(|(_, ms)| *ms);

    let pref_and_sec_len = preferred.len() + secondary.len();
    let total_reachable_len = pref_and_sec_len + fallback.len();

    let (tier, tier_label, active_nodes): (&'static str, &'static str, Vec<String>) =
        if preferred.len() >= MIN_TIER_POOL_SIZE {
            (
                "preferred",
                "优选节点",
                preferred.iter().map(|(n, _)| n.clone()).collect(),
            )
        } else if pref_and_sec_len >= MIN_TIER_POOL_SIZE {
            (
                "secondary",
                "次选节点",
                preferred
                    .iter()
                    .chain(secondary.iter())
                    .map(|(n, _)| n.clone())
                    .collect(),
            )
        } else if total_reachable_len > 0 {
            (
                "fallback",
                "保底节点",
                preferred
                    .iter()
                    .chain(secondary.iter())
                    .chain(fallback.iter())
                    .map(|(n, _)| n.clone())
                    .collect(),
            )
        } else {
            ("all", "全量节点", all_names.to_vec())
        };

    let snapshot = NodeTierSnapshot {
        tier,
        tier_label,
        active_count: active_nodes.len(),
        total_count: all_names.len(),
        preferred_count: preferred.len(),
        secondary_count: secondary.len(),
        fallback_count: fallback.len(),
        optimizing: false,
        tested_count: results.len(),
    };
    (snapshot, active_nodes)
}

#[cfg(any(unix, windows))]
fn probe_single_node_delay(controller_port: u16, secret: &str, name: &str) -> Option<u64> {
    use std::io::{Read, Write};
    use std::net::TcpStream;
    use std::time::Duration;
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], controller_port));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(500)).ok()?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(5500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(1000)));
    let req = format!(
        "GET /proxies/{name}/delay?timeout=4500&url=https%3A%2F%2Fwww.gstatic.com%2Fgenerate_204 HTTP/1.0\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {secret}\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(req.as_bytes()).ok()?;
    let mut resp = Vec::new();
    stream.take(16384).read_to_end(&mut resp).ok()?;
    let split = resp.windows(4).position(|w| w == b"\r\n\r\n")?;
    let header = &resp[..split];
    if !(header.starts_with(b"HTTP/1.0 200 ") || header.starts_with(b"HTTP/1.1 200 ")) {
        return None;
    }
    let body: serde_json::Value = serde_json::from_slice(&resp[split + 4..]).ok()?;
    body["delay"].as_u64().filter(|&ms| ms > 0)
}

#[cfg(any(unix, windows))]
fn reload_controller_config(controller_port: u16, secret: &str, config_path: &std::path::Path) -> bool {
    use std::io::{Read, Write};
    use std::net::TcpStream;
    use std::time::Duration;
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], controller_port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(500)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(3000)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(1000)));
    let body = serde_json::json!({ "path": config_path.to_string_lossy() }).to_string();
    let req = format!(
        "PUT /configs?force=true HTTP/1.0\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {secret}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut resp = Vec::new();
    let _ = stream.take(8192).read_to_end(&mut resp);
    resp.starts_with(b"HTTP/1.0 204 ")
        || resp.starts_with(b"HTTP/1.1 204 ")
        || resp.starts_with(b"HTTP/1.0 200 ")
        || resp.starts_with(b"HTTP/1.1 200 ")
}

#[cfg(any(unix, windows))]
pub(crate) fn spawn_background_tier_optimization(
    owner: Arc<RouteOwner>,
    generation: u64,
    on_update: Option<Arc<dyn Fn() + Send + Sync>>,
) {
    tokio::spawn(async move {
        let (controller_port, secret, all_names) = {
            let guard = match owner.process.lock() {
                Ok(g) => g,
                Err(_) => return,
            };
            let Some(proc) = guard.as_ref() else { return; };
            if owner.generation.load(std::sync::atomic::Ordering::SeqCst) != generation {
                return;
            }
            let Some(nodes) = proc.nodes.as_ref() else { return; };
            (proc.controller_port, proc.proxy_secret.clone(), nodes.names())
        };
        if all_names.is_empty() {
            return;
        }
        owner.set_tier_snapshot(generation, NodeTierSnapshot::initial_all(all_names.len()));
        if let Some(cb) = &on_update { cb(); }

        if all_names.len() == 1 {
            let single = all_names[0].clone();
            let delay = tokio::task::spawn_blocking(move || {
                probe_single_node_delay(controller_port, &secret, &single)
            })
            .await
            .ok()
            .flatten();
            let (snap, _) = classify_node_tiers(&all_names, &[(all_names[0].clone(), delay)]);
            owner.set_tier_snapshot(generation, snap);
            if let Some(cb) = &on_update { cb(); }
            return;
        }

        // Bounded concurrency (8 parallel probes) through mihomo's controller without blocking traffic.
        // Keep one clean general-purpose node pool; unreachable nodes for any specific host are
        // skipped automatically during transfer/query retries.
        let sem = Arc::new(tokio::sync::Semaphore::new(8));
        let mut handles = Vec::with_capacity(all_names.len());
        for name in all_names.iter().cloned() {
            let permit_sem = sem.clone();
            let sec = secret.clone();
            let own = owner.clone();
            handles.push(tokio::spawn(async move {
                let _permit = permit_sem.acquire_owned().await.ok();
                if own.generation.load(std::sync::atomic::Ordering::SeqCst) != generation {
                    return (name, None);
                }
                let n2 = name.clone();
                let ms = tokio::task::spawn_blocking(move || {
                    probe_single_node_delay(controller_port, &sec, &n2)
                })
                .await
                .ok()
                .flatten();
                (name, ms)
            }));
        }

        let mut results = Vec::with_capacity(all_names.len());
        for h in handles {
            if owner.generation.load(std::sync::atomic::Ordering::SeqCst) != generation {
                return;
            }
            if let Ok(item) = h.await {
                results.push(item);
                let tested = results.len();
                if (tested == 1 || tested % 2 == 0) && tested < all_names.len() {
                    let (mut interim, _) = classify_node_tiers(&all_names, &results);
                    interim.optimizing = true;
                    interim.tier = "all";
                    interim.tier_label = "测速优选中";
                    interim.active_count = all_names.len();
                    owner.set_tier_snapshot(generation, interim);
                    if let Some(cb) = &on_update { cb(); }
                }
            }
        }
        if owner.generation.load(std::sync::atomic::Ordering::SeqCst) != generation {
            return;
        }

        let (snapshot, active_nodes) = classify_node_tiers(&all_names, &results);
        // Apply winning general tier pool via mihomo hot-reload
        // (zero process restart, zero active transfer drop, zero direct traffic!)
        let reload_info = {
            let guard = match owner.process.lock() {
                Ok(g) => g,
                Err(_) => return,
            };
            let Some(proc) = guard.as_ref() else { return; };
            if owner.generation.load(std::sync::atomic::Ordering::SeqCst) != generation {
                return;
            }
            proc.nodes.as_ref().and_then(|nodes| {
                nodes
                    .config_with_active(
                        proc.proxy_port,
                        proc.controller_port,
                        &proc.proxy_secret,
                        false,
                        &active_nodes,
                    )
                    .ok()
                    .map(|bytes| {
                        (
                            proc.leaf.path.join("config.yaml"),
                            proc.controller_port,
                            proc.proxy_secret.clone(),
                            bytes,
                        )
                    })
            })
        };
        if let Some((config_path, ctrl_port, ctrl_secret, bytes)) = reload_info {
            let reloaded = tokio::task::spawn_blocking(move || {
                if std::fs::write(&config_path, &bytes).is_ok() {
                    reload_controller_config(ctrl_port, &ctrl_secret, &config_path)
                } else {
                    false
                }
            })
            .await
            .unwrap_or(false);
            if !reloaded {
                return;
            }
        }
        owner.set_tier_snapshot(generation, snapshot);
        if let Some(cb) = &on_update { cb(); }
    });
}

// No IPC entry. This is the host acquisition/compile/start path, not a
// UI-supplied URL/path/config API. Called only by a future explicit authorization entry.
#[cfg(any(unix, windows))]
#[allow(dead_code)]
pub(crate) async fn start_account_subscription(
    request: account_client::SpeedupRequest,
    authority: account_client::ConsumptionAuthority,
    owner: &Arc<RouteOwner>,
    parent: &std::path::Path,
    generation: u64,
) -> Result<(), &'static str> {
    // Resource capability is held by the normal host, never supplied by IPC.
    if owner
        .process
        .lock()
        .map_err(|_| "managed route unavailable")?
        .is_some()
    {
        return Err("managed route already active");
    }
    let binary = owner
        .resource
        .lock()
        .map_err(|_| "resource unavailable")?
        .as_ref()
        .map_err(|e| *e)?
        .as_ref()
        .ok_or("resource unavailable")?
        .path
        .clone();
    // Resolve again from the fixed layout immediately before account acquisition.
    let root = binary
        .parent()
        .and_then(|p| p.parent())
        .ok_or("resource unavailable")?;
    let binary = resource::resolve(root)?;
    let payload = request
        .send()
        .await
        .map_err(|_| "subscription unavailable")?;
    let nodes = payload
        .with_bytes(subscription::parse)
        .map_err(|_| "subscription unavailable")?
        .map_err(|_| "unsupported subscription definition")?;
    // Counts are nonsecret diagnostics, never a connectivity or billing capability.
    {
        let mut status = owner.subscription_counts.lock().map_err(|_| "managed route unavailable")?;
        if owner.generation.load(std::sync::atomic::Ordering::SeqCst) != generation {
            return Err("acceleration authorization revoked");
        }
        *status = Some((generation, nodes.counts()));
    }
    payload
        .ensure_current()
        .map_err(|_| "subscription unavailable")?;
    let parent_owned = parent.to_path_buf();
    let total_parsed = nodes.counts().0;
    let nodes_for_owner = nodes.clone();
    let mut process = tokio::task::spawn_blocking(move || {
        ProcessOwner::start_with_nodes(binary, &parent_owned, None, Some((&nodes, false)))
    })
    .await
    .map_err(|_| "managed startup failed")?
    .map_err(|e| {
        let msg = e.to_string();
        if msg.contains("tun_conflict") {
            "加速组件启动冲突（检测到可能开启了第三方代理软件的 TUN 模式，请先关闭 TUN 模式后重试）"
        } else if msg.contains("exited before readiness") {
            "managed process exited early"
        } else if msg.contains("readiness timed out") {
            "managed startup timed out"
        } else if msg.contains("ACL") || msg.contains("reparse") {
            "managed cache directory rejected"
        } else if msg.contains("binary identity") {
            "managed binary mismatch"
        } else {
            "managed startup failed"
        }
    })?;
    if payload.ensure_current().is_err() {
        process.stop();
        return Err("subscription unavailable");
    }
    process.nodes = Some(nodes_for_owner);
    process.account_payload = Some(payload);
    let mut slot = owner
        .process
        .lock()
        .map_err(|_| "managed route unavailable")?;
    if slot.is_some() || owner.generation.load(std::sync::atomic::Ordering::SeqCst) != generation {
        drop(slot);
        process.stop();
        return Err("acceleration authorization revoked");
    }
    authority
        .ensure_current()
        .map_err(|_| "acceleration authorization revoked")?;
    *owner
        .authority
        .lock()
        .map_err(|_| "managed route unavailable")? =
        Some((uuid::Uuid::new_v4().to_string(), Arc::new(authority)));
    *slot = Some(process);
    owner.set_tier_snapshot(generation, NodeTierSnapshot::initial_all(total_parsed));
    Ok(())
}

pub struct RouteOwner {
    generation: std::sync::atomic::AtomicU64,
    subscription_counts: Mutex<Option<(u64, (usize, usize))>>,
    tier_snapshot: Mutex<Option<(u64, NodeTierSnapshot)>>,
    authority: Mutex<Option<(String, Arc<account_client::ConsumptionAuthority>)>>,
    process: Mutex<Option<ProcessOwner>>,
    resource: Mutex<Result<Option<VerifiedBinary>, &'static str>>,
}
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ResourceStatus {
    Unavailable(&'static str),
    ResourceVerified { launch_supported: bool },
}
impl RouteOwner {
    pub(crate) fn unavailable() -> Arc<Self> {
        Arc::new(Self {
            generation: std::sync::atomic::AtomicU64::new(0),
            subscription_counts: Mutex::new(None),
            tier_snapshot: Mutex::new(None),
            authority: Mutex::new(None),
            process: Mutex::new(None),
            resource: Mutex::new(Err("resource not initialized")),
        })
    }
    // Only lib.setup supplies Tauri's resource_dir; failure must not break Direct.
    pub(crate) fn initialize_resource(&self, root: Option<&std::path::Path>) {
        let result = root
            .ok_or("resource directory unavailable")
            .and_then(resource::resolve)
            .map(Some);
        *self.resource.lock().unwrap_or_else(|e| e.into_inner()) = result;
    }
    #[allow(dead_code)]
    pub(crate) fn resource_status(&self) -> ResourceStatus {
        match &*self.resource.lock().unwrap_or_else(|e| e.into_inner()) {
            Ok(Some(_)) => ResourceStatus::ResourceVerified {
                // Resource verification is not account authorization or active-route readiness.
                launch_supported: cfg!(any(
                    all(target_os = "macos", target_arch = "aarch64"),
                    all(target_os = "windows", target_arch = "x86_64", target_env = "msvc"),
                    all(target_os = "linux", target_arch = "x86_64")
                )),
            },
            Ok(None) => ResourceStatus::Unavailable("resource unavailable"),
            Err(reason) => ResourceStatus::Unavailable(reason),
        }
    }
    // Rust-only capability; neither its fields nor authenticated endpoint escape.
    #[allow(dead_code)]
    pub(crate) fn lease(self: &Arc<Self>) -> Result<RouteLease, &'static str> {
        let mut guard = self
            .process
            .lock()
            .map_err(|_| "managed route unavailable")?;
        let process = guard.as_mut().ok_or("managed route unavailable")?;
        process.validate_session(process.session)?;
        Ok(RouteLease {
            owner: Arc::downgrade(self),
            session: process.session,
        })
    }
    pub(crate) fn subscription_counts(&self) -> Option<(usize, usize)> {
        self.subscription_counts.lock().ok()?.as_ref().and_then(|(generation, counts)| {
            (*generation == self.generation.load(std::sync::atomic::Ordering::SeqCst)).then_some(*counts)
        })
    }
    pub(crate) fn current_generation(&self) -> u64 {
        self.generation.load(std::sync::atomic::Ordering::SeqCst)
    }
    pub(crate) fn set_tier_snapshot(&self, generation: u64, snapshot: NodeTierSnapshot) {
        if let Ok(mut guard) = self.tier_snapshot.lock() {
            if self.generation.load(std::sync::atomic::Ordering::SeqCst) == generation {
                *guard = Some((generation, snapshot));
            }
        }
    }
    pub(crate) fn tier_snapshot(&self) -> Option<NodeTierSnapshot> {
        self.tier_snapshot.lock().ok()?.as_ref().and_then(|(generation, snap)| {
            (*generation == self.generation.load(std::sync::atomic::Ordering::SeqCst))
                .then(|| snap.clone())
        })
    }
    pub(crate) fn begin_enable(&self) -> Result<u64, &'static str> {
        match self.resource_status() {
            ResourceStatus::ResourceVerified {
                launch_supported: true,
            } => {}
            ResourceStatus::ResourceVerified {
                launch_supported: false,
            } => return Err("此平台加速启动尚未就绪"),
            ResourceStatus::Unavailable(_) => return Err("加速资源不可用；未启动加速"),
        }
        Ok(self
            .generation
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            + 1)
    }
    pub(crate) fn task_authority(
        &self,
    ) -> Result<(String, Arc<account_client::ConsumptionAuthority>), &'static str> {
        let guard = self
            .authority
            .lock()
            .map_err(|_| "managed route unavailable")?;
        let (id, authority) = guard
            .as_ref()
            .ok_or("acceleration authorization required")?;
        authority
            .ensure_current()
            .map_err(|_| "acceleration authorization revoked")?;
        Ok((id.clone(), authority.clone()))
    }
    pub(crate) fn active_proxy_url(&self) -> Option<String> {
        let mut guard = self.process.lock().ok()?;
        let process = guard.as_mut()?;
        if process.validate_session(process.session).is_err() {
            return None;
        }
        Some(format!(
            "http://fixture:{}@127.0.0.1:{}",
            process.proxy_secret, process.proxy_port
        ))
    }
    pub(crate) fn task_grant(
        self: &Arc<Self>,
    ) -> Result<
        (
            RouteLease,
            String,
            Arc<account_client::ConsumptionAuthority>,
        ),
        &'static str,
    > {
        let mut guard = self
            .process
            .lock()
            .map_err(|_| "managed route unavailable")?;
        let process = guard.as_mut().ok_or("managed route unavailable")?;
        process.validate_session(process.session)?;
        let (binding, authority) = self.task_authority()?;
        Ok((
            RouteLease {
                owner: Arc::downgrade(self),
                session: process.session,
            },
            binding,
            authority,
        ))
    }
    pub(crate) fn revoke(&self) {
        let _process = self.process.lock().unwrap_or_else(|e| e.into_inner());
        self.generation
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        if let Some((_, authority)) = self
            .authority
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            authority.revoke();
        }
    }
    pub(crate) fn shutdown(&self) -> CleanupOutcome {
        // Serialize revoke against install, but never hold locks while waiting for child.
        let process = {
            let mut slot = self.process.lock().unwrap_or_else(|e| e.into_inner());
            self.generation
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if let Some((_, authority)) = self
                .authority
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .take()
            {
                authority.revoke();
            }
            slot.take()
        };
        match process {
            Some(mut process) => process.stop(),
            None => CleanupOutcome::Complete,
        }
    }
}
// No Clone/Debug/Serialize or endpoint getter. A retained lease is not a client.
#[allow(dead_code)]
pub(crate) struct RouteLease {
    owner: std::sync::Weak<RouteOwner>,
    session: uuid::Uuid,
}
#[allow(dead_code)]
impl RouteLease {
    pub(crate) async fn download<F>(
        &self,
        request: &http_transfer::DownloadRequest,
        token: &http_transfer::CancellationToken,
        progress: F,
    ) -> Result<http_transfer::DownloadResult, &'static str>
    where
        F: Fn(http_transfer::Progress) + Send + Sync,
    {
        let downloader = {
            let owner = self.owner.upgrade().ok_or("managed route unavailable")?;
            let mut guard = owner
                .process
                .lock()
                .map_err(|_| "managed route unavailable")?;
            let process = guard.as_mut().ok_or("managed route unavailable")?;
            process.validate_session(self.session)?;
            // Credentials only enter the existing explicit transport constructor.
            // Its standard no_proxy, timeouts, no retries and redirect policy apply.
            let route = format!(
                "http://fixture:{}@127.0.0.1:{}",
                process.proxy_secret, process.proxy_port
            );
            http_transfer::Downloader::new(http_transfer::NetworkRoute::Proxy(route))
                .map_err(|_| "managed transport unavailable")?
        }; // Never hold owner mutex across async I/O: shutdown can revoke/kill.
           // Child can exit after validation. The explicit proxy client fails closed;
           // no direct retry. Already-dispatched traffic is not atomically revoked.
        downloader
            .download(request, token, progress)
            .await
            .map_err(|err| match err {
                http_transfer::Error::DestinationExists => "目标文件已存在，已保留原文件",
                http_transfer::Error::Retryable { .. } => "源站暂时限流或繁忙，请稍后重试",
                http_transfer::Error::HttpStatus(403 | 404 | 410) => {
                    "源站拒绝访问或文件链接已失效"
                }
                http_transfer::Error::SizeMismatch { .. }
                | http_transfer::Error::Md5Mismatch { .. } => "文件大小或完整性校验不一致，请重试",
                http_transfer::Error::Io(_) => "本地磁盘写入失败，请检查目录权限与剩余空间",
                _ => "加速节点连接源站超时或中断，请点击「优化连接」后重试",
            })
    }
}
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum CleanupOutcome {
    Complete,
    Uncertain,
}

// Kept private: a production constructor must first supply a verified packaged
// binary and an explicitly authorized, safely compiled subscription configuration.
#[allow(dead_code)]
struct ProcessOwner {
    child: Option<std::process::Child>,
    leaf: OwnedLeaf,
    session: uuid::Uuid,
    binary_identity: [u8; 32],
    proxy_port: u16,
    proxy_secret: String,
    controller_port: u16,
    stopped: bool,
    nodes: Option<subscription::Nodes>,
    account_payload: Option<account_client::SpeedupPayload>,
}
#[allow(dead_code)]
struct OwnedLeaf {
    path: std::path::PathBuf,
    #[cfg(unix)]
    identity: (u64, u64),
    #[cfg(windows)]
    identity: (u32, u32, u32),
}
impl OwnedLeaf {
    #[cfg(any(unix, windows))]
    fn create(path: std::path::PathBuf) -> std::io::Result<Self> {
        #[cfg(unix)]
        let identity = {
            use std::os::unix::fs::{DirBuilderExt, MetadataExt};
            std::fs::DirBuilder::new().mode(0o700).create(&path)?;
            let m = std::fs::symlink_metadata(&path)?;
            (m.dev(), m.ino())
        };
        #[cfg(windows)]
        let identity = windows::create(&path)?;
        Ok(Self { path, identity })
    }
    fn cleanup(&self) -> std::io::Result<()> {
        // Never follow a replacement path or delete a parent/shared directory.
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let m = std::fs::symlink_metadata(&self.path)?;
            if !self.path.is_absolute()
                || !m.is_dir()
                || m.file_type().is_symlink()
                || (m.dev(), m.ino()) != self.identity
                || std::fs::canonicalize(&self.path)? != self.path
            {
                return Err(std::io::Error::other(
                    "owned directory identity changed; retained",
                ));
            }
            std::fs::remove_dir_all(&self.path)
        }
        #[cfg(windows)]
        {
            if windows::identity(&self.path)? != self.identity {
                return Err(std::io::Error::other(
                    "owned directory identity changed; retained",
                ));
            }
            // Pathname deletion still assumes a trusted parent; not a race-proof sandbox.
            std::fs::remove_dir_all(&self.path)
        }
        #[cfg(not(any(unix, windows)))]
        Err(std::io::Error::other("cleanup unsupported; retained"))
    }
}
impl ProcessOwner {
    fn validate_session(&mut self, session: uuid::Uuid) -> Result<(), &'static str> {
        if self.stopped
            || self
                .account_payload
                .as_ref()
                .is_some_and(|p| p.ensure_current().is_err())
            || session != self.session
            || self
                .child
                .as_mut()
                .ok_or("managed route unavailable")?
                .try_wait()
                .map_err(|_| "managed route unavailable")?
                .is_some()
        {
            return Err("managed route unavailable");
        }
        Ok(())
    }
    fn stop(&mut self) -> CleanupOutcome {
        if self.stopped {
            return CleanupOutcome::Uncertain;
        }
        self.stopped = true;
        if let Some(mut child) = self.child.take() {
            let _ = child.kill(); // Child handle only; never search or kill by PID.
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
            loop {
                match child.try_wait() {
                    Ok(Some(_)) => {
                        return if self.leaf.cleanup().is_ok() {
                            CleanupOutcome::Complete
                        } else {
                            CleanupOutcome::Uncertain
                        };
                    }
                    _ if std::time::Instant::now() < deadline => {
                        std::thread::sleep(std::time::Duration::from_millis(10))
                    }
                    _ => break,
                }
            }
            // Cleanup uncertain: retain artifact, but never abandon an unreaped
            // Child. A dedicated reaper owns it beyond this bounded shutdown.
            let pending = Arc::new(Mutex::new(Some(child)));
            let reaper = pending.clone();
            if std::thread::Builder::new()
                .name("mihomo-owned-reaper".into())
                .spawn(move || {
                    if let Some(mut child) = reaper.lock().unwrap_or_else(|e| e.into_inner()).take()
                    {
                        let _ = child.wait();
                    }
                })
                .is_err()
            {
                // OS thread exhaustion: safety (reap) takes precedence over latency.
                if let Some(mut child) = pending.lock().unwrap_or_else(|e| e.into_inner()).take() {
                    let _ = child.wait();
                }
            }
            CleanupOutcome::Uncertain
        } else if self.leaf.cleanup().is_ok() {
            CleanupOutcome::Complete
        } else {
            CleanupOutcome::Uncertain
        }
    }
}
impl Drop for ProcessOwner {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}

#[cfg(any(unix, windows))]
#[allow(dead_code)]
// Process/controller-readiness grant ONLY: not proxy-traffic or subscription
// readiness. No transfer admission consumes it in this slice.
struct OwnedGrant<'a> {
    owner: &'a mut ProcessOwner,
    session: uuid::Uuid,
}
#[cfg(any(unix, windows))]
#[allow(dead_code)]
impl OwnedGrant<'_> {
    fn validate(&mut self) -> std::io::Result<u16> {
        if self.session != self.owner.session
            || self
                .owner
                .child
                .as_mut()
                .ok_or_else(|| std::io::Error::other("owner stopped"))?
                .try_wait()?
                .is_some()
        {
            return Err(std::io::Error::other("owner stopped"));
        }
        // A liveness observation, not an atomic check/use guarantee. Future
        // proxy dispatch must fail closed, never silently fall back to Direct.
        Ok(self.owner.proxy_port)
    }
}
#[cfg(any(unix, windows))]
#[allow(dead_code)]
impl ProcessOwner {
    fn start_synthetic(
        binary: VerifiedBinary,
        parent: &std::path::Path,
        occupied_controller: Option<u16>,
    ) -> std::io::Result<Self> {
        Self::start_with_nodes(binary, parent, occupied_controller, None)
    }
    fn start_with_nodes(
        binary: VerifiedBinary,
        parent: &std::path::Path,
        occupied_controller: Option<u16>,
        nodes: Option<(&subscription::Nodes, bool)>,
    ) -> std::io::Result<Self> {
        use sha2::{Digest, Sha256};
        use std::io::{Read, Write};
        use std::net::{TcpListener, TcpStream};
        #[cfg(unix)]
        use std::os::unix::fs::OpenOptionsExt;
        use std::time::{Duration, Instant};
        // Recheck fixed fixture bytes immediately before spawn. This does not
        // defend against an adversary concurrently replacing executable bytes.
        let metadata = std::fs::symlink_metadata(&binary.path)?;
        if !binary.path.is_absolute()
            || !metadata.is_file()
            || metadata.file_type().is_symlink()
            || <[u8; 32]>::from(Sha256::digest(std::fs::read(&binary.path)?)) != binary.digest
        {
            return Err(std::io::Error::other("binary identity mismatch"));
        }
        let parent = std::fs::canonicalize(parent)?;
        let path = parent.join(format!("round36-mihomo-{}", uuid::Uuid::new_v4()));
        let leaf = OwnedLeaf::create(path)?;
        let mut owner = Self {
            child: None,
            leaf,
            session: uuid::Uuid::new_v4(),
            binary_identity: binary.digest,
            proxy_port: 0,
            proxy_secret: uuid::Uuid::new_v4().simple().to_string(),
            controller_port: 0,
            stopped: false,
            nodes: None,
            account_payload: None,
        };
        let proxy = TcpListener::bind("127.0.0.1:0")?;
        let controller = TcpListener::bind("127.0.0.1:0")?;
        owner.proxy_port = proxy.local_addr()?.port();
        let controller_port = occupied_controller.unwrap_or(controller.local_addr()?.port());
        owner.controller_port = controller_port;
        let secret = owner.proxy_secret.clone();
        let config_path = owner.leaf.path.join("config.yaml");
        #[cfg(unix)]
        let mut file = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&config_path)?;
        #[cfg(windows)]
        let mut file = windows::create_config(&config_path)?;
        let config = match nodes {
            Some((nodes, reject)) => {
                nodes.config(owner.proxy_port, controller_port, &secret, reject)?
            }
            None => subscription::loopback_config(owner.proxy_port, controller_port, &secret)?,
        };
        #[cfg(all(test, windows))]
        let config = if tests::round60_enabled() {
            tests::round60_config(owner.proxy_port, controller_port, &secret)?
        } else { config };
        file.write_all(&config)?;
        drop(file);
        drop(proxy);
        drop(controller); // Bind races fail closed during nonce readiness.
        let mut command = std::process::Command::new(&binary.path);
        command.env_clear();
        #[cfg(windows)]
        windows::configure_child_environment(&mut command)?;
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000); // CREATE_NO_WINDOW: owned child, not a service.
        }
        #[cfg(all(test, windows))]
        if tests::round60_enabled() {
            command.stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
            owner.child = Some(command.arg("-d").arg(&owner.leaf.path).arg("-f").arg(&config_path)
                .current_dir(&owner.leaf.path).stdin(std::process::Stdio::null()).spawn()?);
            tests::round60_readiness(&mut owner, controller_port, &secret)?;
            return Ok(owner);
        }
        let stderr_path = owner.leaf.path.join("mihomo-stderr.log");
        let stderr_stdio = std::fs::File::create(&stderr_path)
            .map(std::process::Stdio::from)
            .unwrap_or_else(|_| std::process::Stdio::null());
        owner.child = Some(
            command
                .arg("-d")
                .arg(&owner.leaf.path)
                .arg("-f")
                .arg(&config_path)
                .current_dir(&owner.leaf.path)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(stderr_stdio)
                .spawn()?,
        );
        let address = std::net::SocketAddr::from(([127, 0, 0, 1], controller_port));
        let deadline = Instant::now() + Duration::from_secs(30);
        let mut connected = false;
        let mut read_error = None;
        let mut status = 0;
        let mut json_ok = false;
        let mut unauthorized_rejected = false;
        let mut port_match = false;
        while Instant::now() < deadline {
            if owner.child.as_mut().unwrap().try_wait()?.is_some() {
                let stderr_text = std::fs::read_to_string(&stderr_path)
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                if stderr_text.contains("10013")
                    || stderr_text.contains("tun")
                    || stderr_text.contains("wintun")
                    || stderr_text.contains("permission denied")
                    || stderr_text.contains("bind:")
                    || stderr_text.contains("address already in use")
                {
                    return Err(std::io::Error::other(
                        "owned process exited before readiness (tun_conflict)",
                    ));
                }
                return Err(std::io::Error::other(
                    "owned process exited before readiness",
                ));
            }
            if let Ok(mut stream) = TcpStream::connect_timeout(&address, Duration::from_millis(100))
            {
                connected = true;
                if !unauthorized_rejected {
                    stream.set_read_timeout(Some(Duration::from_millis(100)))?;
                    stream.set_write_timeout(Some(Duration::from_millis(100)))?;
                    stream.write_all(
                        b"GET /configs HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
                    )?;
                    let mut response = Vec::new();
                    if stream.take(4096).read_to_end(&mut response).is_ok() && response.len() < 4096
                    {
                        unauthorized_rejected = response.starts_with(b"HTTP/1.0 401 ")
                            || response.starts_with(b"HTTP/1.1 401 ");
                    }
                    std::thread::sleep(Duration::from_millis(20));
                    continue;
                }
                stream.set_read_timeout(Some(Duration::from_millis(100)))?;
                stream.set_write_timeout(Some(Duration::from_millis(100)))?;
                let request = format!("GET /configs HTTP/1.0\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {}\r\nConnection: close\r\n\r\n", secret);
                if stream.write_all(request.as_bytes()).is_ok() {
                    let mut response = Vec::new();
                    let read = stream.take(32768).read_to_end(&mut response);
                    read_error = read.as_ref().err().map(|e| e.kind());
                    if read.is_ok() && response.len() < 32768 {
                        if let Some(split) = response.windows(4).position(|w| w == b"\r\n\r\n") {
                            let header = &response[..split];
                            status = std::str::from_utf8(header)
                                .ok()
                                .and_then(|h| h.split_whitespace().nth(1))
                                .and_then(|s| s.parse::<u16>().ok())
                                .unwrap_or(0);
                            if header.starts_with(b"HTTP/1.0 200 ")
                                || header.starts_with(b"HTTP/1.1 200 ")
                            {
                                if let Ok(value) = serde_json::from_slice::<serde_json::Value>(
                                    &response[split + 4..],
                                ) {
                                    json_ok = true;
                                    port_match =
                                        value["port"].as_u64() == Some(owner.proxy_port as u64);
                                    // Auth is established by 401 without credentials,
                                    // then 200 with the fresh controller secret; never
                                    // depend on the API reflecting proxy passwords.
                                    if port_match
                                        && unauthorized_rejected
                                        && TcpStream::connect_timeout(
                                            &std::net::SocketAddr::from((
                                                [127, 0, 0, 1],
                                                owner.proxy_port,
                                            )),
                                            Duration::from_millis(100),
                                        )
                                        .is_ok()
                                        && owner.child.as_mut().unwrap().try_wait()?.is_none()
                                    {
                                        return Ok(owner);
                                    }
                                }
                            }
                        }
                    }
                }
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        Err(std::io::Error::other(format!("owned readiness timed out: connected={connected} status={status} read={read_error:?} json={json_ok} port={port_match} unauthorized_rejected={unauthorized_rejected}")))
    }
    fn grant(&mut self) -> std::io::Result<OwnedGrant<'_>> {
        let session = self.session;
        let mut grant = OwnedGrant {
            owner: self,
            session,
        };
        grant.validate()?;
        Ok(grant)
    }
}

#[cfg(all(
    test,
    any(
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "windows", target_arch = "x86_64", target_env = "msvc")
    )
))]
#[path = "managed_mihomo_tests.rs"]
mod tests;

#[cfg(test)]
mod tier_unit_tests {
    use super::*;
    #[test]
    fn classifies_preferred_when_at_least_five_nodes() {
        let all: Vec<String> = (0..7).map(|i| format!("node-{i}")).collect();
        let results = vec![
            ("node-0".into(), Some(120)),
            ("node-1".into(), Some(260)),
            ("node-2".into(), Some(310)),
            ("node-3".into(), Some(450)),
            ("node-4".into(), Some(520)),
            ("node-5".into(), Some(980)),
            ("node-6".into(), None),
        ];
        let (snap, active) = classify_node_tiers(&all, &results);
        assert_eq!(snap.tier, "preferred");
        assert_eq!(snap.tier_label, "优选节点");
        assert_eq!(snap.preferred_count, 5);
        assert_eq!(snap.secondary_count, 1);
        assert_eq!(snap.fallback_count, 0);
        assert_eq!(snap.active_count, 5);
        assert_eq!(snap.total_count, 7);
        assert_eq!(active, vec!["node-0", "node-1", "node-2", "node-3", "node-4"]);
    }
    #[test]
    fn steps_down_to_secondary_and_fallback_when_under_five_nodes() {
        let all: Vec<String> = (0..8).map(|i| format!("node-{i}")).collect();
        // 2 preferred + 3 secondary = 5 -> cumulative secondary pool
        let (s2, a2) = classify_node_tiers(
            &all,
            &[
                ("node-0".into(), Some(200)),
                ("node-1".into(), Some(400)),
                ("node-2".into(), Some(900)),
                ("node-3".into(), Some(1100)),
                ("node-4".into(), Some(1400)),
                ("node-5".into(), Some(2100)),
            ],
        );
        assert_eq!(s2.tier, "secondary");
        assert_eq!(s2.tier_label, "次选节点");
        assert_eq!(a2, vec!["node-0", "node-1", "node-2", "node-3", "node-4"]);

        // 0 preferred + 1 secondary + 6 fallback -> skips secondary (<5), uses all 7 reachable in fallback
        let (s3, a3) = classify_node_tiers(
            &all,
            &[
                ("node-0".into(), Some(800)),
                ("node-1".into(), Some(1700)),
                ("node-2".into(), Some(1800)),
                ("node-3".into(), Some(1900)),
                ("node-4".into(), Some(2000)),
                ("node-5".into(), Some(2100)),
                ("node-6".into(), Some(2200)),
                ("node-7".into(), None),
            ],
        );
        assert_eq!(s3.tier, "fallback");
        assert_eq!(s3.tier_label, "保底节点");
        assert_eq!(s3.active_count, 7);
        assert_eq!(a3[0], "node-0");

        // Even when total reachable < 5, still uses reachable fallback nodes
        let (s4, a4) = classify_node_tiers(
            &all,
            &[
                ("node-0".into(), Some(700)),
                ("node-1".into(), Some(1800)),
                ("node-2".into(), None),
            ],
        );
        assert_eq!(s4.tier, "fallback");
        assert_eq!(a4, vec!["node-0", "node-1"]);

        // 0 reachable -> all
        let (s5, a5) = classify_node_tiers(&all, &[("node-0".into(), None), ("node-1".into(), None)]);
        assert_eq!(s5.tier, "all");
        assert_eq!(a5, all);
    }
}

pub(crate) async fn inspect_engine_resources_core(
    resource_dir: Option<std::path::PathBuf>,
) -> Result<serde_json::Value, String> {
    let root = resource_dir.ok_or("无法定位安装资源目录")?;
    tokio::task::spawn_blocking(move || {
        let has_aria2 = crate::legacy_aria2::verify_bundled_binary(&root)
            || crate::external_engine::has_bundled_linux_aria2(&root);
        serde_json::json!({
            "aria2": has_aria2,
            "mihomo": resource::resolve(&root).is_ok(),
        })
    })
    .await
    .map_err(|_| "资源检测中断，请重试".to_string())
}
