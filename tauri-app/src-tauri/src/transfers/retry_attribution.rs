//! Host-test attribution only. Invocation is NOT dependency get.send evidence.
use super::*;
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
static ENABLED: AtomicBool = AtomicBool::new(false);
static NEXT: AtomicU64 = AtomicU64::new(1);
static START: OnceLock<Instant> = OnceLock::new();
static EVENTS: Mutex<Vec<(u128, String)>> = Mutex::new(Vec::new());
// Far above this bounded local suite's expected volume; never silently truncate.
const MAX_EVENTS: usize = 100_000;
static DROPPED: AtomicU64 = AtomicU64::new(0);
pub(super) fn id() -> u64 {
    NEXT.fetch_add(1, Ordering::Relaxed)
}
pub(super) fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
pub(super) fn endpoint(raw: &str) -> String {
    match url::Url::parse(raw) {
        Ok(u) => format!(
            "loopback={} port={:?} target_hash={}",
            u.host_str().is_some_and(|h| h == "127.0.0.1" || h == "::1"),
            u.port(),
            hash(u[url::Position::BeforePath..].as_bytes())
        ),
        Err(_) => "invalid_url".into(),
    }
}
pub(super) fn event(message: String) {
    if !ENABLED.load(Ordering::Relaxed) {
        return;
    }
    let time = START.get_or_init(Instant::now).elapsed().as_micros();
    // No I/O, service lock acquisition or formatting while holding capture lock.
    let mut events = lock(&EVENTS);
    if events.len() < MAX_EVENTS {
        events.push((time, message));
    } else {
        DROPPED.fetch_add(1, Ordering::Relaxed);
    }
}
pub(super) fn dump(label: &str) {
    use std::io::Write;
    // Keep history: another concurrent test may fail after this checkpoint.
    let events = lock(&EVENTS).clone();
    let thread = std::thread::current();
    let mut stderr = std::io::stderr().lock();
    let _ = writeln!(
        stderr,
        "ATTRIBUTION checkpoint={label} test={} panicking={} events={} truncated_events={}",
        thread.name().unwrap_or("unnamed"),
        std::thread::panicking(),
        events.len(),
        DROPPED.load(Ordering::Relaxed)
    );
    for (index, (time, message)) in events.iter().enumerate() {
        let _ = writeln!(stderr, "ATTRIBUTION seq={} us={time} {message}", index + 1);
    }
}
pub(super) struct Capture;
impl Capture {
    pub(super) fn start() -> Self {
        START.get_or_init(Instant::now);
        ENABLED.store(true, Ordering::Relaxed);
        event(format!(
            "test={} capture_start",
            std::thread::current().name().unwrap_or("unnamed")
        ));
        Self
    }
}
impl Drop for Capture {
    fn drop(&mut self) {
        dump("capture_drop");
        // Process-lifetime capture: one test finishing must not disable another.
    }
}
pub(super) struct Span(String);
impl Span {
    pub(super) fn new(context: String) -> Self {
        event(format!("{context} begin"));
        Self(context)
    }
}
impl Drop for Span {
    fn drop(&mut self) {
        event(format!(
            "{} end panicking={}",
            self.0,
            std::thread::panicking()
        ));
    }
}
pub(super) fn lease(service: &TransferService, lease: &WorkerLease, stage: &str) {
    let state = lock(&service.state);
    let record = state.records.get(&lease.key);
    event(format!(
        "service={} stage={stage} task={} generation={} attempt={} budget={:?} reservation={:?} {}",
        service.trace_id,
        lease.key.id,
        lease.key.generation,
        lease.attempt,
        record
            .and_then(|r| r.retry.as_ref())
            .map(|r| r.budget.attempts),
        record
            .and_then(|r| r.retry.as_ref())
            .and_then(|r| r.reservation.as_ref())
            .map(|r| &r.reservation_id),
        record.map(|r| endpoint(&r.request.url)).unwrap_or_default()
    ));
}
fn token(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
}
pub(super) fn wire(bytes: &[u8], path: &str, port: u16) -> String {
    let text = String::from_utf8_lossy(bytes);
    let mut lines = text.split("\r\n");
    let fields: Vec<_> = lines.next().unwrap_or("").split(' ').collect();
    let method = fields.first().copied().unwrap_or("");
    let target = fields.get(1).copied().unwrap_or("");
    let version = fields.get(2).copied().unwrap_or("");
    let method_label = match method {
        "GET" | "HEAD" | "POST" | "PUT" | "DELETE" | "OPTIONS" | "CONNECT" | "TRACE" | "PATCH" => {
            method
        }
        _ if token(method) => "other_token",
        _ => "invalid",
    };
    let request_line_valid = fields.len() == 3
        && token(method)
        && !target.is_empty()
        && target.bytes().all(|b| b > 32 && b < 127)
        && matches!(version, "HTTP/1.0" | "HTTP/1.1");
    let mut headers_valid = true;
    let mut host_count = 0;
    let mut host_loopback = false;
    let mut range = "absent".to_owned();
    let mut if_range = "absent";
    for line in lines.take_while(|l| !l.is_empty()) {
        let Some((name, value)) = line.split_once(':') else {
            headers_valid = false;
            continue;
        };
        headers_valid &= token(name) && value.bytes().all(|b| b == b'\t' || (b >= 32 && b != 127));
        let value = value.trim();
        if name.eq_ignore_ascii_case("host") {
            host_count += 1;
            host_loopback = value == format!("127.0.0.1:{port}");
        }
        if name.eq_ignore_ascii_case("range") {
            range = value
                .strip_prefix("bytes=")
                .and_then(|v| v.split_once('-'))
                .and_then(|(a, b)| {
                    let start = if a.is_empty() {
                        None
                    } else {
                        Some(a.parse::<u64>().ok()?)
                    };
                    let end = if b.is_empty() {
                        None
                    } else {
                        Some(b.parse::<u64>().ok()?)
                    };
                    if start.is_none() && end.is_none() {
                        None
                    } else {
                        Some(format!("bytes(start={start:?},end={end:?})"))
                    }
                })
                .unwrap_or_else(|| "invalid".into());
        }
        if name.eq_ignore_ascii_case("if-range") {
            if_range = if value == "\"retry-fixture\"" {
                "present_match"
            } else {
                "present_other"
            };
        }
    }
    format!("complete={} request_line_valid={request_line_valid} headers_valid={headers_valid} http_valid={} method={method_label} method_token={} version={} target_hash={} nonce_match={} range={range} if_range={if_range} host_loopback={host_loopback} host_count={host_count}",
        bytes.ends_with(b"\r\n\r\n"), request_line_valid && headers_valid && bytes.ends_with(b"\r\n\r\n") && (version != "HTTP/1.1" || host_count == 1), token(method), if matches!(version, "HTTP/1.0" | "HTTP/1.1") { version } else { "invalid" }, hash(target.as_bytes()), target == path)
}
pub(super) fn write_result(fixture: &str, hit: usize, stage: &str, result: std::io::Result<()>) {
    event(format!(
        "fixture={fixture} accepted={} write_stage={stage} write_result={:?}",
        hit + 1,
        result.map_err(|e| e.kind())
    ));
}
