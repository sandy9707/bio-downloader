use super::*;

// Round67: one localhost AEAD interoperability case; no account/consume authority.
#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
#[test]
fn round67_localhost_ss_aead_normal_host() {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    use sha2::{Digest, Sha256};
    use serde_json::{json, Value};
    fn api(port: u16, secret: &str, path: &str) -> std::io::Result<Value> {
        let mut s = TcpStream::connect_timeout(&([127,0,0,1], port).into(), Duration::from_millis(200))?;
        s.set_read_timeout(Some(Duration::from_millis(500)))?;
        s.set_write_timeout(Some(Duration::from_millis(500)))?;
        write!(s, "GET {path} HTTP/1.0\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {secret}\r\nConnection: close\r\n\r\n")?;
        let mut bytes = Vec::new();
        s.take(65536).read_to_end(&mut bytes)?;
        if bytes.len() == 65536 || !(bytes.starts_with(b"HTTP/1.0 200 ") || bytes.starts_with(b"HTTP/1.1 200 ")) {
            return Err(std::io::Error::other("bounded controller response rejected"));
        }
        let split = bytes.windows(4).position(|w| w == b"\r\n\r\n").ok_or_else(|| std::io::Error::other("controller framing"))?;
        serde_json::from_slice(&bytes[split+4..]).map_err(std::io::Error::other)
    }
    struct CancelOnDrop(Arc<RouteOwner>, http_transfer::CancellationToken);
    impl Drop for CancelOnDrop {
        fn drop(&mut self) { self.1.cancel(); let _ = self.0.shutdown(); }
    }
    let root = Root::new();
    let target = TcpListener::bind("127.0.0.1:0").unwrap();
    target.set_nonblocking(true).unwrap();
    let target_port = target.local_addr().unwrap().port();
    let ss_reservation = TcpListener::bind("127.0.0.1:0").unwrap();
    let ss_port = ss_reservation.local_addr().unwrap().port();
    let control = TcpListener::bind("127.0.0.1:0").unwrap();
    let control_port = control.local_addr().unwrap().port();
    let secret = uuid::Uuid::new_v4().simple().to_string();
    let credential = uuid::Uuid::new_v4().simple().to_string();
    let binary = fixture();
    assert!(<[u8;32]>::from(Sha256::digest(std::fs::read(&binary.path).unwrap())) == binary.digest);
    let mut server = ProcessOwner {
        child: None,
        leaf: OwnedLeaf::create(root.0.path.join(format!("round67-server-{}", uuid::Uuid::new_v4()))).unwrap(),
        session: uuid::Uuid::new_v4(), binary_identity: binary.digest,
        proxy_port: 0, proxy_secret: secret.clone(), controller_port: control_port,
        stopped: false, nodes: None, account_payload: None,
    };
    let mut config: Value = serde_json::from_slice(&subscription::loopback_config(0, control_port, &secret).unwrap()).unwrap();
    config["listeners"] = json!([{"name":"round67-ss","type":"shadowsocks","listen":"127.0.0.1","port":ss_port,"cipher":"aes-128-gcm","password":credential,"udp":false}]);
    config["rules"] = json!([format!("AND,((IP-CIDR,127.0.0.1/32),(DST-PORT,{target_port})),DIRECT"),"MATCH,REJECT"]);
    let config_path = server.leaf.path.join("config.yaml");
    let mut f = std::fs::OpenOptions::new().create_new(true).write(true).mode(0o600).open(&config_path).unwrap();
    f.write_all(&serde_json::to_vec(&config).unwrap()).unwrap(); drop(f); drop(config);
    assert_eq!(std::fs::metadata(&config_path).unwrap().permissions().mode() & 0o777, 0o600);
    drop(ss_reservation); drop(control);
    server.child = Some(std::process::Command::new(&binary.path).env_clear()
        .arg("-d").arg(&server.leaf.path).arg("-f").arg(&config_path).current_dir(&server.leaf.path)
        .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn().unwrap());
    let server_pid = server.child.as_ref().unwrap().id();
    let deadline = std::time::Instant::now() + Duration::from_secs(3);
    loop {
        assert!(server.child.as_mut().unwrap().try_wait().unwrap().is_none(), "SS server exited");
        if api(control_port, &secret, "/configs").is_ok() && TcpStream::connect_timeout(&([127,0,0,1],ss_port).into(), Duration::from_millis(100)).is_ok() { break; }
        assert!(std::time::Instant::now() < deadline, "SS server readiness timed out");
        std::thread::sleep(Duration::from_millis(20));
    }
    let yaml = format!("proxies:\n  - {{name: local-ss, type: ss, server: 127.0.0.1, port: {ss_port}, cipher: aes-128-gcm, password: {credential}, udp: false}}\n");
    let nodes = subscription::parse(yaml.as_bytes()).unwrap(); drop(yaml); drop(credential);
    let owner = RouteOwner::unavailable();
    let process = ProcessOwner::start_with_nodes(fixture(), &root.0.path, None, Some((&nodes, false))).unwrap();
    let client_pid = process.child.as_ref().unwrap().id();
    let client_port = process.controller_port;
    let client_secret = process.proxy_secret.clone();
    let client_leaf = process.leaf.path.clone();
    *owner.process.lock().unwrap() = Some(process);
    let lease = owner.lease().unwrap();
    let download = request(&root, target_port);
    let destination = download.destination.clone();
    let cancel = http_transfer::CancellationToken::new();
    let (ready_ok, client_proof, server_proof, fixture_ok, worker_ok, client_cleanup) = std::thread::scope(|scope| {
        // Collect every result before assertions; never print headers or controller JSON.
        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let fixture_thread = scope.spawn(move || -> Result<(), (std::io::ErrorKind, &'static str)> {
            use std::io::ErrorKind;
            let deadline = std::time::Instant::now() + Duration::from_secs(8);
            let mut stream = loop {
                match target.accept() {
                    Ok((s, peer)) => {
                        if !peer.ip().is_loopback() { return Err((ErrorKind::PermissionDenied, "fixture peer not loopback")); }
                        break s;
                    },
                    Err(e) if e.kind() == ErrorKind::WouldBlock && std::time::Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
                    Err(e) => return Err((e.kind(), "fixture accept failed")),
                }
            };
            stream.set_nonblocking(false).map_err(|e| (e.kind(), "fixture blocking setup failed"))?;
            stream.set_read_timeout(Some(Duration::from_millis(100))).map_err(|e| (e.kind(), "fixture read timeout setup failed"))?;
            stream.set_write_timeout(Some(Duration::from_secs(1))).map_err(|e| (e.kind(), "fixture write timeout setup failed"))?;
            let mut headers = Vec::new();
            while !headers.ends_with(b"\r\n\r\n") && headers.len() < 8192 && std::time::Instant::now() < deadline {
                let mut b = [0];
                match stream.read(&mut b) {
                    Ok(1) => headers.push(b[0]),
                    Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {},
                    Err(e) => return Err((e.kind(), "fixture request read failed")),
                    _ => return Err((ErrorKind::UnexpectedEof, "fixture truncated request")),
                }
            }
            if !headers.ends_with(b"\r\n\r\n") { return Err((ErrorKind::InvalidData, "fixture incomplete or oversized headers")); }
            if !headers.starts_with(b"GET /round37 HTTP/1.1\r\n") { return Err((ErrorKind::InvalidData, "fixture request line rejected")); }
            ready_tx.send(()).map_err(|_| (ErrorKind::BrokenPipe, "fixture channel closed"))?;
            release_rx.recv_timeout(Duration::from_secs(5)).map_err(|_| (ErrorKind::BrokenPipe, "fixture response gate closed"))?;
            stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\nhello\n").map_err(|e| (e.kind(), "fixture response write failed"))?;
            match target.accept() {
                Ok(_) => Err((ErrorKind::AlreadyExists, "duplicate target request")),
                Err(e) if e.kind() == ErrorKind::WouldBlock => Ok(()),
                Err(e) => Err((e.kind(), "fixture duplicate check failed")),
            }
        });
        let worker_cancel = cancel.clone();
        let worker = scope.spawn(move || runtime().block_on(crate::transfers::download_managed(&lease, &download, &worker_cancel, |_| {})));
        let _cleanup = CancelOnDrop(owner.clone(), cancel.clone());
        let ready = ready_rx.recv_timeout(Duration::from_secs(8));
        let ready_ok = ready.is_ok();
        // Read-only bounded diagnostics also run when ready disconnected, before shutdown.
        let client = api(client_port, &client_secret, "/connections");
        let server_connections = api(control_port, &secret, "/connections");
        let client_rows = client.as_ref().ok().and_then(|v| v["connections"].as_array());
        let server_rows = server_connections.as_ref().ok().and_then(|v| v["connections"].as_array());
        let destination_matches = |c: &Value| c["metadata"]["destinationIP"] == "127.0.0.1" && c["metadata"]["destinationPort"].as_str() == Some(target_port.to_string().as_str());
        let client_proof = client_rows.is_some_and(|rows| rows.iter().any(|c| destination_matches(c) && c["chains"].as_array().is_some_and(|a| a.contains(&json!("node-0")) && a.contains(&json!("managed")) && !a.contains(&json!("DIRECT")))));
        let server_proof = server_rows.is_some_and(|rows| rows.iter().any(|c| destination_matches(c) && c["metadata"]["type"] == "ShadowSocks" && c["metadata"]["inboundName"] == "round67-ss" && c["metadata"]["inboundPort"].as_str() == Some(ss_port.to_string().as_str())));
        eprintln!("round67 ready_ok={ready_ok} ready_disconnected={} client_controller_ok={} client_count={} server_controller_ok={} server_count={} client_ss_chain={client_proof} server_ss_inbound={server_proof} server_pid={server_pid} client_pid={client_pid}",
            matches!(ready, Err(std::sync::mpsc::RecvTimeoutError::Disconnected)), client.is_ok(), client_rows.map_or(0, Vec::len), server_connections.is_ok(), server_rows.map_or(0, Vec::len));
        let mut early_cleanup = None;
        if !ready_ok {
            cancel.cancel();
            early_cleanup = Some(owner.shutdown());
        } else if release_tx.send(()).is_err() {
            cancel.cancel();
            early_cleanup = Some(owner.shutdown());
        }
        drop(release_tx);
        let fixture_result = fixture_thread.join();
        let worker_result = worker.join();
        let fixture_ok = matches!(&fixture_result, Ok(Ok(())));
        match &fixture_result {
            Ok(Ok(())) => eprintln!("round67 fixture_ok=true"),
            Ok(Err((kind, reason))) => eprintln!("round67 fixture_ok=false kind={kind:?} reason={reason}"),
            Err(_) => eprintln!("round67 fixture_ok=false reason=fixture_thread_panicked"),
        }
        let worker_ok = match &worker_result {
            Ok(Ok(done)) => {
                eprintln!("round67 worker_ok=true bytes={} md5_verified={}", done.bytes, done.md5_verified);
                done.bytes == 6 && done.md5_verified
            },
            Ok(Err(reason)) => { eprintln!("round67 worker_ok=false reason={reason}"); false },
            Err(_) => { eprintln!("round67 worker_ok=false reason=worker_thread_panicked"); false },
        };
        cancel.cancel();
        let client_cleanup = early_cleanup.unwrap_or_else(|| owner.shutdown());
        (ready_ok, client_proof, server_proof, fixture_ok, worker_ok, client_cleanup)
    });
    let server_cleanup = server.stop();
    let client_config_exists = client_leaf.join("config.yaml").exists();
    let server_config_exists = config_path.exists();
    let content_ok = std::fs::read(&destination).is_ok_and(|bytes| bytes == b"hello\n");
    eprintln!("round67 threads_joined=true client_cleanup_complete={} server_cleanup_complete={} client_config_exists={client_config_exists} server_config_exists={server_config_exists} content_ok={content_ok}", client_cleanup == CleanupOutcome::Complete, server_cleanup == CleanupOutcome::Complete);
    // No assertion can discard either thread's result or skip explicit child stop.
    assert!(ready_ok && fixture_ok && worker_ok, "SS fixture/worker failed; see safe collected results");
    assert!(client_proof, "client connection must use managed SS, not DIRECT");
    assert!(server_proof, "server must observe Shadowsocks inbound to exact fixture");
    assert!(content_ok);
    assert_eq!(client_cleanup, CleanupOutcome::Complete);
    assert_eq!(server_cleanup, CleanupOutcome::Complete);
    assert!(!client_leaf.exists() && !client_config_exists && !server_config_exists);
    for path in [destination, root.0.path.join("verified.txt.http-transfer.lock")] {
        assert!(path.is_absolute() && path.parent() == Some(root.0.path.as_path()));
        std::fs::remove_file(path).unwrap();
    }
    eprintln!("round67 PASS bytes=6 md5=b1946ac92492d2347c6235b4d2611184 normal_parser_start_routelease=true cipher=aes-128-gcm client_server_reaped=true threads_joined=true private_configs_removed=true localhost_only=true");
}

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::time::Duration;

fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
}
fn request(root: &Root, port: u16) -> http_transfer::DownloadRequest {
    http_transfer::DownloadRequest {
        url: format!("http://127.0.0.1:{port}/round37"),
        destination: root.0.path.join("verified.txt"),
        size: Some(6),
        md5: Some("b1946ac92492d2347c6235b4d2611184".into()),
    }
}
fn live_owner(root: &Root) -> Arc<RouteOwner> {
    let owner = RouteOwner::unavailable();
    let begin = std::time::Instant::now();
    let process = ProcessOwner::start_with_nodes(fixture(), &root.0.path, None, None).unwrap();
    #[cfg(windows)]
    {
        assert!(!round60_enabled());
        windows::verify_acl(&process.leaf.path, false).unwrap();
        windows::verify_acl(&process.leaf.path.join("config.yaml"), true).unwrap();
        eprintln!("round61 normal_start=true original_readiness=true no_token_status=401 token_status=200 http_port_listener=true mixed_port=0 child_alive=true owned_pid={} elapsed_ms={}", process.child.as_ref().unwrap().id(), begin.elapsed().as_millis());
    }
    #[cfg(not(windows))]
    let _ = begin;
    *owner.process.lock().unwrap() = Some(process);
    owner
}

#[cfg(windows)]
#[test]
fn round61_windows_normal_host_transfer() {
    assert!(!round60_enabled());
    let setup = RouteOwner::unavailable();
    let fixed = fixture();
    setup.initialize_resource(fixed.path.parent().and_then(|p| p.parent()));
    assert_eq!(setup.resource_status(), ResourceStatus::ResourceVerified { launch_supported: true });
    assert!(setup.begin_enable().is_ok());
    assert!(setup.process.lock().unwrap().is_none());
    assert!(setup.lease().is_err());
    assert!(setup.task_authority().is_err());
    assert_eq!(setup.shutdown(), CleanupOutcome::Complete);
    round38_upstream_control_is_not_authority();
    round37_managed_proxy_transfer();
    eprintln!("round61 normal_host_chain=pass synthetic_DIRECT_only=true real_SS_transport_unproven=true");
}

#[test]
fn round37_managed_proxy_transfer() {
    let root = Root::new();
    let target = TcpListener::bind("127.0.0.1:0").unwrap();
    target.set_nonblocking(true).unwrap();
    let port = target.local_addr().unwrap().port();
    let owner = live_owner(&root);
    let lease = owner.lease().unwrap();
    let download = request(&root, port);
    let destination = download.destination.clone();
    let worker = std::thread::spawn(move || {
        runtime().block_on(crate::transfers::download_managed(
            &lease,
            &download,
            &http_transfer::CancellationToken::new(),
            |_| {},
        ))
    });
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    let mut stream = loop {
        match target.accept() {
            Ok((s, _)) => break s,
            Err(e)
                if e.kind() == std::io::ErrorKind::WouldBlock
                    && std::time::Instant::now() < deadline =>
            {
                std::thread::sleep(Duration::from_millis(10))
            }
            Err(_) => panic!("fixture target not reached"),
        }
    };
    stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    let mut headers = Vec::new();
    while !headers.ends_with(b"\r\n\r\n") && headers.len() < 8192 {
        let mut byte = [0];
        stream.read_exact(&mut byte).unwrap();
        headers.push(byte[0]);
    }
    assert!(headers.starts_with(b"GET /round37 HTTP/1.1\r\n"));
    // Hold the target response so the actual data-plane connection is observable.
    let (controller_port, secret) = {
        let guard = owner.process.lock().unwrap();
        let process = guard.as_ref().unwrap();
        (process.controller_port, process.proxy_secret.clone())
    };
    let mut controller = TcpStream::connect(("127.0.0.1", controller_port)).unwrap();
    controller
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    write!(controller, "GET /connections HTTP/1.0\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {secret}\r\nConnection: close\r\n\r\n").unwrap();
    let mut response = Vec::new();
    controller.take(65536).read_to_end(&mut response).unwrap();
    let split = response.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
    assert!(response.starts_with(b"HTTP/1.0 200 ") || response.starts_with(b"HTTP/1.1 200 "));
    let json: serde_json::Value = serde_json::from_slice(&response[split + 4..]).unwrap();
    let proof = json["connections"].as_array().unwrap().iter().any(|c| {
        c["metadata"]["destinationIP"] == "127.0.0.1"
            && c["metadata"]["destinationPort"].as_str() == Some(port.to_string().as_str())
            && c["chains"]
                .as_array()
                .is_some_and(|chain| chain.iter().any(|v| v == "DIRECT"))
    });
    assert!(
        proof,
        "controller must attribute target connection to owned proxy"
    );
    stream
        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\nhello\n")
        .unwrap();
    drop(stream);
    let done = worker.join().unwrap().unwrap();
    assert_eq!(done.bytes, 6);
    assert!(done.md5_verified);
    assert_eq!(std::fs::read(&destination).unwrap(), b"hello\n");
    assert!(
        target.accept().is_err(),
        "no duplicate/direct fallback request"
    );
    assert_eq!(owner.shutdown(), CleanupOutcome::Complete);
    for path in [
        destination,
        root.0.path.join("verified.txt.http-transfer.lock"),
    ] {
        assert!(path.is_absolute() && path.parent() == Some(root.0.path.as_path()));
        std::fs::remove_file(path).unwrap();
    }
    eprintln!("round37 proof: owned-controller target_port={port} chain=DIRECT; HTTP downloader bytes=6 reference_md5=matched; proxy path verified (not acceleration)");
}

#[test]
fn round37_stale_lease_no_direct_fallback() {
    let root = Root::new();
    let target = TcpListener::bind("127.0.0.1:0").unwrap();
    target.set_nonblocking(true).unwrap();
    let owner = live_owner(&root);
    let lease = owner.lease().unwrap();
    let download = request(&root, target.local_addr().unwrap().port());
    assert_eq!(owner.shutdown(), CleanupOutcome::Complete);
    assert!(owner.lease().is_err());
    let result = runtime().block_on(crate::transfers::download_managed(
        &lease,
        &download,
        &http_transfer::CancellationToken::new(),
        |_| {},
    ));
    assert_eq!(result.unwrap_err(), "managed route unavailable");
    assert!(matches!(target.accept(), Err(e) if e.kind() == std::io::ErrorKind::WouldBlock));
    assert!(!download.destination.exists());
    assert_eq!(std::fs::read_dir(&root.0.path).unwrap().count(), 0);
    eprintln!("round37 proof: stopped owner stale lease rejected before dispatch; target_new_requests=0; no direct fallback");
}

const ROUND38_YAML: &str = "proxies:\n  - {name: synthetic-ss, type: ss, server: 127.0.0.1, port: 9, cipher: aes-128-gcm, password: sentinel-node-secret, udp: false}\n  - name: synthetic-trojan\n    type: trojan\n    server: 127.0.0.1\n    port: 9\n    password: sentinel-trojan-secret\n    network: tcp\n    skip-cert-verify: false\n    sni: localhost\n    alpn: [h2, http/1.1]\n";
#[cfg(unix)]
#[test]
fn round38_minimal_subscription_startup() {
    use std::os::unix::fs::PermissionsExt;
    let nodes = subscription::parse(ROUND38_YAML.as_bytes()).unwrap();
    let root = Root::new();
    let mut process =
        ProcessOwner::start_with_nodes(fixture(), &root.0.path, None, Some((&nodes, true)))
            .unwrap();
    let path = process.leaf.path.join("config.yaml");
    let config: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    assert_eq!(config["proxies"].as_array().unwrap().len(), 2);
    assert!(config["proxies"][0]["password"].as_str() == Some("sentinel-node-secret"));
    assert_eq!(config["rules"], serde_json::json!(["MATCH,REJECT"]));
    assert_eq!(config["bind-address"], "127.0.0.1");
    assert_eq!(
        std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert_eq!(
        std::fs::metadata(&process.leaf.path)
            .unwrap()
            .permissions()
            .mode()
            & 0o777,
        0o700
    );
    assert_eq!(process.stop(), CleanupOutcome::Complete);
    assert!(!path.exists());
}
#[test]
fn round38_upstream_control_is_not_authority() {
    let hostile = format!("{ROUND38_YAML}rules: [MATCH,DIRECT]\ndns: {{enable: true}}\ntun: {{enable: true}}\nproxy-providers: {{evil: {{url: 'https://invalid.example'}}}}\nscript: {{code: evil}}\ninclude: /tmp/evil\nlisteners: []\nexternal-controller: 0.0.0.0:9999\n");
    let nodes = subscription::parse(hostile.as_bytes()).unwrap();
    let config: serde_json::Value =
        serde_json::from_slice(&nodes.config(10001, 10002, "synthetic-secret", false).unwrap()).unwrap();
    assert_eq!(config["rules"], serde_json::json!(["MATCH,managed"]));
    assert_eq!(config["dns"]["enable"], false);
    assert_eq!(config["tun"]["enable"], false);
    for key in ["script", "include"] {
        assert!(config.get(key).is_none());
    }
    assert_eq!(config["proxy-providers"], serde_json::json!({}));
    assert_eq!(config["rule-providers"], serde_json::json!({}));
    assert_eq!(config["listeners"], serde_json::json!([]));
    assert_eq!(config["sniffer"]["enable"], false);
    assert_eq!(config["ntp"]["enable"], false);
    assert_eq!(config["external-ui"], "");
    assert_eq!(config["dns"]["fallback-filter"]["geoip"], false);
    assert!(config["dns"]["default-nameserver"][0].as_str().unwrap().starts_with("tcp://127.0.0.1:"));
    for key in ["geoip", "geosite", "mmdb", "asn"] {
        assert!(config["geox-url"][key].as_str().unwrap().starts_with("http://127.0.0.1:"));
    }
    assert_eq!(config["proxies"][0]["type"], "ss");
    assert_eq!(config["proxies"][1]["type"], "trojan");
    for bad in [
        "proxies: []\nproxies: []",
        "proxies: &x []",
        "proxies: !!seq []",
        "proxies: []\n---\nproxies: []",
        "proxies: [{type: vmess}]",
        "proxies: [{type: ss, plugin: obfs}]",
    ] {
        assert!(subscription::parse(bad.as_bytes()).is_err());
    }
    assert!(subscription::parse(&vec![b' '; 1024 * 1024 + 1]).is_err());
    let deep = format!("proxies: {}0{}", "[".repeat(18), "]".repeat(18));
    assert!(subscription::parse(deep.as_bytes()).is_err());
}
#[test]
fn round38_secret_redaction() {
    let nodes = subscription::parse(ROUND38_YAML.as_bytes()).unwrap();
    let debug = format!("{nodes:?}");
    assert_eq!(debug, "Nodes([redacted])");
    let bad = ROUND38_YAML.replace("aes-128-gcm", "sentinel-unknown-cipher");
    let error = subscription::parse(bad.as_bytes()).unwrap_err();
    for secret in [
        "sentinel-node-secret",
        "sentinel-trojan-secret",
        "sentinel-unknown-cipher",
        "synthetic-ss",
    ] {
        assert!(!debug.contains(secret));
        assert!(!error.contains(secret));
    }
}

#[cfg(unix)]
#[test]
fn round39_valid_resource_no_start() {
    let root = Root::new();
    let dir = root.0.path.join("managed-mihomo");
    std::fs::create_dir(&dir).unwrap();
    let path = dir.join(resource::MAC.name);
    std::fs::copy(fixture().path, &path).unwrap();
    let owner = RouteOwner::unavailable();
    owner.initialize_resource(Some(&root.0.path));
    assert_eq!(
        owner.resource_status(),
        ResourceStatus::ResourceVerified {
            launch_supported: true
        }
    );
    assert!(owner.process.lock().unwrap().is_none());
    assert!(owner.lease().is_err());
    assert_eq!(owner.shutdown(), CleanupOutcome::Complete);
    assert!(resource::resolve(&root.0.path).is_ok());
    // Exact test-owned files only; root identity cleanup remains checked by Drop.
    assert_eq!(path.parent(), Some(dir.as_path()));
    std::fs::remove_file(&path).unwrap();
    std::fs::remove_dir(&dir).unwrap();
}
#[cfg(unix)]
#[test]
fn round39_reject_resource_identity() {
    use std::io::{Seek, SeekFrom};
    use std::os::unix::fs::{symlink, PermissionsExt};
    let root = Root::new();
    let dir = root.0.path.join("managed-mihomo");
    let path = dir.join(resource::MAC.name);
    std::fs::create_dir(&dir).unwrap();
    let owner = RouteOwner::unavailable();
    owner.initialize_resource(Some(&root.0.path));
    assert!(matches!(
        owner.resource_status(),
        ResourceStatus::Unavailable(_)
    ));
    symlink(fixture().path, &path).unwrap();
    assert!(matches!(
        resource::resolve(&root.0.path),
        Err("resource symlink rejected")
    ));
    assert_eq!(path.parent(), Some(dir.as_path()));
    std::fs::remove_file(&path).unwrap();
    std::fs::remove_dir(&dir).unwrap();
    symlink(fixture().path.parent().unwrap(), &dir).unwrap();
    assert!(matches!(
        resource::resolve(&root.0.path),
        Err("resource symlink rejected")
    ));
    assert_eq!(dir.parent(), Some(root.0.path.as_path()));
    std::fs::remove_file(&dir).unwrap();
    std::fs::create_dir(&dir).unwrap();
    std::fs::copy(fixture().path, &path).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o666)).unwrap();
    assert!(matches!(
        resource::resolve(&root.0.path),
        Err("resource permission rejected")
    ));
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    let mut file = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
    file.seek(SeekFrom::End(-1)).unwrap();
    file.write_all(&[0xff]).unwrap();
    assert!(matches!(
        resource::resolve(&root.0.path),
        Err("resource hash rejected")
    ));
    file.seek(SeekFrom::Start(4)).unwrap();
    file.write_all(&[7]).unwrap();
    assert!(matches!(
        resource::resolve(&root.0.path),
        Err("resource architecture rejected")
    ));
    drop(file);
    owner.initialize_resource(Some(&root.0.path));
    assert!(matches!(
        owner.resource_status(),
        ResourceStatus::Unavailable(_)
    ));
    assert!(owner.lease().is_err());
    assert!(owner.process.lock().unwrap().is_none());
    assert_eq!(path.parent(), Some(dir.as_path()));
    std::fs::remove_file(&path).unwrap();
    std::fs::remove_dir(&dir).unwrap();
}
#[cfg(unix)]
fn fixture() -> VerifiedBinary {
    VerifiedBinary {
        path: PathBuf::from("/Volumes/lev/Documents/app/闲鱼业务/20260712_生信原始数据下载器/.agents/consent-client-20261024/bin/darwin/mihomo_aarch64"),
        digest: [0x55,0xb7,0x28,0x63,0x31,0xcb,0x30,0xa5,0x4b,0x25,0x64,0x01,0x3b,0x02,0xb8,0x4a,0x0c,0x28,0x0e,0x8b,0x69,0x0b,0xd1,0xe5,0xda,0x4b,0x9d,0x4f,0x4c,0xa0,0x07,0xac],
    }
}
struct Root(OwnedLeaf);
impl Root {
    fn new() -> Self {
        let path = std::fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!("round36-test-{}", uuid::Uuid::new_v4()));
        Self(OwnedLeaf::create(path).unwrap())
    }
}
impl Drop for Root {
    fn drop(&mut self) {
        // Do not erase uncertain cleanup evidence.
        if std::fs::read_dir(&self.0.path).unwrap().next().is_none() {
            self.0.cleanup().unwrap();
        }
    }
}
#[test]
fn managed_startupreadiness() {
    let root = Root::new();
    let mut process = ProcessOwner::start_synthetic(fixture(), &root.0.path, None).unwrap();
    let leaf = process.leaf.path.clone();
    #[cfg(windows)]
    {
        windows::verify_acl(&leaf, false).unwrap();
        windows::verify_acl(&leaf.join("config.yaml"), true).unwrap();
        let setup = RouteOwner::unavailable();
        let fixed = fixture();
        setup.initialize_resource(fixed.path.parent().and_then(|p| p.parent()));
        assert_eq!(
            setup.resource_status(),
            ResourceStatus::ResourceVerified {
                launch_supported: true
            }
        );
        assert!(setup.process.lock().unwrap().is_none());
        assert!(setup.lease().is_err());
        eprintln!("round40 actual current-user owner; protected two-ACE user+SYSTEM DACL; config inherited two ACEs; normal setup no start; readiness requires unauth401/auth200");
    }
    let port = process.proxy_port;
    let session = process.session;
    {
        let mut grant = process.grant().unwrap();
        assert_eq!(grant.session, session);
        assert_eq!(grant.validate().unwrap(), port);
    }
    // Readiness is not an accelerated transfer or billing assertion.
    assert_eq!(process.stop(), CleanupOutcome::Complete);
    assert!(process.grant().is_err());
    drop(process);
    assert!(!leaf.exists());
}
#[test]
fn managed_startupfailure() {
    let root = Root::new();
    let unrelated = TcpListener::bind("127.0.0.1:0").unwrap();
    assert!(ProcessOwner::start_synthetic(
        fixture(),
        &root.0.path,
        Some(unrelated.local_addr().unwrap().port())
    )
    .is_err());
    assert_eq!(std::fs::read_dir(&root.0.path).unwrap().count(), 0);
    assert!(TcpStream::connect(unrelated.local_addr().unwrap()).is_ok());
}
#[test]
fn managed_dropcleanup() {
    let root = Root::new();
    let unrelated = TcpListener::bind("127.0.0.1:0").unwrap();
    let process = ProcessOwner::start_synthetic(fixture(), &root.0.path, None).unwrap();
    let leaf = process.leaf.path.clone();
    let port = process.proxy_port;
    #[cfg(unix)]
    let pid = process.child.as_ref().unwrap().id();
    #[cfg(windows)]
    let handle = std::os::windows::io::AsHandle::as_handle(process.child.as_ref().unwrap())
        .try_clone_to_owned()
        .unwrap();
    let owner = RouteOwner::unavailable();
    *owner.process.lock().unwrap() = Some(process);
    drop(owner); // Last host/service owner drops its owned process.
    assert!(!leaf.exists());
    assert!(TcpListener::bind(("127.0.0.1", port)).is_ok());
    #[cfg(unix)]
    {
        // waitpid on our already-reaped child must report no such child.
        let mut status = 0;
        assert_eq!(
            unsafe { libc::waitpid(pid as i32, &mut status, libc::WNOHANG) },
            -1
        );
        assert_eq!(
            std::io::Error::last_os_error().raw_os_error(),
            Some(libc::ECHILD)
        );
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        #[link(name = "kernel32")]
        extern "system" {
            fn WaitForSingleObject(h: *mut std::ffi::c_void, ms: u32) -> u32;
        }
        assert_eq!(unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) }, 0);
        eprintln!(
            "round40 owned child handle signaled after host drop; external listener untouched"
        );
    }
    assert!(TcpStream::connect(unrelated.local_addr().unwrap()).is_ok());
}

fn round52_accept(listener: &TcpListener, expected: &str) -> (TcpStream, Vec<u8>) {
    use std::io::ErrorKind;
    use std::time::Instant;
    // Never print the query, headers or body (the subscription carries a token).
    let endpoint = expected
        .split('?')
        .next()
        .unwrap()
        .split(" HTTP")
        .next()
        .unwrap();
    listener.set_nonblocking(true).unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut discarded = 0;
    'accept: loop {
        assert!(
            Instant::now() < deadline,
            "{endpoint} stage=accept deadline"
        );
        let mut stream = match listener.accept() {
            Ok((stream, _)) => stream,
            Err(e) if e.kind() == ErrorKind::WouldBlock => {
                std::thread::park_timeout(Duration::from_millis(2));
                continue;
            }
            Err(e) => panic!("{endpoint} stage=accept error={:?}", e.kind()),
        };
        // Accepted-socket inheritance differs by OS. Choose it explicitly.
        stream.set_nonblocking(false).unwrap();
        stream
            .set_write_timeout(Some(Duration::from_secs(1)))
            .unwrap();
        let empty_deadline = (Instant::now() + Duration::from_secs(1)).min(deadline);
        let mut bytes = Vec::new();
        let mut framing = None;
        loop {
            let now = Instant::now();
            if bytes.is_empty() && now >= empty_deadline {
                discarded += 1;
                assert!(discarded <= 8, "{endpoint} stage=empty-probe limit");
                eprintln!("{endpoint} stage=discard-empty length=0");
                continue 'accept;
            }
            let stage = if framing.is_some() { "body" } else { "headers" };
            assert!(
                now < deadline,
                "{endpoint} stage={stage} deadline length={}",
                bytes.len()
            );
            stream
                .set_read_timeout(Some(Duration::from_millis(50).min(deadline - now)))
                .unwrap();
            let mut chunk = [0; 1024];
            match stream.read(&mut chunk) {
                Ok(0) if bytes.is_empty() => {
                    discarded += 1;
                    assert!(discarded <= 8, "{endpoint} stage=empty-probe limit");
                    eprintln!("{endpoint} stage=discard-empty length=0");
                    continue 'accept;
                }
                Ok(0) => panic!("{endpoint} stage={stage} truncated length={}", bytes.len()),
                Ok(n) => bytes.extend_from_slice(&chunk[..n]),
                Err(e)
                    if matches!(
                        e.kind(),
                        ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::Interrupted
                    ) =>
                {
                    continue
                }
                Err(e) => panic!(
                    "{endpoint} stage={stage} error={:?} length={}",
                    e.kind(),
                    bytes.len()
                ),
            }
            if framing.is_none() {
                if let Some(split) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                    let end = split + 4;
                    assert!(end <= 8192, "{endpoint} stage=headers limit");
                    let headers =
                        std::str::from_utf8(&bytes[..split]).expect("fixture header encoding");
                    let mut length = None;
                    for line in headers.split("\r\n").skip(1) {
                        let (name, value) = line.split_once(':').expect("fixture header syntax");
                        assert!(
                            !name.eq_ignore_ascii_case("transfer-encoding"),
                            "fixture unexpected transfer encoding"
                        );
                        if name.eq_ignore_ascii_case("content-length") {
                            assert!(length.is_none(), "fixture duplicate content length");
                            let value = value.trim();
                            assert!(
                                !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit()),
                                "fixture invalid content length"
                            );
                            let n = value
                                .parse::<usize>()
                                .expect("fixture content length overflow");
                            assert!(n <= 8192, "fixture body limit");
                            length = Some(n);
                        }
                    }
                    if expected.starts_with("POST ") && headers.starts_with(expected.trim_end()) {
                        assert!(length.is_some(), "fixture POST missing content length");
                    }
                    framing = Some((end, length.unwrap_or(0)));
                } else {
                    assert!(bytes.len() < 8192, "{endpoint} stage=headers limit");
                }
            }
            if let Some((end, length)) = framing {
                if bytes.len() < end + length {
                    continue;
                }
                assert_eq!(
                    bytes.len(),
                    end + length,
                    "fixture unexpected trailing bytes"
                );
                let headers = std::str::from_utf8(&bytes[..end]).unwrap();
                if headers.starts_with("HEAD / HTTP/1.1\r\n") {
                    discarded += 1;
                    assert!(discarded <= 8, "{endpoint} stage=probe limit");
                    stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
                    continue 'accept;
                }
                assert!(
                    headers.starts_with(expected),
                    "{endpoint} stage=unexpected-method-path"
                );
                eprintln!("{endpoint} stage=complete header_length={end} body_length={length}");
                return (stream, bytes[end..].to_vec());
            }
        }
    }
}

#[test]
fn round52_pending_enable_cannot_resurrect_after_close() {
    let root = Root::new();
    let owner = RouteOwner::unavailable();
    let packaged = root.0.path.join("managed-mihomo");
    std::fs::create_dir(&packaged).unwrap();
    let binary = packaged.join(resource::MAC.name);
    std::fs::copy(fixture().path, &binary).unwrap();
    owner.initialize_resource(Some(&root.0.path));
    let generation = owner.begin_enable().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let account =
        account_client::AccountClient::local_fixture(listener.local_addr().unwrap().port());
    let binding = account.consumption_session().unwrap();
    let request = account.prepare_speedup(&binding).unwrap();
    let authority = account.consumption_authority().unwrap();
    let owner_for_server = owner.clone();
    let server = std::thread::spawn(move || {
        let (mut stream, _) = round52_accept(&listener, "GET /speedup?token=");
        owner_for_server.shutdown();
        let yaml="proxies:\n  - name: fixture\n    type: ss\n    server: 127.0.0.1\n    port: 9\n    cipher: aes-128-gcm\n    password: synthetic\n";
        write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            yaml.len(),
            yaml
        )
        .unwrap();
    });
    assert!(runtime()
        .block_on(start_account_subscription(
            request,
            authority,
            &owner,
            &root.0.path,
            generation
        ))
        .is_err());
    server.join().unwrap();
    assert!(owner.lease().is_err());
    assert!(owner.task_authority().is_err());
}

#[test]
fn round52_authority_revocation_never_uses_new_login() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let mut old = account_client::AccountClient::local_fixture(port);
    let authority = old.consumption_authority().unwrap();
    let frozen = authority.request(6, "old-task").unwrap();
    old.logout();
    let new = account_client::AccountClient::local_fixture(port);
    assert!(new.is_authenticated());
    assert!(authority.request(6, "old-task").is_err());
    assert!(runtime().block_on(frozen.send()).is_err());
    let active = new.consumption_authority().unwrap();
    let frozen = active.request(6, "new-task").unwrap();
    active.revoke();
    assert!(runtime().block_on(frozen.send()).is_err());
    listener.set_nonblocking(true).unwrap();
    assert!(listener.accept().is_err());
}

#[test]
fn round52_normal_worker_success_and_uncertain_consumption() {
    use crate::transfers::{NetworkMode, SubmitRequest, TaskSnapshotDto, TransferService};
    for confirmed in [true, false] {
        let root = Root::new();
        let target = TcpListener::bind("127.0.0.1:0").unwrap();
        let account_server = TcpListener::bind("127.0.0.1:0").unwrap();
        let account_port = account_server.local_addr().unwrap().port();
        let target_port = target.local_addr().unwrap().port();
        let serve = std::thread::spawn(move || {
            let (mut stream, _) = round52_accept(&target, "GET /file HTTP/1.1\r\n");
            stream
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\nhello\n",
                )
                .unwrap();
        });
        let consume = std::thread::spawn(move || {
            let (mut stream, body) =
                round52_accept(&account_server, "POST /api/user/consume HTTP/1.1\r\n");
            let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(body["bytes"], 6);
            let response = if confirmed {
                "{\"success\":true}"
            } else {
                "{\"success\":false}"
            };
            write!(stream,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",response.len(),response).unwrap();
            account_server.set_nonblocking(true).unwrap();
            (
                account_server,
                body["dedupeKey"].as_str().unwrap().to_owned(),
            )
        });
        let store = root.0.path.join("store");
        let service = TransferService::open(&store, Arc::new(|_: TaskSnapshotDto| {})).unwrap();
        let owner = service.route_owner();
        *owner.process.lock().unwrap() =
            Some(ProcessOwner::start_synthetic(fixture(), &root.0.path, None).unwrap());
        let account = account_client::AccountClient::local_fixture(account_port);
        *owner.authority.lock().unwrap() = Some((
            "anonymous-fixture-binding".into(),
            Arc::new(account.consumption_authority().unwrap()),
        ));
        let accepted = service
            .submit(vec![SubmitRequest {
                url: format!("http://127.0.0.1:{target_port}/file"),
                directory: root.0.path.clone(),
                folder: None,
                name: "result.txt".into(),
                size: Some(6),
                md5: None,
                network_mode: NetworkMode::Accelerated,
                billing_exempt: false,
            }])
            .unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        let completed = loop {
            let task = service.snapshot(&accepted[0].key).unwrap();
            if task.state == "completed"
                && (!confirmed || task.settlement.as_ref().is_some_and(|s| s.confirmed))
            {
                break true;
            }
            if std::time::Instant::now() >= deadline {
                eprintln!(
                    "normal-worker stage=wait state={} confirmed={confirmed}",
                    task.state
                );
                break false;
            }
            std::thread::park_timeout(Duration::from_millis(2));
        };
        // Collect BOTH bounded servers even on failure, then reap only our owner.
        let served = serve.join();
        let consumed = consume.join();
        if !completed || served.is_err() || consumed.is_err() {
            owner.shutdown();
        }
        service.join_fixture_workers();
        assert!(
            served.is_ok(),
            "GET /file server thread failed (see full panic above)"
        );
        assert!(
            consumed.is_ok(),
            "POST /api/user/consume server thread failed (see full panic above)"
        );
        assert!(completed, "normal worker did not complete");
        let (listener, key) = consumed.unwrap();
        assert_eq!(key, format!("native:{}", accepted[0].key.id));
        assert!(service.retry(&accepted[0].key).is_err());
        owner.shutdown();
        drop(service);
        let reopened = TransferService::open(&store, Arc::new(|_: TaskSnapshotDto| {})).unwrap();
        let tasks = reopened.snapshots();
        assert_eq!(tasks[0].state, "completed");
        assert_eq!(tasks[0].settlement.as_ref().unwrap().confirmed, confirmed);
        assert_eq!(
            std::fs::read(root.0.path.join("result.txt")).unwrap(),
            b"hello\n"
        );
        assert!(
            listener.accept().is_err(),
            "no automatic repeated consumption"
        );
    }
}

#[cfg(windows)]
#[path = "managed_mihomo_round60.rs"]
mod round60;
#[cfg(windows)]
pub(super) use round60::{round60_enabled, round60_config, round60_readiness};

#[cfg(windows)]
fn fixture() -> VerifiedBinary {
    resource::resolve(std::path::Path::new(
        r"C:\Users\we\AppData\Local\Temp\biodl-round40-managed\fixture",
    ))
    .unwrap()
}
