use rusqlite::Connection;
use std::{
    fs,
    sync::{Arc, Barrier},
    thread,
};
use task_store::{
    DesiredControl, NetworkMode, Snapshot, Store, StoreError, StoredSource, StoredTask, TaskState,
    Verification, AUTHORIZATION_REQUIRED_LABEL,
};
use tempfile::tempdir;

fn task(id: &str) -> StoredTask {
    StoredTask {
        settlement: None,
        id: id.into(),
        generation: 1,
        state: TaskState::Queued,
        desired_control: DesiredControl::Continue,
        retry: None,
        observed_total: None,
        verification: Verification::Unchecked,
        source: StoredSource::PublicUrl("https://example.invalid/file.fastq.gz".into()),
        destination: "synthetic/file.fastq.gz".into(),
        expected_size: Some(100),
        expected_md5: Some("0123456789abcdef0123456789abcdef".into()),
        coverage_bytes: 0,
        received_network_bytes: 0,
        network_mode: NetworkMode::Accelerated,
        last_error: None,
    }
}

#[test]
fn empty_is_revision_zero_and_paths_are_explicit() {
    let dir = tempdir().unwrap();
    let store = Store::open(dir.path().join("tasks.db")).unwrap();
    assert_eq!(
        store.snapshot().unwrap(),
        Snapshot {
            revision: 0,
            tasks: vec![]
        }
    );
    assert!(matches!(Store::open(""), Err(StoreError::InvalidPath)));
    assert!(matches!(
        Store::open(":memory:"),
        Err(StoreError::InvalidPath)
    ));
}

#[test]
fn save_load_preserves_metadata_order_and_durable_transitions() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("tasks.db");
    let mut tasks = vec![task("z"), task("a")];
    for (i, state) in [
        TaskState::Preparing,
        TaskState::Running,
        TaskState::Paused,
        TaskState::Running,
        TaskState::Completed,
        TaskState::Failed,
        TaskState::Cancelled,
    ]
    .into_iter()
    .enumerate()
    {
        let mut store = Store::open(&path).unwrap();
        tasks[0].state = state;
        tasks[0].received_network_bytes = 42;
        tasks[0].last_error = Some("synthetic diagnostic".into());
        tasks[1].network_mode = NetworkMode::Direct;
        tasks[1].expected_md5 = None;
        let revision = store.commit(i as u64, &tasks).unwrap();
        assert_eq!(revision, i as u64 + 1);
        drop(store);
        assert_eq!(
            Store::open(&path).unwrap().snapshot().unwrap(),
            Snapshot {
                revision,
                tasks: tasks.clone()
            }
        );
    }
}

#[test]
fn stale_two_connections_never_overwrite() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("tasks.db");
    let mut a = Store::open(&path).unwrap();
    let mut b = Store::open(&path).unwrap();
    assert_eq!(b.snapshot().unwrap().revision, 0);
    a.commit(0, &[task("winner")]).unwrap();
    assert!(matches!(
        b.commit(0, &[task("stale")]),
        Err(StoreError::StaleRevision {
            expected: 0,
            actual: 1
        })
    ));
    assert_eq!(b.snapshot().unwrap().tasks, vec![task("winner")]);
    assert_eq!(b.commit(1, &[]).unwrap(), 2);
    assert!(a.snapshot().unwrap().tasks.is_empty());
}

#[test]
fn concurrent_connections_have_exactly_one_cas_winner() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("tasks.db");
    Store::open(&path).unwrap();
    let barrier = Arc::new(Barrier::new(2));
    let handles: Vec<_> = ["a", "b"]
        .into_iter()
        .map(|id| {
            let path = path.clone();
            let barrier = barrier.clone();
            thread::spawn(move || {
                let mut s = Store::open(path).unwrap();
                barrier.wait();
                s.commit(0, &[task(id)])
            })
        })
        .collect();
    let results: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
    assert_eq!(
        results
            .iter()
            .filter(|r| matches!(r, Err(StoreError::StaleRevision { .. })))
            .count(),
        1
    );
    assert_eq!(Store::open(path).unwrap().snapshot().unwrap().revision, 1);
}

#[test]
fn duplicate_ids_reject_atomically() {
    let dir = tempdir().unwrap();
    let mut s = Store::open(dir.path().join("tasks.db")).unwrap();
    s.commit(0, &[task("original")]).unwrap();
    let before = s.snapshot().unwrap();
    assert!(matches!(
        s.commit(1, &[task("dup"), task("dup")]),
        Err(StoreError::InvalidTask(_))
    ));
    assert_eq!(s.snapshot().unwrap(), before);
}

#[test]
fn integer_overflow_and_invalid_bytes_reject_atomically() {
    let dir = tempdir().unwrap();
    let mut s = Store::open(dir.path().join("tasks.db")).unwrap();
    let mut t = task("a");
    t.expected_size = Some(i64::MAX as u64);
    t.received_network_bytes = i64::MAX as u64;
    t.generation = i64::MAX as u64;
    s.commit(0, &[t.clone()]).unwrap();
    let before = s.snapshot().unwrap();
    for field in 0..3 {
        let mut bad = t.clone();
        match field {
            0 => bad.generation = u64::MAX,
            1 => bad.expected_size = Some(u64::MAX),
            _ => bad.received_network_bytes = u64::MAX,
        }
        assert!(matches!(
            s.commit(1, &[bad]),
            Err(StoreError::IntegerOverflow(_))
        ));
        assert_eq!(s.snapshot().unwrap(), before);
    }
    let mut bad = task("b");
    bad.coverage_bytes = 101;
    assert!(matches!(
        s.commit(1, &[bad]),
        Err(StoreError::InvalidTask(_))
    ));
    assert!(matches!(
        s.commit(u64::MAX, &[]),
        Err(StoreError::IntegerOverflow(_))
    ));
    assert_eq!(s.snapshot().unwrap(), before);
}

#[test]
fn corrupt_database_is_not_overwritten() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("tasks.db");
    let bytes = b"not a sqlite database; preserve user bytes";
    fs::write(&path, bytes).unwrap();
    assert!(Store::open(&path).is_err());
    assert_eq!(fs::read(path).unwrap(), bytes);
}

#[test]
fn future_schema_and_foreign_database_are_not_overwritten() {
    let dir = tempdir().unwrap();
    for future in [false, true] {
        let path = dir
            .path()
            .join(if future { "future.db" } else { "foreign.db" });
        let c = Connection::open(&path).unwrap();
        c.execute_batch(
            "CREATE TABLE user_data(value TEXT); INSERT INTO user_data VALUES ('keep');",
        )
        .unwrap();
        if future {
            c.pragma_update(None, "user_version", 999).unwrap();
        }
        drop(c);
        let before = fs::read(&path).unwrap();
        let result = Store::open(&path);
        if future {
            assert!(matches!(result, Err(StoreError::UnsupportedSchema(999))));
        } else {
            assert!(matches!(result, Err(StoreError::ForeignDatabase)));
        }
        assert_eq!(fs::read(path).unwrap(), before);
    }
}

#[test]
fn startup_recovery_is_explicit_durable_and_idempotent() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("tasks.db");
    let mut tasks: Vec<_> = [
        TaskState::Running,
        TaskState::Preparing,
        TaskState::Queued,
        TaskState::Completed,
        TaskState::Paused,
        TaskState::Failed,
        TaskState::Cancelled,
    ]
    .into_iter()
    .enumerate()
    .map(|(i, state)| {
        let mut t = task(&i.to_string());
        t.state = state;
        t.received_network_bytes = 23;
        t
    })
    .collect();
    Store::open(&path).unwrap().commit(0, &tasks).unwrap();
    let mut s = Store::open(&path).unwrap();
    assert_eq!(s.snapshot().unwrap().tasks, tasks);
    assert!(matches!(
        s.recover_interrupted(0),
        Err(StoreError::StaleRevision { .. })
    ));
    assert_eq!(s.recover_interrupted(1).unwrap(), 2);
    tasks[0].state = TaskState::Paused;
    tasks[1].state = TaskState::Paused;
    tasks[2].state = TaskState::Paused;
    assert_eq!(s.snapshot().unwrap().tasks, tasks);
    assert_eq!(s.recover_interrupted(2).unwrap(), 2);
    drop(s);
    assert_eq!(
        Store::open(path).unwrap().snapshot().unwrap(),
        Snapshot { revision: 2, tasks }
    );
}

#[test]
fn invalid_record_fields_reject_without_writes() {
    let dir = tempdir().unwrap();
    let mut s = Store::open(dir.path().join("tasks.db")).unwrap();
    for field in 0..4 {
        let mut bad = task("a");
        match field {
            0 => bad.id = "  ".into(),
            1 => bad.source = StoredSource::PublicUrl(String::new()),
            2 => bad.destination = "".into(),
            _ => bad.expected_md5 = Some("not-md5".into()),
        }
        assert!(matches!(
            s.commit(0, &[bad]),
            Err(StoreError::InvalidTask(_))
        ));
        assert_eq!(s.snapshot().unwrap().revision, 0);
    }
    let mut unknown_size = task("unknown");
    unknown_size.expected_size = None;
    unknown_size.received_network_bytes = 101;
    assert_eq!(s.commit(0, &[unknown_size]).unwrap(), 1);
}

#[test]
fn failed_sql_insert_rolls_back_deletion_and_revision() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("tasks.db");
    let mut s = Store::open(&path).unwrap();
    s.commit(0, &[task("keep")]).unwrap();
    let before = s.snapshot().unwrap();
    Connection::open(path).unwrap().execute_batch(
        "CREATE TRIGGER fail_insert BEFORE INSERT ON tasks BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END;"
    ).unwrap();
    assert!(matches!(
        s.commit(1, &[task("replacement")]),
        Err(StoreError::Sqlite(_))
    ));
    assert_eq!(s.snapshot().unwrap(), before);
}

#[test]
fn malformed_owned_payload_and_future_owned_schema_fail_closed() {
    let dir = tempdir().unwrap();
    for future in [false, true] {
        let path = dir
            .path()
            .join(if future { "future.db" } else { "invalid.db" });
        Store::open(&path)
            .unwrap()
            .commit(0, &[task("keep")])
            .unwrap();
        let c = Connection::open(&path).unwrap();
        if future {
            c.pragma_update(None, "user_version", 4).unwrap();
        } else {
            c.execute("UPDATE tasks SET payload = '{broken'", [])
                .unwrap();
        }
        drop(c);
        let before = fs::read(&path).unwrap();
        assert!(Store::open(&path).is_err());
        assert_eq!(fs::read(path).unwrap(), before);
    }
}

#[test]
fn metadata_has_only_typed_network_mode_and_no_token_slot() {
    let value = serde_json::to_value(task("safe")).unwrap();
    assert_eq!(value["network_mode"], "accelerated");
    assert_eq!(value.as_object().unwrap().len(), 15);
    let mut with_token = value.clone();
    with_token["token"] = "synthetic-rejected-field".into();
    assert!(serde_json::from_value::<StoredTask>(with_token).is_err());
    let mut bad_mode = value;
    bad_mode["network_mode"] = "automatic".into();
    assert!(serde_json::from_value::<StoredTask>(bad_mode).is_err());
}

#[test]
fn network_accounting_may_exceed_size_but_coverage_must_not() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("v2.db");
    let mut s = Store::open(&path).unwrap();
    let mut t = task("retry");
    t.coverage_bytes = 80;
    t.received_network_bytes = 250;
    s.commit(0, &[t.clone()]).unwrap();
    assert_eq!(
        Store::open(&path).unwrap().snapshot().unwrap().tasks,
        vec![t.clone()]
    );
    t.coverage_bytes = 101;
    assert!(matches!(
        s.commit(1, &[t.clone()]),
        Err(StoreError::InvalidTask(_))
    ));
    t.coverage_bytes = u64::MAX;
    assert!(matches!(
        s.commit(1, &[t]),
        Err(StoreError::IntegerOverflow(_))
    ));
    assert_eq!(s.snapshot().unwrap().revision, 1);
    assert_eq!(
        Connection::open(path)
            .unwrap()
            .pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
            .unwrap(),
        3
    );
}

#[test]
fn public_source_rejects_credentials_query_fragment_and_bad_scheme() {
    let dir = tempdir().unwrap();
    let mut s = Store::open(dir.path().join("v2.db")).unwrap();
    for url in [
        "https://user:secret@example.invalid/file",
        "https://@example.invalid/file",
        "https://example.invalid/file?",
        "https://example.invalid/file?sig=synthetic",
        "https://example.invalid/file#",
        "ftp://example.invalid/file",
        "not a URL",
    ] {
        let mut t = task("bad");
        t.source = StoredSource::PublicUrl(url.into());
        let error = s.commit(0, &[t]).unwrap_err();
        assert!(matches!(error, StoreError::InvalidTask(_)));
        assert!(!error.to_string().contains(url));
    }
    assert_eq!(s.snapshot().unwrap().revision, 0);
}

#[test]
fn authorization_source_contains_only_fixed_label_and_fingerprint() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("v2.db");
    let mut s = Store::open(&path).unwrap();
    let mut t = task("authorization");
    t.state = TaskState::Paused;
    t.source = StoredSource::NeedsAuthorization {
        display_label: AUTHORIZATION_REQUIRED_LABEL.into(),
        source_identity: "a".repeat(64),
    };
    s.commit(0, &[t.clone()]).unwrap();
    assert_eq!(s.snapshot().unwrap().tasks, vec![t.clone()]);
    for (label, identity) in [
        (
            "https://example.invalid/private?sig=synthetic",
            "a".repeat(64),
        ),
        (AUTHORIZATION_REQUIRED_LABEL, "not-a-hash".into()),
    ] {
        t.source = StoredSource::NeedsAuthorization {
            display_label: label.into(),
            source_identity: identity,
        };
        assert!(matches!(
            s.commit(1, &[t.clone()]),
            Err(StoreError::InvalidTask(_))
        ));
    }
    drop(s);
    let bytes = fs::read(path).unwrap();
    assert!(!bytes
        .windows(b"sig=synthetic".len())
        .any(|w| w == b"sig=synthetic"));
}

#[test]
fn v1_is_explicitly_rejected_without_migration_or_byte_changes() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("legacy.db");
    let c = Connection::open(&path).unwrap();
    c.execute_batch(
        "PRAGMA application_id=1347703627; PRAGMA user_version=1;
        CREATE TABLE store_meta(singleton INTEGER PRIMARY KEY, revision INTEGER NOT NULL);
        INSERT INTO store_meta VALUES(1,7);
        CREATE TABLE tasks(id TEXT PRIMARY KEY,position INTEGER,payload TEXT);",
    )
    .unwrap();
    c.execute("INSERT INTO tasks VALUES('legacy',0,?1)", [r#"{"url":"https://example.invalid/file?sig=synthetic-private-marker","received_bytes":42}"#]).unwrap();
    drop(c);
    let before = fs::read(&path).unwrap();
    let error = match Store::open(&path) {
        Err(error) => error,
        Ok(_) => panic!("v1 must be rejected"),
    };
    assert!(matches!(error, StoreError::UnsupportedSchema(1)));
    assert!(!error.to_string().contains("synthetic-private-marker"));
    assert_eq!(fs::read(path).unwrap(), before);
}

#[test]
fn control_recovery_cancels_intent_and_never_autostarts_queue() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("control.db");
    let mut s = Store::open(&path).unwrap();
    let mut tasks = Vec::new();
    for state in [
        TaskState::Queued,
        TaskState::Preparing,
        TaskState::Running,
        TaskState::Paused,
        TaskState::Completed,
        TaskState::Failed,
        TaskState::Cancelled,
    ] {
        for control in [
            DesiredControl::Continue,
            DesiredControl::Pause,
            DesiredControl::Cancel,
        ] {
            let mut t = task(&tasks.len().to_string());
            t.state = state.clone();
            t.desired_control = control;
            tasks.push(t);
        }
    }
    s.commit(0, &tasks).unwrap();
    assert_eq!(s.recover_interrupted(1).unwrap(), 2);
    let got = s.snapshot().unwrap();
    for (before, after) in tasks.iter().zip(&got.tasks) {
        let expected = if matches!(
            before.state,
            TaskState::Completed | TaskState::Failed | TaskState::Cancelled
        ) {
            before.state.clone()
        } else if before.desired_control == DesiredControl::Cancel {
            TaskState::Cancelled
        } else {
            TaskState::Paused
        };
        assert_eq!(after.state, expected);
        assert_eq!(after.desired_control, DesiredControl::Continue);
        assert_eq!(after.generation, before.generation);
    }
    assert_eq!(s.recover_interrupted(2).unwrap(), 2);
    drop(s);
    assert_eq!(Store::open(path).unwrap().snapshot().unwrap(), got);
}

#[test]
fn observed_total_and_verification_are_independent_validated_metadata() {
    let dir = tempdir().unwrap();
    let mut s = Store::open(dir.path().join("checks.db")).unwrap();
    let mut t = task("meta");
    t.observed_total = Some(90);
    t.coverage_bytes = 80;
    t.verification = Verification::Md5Verified {
        digest: "abcdef0123456789abcdef0123456789".into(),
    };
    s.commit(0, &[t.clone()]).unwrap();
    let before = s.snapshot().unwrap();
    assert_eq!(before.tasks[0].expected_size, Some(100));
    assert_eq!(before.tasks[0].observed_total, Some(90));
    for case in 0..3 {
        let mut bad = t.clone();
        match case {
            0 => bad.observed_total = Some(u64::MAX),
            1 => bad.observed_total = Some(79),
            _ => {
                bad.verification = Verification::Md5Verified {
                    digest: "bad".into(),
                }
            }
        }
        assert!(s.commit(1, &[bad]).is_err());
        assert_eq!(s.snapshot().unwrap(), before);
    }
    assert!(serde_json::from_str::<Verification>(
        r#"{"md5_verified":{"digest":"abcdef0123456789abcdef0123456789","unexpected":true}}"#
    )
    .is_err());
}

#[test]
fn earlier_unreleased_v2_defaults_do_not_claim_verification() {
    let mut value = serde_json::to_value(task("default")).unwrap();
    let map = value.as_object_mut().unwrap();
    for name in ["desired_control", "observed_total", "verification"] {
        map.remove(name);
    }
    let loaded: StoredTask = serde_json::from_value(value).unwrap();
    assert_eq!(loaded.desired_control, DesiredControl::Continue);
    assert_eq!(loaded.observed_total, None);
    assert_eq!(loaded.verification, Verification::Unchecked);
}

#[test]
fn revision_overflow_cannot_destroy_snapshot() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("tasks.db");
    let mut s = Store::open(&path).unwrap();
    s.commit(0, &[task("keep")]).unwrap();
    Connection::open(path)
        .unwrap()
        .execute("UPDATE store_meta SET revision = ?1", [i64::MAX])
        .unwrap();
    let before = s.snapshot().unwrap();
    assert!(matches!(
        s.commit(i64::MAX as u64, &[]),
        Err(StoreError::IntegerOverflow(_))
    ));
    assert_eq!(s.snapshot().unwrap(), before);
}
