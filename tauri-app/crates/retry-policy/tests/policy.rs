use retry_policy::*;
use std::time::Duration;
fn timeout() -> Failure {
    Failure {
        class: ErrorClass::Transient(Transient::Timeout),
        tls_failure: false,
    }
}
fn decide(budget: &Budget, failure: Failure, random: u64) -> Decision {
    evaluate(budget, failure, 1_000, random)
}

#[test]
fn five_attempts_include_first_and_do_not_reset_on_progress() {
    let mut b = Budget::default();
    assert_eq!(b.attempts, 1);
    for n in 2..=5 {
        let Decision::RetryAfter(delay) = decide(&b, timeout(), 0) else {
            panic!()
        };
        b = b.reserve_retry(delay).unwrap();
        assert_eq!(b.attempts, n);
        // Any partial-byte progress belongs to the host, not a budget reset input.
        assert_eq!(
            serde_json::from_str::<Budget>(&serde_json::to_string(&b).unwrap()).unwrap(),
            b
        );
    }
    assert_eq!(
        decide(&b, timeout(), 0),
        Decision::Stop(StopReason::AttemptsExhausted)
    );
}
#[test]
fn jitter_stays_in_exponential_bounds() {
    for (attempts, cap) in [
        (1, 2000),
        (2, 4000),
        (3, 8000),
        (4, 16000),
        (5, 30000),
        (u32::MAX, 30000),
    ] {
        let b = Budget {
            attempts,
            max_attempts: u32::MAX,
            ..Budget::default()
        };
        if attempts == u32::MAX {
            assert_eq!(jitter_cap_ms(attempts), cap);
            continue;
        }
        assert_eq!(
            decide(&b, timeout(), 0),
            Decision::RetryAfter(Duration::ZERO)
        );
        assert_eq!(
            decide(&b, timeout(), u64::MAX),
            Decision::RetryAfter(Duration::from_millis(cap))
        );
        assert_eq!(jitter_cap_ms(attempts), cap);
    }
}
#[test]
fn tls_overrides_transient_and_http_classification() {
    for class in [
        ErrorClass::Transient(Transient::Timeout),
        ErrorClass::Http429(RetryAfter::Missing),
        ErrorClass::Unknown,
    ] {
        assert_eq!(
            decide(
                &Budget::default(),
                Failure {
                    class,
                    tls_failure: true
                },
                0
            ),
            Decision::Stop(StopReason::Tls)
        );
    }
}
#[test]
fn only_allowlisted_failures_retry() {
    for t in [
        Transient::Timeout,
        Transient::Refused,
        Transient::Reset,
        Transient::Aborted,
        Transient::UnexpectedEof,
        Transient::BrokenPipe,
    ] {
        assert!(matches!(
            decide(
                &Budget::default(),
                Failure {
                    class: ErrorClass::Transient(t),
                    tls_failure: false
                },
                0
            ),
            Decision::RetryAfter(_)
        ));
    }
    for class in [ErrorClass::Unknown, ErrorClass::Permanent, ErrorClass::Tls] {
        assert!(matches!(
            decide(
                &Budget::default(),
                Failure {
                    class,
                    tls_failure: false
                },
                0
            ),
            Decision::Stop(_)
        ));
    }
}
fn http(after: RetryAfter) -> Failure {
    Failure {
        class: ErrorClass::Http503(after),
        tls_failure: false,
    }
}
#[test]
fn retry_after_is_never_shortened() {
    let b = Budget::default();
    assert_eq!(
        decide(&b, http(RetryAfter::Seconds(12)), u64::MAX),
        Decision::RetryAfter(Duration::from_secs(12))
    );
    assert_eq!(
        decide(&b, http(RetryAfter::Seconds(121)), 0),
        Decision::Deferred(DeferredReason::WaitBudget)
    );
    assert_eq!(
        decide(&b, http(RetryAfter::Seconds(120)), 0),
        Decision::RetryAfter(Duration::from_secs(120))
    );
}
#[test]
fn wait_cap_and_persisted_budget_are_enforced() {
    let b = Budget {
        waited_ms: 119_000,
        ..Budget::default()
    };
    assert_eq!(
        decide(&b, timeout(), u64::MAX),
        Decision::Deferred(DeferredReason::WaitBudget)
    );
    let b = Budget {
        waited_ms: 120_000,
        ..Budget::default()
    };
    assert_eq!(
        decide(&b, timeout(), 0),
        Decision::Stop(StopReason::WaitBudgetExhausted)
    );
    assert!(b.reserve_retry(Duration::from_millis(1)).is_err());
}
#[test]
fn invalid_expired_and_future_dates() {
    let b = Budget::default();
    for after in [
        RetryAfter::Missing,
        RetryAfter::Invalid,
        RetryAfter::UnixMillis(999),
        RetryAfter::UnixMillis(-1),
    ] {
        assert_eq!(
            decide(&b, http(after), u64::MAX),
            Decision::RetryAfter(Duration::from_secs(2))
        );
    }
    assert_eq!(
        decide(&b, http(RetryAfter::UnixMillis(6000)), 0),
        Decision::RetryAfter(Duration::from_secs(5))
    );
}
#[test]
fn arithmetic_overflow_cannot_wrap_into_immediate_retry() {
    let b = Budget::default();
    assert_eq!(
        decide(&b, http(RetryAfter::Seconds(u64::MAX)), 0),
        Decision::Deferred(DeferredReason::UnrepresentableDelay)
    );
    assert_eq!(
        evaluate(&b, http(RetryAfter::UnixMillis(i64::MAX)), i64::MIN, 0),
        Decision::Deferred(DeferredReason::WaitBudget)
    );
    let b = Budget {
        attempts: u32::MAX,
        max_attempts: u32::MAX,
        ..b
    };
    assert_eq!(
        b.reserve_retry(Duration::ZERO),
        Err(StopReason::AttemptsExhausted)
    );
    let b = Budget {
        waited_ms: u64::MAX - 1,
        max_wait_ms: u64::MAX,
        ..Budget::default()
    };
    assert_eq!(
        b.reserve_retry(Duration::from_millis(2)),
        Err(StopReason::ArithmeticOverflow)
    );
    assert_eq!(
        b.reserve_retry(Duration::MAX),
        Err(StopReason::ArithmeticOverflow)
    );
}
#[test]
fn deserialized_invalid_budgets_fail_closed_for_evaluate_and_reserve() {
    for text in [
        r#"{"attempts":1,"max_attempts":0,"waited_ms":0,"max_wait_ms":120000}"#,
        r#"{"attempts":6,"max_attempts":5,"waited_ms":0,"max_wait_ms":120000}"#,
        r#"{"attempts":1,"max_attempts":5,"waited_ms":120001,"max_wait_ms":120000}"#,
        r#"{"attempts":0,"max_attempts":5,"waited_ms":0,"max_wait_ms":120000}"#,
    ] {
        let budget: Budget = serde_json::from_str(text).unwrap();
        for random in [0, u64::MAX] {
            assert_eq!(
                decide(&budget, timeout(), random),
                Decision::Stop(StopReason::InvalidBudget)
            );
        }
        for delay in [Duration::ZERO, Duration::MAX] {
            assert_eq!(budget.reserve_retry(delay), Err(StopReason::InvalidBudget));
        }
    }
}

#[test]
fn malformed_budgets_stop_and_submillisecond_wait_is_not_free() {
    for b in [
        Budget {
            attempts: 0,
            ..Budget::default()
        },
        Budget {
            max_attempts: 0,
            ..Budget::default()
        },
        Budget {
            waited_ms: 121_000,
            ..Budget::default()
        },
    ] {
        assert_eq!(
            decide(&b, timeout(), 0),
            Decision::Stop(StopReason::InvalidBudget)
        );
    }
    assert_eq!(
        Budget::default()
            .reserve_retry(Duration::from_nanos(1))
            .unwrap()
            .waited_ms,
        1
    );
}
