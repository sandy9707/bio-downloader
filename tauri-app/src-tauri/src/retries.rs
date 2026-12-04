//! Typed error classification and pure durable retry adapters. Never parse Display.
use retry_policy::{ErrorClass, Failure, RetryAfter, Transient};
use std::{
    error::Error,
    time::{SystemTime, UNIX_EPOCH},
};

pub fn classify(error: &http_transfer::Error) -> Failure {
    let class = match error {
        http_transfer::Error::Retryable {
            status,
            retry_after,
        } => {
            let after = match retry_after {
                None => RetryAfter::Missing,
                Some(http_transfer::RetryAfter::Invalid(_)) => RetryAfter::Invalid,
                Some(http_transfer::RetryAfter::Seconds(seconds)) => RetryAfter::Seconds(*seconds),
                Some(http_transfer::RetryAfter::Date(date)) => match unix_millis(*date) {
                    Some(ms) => RetryAfter::UnixMillis(ms),
                    None => {
                        return Failure {
                            class: ErrorClass::Permanent,
                            tls_failure: false,
                        }
                    }
                },
            };
            match status {
                408 => ErrorClass::Transient(Transient::Timeout),
                429 => ErrorClass::Http429(after),
                503 => ErrorClass::Http503(after),
                _ => ErrorClass::Permanent,
            }
        }
        http_transfer::Error::Transport(transport) => {
            return classify_transport(transport, transport.is_timeout());
        }
        // Filesystem IO errors aren't network transients. Never retry MD5 mismatch,
        // unsafe resume, destination collision or arbitrary size mismatch automatically.
        _ => ErrorClass::Permanent,
    };
    Failure {
        class,
        tls_failure: false,
    }
}
fn classify_transport(root: &(dyn Error + 'static), timeout: bool) -> Failure {
    let (mut failure, complete) = inspect_chain(root);
    if complete && !failure.tls_failure && failure.class == ErrorClass::Unknown && timeout {
        failure.class = ErrorClass::Transient(Transient::Timeout);
    }
    failure
}
#[cfg(test)]
fn classify_chain(root: &(dyn Error + 'static)) -> Failure {
    inspect_chain(root).0
}
fn inspect_chain(root: &(dyn Error + 'static)) -> (Failure, bool) {
    let mut stack = vec![(root, 0usize)];
    let mut transient = None;
    let mut truncated = false;
    let mut visited = std::collections::HashSet::new();
    while let Some((error, depth)) = stack.pop() {
        let address = error as *const dyn Error as *const () as usize;
        if !visited.insert(address) {
            truncated = true;
            continue;
        }
        if depth > 32 || visited.len() > 64 {
            truncated = true;
            continue;
        }
        if error.is::<rustls::Error>() {
            return (
                Failure {
                    class: ErrorClass::Tls,
                    tls_failure: true,
                },
                true,
            );
        }
        if let Some(io) = error.downcast_ref::<std::io::Error>() {
            if let Some(inner) = io.get_ref() {
                // Prefer concrete inner payload: source() may omit its type.
                stack.push((inner, depth + 1));
            }
            use std::io::ErrorKind as K;
            transient = match io.kind() {
                K::TimedOut => Some(Transient::Timeout),
                K::ConnectionRefused => Some(Transient::Refused),
                K::ConnectionReset => Some(Transient::Reset),
                K::ConnectionAborted => Some(Transient::Aborted),
                K::UnexpectedEof => Some(Transient::UnexpectedEof),
                K::BrokenPipe => Some(Transient::BrokenPipe),
                _ => transient,
            };
        }
        if let Some(hyper) = error.downcast_ref::<hyper::Error>() {
            if hyper.is_incomplete_message() {
                transient = Some(Transient::UnexpectedEof);
            }
        }
        if error
            .downcast_ref::<std::io::Error>()
            .and_then(|io| io.get_ref())
            .is_none()
        {
            if let Some(source) = error.source() {
                stack.push((source, depth + 1));
            }
        }
    }
    (
        Failure {
            class: if truncated {
                ErrorClass::Unknown
            } else {
                transient
                    .map(ErrorClass::Transient)
                    .unwrap_or(ErrorClass::Unknown)
            },
            tls_failure: false,
        },
        !truncated,
    )
}
pub fn unix_millis(time: SystemTime) -> Option<i64> {
    match time.duration_since(UNIX_EPOCH) {
        Ok(value) => i64::try_from(value.as_millis()).ok(),
        Err(error) => i64::try_from(error.duration().as_millis())
            .ok()?
            .checked_neg(),
    }
}

pub fn initial() -> task_store::StoredRetry {
    task_store::StoredRetry {
        budget: stored_budget(retry_policy::Budget::default()),
        reservation: None,
        last_failure: None,
    }
}
fn budget(value: &task_store::StoredRetryBudget) -> retry_policy::Budget {
    retry_policy::Budget {
        attempts: value.attempts,
        max_attempts: value.max_attempts,
        waited_ms: value.waited_ms,
        max_wait_ms: value.max_wait_ms,
    }
}
fn stored_budget(value: retry_policy::Budget) -> task_store::StoredRetryBudget {
    task_store::StoredRetryBudget {
        attempts: value.attempts,
        max_attempts: value.max_attempts,
        waited_ms: value.waited_ms,
        max_wait_ms: value.max_wait_ms,
    }
}
pub fn deadline(delay: u64) -> Result<i64, String> {
    let now = unix_millis(SystemTime::now())
        .filter(|v| *v >= 0)
        .ok_or("retry clock unavailable")?;
    now.checked_add(i64::try_from(delay).map_err(|_| "retry delay overflow")?)
        .ok_or_else(|| "retry deadline overflow".into())
}
pub fn manual(
    retry: Option<task_store::StoredRetry>,
) -> Result<Option<task_store::StoredRetry>, String> {
    let Some(mut retry) = retry else {
        return Ok(None);
    };
    retry.budget = stored_budget(
        budget(&retry.budget)
            .reserve_retry(std::time::Duration::ZERO)
            .map_err(|_| "retry budget exhausted")?,
    );
    retry.reservation = None;
    Ok(Some(retry))
}
pub fn plan(
    retry: Option<task_store::StoredRetry>,
    failure: Failure,
    error: String,
) -> (
    transfer_core::WorkerOutcome,
    Option<task_store::StoredRetry>,
) {
    let random = u64::from_le_bytes(uuid::Uuid::new_v4().as_bytes()[..8].try_into().unwrap());
    plan_at(
        retry,
        failure,
        error,
        unix_millis(SystemTime::now()).unwrap_or(0),
        random,
    )
}
fn plan_at(
    retry: Option<task_store::StoredRetry>,
    failure: Failure,
    error: String,
    now: i64,
    random: u64,
) -> (
    transfer_core::WorkerOutcome,
    Option<task_store::StoredRetry>,
) {
    use task_store::SafeFailureCode as Code;
    let Some(mut retry) = retry else {
        return (transfer_core::WorkerOutcome::Failed(error), None);
    };
    retry.reservation = None;
    retry.last_failure = Some(if failure.tls_failure {
        Code::Tls
    } else {
        match failure.class {
            ErrorClass::Transient(t) => match t {
                Transient::Timeout => Code::Timeout,
                Transient::Refused => Code::Refused,
                Transient::Reset => Code::Reset,
                Transient::Aborted => Code::Aborted,
                Transient::UnexpectedEof => Code::UnexpectedEof,
                Transient::BrokenPipe => Code::BrokenPipe,
            },
            ErrorClass::Http429(_) => Code::Http429,
            ErrorClass::Http503(_) => Code::Http503,
            ErrorClass::Tls => Code::Tls,
            ErrorClass::Permanent => Code::Permanent,
            ErrorClass::Unknown => Code::Unknown,
        }
    });
    match retry_policy::evaluate(&budget(&retry.budget), failure, now, random) {
        retry_policy::Decision::RetryAfter(delay) => {
            let reserved = budget(&retry.budget).reserve_retry(delay);
            let delay_ms = u64::try_from(delay.as_millis()).ok();
            let deadline = delay_ms
                .and_then(|d| i64::try_from(d).ok())
                .and_then(|d| now.checked_add(d));
            if let (Ok(reserved), Some(delay_ms), Some(deadline)) = (reserved, delay_ms, deadline) {
                if now >= 0 {
                    retry.budget = stored_budget(reserved);
                    retry.reservation = Some(task_store::RetryReservation {
                        reservation_id: uuid::Uuid::new_v4().to_string(),
                        delay_ms,
                        not_before_unix_ms: deadline,
                        status: task_store::RetryReservationStatus::Waiting,
                    });
                    return (
                        transfer_core::WorkerOutcome::RetryWaiting(error),
                        Some(retry),
                    );
                }
            }
            retry.last_failure = Some(Code::WaitBudget);
        }
        retry_policy::Decision::Deferred(_) => {
            retry.last_failure = Some(Code::WaitBudget);
            return (transfer_core::WorkerOutcome::Paused, Some(retry));
        }
        retry_policy::Decision::Stop(reason) => match reason {
            retry_policy::StopReason::AttemptsExhausted => {
                retry.last_failure = Some(Code::AttemptsExhausted)
            }
            retry_policy::StopReason::WaitBudgetExhausted => {
                retry.last_failure = Some(Code::WaitBudget)
            }
            _ => {}
        },
    }
    (transfer_core::WorkerOutcome::Failed(error), Some(retry))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[derive(Debug)]
    struct Wrapped(Box<dyn Error + Send + Sync>);
    impl std::fmt::Display for Wrapped {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("opaque")
        }
    }
    impl Error for Wrapped {
        fn source(&self) -> Option<&(dyn Error + 'static)> {
            Some(self.0.as_ref())
        }
    }
    #[derive(Debug)]
    struct Cycle;
    impl std::fmt::Display for Cycle {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("cycle")
        }
    }
    impl Error for Cycle {
        fn source(&self) -> Option<&(dyn Error + 'static)> {
            Some(self)
        }
    }
    #[test]
    fn incomplete_or_cyclic_chain_cannot_become_timeout_retry() {
        let mut error: Box<dyn Error + Send + Sync> =
            Box::new(rustls::Error::NoCertificatesPresented);
        for _ in 0..40 {
            error = Box::new(Wrapped(error));
        }
        assert_eq!(
            classify_transport(error.as_ref(), true).class,
            ErrorClass::Unknown
        );
        assert_eq!(classify_transport(&Cycle, true).class, ErrorClass::Unknown);
        let short = Wrapped(Box::new(rustls::Error::NoCertificatesPresented));
        assert!(classify_transport(&short, true).tls_failure);
    }
    #[test]
    fn tls_vetoes_typed_connection_reset_and_strings_are_not_classified() {
        let error = std::io::Error::new(
            std::io::ErrorKind::ConnectionReset,
            rustls::Error::NoCertificatesPresented,
        );
        assert_eq!(
            classify_chain(&error),
            Failure {
                class: ErrorClass::Tls,
                tls_failure: true
            }
        );
        let error =
            std::io::Error::other("timeout TLS reset https://secret.invalid?credential=hidden");
        assert_eq!(classify_chain(&error).class, ErrorClass::Unknown);
        let error = std::io::Error::from(std::io::ErrorKind::ConnectionReset);
        assert_eq!(
            classify_chain(&error).class,
            ErrorClass::Transient(Transient::Reset)
        );
    }
    #[test]
    fn deferred_delay_has_no_reservation_and_old_none_stays_disabled() {
        let failure = Failure {
            class: ErrorClass::Http503(RetryAfter::Seconds(999)),
            tls_failure: false,
        };
        let (outcome, retry) = plan_at(Some(initial()), failure, "HTTP status 503".into(), 1000, 0);
        assert!(matches!(outcome, transfer_core::WorkerOutcome::Paused));
        let retry = retry.unwrap();
        assert!(retry.reservation.is_none());
        assert_eq!(retry.budget.attempts, 1);
        assert_eq!(
            retry.last_failure,
            Some(task_store::SafeFailureCode::WaitBudget)
        );
        let (outcome, retry) = plan_at(None, failure, "HTTP status 503".into(), 1000, 0);
        assert!(matches!(outcome, transfer_core::WorkerOutcome::Failed(_)));
        assert!(retry.is_none());
    }
    #[test]
    fn date_retry_after_is_not_truncated_and_manual_does_not_refund() {
        let failure = Failure {
            class: ErrorClass::Http429(RetryAfter::UnixMillis(6000)),
            tls_failure: false,
        };
        let (_, retry) = plan_at(Some(initial()), failure, "HTTP status 429".into(), 1000, 0);
        let retry = retry.unwrap();
        assert_eq!(retry.reservation.as_ref().unwrap().delay_ms, 5000);
        let manual = manual(Some(retry)).unwrap().unwrap();
        assert_eq!(manual.budget.attempts, 3);
        assert_eq!(manual.budget.waited_ms, 5000);
    }
    #[test]
    fn only_supported_http_status_uses_retry_after() {
        for status in [403, 404, 500, 502] {
            assert_eq!(
                classify(&http_transfer::Error::Retryable {
                    status,
                    retry_after: None
                })
                .class,
                ErrorClass::Permanent
            );
        }
        assert_eq!(
            classify(&http_transfer::Error::Retryable {
                status: 503,
                retry_after: Some(http_transfer::RetryAfter::Seconds(7))
            })
            .class,
            ErrorClass::Http503(RetryAfter::Seconds(7))
        );
    }
}
