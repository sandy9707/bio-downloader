//! Private pure display-rate primitive for the host adapter.
//!
//! Caller supplies a trusted, same-origin monotonic Duration (never IPC/wall time).
//! Positive deltas go into floor(now / 250ms); current + previous 15 buckets / 4s.
//! This quantized window can evict a sample up to 250ms early, not exact rolling 4s.
//! Warmup always uses the full denominator. No network, scheduler, running-state,
//! stale-communication inference or serialization here.

use std::time::Duration;

const WINDOW: Duration = Duration::from_secs(4);
const BUCKET_NANOS: u128 = 250_000_000;
const BUCKET_COUNT: usize = 16;

/// Opaque fixed-width identity tokens. A future adapter must ensure collision-free
/// mapping of its epoch/task/generation/attempt; no host identifiers are wired yet.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct SamplingIdentity {
    pub(super) process_epoch: u128,
    pub(super) task_id: u128,
    pub(super) generation: u64,
    pub(super) attempt: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum SamplerStatus {
    NoSample,
    WarmingUp,
    Fresh,
    NoProgress,
    ClockRegression,
}

#[derive(Debug)]
pub(super) struct SamplerReading {
    pub(super) rate_bps: f64,
    pub(super) sample_age: Option<Duration>,
    pub(super) last_progress_age: Option<Duration>,
    pub(super) status: SamplerStatus,
}

impl SamplerReading {
    fn empty(status: SamplerStatus) -> Self {
        Self {
            rate_bps: 0.0,
            sample_age: None,
            last_progress_age: None,
            status,
        }
    }
}

#[derive(Clone, Copy, Default)]
struct Bucket {
    number: Option<u128>,
    bytes: u64,
}

#[derive(Clone)]
struct Baseline {
    identity: SamplingIdentity,
    started: Duration,
    sampled: Duration,
    bytes: u64,
    progressed: Option<Duration>,
}

#[derive(Clone, Default)]
pub(super) struct RateSampler {
    buckets: [Bucket; BUCKET_COUNT],
    baseline: Option<Baseline>,
    watermark: Option<Duration>,
}

impl RateSampler {
    pub(super) fn reset(&mut self) {
        *self = Self::default();
    }

    fn rebase(&mut self, identity: SamplingIdentity, now: Duration, bytes: u64) {
        self.reset();
        self.baseline = Some(Baseline {
            identity,
            started: now,
            sampled: now,
            bytes,
            progressed: None,
        });
        self.watermark = Some(now);
    }

    /// No floating-point subtraction: even absolute bytes > 2^53 retain 1-byte deltas.
    pub(super) fn observe(&mut self, identity: SamplingIdentity, now: Duration, bytes: u64) {
        let rebase = self
            .baseline
            .as_ref()
            .is_none_or(|base| base.identity != identity || bytes < base.bytes)
            || self.watermark.is_some_and(|last| now < last);
        if rebase {
            self.rebase(identity, now, bytes);
            return;
        }
        self.advance(now);
        // Baseline presence follows from the rebase guard above.
        if let Some(base) = self.baseline.as_mut() {
            let delta = bytes.saturating_sub(base.bytes);
            base.bytes = bytes;
            base.sampled = now;
            if delta > 0 {
                base.progressed = Some(now);
                let number = now.as_nanos() / BUCKET_NANOS;
                let bucket = &mut self.buckets[(number % BUCKET_COUNT as u128) as usize];
                if bucket.number != Some(number) {
                    *bucket = Bucket {
                        number: Some(number),
                        bytes: 0,
                    };
                }
                bucket.bytes = bucket.bytes.saturating_add(delta);
            }
        }
    }

    /// Mutates only internal expiry/watermark. Rejected backward reads do not mutate.
    /// An accepted read participates in the monotonic ordering of future observes.
    pub(super) fn read(&mut self, now: Duration) -> SamplerReading {
        if self.watermark.is_some_and(|last| now < last) {
            return SamplerReading::empty(SamplerStatus::ClockRegression);
        }
        self.advance(now);
        let Some(base) = &self.baseline else {
            return SamplerReading::empty(SamplerStatus::NoSample);
        };
        let sample_age = Some(now.saturating_sub(base.sampled));
        let last_progress_age = base.progressed.map(|t| now.saturating_sub(t));
        let idle_age = now.saturating_sub(base.progressed.unwrap_or(base.started));
        let status = if idle_age >= WINDOW {
            SamplerStatus::NoProgress
        } else if now.saturating_sub(base.started) < WINDOW {
            SamplerStatus::WarmingUp
        } else {
            SamplerStatus::Fresh
        };
        // Same-baseline monotonic cumulative u64 bounds the true sum by u64::MAX.
        // Saturation is defensive; only the final display conversion may round for
        // window totals > 2^53. Never use this reading for billing/integrity.
        let total = self
            .buckets
            .iter()
            .fold(0u64, |sum, b| sum.saturating_add(b.bytes));
        let rate_bps = if status == SamplerStatus::NoProgress {
            0.0
        } else {
            total as f64 / 4.0
        };
        SamplerReading {
            rate_bps,
            sample_age,
            last_progress_age,
            status,
        }
    }

    fn advance(&mut self, now: Duration) {
        // as_nanos is u128: even Duration::MAX fits, with no narrowed millis or
        // future deadline arithmetic. A huge gap still costs exactly 16 checks.
        let current = now.as_nanos() / BUCKET_NANOS;
        for bucket in &mut self.buckets {
            if bucket.number.is_some_and(|number| {
                current
                    .checked_sub(number)
                    .is_none_or(|age| age >= BUCKET_COUNT as u128)
            }) {
                *bucket = Bucket::default();
            }
        }
        self.watermark = Some(now);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn ms(n: u64) -> Duration {
        Duration::from_millis(n)
    }
    fn id(attempt: u64) -> SamplingIdentity {
        SamplingIdentity {
            process_epoch: 1,
            task_id: 2,
            generation: 3,
            attempt,
        }
    }
    fn observe(s: &mut RateSampler, t: u64, bytes: u64) {
        s.observe(id(1), ms(t), bytes);
    }

    #[test]
    fn rate_sampler_empty_and_first_large_baseline() {
        let mut s = RateSampler::default();
        let r = s.read(ms(0));
        assert_eq!(
            (r.rate_bps, r.sample_age, r.last_progress_age, r.status),
            (0.0, None, None, SamplerStatus::NoSample)
        );
        observe(&mut s, 0, 1 << 60);
        let r = s.read(ms(0));
        assert_eq!(
            (r.rate_bps, r.sample_age, r.last_progress_age, r.status),
            (0.0, Some(Duration::ZERO), None, SamplerStatus::WarmingUp)
        );
    }
    #[test]
    fn rate_sampler_fixed_denominator_and_bursts() {
        let mut s = RateSampler::default();
        observe(&mut s, 0, 0);
        observe(&mut s, 1000, 4096);
        assert_eq!(s.read(ms(1000)).rate_bps, 1024.0);
        observe(&mut s, 1000, 8192);
        observe(&mut s, 1000, 12288);
        let r = s.read(ms(1000));
        assert_eq!((r.rate_bps, r.status), (3072.0, SamplerStatus::WarmingUp));
        assert_eq!(s.read(ms(4000)).status, SamplerStatus::Fresh);
    }
    #[test]
    fn rate_sampler_bucket_edges_and_ring_reuse() {
        let mut s = RateSampler::default();
        observe(&mut s, 0, 0);
        observe(&mut s, 249, 400);
        observe(&mut s, 250, 1200);
        assert_eq!(s.read(ms(3999)).rate_bps, 300.0);
        assert_eq!(s.read(ms(4000)).rate_bps, 200.0);
        observe(&mut s, 4000, 1600);
        assert_eq!(s.read(ms(4249)).rate_bps, 300.0);
        assert_eq!(s.read(ms(4250)).rate_bps, 100.0);
        assert_eq!(s.buckets.len(), 16);
    }
    #[test]
    fn rate_sampler_silence_threshold_and_zero_callbacks() {
        let mut s = RateSampler::default();
        observe(&mut s, 0, 0);
        observe(&mut s, 1000, 400);
        observe(&mut s, 4999, 400);
        let r = s.read(ms(5000));
        assert_eq!((r.rate_bps, r.status), (0.0, SamplerStatus::NoProgress));
        assert_eq!(r.sample_age, Some(ms(1)));
        assert_eq!(r.last_progress_age, Some(ms(4000)));
        let mut silent = RateSampler::default();
        observe(&mut silent, 0, 0);
        observe(&mut silent, 1000, 400);
        assert_eq!(silent.read(ms(4999)).rate_bps, 100.0);
        assert_eq!(silent.read(ms(5000)).status, SamplerStatus::NoProgress);
        observe(&mut silent, 5001, 800);
        assert_eq!(silent.read(ms(5001)).rate_bps, 100.0);
    }
    #[test]
    fn rate_sampler_zero_bytes_no_progress_without_invented_progress_age() {
        let mut s = RateSampler::default();
        observe(&mut s, 100, 0);
        observe(&mut s, 4099, 0);
        assert_eq!(s.read(ms(4099)).status, SamplerStatus::WarmingUp);
        let r = s.read(ms(4100));
        assert_eq!(
            (r.status, r.last_progress_age),
            (SamplerStatus::NoProgress, None)
        );
    }
    #[test]
    fn rate_sampler_rollback_rebases_and_drops_window() {
        let mut s = RateSampler::default();
        observe(&mut s, 0, 1000);
        observe(&mut s, 250, 1400);
        observe(&mut s, 500, 10);
        assert_eq!(s.read(ms(500)).rate_bps, 0.0);
        observe(&mut s, 750, 30);
        assert_eq!(s.read(ms(750)).rate_bps, 5.0);
    }
    #[test]
    fn rate_sampler_every_identity_component_and_explicit_reset() {
        let base = id(1);
        for next in [
            SamplingIdentity {
                process_epoch: 9,
                ..base
            },
            SamplingIdentity { task_id: 9, ..base },
            SamplingIdentity {
                generation: 9,
                ..base
            },
            id(2),
        ] {
            let mut s = RateSampler::default();
            observe(&mut s, 0, 0);
            observe(&mut s, 250, 400);
            s.observe(next, ms(500), 99999);
            assert_eq!(s.read(ms(500)).rate_bps, 0.0);
            assert_eq!(s.read(ms(500)).last_progress_age, None);
            s.reset();
            assert_eq!(s.read(ms(501)).status, SamplerStatus::NoSample);
        }
    }
    #[test]
    fn rate_sampler_clock_regression_read_rejects_observe_rebases() {
        let mut s = RateSampler::default();
        observe(&mut s, 1000, 0);
        observe(&mut s, 2000, 400);
        assert_eq!(s.read(ms(2500)).rate_bps, 100.0);
        let r = s.read(ms(2499));
        assert_eq!(
            (r.rate_bps, r.status, r.sample_age),
            (0.0, SamplerStatus::ClockRegression, None)
        );
        assert_eq!(s.read(ms(2500)).rate_bps, 100.0);
        observe(&mut s, 2499, 800);
        assert_eq!(s.read(ms(2499)).rate_bps, 0.0);
        observe(&mut s, 2500, 804);
        assert_eq!(s.read(ms(2500)).rate_bps, 1.0);
    }
    #[test]
    fn rate_sampler_large_bytes_subtract_before_float_conversion() {
        let mut s = RateSampler::default();
        observe(&mut s, 0, 1 << 60);
        observe(&mut s, 1, (1 << 60) + 1);
        assert_eq!(s.read(ms(1)).rate_bps, 0.25);
        s.reset();
        observe(&mut s, 0, 0);
        observe(&mut s, 1, u64::MAX - 1);
        observe(&mut s, 1, u64::MAX);
        let r = s.read(ms(1));
        assert_eq!(r.rate_bps, u64::MAX as f64 / 4.0);
        assert!(r.rate_bps.is_finite());
    }
    #[test]
    fn rate_sampler_duration_max_and_huge_gaps_do_not_overflow() {
        let mut s = RateSampler::default();
        observe(&mut s, 0, 0);
        observe(&mut s, 1, 100);
        assert_eq!(s.read(Duration::MAX).status, SamplerStatus::NoProgress);
        s.reset();
        s.observe(id(1), Duration::MAX - ms(1), 0);
        s.observe(id(1), Duration::MAX, 400);
        assert_eq!(s.read(Duration::MAX).rate_bps, 100.0);
    }
    #[test]
    fn rate_sampler_many_rotations_match_integer_bucket_reference() {
        let mut s = RateSampler::default();
        observe(&mut s, 0, 0);
        let mut bytes = 0;
        let mut reference = Vec::new();
        for step in 1..2000u64 {
            let t = step * 137;
            let delta = step % 17;
            bytes += delta;
            observe(&mut s, t, bytes);
            reference.push((t / 250, delta));
            let total: u64 = reference
                .iter()
                .filter(|(bucket, _)| t / 250 - bucket < 16)
                .map(|(_, n)| n)
                .sum();
            assert_eq!(s.read(ms(t)).rate_bps, total as f64 / 4.0);
        }
    }
}
