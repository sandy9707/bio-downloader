//! plan_private
//! ```compile_fail,E0451
//! use http_transfer::range_foundation::*;
//! fn forbidden(c: &RangeCapability, r: ByteRange) { let _ = SegmentPlan { capability:c, policy:PlanPolicy::default(), ranges:vec![r,r], tokens:2 }; }
//! ```
//!
//! collector_private
//! ```compile_fail,E0451
//! use http_transfer::range_foundation::*;
//! fn forbidden(c: &RangeCapability, r: ByteRange) { let _ = CoverageCollector { capability:c, ranges:[r,r], seen:0, accepted_bytes:0, rejected:None }; }
//! ```
//!
//! complete_private
//! ```compile_fail,E0451
//! use http_transfer::range_foundation::*;
//! fn forbidden(c: &RangeCapability, r: ByteRange) { let _ = BodyCoverageComplete { capability:c, ranges:[r,r], observed_body_length:2 }; }
//! ```
//!
//! plan_not_clone
//! ```compile_fail,E0599
//! use http_transfer::range_foundation::*;
//! fn forbidden(v: SegmentPlan<'_>) { let _ = v.clone(); }
//! ```
//!
//! collector_not_clone
//! ```compile_fail,E0599
//! use http_transfer::range_foundation::*;
//! fn forbidden(v: CoverageCollector<'_>) { let _ = v.clone(); }
//! ```
//!
//! complete_not_clone
//! ```compile_fail,E0599
//! use http_transfer::range_foundation::*;
//! fn forbidden(v: BodyCoverageComplete<'_>) { let _ = v.clone(); }
//! ```
//!
//! segment_move_once
//! ```compile_fail,E0382
//! use http_transfer::range_foundation::*;
//! fn forbidden<'a>(c: &mut CoverageCollector<'a>, s: ValidatedSegment<'a>) { let _ = c.accept(s); let _ = c.accept(s); }
//! ```
//!
//! collector_finish_once
//! ```compile_fail,E0382
//! use http_transfer::range_foundation::*;
//! fn forbidden(c: CoverageCollector<'_>) { let _ = c.finish(); let _ = c.finish(); }
//! ```
//!
//! capability_outlives_plan
//! ```compile_fail,E0515
//! use http_transfer::range_foundation::*;
//! fn forbidden(c: RangeCapability) -> PlanDecision<'static> { plan(Some(&c), Some(c.total()), PlanPolicy::default(), BudgetSnapshot { global_available:2, source_available:2 }).unwrap() }
//! ```
//!
//! capability_cannot_move
//! ```compile_fail,E0505
//! use http_transfer::range_foundation::*;
//! fn forbidden(c: RangeCapability) { let p = plan(Some(&c), Some(c.total()), PlanPolicy::default(), BudgetSnapshot { global_available:2, source_available:2 }); drop(c); drop(p); }
//! ```
//!
//! no_arbitrary_ranges
//! ```compile_fail,E0308
//! use http_transfer::range_foundation::*;
//! fn forbidden(c: &RangeCapability, r: ByteRange) { let _ = CoverageCollector::new(c, [r,r]); }
//! ```
//!
//! capability_outlives_complete
//! ```compile_fail,E0515
//! use http_transfer::range_foundation::*;
//! fn forbidden(c: RangeCapability) -> BodyCoverageComplete<'static> { let PlanDecision::Split(p) = plan(Some(&c),Some(c.total()),PlanPolicy::default(),BudgetSnapshot {global_available:2,source_available:2}).unwrap() else { panic!() }; CoverageCollector::new(&c,p).unwrap().finish().unwrap() }
//! ```
//!
//! Offline range metadata validation and deterministic planning, not a downloader.
//! Safe external API constraints (diagnostic codes also checked by the local harness).
//!
//! metadata_private
//! ```compile_fail,E0451
//! use http_transfer::range_foundation::*;
//! fn forbidden(c: &RangeCapability, r: ByteRange) { let _ = MetadataValidated { capability: c, range: r }; }
//! ```
//!
//! result_private
//! ```compile_fail,E0451
//! use http_transfer::range_foundation::*;
//! fn forbidden(t: MetadataValidated<'_>) { let _ = ValidatedSegment { binding: t, observed_body_length: 3, actual_segment_sha256: [0;32] }; }
//! ```
//!
//! token_not_clone
//! ```compile_fail,E0599
//! use http_transfer::range_foundation::*;
//! fn forbidden(t: MetadataValidated<'_>) { let _ = t.clone(); }
//! ```
//!
//! verifier_not_clone
//! ```compile_fail,E0599
//! use http_transfer::range_foundation::*;
//! fn forbidden(v: SegmentBodyVerifier<'_>) { let _ = v.clone(); }
//! ```
//!
//! result_not_clone
//! ```compile_fail,E0599
//! use http_transfer::range_foundation::*;
//! fn forbidden(r: ValidatedSegment<'_>) { let _ = r.clone(); }
//! ```
//!
//! token_move_once
//! ```compile_fail,E0382
//! use http_transfer::range_foundation::*;
//! fn forbidden(t: MetadataValidated<'_>) { let _a = SegmentBodyVerifier::new(t); let _b = SegmentBodyVerifier::new(t); }
//! ```
//!
//! no_arbitrary_length
//! ```compile_fail,E0308
//! use http_transfer::range_foundation::*;
//! fn forbidden() { let _ = SegmentBodyVerifier::new(3_u64); }
//! ```
//!
//! capability_outlives_result
//! ```compile_fail,E0515
//! use http_transfer::range_foundation::*;
//! fn forbidden(c: RangeCapability, m: &ResponseMetadata<'_>) -> ValidatedSegment<'static> { let t = validate_segment(&c, c.object_key(), ByteRange::new(0,1).unwrap(), m).unwrap(); let mut v = SegmentBodyVerifier::new(t); v.push(b"a").unwrap(); v.finish_eof(false).unwrap() }
//! ```
//!
//! Legal counterpart: temporary headers need not outlive the body result.
//! ```
//! use http_transfer::range_foundation::*;
//! let r = ByteRange::new(0, 3).unwrap();
//! let metadata = ResponseMetadata { status: 206, content_ranges: &[b"bytes 0-2/3"],
//!     etags: &[b"\"v1\""], content_encodings: &[], content_lengths: &[],
//!     redirected: false, challenge_or_access_denied: false, body_transformed: false };
//! let c = validate_capability(&RangeRequestFacts { object_key: "opaque", requested: r, expected_total: 3 }, &metadata).unwrap();
//! let t = validate_segment(&c, "opaque", r, &metadata).unwrap();
//! drop(metadata);
//! let mut v = SegmentBodyVerifier::new(t);
//! v.push(b"abc").unwrap();
//! let done = v.finish_eof(false).unwrap();
//! assert_eq!(done.observed_body_length(), 3);
//! assert_eq!(done.object_key(), "opaque");
//! ```

/// Half-open, nonempty byte interval. No filesystem-sized allocation is implied.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ByteRange {
    start: u64,
    end_exclusive: u64,
}
impl ByteRange {
    pub fn new(start: u64, end_exclusive: u64) -> Result<Self, RangeError> {
        if end_exclusive
            .checked_sub(start)
            .filter(|n| *n > 0)
            .is_none()
        {
            return Err(RangeError::InvalidRange);
        }
        Ok(Self {
            start,
            end_exclusive,
        })
    }
    pub fn start(self) -> u64 {
        self.start
    }
    pub fn end_exclusive(self) -> u64 {
        self.end_exclusive
    }
    pub fn length(self) -> u64 {
        self.end_exclusive - self.start
    }
}
/// Caller-observed request facts, not proof of access authorization.
/// `object_key` must be an opaque ID assigned by a trusted adapter, binding the
/// complete resource locator AND representation/auth scope, not just origin or
/// basename. Never store the raw URL/token here. This pure layer only compares
/// caller assertions; it cannot authenticate them or make them unforgeable.
pub struct RangeRequestFacts<'a> {
    pub object_key: &'a str,
    pub requested: ByteRange,
    pub expected_total: u64,
}
/// Raw header occurrences must be preserved, including duplicates and invalid bytes.
/// No safe-default constructor: callers must explicitly report redirect/challenge/
/// decoding facts. This module never obtains or authenticates these facts itself.
pub struct ResponseMetadata<'a> {
    pub status: u16,
    pub content_ranges: &'a [&'a [u8]],
    pub etags: &'a [&'a [u8]],
    pub content_encodings: &'a [&'a [u8]],
    pub content_lengths: &'a [&'a [u8]],
    pub redirected: bool,
    pub challenge_or_access_denied: bool,
    pub body_transformed: bool,
}
/// Metadata capability only: neither authorization nor body integrity/completion.
/// Intentionally not Debug/Serialize: never expose raw validators in diagnostics.
pub struct RangeCapability {
    object_key: String,
    total: u64,
    strong_etag: Vec<u8>,
}
impl RangeCapability {
    pub fn object_key(&self) -> &str {
        &self.object_key
    }
    pub fn total(&self) -> u64 {
        self.total
    }
}
/// Metadata-only binding, not a body or durable receipt. Not Clone/Copy.
/// The lifetime belongs only to the capability, not temporary response headers.
pub struct MetadataValidated<'cap> {
    capability: &'cap RangeCapability,
    range: ByteRange,
}
impl MetadataValidated<'_> {
    pub fn range(&self) -> ByteRange {
        self.range
    }
    pub fn expected_body_length(&self) -> u64 {
        self.range.length()
    }
    pub fn object_key(&self) -> &str {
        self.capability.object_key()
    }
    pub fn total(&self) -> u64 {
        self.capability.total()
    }
}

/// Fixed errors contain no response, URL, identity, or I/O details.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SegmentBodyError {
    TooLong,
    ShortEof,
    Arithmetic,
    Cancelled,
    Aborted,
    AlreadyFinalized,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum BodyState {
    Open,
    Rejected(SegmentBodyError),
    Cancelled,
    Finalized,
}

fn checked_body_count(
    accepted: u64,
    additional: u64,
    expected: u64,
) -> Result<u64, SegmentBodyError> {
    let next = accepted
        .checked_add(additional)
        .ok_or(SegmentBodyError::Arithmetic)?;
    if next > expected {
        return Err(SegmentBodyError::TooLong);
    }
    Ok(next)
}

/// Pure bounded counter and digest over accepted input bytes, never disk bytes.
/// Construction consumes a metadata binding; no arbitrary length constructor.
/// A caller MUST push before writing the same chunk, abort on read/write failure,
/// and stop pulling after rejection. Earlier writes are not rolled back. A reader
/// may already have prefetched overrun bytes; this validator cannot undo that.
/// Reaching the expected length is not EOF. No filesystem or publication occurs.
/// Borrowed bindings are not a general `'static` task/executor API.
pub struct SegmentBodyVerifier<'cap> {
    binding: Option<MetadataValidated<'cap>>,
    accepted: u64,
    digest: Option<sha2::Sha256>,
    state: BodyState,
}
impl<'cap> SegmentBodyVerifier<'cap> {
    pub fn new(binding: MetadataValidated<'cap>) -> Self {
        use sha2::Digest;
        Self {
            binding: Some(binding),
            accepted: 0,
            digest: Some(sha2::Sha256::new()),
            state: BodyState::Open,
        }
    }
    fn require_open(&self) -> Result<(), SegmentBodyError> {
        match self.state {
            BodyState::Open => Ok(()),
            BodyState::Rejected(e) => Err(e),
            BodyState::Cancelled => Err(SegmentBodyError::Cancelled),
            BodyState::Finalized => Err(SegmentBodyError::AlreadyFinalized),
        }
    }
    fn reject(&mut self, error: SegmentBodyError) -> SegmentBodyError {
        self.state = BodyState::Rejected(error);
        error
    }
    /// Whole-chunk admission before any hash/count mutation; empty is not EOF.
    /// Success is not evidence the caller wrote, flushed, or persisted these bytes.
    pub fn push(&mut self, chunk: &[u8]) -> Result<(), SegmentBodyError> {
        use sha2::Digest;
        self.require_open()?;
        let n =
            u64::try_from(chunk.len()).map_err(|_| self.reject(SegmentBodyError::Arithmetic))?;
        let expected = self
            .binding
            .as_ref()
            .expect("open binding")
            .expected_body_length();
        let next = checked_body_count(self.accepted, n, expected).map_err(|e| self.reject(e))?;
        self.digest.as_mut().expect("open digest").update(chunk);
        self.accepted = next;
        Ok(())
    }
    /// Caller-observed cancellation is permanent, even after the exact length.
    pub fn cancel(&mut self) -> Result<(), SegmentBodyError> {
        self.require_open()?;
        self.state = BodyState::Cancelled;
        Ok(())
    }
    /// Report read/write failure; never report such failure as normal EOF.
    /// This pure layer cannot detect a caller forgetting to abort after failed I/O.
    pub fn abort(&mut self) -> Result<(), SegmentBodyError> {
        self.require_open()?;
        self.reject(SegmentBodyError::Aborted);
        Ok(())
    }
    /// Caller asserts normal EOF and its latest cancellation observation.
    /// This does not authenticate EOF or provide a concurrent cancel/publish fence.
    pub fn finish_eof(
        &mut self,
        cancel_observed: bool,
    ) -> Result<ValidatedSegment<'cap>, SegmentBodyError> {
        use sha2::Digest;
        self.require_open()?;
        if cancel_observed {
            self.cancel()?;
            return Err(SegmentBodyError::Cancelled);
        }
        let expected = self
            .binding
            .as_ref()
            .expect("open binding")
            .expected_body_length();
        if self.accepted != expected {
            return Err(self.reject(if self.accepted < expected {
                SegmentBodyError::ShortEof
            } else {
                SegmentBodyError::TooLong
            }));
        }
        let digest = self.digest.take().expect("open digest").finalize().into();
        let binding = self.binding.take().expect("open binding");
        self.state = BodyState::Finalized;
        Ok(ValidatedSegment {
            binding,
            observed_body_length: self.accepted,
            actual_segment_sha256: digest,
        })
    }
}

/// Exact accepted body length + observed digest ONLY. No file, durable receipt,
/// publication, or expected-content hash match. A segment SHA-256 cannot replace
/// a whole-file MD5. Caller-asserted metadata/body association is not authenticated.
/// Private fields and no Clone/Copy/Deserialize prevent safe external construction
/// or duplication, not dishonest caller assertions or unsafe code.
pub struct ValidatedSegment<'cap> {
    binding: MetadataValidated<'cap>,
    observed_body_length: u64,
    actual_segment_sha256: [u8; 32],
}
impl ValidatedSegment<'_> {
    pub fn range(&self) -> ByteRange {
        self.binding.range()
    }
    pub fn object_key(&self) -> &str {
        self.binding.object_key()
    }
    pub fn total(&self) -> u64 {
        self.binding.total()
    }
    pub fn observed_body_length(&self) -> u64 {
        self.observed_body_length
    }
    pub fn actual_segment_sha256(&self) -> &[u8; 32] {
        &self.actual_segment_sha256
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RangeError {
    InvalidRange,
    InvalidObject,
    ObjectKeyMismatch,
    UnsafeResponse,
    Status,
    ContentRange,
    RangeMismatch,
    StrongEtag,
    IdentityMismatch,
    Encoding,
    ContentLength,
}
fn decimal(bytes: &[u8]) -> Option<u64> {
    if bytes.is_empty() || !bytes.iter().all(u8::is_ascii_digit) {
        return None;
    }
    std::str::from_utf8(bytes).ok()?.parse().ok()
}
fn single<'a>(values: &'a [&'a [u8]]) -> Option<&'a [u8]> {
    match values {
        [value] => Some(*value),
        _ => None,
    }
}
fn strict_range(raw: &[u8]) -> Option<(u64, u64, u64)> {
    let text = std::str::from_utf8(raw).ok()?;
    let (range, total) = text.strip_prefix("bytes ")?.split_once('/')?;
    let (start, end) = range.split_once('-')?;
    decimal(start.as_bytes())?;
    decimal(end.as_bytes())?;
    decimal(total.as_bytes())?;
    super::parse_range(text)
}
fn strong_tag(raw: &[u8]) -> bool {
    raw.len() >= 2
        && raw.first() == Some(&b'"')
        && raw.last() == Some(&b'"')
        && raw[1..raw.len() - 1]
            .iter()
            .all(|b| matches!(*b, 0x21 | 0x23..=0x7e | 0x80..=0xff))
}
fn validate<'a>(
    requested: ByteRange,
    total: u64,
    m: &'a ResponseMetadata<'a>,
) -> Result<&'a [u8], RangeError> {
    if total == 0 || requested.end_exclusive > total {
        return Err(RangeError::InvalidRange);
    }
    if m.redirected || m.challenge_or_access_denied || m.body_transformed {
        return Err(RangeError::UnsafeResponse);
    }
    if m.status != 206 {
        return Err(RangeError::Status);
    }
    let observed = single(m.content_ranges)
        .and_then(strict_range)
        .ok_or(RangeError::ContentRange)?;
    let end = requested
        .end_exclusive
        .checked_sub(1)
        .ok_or(RangeError::InvalidRange)?;
    if observed != (requested.start, end, total) {
        return Err(RangeError::RangeMismatch);
    }
    let tag = single(m.etags)
        .filter(|t| strong_tag(t))
        .ok_or(RangeError::StrongEtag)?;
    match m.content_encodings {
        [] => (),
        [encoding] if encoding.eq_ignore_ascii_case(b"identity") => (),
        _ => return Err(RangeError::Encoding),
    }
    match m.content_lengths {
        [] => (),
        [length] if decimal(length) == Some(requested.length()) => (),
        _ => return Err(RangeError::ContentLength),
    }
    Ok(tag)
}
pub fn validate_capability(
    request: &RangeRequestFacts<'_>,
    response: &ResponseMetadata<'_>,
) -> Result<RangeCapability, RangeError> {
    if request.object_key.is_empty()
        || request.object_key.len() > 256
        || request.object_key.chars().any(char::is_control)
    {
        return Err(RangeError::InvalidObject);
    }
    let tag = validate(request.requested, request.expected_total, response)?;
    Ok(RangeCapability {
        object_key: request.object_key.to_owned(),
        total: request.expected_total,
        strong_etag: tag.to_vec(),
    })
}
/// Current request key must follow `RangeRequestFacts::object_key`'s trusted
/// adapter contract. Exact bytes are compared; no identity normalization occurs.
pub fn validate_segment<'cap>(
    capability: &'cap RangeCapability,
    current_object_key: &str,
    requested: ByteRange,
    response: &ResponseMetadata<'_>,
) -> Result<MetadataValidated<'cap>, RangeError> {
    if current_object_key.as_bytes() != capability.object_key.as_bytes() {
        return Err(RangeError::ObjectKeyMismatch);
    }
    if validate(requested, capability.total, response)? != capability.strong_etag {
        return Err(RangeError::IdentityMismatch);
    }
    Ok(MetadataValidated {
        capability,
        range: requested,
    })
}

pub const EXPERIMENT_MAX_CONNECTIONS: u16 = 2;
#[derive(Clone, Copy, Debug)]
pub struct PlanPolicy {
    pub enabled: bool,
    pub min_chunk_size: u64,
    pub max_connections: u16,
}
impl Default for PlanPolicy {
    fn default() -> Self {
        Self {
            enabled: false,
            min_chunk_size: 8 * 1024 * 1024,
            max_connections: 2,
        }
    }
}
/// Advisory snapshot, NOT reservation. Concurrent planners may observe the same
/// tokens. Future callers must perform real shared global/source token admission
/// atomically and replan/wait if admission fails; no admission is implemented here.
#[derive(Clone, Copy, Debug)]
pub struct BudgetSnapshot {
    pub global_available: u16,
    pub source_available: u16,
}
/// Bound advisory plan, not a budget reservation or execution permission.
pub struct SegmentPlan<'cap> {
    capability: &'cap RangeCapability,
    policy: PlanPolicy,
    ranges: Vec<ByteRange>,
    tokens: u16,
}
impl SegmentPlan<'_> {
    pub fn ranges(&self) -> &[ByteRange] {
        &self.ranges
    }
    pub fn required_global_tokens(&self) -> u16 {
        self.tokens
    }
    pub fn required_source_tokens(&self) -> u16 {
        self.tokens
    }
    pub fn max_in_flight(&self) -> u16 {
        self.tokens
    }
}
#[derive(Debug, PartialEq, Eq)]
pub enum NoSplitReason {
    Disabled,
    UnknownSize,
    ZeroSize,
    UnprovenRange,
    BelowSplitThreshold,
}
pub enum PlanDecision<'cap> {
    Split(SegmentPlan<'cap>),
    NoSplit(NoSplitReason),
    Deferred,
}
#[derive(Debug, PartialEq, Eq)]
pub enum PlanError {
    InvalidPolicy,
    SizeMismatch,
    Arithmetic,
}
/// Constructs coverage, never download completion. No decision starts any I/O.
pub fn plan<'cap>(
    capability: Option<&'cap RangeCapability>,
    size: Option<u64>,
    policy: PlanPolicy,
    budget: BudgetSnapshot,
) -> Result<PlanDecision<'cap>, PlanError> {
    if policy.min_chunk_size == 0
        || !(1..=EXPERIMENT_MAX_CONNECTIONS).contains(&policy.max_connections)
    {
        return Err(PlanError::InvalidPolicy);
    }
    if !policy.enabled {
        return Ok(PlanDecision::NoSplit(NoSplitReason::Disabled));
    }
    let total = match size {
        None => return Ok(PlanDecision::NoSplit(NoSplitReason::UnknownSize)),
        Some(0) => return Ok(PlanDecision::NoSplit(NoSplitReason::ZeroSize)),
        Some(n) => n,
    };
    let Some(capability) = capability else {
        return Ok(PlanDecision::NoSplit(NoSplitReason::UnprovenRange));
    };
    if total != capability.total {
        return Err(PlanError::SizeMismatch);
    }
    let desired = u64::from(policy.max_connections).min(total / policy.min_chunk_size);
    if desired < 2 {
        return Ok(PlanDecision::NoSplit(NoSplitReason::BelowSplitThreshold));
    }
    let n = desired
        .min(u64::from(budget.global_available))
        .min(u64::from(budget.source_available));
    if n < 2 {
        return Ok(PlanDecision::Deferred);
    }
    let tokens = u16::try_from(n).map_err(|_| PlanError::Arithmetic)?;
    let mut ranges = Vec::with_capacity(usize::from(tokens));
    let (q, remainder) = (total / n, total % n);
    let mut cursor = 0u64;
    let mut sum = 0u64;
    for i in 0..n {
        let len = q
            .checked_add(u64::from(i < remainder))
            .ok_or(PlanError::Arithmetic)?;
        let end = cursor.checked_add(len).ok_or(PlanError::Arithmetic)?;
        if len < policy.min_chunk_size || end > total {
            return Err(PlanError::Arithmetic);
        }
        ranges.push(ByteRange::new(cursor, end).map_err(|_| PlanError::Arithmetic)?);
        cursor = end;
        sum = sum.checked_add(len).ok_or(PlanError::Arithmetic)?;
    }
    if cursor != total || sum != total {
        return Err(PlanError::Arithmetic);
    }
    Ok(PlanDecision::Split(SegmentPlan {
        capability,
        policy,
        ranges,
        tokens,
    }))
}

fn same_capability(a: &RangeCapability, b: &RangeCapability) -> bool {
    std::ptr::eq(a, b)
}

/// Fixed diagnostics contain no identity, validator, address, or body.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CoverageError {
    PlanCapabilityMismatch,
    InvalidPlan,
    SourceVersionWrong,
    Duplicate,
    Overlap,
    OutOfPlan,
    BodyLengthMismatch,
    Arithmetic,
    Missing,
}

fn checked_coverage_count(
    accepted: u64,
    additional: u64,
    total: u64,
) -> Result<u64, CoverageError> {
    accepted
        .checked_add(additional)
        .filter(|n| *n <= total)
        .ok_or(CoverageError::Arithmetic)
}

/// Fixed two-slot, same-capability collector. No I/O, admission, or digest aggregation.
/// Every accept error consumes its input and permanently seals this collector.
pub struct CoverageCollector<'cap> {
    capability: &'cap RangeCapability,
    ranges: [ByteRange; 2],
    seen: u8,
    accepted_bytes: u64,
    rejected: Option<CoverageError>,
}
impl<'cap> CoverageCollector<'cap> {
    /// Consumes a bound plan and revalidates its original policy and whole coverage.
    /// The planner's budget was only a snapshot, never a reservation or lease.
    pub fn new(
        capability: &'cap RangeCapability,
        plan: SegmentPlan<'cap>,
    ) -> Result<Self, CoverageError> {
        if !same_capability(capability, plan.capability) {
            return Err(CoverageError::PlanCapabilityMismatch);
        }
        let p = plan.policy;
        if !p.enabled
            || p.min_chunk_size == 0
            || p.max_connections != 2
            || p.max_connections > EXPERIMENT_MAX_CONNECTIONS
            || plan.tokens != 2
            || plan.ranges.len() != 2
            || capability.total == 0
        {
            return Err(CoverageError::InvalidPlan);
        }
        let ranges = [plan.ranges[0], plan.ranges[1]];
        let mut sum = 0u64;
        for r in ranges {
            let len = r
                .end_exclusive
                .checked_sub(r.start)
                .filter(|n| *n > 0)
                .ok_or(CoverageError::InvalidPlan)?;
            if len < p.min_chunk_size || r.end_exclusive > capability.total {
                return Err(CoverageError::InvalidPlan);
            }
            sum = sum.checked_add(len).ok_or(CoverageError::Arithmetic)?;
        }
        let q = capability.total / 2;
        let first = q
            .checked_add(capability.total % 2)
            .ok_or(CoverageError::Arithmetic)?;
        if ranges[0].start != 0
            || ranges[1].start != ranges[0].end_exclusive
            || ranges[1].end_exclusive != capability.total
            || sum != capability.total
            || ranges[0].length() != first
            || ranges[1].length() != q
        {
            return Err(CoverageError::InvalidPlan);
        }
        Ok(Self {
            capability,
            ranges,
            seen: 0,
            accepted_bytes: 0,
            rejected: None,
        })
    }
    fn admission(&self, segment: &ValidatedSegment<'cap>) -> Result<(u8, u64), CoverageError> {
        if let Some(error) = self.rejected {
            return Err(error);
        }
        if !same_capability(self.capability, segment.binding.capability) {
            return Err(CoverageError::SourceVersionWrong);
        }
        let range = segment.range();
        let Some(index) = self.ranges.iter().position(|r| *r == range) else {
            let overlap = self.ranges.iter().enumerate().any(|(i, r)| {
                self.seen & (1 << i) != 0
                    && range.start < r.end_exclusive
                    && r.start < range.end_exclusive
            });
            return Err(if overlap {
                CoverageError::Overlap
            } else {
                CoverageError::OutOfPlan
            });
        };
        let bit = 1 << index;
        if self.seen & bit != 0 {
            return Err(CoverageError::Duplicate);
        }
        if segment.observed_body_length != self.ranges[index].length() {
            return Err(CoverageError::BodyLengthMismatch);
        }
        let next = checked_coverage_count(
            self.accepted_bytes,
            segment.observed_body_length,
            self.capability.total,
        )?;
        Ok((bit, next))
    }
    /// Consumes even rejected inputs. Success discards the per-segment digest.
    pub fn accept(&mut self, segment: ValidatedSegment<'cap>) -> Result<(), CoverageError> {
        match self.admission(&segment) {
            Ok((bit, next)) => {
                self.seen |= bit;
                self.accepted_bytes = next;
                Ok(())
            }
            Err(error) => {
                self.rejected = Some(error);
                Err(error)
            }
        }
    }
    /// Consumes self even on Missing. Only all-complete, unrejected coverage succeeds.
    pub fn finish(self) -> Result<BodyCoverageComplete<'cap>, CoverageError> {
        if let Some(error) = self.rejected {
            return Err(error);
        }
        if self.seen != 0b11 {
            return Err(CoverageError::Missing);
        }
        if self.accepted_bytes != self.capability.total {
            return Err(CoverageError::BodyLengthMismatch);
        }
        Ok(BodyCoverageComplete {
            capability: self.capability,
            ranges: self.ranges,
            observed_body_length: self.accepted_bytes,
        })
    }
}

/// Caller-asserted body coverage only, NOT disk completion, durable receipt,
/// trusted expected-content match, or publication permission. No whole SHA/MD5.
/// Same-length wrong bytes can satisfy this proof. No segment digests are retained.
pub struct BodyCoverageComplete<'cap> {
    capability: &'cap RangeCapability,
    ranges: [ByteRange; 2],
    observed_body_length: u64,
}
impl BodyCoverageComplete<'_> {
    pub fn object_key(&self) -> &str {
        self.capability.object_key()
    }
    pub fn total(&self) -> u64 {
        self.capability.total()
    }
    pub fn ranges(&self) -> &[ByteRange] {
        &self.ranges
    }
    pub fn observed_body_length(&self) -> u64 {
        self.observed_body_length
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn coverage_plan(c: &RangeCapability) -> SegmentPlan<'_> {
        let PlanDecision::Split(p) = plan(Some(c), Some(c.total()), policy(2), budget()).unwrap()
        else {
            panic!()
        };
        p
    }
    fn collector(c: &RangeCapability) -> CoverageCollector<'_> {
        CoverageCollector::new(c, coverage_plan(c)).unwrap()
    }
    fn segment<'a>(c: &'a RangeCapability, start: u64, bytes: &[u8]) -> ValidatedSegment<'a> {
        let r = ByteRange::new(start, start + u64::try_from(bytes.len()).unwrap()).unwrap();
        let header = format!("bytes {}-{}/{}", start, r.end_exclusive() - 1, c.total());
        let headers = [header.as_bytes()];
        let tags = [c.strong_etag.as_slice()];
        let mut m = metadata();
        m.content_ranges = &headers;
        m.content_lengths = &[];
        m.etags = &tags;
        let ticket = validate_segment(c, c.object_key(), r, &m).unwrap();
        let mut v = SegmentBodyVerifier::new(ticket);
        v.push(bytes).unwrap();
        v.finish_eof(false).unwrap()
    }
    #[test]
    fn coverage_c1_success_and_order() {
        let c = capability(5);
        for reverse in [false, true] {
            let mut x = collector(&c);
            let mut segments = vec![segment(&c, 0, b"abc"), segment(&c, 3, b"de")];
            if reverse {
                segments.reverse();
            }
            for s in segments {
                x.accept(s).unwrap();
            }
            let done = x.finish().unwrap();
            assert_eq!(done.object_key(), "object");
            assert_eq!(done.total(), 5);
            assert_eq!(done.observed_body_length(), 5);
            assert_eq!(
                done.ranges(),
                &[ByteRange::new(0, 3).unwrap(), ByteRange::new(3, 5).unwrap()]
            );
        }
    }
    #[test]
    fn coverage_c2_instance_identity() {
        let a = capability(5);
        for variant in 0..3 {
            let mut b = capability(5);
            if variant == 1 {
                b.strong_etag = b"\"v2\"".to_vec();
            }
            if variant == 2 {
                b.object_key = "object/auth-b".to_owned();
            }
            assert!(matches!(
                CoverageCollector::new(&b, coverage_plan(&a)),
                Err(CoverageError::PlanCapabilityMismatch)
            ));
            let mut x = collector(&a);
            x.accept(segment(&a, 0, b"abc")).unwrap();
            assert_eq!(
                x.accept(segment(&b, 0, b"abc")),
                Err(CoverageError::SourceVersionWrong)
            );
            assert!(matches!(x.finish(), Err(CoverageError::SourceVersionWrong)));
        }
    }
    #[test]
    fn coverage_c3_plan_revalidation() {
        let c = capability(5);
        // Deliberate private corruption: not an external safe construction API.
        for variant in 0..22 {
            let mut p = coverage_plan(&c);
            match variant {
                0 => p.policy.enabled = false,
                1 => p.policy.min_chunk_size = 0,
                2 => p.policy.min_chunk_size = 3,
                3..=5 => p.policy.max_connections = [0, 1, 3][variant - 3],
                6..=8 => p.tokens = [0, 1, 3][variant - 6],
                9 => p.ranges.clear(),
                10 => {
                    p.ranges.pop();
                }
                11 => p.ranges.push(p.ranges[0]),
                12 => p.ranges[1].start = 4,
                13 => p.ranges[1].start = 2,
                14 => p.ranges[1] = p.ranges[0],
                15 => p.ranges.swap(0, 1),
                16 => p.ranges[1].end_exclusive = 6,
                17 => {
                    p.ranges[0].end_exclusive = 2;
                    p.ranges[1].start = 2;
                }
                18 => p.ranges[0].start = 3,
                19 => p.ranges[0].start = 4,
                20 => p.ranges[0].start = 1,
                21 => p.ranges[1].end_exclusive = 4,
                _ => unreachable!(),
            }
            assert!(
                matches!(
                    CoverageCollector::new(&c, p),
                    Err(CoverageError::InvalidPlan)
                ),
                "variant {variant}"
            );
        }
        assert!(matches!(
            plan(Some(&c), Some(5), PlanPolicy::default(), budget()),
            Ok(PlanDecision::NoSplit(NoSplitReason::Disabled))
        ));
        assert!(matches!(
            plan(
                Some(&c),
                Some(5),
                policy(2),
                BudgetSnapshot {
                    global_available: 1,
                    source_available: 2
                }
            ),
            Ok(PlanDecision::Deferred)
        ));
        // Reusing the same budget succeeds: no reservation/admission is performed.
        for _ in 0..2 {
            assert!(CoverageCollector::new(&c, coverage_plan(&c)).is_ok());
        }
    }
    #[test]
    fn coverage_c4_range_rejections_atomic() {
        let c = capability(5);
        for (start, bytes, error, prior) in [
            (0, b"abc".as_slice(), CoverageError::Duplicate, true),
            (2, b"cd", CoverageError::Overlap, true),
            (3, b"d", CoverageError::OutOfPlan, true),
            (2, b"cd", CoverageError::OutOfPlan, false),
        ] {
            let mut x = collector(&c);
            if prior {
                x.accept(segment(&c, 0, b"abc")).unwrap();
            }
            let before = (x.seen, x.accepted_bytes, x.ranges);
            assert_eq!(x.accept(segment(&c, start, bytes)), Err(error));
            assert_eq!((x.seen, x.accepted_bytes, x.ranges), before);
            assert!(matches!(x.finish(),Err(e) if e==error));
        }
    }
    #[test]
    fn coverage_c5_missing_and_sealing() {
        let c = capability(5);
        for count in 0..2 {
            let mut x = collector(&c);
            if count == 1 {
                x.accept(segment(&c, 0, b"abc")).unwrap();
            }
            assert!(matches!(x.finish(), Err(CoverageError::Missing)));
        }
        let mut x = collector(&c);
        x.accept(segment(&c, 0, b"abc")).unwrap();
        x.accept(segment(&c, 3, b"de")).unwrap();
        assert_eq!(
            x.accept(segment(&c, 0, b"abc")),
            Err(CoverageError::Duplicate)
        );
        assert!(matches!(x.finish(), Err(CoverageError::Duplicate)));
        let mut x = collector(&c);
        assert_eq!(
            x.accept(segment(&c, 3, b"d")),
            Err(CoverageError::OutOfPlan)
        );
        assert_eq!(
            x.accept(segment(&c, 0, b"abc")),
            Err(CoverageError::OutOfPlan)
        );
        let other = capability(5);
        assert_eq!(
            x.accept(segment(&other, 0, b"abc")),
            Err(CoverageError::OutOfPlan)
        );
        assert_eq!((x.seen, x.accepted_bytes), (0, 0));
        assert!(matches!(x.finish(), Err(CoverageError::OutOfPlan)));
    }
    #[test]
    fn coverage_c6_arithmetic_and_bounded_storage() {
        assert_eq!(
            checked_coverage_count(u64::MAX - 1, 1, u64::MAX),
            Ok(u64::MAX)
        );
        assert_eq!(
            checked_coverage_count(u64::MAX, 1, u64::MAX),
            Err(CoverageError::Arithmetic)
        );
        assert_eq!(
            checked_coverage_count(3, 3, 5),
            Err(CoverageError::Arithmetic)
        );
        for total in [u64::MAX, u64::MAX - 1] {
            let c = capability(total);
            let x = collector(&c);
            assert_eq!(x.ranges.len(), 2);
            assert_eq!(x.accepted_bytes, 0);
            assert_eq!(
                x.ranges[0].length().checked_add(x.ranges[1].length()),
                Some(total)
            );
        }
        for total in 4..257 {
            let c = capability(total);
            let x = collector(&c);
            assert_eq!(x.ranges[0].start(), 0);
            assert_eq!(x.ranges[0].end_exclusive(), x.ranges[1].start());
            assert_eq!(x.ranges[1].end_exclusive(), total);
        }
        let c = capability(u64::MAX);
        let mut p = coverage_plan(&c);
        p.ranges = [ByteRange::new(0, u64::MAX).unwrap(); 2].to_vec();
        assert!(matches!(
            CoverageCollector::new(&c, p),
            Err(CoverageError::Arithmetic)
        ));
    }
    #[test]
    fn coverage_c7_lifetime_legal_counterpart() {
        // segment() drops its metadata and verifier; new consumes the plan.
        let c = capability(5);
        let done = {
            let mut x = collector(&c);
            x.accept(segment(&c, 0, b"abc")).unwrap();
            x.accept(segment(&c, 3, b"de")).unwrap();
            x.finish().unwrap()
        };
        assert_eq!(done.total(), 5);
        assert_eq!(done.observed_body_length(), 5);
    }
    #[test]
    fn coverage_c8_proof_limits_and_defense() {
        let c = capability(5);
        for bytes in [b"abc", b"XYZ"] {
            let mut x = collector(&c);
            x.accept(segment(&c, 0, bytes)).unwrap();
            x.accept(segment(&c, 3, b"de")).unwrap();
            assert_eq!(x.finish().unwrap().observed_body_length(), 5);
        }
        let mut x = collector(&c);
        let mut s = segment(&c, 0, b"abc");
        s.observed_body_length = 2; // Private fault injection only.
        assert_eq!(x.accept(s), Err(CoverageError::BodyLengthMismatch));
        assert_eq!((x.seen, x.accepted_bytes), (0, 0));
        assert!(matches!(x.finish(), Err(CoverageError::BodyLengthMismatch)));
        for e in [
            CoverageError::PlanCapabilityMismatch,
            CoverageError::InvalidPlan,
            CoverageError::SourceVersionWrong,
            CoverageError::Duplicate,
            CoverageError::Overlap,
            CoverageError::OutOfPlan,
            CoverageError::BodyLengthMismatch,
            CoverageError::Arithmetic,
            CoverageError::Missing,
        ] {
            let text = format!("{e:?}");
            assert!(!text.contains(c.object_key()));
            assert!(!text.contains("v1"));
        }
    }
    fn body_ticket(c: &RangeCapability, cl: bool) -> MetadataValidated<'_> {
        let mut m = metadata();
        m.content_ranges = &[b"bytes 11-13/21"];
        m.content_lengths = if cl { &[b"3"] } else { &[] };
        validate_segment(c, "object", ByteRange::new(11, 14).unwrap(), &m).unwrap()
    }
    fn actual(v: &SegmentBodyVerifier<'_>) -> (u64, [u8; 32]) {
        use sha2::Digest;
        (
            v.accepted,
            v.digest.as_ref().unwrap().clone().finalize().into(),
        )
    }
    #[test]
    fn body_g1_binding_chain() {
        let c = capability(21);
        let t = body_ticket(&c, true);
        assert_eq!(t.object_key(), "object");
        assert_eq!(t.total(), 21);
        assert_eq!(t.range(), ByteRange::new(11, 14).unwrap());
        let mut m = metadata();
        m.content_ranges = &[b"bytes 11-13/21"];
        m.content_lengths = &[b"3"];
        for key in ["other", "Object", "object ", "", "object/auth-b"] {
            assert!(matches!(
                validate_segment(&c, key, t.range(), &m),
                Err(RangeError::ObjectKeyMismatch)
            ));
        }
    }
    #[test]
    fn body_g2_exact_and_chunk_invariant() {
        let c = capability(21);
        let expected = [
            0xba, 0x78, 0x16, 0xbf, 0x8f, 0x01, 0xcf, 0xea, 0x41, 0x41, 0x40, 0xde, 0x5d, 0xae,
            0x22, 0x23, 0xb0, 0x03, 0x61, 0xa3, 0x96, 0x17, 0x7a, 0x9c, 0xb4, 0x10, 0xff, 0x61,
            0xf2, 0x00, 0x15, 0xad,
        ];
        for chunks in [vec![b"abc".as_slice()], vec![b"", b"a", b"", b"bc", b""]] {
            let mut v = SegmentBodyVerifier::new(body_ticket(&c, true));
            for chunk in chunks {
                v.push(chunk).unwrap();
            }
            assert_eq!(v.state, BodyState::Open);
            let done = v.finish_eof(false).unwrap();
            assert_eq!(done.observed_body_length(), 3);
            assert_eq!(done.actual_segment_sha256(), &expected);
            assert_eq!(done.range(), ByteRange::new(11, 14).unwrap());
            assert_eq!(done.object_key(), "object");
            assert_eq!(done.total(), 21);
        }
    }
    #[test]
    fn body_g3_missing_content_length() {
        let c = capability(21);
        for (bytes, error) in [
            (b"abc".as_slice(), None),
            (b"ab", Some(SegmentBodyError::ShortEof)),
            (b"abcd", Some(SegmentBodyError::TooLong)),
        ] {
            let mut v = SegmentBodyVerifier::new(body_ticket(&c, false));
            let outcome = v.push(bytes).and_then(|()| v.finish_eof(false).map(|_| ()));
            assert_eq!(outcome, error.map_or(Ok(()), Err));
        }
    }
    #[test]
    fn body_g4_short_eof_is_terminal() {
        let c = capability(21);
        for n in 0..3 {
            let mut v = SegmentBodyVerifier::new(body_ticket(&c, true));
            v.push(&b"abc"[..n]).unwrap();
            assert!(matches!(
                v.finish_eof(false),
                Err(SegmentBodyError::ShortEof)
            ));
            assert_eq!(v.push(b"abc"), Err(SegmentBodyError::ShortEof));
            assert!(matches!(
                v.finish_eof(false),
                Err(SegmentBodyError::ShortEof)
            ));
        }
    }
    #[test]
    fn body_g5_overrun_rejects_whole_chunk() {
        let c = capability(21);
        let mut v = SegmentBodyVerifier::new(body_ticket(&c, true));
        let mut sink = Vec::new();
        let mut pulls = 0;
        let chunks = [b"a".as_slice(), b"bcd", b"sentinel"];
        let mut before = actual(&v);
        for chunk in chunks {
            pulls += 1;
            before = actual(&v);
            if v.push(chunk).is_err() {
                break;
            }
            sink.extend_from_slice(chunk);
        }
        assert_eq!(pulls, 2);
        assert_eq!(sink, b"a");
        assert_eq!(actual(&v), before);
        assert_eq!(v.push(b""), Err(SegmentBodyError::TooLong));
        assert!(matches!(
            v.finish_eof(false),
            Err(SegmentBodyError::TooLong)
        ));
        let mut v = SegmentBodyVerifier::new(body_ticket(&c, true));
        let before = actual(&v);
        assert_eq!(v.push(b"abcd"), Err(SegmentBodyError::TooLong));
        assert_eq!(actual(&v), before);
    }
    #[test]
    fn body_g6_trailing_bytes_stop_pulls() {
        let c = capability(21);
        let mut v = SegmentBodyVerifier::new(body_ticket(&c, true));
        let mut pulls = 0;
        let mut sink = Vec::new();
        let mut iter = [b"abc".as_slice(), b"x", b"sentinel"].into_iter();
        loop {
            pulls += 1;
            let chunk = iter.next().unwrap();
            if v.push(chunk).is_err() {
                break;
            }
            sink.extend_from_slice(chunk);
        }
        assert_eq!(pulls, 2);
        assert_eq!(sink, b"abc");
        assert!(matches!(
            v.finish_eof(false),
            Err(SegmentBodyError::TooLong)
        ));
    }
    #[test]
    fn body_g7_cancel_and_abort_are_terminal() {
        let c = capability(21);
        for n in 0..=3 {
            for aborted in [false, true] {
                let mut v = SegmentBodyVerifier::new(body_ticket(&c, true));
                v.push(&b"abc"[..n]).unwrap();
                let error = if aborted {
                    v.abort().unwrap();
                    SegmentBodyError::Aborted
                } else {
                    v.cancel().unwrap();
                    SegmentBodyError::Cancelled
                };
                assert_eq!(v.push(b""), Err(error));
                assert_eq!(v.push(b"abc"), Err(error));
                assert!(matches!(v.finish_eof(false), Err(e) if e == error));
                assert_eq!(v.cancel(), Err(error));
                assert_eq!(v.abort(), Err(error));
            }
            let mut v = SegmentBodyVerifier::new(body_ticket(&c, true));
            v.push(&b"abc"[..n]).unwrap();
            assert!(matches!(
                v.finish_eof(true),
                Err(SegmentBodyError::Cancelled)
            ));
            assert!(matches!(
                v.finish_eof(false),
                Err(SegmentBodyError::Cancelled)
            ));
        }
    }
    #[test]
    fn body_g8_finalized_is_sealed() {
        let c = capability(21);
        let mut v = SegmentBodyVerifier::new(body_ticket(&c, true));
        v.push(b"abc").unwrap();
        let result = v.finish_eof(false).unwrap();
        assert!(matches!(
            v.finish_eof(false),
            Err(SegmentBodyError::AlreadyFinalized)
        ));
        assert!(matches!(
            v.finish_eof(true),
            Err(SegmentBodyError::AlreadyFinalized)
        ));
        for chunk in [b"".as_slice(), b"x"] {
            assert_eq!(v.push(chunk), Err(SegmentBodyError::AlreadyFinalized));
        }
        assert_eq!(v.cancel(), Err(SegmentBodyError::AlreadyFinalized));
        assert_eq!(v.abort(), Err(SegmentBodyError::AlreadyFinalized));
        assert_eq!(result.observed_body_length(), 3);
    }
    #[test]
    fn body_g9_checked_arithmetic_and_high_offset() {
        assert_eq!(checked_body_count(u64::MAX - 1, 1, u64::MAX), Ok(u64::MAX));
        assert_eq!(
            checked_body_count(u64::MAX, 1, u64::MAX),
            Err(SegmentBodyError::Arithmetic)
        );
        assert_eq!(checked_body_count(2, 2, 3), Err(SegmentBodyError::TooLong));
        let c = capability(u64::MAX);
        let r = ByteRange::new(u64::MAX - 3, u64::MAX).unwrap();
        let header = format!("bytes {}-{}/{}", r.start(), u64::MAX - 1, u64::MAX);
        let headers = [header.as_bytes()];
        let mut m = metadata();
        m.content_ranges = &headers;
        m.content_lengths = &[b"3"];
        let mut v = SegmentBodyVerifier::new(validate_segment(&c, "object", r, &m).unwrap());
        v.push(b"abc").unwrap();
        assert_eq!(v.finish_eof(false).unwrap().observed_body_length(), 3);
    }
    #[test]
    fn body_g10_digest_boundaries_and_no_expected_hash() {
        use sha2::Digest;
        let bytes: Vec<u8> = (0..128).collect();
        let expected: [u8; 32] = sha2::Sha256::digest(&bytes).into();
        let c = capability(128);
        for cuts in [vec![63, 1, 64], vec![64, 64], vec![1; 128]] {
            let mut m = metadata();
            m.content_ranges = &[b"bytes 0-127/128"];
            m.content_lengths = &[];
            let mut v = SegmentBodyVerifier::new(
                validate_segment(&c, "object", ByteRange::new(0, 128).unwrap(), &m).unwrap(),
            );
            let mut cursor = 0;
            for size in cuts {
                v.push(&bytes[cursor..cursor + size]).unwrap();
                cursor += size;
            }
            assert_eq!(
                v.finish_eof(false).unwrap().actual_segment_sha256(),
                &expected
            );
        }
        let c = capability(21);
        let mut a = SegmentBodyVerifier::new(body_ticket(&c, true));
        let mut b = SegmentBodyVerifier::new(body_ticket(&c, true));
        a.push(b"abc").unwrap();
        b.push(b"abd").unwrap();
        assert_ne!(
            a.finish_eof(false).unwrap().actual_segment_sha256(),
            b.finish_eof(false).unwrap().actual_segment_sha256()
        );
    }
    fn metadata() -> ResponseMetadata<'static> {
        ResponseMetadata {
            status: 206,
            content_ranges: &[b"bytes 0-0/21"],
            etags: &[b"\"v1\""],
            content_encodings: &[],
            content_lengths: &[b"1"],
            redirected: false,
            challenge_or_access_denied: false,
            body_transformed: false,
        }
    }
    fn capability(total: u64) -> RangeCapability {
        let range = format!("bytes 0-0/{total}");
        let headers = [range.as_bytes()];
        let mut m = metadata();
        m.content_ranges = &headers;
        validate_capability(
            &RangeRequestFacts {
                object_key: "object",
                requested: ByteRange::new(0, 1).unwrap(),
                expected_total: total,
            },
            &m,
        )
        .unwrap()
    }
    fn policy(min: u64) -> PlanPolicy {
        PlanPolicy {
            enabled: true,
            min_chunk_size: min,
            max_connections: 2,
        }
    }
    fn budget() -> BudgetSnapshot {
        BudgetSnapshot {
            global_available: 2,
            source_available: 2,
        }
    }
    #[test]
    fn rejects_different_object_key_with_identical_headers() {
        let c = capability(21);
        let r = ByteRange::new(0, 1).unwrap();
        assert!(validate_segment(&c, "object", r, &metadata()).is_ok());
        for key in ["different-object", "Object", "object ", ""] {
            assert!(matches!(
                validate_segment(&c, key, r, &metadata()),
                Err(RangeError::ObjectKeyMismatch)
            ));
        }
    }
    #[test]
    fn exact_206_identity_binding_and_metadata_only() {
        let c = capability(21);
        let mut m = metadata();
        m.content_ranges = &[b"bytes 11-20/21"];
        m.content_lengths = &[];
        let r = ByteRange::new(11, 21).unwrap();
        let validated: MetadataValidated = validate_segment(&c, "object", r, &m).unwrap();
        assert_eq!(validated.range(), r);
        assert_eq!(validated.expected_body_length(), 10);
        m.etags = &[b"\"v2\""];
        assert!(matches!(
            validate_segment(&c, "object", r, &m),
            Err(RangeError::IdentityMismatch)
        ));
        m.etags = &[b"\"v1\""];
        m.content_ranges = &[b"bytes 11-20/22"];
        assert!(matches!(
            validate_segment(&c, "object", r, &m),
            Err(RangeError::RangeMismatch)
        ));
    }
    #[test]
    fn metadata_rejection_matrix() {
        let facts = RangeRequestFacts {
            object_key: "object",
            requested: ByteRange::new(0, 1).unwrap(),
            expected_total: 21,
        };
        let rejected = |m: ResponseMetadata<'_>| assert!(validate_capability(&facts, &m).is_err());
        for status in [200, 302, 403, 429, 503, 416] {
            let mut m = metadata();
            m.status = status;
            rejected(m);
        }
        for raw in [
            b"bytes 1-1/21".as_slice(),
            b"bytes 0-1/21",
            b"bytes 0-0/*",
            b"bytes +0-0/21",
            b"bytes 0-0/18446744073709551616",
            b"bytes 0-0/21 ",
            b"bytes 0-0/20",
        ] {
            let headers = [raw];
            let mut m = metadata();
            m.content_ranges = &headers;
            rejected(m);
        }
        for raw in [
            b"W/\"v1\"".as_slice(),
            b"\"a\"b\"",
            b"\"a b\"",
            b"\"a\nb\"",
            b"\"v1\", \"v2\"",
        ] {
            let headers = [raw];
            let mut m = metadata();
            m.etags = &headers;
            rejected(m);
        }
        let mut m = metadata();
        m.etags = &[];
        rejected(m);
        let mut m = metadata();
        m.etags = &[b"\"a\"", b"\"a\""];
        rejected(m);
        let mut m = metadata();
        m.content_ranges = &[];
        rejected(m);
        let mut m = metadata();
        m.content_ranges = &[b"bytes 0-0/21", b"bytes 0-0/21"];
        rejected(m);
        for values in [
            &[b"gzip".as_slice()][..],
            &[b"identity".as_slice(), b"identity".as_slice()][..],
            &[b"identity, identity".as_slice()][..],
            &[b"".as_slice()][..],
        ] {
            let mut m = metadata();
            m.content_encodings = values;
            rejected(m);
        }
        for values in [
            &[b"2".as_slice()][..],
            &[b"1".as_slice(), b"1".as_slice()][..],
            &[b"+1".as_slice()][..],
        ] {
            let mut m = metadata();
            m.content_lengths = values;
            rejected(m);
        }
        for which in 0..3 {
            let mut m = metadata();
            m.redirected = which == 0;
            m.challenge_or_access_denied = which == 1;
            m.body_transformed = which == 2;
            rejected(m);
        }
        for tag in [b"\"\"".as_slice(), b"\"\x80\xff\""] {
            let headers = [tag];
            let mut m = metadata();
            m.etags = &headers;
            m.content_lengths = &[];
            m.content_encodings = &[b"IDENTITY"];
            assert!(validate_capability(&facts, &m).is_ok());
        }
    }
    #[test]
    fn deterministic_coverage_and_thresholds() {
        for total in 1..=257 {
            let c = capability(total);
            for min in 1..=33 {
                for cap in 1..=2 {
                    let p = PlanPolicy {
                        max_connections: cap,
                        ..policy(min)
                    };
                    let result = plan(Some(&c), Some(total), p, budget()).unwrap();
                    let again = plan(Some(&c), Some(total), p, budget()).unwrap();
                    match (&result, &again) {
                        (PlanDecision::Split(a), PlanDecision::Split(b)) => {
                            assert_eq!(a.ranges(), b.ranges());
                            assert_eq!(a.required_global_tokens(), b.required_global_tokens());
                            assert_eq!(a.required_source_tokens(), b.required_source_tokens());
                            assert_eq!(a.max_in_flight(), b.max_in_flight());
                        }
                        (PlanDecision::NoSplit(a), PlanDecision::NoSplit(b)) => assert_eq!(a, b),
                        (PlanDecision::Deferred, PlanDecision::Deferred) => (),
                        _ => panic!("nondeterministic decision"),
                    }
                    if let PlanDecision::Split(s) = result {
                        let mut cursor = 0;
                        let mut sum = 0u64;
                        for r in s.ranges() {
                            assert_eq!(r.start(), cursor);
                            assert!(r.length() >= min);
                            cursor = r.end_exclusive();
                            sum = sum.checked_add(r.length()).unwrap();
                        }
                        assert_eq!(cursor, total);
                        assert_eq!(sum, total);
                        assert!(s.ranges().len() <= usize::from(cap));
                    } else {
                        assert!(cap < 2 || total / min < 2);
                    }
                }
            }
        }
        let c = capability(21);
        let PlanDecision::Split(s) = plan(Some(&c), Some(21), policy(10), budget()).unwrap() else {
            panic!()
        };
        assert_eq!(
            s.ranges(),
            &[
                ByteRange::new(0, 11).unwrap(),
                ByteRange::new(11, 21).unwrap()
            ]
        );
    }
    #[test]
    fn u64_boundaries_unknown_and_zero() {
        assert!(ByteRange::new(1, 1).is_err());
        assert!(ByteRange::new(2, 1).is_err());
        for total in [u64::MAX, u64::MAX - 1] {
            let c = capability(total);
            let PlanDecision::Split(s) = plan(Some(&c), Some(total), policy(1), budget()).unwrap()
            else {
                panic!()
            };
            assert_eq!(s.ranges().last().unwrap().end_exclusive(), total);
            assert_eq!(
                s.ranges()[0].length().checked_add(s.ranges()[1].length()),
                Some(total)
            );
            assert!(matches!(
                plan(Some(&c), Some(total), policy(u64::MAX), budget()),
                Ok(PlanDecision::NoSplit(_))
            ));
        }
        let c = capability(21);
        for size in [None, Some(0)] {
            assert!(matches!(
                plan(Some(&c), size, policy(1), budget()),
                Ok(PlanDecision::NoSplit(_))
            ));
        }
        assert!(matches!(
            plan(Some(&c), Some(22), policy(1), budget()),
            Err(PlanError::SizeMismatch)
        ));
        assert!(matches!(
            plan(None, Some(21), policy(1), budget()),
            Ok(PlanDecision::NoSplit(NoSplitReason::UnprovenRange))
        ));
        assert!(
            validate_segment(&c, "object", ByteRange::new(0, 22).unwrap(), &metadata()).is_err()
        );
    }
    #[test]
    fn default_off_and_budget_are_not_admission() {
        let c = capability(21);
        assert_eq!(PlanPolicy::default().min_chunk_size, 8 * 1024 * 1024);
        assert!(matches!(
            plan(Some(&c), Some(21), PlanPolicy::default(), budget()),
            Ok(PlanDecision::NoSplit(NoSplitReason::Disabled))
        ));
        for cap in [0, 3, u16::MAX] {
            assert!(matches!(
                plan(
                    Some(&c),
                    Some(21),
                    PlanPolicy {
                        max_connections: cap,
                        ..policy(1)
                    },
                    budget()
                ),
                Err(PlanError::InvalidPolicy)
            ));
        }
        assert!(matches!(
            plan(Some(&c), Some(21), policy(0), budget()),
            Err(PlanError::InvalidPolicy)
        ));
        for (global_available, source_available) in [(0, 2), (1, 2), (2, 1)] {
            assert!(matches!(
                plan(
                    Some(&c),
                    Some(21),
                    policy(1),
                    BudgetSnapshot {
                        global_available,
                        source_available
                    }
                ),
                Ok(PlanDecision::Deferred)
            ));
        }
        let PlanDecision::Split(s) = plan(Some(&c), Some(21), policy(1), budget()).unwrap() else {
            panic!()
        };
        assert_eq!(s.required_global_tokens(), 2);
        assert_eq!(s.required_source_tokens(), 2);
        assert_eq!(s.max_in_flight(), 2);
    }
}
