use super::*;

#[test]
#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
fn resource_manifest_and_os_gate() {
    use std::os::unix::fs::symlink;
    let fixture = std::env::temp_dir()
        .canonicalize()
        .unwrap()
        .join(format!("biodl-round59-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&fixture).unwrap();
    let resources = fixture.join("resources");
    let root = resources.join("legacy-aria2");
    let vendor = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources/legacy-aria2");
    for (relative, _, _) in RESOURCE_MANIFEST {
        let dest = root.join(relative);
        fs::create_dir_all(dest.parent().unwrap()).unwrap();
        fs::copy(vendor.join(relative), dest).unwrap();
    }
    assert!(valid_resources(&root));
    assert_eq!(
        recovery_binary(Some(&resources), Some(14)).unwrap(),
        root.join("bin/aria2c")
    );
    let library = root.join("lib/libcares.2.dylib");
    let original = fs::read(&library).unwrap();
    assert!(library.starts_with(&fixture));
    fs::remove_file(&library).unwrap();
    assert!(!valid_resources(&root), "missing library");
    fs::write(&library, &original).unwrap();
    let mut changed = original.clone();
    changed[100] ^= 1;
    fs::write(&library, changed).unwrap();
    assert!(!valid_resources(&root), "same-size mutated library");
    fs::remove_file(&library).unwrap();
    symlink(vendor.join("lib/libcares.2.dylib"), &library).unwrap();
    assert!(!valid_resources(&root), "leaf symlink");
    fs::remove_file(&library).unwrap();
    fs::write(&library, &original).unwrap();
    let linked = fixture.join("linked-resources");
    symlink(&resources, &linked).unwrap();
    assert!(
        !valid_resources(&linked.join("legacy-aria2")),
        "component symlink"
    );
    assert!(valid_resources(&root), "restored valid set");
    for major in [Some(13), None] {
        assert_eq!(
            recovery_binary(Some(&resources), major),
            Err(OS_UNAVAILABLE)
        );
        let owner = Owner::open_with_major(&fixture, Some(&resources), major).unwrap();
        assert!(!owner.status().available);
        assert_eq!(owner.status().reason, OS_UNAVAILABLE);
        assert!(owner
            .start(Start {
                selection_id: None,
                resume_id: None,
                url: "http://127.0.0.1:1/not-requested".into(),
                acknowledge_copy: true,
                old_application_stopped: true
            })
            .is_err());
        assert!(
            owner.worker.lock().unwrap().is_none(),
            "no worker or aria2 spawn"
        );
        assert!(owner.state.lock().unwrap().active.is_none());
        assert!(owner.status().rows.is_empty());
    }
    assert_eq!(parse_macos_major("13.6.1\n"), Some(13));
    assert_eq!(parse_macos_major("14.8.5\n"), Some(14));
    for bad in ["", "14", "14.x", "14.0;echo", "14.0\n13.0", "14.0.0.1"] {
        assert_eq!(parse_macos_major(bad), None);
    }
    // Remove only the unique test-owned leaf, never a caller-supplied path.
    assert!(
        fixture.is_absolute()
            && fixture
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("biodl-round59-")
    );
    fs::remove_dir_all(&fixture).unwrap();
}

#[test]
fn wrong_source_and_invalid_control_are_rejected() {
    let g:Guard=serde_json::from_value(serde_json::json!({"version":1,"engine":"aria2","sourceKey":digest(b"http://127.0.0.1:1234/synthetic"),"completed":false,"size":4194304,"identity":{"etag":"\"test\"","modified":null},"samples":{}})).unwrap();
    assert!(source(&g, "http://127.0.0.1:1234/synthetic").is_ok());
    assert!(source(&g, "http://127.0.0.1:1234/wrong").is_err());
    assert!(checkpoint(&[0; 50], g.size).is_err());
}
#[test]
#[ignore = "explicit localhost synthetic acceptance, run once with BIODL_ARIA2_EVIDENCE"]
fn localhost_original_aria2_copy_resume_full_hash() {
    let root = PathBuf::from(std::env::var_os("BIODL_ARIA2_EVIDENCE").expect("explicit test leaf"));
    let reuse = root.exists();
    if !reuse {
        fs::create_dir(&root).unwrap();
    }
    let old = root.join("oldcopy");
    let target = root.join("recovered");
    if !reuse {
        fs::create_dir(&old).unwrap();
        fs::create_dir(&target).unwrap();
    }
    #[cfg(windows)]
    let resources = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources");
    #[cfg(not(windows))]
    let resources = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources");
    let binary = recovery_binary(Some(&resources), system_macos_major()).unwrap();
    assert!(Owner::valid_binary(&binary));
    let payload: Arc<Vec<u8>> = Arc::new(
        (0..8 * 1024 * 1024)
            .map(|n| ((n * 31 + n / 1009) % 251) as u8)
            .collect(),
    );
    let bind_port = if reuse {
        let g = read_guard(&old.join("synthetic.bin.biodl.json")).unwrap();
        (1..=65535)
            .find(|p| digest(format!("http://127.0.0.1:{p}/synthetic").as_bytes()) == g.source_key)
            .unwrap()
    } else {
        0
    };
    let listener = TcpListener::bind(("127.0.0.1", bind_port)).unwrap();
    listener.set_nonblocking(true).unwrap();
    let port = listener.local_addr().unwrap().port();
    let url = format!("http://127.0.0.1:{port}/synthetic");
    let stop = Arc::new(AtomicBool::new(false));
    let stop2 = stop.clone();
    let bytes = payload.clone();
    let ranges = Arc::new(Mutex::new(Vec::<String>::new()));
    let logged = ranges.clone();
    let log = Arc::new(Mutex::new(
        File::create(root.join("source-requests.jsonl")).unwrap(),
    ));
    let log2 = log.clone();
    let server = std::thread::spawn(move || {
        let mut workers = vec![];
        let mut seq = 0u64;
        while !stop2.load(Ordering::SeqCst) {
            match listener.accept() {
                Ok((mut socket, _)) => {
                    seq += 1;
                    let id = seq;
                    let bytes = bytes.clone();
                    let logged = logged.clone();
                    let log = log2.clone();
                    fixture_log(&log, serde_json::json!({"id":id,"stage":"accepted"}));
                    workers.push(std::thread::spawn(move || {
                        let mut sent = 0usize;
                        let result = (|| -> std::io::Result<()> {
                            socket.set_nonblocking(false)?;
                            socket.set_read_timeout(Some(Duration::from_secs(3)))?;
                            socket.set_write_timeout(Some(Duration::from_secs(3)))?;
                            let mut h=Vec::new(); let mut one=[0];
                            while !h.ends_with(b"\r\n\r\n") {
                                socket.read_exact(&mut one)?; h.push(one[0]);
                                if h.len()>16384 { return Err(std::io::ErrorKind::InvalidData.into()); }
                            }
                            let text=std::str::from_utf8(&h).map_err(|_|std::io::ErrorKind::InvalidData)?;
                            let range=text.lines().find_map(|l|l.split_once(':').filter(|(k,_)|k.eq_ignore_ascii_case("range")).map(|(_,v)|v.trim()));
                            let (mut a,mut b)=(0usize,bytes.len()-1);
                            if let Some(r)=range {
                                let (x,y)=r.strip_prefix("bytes=").and_then(|r|r.split_once('-')).ok_or(std::io::ErrorKind::InvalidData)?;
                                a=x.parse().map_err(|_|std::io::ErrorKind::InvalidData)?;
                                if !y.is_empty() { b=y.parse().map_err(|_|std::io::ErrorKind::InvalidData)?; }
                                if a>b || b>=bytes.len() { return Err(std::io::ErrorKind::InvalidData.into()); }
                                logged.lock().unwrap().push(format!("bytes={a}-{b}"));
                            }
                            let if_range=text.lines().find_map(|l|l.split_once(':').filter(|(k,_)|k.eq_ignore_ascii_case("if-range")).map(|(_,v)|v.trim()));
                            let strong_match=if_range==Some("\"synthetic-v1\"");
                            let code=if range.is_some(){206}else{200};
                            fixture_log(&log,serde_json::json!({"id":id,"stage":"headers","start":a,"end":b,"status":code,"ifRangePresent":if_range.is_some(),"strongMatch":strong_match}));
                            write!(socket,"HTTP/1.1 {code} OK\r\nETag: \"synthetic-v1\"\r\nContent-Length: {}\r\nContent-Range: bytes {a}-{b}/{}\r\nAccept-Ranges: bytes\r\nConnection: close\r\n\r\n",b-a+1,bytes.len())?;
                            for chunk in bytes[a..=b].chunks(65536) {
                                socket.write_all(chunk)?; sent+=chunk.len();
                                std::thread::sleep(Duration::from_millis(8));
                            }
                            Ok(())
                        })();
                        fixture_log(&log,serde_json::json!({"id":id,"stage":"finished","sent":sent,"errorKind":result.err().map(|e|format!("{:?}",e.kind()))}));
                    }));
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(5))
                }
                Err(e) => {
                    fixture_log(
                        &log2,
                        serde_json::json!({"stage":"accept-error","errorKind":format!("{:?}",e.kind())}),
                    );
                    break;
                }
            }
        }
        let joined = workers
            .into_iter()
            .map(|w| w.join().is_ok())
            .collect::<Vec<_>>();
        fixture_log(
            &log2,
            serde_json::json!({"stage":"server-joined","workers":joined}),
        );
        assert!(joined.iter().all(|v| *v));
    });
    let mut server = FixtureServer {
        stop,
        thread: Some(server),
    };
    let data = old.join("synthetic.bin");
    // Generate a real aria2 control file, then interrupt only this owned process.
    if !reuse {
        let mut command = Command::new(&binary);
        #[cfg(windows)]
        windows_backend::configure(&mut command, &binary).unwrap();
        let mut child = OwnedChild(
            command
                .args([
                    "--no-conf=true",
                    "--no-netrc=true",
                    "--all-proxy=",
                    "--http-proxy=",
                    "--https-proxy=",
                    "--max-download-limit=1M",
                    "--split=1",
                    "--max-connection-per-server=1",
                    "--auto-save-interval=1",
                    "--file-allocation=none",
                    "--dir",
                ])
                .arg(&old)
                .arg("--out=synthetic.bin")
                .arg(&url)
                .stdout(Stdio::null())
                .stderr(Stdio::from(
                    File::create(root.join("old-aria2.stderr.log")).unwrap(),
                ))
                .spawn()
                .unwrap(),
        );
        let deadline = std::time::Instant::now() + Duration::from_secs(15);
        loop {
            if let Ok(c) = small(&side(&data, ".aria2")) {
                if checkpoint(&c, payload.len() as u64).is_ok_and(|(n, _)| n >= 1048576) {
                    break;
                }
            }
            assert!(
                child.0.try_wait().unwrap().is_none(),
                "old aria2 exited; inspect owned stderr"
            );
            assert!(std::time::Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(50));
        }
        child.0.kill().unwrap();
        child.0.wait().unwrap();
    }
    let control = small(&side(&data, ".aria2")).unwrap();
    let (done, complete) = checkpoint(&control, payload.len() as u64).unwrap();
    assert!(done > 0 && done < payload.len() as u64);
    let (start, end) = complete[0];
    let len = (end - start).min(4096);
    let mut samples = serde_json::Map::new();
    samples.insert(start.to_string(),serde_json::json!({"length":len,"sha256":digest(&payload[start as usize..(start+len) as usize])}));
    let guard = serde_json::json!({"version":1,"engine":"aria2","sourceKey":digest(url.as_bytes()),"completed":false,"size":payload.len(),"identity":{"etag":"\"synthetic-v1\"","modified":null},"samples":samples});
    if !reuse {
        fs::write(
            side(&data, ".biodl.json"),
            serde_json::to_vec(&guard).unwrap(),
        )
        .unwrap();
    }
    #[cfg(windows)]
    let original_stamps = [
        data.clone(),
        side(&data, ".aria2"),
        side(&data, ".biodl.json"),
    ]
    .map(|p| (p.clone(), stamp(&open_regular(&p).unwrap()).unwrap()));
    let original = [
        data.clone(),
        side(&data, ".aria2"),
        side(&data, ".biodl.json"),
    ]
    .map(|p| (p.clone(), small_binary_hash(&p).unwrap()));
    let before = original.iter().map(|(p,h)| serde_json::json!({"name":p.file_name(),"sha256":h,"stamp":format!("{:?}",stamp(&open_regular(p).unwrap()).unwrap())})).collect::<Vec<_>>();
    fs::write(
        root.join("source-before.json"),
        serde_json::to_vec_pretty(&before).unwrap(),
    )
    .unwrap();
    let owner = Owner::open(&root, Some(&resources)).unwrap();
    let cleanup = FixtureOwner(owner.clone());
    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        assert!(owner.status().available, "normal owner resource gate");
        let selection = inspect(&side(&data, ".biodl.json"), &target).unwrap();
        let id = selection.id.clone();
        owner.state.lock().unwrap().selection = Some(selection);
        let request = |url: String| Start {
            selection_id: Some(id.clone()),
            resume_id: None,
            url,
            acknowledge_copy: true,
            old_application_stopped: true,
        };
        assert!(owner
            .start(request(format!("http://127.0.0.1:{port}/wrong")))
            .is_err());
        // Failed validation consumes the preview; a fresh explicit selection is required.
        let mut selection = inspect(&side(&data, ".biodl.json"), &target).unwrap();
        selection.id = id.clone();
        owner.state.lock().unwrap().selection = Some(selection);
        let task = owner.start(request(url.clone())).unwrap();
        #[cfg(windows)]
        {
            let deadline = std::time::Instant::now() + Duration::from_secs(45);
            loop {
                let status = owner.status();
                let row = status.rows.iter().find(|r| r.id == task).unwrap();
                let transfer_requested = ranges.lock().unwrap().iter().any(|r| {
                    r.strip_prefix("bytes=")
                        .and_then(|r| r.split_once('-'))
                        .is_some_and(|(a, b)| {
                            a.parse::<u64>().unwrap_or(0) > 0
                                && b.parse::<u64>()
                                    .unwrap_or(0)
                                    .saturating_sub(a.parse::<u64>().unwrap_or(0))
                                    > 4096
                        })
                });
                if row.state == "running"
                    && side(&row.destination, ".aria2").exists()
                    && transfer_requested
                {
                    break;
                }
                assert!(
                    !["failed", "completed"].contains(&row.state.as_str()),
                    "{}",
                    row.message
                );
                assert!(std::time::Instant::now() < deadline, "running timeout");
                std::thread::sleep(Duration::from_millis(10));
            }
            owner.cancel(&task).unwrap();
            owner.shutdown();
            assert!(!owner.status().active);
            assert!(owner.runtime.lock().unwrap().is_none());
            for (p, h) in &original {
                assert_eq!(small_binary_hash(p).unwrap(), *h);
            }
            let resumed = owner
                .start(Start {
                    selection_id: None,
                    resume_id: Some(task.clone()),
                    url,
                    acknowledge_copy: true,
                    old_application_stopped: true,
                })
                .unwrap();
            assert_eq!(resumed, task);
        }
        if let Some(w) = owner.worker.lock().unwrap().take() {
            w.join().unwrap();
        }
        let status = owner.status();
        let row = status.rows.iter().find(|r| r.id == task).unwrap();
        (row.clone(), small_binary_hash(&row.destination))
    }));
    drop(cleanup); // joins owner and reaps child before any final assertion
    let server_joined = server.finish();
    let after=original.iter().map(|(p,h)| {
        let now=open_regular(p).and_then(|f|stamp(&f)).ok();
        let hash=small_binary_hash(p);
        #[cfg(windows)]
        let stamp_matches=original_stamps.iter().find(|(q,_)|q==p).is_some_and(|(_,b)|now.as_ref()==Some(b));
        #[cfg(not(windows))]
        let stamp_matches=true;
        serde_json::json!({"name":p.file_name(),"sha256":hash,"stamp":format!("{:?}",now),"hashMatches":hash.as_ref()==Some(h),"stampMatches":stamp_matches})
    }).collect::<Vec<_>>();
    let unchanged = after
        .iter()
        .all(|v| v["hashMatches"] == true && v["stampMatches"] == true);
    let no_runtime = !fs::read_dir(&owner.root).unwrap().any(|e| {
        e.unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with("runtime-")
    });
    let status = owner.status();
    fs::write(root.join("result.json"),serde_json::to_vec_pretty(&serde_json::json!({"outcomeReturned":outcome.is_ok(),"serverJoined":server_joined,"originalsUnchanged":unchanged,"originals":after,"noRuntime":no_runtime,"ownerInactive":!status.active,"rows":status.rows,"oracleSha256":digest(&payload),"ranges":ranges.lock().unwrap().clone()})).unwrap()).unwrap();
    assert!(server_joined && unchanged && no_runtime && !status.active);
    let (row, actual) = outcome.expect("fixture phase panicked; durable result saved");
    assert_eq!(row.state, "completed", "{}", row.message);
    assert_eq!(actual.as_deref(), Some(digest(&payload).as_str()));
    assert!(!side(&row.destination, ".aria2").exists());
}

fn fixture_log(log: &Mutex<File>, value: serde_json::Value) {
    let mut f = log.lock().unwrap();
    writeln!(f, "{value}").unwrap();
    f.flush().unwrap();
    f.sync_data().unwrap();
}
struct FixtureOwner(Arc<Owner>);
impl Drop for FixtureOwner {
    fn drop(&mut self) {
        self.0.shutdown();
    }
}
struct FixtureServer {
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}
impl FixtureServer {
    fn finish(&mut self) -> bool {
        self.stop.store(true, Ordering::SeqCst);
        self.thread.take().is_none_or(|t| t.join().is_ok())
    }
}
impl Drop for FixtureServer {
    fn drop(&mut self) {
        self.finish();
    }
}
