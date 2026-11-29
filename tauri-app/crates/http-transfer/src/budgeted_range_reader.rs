//! Default-off single finite segment reader. Discards accepted bytes; no disk hash,
//! writer, retry, journal, scheduler or full-object completion claim.
//! The owner must register once per logical resource. No URL/capability injection.
use crate::range_foundation::{
    validate_capability, validate_segment, ByteRange, RangeCapability, RangeRequestFacts,
    ResponseMetadata, SegmentBodyVerifier, ValidatedSegment,
};
use crate::request_budget_http_adapter::{
    AdapterError, BoundRange, BoundResource, BudgetedResponse, ExperimentalSession,
    SelectedMetadata,
};
use crate::CancellationToken;

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum ReaderError {
    #[error("resource registration failed")]
    Resource,
    #[error("invalid expected size or range")]
    Range,
    #[error("resource identity mismatch")]
    Identity,
    #[error("response metadata rejected")]
    Metadata,
    #[error("response body rejected")]
    Body,
    #[error("HTTP transport failed")]
    Transport,
    #[error("cancelled")]
    Cancelled,
}
fn transport(e: AdapterError) -> ReaderError {
    match e {
        AdapterError::Cancelled => ReaderError::Cancelled,
        _ => ReaderError::Transport,
    }
}
/// Owns an immutable parsed locator and file budget. No Debug/Clone/raw accessor.
pub struct RegisteredResource {
    bound: BoundResource,
}
/// Construction requires metadata AND one probe byte AND observed EOF.
/// Returned segment results borrow this owner's actual capability instance.
pub struct OwnedProbedResource {
    resource: RegisteredResource,
    capability: RangeCapability,
    if_range: Vec<u8>,
}
impl ExperimentalSession {
    pub fn register_resource(&self, raw: &str) -> Result<RegisteredResource, ReaderError> {
        Ok(RegisteredResource {
            bound: self
                .register_bound(raw)
                .map_err(|_| ReaderError::Resource)?,
        })
    }
}
fn with_metadata<T>(snapshot: &SelectedMetadata, f: impl FnOnce(&ResponseMetadata<'_>) -> T) -> T {
    let views = snapshot
        .headers
        .each_ref()
        .map(|values| values.iter().map(Vec::as_slice).collect::<Vec<_>>());
    f(&ResponseMetadata {
        status: snapshot.status,
        content_ranges: &views[0],
        etags: &views[1],
        content_encodings: &views[2],
        content_lengths: &views[3],
        redirected: snapshot.redirected,
        challenge_or_access_denied: snapshot.challenge,
        // The bound client explicitly disables all automatic decoding.
        body_transformed: false,
    })
}
#[cfg(feature = "segment-staging-writer-unix")]
#[path = "segment_staging_writer.rs"]
pub mod segment_staging_writer;

// Private static dispatch only: external sinks cannot mint disk evidence.
trait ChunkSink {
    type Error;
    fn check(&self, _token: &CancellationToken) -> Result<(), Self::Error> {
        Ok(())
    }
    fn write_accepted(&mut self, bytes: &[u8]) -> Result<(), Self::Error>;
}
struct DiscardSink;
impl ChunkSink for DiscardSink {
    type Error = std::convert::Infallible;
    fn write_accepted(&mut self, _: &[u8]) -> Result<(), Self::Error> {
        Ok(())
    }
}
enum ConsumeError<E> {
    Reader(ReaderError),
    Sink(E),
}
async fn discard<'cap>(
    response: BudgetedResponse,
    verifier: SegmentBodyVerifier<'cap>,
    token: &CancellationToken,
) -> Result<ValidatedSegment<'cap>, ReaderError> {
    match consume(response, verifier, &mut DiscardSink, token).await {
        Ok(v) => Ok(v),
        Err(ConsumeError::Reader(e)) => Err(e),
        Err(ConsumeError::Sink(e)) => match e {},
    }
}
async fn consume<'cap, S: ChunkSink>(
    mut response: BudgetedResponse,
    mut verifier: SegmentBodyVerifier<'cap>,
    sink: &mut S,
    token: &CancellationToken,
) -> Result<ValidatedSegment<'cap>, ConsumeError<S::Error>> {
    loop {
        match response.read_next(token).await {
            Ok(Some(bytes)) => {
                if let Err(e) = sink.check(token) {
                    let _ = verifier.cancel();
                    return Err(ConsumeError::Sink(e));
                }
                verifier
                    .push(&bytes)
                    .map_err(|_| ConsumeError::Reader(ReaderError::Body))?;
                if let Err(e) = sink.check(token) {
                    let _ = verifier.cancel();
                    return Err(ConsumeError::Sink(e));
                }
                if let Err(e) = sink.write_accepted(&bytes) {
                    let _ = verifier.abort();
                    return Err(ConsumeError::Sink(e));
                }
            }
            Ok(None) => {
                return verifier.finish_eof(token.is_cancelled()).map_err(|_| {
                    ConsumeError::Reader(if token.is_cancelled() {
                        ReaderError::Cancelled
                    } else {
                        ReaderError::Body
                    })
                })
            }
            Err(AdapterError::Cancelled) => {
                let _ = verifier.cancel();
                return Err(ConsumeError::Reader(ReaderError::Cancelled));
            }
            Err(_) => {
                let _ = verifier.abort();
                return Err(ConsumeError::Reader(ReaderError::Transport));
            }
        }
    }
}
impl RegisteredResource {
    pub async fn probe(
        self,
        expected_total: u64,
        token: &CancellationToken,
    ) -> Result<OwnedProbedResource, ReaderError> {
        if expected_total == 0 {
            return Err(ReaderError::Range);
        }
        if token.is_cancelled() {
            return Err(ReaderError::Cancelled);
        }
        let range = ByteRange::new(0, 1).map_err(|_| ReaderError::Range)?;
        let response = self
            .bound
            .send_bound(BoundRange::Probe, token)
            .await
            .map_err(transport)?;
        let snapshot = response.selected_metadata(&self.bound).map_err(transport)?;
        let capability = with_metadata(&snapshot, |m| {
            validate_capability(
                &RangeRequestFacts {
                    object_key: self.bound.key(),
                    requested: range,
                    expected_total,
                },
                m,
            )
        })
        .map_err(|_| ReaderError::Metadata)?;
        {
            let ticket = with_metadata(&snapshot, |m| {
                validate_segment(&capability, self.bound.key(), range, m)
            })
            .map_err(|_| ReaderError::Metadata)?;
            let result = discard(response, SegmentBodyVerifier::new(ticket), token).await?;
            if result.observed_body_length() != 1 {
                return Err(ReaderError::Body);
            }
        }
        // Only copied after the unique strong validator and full probe are verified.
        let if_range = snapshot.headers[1][0].clone();
        Ok(OwnedProbedResource {
            resource: self,
            capability,
            if_range,
        })
    }
}
impl OwnedProbedResource {
    pub async fn read_segment<'cap>(
        &'cap self,
        range: ByteRange,
        token: &CancellationToken,
    ) -> Result<ValidatedSegment<'cap>, ReaderError> {
        if self.resource.bound.key() != self.capability.object_key() {
            return Err(ReaderError::Identity);
        }
        if range.end_exclusive() > self.capability.total() {
            return Err(ReaderError::Range);
        }
        if token.is_cancelled() {
            return Err(ReaderError::Cancelled);
        }
        let response = self
            .resource
            .bound
            .send_bound(
                BoundRange::Segment {
                    range,
                    validator: &self.if_range,
                },
                token,
            )
            .await
            .map_err(transport)?;
        let snapshot = response
            .selected_metadata(&self.resource.bound)
            .map_err(transport)?;
        let ticket = with_metadata(&snapshot, |m| {
            validate_segment(&self.capability, self.resource.bound.key(), range, m)
        })
        .map_err(|_| ReaderError::Metadata)?;
        discard(response, SegmentBodyVerifier::new(ticket), token).await
    }
}

#[cfg(feature = "two-segment-discard")]
use crate::range_foundation::{
    plan, BodyCoverageComplete, BudgetSnapshot, CoverageCollector, CoverageError, NoSplitReason,
    PlanDecision, PlanPolicy, SegmentPlan,
};

#[cfg(feature = "two-segment-discard")]
pub enum TwoSegmentPreparation<'owner> {
    Ready(PreparedTwoSegments<'owner>),
    NotPlanned(NotPlannedReason),
}
#[cfg(feature = "two-segment-discard")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NotPlannedReason {
    Disabled,
    BelowSplitThreshold,
    BudgetInsufficient,
    FileBudgetInsufficient,
}
#[cfg(feature = "two-segment-discard")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TwoSegmentError {
    Cancelled,
    Identity,
    Planning,
    Budget,
    Reader(ReaderError),
    Coverage(CoverageError),
}
/// Advisory plan borrowing the exact probed owner, never an admission reservation.
#[cfg(feature = "two-segment-discard")]
pub struct PreparedTwoSegments<'owner> {
    owner: &'owner OwnedProbedResource,
    plan: SegmentPlan<'owner>,
}
#[cfg(feature = "two-segment-discard")]
impl OwnedProbedResource {
    /// Synchronous and network-free. Requires a prior explicit probe; never falls back.
    pub fn prepare_two_segments(
        &self,
        policy: PlanPolicy,
    ) -> Result<TwoSegmentPreparation<'_>, TwoSegmentError> {
        if self.resource.bound.key() != self.capability.object_key() {
            return Err(TwoSegmentError::Identity);
        }
        let v = self
            .resource
            .bound
            .current_budget()
            .map_err(|_| TwoSegmentError::Budget)?;
        let decision = plan(
            Some(&self.capability),
            Some(self.capability.total()),
            policy,
            BudgetSnapshot {
                global_available: v.global_available,
                source_available: v.source_available,
            },
        )
        .map_err(|_| TwoSegmentError::Planning)?;
        Ok(match decision {
            PlanDecision::Split(plan) if v.file_available >= 2 => {
                TwoSegmentPreparation::Ready(PreparedTwoSegments { owner: self, plan })
            }
            PlanDecision::Split(_) => {
                TwoSegmentPreparation::NotPlanned(NotPlannedReason::FileBudgetInsufficient)
            }
            PlanDecision::Deferred => {
                TwoSegmentPreparation::NotPlanned(NotPlannedReason::BudgetInsufficient)
            }
            PlanDecision::NoSplit(NoSplitReason::Disabled) => {
                TwoSegmentPreparation::NotPlanned(NotPlannedReason::Disabled)
            }
            PlanDecision::NoSplit(NoSplitReason::BelowSplitThreshold) => {
                TwoSegmentPreparation::NotPlanned(NotPlannedReason::BelowSplitThreshold)
            }
            PlanDecision::NoSplit(_) => return Err(TwoSegmentError::Planning),
        })
    }
}
#[cfg(feature = "two-segment-discard")]
impl<'owner> PreparedTwoSegments<'owner> {
    /// Discards bodies and proves only coverage. No worker is spawned and no disk receipt exists.
    pub async fn run(
        self,
        cancel: &CancellationToken,
    ) -> Result<BodyCoverageComplete<'owner>, TwoSegmentError> {
        let Self { owner, plan } = self;
        let ranges: [ByteRange; 2] = plan
            .ranges()
            .try_into()
            .map_err(|_| TwoSegmentError::Planning)?;
        let mut collector =
            CoverageCollector::new(&owner.capability, plan).map_err(TwoSegmentError::Coverage)?;
        if cancel.is_cancelled() {
            return Err(TwoSegmentError::Cancelled);
        }
        // These Options OWN the pinned futures. Taking/dropping them destroys the
        // generator (and response before lease), not merely a Pin<&mut _> handle.
        let mut first = Some(Box::pin(owner.read_segment(ranges[0], cancel)));
        let mut second = Some(Box::pin(owner.read_segment(ranges[1], cancel)));
        while first.is_some() || second.is_some() {
            let (index, result) = tokio::select! { biased;
                _ = cancel.cancelled() => {
                    drop(first.take()); drop(second.take());
                    return Err(TwoSegmentError::Cancelled);
                },
                r = async { first.as_mut().expect("enabled first").as_mut().await }, if first.is_some() => (0, r),
                r = async { second.as_mut().expect("enabled second").as_mut().await }, if second.is_some() => (1, r),
            };
            if index == 0 {
                drop(first.take());
            } else {
                drop(second.take());
            }
            match result {
                Ok(segment) => {
                    if let Err(e) = collector.accept(segment) {
                        drop(first.take());
                        drop(second.take());
                        return Err(TwoSegmentError::Coverage(e));
                    }
                }
                Err(e) => {
                    drop(first.take());
                    drop(second.take());
                    return Err(TwoSegmentError::Reader(e));
                }
            }
        }
        if cancel.is_cancelled() {
            return Err(TwoSegmentError::Cancelled);
        }
        collector.finish().map_err(TwoSegmentError::Coverage)
    }
}

#[cfg(all(test, feature = "two-segment-discard"))]
#[allow(dead_code)] // Shared test schema includes legacy predicates unused by this hook.
#[path = "../tests/support/http_header_classifier.rs"]
mod safe_header_classifier;

#[cfg(all(test, feature = "two-segment-discard"))]
mod two_segment_tests {
    use super::*;
    use std::{future::Future, pin::Pin, task::Poll, time::Duration};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::{TcpListener, TcpStream},
    };

    fn policy() -> PlanPolicy {
        PlanPolicy {
            enabled: true,
            min_chunk_size: 2,
            max_connections: 2,
        }
    }
    async fn bounded(f: impl Future<Output = ()>) {
        tokio::time::timeout(Duration::from_secs(8), f)
            .await
            .expect("fixture watchdog");
    }
    async fn request(l: &TcpListener) -> (TcpStream, String) {
        let (mut s, _) = l.accept().await.unwrap();
        let mut b = Vec::new();
        while !b.ends_with(b"\r\n\r\n") {
            b.push(s.read_u8().await.unwrap());
            assert!(b.len() < 8192);
        }
        let raw = String::from_utf8(b).unwrap();
        let h = raw.to_ascii_lowercase();
        if !h.contains("accept-encoding: identity\r\n") {
            // Helper identity only: no unique fixture/connection attribution exists here.
            eprintln!(
                "http_safe_header_classifier synthetic_fixture=two_segment_tests.request expected_request_ordinal=unknown association=expected_not_sender_authentication classification={:?}",
                safe_header_classifier::classify(raw.as_bytes()),
            );
        }
        assert!(h.contains("accept-encoding: identity\r\n"));
        (s, h)
    }
    async fn header(s: &mut TcpStream, range: &str, tag: &str) {
        s.write_all(format!("HTTP/1.1 206 Synthetic\r\nContent-Range: bytes {range}/5\r\nETag: {tag}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n").as_bytes()).await.unwrap();
    }
    async fn setup(
        g: u64,
        s: u64,
        f: u64,
    ) -> (TcpListener, ExperimentalSession, OwnedProbedResource) {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let session = ExperimentalSession::new(g, s, f).unwrap();
        let r = session
            .register_resource(&format!(
                "http://127.0.0.1:{}/object?q=a",
                l.local_addr().unwrap().port()
            ))
            .unwrap();
        let token = CancellationToken::new();
        let (owner, ()) = tokio::join!(r.probe(5, &token), async {
            let (mut socket, h) = request(&l).await;
            assert!(h.contains("range: bytes=0-0\r\n"));
            assert!(!h.contains("if-range:"));
            header(&mut socket, "0-0", "\"v\"").await;
            socket.write_all(b"1\r\na\r\n0\r\n\r\n").await.unwrap();
        });
        let owner = owner.unwrap();
        assert_eq!(owner.resource.bound.ledger(), (0, 0, 1));
        (l, session, owner)
    }
    fn ready(owner: &OwnedProbedResource) -> PreparedTwoSegments<'_> {
        let TwoSegmentPreparation::Ready(p) = owner.prepare_two_segments(policy()).unwrap() else {
            panic!("expected plan")
        };
        p
    }
    async fn two_requests(l: &TcpListener) -> [TcpStream; 2] {
        let (a, ha) = request(l).await;
        let (b, hb) = request(l).await;
        for h in [&ha, &hb] {
            assert!(h.contains("if-range: \"v\"\r\n"));
        }
        if ha.contains("range: bytes=0-2\r\n") {
            assert!(hb.contains("range: bytes=3-4\r\n"));
            [a, b]
        } else {
            assert!(ha.contains("range: bytes=3-4\r\n"));
            assert!(hb.contains("range: bytes=0-2\r\n"));
            [b, a]
        }
    }
    async fn drive<F: Future>(mut f: Pin<&mut F>, predicate: impl Fn() -> bool) {
        std::future::poll_fn(|cx| {
            assert!(
                f.as_mut().poll(cx).is_pending(),
                "run completed before barrier"
            );
            if predicate() {
                Poll::Ready(())
            } else {
                Poll::Pending
            }
        })
        .await;
    }
    fn idle(owner: &OwnedProbedResource) {
        let v = owner.resource.bound.current_budget().unwrap();
        assert_eq!((v.queued, v.reserved, v.leased), (0, 0, 0));
    }
    #[tokio::test]
    async fn c1_c2_overlap_reverse_eof() {
        bounded(async {
        let (l,_,owner)=setup(2,2,2).await; let token=CancellationToken::new();
        let mut run=Box::pin(ready(&owner).run(&token));
        let mut sockets=tokio::select! { r=&mut run=>{let _=r; panic!("early completion")}, s=two_requests(&l)=>s };
        let v=owner.resource.bound.current_budget().unwrap();
        assert_eq!((v.leased,v.reserved,v.file_available,v.source_available),(2,0,0,0));
        header(&mut sockets[0],"0-2","\"v\"").await; header(&mut sockets[1],"3-4","\"v\"").await;
        sockets[0].write_all(b"3\r\nabc\r\n").await.unwrap();
        drive(run.as_mut(),||owner.resource.bound.observed_chunks()==2).await;
        sockets[1].write_all(b"2\r\nde\r\n").await.unwrap();
        drive(run.as_mut(),||owner.resource.bound.observed_chunks()==3).await;
        assert_eq!(owner.resource.bound.current_budget().unwrap().leased,2);
        sockets[1].write_all(b"0\r\n\r\n").await.unwrap();
        drive(run.as_mut(),||owner.resource.bound.current_budget().unwrap().leased==1).await;
        assert_eq!(owner.resource.bound.ledger(),(1,0,3));
        sockets[0].write_all(b"0\r\n\r\n").await.unwrap();
        let done=run.await.unwrap(); assert_eq!(done.observed_body_length(),5);
        assert_eq!(done.ranges(), &[ByteRange::new(0,3).unwrap(),ByteRange::new(3,5).unwrap()]); idle(&owner);
    }).await;
    }
    #[tokio::test]
    async fn c3_real_insufficient_and_policy_no_send() {
        bounded(async {
        for (g,s,f,reason) in [(1,1,1,NotPlannedReason::BudgetInsufficient),(2,2,1,NotPlannedReason::FileBudgetInsufficient)] {
            let (_l,_,o)=setup(g,s,f).await;
            assert!(matches!(o.prepare_two_segments(policy()).unwrap(),TwoSegmentPreparation::NotPlanned(r) if r==reason));
            assert!(matches!(o.prepare_two_segments(PlanPolicy {enabled:false,..policy()}).unwrap(),TwoSegmentPreparation::NotPlanned(NotPlannedReason::Disabled)));
            assert!(matches!(o.prepare_two_segments(PlanPolicy {min_chunk_size:3,..policy()}).unwrap(),TwoSegmentPreparation::NotPlanned(NotPlannedReason::BelowSplitThreshold)));
            assert!(matches!(o.prepare_two_segments(PlanPolicy {min_chunk_size:0,..policy()}),Err(TwoSegmentError::Planning)));
            assert_eq!(o.resource.bound.ledger(),(0,0,1));
        }
    }).await;
    }
    async fn recovery(l: &TcpListener, o: &OwnedProbedResource) {
        let token = CancellationToken::new();
        let (r, ()) = tokio::join!(
            o.read_segment(ByteRange::new(0, 3).unwrap(), &token),
            async {
                let (mut s, h) = request(l).await;
                assert!(h.contains("range: bytes=0-2\r\n"));
                header(&mut s, "0-2", "\"v\"").await;
                s.write_all(b"3\r\nabc\r\n0\r\n\r\n").await.unwrap();
            }
        );
        assert_eq!(r.unwrap().observed_body_length(), 3);
        idle(o);
    }
    #[tokio::test]
    async fn c5_metadata_failure_drops_peer() {
        bounded(async {
        for bad in [0,1] { for fault in ["tag","range","status"] {
            let (l,_,o)=setup(2,2,2).await; let token=CancellationToken::new(); let mut run=Box::pin(ready(&o).run(&token));
            let mut sockets=tokio::select! {r=&mut run=>{let _=r;panic!("early")},s=two_requests(&l)=>s};
            let peer=1-bad;
            header(&mut sockets[peer],if peer==0 {"0-2"} else {"3-4"},"\"v\"").await;
            sockets[peer].write_all(b"1\r\nx\r\n").await.unwrap();
            drive(run.as_mut(),||o.resource.bound.observed_chunks()==2).await;
            assert_eq!(o.resource.bound.current_budget().unwrap().leased,2);
            match fault {
                "tag"=>header(&mut sockets[bad],if bad==0 {"0-2"} else {"3-4"},"\"changed_marker\"").await,
                "range"=>header(&mut sockets[bad],"0-4","\"v\"").await,
                _=>sockets[bad].write_all(b"HTTP/1.1 200 Synthetic\r\nContent-Length: 5\r\n\r\n").await.unwrap(),
            }
            assert!(matches!(run.await,Err(TwoSegmentError::Reader(ReaderError::Metadata))));idle(&o);
            assert_eq!(o.resource.bound.ledger().2,3); recovery(&l,&o).await;
        }}
    }).await;
    }
    #[tokio::test]
    async fn c6_body_failure_drops_peer() {
        bounded(async {
        for bad in [0,1] { for fault in ["short","overlong","extra","read","success_peer"] {
            let (l,_,o)=setup(2,2,2).await; let token=CancellationToken::new(); let mut run=Box::pin(ready(&o).run(&token));
            let mut sockets=tokio::select! {r=&mut run=>{let _=r;panic!("early")},s=two_requests(&l)=>s};
            header(&mut sockets[0],"0-2","\"v\"").await;header(&mut sockets[1],"3-4","\"v\"").await;
            let peer=1-bad;
            sockets[peer].write_all(if fault=="success_peer" {if peer==0 {b"3\r\nabc\r\n0\r\n\r\n"} else {b"2\r\nde\r\n0\r\n\r\n"}} else {b"1\r\nx\r\n"}).await.unwrap();
            drive(run.as_mut(),|| if fault=="success_peer" {o.resource.bound.current_budget().unwrap().leased==1} else {o.resource.bound.observed_chunks()==2}).await;
            sockets[bad].write_all(b"1\r\nx\r\n").await.unwrap();
            drive(run.as_mut(),||o.resource.bound.observed_chunks()==3).await;
            if fault=="extra" {
                sockets[bad].write_all(if bad==0 {b"2\r\nyz\r\n"} else {b"1\r\ny\r\n"}).await.unwrap();
                drive(run.as_mut(),||o.resource.bound.observed_chunks()==4).await;
                assert_eq!(o.resource.bound.current_budget().unwrap().leased,2);
            }
            sockets[bad].write_all(match fault {"overlong"=>b"5\r\nxxxxx\r\n", "extra"=>b"1\r\nz\r\n", "read"=>b"Z\r\n", _=>b"0\r\n\r\n"}).await.unwrap();
            let e=run.await;
            assert!(matches!(e,Err(TwoSegmentError::Reader(ReaderError::Body | ReaderError::Transport))));idle(&o);
            assert_eq!(o.resource.bound.ledger().2,3);recovery(&l,&o).await;
        }}
    }).await;
    }
    #[tokio::test]
    async fn c7_cancel_drop_send_headers_chunk_and_success() {
        bounded(async {
        for whole in [false,true] { for stage in ["before","send","headers","last_chunk","one_success"] {
            let (l,_,o)=setup(2,2,2).await;let token=CancellationToken::new();
            if stage=="before" {token.cancel();}
            let mut run=Box::pin(ready(&o).run(&token));
            if stage=="before" {
                if whole {drop(run);} else {assert!(matches!(run.await,Err(TwoSegmentError::Cancelled)));}
                assert_eq!(o.resource.bound.ledger().2,1);idle(&o);recovery(&l,&o).await;continue;
            }
            let mut sockets=tokio::select! {r=&mut run=>{let _=r;panic!("early")},s=two_requests(&l)=>s};
            if stage!="send" {
                header(&mut sockets[0],"0-2","\"v\"").await;header(&mut sockets[1],"3-4","\"v\"").await;
                if stage=="headers" {
                    // Poll until wrappers have actually parsed headers, not merely server writes.
                    drive(run.as_mut(),||o.resource.bound.observed_headers()>=3).await;
                } else {
                    sockets[0].write_all(if stage=="one_success" {b"3\r\nabc\r\n0\r\n\r\n"} else {b"3\r\nabc\r\n"}).await.unwrap();
                    drive(run.as_mut(),||if stage=="one_success" {o.resource.bound.current_budget().unwrap().leased==1} else {o.resource.bound.observed_chunks()==2}).await;
                }
            }
            if whole {drop(run);} else {token.cancel();assert!(matches!(run.await,Err(TwoSegmentError::Cancelled)));}
            idle(&o); recovery(&l,&o).await;
        }}
    }).await;
    }
    #[tokio::test]
    async fn c7_cancel_drop_queued_and_real_reserved() {
        bounded(async {
            for whole in [false, true] {
                for reserved in [false, true] {
                    let (l, session, o) = setup(2, 2, 2).await;
                    let prepared = ready(&o);
                    let token = CancellationToken::new();
                    let blocker = session
                        .register_resource(&format!(
                            "http://127.0.0.1:{}/blocker",
                            l.local_addr().unwrap().port()
                        ))
                        .unwrap();
                    let mut responses = Vec::new();
                    let mut sockets = Vec::new();
                    for _ in 0..2 {
                        let (r, s) = tokio::join!(
                            blocker.bound.send_bound(BoundRange::Probe, &token),
                            async {
                                let (mut s, _) = request(&l).await;
                                header(&mut s, "0-0", "\"v\"").await;
                                s
                            }
                        );
                        responses.push(r.unwrap());
                        sockets.push(s);
                    }
                    let mut run = Box::pin(prepared.run(&token));
                    drive(run.as_mut(), || {
                        o.resource.bound.current_budget().unwrap().queued == 2
                    })
                    .await;
                    if reserved {
                        drop(responses.pop());
                        let v = o.resource.bound.current_budget().unwrap();
                        assert_eq!((v.queued, v.reserved, v.leased), (1, 1, 1));
                    }
                    if whole {
                        drop(run);
                    } else {
                        token.cancel();
                        assert!(matches!(run.await, Err(TwoSegmentError::Cancelled)));
                    }
                    let v = o.resource.bound.current_budget().unwrap();
                    assert_eq!((v.queued, v.reserved, v.file_available), (0, 0, 2));
                    drop(responses);
                    drop(sockets);
                    idle(&o);
                    recovery(&l, &o).await;
                }
            }
        })
        .await;
    }
    #[tokio::test]
    async fn c8_same_origin_different_owner_rejected() {
        bounded(async {
            let (l, session, a) = setup(2, 2, 2).await;
            let token = CancellationToken::new();
            let registered = session
                .register_resource(&format!(
                    "http://127.0.0.1:{}/object?q=b",
                    l.local_addr().unwrap().port()
                ))
                .unwrap();
            let (b, ()) = tokio::join!(registered.probe(5, &token), async {
                let (mut s, _) = request(&l).await;
                header(&mut s, "0-0", "\"v\"").await;
                s.write_all(b"1\r\na\r\n0\r\n\r\n").await.unwrap();
            });
            let b = b.unwrap();
            let PreparedTwoSegments { plan, .. } = ready(&a);
            assert!(matches!(
                (PreparedTwoSegments { owner: &b, plan }).run(&token).await,
                Err(TwoSegmentError::Coverage(
                    CoverageError::PlanCapabilityMismatch
                ))
            ));
            assert_eq!(a.resource.bound.ledger().2, 2);
            let PreparedTwoSegments { plan, .. } = ready(&a);
            let mut collector = CoverageCollector::new(&a.capability, plan).unwrap();
            let (segment, ()) = tokio::join!(
                b.read_segment(ByteRange::new(0, 3).unwrap(), &token),
                async {
                    let (mut s, _) = request(&l).await;
                    header(&mut s, "0-2", "\"v\"").await;
                    s.write_all(b"3\r\nabc\r\n0\r\n\r\n").await.unwrap();
                }
            );
            assert_eq!(
                collector.accept(segment.unwrap()),
                Err(CoverageError::SourceVersionWrong)
            );
            idle(&a);
            for error in [
                TwoSegmentError::Planning,
                TwoSegmentError::Reader(ReaderError::Metadata),
                TwoSegmentError::Coverage(CoverageError::PlanCapabilityMismatch),
            ] {
                assert!(!format!("{error:?}").contains("marker"));
            }
        })
        .await;
    }
    #[tokio::test]
    async fn c4_stale_plan_real_global_and_source_blocker() {
        bounded(async {
            for global in [2, 3] {
                let (l, session, o) = setup(global, 2, 2).await;
                let prepared = ready(&o);
                let token = CancellationToken::new();
                let blocker = session
                    .register_resource(&format!(
                        "http://127.0.0.1:{}/other",
                        l.local_addr().unwrap().port()
                    ))
                    .unwrap();
                let (response, mut bs) =
                    tokio::join!(blocker.bound.send_bound(BoundRange::Probe, &token), async {
                        let (mut s, _) = request(&l).await;
                        header(&mut s, "0-0", "\"v\"").await;
                        s
                    });
                let response = response.unwrap();
                let mut run = Box::pin(prepared.run(&token));
                let (mut first, h) =
                    tokio::select! {r=&mut run=>{let _=r;panic!("early")},r=request(&l)=>r};
                let v = o.resource.bound.current_budget().unwrap();
                assert_eq!(
                    (
                        v.leased,
                        v.queued,
                        v.reserved,
                        v.file_available,
                        v.source_available
                    ),
                    (2, 1, 0, 1, 0)
                );
                assert_eq!(v.global_available, (global - 2) as u16);
                assert_eq!(o.resource.bound.ledger().2, 3);
                let first_zero = h.contains("range: bytes=0-2\r\n");
                header(&mut first, if first_zero { "0-2" } else { "3-4" }, "\"v\"").await;
                first
                    .write_all(if first_zero {
                        b"3\r\nabc\r\n0\r\n\r\n"
                    } else {
                        b"2\r\nde\r\n0\r\n\r\n"
                    })
                    .await
                    .unwrap();
                let (mut second, h) =
                    tokio::select! {r=&mut run=>{let _=r;panic!("early")},r=request(&l)=>r};
                assert_eq!(h.contains("range: bytes=0-2\r\n"), !first_zero);
                assert_eq!(o.resource.bound.current_budget().unwrap().leased, 2);
                header(&mut second, if first_zero { "3-4" } else { "0-2" }, "\"v\"").await;
                second
                    .write_all(if first_zero {
                        b"2\r\nde\r\n0\r\n\r\n"
                    } else {
                        b"3\r\nabc\r\n0\r\n\r\n"
                    })
                    .await
                    .unwrap();
                assert_eq!(run.await.unwrap().observed_body_length(), 5);
                assert_eq!(o.resource.bound.current_budget().unwrap().leased, 1);
                drop(response);
                let _ = bs.shutdown().await;
                idle(&o);
            }
        })
        .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn c2_private_identity_fault_rejected_before_send() {
        let s = ExperimentalSession::new(1, 1, 1).unwrap();
        let a = s.register_resource("http://127.0.0.1:9/a?q=a").unwrap();
        let b = s.register_resource("http://127.0.0.1:9/a?q=b").unwrap();
        let c = ExperimentalSession::new(1, 1, 1)
            .unwrap()
            .register_resource("http://127.0.0.1:9/a?q=a")
            .unwrap();
        assert!(a.bound.key() != b.bound.key());
        assert!(a.bound.key() != c.bound.key());
        let metadata = ResponseMetadata {
            status: 206,
            content_ranges: &[b"bytes 0-0/3"],
            etags: &[b"\"v\""],
            content_encodings: &[],
            content_lengths: &[],
            redirected: false,
            challenge_or_access_denied: false,
            body_transformed: false,
        };
        let capability = validate_capability(
            &RangeRequestFacts {
                object_key: a.bound.key(),
                requested: ByteRange::new(0, 1).unwrap(),
                expected_total: 3,
            },
            &metadata,
        )
        .unwrap();
        let wrong = OwnedProbedResource {
            resource: b,
            capability,
            if_range: b"\"v\"".to_vec(),
        };
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        assert!(matches!(
            rt.block_on(
                wrong.read_segment(ByteRange::new(0, 3).unwrap(), &CancellationToken::new())
            ),
            Err(ReaderError::Identity)
        ));
        assert_eq!(wrong.resource.bound.ledger(), (0, 0, 0));
    }
    #[test]
    fn c3_selected_snapshot_preserves_duplicates_and_bytes() {
        use reqwest::header::*;
        for (i, name) in [CONTENT_RANGE, ETAG, CONTENT_ENCODING, CONTENT_LENGTH]
            .into_iter()
            .enumerate()
        {
            for different in [false, true] {
                let mut h = HeaderMap::new();
                for (n, v) in [
                    (CONTENT_RANGE, b"bytes 0-0/3".as_slice()),
                    (ETAG, b"\"v\""),
                    (CONTENT_ENCODING, b"identity"),
                    (CONTENT_LENGTH, b"1"),
                ] {
                    h.insert(n, HeaderValue::from_bytes(v).unwrap());
                }
                let original = h.get(&name).unwrap().clone();
                h.append(
                    &name,
                    if different {
                        HeaderValue::from_static("different")
                    } else {
                        original
                    },
                );
                let snapshot = SelectedMetadata {
                    status: 206,
                    headers: crate::request_budget_http_adapter::selected_headers(&h),
                    redirected: false,
                    challenge: false,
                };
                assert_eq!(snapshot.headers[i].len(), 2);
                assert!(with_metadata(&snapshot, |m| validate_capability(
                    &RangeRequestFacts {
                        object_key: "opaque",
                        requested: ByteRange::new(0, 1).unwrap(),
                        expected_total: 3
                    },
                    m
                ))
                .is_err());
            }
        }
        let mut h = HeaderMap::new();
        h.insert(ETAG, HeaderValue::from_bytes(b"\"\x80\xff\"").unwrap());
        assert_eq!(
            crate::request_budget_http_adapter::selected_headers(&h)[1][0],
            b"\"\x80\xff\""
        );
    }
    #[tokio::test]
    async fn c7_probe_eof_ledger_cancel_and_drop() {
        use std::{
            future::Future,
            pin::Pin,
            sync::Arc,
            task::{Context, Poll, Wake, Waker},
            time::Duration,
        };
        use tokio::{
            io::{AsyncReadExt, AsyncWriteExt},
            net::TcpListener,
        };
        struct Noop;
        impl Wake for Noop {
            fn wake(self: Arc<Self>) {}
        }
        fn poll<F: Future>(f: Pin<&mut F>) -> Poll<F::Output> {
            f.poll(&mut Context::from_waker(&Waker::from(Arc::new(Noop))))
        }
        tokio::time::timeout(Duration::from_secs(5),async {
            for drop_whole in [false,true] {
                let listener=TcpListener::bind("127.0.0.1:0").await.unwrap();
                let url=format!("http://127.0.0.1:{}/stall",listener.local_addr().unwrap().port());
                let s=ExperimentalSession::new(1,1,1).unwrap();
                let resource=s.register_resource(&url).unwrap();
                // Separate resource shares global budget, not a new pool.
                let observer=s.register_resource(&url).unwrap();
                let cancel=CancellationToken::new();
                let (sent_tx,sent_rx)=tokio::sync::oneshot::channel();
                let (end_tx,end_rx)=tokio::sync::oneshot::channel();
                let client=async {
                    let mut probe=Box::pin(resource.probe(3,&cancel));
                    tokio::select! { biased; result=&mut probe => { assert!(result.is_err(),"probe completed before EOF"); panic!("premature probe termination"); }, _=sent_rx=>{} }
                    // Drive on actual IO wakes until a real chunk was observed.
                    // A sent byte or a Pending future alone does not prove consumption.
                    std::future::poll_fn(|cx| {
                        assert!(probe.as_mut().poll(cx).is_pending());
                        if observer.bound.observed_chunks() == 1 { Poll::Ready(()) } else { Poll::Pending }
                    }).await;
                    assert_eq!(observer.bound.ledger(),(1,0,1));
                    let waiting_cancel=CancellationToken::new();
                    let mut queued=Box::pin(observer.bound.send_bound(BoundRange::Probe,&waiting_cancel));
                    assert!(poll(queued.as_mut()).is_pending());
                    assert_eq!(observer.bound.ledger(),(1,1,1));
                    waiting_cancel.cancel();
                    assert!(matches!(queued.await,Err(AdapterError::Cancelled)));
                    assert_eq!(observer.bound.ledger(),(1,0,1));
                    if drop_whole { drop(probe); } else { cancel.cancel(); assert!(matches!(probe.await,Err(ReaderError::Cancelled))); }
                    assert_eq!(observer.bound.ledger(),(0,0,1));
                    let _=end_tx.send(());
                };
                let peer=async {
                    let (mut socket,_)=listener.accept().await.unwrap(); let mut request=vec![];
                    while !request.ends_with(b"\r\n\r\n") {request.push(socket.read_u8().await.unwrap());assert!(request.len()<8192);}
                    socket.write_all(b"HTTP/1.1 206 Synthetic\r\nContent-Range: bytes 0-0/3\r\nETag: \"v\"\r\nTransfer-Encoding: chunked\r\n\r\n1\r\na\r\n").await.unwrap();
                    let _=sent_tx.send(()); let _=end_rx.await;
                };
                tokio::join!(client,peer);
            }
        }).await.expect("watchdog");
    }
    #[tokio::test]
    async fn c7_send_cancel_and_retained_eof_wrapper() {
        use tokio::{
            io::{AsyncReadExt, AsyncWriteExt},
            net::TcpListener,
        };
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            for send_cancel in [true, false] {
                let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
                let url = format!(
                    "http://127.0.0.1:{}/terminal",
                    listener.local_addr().unwrap().port()
                );
                let s = ExperimentalSession::new(1, 1, 1).unwrap();
                let r = s.register_resource(&url).unwrap();
                let token = CancellationToken::new();
                let peer_token = token.clone();
                let client = async {
                    let response = r.bound.send_bound(BoundRange::Probe, &token).await;
                    if send_cancel {
                        assert!(matches!(response, Err(AdapterError::Cancelled)));
                    } else {
                        let mut response = response.unwrap();
                        assert_eq!(r.bound.ledger(), (1, 0, 1));
                        assert_eq!(
                            response.read_next(&token).await.unwrap(),
                            Some(b"a".to_vec())
                        );
                        assert_eq!(r.bound.ledger(), (1, 0, 1));
                        assert!(response.read_next(&token).await.unwrap().is_none());
                        assert_eq!(r.bound.ledger(), (0, 0, 1));
                        assert!(response.status().is_none());
                    }
                    assert_eq!(r.bound.ledger(), (0, 0, 1));
                };
                let peer = async {
                    let (mut socket, _) = listener.accept().await.unwrap();
                    let mut header = vec![];
                    while !header.ends_with(b"\r\n\r\n") {
                        header.push(socket.read_u8().await.unwrap());
                        assert!(header.len() < 8192);
                    }
                    if send_cancel {
                        peer_token.cancel();
                    } else {
                        socket
                            .write_all(b"HTTP/1.1 206 Synthetic\r\nContent-Length: 1\r\n\r\na")
                            .await
                            .unwrap();
                    }
                };
                tokio::join!(client, peer);
            }
        })
        .await
        .expect("watchdog");
    }
    #[test]
    fn c8_fixed_error_privacy() {
        for e in [
            ReaderError::Resource,
            ReaderError::Range,
            ReaderError::Identity,
            ReaderError::Metadata,
            ReaderError::Body,
            ReaderError::Transport,
            ReaderError::Cancelled,
        ] {
            let text = format!("{e:?} {e}");
            for secret in [
                "query_secret",
                "etag_secret",
                "body_secret",
                "http://",
                "opaque_secret",
            ] {
                assert!(!text.contains(secret));
            }
        }
    }
}
