//! Windows-only, test-only single startup diagnostic; not runtime configuration API.
use super::*;
use std::io;
use std::sync::atomic::{AtomicBool, Ordering};
static ENABLED: AtomicBool = AtomicBool::new(false);
pub(crate) fn round60_enabled() -> bool { ENABLED.load(Ordering::SeqCst) }
pub(crate) fn round60_config(port: u16, controller: u16, secret: &str) -> io::Result<Vec<u8>> {
    let refused = TcpListener::bind("127.0.0.1:0")?;
    let sink = refused.local_addr()?.port();
    drop(refused);
    // No listener at sampling time; a race can only reach another loopback listener.
    if TcpStream::connect_timeout(&([127,0,0,1],sink).into(), Duration::from_millis(100)).is_ok() {
        return Err(io::Error::other("diagnostic sink unexpectedly listening"));
    }
    let value = serde_json::json!({
        "port":port,"socks-port":0,"mixed-port":0,"redir-port":0,"tproxy-port":0,
        "allow-lan":false,"bind-address":"127.0.0.1","mode":"rule","log-level":"info","ipv6":false,
        "external-controller":format!("127.0.0.1:{controller}"),"secret":secret,
        "external-controller-tls":"","external-controller-unix":"","external-controller-pipe":"",
        "authentication":[format!("fixture:{secret}")],"skip-auth-prefixes":[],
        "external-ui":"","external-ui-name":"","external-ui-url":format!("http://127.0.0.1:{sink}/ui"),
        "geodata-mode":false,"geo-auto-update":false,
        "geox-url":{"geoip":format!("http://127.0.0.1:{sink}/geoip"),"geosite":format!("http://127.0.0.1:{sink}/geosite"),"mmdb":format!("http://127.0.0.1:{sink}/mmdb"),"asn":format!("http://127.0.0.1:{sink}/asn")},
        "dns":{"enable":false,"listen":"","nameserver":[],"default-nameserver":[format!("tcp://127.0.0.1:{sink}")],"fallback":[],"fallback-filter":{"geoip":false,"geosite":[]},"fake-ip-filter":[],"nameserver-policy":{},"use-hosts":false,"use-system-hosts":false},
        "tun":{"enable":false,"auto-route":false,"auto-detect-interface":false,"dns-hijack":[]},
        "sniffer":{"enable":false},"ntp":{"enable":false,"write-to-system":false,"server":"127.0.0.1","port":sink},
        "profile":{"store-selected":false,"store-fake-ip":false},"find-process-mode":"off",
        "proxies":[],"proxy-groups":[],"proxy-providers":{},"rule-providers":{},"listeners":[],"tunnels":[],
        "rules":["IP-CIDR,127.0.0.0/8,DIRECT,no-resolve","MATCH,REJECT"]
    });
    Ok(serde_json::to_vec(&value)?)
}
fn drain<R: Read + Send + 'static>(mut r: R, controller: u16) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        let mut line = Vec::new(); let mut buf=[0u8;1024];
        loop { match r.read(&mut buf) {
            Ok(0)|Err(_) => break,
            Ok(n) => for &b in &buf[..n] {
                if b == b'\n' {
                    let s=String::from_utf8_lossy(&line);
                    for (needle,category) in [("Start initial configuration","init_begin"),("Initial configuration complete","init_complete"),("Geodata Loader mode","geo_loader"),("Geosite Matcher implementation","geo_matcher"),("RESTful API listening at:","controller_bind"),("External controller listen error:","controller_bind_error"),("Parse config error:","config_parse_error"),("Can't find MMDB","mmdb_missing"),("Can't find Geo","geodata_missing"),("can't download","geodata_download_error"),("Sniffer is closed","sniffer_disabled"),("Start initial compatible provider","compatible_provider"),("HTTP proxy listening at:","proxy_bind")] {
                        if s.contains(needle) { eprintln!("round60 log={category} loopback_controller_match={}",s.contains(&format!("127.0.0.1:{controller}"))); }
                    }
                    if s.contains("level=error") || s.contains("level=fatal") {
                        let kind= if s.contains("bind:") {"bind"} else if s.contains("refused") {"connection_refused"} else if s.contains("denied") {"access_denied"} else if s.contains("timeout") {"timeout"} else if s.contains("config") {"configuration"} else {"other_error"};
                        eprintln!("round60 error_category={kind}");
                    }
                    line.clear();
                } else if line.len()<4096 { line.push(b); }
            }
        }}
    })
}
pub(crate) fn round60_readiness(owner: &mut ProcessOwner, controller: u16, secret: &str) -> io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    type H = *mut std::ffi::c_void;
    #[link(name="kernel32")]
    extern "system" {
        fn GetCurrentProcess()->H;
        fn DuplicateHandle(a:H,b:H,c:H,d:*mut H,e:u32,f:i32,g:u32)->i32;
        fn WaitForSingleObject(h:H,ms:u32)->u32;
        fn TerminateProcess(h:H,code:u32)->i32;
        fn CloseHandle(h:H)->i32;
    }
    let begin=std::time::Instant::now();
    let child=owner.child.as_mut().unwrap();
    eprintln!("round60 owned_pid={}",child.id());
    let mut copy: H=std::ptr::null_mut();
    if unsafe { DuplicateHandle(GetCurrentProcess(), child.as_raw_handle(),GetCurrentProcess(), &mut copy,0,0,2) } ==0 { return Err(io::Error::last_os_error()); }
    let handle=copy as usize;
    // Independent kernel wait on the exact duplicated owned child handle, never PID lookup.
    let supervisor=std::thread::spawn(move || {
        let h=handle as H;
        let wait=unsafe {WaitForSingleObject(h,15000)};
        if wait != 0 {
            let killed=unsafe {TerminateProcess(h,60)};
            let reaped=unsafe {WaitForSingleObject(h,5000)};
            eprintln!("round60 supervisor deadline_or_wait_error={wait} terminate={killed} wait={reaped}");
        }
        unsafe {CloseHandle(h)};
    });
    let out=drain(child.stdout.take().unwrap(),controller);
    let err=drain(child.stderr.take().unwrap(),controller);
    let result=runtime().block_on(async {
        use tokio::io::{AsyncReadExt,AsyncWriteExt};
        async fn req(port:u16, token:Option<&str>) -> io::Result<Vec<u8>> {
            let mut stream=tokio::net::TcpStream::connect(std::net::SocketAddr::from(([127,0,0,1],port))).await?;
            let auth=token.map(|s|format!("Authorization: Bearer {s}\r\n")).unwrap_or_default();
            stream.write_all(format!("GET /configs HTTP/1.0\r\nHost: 127.0.0.1\r\n{auth}Connection: close\r\n\r\n").as_bytes()).await?;
            let mut data=Vec::new();stream.take(32768).read_to_end(&mut data).await?;
            if data.len()==32768 {return Err(io::Error::other("response_limit"));} Ok(data)
        }
        let check=async {
            let mut unauthorized=false;let mut last="not_connected";
            while begin.elapsed()<Duration::from_secs(14) {
                if owner.child.as_mut().unwrap().try_wait()?.is_some() {return Err(io::Error::other("child_exited"));}
                match tokio::time::timeout(Duration::from_millis(300), req(controller,if unauthorized {Some(secret)}else{None})).await {
                    Ok(Ok(data)) => {
                        let split=data.windows(4).position(|w|w==b"\r\n\r\n").unwrap_or(data.len());
                        let head=String::from_utf8_lossy(&data[..split]);
                        let status=head.split_whitespace().nth(1).unwrap_or("0");
                        if !unauthorized && status=="401" { unauthorized=true;eprintln!("round60 no_token_status=401"); }
                        else if unauthorized && status=="200" && split+4<=data.len() {
                            let value:serde_json::Value=serde_json::from_slice(&data[split+4..])?;
                            if value["port"].as_u64()==Some(owner.proxy_port as u64) && owner.child.as_mut().unwrap().try_wait()?.is_none() {
                                eprintln!("round60 token_status=200 port_match=true child_alive=true ready=true elapsed_ms={}",begin.elapsed().as_millis());return Ok(());
                            } last="port_mismatch";
                        } else {last="http_status";}
                    },
                    Ok(Err(e))=> {last="socket_error";eprintln!("round60 socket_error_kind={:?} os_code={:?}",e.kind(),e.raw_os_error());},
                    Err(_)=> {last="request_timeout";}
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            Err(io::Error::other(format!("readiness_deadline last={last} unauthorized={unauthorized}")))
        };
        tokio::time::timeout(Duration::from_secs(15),check).await.unwrap_or_else(|_|Err(io::Error::other("async_deadline")))
    });
    let c=owner.child.as_mut().unwrap();
    if c.try_wait()?.is_none() {c.kill()?;}
    let status=c.wait()?;
    supervisor.join().map_err(|_|io::Error::other("supervisor_panic"))?;
    out.join().map_err(|_|io::Error::other("stdout_drain_panic"))?;
    err.join().map_err(|_|io::Error::other("stderr_drain_panic"))?;
    eprintln!("round60 cleanup child_waited=true exit={status} elapsed_ms={}",begin.elapsed().as_millis());
    result
}
#[test]
fn round60_windows_controller_startup() {
    ENABLED.store(true,Ordering::SeqCst);
    let root=Root::new();
    let result=ProcessOwner::start_synthetic(fixture(),&root.0.path,None);
    ENABLED.store(false,Ordering::SeqCst);
    match result {
        Ok(mut owner)=> {eprintln!("round60 host_spawn_diagnostic=pass (test-only config/readiness; child already reaped)");assert!(matches!(owner.stop(),CleanupOutcome::Complete));},
        Err(e)=>panic!("round60 host_spawn_diagnostic failed: {e}")
    }
}
