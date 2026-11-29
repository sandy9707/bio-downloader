use super::*;
#[test]
fn source_reauthorization_reopen_exact_identity_and_generation_no_io() {
    let root = PathBuf::from("/Volumes/lev/Documents/app/闲鱼业务/20260712_生信原始数据下载器/.agents/pro-tauri-3.0.0-20261121/source-authorization-evidence/fixtures").join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir(&root).unwrap();
    let destination = root.join("payload");
    let partial = root.join("payload.http-transfer.part");
    std::fs::write(&partial, b"retained").unwrap();
    let original = "https://example.invalid/file?fixture=original";
    let (mut p, _) = crate::persistence::Persistence::open(&root.join("store")).unwrap();
    p.commit(&[task_store::StoredTask {
        settlement: None,
        id: "source-test".into(),
        generation: 1,
        state: task_store::TaskState::Paused,
        desired_control: task_store::DesiredControl::Pause,
        source: crate::persistence::classify_source(original),
        destination: destination.clone(),
        expected_size: Some(123),
        expected_md5: Some("a".repeat(32)),
        coverage_bytes: 8,
        received_network_bytes: 8,
        observed_total: Some(999),
        verification: task_store::Verification::Unchecked,
        network_mode: task_store::NetworkMode::Direct,
        last_error: None,
        retry: None,
    }])
    .unwrap();
    drop(p);
    let service =
        TransferService::open(&root.join("store"), Arc::new(|_: TaskSnapshotDto| {})).unwrap();
    let key = service.snapshots()[0].key.clone();
    assert!(service.snapshot(&key).unwrap().needs_authorization);
    let before = lock(&service.state).persistence.as_ref().unwrap().revision;
    assert!(service
        .reauthorize_source(
            &TaskKeyDto {
                generation: 1,
                ..key.clone()
            },
            original.into()
        )
        .is_err());
    let error = service
        .reauthorize_source(&key, format!("{original}changed"))
        .unwrap_err();
    assert!(!error.contains("synthetic") && !error.contains("https"));
    assert_eq!(
        lock(&service.state).persistence.as_ref().unwrap().revision,
        before
    );
    service.reauthorize_source(&key, original.into()).unwrap();
    assert!(!service.snapshot(&key).unwrap().needs_authorization);
    assert_eq!(service.snapshot(&key).unwrap().state, "paused");
    let state = lock(&service.state);
    let request = &state.records[&TaskKey::from(&key)].request;
    assert_eq!(request.size, Some(123)); // never snapshot's observed_total=999
    assert_eq!(request.md5, Some("a".repeat(32)));
    assert!(lock(&service.worker_threads).is_empty());
    assert!(!destination.exists());
    assert_eq!(std::fs::read(partial).unwrap(), b"retained");
    drop(state);
    drop(service);
    let reopened =
        TransferService::open(&root.join("store"), Arc::new(|_: TaskSnapshotDto| {})).unwrap();
    assert!(reopened.snapshots()[0].needs_authorization); // URL not persisted
}
