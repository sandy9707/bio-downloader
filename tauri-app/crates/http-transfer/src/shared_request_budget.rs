//! Pure logical request permits, not sockets, authorization, receipts or HTTP integration.

use std::net::Ipv4Addr;
use std::sync::{Arc, Mutex, MutexGuard};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BudgetError {
    InvalidLimits,
    InvalidAuthority,
    ResourceLimit,
    ForeignPool,
    Closed,
    Cancelled,
    Consumed,
    IdExhausted,
    Arithmetic,
    Allocation,
    Poisoned,
}
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum HttpScheme {
    Http,
    Https,
}
/// Restricted canonical DNS/IPv4 authority. IPv6 is deliberately unsupported.
/// Rejects noncanonical numeric aliases; callers must supply a trusted canonical authority.
/// Not a full DNS validator/resolver, URL parser or authorization check. No identity formatting traits.
#[derive(PartialEq, Eq)]
pub struct SourceKey {
    scheme: HttpScheme,
    host: [u8; 253],
    len: usize,
    port: u16,
}
impl SourceKey {
    pub fn from_normalized_authority(
        scheme: HttpScheme,
        host: &str,
        port: u16,
    ) -> Result<Self, BudgetError> {
        let invalid = || BudgetError::InvalidAuthority;
        if port == 0 || host.is_empty() || host.len() > 253 {
            return Err(invalid());
        }
        if host.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
            let ip: Ipv4Addr = host.parse().map_err(|_| invalid())?;
            // Parse is strict about leading zeros and exactly four decimal octets.
            if ip.octets().iter().zip(host.split('.')).any(|(n, s)| {
                s.parse::<u8>().ok() != Some(*n) || (s.len() > 1 && s.starts_with('0'))
            }) {
                return Err(invalid());
            }
        } else {
            for label in host.split('.') {
                if label.is_empty()
                    || label.len() > 63
                    || label.starts_with('-')
                    || label.ends_with('-')
                    || !label
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
                {
                    return Err(invalid());
                }
            }
            // Reject numeric final labels, including empty hex `0x` (URL IPv4 zero).
            // Uppercase X is already rejected by the lowercase-only label check above.
            if host.rsplit('.').next().is_some_and(|s| {
                s.bytes().all(|b| b.is_ascii_digit())
                    || s.strip_prefix("0x")
                        .is_some_and(|hex| hex.bytes().all(|b| b.is_ascii_hexdigit()))
            }) {
                return Err(invalid());
            }
        }
        let mut bytes = [0; 253];
        bytes[..host.len()].copy_from_slice(host.as_bytes());
        Ok(Self {
            scheme,
            host: bytes,
            len: host.len(),
            port,
        })
    }
}
pub struct BudgetLimits {
    global: u16,
    source: u16,
    file: u16,
    waiting: usize,
    files: usize,
    sources: usize,
}
impl BudgetLimits {
    pub fn checked(
        global: u64,
        source: u64,
        file: u64,
        max_waiting: u64,
        max_files: u64,
        max_sources: u64,
    ) -> Result<Self, BudgetError> {
        let bad = BudgetError::InvalidLimits;
        let g = u16::try_from(global).map_err(|_| bad)?;
        let s = u16::try_from(source).map_err(|_| bad)?;
        let f = u16::try_from(file).map_err(|_| bad)?;
        if g == 0
            || s == 0
            || f == 0
            || s > g
            || f > s
            || f > 2
            || !(1..=4096).contains(&max_waiting)
            || !(1..=4096).contains(&max_files)
            || !(1..=max_files).contains(&max_sources)
        {
            return Err(bad);
        }
        Ok(Self {
            global: g,
            source: s,
            file: f,
            waiting: usize::try_from(max_waiting).map_err(|_| bad)?,
            files: usize::try_from(max_files).map_err(|_| bad)?,
            sources: usize::try_from(max_sources).map_err(|_| bad)?,
        })
    }
}
#[derive(Clone)]
pub struct RequestBudget {
    inner: Arc<Inner>,
}
#[derive(Clone)]
pub struct FileScope {
    life: Arc<FileLife>,
}
struct FileLife {
    inner: Arc<Inner>,
    id: u64,
}
/// Unique owned ticket; dropping cancels queued or reserved admission.
/// ```compile_fail,E0599
/// use http_transfer::shared_request_budget::PendingRequest;
/// fn bad(p: PendingRequest) { let _ = p.clone(); }
/// ```
pub struct PendingRequest {
    file: FileScope,
    id: Option<u64>,
}
/// Unique logical permit. Keep it until the entire future/body has exited.
/// ```compile_fail,E0599
/// use http_transfer::shared_request_budget::RequestPermit;
/// fn bad(p: RequestPermit) { let _ = p.clone(); }
/// ```
/// ```compile_fail,E0382
/// use http_transfer::shared_request_budget::RequestPermit;
/// fn bad(p: RequestPermit) { p.release(); p.release(); }
/// ```
/// ```compile_fail,E0451
/// use http_transfer::shared_request_budget::{RequestPermit, FileScope};
/// fn bad(file: FileScope) { let _ = RequestPermit { file, id: None }; }
/// ```
pub struct RequestPermit {
    file: FileScope,
    id: Option<u64>,
}
pub enum Take {
    Pending,
    Granted(RequestPermit),
}
#[derive(Debug, PartialEq, Eq)]
pub struct BudgetView {
    pub queued: u16,
    pub reserved: u16,
    pub leased: u16,
    pub global_available: u16,
    pub source_available: u16,
    pub file_available: u16,
}
struct Inner {
    state: Mutex<State>,
}
struct File {
    id: u64,
    source: usize,
    closed: bool,
}
#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    Queued,
    Reserved,
    Leased,
}
struct Entry {
    id: u64,
    file: u64,
    phase: Phase,
}
struct State {
    limits: BudgetLimits,
    sources: Vec<Option<SourceKey>>,
    files: Vec<File>,
    entries: Vec<Entry>,
    ring: Vec<u64>,
    next_file: u64,
    next_request: u64,
    closed: bool,
    failed: Option<BudgetError>,
}
fn reserved_vec<T>(n: usize) -> Result<Vec<T>, BudgetError> {
    let mut v = Vec::new();
    v.try_reserve_exact(n)
        .map_err(|_| BudgetError::Allocation)?;
    Ok(v)
}
impl Inner {
    fn lock(&self) -> Result<MutexGuard<'_, State>, BudgetError> {
        match self.state.lock() {
            Ok(s) => {
                if let Some(e) = s.failed {
                    Err(e)
                } else {
                    Ok(s)
                }
            }
            Err(e) => {
                e.into_inner().failed = Some(BudgetError::Poisoned);
                Err(BudgetError::Poisoned)
            }
        }
    }
    fn cleanup(&self, id: u64, file: bool) {
        if let Ok(mut s) = self.lock() {
            if file {
                s.files.retain(|f| f.id != id);
                s.reclaim_sources();
            } else {
                s.entries.retain(|e| e.id != id);
            }
            s.prune_ring();
            if !s.closed {
                let _ = s.dispatch();
            }
        }
    }
}
impl State {
    fn fail<T>(&mut self, e: BudgetError) -> Result<T, BudgetError> {
        self.failed = Some(e);
        Err(e)
    }
    fn file_index(&self, id: u64) -> Result<usize, BudgetError> {
        self.files
            .iter()
            .position(|f| f.id == id)
            .ok_or(BudgetError::Arithmetic)
    }
    fn usage(&self, id: u64) -> Result<(u16, u16, u16), BudgetError> {
        let source = self.files[self.file_index(id)?].source;
        let (mut g, mut s, mut f) = (0u16, 0u16, 0u16);
        for e in &self.entries {
            if e.phase != Phase::Queued {
                g = g.checked_add(1).ok_or(BudgetError::Arithmetic)?;
                if self.files[self.file_index(e.file)?].source == source {
                    s = s.checked_add(1).ok_or(BudgetError::Arithmetic)?;
                }
                if e.file == id {
                    f = f.checked_add(1).ok_or(BudgetError::Arithmetic)?;
                }
            }
        }
        if g > self.limits.global || s > self.limits.source || f > self.limits.file {
            return Err(BudgetError::Arithmetic);
        }
        Ok((g, s, f))
    }
    fn prune_ring(&mut self) {
        self.ring.retain(|f| {
            self.entries
                .iter()
                .any(|e| e.file == *f && e.phase == Phase::Queued)
        });
    }
    fn reclaim_sources(&mut self) {
        for (i, s) in self.sources.iter_mut().enumerate() {
            if !self.files.iter().any(|f| f.source == i) {
                *s = None;
            }
        }
    }
    fn dispatch(&mut self) -> Result<(), BudgetError> {
        if self.closed {
            return Ok(());
        }
        let result = self.dispatch_checked();
        if let Err(e) = result {
            return self.fail(e);
        }
        result
    }
    fn dispatch_checked(&mut self) -> Result<(), BudgetError> {
        // Frozen sweeps; no recursive events. Every sweep visits each file at most once.
        loop {
            let n = self.ring.len();
            let mut progress = false;
            for _ in 0..n {
                let id = self.ring.remove(0);
                if let Some(index) = self
                    .entries
                    .iter()
                    .position(|e| e.file == id && e.phase == Phase::Queued)
                {
                    let (g, s, f) = self.usage(id)?;
                    if g < self.limits.global && s < self.limits.source && f < self.limits.file {
                        // No cached dimensional counters: entries are the authoritative ledger.
                        g.checked_add(1).ok_or(BudgetError::Arithmetic)?;
                        s.checked_add(1).ok_or(BudgetError::Arithmetic)?;
                        f.checked_add(1).ok_or(BudgetError::Arithmetic)?;
                        self.entries[index].phase = Phase::Reserved;
                        progress = true;
                    }
                    if self
                        .entries
                        .iter()
                        .any(|e| e.file == id && e.phase == Phase::Queued)
                    {
                        self.ring.push(id);
                    }
                    if self.entries[index].phase == Phase::Reserved
                        && g.checked_add(1).ok_or(BudgetError::Arithmetic)? >= self.limits.global
                    {
                        return Ok(());
                    }
                }
            }
            if !progress {
                return Ok(());
            }
        }
    }
    fn close_file(&mut self, id: Option<u64>) -> Result<(), BudgetError> {
        if let Some(id) = id {
            let i = self.file_index(id)?;
            self.files[i].closed = true;
        } else {
            self.closed = true;
        }
        self.entries
            .retain(|e| e.phase == Phase::Leased || id.is_some_and(|id| e.file != id));
        self.prune_ring();
        self.dispatch()
    }
}
impl RequestBudget {
    /// Fallible bounded metadata reservation. Arc allocation OOM still aborts per std.
    pub fn new(limits: BudgetLimits) -> Result<Self, BudgetError> {
        let capacity = limits
            .waiting
            .checked_add(usize::from(limits.global))
            .ok_or(BudgetError::Arithmetic)?;
        let sources = reserved_vec(limits.sources)?;
        let files = reserved_vec(limits.files)?;
        let entries = reserved_vec(capacity)?;
        let ring = reserved_vec(limits.files)?;
        Ok(Self {
            inner: Arc::new(Inner {
                state: Mutex::new(State {
                    limits,
                    sources,
                    files,
                    entries,
                    ring,
                    next_file: 0,
                    next_request: 0,
                    closed: false,
                    failed: None,
                }),
            }),
        })
    }
    pub fn register_file(&self, source: SourceKey) -> Result<FileScope, BudgetError> {
        let mut s = self.inner.lock()?;
        if s.closed {
            return Err(BudgetError::Closed);
        }
        if s.files.len() >= s.limits.files {
            return Err(BudgetError::ResourceLimit);
        }
        let id = s.next_file.checked_add(1).ok_or(BudgetError::IdExhausted)?;
        let existing = s.sources.iter().position(|k| k.as_ref() == Some(&source));
        let index = if let Some(i) = existing {
            i
        } else if let Some(i) = s.sources.iter().position(Option::is_none) {
            i
        } else {
            if s.sources.len() >= s.limits.sources {
                return Err(BudgetError::ResourceLimit);
            }
            s.sources.len()
        };
        // Arc allocation cannot return Allocation on stable Rust; abort cannot admit I/O.
        let life = Arc::new(FileLife {
            inner: Arc::clone(&self.inner),
            id,
        });
        if existing.is_none() {
            if index == s.sources.len() {
                s.sources.push(Some(source));
            } else {
                s.sources[index] = Some(source);
            }
        }
        s.files.push(File {
            id,
            source: index,
            closed: false,
        });
        s.next_file = id;
        drop(s);
        Ok(FileScope { life })
    }
    fn same(&self, file: &FileScope) -> Result<(), BudgetError> {
        if Arc::ptr_eq(&self.inner, &file.life.inner) {
            Ok(())
        } else {
            Err(BudgetError::ForeignPool)
        }
    }
    pub fn enqueue(&self, file: &FileScope) -> Result<PendingRequest, BudgetError> {
        self.same(file)?;
        let owned = file.clone();
        let mut s = self.inner.lock()?;
        if s.closed || s.files[s.file_index(file.life.id)?].closed {
            return Err(BudgetError::Closed);
        }
        if s.entries
            .iter()
            .filter(|e| e.phase != Phase::Leased)
            .count()
            >= s.limits.waiting
            || s.entries
                .iter()
                .filter(|e| e.file == file.life.id && e.phase != Phase::Leased)
                .count()
                >= 2
        {
            return Err(BudgetError::ResourceLimit);
        }
        let id = s
            .next_request
            .checked_add(1)
            .ok_or(BudgetError::IdExhausted)?;
        s.entries.push(Entry {
            id,
            file: file.life.id,
            phase: Phase::Queued,
        });
        s.next_request = id;
        if !s.ring.contains(&file.life.id) {
            s.ring.push(file.life.id);
        }
        let result = s.dispatch();
        drop(s);
        let ticket = PendingRequest {
            file: owned,
            id: Some(id),
        };
        result?;
        Ok(ticket)
    }
    pub fn snapshot(&self, file: &FileScope) -> Result<BudgetView, BudgetError> {
        self.same(file)?;
        let mut s = self.inner.lock()?;
        let (g, src, f) = match s.usage(file.life.id) {
            Ok(v) => v,
            Err(e) => return s.fail(e),
        };
        let count = |p| {
            u16::try_from(s.entries.iter().filter(|e| e.phase == p).count())
                .map_err(|_| BudgetError::Arithmetic)
        };
        Ok(BudgetView {
            queued: count(Phase::Queued)?,
            reserved: count(Phase::Reserved)?,
            leased: count(Phase::Leased)?,
            global_available: s
                .limits
                .global
                .checked_sub(g)
                .ok_or(BudgetError::Arithmetic)?,
            source_available: s
                .limits
                .source
                .checked_sub(src)
                .ok_or(BudgetError::Arithmetic)?,
            file_available: s
                .limits
                .file
                .checked_sub(f)
                .ok_or(BudgetError::Arithmetic)?,
        })
    }
    pub fn close(&self) -> Result<(), BudgetError> {
        self.inner.lock()?.close_file(None)
    }
}
impl FileScope {
    pub fn close(&self) -> Result<(), BudgetError> {
        self.life.inner.lock()?.close_file(Some(self.life.id))
    }
}
impl Drop for FileLife {
    fn drop(&mut self) {
        self.inner.cleanup(self.id, true);
    }
}
impl PendingRequest {
    pub fn try_take(&mut self) -> Result<Take, BudgetError> {
        let id = self.id.ok_or(BudgetError::Consumed)?;
        let owned = self.file.clone();
        let mut s = self.file.life.inner.lock()?;
        let Some(e) = s.entries.iter_mut().find(|e| e.id == id) else {
            return Err(BudgetError::Cancelled);
        };
        match e.phase {
            Phase::Queued => Ok(Take::Pending),
            Phase::Reserved => {
                e.phase = Phase::Leased;
                self.id.take();
                drop(s);
                Ok(Take::Granted(RequestPermit {
                    file: owned,
                    id: Some(id),
                }))
            }
            Phase::Leased => s.fail(BudgetError::Arithmetic),
        }
    }
    pub fn cancel(self) {}
}
impl Drop for PendingRequest {
    fn drop(&mut self) {
        if let Some(id) = self.id.take() {
            self.file.life.inner.cleanup(id, false);
        }
    }
}
impl RequestPermit {
    pub fn release(self) {}
}
impl Drop for RequestPermit {
    fn drop(&mut self) {
        if let Some(id) = self.id.take() {
            self.file.life.inner.cleanup(id, false);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn pool(g: u64, s: u64, f: u64) -> RequestBudget {
        RequestBudget::new(BudgetLimits::checked(g, s, f, 4096, 4096, 4096).unwrap()).unwrap()
    }
    fn file(p: &RequestBudget, host: &str) -> FileScope {
        p.register_file(SourceKey::from_normalized_authority(HttpScheme::Https, host, 443).unwrap())
            .unwrap()
    }
    fn take(t: &mut PendingRequest) -> RequestPermit {
        match t.try_take().unwrap() {
            Take::Granted(p) => p,
            Take::Pending => panic!("expected reserved"),
        }
    }
    fn check(p: &RequestBudget, f: &FileScope, q: u16, r: u16, l: u16) {
        let v = p.snapshot(f).unwrap();
        assert_eq!((v.queued, v.reserved, v.leased), (q, r, l));
    }
    #[test]
    fn b2_shared_three_dimensions() {
        let p = pool(3, 2, 2);
        let a = file(&p, "a.test");
        let b = file(&p, "a.test");
        let c = file(&p, "b.test");
        let other = pool(3, 2, 2);
        assert!(matches!(other.enqueue(&a), Err(BudgetError::ForeignPool)));
        assert!(matches!(other.snapshot(&a), Err(BudgetError::ForeignPool)));
        let before = p.snapshot(&a).unwrap();
        assert_eq!(before.global_available, 3);
        assert_eq!(p.clone().snapshot(&a).unwrap(), before);
        let mut a1 = p.clone().enqueue(&a).unwrap();
        let a2 = p.enqueue(&a.clone()).unwrap();
        let b1 = p.enqueue(&b).unwrap();
        let c1 = p.enqueue(&c).unwrap();
        let c2 = p.enqueue(&c).unwrap();
        check(&p, &a, 2, 3, 0);
        assert_eq!(p.snapshot(&a).unwrap().file_available, 0);
        assert_eq!(p.snapshot(&b).unwrap().source_available, 0);
        let lease = take(&mut a1);
        check(&p, &a, 2, 2, 1);
        drop((lease, a2, b1, c1, c2));
        check(&p, &a, 0, 0, 0);
    }
    #[test]
    fn b3_fifo_rotation_and_hol() {
        let p = pool(3, 2, 2);
        let a = file(&p, "a.test");
        let b = file(&p, "a.test");
        let c = file(&p, "c.test");
        let x = p.enqueue(&a).unwrap();
        let y = p.enqueue(&a).unwrap();
        let mut blocked = p.enqueue(&b).unwrap();
        let mut bypass = p.enqueue(&c).unwrap();
        assert!(matches!(blocked.try_take().unwrap(), Take::Pending));
        let z = take(&mut bypass);
        drop((x, y, z, blocked));
        let p = pool(1, 1, 1);
        let a = file(&p, "a.test");
        let b = file(&p, "b.test");
        let c = file(&p, "c.test");
        let mut owner = p.enqueue(&a).unwrap();
        let lease = take(&mut owner);
        let mut a1 = p.enqueue(&a).unwrap();
        let mut a2 = p.enqueue(&a).unwrap();
        let mut b1 = p.enqueue(&b).unwrap();
        let mut c1 = p.enqueue(&c).unwrap();
        drop(lease);
        let one = take(&mut a1);
        assert!(matches!(a2.try_take().unwrap(), Take::Pending));
        drop(one);
        let two = take(&mut b1);
        assert!(matches!(a2.try_take().unwrap(), Take::Pending));
        drop(two);
        let three = take(&mut c1);
        drop(three);
        drop(take(&mut a2));
        check(&p, &a, 0, 0, 0);
    }
    #[test]
    fn b4_queued_reserved_leased_are_not_sends() {
        fn fake_send(_permit: RequestPermit, calls: &mut u16) {
            *calls += 1;
        }
        let p = pool(1, 1, 1);
        let f = file(&p, "a.test");
        let mut a = p.enqueue(&f).unwrap();
        let lease = take(&mut a);
        let mut b = p.enqueue(&f).unwrap();
        let mut calls = 0;
        check(&p, &f, 1, 0, 1);
        drop(lease);
        check(&p, &f, 0, 1, 0);
        assert_eq!(calls, 0);
        let lease = take(&mut b);
        check(&p, &f, 0, 0, 1);
        assert_eq!(calls, 0);
        fake_send(lease, &mut calls);
        assert_eq!(calls, 1);
        check(&p, &f, 0, 0, 0);
    }
    #[test]
    fn b5_raii_and_consumed() {
        let p = pool(1, 1, 1);
        let f = file(&p, "a.test");
        let mut t = p.enqueue(&f).unwrap();
        let lease = take(&mut t);
        assert!(matches!(t.try_take(), Err(BudgetError::Consumed)));
        lease.release();
        check(&p, &f, 0, 0, 0);
        fn early(p: &RequestBudget, f: &FileScope) -> Result<(), ()> {
            let mut t = p.enqueue(f).unwrap();
            let _lease = take(&mut t);
            Err(())
        }
        assert_eq!(early(&p, &f), Err(()));
        check(&p, &f, 0, 0, 0);
        assert!(std::panic::catch_unwind(|| {
            let mut t = p.enqueue(&f).unwrap();
            let _lease = take(&mut t);
            panic!("outside lock");
        })
        .is_err());
        check(&p, &f, 0, 0, 0);
        let reserved = p.enqueue(&f).unwrap();
        let queued = p.enqueue(&f).unwrap();
        drop(queued);
        check(&p, &f, 0, 1, 0);
        drop(reserved);
        check(&p, &f, 0, 0, 0);
    }
    #[test]
    fn b6_cancel_close_orderings() {
        let p = pool(1, 1, 1);
        let f = file(&p, "a.test");
        let g = file(&p, "a.test");
        let mut t = p.enqueue(&f).unwrap();
        let lease = take(&mut t);
        let queued = p.enqueue(&g).unwrap();
        queued.cancel();
        check(&p, &f, 0, 0, 1);
        let mut after = p.enqueue(&g).unwrap();
        g.close().unwrap();
        assert!(matches!(after.try_take(), Err(BudgetError::Cancelled)));
        drop(lease);
        check(&p, &f, 0, 0, 0);
        p.enqueue(&f).unwrap().cancel();
        check(&p, &f, 0, 0, 0);
        let mut t = p.enqueue(&f).unwrap();
        let lease = take(&mut t);
        f.close().unwrap();
        check(&p, &f, 0, 0, 1);
        assert!(matches!(p.enqueue(&f), Err(BudgetError::Closed)));
        p.close().unwrap();
        check(&p, &f, 0, 0, 1);
        drop(lease);
        check(&p, &f, 0, 0, 0);
        assert!(matches!(
            p.register_file(
                SourceKey::from_normalized_authority(HttpScheme::Http, "x.test", 80).unwrap()
            ),
            Err(BudgetError::Closed)
        ));
        let p = pool(1, 1, 1);
        let f = file(&p, "a.test");
        let mut t = p.enqueue(&f).unwrap();
        let lease = take(&mut t);
        let inner = Arc::downgrade(&p.inner);
        drop((p, f, t));
        assert!(inner.upgrade().is_some());
        drop(lease);
        assert!(inner.upgrade().is_none());
    }
    #[test]
    fn b7_poison_and_arithmetic_permanent_close() {
        let p = pool(2, 2, 2);
        let f = file(&p, "a.test");
        let mut t = p.enqueue(&f).unwrap();
        let lease = take(&mut t);
        let ticket = p.enqueue(&f).unwrap();
        assert!(std::panic::catch_unwind(|| {
            let _guard = p.inner.state.lock().unwrap();
            panic!("precommit fault");
        })
        .is_err());
        assert!(matches!(p.enqueue(&f), Err(BudgetError::Poisoned)));
        assert!(std::panic::catch_unwind(|| drop((lease, ticket))).is_ok());
        assert!(matches!(p.close(), Err(BudgetError::Poisoned)));
        assert!(matches!(p.snapshot(&f), Err(BudgetError::Poisoned)));
        let p = pool(1, 1, 1);
        let f = file(&p, "a.test");
        {
            let mut s = p.inner.state.lock().unwrap();
            let _: Result<(), _> = s.fail(BudgetError::Arithmetic);
        }
        assert!(matches!(p.enqueue(&f), Err(BudgetError::Arithmetic)));
        drop(f);
        assert!(matches!(p.close(), Err(BudgetError::Arithmetic)));
        // A real invalid ledger trips the same fail-closed path before admission.
        let p = pool(1, 1, 1);
        let f = file(&p, "a.test");
        let t = p.enqueue(&f).unwrap();
        {
            let mut s = p.inner.state.lock().unwrap();
            s.limits.global = 0;
        }
        assert!(matches!(p.snapshot(&f), Err(BudgetError::Arithmetic)));
        drop(t);
        assert!(matches!(p.enqueue(&f), Err(BudgetError::Arithmetic)));
    }
    #[test]
    fn b8_bounded_metadata_and_lifetimes() {
        let p = RequestBudget::new(BudgetLimits::checked(1, 1, 1, 2, 2, 1).unwrap()).unwrap();
        let a = file(&p, "a.test");
        let b = file(&p, "a.test");
        assert!(matches!(
            p.register_file(
                SourceKey::from_normalized_authority(HttpScheme::Https, "b.test", 443).unwrap()
            ),
            Err(BudgetError::ResourceLimit)
        ));
        let clone = a.clone();
        drop(a);
        assert_eq!(p.inner.state.lock().unwrap().files.len(), 2);
        drop(clone);
        drop(b);
        for _ in 0..32 {
            let f = file(&p, "b.test");
            let a = p.enqueue(&f).unwrap();
            let b = p.enqueue(&f).unwrap();
            assert!(matches!(p.enqueue(&f), Err(BudgetError::ResourceLimit)));
            drop(f);
            drop((a, b));
            let s = p.inner.state.lock().unwrap();
            assert!(s.files.is_empty());
            assert!(s.entries.is_empty());
            assert!(s.ring.is_empty());
            assert!(s.sources.iter().all(Option::is_none));
        }
        // Source limit rejection does not create a file or an empty source bucket.
        let f = file(&p, "a.test");
        assert!(matches!(
            p.register_file(
                SourceKey::from_normalized_authority(HttpScheme::Https, "b.test", 443).unwrap()
            ),
            Err(BudgetError::ResourceLimit)
        ));
        assert_eq!(p.inner.state.lock().unwrap().files.len(), 1);
        drop(f);
        let p = pool(65535, 2, 2);
        let s = p.inner.state.lock().unwrap();
        assert_eq!(s.entries.capacity(), 65535 + 4096);
        assert_eq!(s.ring.capacity(), 4096);
        // Actual fallible reservation helper rejects impossible allocation, no partial pool.
        assert!(matches!(
            reserved_vec::<u64>(usize::MAX),
            Err(BudgetError::Allocation)
        ));
    }
    #[test]
    fn concurrent_cap_barrier() {
        use std::sync::Barrier;
        let p = pool(2, 2, 2);
        let f = file(&p, "a.test");
        let barrier = Barrier::new(3);
        std::thread::scope(|scope| {
            let run = || {
                barrier.wait();
                let result = p.enqueue(&f);
                barrier.wait();
                result
            };
            let a = scope.spawn(run);
            let b = scope.spawn(run);
            barrier.wait();
            barrier.wait();
            let a = a.join().unwrap().unwrap();
            let b = b.join().unwrap().unwrap();
            check(&p, &f, 0, 2, 0);
            assert!(matches!(p.enqueue(&f), Err(BudgetError::ResourceLimit)));
            drop((a, b));
        });
        check(&p, &f, 0, 0, 0);
    }
    #[test]
    fn concurrent_cancel_release_ordered() {
        use std::sync::Barrier;
        let p = pool(1, 1, 1);
        let f = file(&p, "a.test");
        let mut t = p.enqueue(&f).unwrap();
        let lease = take(&mut t);
        let queued = p.enqueue(&f).unwrap();
        let barrier = Barrier::new(2);
        std::thread::scope(|scope| {
            let worker = scope.spawn(|| {
                queued.cancel();
                barrier.wait();
                barrier.wait();
                drop(lease);
            });
            barrier.wait();
            let observed = p.snapshot(&f);
            barrier.wait();
            worker.join().unwrap();
            assert_eq!(observed.unwrap().leased, 1);
        });
        check(&p, &f, 0, 0, 0);
    }
    #[test]
    fn b1_limits_and_authority() {
        for limits in [
            (65536, 1, 1, 2, 2, 2),
            (3, 4, 1, 2, 2, 2),
            (3, 3, 3, 2, 2, 2),
            (1, 1, 1, 4097, 2, 2),
            (1, 1, 1, 2, 4097, 2),
            (1, 1, 1, 2, 2, 3),
            (1, 0, 1, 2, 2, 2),
            (1, 1, 0, 2, 2, 2),
        ] {
            let (g, s, f, w, fs, ss) = limits;
            assert!(matches!(
                BudgetLimits::checked(g, s, f, w, fs, ss),
                Err(BudgetError::InvalidLimits)
            ));
        }
        for host in [
            "",
            "example.org.",
            "EXAMPLE.org",
            "https://example.org/path?token=fixture",
            "a@b.test",
            "a/b",
            "a?b",
            "a#b",
            "a%b",
            "é.test",
            "a\n.test",
            "-a.test",
            "a-.test",
            "a..test",
            "127.1",
            "0127.0.0.1",
            "2130706433",
            "0x",
            "127.0.0.0x",
            "0x.0x.0x.0x",
            "0.0x.0.0x",
            "127.0x",
            "0X",
            "127.0.0.0X",
            "0X.0X.0X.0X",
            "0x7f000001",
            "0x7f.0x0.0x0.0x1",
            "[::1]",
            "::1",
            "fe80::1%en0",
        ] {
            assert!(matches!(
                SourceKey::from_normalized_authority(HttpScheme::Https, host, 443),
                Err(BudgetError::InvalidAuthority)
            ));
        }
        for host in [
            "0.0.0.0",
            "127.0.0.0",
            "127.0.0.1",
            "255.255.255.255",
            "example.org",
            "foo0x",
            "a.foo0x",
            "0xg",
            "0x.example",
            "a-b.example",
        ] {
            assert!(SourceKey::from_normalized_authority(HttpScheme::Https, host, 443).is_ok());
        }
        assert!(matches!(
            SourceKey::from_normalized_authority(HttpScheme::Https, "example.org", 0),
            Err(BudgetError::InvalidAuthority)
        ));
        let p = pool(2, 2, 2);
        let a = file(&p, "example.org");
        let b = p
            .register_file(
                SourceKey::from_normalized_authority(HttpScheme::Http, "example.org", 80).unwrap(),
            )
            .unwrap();
        let c = p
            .register_file(
                SourceKey::from_normalized_authority(HttpScheme::Https, "example.org", 8443)
                    .unwrap(),
            )
            .unwrap();
        assert_eq!(p.inner.state.lock().unwrap().sources.len(), 3);
        drop((b, c));
        {
            let mut s = p.inner.state.lock().unwrap();
            s.next_request = u64::MAX - 1;
            s.next_file = u64::MAX - 1;
        }
        let last = file(&p, "last.test");
        assert!(matches!(
            p.register_file(
                SourceKey::from_normalized_authority(HttpScheme::Https, "new.test", 443).unwrap()
            ),
            Err(BudgetError::IdExhausted)
        ));
        let t = p.enqueue(&a).unwrap();
        assert_eq!(t.id, Some(u64::MAX));
        t.cancel();
        assert!(matches!(p.enqueue(&a), Err(BudgetError::IdExhausted)));
        check(&p, &a, 0, 0, 0);
        drop(last);
        assert!(matches!(
            BudgetLimits::checked(0, 1, 1, 2, 2, 2),
            Err(BudgetError::InvalidLimits)
        ));
        assert!(BudgetLimits::checked(3, 2, 2, 4, 3, 2).is_ok());
        assert!(
            SourceKey::from_normalized_authority(HttpScheme::Https, "example.org", 443).is_ok()
        );
        assert!(matches!(
            SourceKey::from_normalized_authority(HttpScheme::Https, "EXAMPLE.org", 443),
            Err(BudgetError::InvalidAuthority)
        ));
    }
}
