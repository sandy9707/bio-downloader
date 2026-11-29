//! Pure deterministic retry decisions. No networking, clocks, RNG, timers or host state.
//! Host must persist the returned reservation before scheduling and separately enforce
//! cancellation, generation leases, safe resume prerequisites and fair admission.

use serde::{Deserialize, Serialize};
use std::time::Duration;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Budget {
    /// Includes the initial attempt and conservatively reserved future attempts.
    pub attempts: u32,
    pub max_attempts: u32,
    /// Accumulated reserved waits; progress never resets this counter.
    pub waited_ms: u64,
    pub max_wait_ms: u64,
}
impl Default for Budget {
    fn default() -> Self {
        Self {
            attempts: 1,
            max_attempts: 5,
            waited_ms: 0,
            max_wait_ms: 120_000,
        }
    }
}
impl Budget {
    fn validate(&self) -> Result<(), StopReason> {
        if self.attempts == 0
            || self.max_attempts == 0
            || self.attempts > self.max_attempts
            || self.waited_ms > self.max_wait_ms
        {
            Err(StopReason::InvalidBudget)
        } else {
            Ok(())
        }
    }
    fn available(&self) -> Result<(), StopReason> {
        self.validate()?;
        if self.attempts >= self.max_attempts {
            return Err(StopReason::AttemptsExhausted);
        }
        if self.waited_ms >= self.max_wait_ms {
            return Err(StopReason::WaitBudgetExhausted);
        }
        Ok(())
    }
    /// Reserve only an approved RetryAfter delay. Returns a new budget; never mutates
    /// self. Persist it atomically with the host's next-attempt lease before execution.
    /// Submillisecond waits round UP. Cancelled reservations are not auto-refunded.
    pub fn reserve_retry(&self, delay: Duration) -> Result<Self, StopReason> {
        self.available()?;
        let millis = delay
            .as_nanos()
            .checked_add(999_999)
            .ok_or(StopReason::ArithmeticOverflow)?
            / 1_000_000;
        let millis = u64::try_from(millis).map_err(|_| StopReason::ArithmeticOverflow)?;
        let waited_ms = self
            .waited_ms
            .checked_add(millis)
            .ok_or(StopReason::ArithmeticOverflow)?;
        if waited_ms > self.max_wait_ms {
            return Err(StopReason::WaitBudgetExhausted);
        }
        let attempts = self
            .attempts
            .checked_add(1)
            .ok_or(StopReason::ArithmeticOverflow)?;
        Ok(Self {
            attempts,
            waited_ms,
            ..*self
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Transient {
    Timeout,
    Refused,
    Reset,
    Aborted,
    UnexpectedEof,
    BrokenPipe,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum RetryAfter {
    Missing,
    Invalid,
    Seconds(u64),
    /// Host-parsed absolute HTTP date, milliseconds since Unix epoch.
    UnixMillis(i64),
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum ErrorClass {
    Transient(Transient),
    Http429(RetryAfter),
    Http503(RetryAfter),
    Tls,
    Unknown,
    Permanent,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Failure {
    pub class: ErrorClass,
    /// Any TLS failure in the source chain vetoes an otherwise transient class.
    pub tls_failure: bool,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum StopReason {
    Tls,
    Unknown,
    Permanent,
    InvalidBudget,
    AttemptsExhausted,
    WaitBudgetExhausted,
    ArithmeticOverflow,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum DeferredReason {
    WaitBudget,
    UnrepresentableDelay,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Decision {
    RetryAfter(Duration),
    Stop(StopReason),
    /// No retry timer should be scheduled; caller must expose the deferred state.
    Deferred(DeferredReason),
}

/// Cap for the retry after `attempts` attempts including the first. Constant-time
/// saturation avoids a shift/multiply overflow for arbitrary persisted counters.
pub fn jitter_cap_ms(attempts: u32) -> u64 {
    match attempts {
        0 | 1 => 2_000,
        2 => 4_000,
        3 => 8_000,
        4 => 16_000,
        _ => 30_000,
    }
}

/// Evaluate once with a fresh uniformly distributed caller random u64. Multiply-high
/// maps into an inclusive millisecond interval with at most one bucket's bias.
/// Wall-clock time is used only for HTTP dates; the host should wait monotonically.
pub fn evaluate(budget: &Budget, failure: Failure, now_unix_ms: i64, random: u64) -> Decision {
    if failure.tls_failure || failure.class == ErrorClass::Tls {
        return Decision::Stop(StopReason::Tls);
    }
    let after = match failure.class {
        ErrorClass::Unknown => return Decision::Stop(StopReason::Unknown),
        ErrorClass::Permanent => return Decision::Stop(StopReason::Permanent),
        ErrorClass::Tls => return Decision::Stop(StopReason::Tls),
        ErrorClass::Transient(_) => RetryAfter::Missing,
        ErrorClass::Http429(after) | ErrorClass::Http503(after) => after,
    };
    if let Err(reason) = budget.available() {
        return Decision::Stop(reason);
    }
    let floor = match after {
        RetryAfter::Missing | RetryAfter::Invalid => 0,
        RetryAfter::Seconds(seconds) => match seconds.checked_mul(1_000) {
            Some(ms) => ms,
            None => return Decision::Deferred(DeferredReason::UnrepresentableDelay),
        },
        RetryAfter::UnixMillis(date) => {
            // i128 subtraction covers the entire difference of two signed i64s.
            let difference = (i128::from(date) - i128::from(now_unix_ms)).max(0);
            match u64::try_from(difference) {
                Ok(ms) => ms,
                Err(_) => return Decision::Deferred(DeferredReason::UnrepresentableDelay),
            }
        }
    };
    let cap = jitter_cap_ms(budget.attempts);
    // cap <= 30000, so product fits u128 even for u64::MAX random.
    let jitter = ((u128::from(random) * (u128::from(cap) + 1)) >> 64) as u64;
    let delay = floor.max(jitter);
    let remaining = match budget.max_wait_ms.checked_sub(budget.waited_ms) {
        Some(remaining) => remaining,
        None => return Decision::Stop(StopReason::InvalidBudget),
    };
    if delay > remaining {
        return Decision::Deferred(DeferredReason::WaitBudget);
    }
    Decision::RetryAfter(Duration::from_millis(delay))
}
