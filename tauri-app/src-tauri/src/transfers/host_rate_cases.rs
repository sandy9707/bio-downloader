// Synthetic service tests: no worker dispatch effects, sockets, sleep or profile.
struct RateClock;
impl RateClock {
    fn at(ms: u64) {
        RATE_TEST_NOW.set(Some(Duration::from_millis(ms)));
    }
}
impl Drop for RateClock {
    fn drop(&mut self) {
        RATE_TEST_NOW.set(None);
    }
}
fn host_rate_fixture(service: &TransferService, id: &str) -> WorkerLease {
    let request = SubmitRequest {
        url: "https://fixture.invalid/file".into(),
        directory: std::env::temp_dir(),
        folder: None,
        name: id.into(),
        size: None,
        md5: None,
        network_mode: NetworkMode::Direct,
        billing_exempt: false,
    };
    let mut state = lock(&service.state);
    let mut scheduler = lock(service.registry.get());
    let key = scheduler.prepare(id, validate(&request).unwrap()).unwrap();
    scheduler.queue(&key).unwrap();
    let lease = scheduler.dispatch().remove(0).lease;
    state.records.insert(
        key,
        Record {
            managed: None,
            settlement: None,
            source: crate::persistence::classify_source(&request.url),
            request,
            coverage: 0,
            total: None,
            history_mismatch: false,
            verified: false,
            attempt: lease.attempt,
            attempt_received: 0,
            rate: HostRate::default(),
            error_detail: None,
            staging_phase: None,
            token: None,
            last_emit: None,
            authorized: true,
            retry: None,
        },
    );
    lease
}
fn host_rate_progress(service: &TransferService, lease: &WorkerLease, bytes: u64) {
    service.progress(
        lease,
        Progress {
            bytes: bytes + 100,
            resumed_from: 100,
            total: None,
        },
    );
}
#[test]
fn host_rate_service_read_expiry_order_old_lease_and_events() {
    let _clock = RateClock;
    RateClock::at(0);
    let events = Arc::new(Mutex::new(Vec::new()));
    let captured = events.clone();
    let mut service = service(3);
    Arc::get_mut(&mut service).unwrap().sink =
        Arc::new(move |s: TaskSnapshotDto| lock(&captured).push(s));
    let lease = host_rate_fixture(&service, "rate-fixture");
    let key = TaskKeyDto::from(&lease.key);
    assert!(service.snapshot(&key).unwrap().rate_sample.is_none());
    host_rate_progress(&service, &lease, 25);
    assert_eq!(service.snapshot(&key).unwrap().received_bytes, 25);
    assert_eq!(service.snapshot(&key).unwrap().bytes_per_second, 0.0);
    RateClock::at(1000);
    service.list_transfer_snapshot(); // read first, observe later takes its time under same lock
    host_rate_progress(&service, &lease, 41);
    assert_eq!(service.snapshot(&key).unwrap().bytes_per_second, 4.0);
    let mut old = lease.clone();
    old.attempt += 1;
    host_rate_progress(&service, &old, 999);
    assert_eq!(service.snapshot(&key).unwrap().received_bytes, 41);
    assert_eq!(service.snapshot(&key).unwrap().bytes_per_second, 4.0);
    assert_eq!(lock(&events).len(), 2);
    assert_eq!(lock(&events)[1].bytes_per_second, 4.0);
    RateClock::at(5000);
    let snapshot = service.snapshot(&key).unwrap();
    let list = service.list_transfer_snapshot();
    assert_eq!(snapshot.bytes_per_second, 0.0);
    assert_eq!(
        serde_json::to_value(snapshot.rate_sample).unwrap()["status"],
        "no_progress"
    );
    assert_eq!(list.tasks[0].bytes_per_second, 0.0);
    assert_eq!(lock(&events).len(), 2); // reading never emits
    service.pause(&key).unwrap();
    assert_eq!(
        serde_json::to_value(service.snapshot(&key).unwrap().rate_sample).unwrap()["status"],
        "not_running"
    );
    assert_eq!(service.resume(&key).unwrap_err(), "WorkerStillRunning");
    // Same-attempt reactivation is tested at adapter level; this live scheduler
    // correctly refuses resume until the old worker acknowledges its control.
}
#[test]
fn host_rate_service_fault_recovery_clears_other_running_records() {
    let _clock = RateClock;
    RateClock::at(0);
    let events = Arc::new(Mutex::new(Vec::new()));
    let captured = events.clone();
    let mut service = service(3);
    Arc::get_mut(&mut service).unwrap().sink =
        Arc::new(move |s: TaskSnapshotDto| lock(&captured).push(s));
    let a = host_rate_fixture(&service, "rate-a");
    let b = host_rate_fixture(&service, "rate-b");
    for lease in [&a, &b] {
        host_rate_progress(&service, lease, 0);
    }
    RateClock::at(1000);
    for lease in [&a, &b] {
        host_rate_progress(&service, lease, 400);
    }
    lock(&service.state).fault = true;
    host_rate_progress(&service, &a, 800);
    let event = lock(&events).last().unwrap().clone();
    assert!(event.persistence_fault);
    assert_eq!(event.bytes_per_second, 0.0);
    assert!(event.rate_sample.is_none());
    // B is intentionally never read during fault; recovery must still reset it.
    service.retry_persistence().unwrap();
    for snapshot in service.snapshots() {
        assert!(!snapshot.persistence_fault);
        assert_eq!(snapshot.bytes_per_second, 0.0);
        assert!(snapshot.rate_sample.is_none());
    }
    host_rate_progress(&service, &a, 900);
    assert_eq!(
        service
            .snapshot(&TaskKeyDto::from(&a.key))
            .unwrap()
            .bytes_per_second,
        0.0
    );
    assert!(lock(&service.worker_threads).is_empty());
    assert!(lock(&service.timer_threads).is_empty());
}

// Existing sampler clock drives real progress; only the flush deadline is aged.
// Synthetic leases reserve scheduler slots, but never start downloader workers.
fn host_rate_fault_flush(service: &TransferService) {
    lock(&service.state).last_flush = Instant::now() - Duration::from_millis(250);
}
fn host_rate_fault_quiet(service: &TransferService) {
    assert!(lock(&service.worker_threads).is_empty());
    assert!(lock(&service.timer_threads).is_empty());
    let state = lock(&service.state);
    assert!(state.pending.is_empty());
    assert!(state.timers.is_empty());
}
#[test]
fn host_rate_fault_cas_conflict_masks_precomputed_positive_event() {
    let _clock = RateClock;
    RateClock::at(0);
    let directory = Directory::new();
    let events = Arc::new(Mutex::new(Vec::new()));
    let captured = events.clone();
    let service = TransferService::open(
        &directory.0.join("store"),
        Arc::new(move |s: TaskSnapshotDto| lock(&captured).push(s)),
    )
    .unwrap();
    let lease = host_rate_fixture(&service, "rate-cas");
    host_rate_progress(&service, &lease, 0);
    RateClock::at(1000);
    host_rate_fault_flush(&service);
    host_rate_progress(&service, &lease, 400);
    let positive = lock(&events).last().unwrap().clone();
    assert_eq!(positive.bytes_per_second, 100.0);
    assert!(!positive.persistence_fault);
    assert!(positive.durable);

    let mut other =
        task_store::Store::open(directory.0.join("store/transfers-v2.sqlite3")).unwrap();
    let previous = other.snapshot().unwrap();
    assert_eq!(previous.tasks.len(), 1);
    let mut foreign_tasks = previous.tasks.clone();
    // Legitimate progress fields only; leave source/network/identity unchanged.
    foreign_tasks[0].coverage_bytes = 700;
    foreign_tasks[0].received_network_bytes = 600;
    other.commit(previous.revision, &foreign_tasks).unwrap();
    let foreign = other.snapshot().unwrap();
    assert_eq!(foreign.revision, previous.revision + 1);
    assert_eq!(foreign.tasks, foreign_tasks);
    {
        let state = lock(&service.state);
        assert!(!state.fault);
        let record = &state.records[&lease.key];
        let mut projection = record.rate.clone();
        projection.observe(&lease.key, lease.attempt, true, false, rate_now(), 800);
        // Same adapter, same time and accepted cumulative input as the next
        // progress call. No dto call, live mutation, sequence or extra event.
        assert_eq!(
            projection
                .read(&lease.key, lease.attempt, true, false, rate_now())
                .0,
            200.0
        );
    }
    let before = lock(&events).len();
    host_rate_fault_flush(&service);
    host_rate_progress(&service, &lease, 800);
    let event = {
        let events = lock(&events);
        assert_eq!(events.len(), before + 1);
        events.last().unwrap().clone()
    };
    assert!(event.persistence_fault);
    assert_eq!(event.bytes_per_second, 0.0);
    assert!(event.rate_sample.is_none());
    assert_eq!(event.received_bytes, 800);
    assert_eq!(event.bytes, 900);
    assert!(!event.durable);
    assert!(event.store_revision.is_none());
    assert_eq!(event.process_epoch, positive.process_epoch);
    assert!(event.sequence > positive.sequence);
    assert_eq!(other.snapshot().unwrap(), foreign);
    let mut old = lease.clone();
    old.attempt += 1;
    host_rate_progress(&service, &old, 9999);
    assert_eq!(lock(&events).len(), before + 1);
    assert_eq!(
        lock(service.registry.get())
            .task(&lease.key)
            .unwrap()
            .received_bytes,
        800
    );
    assert_eq!(
        lock(service.registry.get()).worker_control(&lease).unwrap(),
        ControlRequest::Continue
    );
    // A real CAS conflict remains fenced. Never refresh revision to fake recovery.
    assert!(service.retry_persistence().is_err());
    assert_eq!(lock(&events).len(), before + 1);
    assert_eq!(other.snapshot().unwrap(), foreign);
    let state = lock(&service.state);
    assert!(state.fault);
    assert_eq!(
        state.persistence.as_ref().unwrap().revision,
        previous.revision
    );
    assert_eq!(state.records[&lease.key].attempt_received, 800);
    assert_eq!(state.records[&lease.key].coverage, 900);
    drop(state);
    host_rate_fault_quiet(&service);
}
#[test]
fn host_rate_fault_retry_clears_unread_running_before_clone() {
    let _clock = RateClock;
    RateClock::at(0);
    let directory = Directory::new();
    let events = Arc::new(Mutex::new(Vec::new()));
    let captured = events.clone();
    let service = TransferService::open(
        &directory.0.join("store"),
        Arc::new(move |s: TaskSnapshotDto| lock(&captured).push(s)),
    )
    .unwrap();
    let a = host_rate_fixture(&service, "rate-recover-a");
    let b = host_rate_fixture(&service, "rate-recover-b");
    for lease in [&a, &b] {
        host_rate_progress(&service, lease, 0);
    }
    RateClock::at(1000);
    for lease in [&a, &b] {
        host_rate_fault_flush(&service);
        host_rate_progress(&service, lease, 400);
        assert_eq!(lock(&events).last().unwrap().bytes_per_second, 100.0);
    }
    let other = task_store::Store::open(directory.0.join("store/transfers-v2.sqlite3")).unwrap();
    let before_store = other.snapshot().unwrap();
    lock(&service.state)
        .persistence
        .as_mut()
        .unwrap()
        .fail_commits = true;
    host_rate_fault_flush(&service);
    let before_fault = lock(&events).len();
    host_rate_progress(&service, &a, 800);
    let fault = lock(&events).last().unwrap().clone();
    assert_eq!(lock(&events).len(), before_fault + 1);
    assert!(fault.persistence_fault);
    assert_eq!(fault.bytes_per_second, 0.0);
    assert!(fault.rate_sample.is_none());
    assert_eq!(other.snapshot().unwrap(), before_store);
    // B is never read between fault and recovery: its live positive window must
    // be reset BEFORE records are cloned/installed, not merely in fault DTOs.
    lock(&service.state)
        .persistence
        .as_mut()
        .unwrap()
        .fail_commits = false;
    let before_recovery = lock(&events).len();
    service.retry_persistence().unwrap();
    let recovered = lock(&events)[before_recovery..].to_vec();
    assert_eq!(recovered.len(), 2);
    assert_ne!(recovered[0].key.id, recovered[1].key.id);
    assert!(recovered[0].sequence > fault.sequence);
    assert!(recovered[1].sequence > recovered[0].sequence);
    for event in &recovered {
        assert!(event.key == TaskKeyDto::from(&a.key) || event.key == TaskKeyDto::from(&b.key));
        assert_eq!(event.process_epoch, fault.process_epoch);
        assert!(!event.process_epoch.is_empty());
        assert!(!event.persistence_fault);
        assert!(event.durable);
        assert_eq!(event.store_revision, Some(before_store.revision + 1));
        assert_eq!(event.state, "running");
        assert_eq!(event.bytes_per_second, 0.0);
        assert!(event.rate_sample.is_none());
        assert_eq!(
            event.received_bytes,
            if event.key.id == a.key.id { 800 } else { 400 }
        );
    }
    let after_store = other.snapshot().unwrap();
    assert_eq!(after_store.revision, before_store.revision + 1);
    let mut expected_tasks = before_store.tasks.clone();
    let stored_a = expected_tasks
        .iter_mut()
        .find(|t| t.id == a.key.id)
        .unwrap();
    stored_a.coverage_bytes = 900;
    stored_a.received_network_bytes = 800;
    assert_eq!(after_store.tasks, expected_tasks);
    assert_eq!(lock(service.registry.get()).running_count(), 2);
    assert_eq!(
        lock(service.registry.get()).worker_control(&b).unwrap(),
        ControlRequest::Continue
    );
    RateClock::at(1100);
    host_rate_progress(&service, &b, 900);
    let first = lock(&events).last().unwrap().clone();
    assert_eq!(first.received_bytes, 900);
    assert_eq!(first.bytes_per_second, 0.0);
    assert_eq!(
        serde_json::to_value(first.rate_sample).unwrap()["status"],
        "warming_up"
    );
    RateClock::at(1200);
    host_rate_progress(&service, &b, 1300);
    assert_eq!(lock(&events).last().unwrap().bytes_per_second, 100.0);
    host_rate_fault_quiet(&service);
}
