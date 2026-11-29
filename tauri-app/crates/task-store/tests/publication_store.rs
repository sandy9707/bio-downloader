use rusqlite::Connection;
use task_store::publication::*;
use task_store::*;

fn task(id: &str) -> StoredTask {
    StoredTask {
        settlement: None,
        id: id.into(),
        generation: 7,
        state: TaskState::Queued,
        desired_control: DesiredControl::Continue,
        retry: None,
        observed_total: None,
        verification: Verification::Unchecked,
        source: StoredSource::PublicUrl("https://example.invalid/data".into()),
        destination: "/synthetic/data.bin".into(),
        expected_size: None,
        expected_md5: None,
        coverage_bytes: 0,
        received_network_bytes: 0,
        network_mode: NetworkMode::Direct,
        last_error: None,
    }
}
fn context(uuid: &str, t: &StoredTask) -> StoredPublicationContext {
    use sha2::{Digest, Sha256};
    let mut c = StoredPublicationContext {
        binding: StoredPublicationBinding {
            store_uuid: uuid.into(),
            task_uuid: "22222222-2222-4222-8222-222222222222".into(),
            publication_uuid: "33333333-3333-4333-8333-333333333333".into(),
            origin_generation: t.generation,
            metadata_digest: String::new(),
        },
        destination: t.destination.clone(),
        source_identity: format!("{:x}", Sha256::digest(b"https://example.invalid/data")),
        expected_size: t.expected_size,
        expected_md5: t.expected_md5.clone(),
        parent_identity: StoredFileIdentity::UnixV1 {
            device: u64::MAX,
            inode: 1,
        },
    };
    c.binding.metadata_digest = metadata_digest_v1(&t.id, &c, &t.network_mode).unwrap();
    c
}
fn identity(inode: u64) -> StoredFileIdentity {
    StoredFileIdentity::UnixV1 {
        device: u64::MAX,
        inode,
    }
}
fn receipt(c: &StoredPublicationContext) -> StoredStreamReceipt {
    StoredStreamReceipt {
        schema: 2,
        context: c.clone(),
        bytes: 19,
        observed_total: None,
        md5_verified: false,
        content_sha256: "a".repeat(64),
        anchor_identity: identity(2),
        stream_cleanup: StoredStreamCleanupProof {
            version: 1,
            part_identity: identity(2),
            journal_identity: identity(3),
            journal_len: 128,
            journal_sha256: "b".repeat(64),
            receipt_identity: identity(4),
        },
    }
}
fn row(
    t: &StoredTask,
    c: &StoredPublicationContext,
    transition: PublicationTransition,
) -> PublicationCandidateRow {
    PublicationCandidateRow {
        task_id: t.id.clone(),
        context: c.clone(),
        transition,
    }
}
fn candidate(
    t: &StoredTask,
    c: &StoredPublicationContext,
    transition: PublicationTransition,
) -> PublicationCandidate {
    PublicationCandidate {
        tasks: vec![t.clone()],
        publications: vec![row(t, c, transition)],
    }
}

#[test]
fn empty_v4_is_explicit_and_stable() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("tasks.sqlite");
    let store = PublicationStore::open(&path, PublicationOpenPolicy::CreateOrOpenV4).unwrap();
    let first = store.snapshot().unwrap();
    assert_eq!(first.revision, 0);
    assert!(first.publications.is_empty());
    drop(store);
    let reopened = PublicationStore::open(&path, PublicationOpenPolicy::CreateOrOpenV4).unwrap();
    assert_eq!(first, reopened.snapshot().unwrap());
    assert!(matches!(
        task_store::Store::open(&path),
        Err(task_store::StoreError::UnsupportedSchema(4))
    ));
}

#[test]
fn migration_backup_and_preopened_legacy_writers() {
    let d = tempfile::tempdir().unwrap();
    let path = d.path().join("old.db");
    let backup = d.path().join("backup.db");
    let mut old = Store::open(&path).unwrap();
    old.commit(0, &[task("legacy")]).unwrap();
    let before = old.snapshot().unwrap();
    let frozen = Connection::open(&path).unwrap();
    let payload: String = frozen
        .query_row("SELECT payload FROM tasks", [], |r| r.get(0))
        .unwrap();
    assert!(matches!(
        PublicationStore::open(&path, PublicationOpenPolicy::CreateOrOpenV4),
        Err(StoreError::MigrationRequired)
    ));
    let mut new = PublicationStore::open(
        &path,
        PublicationOpenPolicy::MigrateWithBackup {
            backup_path: backup.clone(),
        },
    )
    .unwrap();
    let migrated = new.snapshot().unwrap();
    assert_eq!(before.tasks, migrated.tasks);
    assert_eq!(before.revision, migrated.revision);
    assert!(migrated.publications.is_empty());
    assert_eq!(Store::open(&backup).unwrap().snapshot().unwrap(), before);
    assert_eq!(
        frozen
            .query_row("SELECT payload FROM tasks", [], |r| r.get::<_, String>(0))
            .unwrap(),
        payload
    );
    assert!(old.snapshot().is_err());
    assert!(old.commit(1, &[]).is_err());
    assert!(old.recover_interrupted(1).is_err());
    // Frozen old SQL, not the newly schema-aware Store methods.
    for sql in [
        "DELETE FROM tasks",
        "UPDATE tasks SET payload=payload",
        "INSERT INTO tasks VALUES('x',1,'{}')",
        "UPDATE store_meta SET revision=2",
        "DELETE FROM store_meta",
        "INSERT INTO store_meta VALUES(1,2,'x')",
        "INSERT INTO publication_ledger VALUES('a','b','c','{}')",
        "DELETE FROM publication_ledger",
        "UPDATE publication_ledger SET payload='{}'",
    ] {
        assert!(frozen.execute(sql, []).is_err(), "{sql}");
        assert_eq!(new.snapshot().unwrap(), migrated);
    }
    let c = context(&migrated.store_uuid, &before.tasks[0]);
    assert!(new
        .commit(
            1,
            &candidate(&before.tasks[0], &c, PublicationTransition::Bind)
        )
        .is_err());
    new.commit(
        1,
        &PublicationCandidate {
            tasks: before.tasks.clone(),
            publications: vec![],
        },
    )
    .unwrap();
}
#[test]
fn full_receipt_cas_keep_cleanup_and_reopen() {
    let d = tempfile::tempdir().unwrap();
    let path = d.path().join("db");
    let mut a = PublicationStore::open(&path, PublicationOpenPolicy::CreateOrOpenV4).unwrap();
    let mut b = PublicationStore::open(&path, PublicationOpenPolicy::CreateOrOpenV4).unwrap();
    let mut t = task("new");
    let c = context(&a.snapshot().unwrap().store_uuid, &t);
    let bind = candidate(&t, &c, PublicationTransition::Bind);
    a.commit(0, &bind).unwrap();
    assert!(matches!(
        b.commit(0, &bind),
        Err(StoreError::StaleRevision { .. })
    ));
    t.state = TaskState::Completed;
    t.coverage_bytes = 19;
    assert!(a
        .commit(1, &candidate(&t, &c, PublicationTransition::Keep))
        .is_err());
    let r = receipt(&c);
    let result = a
        .commit(
            1,
            &candidate(&t, &c, PublicationTransition::Commit { receipt: r.clone() }),
        )
        .unwrap();
    assert_eq!(
        result.publications[0]
            .committed
            .as_ref()
            .unwrap()
            .committed_revision,
        2
    );
    assert_eq!(
        result.publications[0]
            .committed
            .as_ref()
            .unwrap()
            .receipt
            .observed_total,
        None
    );
    assert!(a
        .commit(
            2,
            &PublicationCandidate {
                tasks: vec![t.clone()],
                publications: vec![]
            }
        )
        .is_err());
    assert!(a
        .commit(
            2,
            &candidate(&t, &c, PublicationTransition::Commit { receipt: r.clone() })
        )
        .is_err());
    a.commit(2, &candidate(&t, &c, PublicationTransition::Keep))
        .unwrap();
    a.commit(3, &candidate(&t, &c, PublicationTransition::CleanupDone))
        .unwrap();
    a.commit(4, &candidate(&t, &c, PublicationTransition::Keep))
        .unwrap();
    let s = b.snapshot().unwrap();
    let done = s.publications[0].committed.as_ref().unwrap();
    assert!(!done.cleanup_pending);
    assert_eq!(done.committed_revision, 2);
    assert_eq!(done.receipt, r);
    assert!(a
        .commit(5, &candidate(&t, &c, PublicationTransition::CleanupDone))
        .is_err());
    drop(a);
    assert_eq!(
        PublicationStore::open(&path, PublicationOpenPolicy::CreateOrOpenV4)
            .unwrap()
            .snapshot()
            .unwrap(),
        s
    );
}
#[test]
fn typed_receipt_negative_matrix_is_atomic() {
    let d = tempfile::tempdir().unwrap();
    let mut s =
        PublicationStore::open(d.path().join("db"), PublicationOpenPolicy::CreateOrOpenV4).unwrap();
    let mut t = task("new");
    let c = context(&s.snapshot().unwrap().store_uuid, &t);
    s.commit(0, &candidate(&t, &c, PublicationTransition::Bind))
        .unwrap();
    let before = s.snapshot().unwrap();
    t.state = TaskState::Completed;
    t.coverage_bytes = 19;
    let good = receipt(&c);
    for change in 0..15 {
        let mut r = good.clone();
        match change {
            0 => r.schema = 1,
            1 => r.stream_cleanup.version = 2,
            2 => r.stream_cleanup.journal_len = 0,
            3 => r.stream_cleanup.journal_len = 65537,
            4 => r.stream_cleanup.journal_sha256 = "A".repeat(64),
            5 => r.content_sha256 = "x".repeat(64),
            6 => r.observed_total = Some(20),
            7 => r.bytes = u64::MAX,
            8 => r.stream_cleanup.part_identity = identity(9),
            9 => {
                r.stream_cleanup.journal_identity = StoredFileIdentity::UnixV1 {
                    device: 4,
                    inode: 3,
                }
            }
            10 => r.anchor_identity = identity(1),
            11 => r.md5_verified = true,
            12 => r.context.binding.origin_generation = 6,
            13 => {
                r.stream_cleanup.receipt_identity = StoredFileIdentity::WindowsV1 {
                    volume_serial: 1,
                    file_id: [0; 16],
                }
            }
            _ => r.stream_cleanup.receipt_identity = identity(3),
        }
        assert!(
            s.commit(
                1,
                &candidate(&t, &c, PublicationTransition::Commit { receipt: r })
            )
            .is_err(),
            "case {change}"
        );
        assert_eq!(s.snapshot().unwrap(), before);
    }
    let mut json = serde_json::to_value(&good).unwrap();
    json["unknown"] = true.into();
    assert!(serde_json::from_value::<StoredStreamReceipt>(json).is_err());
    let mut json = serde_json::to_value(&good).unwrap();
    json.as_object_mut().unwrap().remove("stream_cleanup");
    assert!(serde_json::from_value::<StoredStreamReceipt>(json).is_err());
    let mut json = serde_json::to_value(&good).unwrap();
    json["stream_cleanup"] = serde_json::Value::Null;
    assert!(serde_json::from_value::<StoredStreamReceipt>(json).is_err());
    s.commit(
        1,
        &candidate(&t, &c, PublicationTransition::Commit { receipt: good }),
    )
    .unwrap();
}
#[test]
fn invalid_bind_contexts_and_sizes() {
    let d = tempfile::tempdir().unwrap();
    let mut s =
        PublicationStore::open(d.path().join("db"), PublicationOpenPolicy::CreateOrOpenV4).unwrap();
    let t = task("x");
    let c = context(&s.snapshot().unwrap().store_uuid, &t);
    for change in 0..10 {
        let mut c = c.clone();
        match change {
            0 => c.binding.task_uuid = "00000000-0000-0000-0000-000000000000".into(),
            1 => c.binding.task_uuid = "22222222-2222-5222-8222-222222222222".into(),
            2 => c.binding.store_uuid = c.binding.task_uuid.clone(),
            3 => c.binding.origin_generation = u64::MAX,
            4 => c.binding.metadata_digest = "0".repeat(64),
            5 => c.destination = "/a/../data.bin".into(),
            6 => c.destination = "/a/./data.bin".into(),
            7 => c.destination = "/a/.http-transfer.part".into(),
            8 => c.source_identity = "A".repeat(64),
            _ => c.destination = format!("/{}", "x".repeat(16384)).into(),
        };
        assert!(s
            .commit(0, &candidate(&t, &c, PublicationTransition::Bind))
            .is_err());
        assert_eq!(s.snapshot().unwrap().revision, 0);
    }
    let mut over = t.clone();
    over.id = "x".repeat(4097);
    let c = context(&s.snapshot().unwrap().store_uuid, &over);
    assert!(s
        .commit(0, &candidate(&over, &c, PublicationTransition::Bind))
        .is_err());
}
#[test]
fn unknown_foreign_and_existing_backup_fail_closed() {
    let d = tempfile::tempdir().unwrap();
    for version in [1, 5, -1] {
        let p = d.path().join(format!("v{version}"));
        let c = Connection::open(&p).unwrap();
        c.pragma_update(None, "user_version", version).unwrap();
        assert!(matches!(
            PublicationStore::open(&p, PublicationOpenPolicy::CreateOrOpenV4),
            Err(StoreError::UnsupportedSchema(_))
        ));
    }
    let p = d.path().join("foreign");
    let c = Connection::open(&p).unwrap();
    c.execute("CREATE TABLE foreign_table(x)", []).unwrap();
    assert!(PublicationStore::open(&p, PublicationOpenPolicy::CreateOrOpenV4).is_err());
    let p = d.path().join("old");
    let old = Store::open(&p).unwrap();
    let backup = d.path().join("exists");
    std::fs::write(&backup, b"sentinel").unwrap();
    assert!(PublicationStore::open(
        &p,
        PublicationOpenPolicy::MigrateWithBackup {
            backup_path: backup.clone()
        }
    )
    .is_err());
    assert_eq!(std::fs::read(backup).unwrap(), b"sentinel");
    assert_eq!(old.snapshot().unwrap().revision, 0);
}

#[test]
fn canonical_metadata_golden_and_unknown_total() {
    let t = task("x");
    let mut c = context("11111111-1111-4111-8111-111111111111", &t);
    let bytes = metadata_bytes_v1(&t.id, &c, &NetworkMode::Direct).unwrap();
    let expected = concat!(
        "pro3-publication-metadata-v1\0",
        r#"["11111111-1111-4111-8111-111111111111","22222222-2222-4222-8222-222222222222","x",7,"81f0afaa0ff2bfe0018269765ad19a85ebb902dac09d6df6d502c061721d49a6","/synthetic/data.bin",["UnixV1",18446744073709551615,1],null,null,"direct"]"#
    );
    assert_eq!(bytes, expected.as_bytes());
    assert_eq!(
        metadata_digest_v1(&t.id, &c, &NetworkMode::Direct).unwrap(),
        "9f880584788c7f569f55ee6211e743459aa9a592ddc65bab71cb185f68103bd8"
    );
    c.expected_size = Some(0);
    assert_ne!(
        metadata_bytes_v1(&t.id, &c, &NetworkMode::Direct).unwrap(),
        bytes
    );
    assert!(!String::from_utf8(bytes).unwrap().contains("https://"));
}
#[test]
fn schema2_migration_and_ddl_failure_preserve_original() {
    let d = tempfile::tempdir().unwrap();
    let path = d.path().join("old");
    let mut old = Store::open(&path).unwrap();
    old.commit(0, &[task("legacy")]).unwrap();
    let snap = old.snapshot().unwrap();
    drop(old);
    let c = Connection::open(&path).unwrap();
    c.pragma_update(None, "user_version", 2).unwrap();
    // Force DDL failure after meta replacement, proving whole migration rollback.
    c.execute("CREATE TABLE publication_ledger(sentinel)", [])
        .unwrap();
    let backup = d.path().join("backup-failed");
    assert!(PublicationStore::open(
        &path,
        PublicationOpenPolicy::MigrateWithBackup {
            backup_path: backup
        }
    )
    .is_err());
    assert_eq!(
        c.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
            .unwrap(),
        2
    );
    assert!(c.prepare("SELECT store_uuid FROM store_meta").is_err());
    c.execute("DROP TABLE publication_ledger", []).unwrap();
    let migrated = PublicationStore::open(
        &path,
        PublicationOpenPolicy::MigrateWithBackup {
            backup_path: d.path().join("backup-good"),
        },
    )
    .unwrap()
    .snapshot()
    .unwrap();
    assert_eq!(migrated.tasks, snap.tasks);
    assert_eq!(migrated.revision, snap.revision);
    assert!(migrated.publications.is_empty());
}
#[test]
fn all_write_cutpoints_rollback_real_bound_rows() {
    let d = tempfile::tempdir().unwrap();
    let path = d.path().join("db");
    let mut s = PublicationStore::open(&path, PublicationOpenPolicy::CreateOrOpenV4).unwrap();
    let t = task("x");
    let c = context(&s.snapshot().unwrap().store_uuid, &t);
    s.commit(0, &candidate(&t, &c, PublicationTransition::Bind))
        .unwrap();
    let before = s.snapshot().unwrap();
    let raw = Connection::open(&path).unwrap();
    for (table, action) in [
        ("tasks", "DELETE"),
        ("tasks", "INSERT"),
        ("publication_ledger", "DELETE"),
        ("publication_ledger", "INSERT"),
        ("store_meta", "UPDATE"),
    ] {
        raw.execute_batch(&format!("CREATE TRIGGER injected BEFORE {action} ON {table} BEGIN SELECT RAISE(ABORT,'injected'); END;")).unwrap();
        assert!(s
            .commit(1, &candidate(&t, &c, PublicationTransition::Keep))
            .is_err());
        assert_eq!(s.snapshot().unwrap(), before);
        raw.execute_batch("DROP TRIGGER injected").unwrap();
    }
    s.commit(1, &candidate(&t, &c, PublicationTransition::Keep))
        .unwrap();
}

#[test]
fn shared_http_stream_receipt_wire_golden() {
    let json: serde_json::Value =
        serde_json::from_str(include_str!("fixtures/stream-receipt-v2.json")).unwrap();
    let receipt: StoredStreamReceipt = serde_json::from_value(json.clone()).unwrap();
    assert_eq!(serde_json::to_value(&receipt).unwrap(), json);
    for path in [
        "context",
        "binding",
        "parent_identity",
        "stream_cleanup",
        "receipt_identity",
    ] {
        let mut unknown = json.clone();
        let object = match path {
            "binding" => &mut unknown["context"]["binding"],
            "parent_identity" => &mut unknown["context"]["parent_identity"],
            "receipt_identity" => &mut unknown["stream_cleanup"]["receipt_identity"],
            _ => &mut unknown[path],
        };
        object["unknown"] = true.into();
        assert!(serde_json::from_value::<StoredStreamReceipt>(unknown).is_err());
    }
    assert_eq!(
        metadata_digest_v1("golden-task", &receipt.context, &NetworkMode::Direct).unwrap(),
        "722dd9a9d438b87a6c3e402ef6fb127677eae6de926199ede3a4bf80c6c4b667"
    );
}

#[test]
fn simultaneous_publication_cas_has_exactly_one_winner() {
    let d = tempfile::tempdir().unwrap();
    let path = d.path().join("db");
    let first = PublicationStore::open(&path, PublicationOpenPolicy::CreateOrOpenV4).unwrap();
    drop(first);
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
    let handles: Vec<_> = (0..2)
        .map(|_| {
            let path = path.clone();
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                let mut s =
                    PublicationStore::open(path, PublicationOpenPolicy::CreateOrOpenV4).unwrap();
                barrier.wait();
                s.commit(
                    0,
                    &PublicationCandidate {
                        tasks: vec![],
                        publications: vec![],
                    },
                )
            })
        })
        .collect();
    let results: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
    assert_eq!(
        results
            .iter()
            .filter(|r| matches!(
                r,
                Err(StoreError::StaleRevision {
                    expected: 0,
                    actual: 1
                })
            ))
            .count(),
        1
    );
}
