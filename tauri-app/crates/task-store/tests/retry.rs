use task_store::*;
use tempfile::tempdir;

fn task() -> StoredTask {
    StoredTask {
        settlement: None,
        id: "retry-fixture".into(),
        generation: 7,
        state: TaskState::RetryWaiting,
        desired_control: DesiredControl::Continue,
        observed_total: None,
        verification: Verification::Unchecked,
        source: StoredSource::PublicUrl("https://example.invalid/file".into()),
        destination: "fixture.bin".into(),
        expected_size: Some(100),
        expected_md5: None,
        coverage_bytes: 20,
        received_network_bytes: 140,
        network_mode: NetworkMode::Direct,
        last_error: None,
        retry: Some(StoredRetry {
            budget: StoredRetryBudget {
                attempts: 2,
                max_attempts: 5,
                waited_ms: 1000,
                max_wait_ms: 10000,
            },
            reservation: Some(RetryReservation {
                reservation_id: "123e4567-e89b-42d3-a456-426614174000".into(),
                delay_ms: 1000,
                not_before_unix_ms: 1700000001000,
                status: RetryReservationStatus::Waiting,
            }),
            last_failure: Some(SafeFailureCode::Timeout),
        }),
    }
}

#[test]
fn invalid_retry_metadata_rejects_atomically() {
    let d = tempdir().unwrap();
    let mut s = Store::open(d.path().join("retry.db")).unwrap();
    let valid = task();
    s.commit(0, std::slice::from_ref(&valid)).unwrap();
    let before = s.snapshot().unwrap();
    for case in 0..12 {
        let mut bad = valid.clone();
        let retry = bad.retry.as_mut().unwrap();
        match case {
            0 => retry.budget.attempts = 0,
            1 => retry.budget.max_attempts = 1,
            2 => retry.budget.waited_ms = 10001,
            3 => retry.budget.max_wait_ms = u64::MAX,
            4 => retry.reservation.as_mut().unwrap().delay_ms = u64::MAX,
            5 => retry.reservation.as_mut().unwrap().reservation_id = "bad-uuid".into(),
            6 => {
                retry.reservation.as_mut().unwrap().reservation_id =
                    "00000000-0000-0000-0000-000000000000".into()
            }
            7 => retry.reservation.as_mut().unwrap().not_before_unix_ms = -1,
            8 => retry.reservation.as_mut().unwrap().not_before_unix_ms = 999,
            9 => retry.reservation.as_mut().unwrap().delay_ms = 1001,
            10 => retry.budget.attempts = 1,
            _ => retry.budget.waited_ms = u64::MAX,
        }
        assert!(s.commit(1, &[bad]).is_err(), "case {case}");
        assert_eq!(s.snapshot().unwrap(), before);
    }
}

#[test]
fn invalid_retry_combinations_reject_without_implicit_repairs() {
    let d = tempdir().unwrap();
    let mut s = Store::open(d.path().join("retry.db")).unwrap();
    for state in [
        TaskState::Queued,
        TaskState::Running,
        TaskState::Paused,
        TaskState::Completed,
        TaskState::Cancelled,
        TaskState::Failed,
    ] {
        let mut bad = task();
        bad.state = state;
        assert!(s.commit(0, &[bad]).is_err());
    }
    let mut missing = task();
    missing.retry = None;
    assert!(s.commit(0, &[missing]).is_err());
    assert_eq!(s.snapshot().unwrap().revision, 0);
}

#[test]
fn recovery_suspends_reservations_and_never_refunds_budget() {
    for (state, status) in [
        (TaskState::RetryWaiting, RetryReservationStatus::Waiting),
        (TaskState::Queued, RetryReservationStatus::Queued),
        (TaskState::Running, RetryReservationStatus::Queued),
        (TaskState::Paused, RetryReservationStatus::Suspended),
    ] {
        for cancel in [false, true] {
            let d = tempdir().unwrap();
            let path = d.path().join("retry.db");
            let mut s = Store::open(&path).unwrap();
            let mut t = task();
            t.state = state.clone();
            t.retry
                .as_mut()
                .unwrap()
                .reservation
                .as_mut()
                .unwrap()
                .status = status;
            if cancel {
                t.desired_control = DesiredControl::Cancel;
            }
            s.commit(0, &[t.clone()]).unwrap();
            let revision = s.recover_interrupted(1).unwrap();
            let got = s.snapshot().unwrap().tasks.remove(0);
            assert_eq!(got.generation, 7);
            assert_eq!(
                got.retry.as_ref().unwrap().budget,
                t.retry.as_ref().unwrap().budget
            );
            assert_eq!(
                got.state,
                if cancel {
                    TaskState::Cancelled
                } else {
                    TaskState::Paused
                }
            );
            assert_eq!(got.desired_control, DesiredControl::Continue);
            if cancel {
                assert!(got.retry.unwrap().reservation.is_none());
            } else {
                assert_eq!(
                    got.retry.unwrap().reservation.unwrap().status,
                    RetryReservationStatus::Suspended
                );
            }
            assert_eq!(s.recover_interrupted(revision).unwrap(), revision);
            assert_eq!(
                Store::open(path).unwrap().snapshot().unwrap(),
                s.snapshot().unwrap()
            );
        }
    }
}

#[test]
fn v2_migration_preserves_payload_and_revision_and_rolls_back_on_error() {
    for corrupt in [false, true] {
        let dir = tempdir().unwrap();
        let path = dir.path().join("transfers-v2.sqlite3");
        let mut t = task();
        t.state = TaskState::Paused;
        t.retry = None;
        Store::open(&path).unwrap().commit(0, &[t]).unwrap();
        let c = rusqlite::Connection::open(&path).unwrap();
        let text: String = c
            .query_row("SELECT payload FROM tasks", [], |r| r.get(0))
            .unwrap();
        let mut value: serde_json::Value = serde_json::from_str(&text).unwrap();
        value.as_object_mut().unwrap().remove("retry");
        let payload = if corrupt {
            "invalid JSON".into()
        } else {
            serde_json::to_string_pretty(&value).unwrap()
        };
        c.execute("UPDATE tasks SET payload=?1", [&payload])
            .unwrap();
        c.pragma_update(None, "user_version", 2).unwrap();
        drop(c);
        let bytes = std::fs::read(&path).unwrap();
        let opened = Store::open(&path);
        if corrupt {
            assert!(opened.is_err());
            assert_eq!(std::fs::read(&path).unwrap(), bytes);
        } else {
            let snapshot = opened.unwrap().snapshot().unwrap();
            assert_eq!(snapshot.revision, 1);
            assert!(snapshot.tasks[0].retry.is_none());
        }
        let c = rusqlite::Connection::open(path).unwrap();
        assert_eq!(
            c.query_row("SELECT payload FROM tasks", [], |r| r.get::<_, String>(0))
                .unwrap(),
            payload
        );
        assert_eq!(
            c.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
                .unwrap(),
            if corrupt { 2 } else { 3 }
        );
    }
}

#[test]
fn retry_serialization_rejects_raw_fields_and_unknown_codes() {
    let retry = task().retry.unwrap();
    let mut value = serde_json::to_value(&retry).unwrap();
    value["raw_error"] = "synthetic".into();
    assert!(serde_json::from_value::<StoredRetry>(value).is_err());
    let mut value = serde_json::to_value(&retry).unwrap();
    value["budget"]["raw"] = true.into();
    assert!(serde_json::from_value::<StoredRetry>(value).is_err());
    let mut value = serde_json::to_value(&retry).unwrap();
    value["reservation"]["retry_after"] = "synthetic".into();
    assert!(serde_json::from_value::<StoredRetry>(value).is_err());
    assert!(serde_json::from_str::<SafeFailureCode>("\"raw_transport_error\"").is_err());
    let mut value = serde_json::to_value(task()).unwrap();
    value.as_object_mut().unwrap().remove("retry");
    value["state"] = "paused".into();
    assert!(serde_json::from_value::<StoredTask>(value)
        .unwrap()
        .retry
        .is_none());
}
