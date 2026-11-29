//! Display-only adapter. Callers supply time while holding the service locks.
use super::*;
use std::time::Duration;

use crate::rate_sampler::{RateSampler, SamplerStatus, SamplingIdentity};

#[derive(Clone, Debug, Serialize)]
pub struct RateSampleDto {
    version: u8,
    window_ms: u16,
    bucket_ms: u16,
    sample_age_ms: Option<u64>,
    last_progress_age_ms: Option<u64>,
    status: &'static str,
}

#[derive(Clone, Default)]
pub(super) struct HostRate {
    identity: Option<(TaskKey, u64)>,
    sampler: RateSampler,
}
impl HostRate {
    pub(super) fn reset(&mut self) {
        *self = Self::default();
    }
    fn identify(&mut self, key: &TaskKey, attempt: u64) {
        if self
            .identity
            .as_ref()
            .is_none_or(|(k, a)| k != key || *a != attempt)
        {
            self.reset();
            self.identity = Some((key.clone(), attempt));
        }
    }
    pub(super) fn observe(
        &mut self,
        key: &TaskKey,
        attempt: u64,
        active: bool,
        fault: bool,
        now: Duration,
        bytes: u64,
    ) {
        self.identify(key, attempt);
        if fault || !active {
            self.reset();
            return;
        }
        // Typed identity is held above; fixed opaque token cannot collide across
        // identities because every transition resets this private instance.
        self.sampler.observe(
            SamplingIdentity {
                process_epoch: 0,
                task_id: 0,
                generation: 0,
                attempt: 0,
            },
            now,
            bytes,
        );
    }
    pub(super) fn read(
        &mut self,
        key: &TaskKey,
        attempt: u64,
        active: bool,
        fault: bool,
        now: Duration,
    ) -> (f64, Option<RateSampleDto>) {
        self.identify(key, attempt);
        if fault || !active {
            self.reset();
            return (
                0.0,
                if fault {
                    None
                } else {
                    Some(RateSampleDto {
                        version: 1,
                        window_ms: 4000,
                        bucket_ms: 250,
                        sample_age_ms: None,
                        last_progress_age_ms: None,
                        status: "not_running",
                    })
                },
            );
        }
        let r = self.sampler.read(now);
        let status = match r.status {
            SamplerStatus::NoSample | SamplerStatus::ClockRegression => return (0.0, None),
            SamplerStatus::WarmingUp => "warming_up",
            SamplerStatus::Fresh => "fresh",
            SamplerStatus::NoProgress => "no_progress",
        };
        let (Some(sample_age_ms), Some(last_progress_age_ms)) =
            (age_ms(r.sample_age), age_ms(r.last_progress_age))
        else {
            return (0.0, None);
        };
        (
            r.rate_bps,
            Some(RateSampleDto {
                version: 1,
                window_ms: 4000,
                bucket_ms: 250,
                sample_age_ms,
                last_progress_age_ms,
                status,
            }),
        )
    }
}
fn age_ms(age: Option<Duration>) -> Option<Option<u64>> {
    age.map(|age| {
        u64::try_from(age.as_millis())
            .ok()
            .filter(|n| *n <= 9_007_199_254_740_991)
    })
    .map_or(Some(None), |n| n.map(Some))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn key() -> TaskKey {
        TaskKey {
            id: "task:1".into(),
            generation: 2,
        }
    }
    fn ms(t: u64) -> Duration {
        Duration::from_millis(t)
    }
    #[test]
    fn host_rate_baseline_window_same_time_and_clone() {
        let mut rate = HostRate::default();
        assert!(rate.read(&key(), 1, true, false, ms(0)).1.is_none());
        rate.observe(&key(), 1, true, false, ms(0), 1 << 60);
        let first = rate.read(&key(), 1, true, false, ms(0));
        assert_eq!(first.0, 0.0);
        assert_eq!(first.1.unwrap().status, "warming_up");
        rate.observe(&key(), 1, true, false, ms(1000), (1 << 60) + 4096);
        rate.observe(&key(), 1, true, false, ms(1000), (1 << 60) + 8192);
        assert_eq!(
            rate.clone().read(&key(), 1, true, false, ms(1000)).0,
            2048.0
        );
        assert_eq!(
            rate.read(&key(), 1, true, false, ms(5000))
                .1
                .unwrap()
                .status,
            "no_progress"
        );
    }
    #[test]
    fn host_rate_fresh_zero_and_zero_callback_ages() {
        let mut rate = HostRate::default();
        rate.observe(&key(), 1, true, false, ms(0), 0);
        rate.observe(&key(), 1, true, false, ms(249), 400);
        let (bps, sample) = rate.read(&key(), 1, true, false, ms(4000));
        let sample = sample.unwrap();
        assert_eq!(
            (bps, sample.status, sample.last_progress_age_ms),
            (0.0, "fresh", Some(3751))
        );
        rate.observe(&key(), 1, true, false, ms(4249), 400);
        let sample = rate.read(&key(), 1, true, false, ms(4249)).1.unwrap();
        assert_eq!(
            (
                sample.status,
                sample.sample_age_ms,
                sample.last_progress_age_ms
            ),
            ("no_progress", Some(0), Some(4000))
        );
    }
    #[test]
    fn host_rate_typed_identity_state_and_fault_never_resurrect() {
        let mut rate = HostRate::default();
        for change in 0..5 {
            rate.observe(&key(), 1, true, false, ms(0), 0);
            rate.observe(&key(), 1, true, false, ms(1), 400);
            let (other, attempt, active, fault) = match change {
                0 => (
                    TaskKey {
                        id: "task".into(),
                        generation: 12,
                    },
                    1,
                    true,
                    false,
                ),
                1 => (
                    TaskKey {
                        generation: 3,
                        ..key()
                    },
                    1,
                    true,
                    false,
                ),
                2 => (key(), 2, true, false),
                3 => (key(), 1, false, false),
                _ => (key(), 1, true, true),
            };
            let (bps, sample) = rate.read(&other, attempt, active, fault, ms(2));
            assert_eq!(bps, 0.0);
            if !active {
                assert_eq!(sample.unwrap().status, "not_running");
            } else {
                assert!(sample.is_none());
            }
            assert!(rate.read(&key(), 1, true, false, ms(3)).1.is_none());
            rate.reset();
        }
    }
    #[test]
    fn host_rate_unknown_regression_checked_age_and_schema() {
        let mut rate = HostRate::default();
        rate.observe(&key(), 1, true, false, ms(10), 0);
        assert!(rate.read(&key(), 1, true, false, ms(9)).1.is_none());
        assert!(rate.read(&key(), 1, true, false, Duration::MAX).1.is_none());
        assert_eq!(
            age_ms(Some(ms(9_007_199_254_740_991))),
            Some(Some(9_007_199_254_740_991))
        );
        assert_eq!(age_ms(Some(ms(9_007_199_254_740_992))), None);
        assert_eq!(age_ms(None), Some(None));
        rate.reset();
        rate.observe(&key(), 1, true, false, ms(0), 0);
        let value = serde_json::to_value(rate.read(&key(), 1, true, false, ms(0)).1).unwrap();
        assert_eq!(
            value,
            serde_json::json!({"version":1,"window_ms":4000,"bucket_ms":250,"sample_age_ms":0,"last_progress_age_ms":null,"status":"warming_up"})
        );
    }
}
