use super::*;
use std::{
    net::TcpListener,
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
    thread,
};

struct TestDir(PathBuf);
impl TestDir {
    fn new() -> Self {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!("repair-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
}
impl Drop for TestDir {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}
fn gzip(bytes: &[u8]) -> Vec<u8> {
    use flate2::{write::GzEncoder, Compression};
    let mut out = GzEncoder::new(Vec::new(), Compression::fast());
    out.write_all(bytes).unwrap();
    out.finish().unwrap()
}
#[test]
fn gzip_members_healthy_crc_trailer_eof_no_network() {
    let dir = TestDir::new();
    let path = dir.0.join("test.FQ.GZ");
    let mut bytes = gzip(b"first");
    bytes.extend(gzip(b"second"));
    let input = || Input {
        path: path.clone(),
        url: None,
        proxy_url: None,
        size: None,
        md5: None,
        tag_hash: None,
    };
    let owner = Owner::default();
    fs::write(&path, &bytes).unwrap();
    run(input(), &owner).unwrap();
    assert!(owner.0.lock().unwrap().output.is_none());
    let i = bytes.len() - 8;
    bytes[i] ^= 1;
    fs::write(&path, &bytes).unwrap();
    assert!(run(input(), &owner).unwrap_err().contains("CRC"));
    bytes.truncate(i);
    fs::write(&path, &bytes).unwrap();
    assert!(run(input(), &owner).unwrap_err().contains("尾部"));
    assert_eq!(owner.0.lock().unwrap().fetched, 0);
    assert_eq!(fs::read_dir(&dir.0).unwrap().count(), 1);
}
struct Server {
    url: String,
    stop: Arc<AtomicBool>,
    handle: Option<thread::JoinHandle<()>>,
    requests: Arc<Mutex<Vec<(u64, u64)>>>,
}
impl Server {
    fn new(bytes: Vec<u8>, mode: &'static str) -> Self {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let st = stop.clone();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let req = requests.clone();
        let h = thread::spawn(move || {
            for stream in l.incoming() {
                let mut s = stream.unwrap();
                if st.load(Ordering::SeqCst) {
                    break;
                }
                s.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
                let mut hdr = Vec::new();
                let mut rd = BufReader::new(&s);
                loop {
                    let mut line = String::new();
                    if rd.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                        break;
                    }
                    hdr.push(line.trim().to_ascii_lowercase());
                }
                let Some((a, b)) = hdr
                    .iter()
                    .find_map(|l| l.strip_prefix("range: bytes="))
                    .and_then(|v| v.split_once('-'))
                else {
                    write!(s,"HTTP/1.1 200 OK\r\nETag: \"v1\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",bytes.len()).unwrap();
                    if hdr.first().is_some_and(|v| v.starts_with("get ")) {
                        let _ = s.write_all(&bytes);
                    }
                    continue;
                };
                let (a, b) = (a.parse::<usize>().unwrap(), b.parse::<usize>().unwrap());
                req.lock().unwrap().push((a as u64, b as u64));
                let conditional = hdr.iter().any(|l| l == "if-range: \"v1\"");
                assert!(conditional || (a, b) == (0, 0));
                let tag = if mode == "weak" {
                    "W/\"v1\""
                } else if mode == "changed" && conditional {
                    "\"v2\""
                } else {
                    "\"v1\""
                };
                let code = if mode == "200" {
                    "200 OK"
                } else {
                    "206 Partial Content"
                };
                let total = bytes.len() + usize::from(mode == "total");
                let len = b - a + 1;
                let start = a + usize::from(mode == "range");
                write!(s,"HTTP/1.1 {code}\r\nETag: {tag}\r\nContent-Range: bytes {start}-{b}/{total}\r\nContent-Length: {len}\r\nConnection: close\r\n\r\n").unwrap();
                let _ = s.write_all(&bytes[a..=b]);
            }
        });
        Self {
            url: format!("http://{addr}/data.fastq.gz"),
            stop,
            handle: Some(h),
            requests,
        }
    }
}
impl Drop for Server {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let addr = reqwest::Url::parse(&self.url)
            .unwrap()
            .socket_addrs(|| None)
            .unwrap()[0];
        let _ = std::net::TcpStream::connect(addr);
        self.handle.take().unwrap().join().unwrap();
    }
}
#[test]
fn range_refuses_wrong_status_extent_weak_changed_validator() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let client = Client::builder().no_proxy().build().unwrap();
    for m in ["weak", "changed", "200", "total", "range"] {
        let s = Server::new(vec![0; 16], m);
        assert!(
            rt.block_on(range(&client, &s.url, 0, 0, 16, Some("\"v1\"")))
                .is_err(),
            "{m}"
        );
    }
}
fn sha(path: &Path) -> String {
    format!("{:x}", Sha256::digest(fs::read(path).unwrap()))
}
#[test]
#[ignore = "set BIODL_REPAIR_FIXTURE to generated cross-product fixture"]
fn shared_four_member_real_transfer() {
    use crate::transfers::{NetworkMode, SubmitRequest};
    let dir = TestDir::new();
    let src = PathBuf::from(std::env::var_os("BIODL_REPAIR_FIXTURE").unwrap());
    let source = fs::read(src.join("origin.fastq.gz")).unwrap();
    let server = Server::new(source, "good");
    let profile = dir.0.join("profile");
    let service = TransferService::open(&profile, Arc::new(|_| {})).unwrap();
    let snapshot = service
        .submit(vec![SubmitRequest {
            url: server.url.clone(),
            directory: dir.0.clone(),
            folder: None,
            name: "data.fastq.gz".into(),
            size: Some(26642112),
            md5: Some("1493fa4d49ccb5020b5605d58c8b379b".into()),
            network_mode: NetworkMode::Direct,
            billing_exempt: false,
        }])
        .unwrap()
        .remove(0);
    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    while service.snapshot(&snapshot.key).unwrap().state != "completed" {
        assert!(std::time::Instant::now() < deadline);
        thread::sleep(Duration::from_millis(10));
    }
    let input = service.repair_input(&snapshot.key).unwrap();
    assert_eq!(input.tag_hash, digest_tag("\"v1\""));
    let path = input.path.clone();
    fs::copy(src.join("broken.fastq.gz"), &path).unwrap();
    let before = sha(&path);
    let owner = Owner::default();
    run(input, &owner).unwrap();
    let report = owner.0.lock().unwrap();
    assert!(report.verified_md5);
    assert_eq!(report.patched, 1);
    assert_eq!(report.fetched, 1 + BLOCK);
    assert_eq!(
        sha(report.output.as_ref().unwrap()),
        "7c1e1177ce73326202ad95eb4bc36894260677824884df2da22b81369249b343"
    );
    assert_eq!(
        before,
        "5df448273da969dc176d9aa6fa1b55a26b89bdef3fe62d2faddde67c89cd9f6b"
    );
    assert_eq!(sha(&path), before);
    assert_eq!(
        *server.requests.lock().unwrap(),
        vec![(0, 0), (12582912, 16777215)]
    );
    println!("{}", serde_json::to_string(&*report).unwrap());
}
