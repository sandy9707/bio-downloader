// Included inside the host tests module: real service/Store/localhost workers only.
fn invariant_counts(service: &TransferService, expected: usize) {
    let o = lock(&service.retry_oracle);
    assert!(o.violations.is_empty(), "{:?}", o.violations);
    assert_eq!(o.admissions.len(), expected);
    assert_eq!(o.admissions.iter().map(|a| a.spawns).sum::<usize>(), expected);
    assert_eq!(o.admissions.iter().map(|a| a.invokes).sum::<usize>(), expected);
    for a in &o.admissions { assert_eq!((a.spawns, a.invokes), (1, 1)); }
}
fn invariant_join_workers(service: &TransferService) {
    for t in std::mem::take(&mut *lock(&service.worker_threads)) { t.join().expect("worker panicked"); }
}
fn invariant_due_gate(service: &TransferService) -> (std::sync::mpsc::Receiver<()>, std::sync::mpsc::Sender<()>) {
    let (tx, rx) = std::sync::mpsc::channel();
    let (release, held) = std::sync::mpsc::channel();
    *lock(&service.retry_due_gate) = Some((tx, held));
    (rx, release)
}
fn invariant_deliver(service: &Arc<TransferService>, key: &TaskKeyDto, id: &str) -> Result<(), String> {
    retry_attribution::event(format!("service={} synthetic_delivery task={} generation={} reservation={id}", service.trace_id, key.id, key.generation));
    service.retry_due(&TaskKey::from(key), id)
}
fn invariant_saved(dir: &Directory) -> task_store::Snapshot {
    task_store::Store::open(dir.0.join("store/transfers-v2.sqlite3")).unwrap().snapshot().unwrap()
}
#[test]
fn retry_duplicate_delivery_has_one_durable_admission() {
    let _capture = retry_attribution::Capture::start();
    let (response_tx, response_rx) = std::sync::mpsc::channel();
    let (release_response, held_response) = std::sync::mpsc::channel();
    let server = RetryServer::with_response_gate(1, 1, false, Some((response_tx, held_response)));
    let dir = Directory::new();
    let service = durable(&dir);
    let (expired, release_timer) = gate_next_timer(&service);
    let key = service.submit(vec![server.request(&dir, "g1")]).unwrap().remove(0).key;
    expired.recv_timeout(Duration::from_secs(10)).unwrap();
    invariant_join_workers(&service);
    let waiting = service.snapshot(&key).unwrap().retry.unwrap();
    let id = waiting.reservation.unwrap().reservation_id;
    assert_eq!(waiting.budget.attempts, 2);
    invariant_counts(&service, 1);
    assert_eq!(server.count.load(Ordering::SeqCst), 1);
    let (queued, release_due) = invariant_due_gate(&service);
    release_timer.send(()).unwrap();
    queued.recv_timeout(Duration::from_secs(10)).unwrap();
    let before = invariant_saved(&dir);
    assert_eq!(before.tasks[0].retry.as_ref().unwrap().reservation.as_ref().unwrap().status, task_store::RetryReservationStatus::Queued);
    let s = service.clone(); let k = key.clone(); let r = id.clone();
    std::thread::spawn(move || assert!(invariant_deliver(&s, &k, &r).is_err())).join().unwrap();
    assert_eq!(invariant_saved(&dir), before);
    invariant_counts(&service, 1);
    release_due.send(()).unwrap();
    response_rx.recv_timeout(Duration::from_secs(10)).unwrap();
    assert_eq!(lock(service.registry.get()).running_count(), 1);
    assert!(invariant_deliver(&service, &key, &id).is_err());
    invariant_counts(&service, 2);
    release_response.send(()).unwrap();
    join_timer_threads(&service);
    invariant_join_workers(&service);
    let done = service.snapshot(&key).unwrap();
    assert_eq!(done.state, "completed"); assert!(done.md5_verified);
    assert_eq!(done.retry.unwrap().budget.attempts, 2);
    invariant_counts(&service, 2);
    let o = lock(&service.retry_oracle);
    assert!(o.admissions[0].consumed.is_none());
    assert_eq!(o.admissions[1].consumed.as_ref().unwrap().reservation_id, id);
    assert_eq!(o.admissions[1].consumed.as_ref().unwrap().status, task_store::RetryReservationStatus::Queued);
    assert_eq!(server.count.load(Ordering::SeqCst), 2);
    server.checkpoint("G1_final");
}
#[test]
fn retry_old_generation_delivery_cannot_admit_restored_service() {
    let _capture = retry_attribution::Capture::start();
    let server = RetryServer::new(1, 1);
    let dir = Directory::new(); let service = durable(&dir);
    let req = server.request(&dir, "g2");
    let (expired, release) = gate_next_timer(&service);
    let old = service.submit(vec![req.clone()]).unwrap().remove(0).key;
    expired.recv_timeout(Duration::from_secs(10)).unwrap();
    invariant_join_workers(&service);
    invariant_counts(&service, 1);
    let retry = service.snapshot(&old).unwrap().retry.unwrap();
    let id = retry.reservation.as_ref().unwrap().reservation_id.clone();
    let timers = std::mem::take(&mut *lock(&service.timer_threads));
    assert_eq!(timers.len(), 1);
    let weak = Arc::downgrade(&service); drop(service); assert!(weak.upgrade().is_none());
    release.send(()).unwrap(); for t in timers { t.join().unwrap(); }
    let service = durable(&dir); let snapshot = service.snapshots().remove(0); let new = snapshot.key;
    assert_eq!(new.generation, old.generation + 1);
    assert_eq!(snapshot.state, "paused"); assert!(snapshot.needs_authorization);
    assert_eq!(snapshot.retry.unwrap().budget, retry.budget);
    for k in [&old, &new] { assert!(invariant_deliver(&service, k, &id).is_err()); }
    assert!(service.resume(&new).is_err()); service.sync_retry_timers(); service.pump();
    invariant_counts(&service, 0); assert!(lock(&service.state).timers.is_empty());
    assert_eq!(server.count.load(Ordering::SeqCst), 1);
    service.authorize(&new, req).unwrap();
    for k in [&old, &new] { assert!(invariant_deliver(&service, k, &id).is_err()); }
    service.sync_retry_timers(); service.pump(); invariant_counts(&service, 0);
    assert_eq!(service.snapshot(&new).unwrap().state, "paused");
    assert_eq!(server.count.load(Ordering::SeqCst), 1);
    let (expired, release) = gate_next_timer(&service);
    service.resume(&new).unwrap();
    expired.recv_timeout(Duration::from_secs(10)).unwrap();
    let r2 = service.snapshot(&new).unwrap().retry.unwrap();
    let id2 = r2.reservation.as_ref().unwrap().reservation_id.clone(); assert_ne!(id2, id);
    for k in [&old, &new] { assert!(invariant_deliver(&service, k, &id).is_err()); }
    assert_eq!(service.snapshot(&new).unwrap().retry.unwrap(), r2);
    assert_eq!(lock(&service.state).timers[&TaskKey::from(&new)].0, id2);
    assert_eq!(r2.budget, retry.budget);
    release.send(()).unwrap(); join_timer_threads(&service); invariant_join_workers(&service);
    let done = service.snapshot(&new).unwrap(); assert_eq!(done.state, "completed"); assert!(done.md5_verified);
    assert_eq!(done.retry.unwrap().budget.attempts, 2); invariant_counts(&service, 1);
    assert_eq!(lock(&service.retry_oracle).admissions[0].lease.key, TaskKey::from(&new));
    assert_eq!(server.count.load(Ordering::SeqCst), 2); server.checkpoint("G2_final");
}
#[test]
fn retry_dispatch_cas_conflict_after_due_never_invokes() {
    let _capture = retry_attribution::Capture::start();
    let server = RetryServer::new(1, 1); let dir = Directory::new(); let service = durable(&dir);
    let (expired, release_timer) = gate_next_timer(&service);
    let key = service.submit(vec![server.request(&dir, "g3")]).unwrap().remove(0).key;
    expired.recv_timeout(Duration::from_secs(10)).unwrap(); invariant_join_workers(&service);
    let id = service.snapshot(&key).unwrap().retry.unwrap().reservation.unwrap().reservation_id;
    invariant_counts(&service, 1); assert_eq!(server.count.load(Ordering::SeqCst), 1);
    let (queued, release_due) = invariant_due_gate(&service); release_timer.send(()).unwrap();
    queued.recv_timeout(Duration::from_secs(10)).unwrap();
    let mut other = task_store::Store::open(dir.0.join("store/transfers-v2.sqlite3")).unwrap();
    let before = other.snapshot().unwrap();
    assert_eq!(before.tasks[0].state, task_store::TaskState::Queued);
    assert_eq!(before.tasks[0].retry.as_ref().unwrap().budget.attempts, 2);
    other.commit(before.revision, &before.tasks).unwrap(); let foreign = other.snapshot().unwrap();
    assert_eq!(foreign.revision, before.revision + 1);
    release_due.send(()).unwrap(); join_timer_threads(&service); invariant_join_workers(&service);
    let snapshot = service.snapshot(&key).unwrap(); assert!(snapshot.persistence_fault); assert_eq!(snapshot.state, "queued");
    assert_eq!(lock(service.registry.get()).running_count(), 0);
    assert!(invariant_deliver(&service, &key, &id).is_err()); assert!(service.retry_persistence().is_err());
    invariant_join_workers(&service); invariant_counts(&service, 1);
    assert_eq!(other.snapshot().unwrap(), foreign);
    assert_eq!(foreign.tasks[0].retry.as_ref().unwrap().reservation.as_ref().unwrap().status, task_store::RetryReservationStatus::Queued);
    assert!(lock(&service.state).timers.is_empty());
    assert_eq!(server.count.load(Ordering::SeqCst), 1); server.checkpoint("G3_final");
}
