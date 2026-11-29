// No sockets, downloader workers, timers or sleeps: synthetic reserved leases only.
fn detail_fixture(service: &TransferService, id: &str) -> WorkerLease {
    host_rate_fixture(service, id)
}
fn detail_value() -> ErrorDetailDto {
    let error = http_transfer::Error::HttpStatus(403);
    error_detail::from_http(&error, crate::retries::classify(&error)).unwrap()
}
fn detail_quiet(service: &TransferService) {
    assert!(lock(&service.worker_threads).is_empty());
    assert!(lock(&service.timer_threads).is_empty());
    assert!(lock(&service.state).timers.is_empty());
}
fn detail_fail(service: &Arc<TransferService>, lease: &WorkerLease) {
    let error = http_transfer::Error::HttpStatus(403);
    service.finish_failure(
        lease,
        crate::retries::classify(&error),
        safe_error(&error),
        Some(detail_value()),
    );
}
#[test]
fn host_error_detail_failure_snapshot_event_and_stale_lease() {
    let events = Arc::new(Mutex::new(Vec::new()));
    let capture = events.clone();
    let mut service = service(1);
    Arc::get_mut(&mut service).unwrap().sink = Arc::new(move |s| lock(&capture).push(s));
    let lease = detail_fixture(&service, "detail-failed");
    detail_fail(&service, &lease);
    let snapshot = service.snapshot(&(&lease.key).into()).unwrap();
    assert_eq!(snapshot.state, "failed");
    assert_eq!(snapshot.error.as_deref(), Some("HTTP status 403"));
    assert_eq!(snapshot.error_detail, Some(detail_value()));
    assert_eq!(service.snapshots()[0].error_detail, snapshot.error_detail);
    assert_eq!(
        lock(&events).last().unwrap().error_detail,
        snapshot.error_detail
    );
    let mut stale = lease.clone();
    stale.attempt += 1;
    service.finish_failure(
        &stale,
        retry_policy::Failure {
            class: retry_policy::ErrorClass::Tls,
            tls_failure: true,
        },
        "ignored".into(),
        None,
    );
    assert_eq!(service.snapshots()[0].error_detail, Some(detail_value()));
    detail_quiet(&service);
}
#[test]
fn host_error_detail_control_and_cancelled_are_not_failures() {
    for action in [ControlRequest::Pause, ControlRequest::Cancel] {
        let service = service(1);
        let lease = detail_fixture(&service, "detail-controlled");
        service.control(&(&lease.key).into(), action).unwrap();
        detail_fail(&service, &lease);
        let snapshot = service.snapshots().remove(0);
        assert_eq!(snapshot.error_detail, None);
        assert_eq!(snapshot.error, None);
        assert_eq!(
            snapshot.state,
            if action == ControlRequest::Pause {
                "paused"
            } else {
                "cancelled"
            }
        );
        detail_quiet(&service);
    }
    let service = service(1);
    let lease = detail_fixture(&service, "detail-cancelled");
    lock(&service.state)
        .records
        .get_mut(&lease.key)
        .unwrap()
        .error_detail = Some(detail_value());
    service.finish(&lease, WorkerOutcome::Cancelled);
    assert_eq!(service.snapshots()[0].error_detail, None);
    detail_quiet(&service);
}
#[test]
fn host_error_detail_retrywait_pause_and_next_attempt_clear() {
    let service = service(1);
    let lease = detail_fixture(&service, "detail-wait");
    // Frozen retry outcome without a reservation: validates display installation
    // through the real pending commit path, but deliberately creates no timer.
    lock(&service.state).pending.push(Pending {
        #[cfg(all(unix, feature = "experimental-publication-unix"))]
        receipt: None,
        lease: lease.clone(),
        outcome: WorkerOutcome::RetryWaiting("HTTP status 403".into()),
        retry: None,
        error_detail: Some(detail_value()),
    });
    service.retry_persistence().unwrap();
    assert_eq!(service.snapshots()[0].state, "retrywaiting");
    assert_eq!(service.snapshots()[0].error_detail, Some(detail_value()));
    service.pause(&(&lease.key).into()).unwrap();
    assert_eq!(lock(&service.state).records[&lease.key].error_detail, None);
    // Reserve next attempt synthetically; do not launch a downloader.
    let next = {
        let mut scheduler = lock(service.registry.get());
        scheduler.resume(&lease.key).unwrap();
        scheduler.dispatch().remove(0).lease
    };
    {
        let mut state = lock(&service.state);
        let record = state.records.get_mut(&lease.key).unwrap();
        record.attempt = next.attempt;
        record.error_detail = Some(detail_value()); // adversarial stale display payload
    }
    assert_eq!(service.snapshots()[0].error_detail, None);
    detail_fail(&service, &lease); // old lease cannot poison new attempt
    assert_eq!(service.snapshots()[0].error_detail, None);
    service.finish(&next, WorkerOutcome::Published);
    assert_eq!(service.snapshots()[0].error_detail, None);
    detail_quiet(&service);
}
#[test]
fn host_error_detail_pending_cas_failure_recovery_and_history_none() {
    let directory = Directory::new();
    let service = durable(&directory);
    let lease = detail_fixture(&service, "detail-durable");
    {
        let mut state = lock(&service.state);
        state.persistence.as_mut().unwrap().fail_commits = true;
    }
    detail_fail(&service, &lease);
    {
        let state = lock(&service.state);
        assert!(state.fault);
        assert_eq!(state.records[&lease.key].error_detail, None);
        assert_eq!(state.pending[0].error_detail, Some(detail_value()));
    }
    let snapshot = service.snapshots().remove(0);
    assert!(snapshot.persistence_fault);
    assert_eq!(snapshot.error_detail, None);
    // Duplicate failure cannot overwrite frozen pending payload.
    service.finish_failure(
        &lease,
        retry_policy::Failure {
            class: retry_policy::ErrorClass::Unknown,
            tls_failure: false,
        },
        "ignored".into(),
        None,
    );
    assert_eq!(
        lock(&service.state).pending[0].error_detail,
        Some(detail_value())
    );
    lock(&service.state)
        .persistence
        .as_mut()
        .unwrap()
        .fail_commits = false;
    service.retry_persistence().unwrap();
    assert_eq!(service.snapshots()[0].error_detail, Some(detail_value()));
    detail_quiet(&service);
    drop(service);
    let restored = durable(&directory);
    let snapshot = restored.snapshots().remove(0);
    assert_eq!(snapshot.state, "failed");
    assert_eq!(snapshot.error.as_deref(), Some("HTTP status 403"));
    assert_eq!(snapshot.error_detail, None);
    assert_eq!(
        serde_json::to_value(snapshot).unwrap()["error_detail"],
        serde_json::Value::Null
    );
    detail_quiet(&restored);
}
#[test]
fn host_error_detail_manual_generation_retry_and_bulk_cancel_clear() {
    let service = service(1);
    let lease = detail_fixture(&service, "detail-generation");
    detail_fail(&service, &lease);
    let blocker = detail_fixture(&service, "detail-blocker");
    // Occupied slot prevents retry() from starting a worker.
    let next = service.retry(&(&lease.key).into()).unwrap();
    assert!(next.key.generation > lease.key.generation);
    assert_eq!(next.state, "queued");
    assert_eq!(next.error_detail, None);
    detail_fail(&service, &lease);
    assert_eq!(service.snapshot(&next.key).unwrap().error_detail, None);
    service
        .cancel_snapshot(vec![next.key.clone(), (&blocker.key).into()])
        .unwrap();
    for snapshot in service.snapshots() {
        assert_eq!(snapshot.error_detail, None);
    }
    detail_quiet(&service);
}
#[test]
fn host_error_detail_late_control_drops_pending_classification() {
    for action in [ControlRequest::Cancel, ControlRequest::Pause] {
        let directory = Directory::new();
        let service = durable(&directory);
        let lease = detail_fixture(&service, "detail-late");
        lock(&service.state)
            .persistence
            .as_mut()
            .unwrap()
            .fail_commits = true;
        detail_fail(&service, &lease);
        // Simulate accepted control at scheduler boundary while outcome is frozen.
        // Public controls correctly refuse writes during persistence fault.
        match action {
            ControlRequest::Cancel => lock(service.registry.get()).cancel(&lease.key).unwrap(),
            _ => lock(service.registry.get()).pause(&lease.key).unwrap(),
        }
        lock(&service.state)
            .persistence
            .as_mut()
            .unwrap()
            .fail_commits = false;
        service.retry_persistence().unwrap();
        assert_eq!(service.snapshots()[0].error_detail, None);
        assert_eq!(lock(&service.state).records[&lease.key].error_detail, None);
        assert!(lock(&service.state).pending.is_empty());
        detail_quiet(&service);
    }
}
