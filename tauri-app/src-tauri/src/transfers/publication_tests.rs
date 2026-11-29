use super::*;
fn directory() -> PathBuf {
    PathBuf::from("/Volumes/lev/Documents/app/闲鱼业务/20260712_生信原始数据下载器/.agents/pro-tauri-3.0.0-20261121/product-publication-wiring-evidence/fixtures")
        .join(format!("b2a-{}", uuid::Uuid::new_v4()))
}
fn experimental(path: &std::path::Path) -> Result<Arc<TransferService>, String> {
    #[cfg(all(unix, feature = "experimental-publication-unix"))]
    std::fs::create_dir_all(path.with_extension("legacy")).unwrap();
    TransferService::open_with_mode(
        path,
        Arc::new(|_: TaskSnapshotDto| {}),
        StartupMode::ExplicitPublicationStore {
            legacy_directory: path.with_extension("legacy"),
        },
    )
}
#[test]
#[cfg(any(not(unix), not(feature = "experimental-publication-unix")))]
fn publication_disabled_before_io() {
    let path = directory();
    let error = experimental(&path).err().unwrap();
    #[cfg(not(unix))]
    assert!(error.contains("UnsupportedPlatform"));
    #[cfg(all(unix, not(feature = "experimental-publication-unix")))]
    assert!(error.contains("FeatureDisabled"));
    assert!(!path.exists());
}
#[cfg(all(unix, feature = "experimental-publication-unix"))]
mod enabled {
    use super::*;
    use task_store::publication::*;
    #[test]
    fn empty_four_reopens_stable_uuid_and_owner_is_held() {
        let path = directory();
        let service = experimental(&path).unwrap();
        assert!(experimental(&path).err().unwrap().contains("OwnerBusy"));
        let store = PublicationStore::open(
            path.join("transfers-v2.sqlite3"),
            PublicationOpenPolicy::CreateOrOpenV4,
        )
        .unwrap();
        let first = store.snapshot().unwrap();
        drop(store);
        assert!(service.submit(vec![]).unwrap().is_empty());
        let key = TaskKeyDto {
            id: "absent".into(),
            generation: 0,
        };
        assert!(service
            .resume(&key)
            .unwrap_err()
            .contains("PublicationNotEnabled"));
        assert!(service
            .retry(&key)
            .unwrap_err()
            .contains("PublicationNotEnabled"));
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let download_dir = path.join("must-not-exist");
        assert!(service
            .submit(vec![SubmitRequest {
                url: format!("http://{}/file", listener.local_addr().unwrap()),
                directory: download_dir.clone(),
                folder: None,
                name: "file".into(),
                size: None,
                md5: None,
                network_mode: NetworkMode::Proxy {
                    url: "http://127.0.0.1:9".into()
                }
            }])
            .unwrap_err()
            .contains("explicit Direct only"));
        service.pump();
        assert_eq!(
            listener.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
        assert!(!download_dir.exists());
        assert!(lock(&service.worker_threads).is_empty());
        assert!(first.tasks.is_empty());
        assert!(task_store::Store::open(path.join("transfers-v2.sqlite3")).is_err());
        drop(service);
        assert!(TransferService::open(&path, Arc::new(|_: TaskSnapshotDto| {})).is_err());
        let service = experimental(&path).unwrap();
        let store = PublicationStore::open(
            path.join("transfers-v2.sqlite3"),
            PublicationOpenPolicy::CreateOrOpenV4,
        )
        .unwrap();
        let second = store.snapshot().unwrap();
        assert_eq!(first.store_uuid, second.store_uuid);
        assert!(second.revision > first.revision);
        assert!(second.tasks.is_empty() && second.publications.is_empty());
        drop(store);
        drop(service);
    }
    #[test]
    fn legacy_unknown_and_corrupt_databases_are_retained() {
        for kind in [0, 2, 3, 99, -1, -2] {
            let path = directory();
            std::fs::create_dir_all(&path).unwrap();
            let db = path.join("transfers-v2.sqlite3");
            if kind == -1 {
                std::fs::write(&db, b"not a database").unwrap();
            } else if kind == -2 {
                std::fs::write(&db, b"").unwrap();
            } else {
                drop(task_store::Store::open(&db).unwrap());
                let c = rusqlite::Connection::open(&db).unwrap();
                c.pragma_update(None, "user_version", kind).unwrap();
            }
            let bytes = std::fs::read(&db).unwrap();
            assert!(experimental(&path).is_err());
            assert_eq!(std::fs::read(&db).unwrap(), bytes);
        }
    }
    #[test]
    fn nonempty_four_recovers_paused_without_network() {
        let path = directory();
        std::fs::create_dir_all(&path).unwrap();
        let db = path.join("transfers-v2.sqlite3");
        let mut store = PublicationStore::open(&db, PublicationOpenPolicy::CreateOrOpenV4).unwrap();
        let task = task_store::StoredTask {
            settlement: None,
            id: "old".into(),
            generation: 7,
            state: task_store::TaskState::Paused,
            desired_control: task_store::DesiredControl::Continue,
            retry: None,
            observed_total: None,
            verification: task_store::Verification::Unchecked,
            source: task_store::StoredSource::NeedsAuthorization {
                display_label: task_store::AUTHORIZATION_REQUIRED_LABEL.into(),
                source_identity: "a".repeat(64),
            },
            destination: path.join("file"),
            expected_size: None,
            expected_md5: None,
            coverage_bytes: 0,
            received_network_bytes: 0,
            network_mode: task_store::NetworkMode::Direct,
            last_error: None,
        };
        store
            .commit(
                0,
                &PublicationCandidate {
                    tasks: vec![task],
                    publications: vec![],
                },
            )
            .unwrap();
        let before = store.snapshot().unwrap();
        drop(store);
        let service = experimental(&path).unwrap();
        assert_eq!(service.snapshots()[0].state, "paused");
        assert_eq!(service.snapshots()[0].key.generation, 8);
        assert!(lock(&service.worker_threads).is_empty());
        let store = PublicationStore::open(&db, PublicationOpenPolicy::CreateOrOpenV4).unwrap();
        let after = store.snapshot().unwrap();
        assert_eq!(after.store_uuid, before.store_uuid);
        assert_eq!(after.tasks[0].destination, before.tasks[0].destination);
        assert_eq!(after.tasks[0].source, before.tasks[0].source);
        assert!(after.publications.is_empty());
    }
    #[test]
    fn native_profile_ancestry_is_rejected_before_writes() {
        let root = directory();
        std::fs::create_dir(&root).unwrap();
        let legacy = root.join("LegacyProfile");
        std::fs::create_dir(&legacy).unwrap();
        let open = |p: &std::path::Path, l: &std::path::Path| {
            TransferService::open_with_mode(
                p,
                Arc::new(|_: TaskSnapshotDto| {}),
                StartupMode::ExplicitPublicationStore {
                    legacy_directory: l.into(),
                },
            )
        };
        for p in [
            legacy.clone(),
            legacy.join("new").join("experiment"),
            root.clone(),
        ] {
            assert!(open(&p, &legacy).is_err());
            assert!(!p.join("transfers-v2.sqlite3").exists());
            assert!(!p.join("transfers.owner.lock").exists());
        }
        let alias = root.join("legacyprofile");
        if alias.exists() {
            use std::os::unix::fs::MetadataExt;
            assert_eq!(
                std::fs::metadata(&alias).unwrap().ino(),
                std::fs::metadata(&legacy).unwrap().ino()
            );
            for p in [alias.clone(), alias.join("experiment")] {
                assert!(open(&p, &legacy).is_err());
                assert!(!p.join("transfers-v2.sqlite3").exists());
                assert!(!p.join("transfers.owner.lock").exists());
            }
            assert!(open(&root, &alias).is_err());
        } else {
            eprintln!("case-fold alias case not applicable: this volume is case-sensitive");
        }
        assert_eq!(std::fs::read_dir(&legacy).unwrap().count(), 0);
        assert!(open(&root.join("new"), &root.join("missing-legacy")).is_err());
        assert!(!root.join("new").exists());
    }
    #[test]
    fn hardlinked_database_and_owner_are_rejected() {
        let a = directory();
        let service = experimental(&a).unwrap();
        let db = a.join("transfers-v2.sqlite3");
        let before = std::fs::read(&db).unwrap();
        let b = directory();
        std::fs::create_dir(&b).unwrap();
        std::fs::hard_link(&db, b.join("transfers-v2.sqlite3")).unwrap();
        assert!(experimental(&b).is_err());
        assert!(!b.join("transfers.owner.lock").exists());
        assert_eq!(std::fs::read(&db).unwrap(), before);
        let c = directory();
        std::fs::create_dir(&c).unwrap();
        // Give C its own valid schema4 so owner validation, not the newempty guard, rejects it.
        drop(
            PublicationStore::open(
                c.join("transfers-v2.sqlite3"),
                PublicationOpenPolicy::CreateOrOpenV4,
            )
            .unwrap(),
        );
        std::fs::hard_link(
            a.join("transfers.owner.lock"),
            c.join("transfers.owner.lock"),
        )
        .unwrap();
        assert!(experimental(&c).is_err());
        assert_eq!(std::fs::read(&db).unwrap(), before);
        assert!(service.submit(vec![]).unwrap().is_empty());
    }
    #[test]
    fn explicit_profile_cannot_alias_legacy() {
        let path = directory();
        assert!(TransferService::open_with_mode(
            &path,
            Arc::new(|_: TaskSnapshotDto| {}),
            StartupMode::ExplicitPublicationStore {
                legacy_directory: path.clone()
            }
        )
        .is_err());
        assert!(!path.exists());
    }
}
