use transfer_core::*;

fn file(host: &str) -> FileSnapshot {
    FileSnapshot {
        source: format!("https://{host}/fixture"),
        host: host.into(),
        destination: "fixture.part".into(),
        expected_bytes: Some(1_000_000),
        expected_md5: Some("synthetic-md5-reference".into()),
    }
}
fn queued(s: &mut Scheduler, id: &str, host: &str) -> TaskKey {
    let key = s.prepare(id, file(host)).unwrap();
    s.queue(&key).unwrap();
    key
}

#[test]
fn preparation_owns_snapshot_and_does_not_start() {
    let mut s = Scheduler::new(Limits::default()).unwrap();
    let mut draft = file("example.test");
    let key = s.prepare("uuid-or-string", draft.clone()).unwrap();
    draft.source.clear();
    assert_eq!(s.task(&key).unwrap().state, TaskState::Preparing);
    assert!(!s.task(&key).unwrap().file.source.is_empty());
    assert!(s.dispatch().is_empty());
    assert_eq!(s.task(&key).unwrap().received_bytes, 0);
    s.queue(&key).unwrap();
    assert_eq!(s.dispatch().len(), 1);
}

#[test]
fn batches_share_total_and_default_two_per_host() {
    let mut s = Scheduler::new(Limits {
        max_running: 3,
        ..Limits::default()
    })
    .unwrap();
    for i in 0..4 {
        queued(&mut s, &format!("batch-a-{i}"), "EXAMPLE.test.");
    }
    queued(&mut s, "batch-b", "other.test");
    queued(&mut s, "batch-c", "example.test");
    let workers = s.dispatch();
    assert_eq!(workers.len(), 3);
    assert_eq!(
        workers
            .iter()
            .filter(|w| w.file.host == "example.test")
            .count(),
        2
    );
    assert!(s.dispatch().is_empty());
    s.worker_finished(&workers[0].lease, WorkerOutcome::Completed)
        .unwrap();
    assert_eq!(s.dispatch().len(), 1);
    assert_eq!(s.running_count(), 3);
}

#[test]
fn queued_pause_resume_is_same_id_and_exactly_once() {
    let mut s = Scheduler::new(Limits {
        max_running: 1,
        ..Limits::default()
    })
    .unwrap();
    let a = queued(&mut s, "a", "one.test");
    let b = queued(&mut s, "b", "one.test");
    let w = s.dispatch().pop().unwrap();
    assert_eq!(w.lease.key, a);
    s.pause(&b).unwrap();
    assert_eq!(s.task(&b).unwrap().state, TaskState::Paused);
    assert_eq!(
        s.prepare("b", file("one.test")),
        Err(SchedulerError::DuplicateTask)
    );
    s.resume(&b).unwrap();
    s.resume(&b).unwrap();
    s.worker_finished(&w.lease, WorkerOutcome::Completed)
        .unwrap();
    let workers = s.dispatch();
    assert_eq!(workers.len(), 1);
    assert_eq!(workers[0].lease.key, b);
    assert!(s.dispatch().is_empty());
}

#[test]
fn snapshot_cancel_excludes_new_batch_and_waits_for_cleanup() {
    let mut s = Scheduler::new(Limits {
        max_running: 1,
        ..Limits::default()
    })
    .unwrap();
    let a = queued(&mut s, "a", "one.test");
    let b = queued(&mut s, "b", "one.test");
    let w = s.dispatch().pop().unwrap();
    let snapshot = s.capture_cancel_snapshot();
    let c = queued(&mut s, "c", "two.test");
    s.cancel_snapshot(&snapshot);
    assert_eq!(s.task(&b).unwrap().state, TaskState::Cancelled);
    assert_eq!(s.worker_control(&w.lease).unwrap(), ControlRequest::Cancel);
    assert_eq!(s.running_count(), 1);
    assert!(!s.snapshot_settled(&snapshot));
    assert!(s.dispatch().is_empty());
    assert_eq!(
        s.prepare("a", file("one.test")),
        Err(SchedulerError::DuplicateTask)
    );
    s.worker_finished(&w.lease, WorkerOutcome::Completed)
        .unwrap();
    assert_eq!(s.task(&a).unwrap().state, TaskState::Cancelled);
    assert!(s.snapshot_settled(&snapshot));
    assert_eq!(s.dispatch()[0].lease.key, c);
}

#[test]
fn old_generation_and_duplicate_finally_cannot_mutate_reused_id() {
    let mut s = Scheduler::new(Limits::default()).unwrap();
    let old = queued(&mut s, "same", "one.test");
    let w = s.dispatch().pop().unwrap();
    s.pause(&old).unwrap();
    s.cancel(&old).unwrap();
    s.worker_finished(&w.lease, WorkerOutcome::Paused).unwrap();
    let new = queued(&mut s, "same", "one.test");
    assert!(new.generation > old.generation);
    let current = s.dispatch().pop().unwrap();
    assert_eq!(s.pause(&old), Err(SchedulerError::StaleTask));
    assert_eq!(
        s.worker_finished(&w.lease, WorkerOutcome::Paused),
        Err(SchedulerError::StaleWorker)
    );
    assert_eq!(
        s.report_received(&w.lease, 10),
        Err(SchedulerError::StaleWorker)
    );
    s.cancel_snapshot(&CancelSnapshot { keys: vec![old] });
    assert_eq!(s.task(&new).unwrap().state, TaskState::Running);
    assert_eq!(s.running_count(), 1);
    s.worker_finished(&current.lease, WorkerOutcome::Completed)
        .unwrap();
}

#[test]
fn running_pause_requires_finally_and_resume_fences_old_attempt() {
    let mut s = Scheduler::new(Limits {
        max_running: 1,
        ..Limits::default()
    })
    .unwrap();
    let key = queued(&mut s, "a", "one.test");
    let old = s.dispatch().pop().unwrap();
    s.pause(&key).unwrap();
    assert_eq!(s.task(&key).unwrap().state, TaskState::Running);
    assert_eq!(s.resume(&key), Err(SchedulerError::WorkerStillRunning));
    assert_eq!(s.running_count(), 1);
    s.worker_finished(&old.lease, WorkerOutcome::Paused)
        .unwrap();
    assert_eq!(s.task(&key).unwrap().state, TaskState::Paused);
    s.resume(&key).unwrap();
    s.resume(&key).unwrap();
    let new = s.dispatch().pop().unwrap();
    assert_ne!(new.lease, old.lease);
    assert_eq!(
        s.worker_finished(&old.lease, WorkerOutcome::Completed),
        Err(SchedulerError::StaleWorker)
    );
    assert_eq!(s.running_count(), 1);
}

#[test]
fn measured_deltas_and_monotonic_events_only() {
    let mut s = Scheduler::new(Limits::default()).unwrap();
    let key = queued(&mut s, "bytes", "one.test");
    let w = s.dispatch().pop().unwrap();
    assert_eq!(s.task(&key).unwrap().received_bytes, 0);
    s.report_received(&w.lease, 7).unwrap();
    s.report_received(&w.lease, 11).unwrap();
    s.worker_finished(&w.lease, WorkerOutcome::Completed)
        .unwrap();
    assert_eq!(s.task(&key).unwrap().received_bytes, 18);
    let events = s.drain_events();
    assert!(events.windows(2).all(|p| p[0].sequence < p[1].sequence));
    assert!(events.iter().any(|e| e.task.received_bytes == 7));
    queued(&mut s, "next", "two.test");
    assert!(s.drain_events()[0].sequence > events.last().unwrap().sequence);
}

#[test]
fn failures_limits_and_overflow_are_explicit() {
    assert!(matches!(
        Scheduler::new(Limits {
            max_running: 0,
            ..Limits::default()
        }),
        Err(SchedulerError::InvalidLimits)
    ));
    let mut s = Scheduler::new(Limits::default()).unwrap();
    let key = queued(&mut s, "fail", "one.test");
    let w = s.dispatch().pop().unwrap();
    s.report_received(&w.lease, u64::MAX).unwrap();
    assert_eq!(
        s.report_received(&w.lease, 1),
        Err(SchedulerError::ByteOverflow)
    );
    s.worker_finished(&w.lease, WorkerOutcome::Failed("fixture failure".into()))
        .unwrap();
    assert_eq!(s.task(&key).unwrap().state, TaskState::Failed);
    assert_eq!(
        s.task(&key).unwrap().error.as_deref(),
        Some("fixture failure")
    );
    assert_eq!(s.running_count(), 0);
}

#[test]
fn lowering_limits_waits_for_existing_workers_without_oversubscription() {
    let mut s = Scheduler::new(Limits {
        max_running: 4,
        per_host: 4,
    })
    .unwrap();
    for i in 0..8 {
        queued(&mut s, &format!("job-{i}"), "host.test");
    }
    let workers = s.dispatch();
    assert_eq!(workers.len(), 4);
    s.set_limits(Limits {
        max_running: 2,
        per_host: 1,
    })
    .unwrap();
    for worker in &workers[..3] {
        s.worker_finished(&worker.lease, WorkerOutcome::Completed)
            .unwrap();
        assert!(s.dispatch().is_empty());
    }
    s.worker_finished(&workers[3].lease, WorkerOutcome::Failed("stopped".into()))
        .unwrap();
    assert_eq!(s.dispatch().len(), 1);
    assert_eq!(s.running_for_host("HOST.test."), 1);
}

#[test]
fn concurrent_submitters_share_a_single_budget() {
    use std::sync::{Arc, Mutex};
    let s = Arc::new(Mutex::new(
        Scheduler::new(Limits {
            max_running: 3,
            per_host: 2,
        })
        .unwrap(),
    ));
    let threads: Vec<_> = (0..24)
        .map(|i| {
            let registry = Arc::clone(&s);
            std::thread::spawn(move || {
                let mut s = registry.lock().unwrap();
                queued(
                    &mut s,
                    &format!("batch-{i}"),
                    if i % 2 == 0 { "a.test" } else { "b.test" },
                );
                let admitted = s.dispatch();
                assert!(s.running_count() <= 3);
                assert!(s.running_for_host("a.test") <= 2);
                assert!(s.running_for_host("b.test") <= 2);
                admitted.len()
            })
        })
        .collect();
    let admitted: usize = threads.into_iter().map(|t| t.join().unwrap()).sum();
    assert_eq!(admitted, 3);
    assert_eq!(s.lock().unwrap().tasks().len(), 24);
}

#[test]
fn cancelling_paused_preparing_and_terminal_tasks_is_idempotent() {
    let mut s = Scheduler::new(Limits::default()).unwrap();
    let a = s.prepare("preparing", file("a.test")).unwrap();
    let b = queued(&mut s, "paused", "b.test");
    s.pause(&b).unwrap();
    let snapshot = s.capture_cancel_snapshot();
    s.cancel_snapshot(&snapshot);
    s.cancel_snapshot(&snapshot);
    assert!(s.snapshot_settled(&snapshot));
    assert!(s.dispatch().is_empty());
    assert_eq!(s.task(&a).unwrap().state, TaskState::Cancelled);
    assert_eq!(s.task(&b).unwrap().state, TaskState::Cancelled);
    assert_eq!(s.resume(&b), Err(SchedulerError::InvalidTransition));
}

#[test]
fn published_commit_wins_late_control_exactly_once_without_slot_leak() {
    for control in [
        ControlRequest::Continue,
        ControlRequest::Pause,
        ControlRequest::Cancel,
    ] {
        let mut s = Scheduler::new(Limits {
            max_running: 1,
            per_host: 1,
        })
        .unwrap();
        let key = queued(&mut s, "published", "one.test");
        let w = s.dispatch().pop().unwrap();
        let captured = s.capture_cancel_snapshot();
        let next = queued(&mut s, "next", "one.test");
        s.report_received(&w.lease, 7).unwrap();
        // The host has committed the file, but its finally has not acknowledged yet.
        match control {
            ControlRequest::Continue => (),
            ControlRequest::Pause => s.pause(&key).unwrap(),
            ControlRequest::Cancel => s.cancel_snapshot(&captured),
        }
        assert_eq!(s.running_count(), 1);
        assert!(s.dispatch().is_empty());
        s.worker_finished(&w.lease, WorkerOutcome::Published)
            .unwrap();
        let finished = s.task(&key).unwrap();
        assert_eq!(finished.state, TaskState::Completed);
        assert_eq!(finished.control, ControlRequest::Continue);
        assert_eq!(finished.received_bytes, 7);
        assert!(s.snapshot_settled(&captured));
        assert_eq!(s.running_count(), 0);
        assert_eq!(s.running_for_host("one.test"), 0);
        assert_eq!(s.resume(&key), Err(SchedulerError::InvalidTransition));
        s.cancel(&key).unwrap();
        let events = s.drain_events();
        assert_eq!(
            events
                .iter()
                .filter(|e| e.task.key == key && e.task.state == TaskState::Completed)
                .count(),
            1
        );
        let new_worker = s.dispatch().pop().unwrap();
        assert_eq!(new_worker.lease.key, next);
        s.drain_events();
        assert_eq!(
            s.worker_finished(&w.lease, WorkerOutcome::Published),
            Err(SchedulerError::StaleWorker)
        );
        assert!(s.drain_events().is_empty());
        assert_eq!(s.running_count(), 1);
        s.worker_finished(&new_worker.lease, WorkerOutcome::Completed)
            .unwrap();
        assert_eq!(s.running_count(), 0);
        let replacement = queued(&mut s, "published", "one.test");
        assert!(replacement.generation > key.generation);
        assert_eq!(
            s.worker_finished(&w.lease, WorkerOutcome::Published),
            Err(SchedulerError::StaleWorker)
        );
        assert_eq!(s.task(&replacement).unwrap().state, TaskState::Queued);
    }
}

#[test]
fn uncommitted_completion_still_honors_pause_and_cancel() {
    for (control, expected) in [
        (ControlRequest::Pause, TaskState::Paused),
        (ControlRequest::Cancel, TaskState::Cancelled),
    ] {
        let mut s = Scheduler::new(Limits::default()).unwrap();
        let key = queued(&mut s, "uncommitted", "one.test");
        let w = s.dispatch().pop().unwrap();
        if control == ControlRequest::Pause {
            s.pause(&key).unwrap();
        } else {
            s.cancel(&key).unwrap();
        }
        s.worker_finished(&w.lease, WorkerOutcome::Completed)
            .unwrap();
        assert_eq!(s.task(&key).unwrap().state, expected);
        assert_eq!(s.running_count(), 0);
    }
}

fn persisted(id: &str, state: TaskState) -> PersistedTask {
    PersistedTask {
        key: TaskKey {
            id: id.into(),
            generation: 8,
        },
        file: file("HOST.test."),
        state,
        network_bytes: u64::MAX,
        error: if state == TaskState::Failed {
            Some("failure".into())
        } else {
            None
        },
    }
}
fn recovery(tasks: Vec<PersistedTask>) -> PersistenceSnapshot {
    PersistenceSnapshot {
        schema_version: SNAPSHOT_SCHEMA_VERSION,
        last_sequence: 100,
        tasks,
    }
}

#[test]
fn restore_all_states_is_paused_fenced_and_deterministic() {
    let states = [
        TaskState::Preparing,
        TaskState::Queued,
        TaskState::Running,
        TaskState::Paused,
        TaskState::Completed,
        TaskState::Failed,
        TaskState::Cancelled,
    ];
    let records: Vec<_> = states
        .iter()
        .enumerate()
        .map(|(i, state)| persisted(&format!("task-{i}"), *state))
        .rev()
        .collect();
    let mut s = Scheduler::new(Limits::default()).unwrap();
    let receipt = s.restore_snapshot(recovery(records.clone())).unwrap();
    assert_eq!(receipt.sequence, 107);
    assert_eq!(receipt.snapshots, s.tasks());
    assert_eq!(s.running_count(), 0);
    assert!(s.dispatch().is_empty());
    for (old, new) in &receipt.remapped_keys {
        assert_eq!(new.generation, old.generation + 1);
        assert_eq!(s.pause(old), Err(SchedulerError::StaleTask));
        assert_eq!(
            s.worker_finished(
                &WorkerLease {
                    key: old.clone(),
                    attempt: 1
                },
                WorkerOutcome::Published
            ),
            Err(SchedulerError::StaleWorker)
        );
    }
    let events = s.drain_events();
    for (i, event) in events.iter().enumerate() {
        assert_eq!(event.sequence, 101 + i as u64);
        assert_eq!(event.task.key.id, format!("task-{i}"));
        assert_eq!(
            event.task.state,
            if states[i].is_terminal() {
                states[i]
            } else {
                TaskState::Paused
            }
        );
        assert_eq!(event.task.received_bytes, u64::MAX);
        assert_eq!(event.task.file.host, "host.test");
    }
    let cut = s.snapshot_for_persistence();
    assert_eq!(cut.last_sequence, 107);
    assert_eq!(cut.tasks[5].error.as_deref(), Some("failure"));
    let key = receipt.snapshots[0].key.clone();
    s.resume(&key).unwrap();
    s.resume(&key).unwrap();
    assert_eq!(s.dispatch().len(), 1);
    assert!(s.dispatch().is_empty());
    assert_eq!(cut.tasks[0].state, TaskState::Paused); // owned cut, not live state
}

#[test]
fn restore_validation_is_all_or_nothing() {
    let good = persisted("good", TaskState::Running);
    let mut invalid = persisted("bad", TaskState::Queued);
    invalid.file.destination.clear();
    let mut zero = persisted("zero", TaskState::Paused);
    zero.key.generation = 0;
    let mut overflow = persisted("overflow", TaskState::Paused);
    overflow.key.generation = u64::MAX;
    let mut invalid_error = persisted("error", TaskState::Completed);
    invalid_error.error = Some("contradiction".into());
    let mut sequence_overflow = recovery(vec![good.clone()]);
    sequence_overflow.last_sequence = u64::MAX;
    let mut wrong_version = recovery(vec![good.clone()]);
    wrong_version.schema_version += 1;
    let cases = [
        (
            recovery(vec![good.clone(), invalid]),
            SchedulerError::InvalidSnapshot,
        ),
        (
            recovery(vec![good.clone(), zero]),
            SchedulerError::InvalidSnapshot,
        ),
        (
            recovery(vec![good.clone(), overflow]),
            SchedulerError::GenerationOverflow,
        ),
        (
            recovery(vec![good.clone(), invalid_error]),
            SchedulerError::InvalidSnapshot,
        ),
        (
            recovery(vec![good.clone(), good.clone()]),
            SchedulerError::DuplicateSnapshotTask,
        ),
        (sequence_overflow, SchedulerError::SequenceOverflow),
        (wrong_version, SchedulerError::UnsupportedSnapshotVersion),
    ];
    for (input, expected) in cases {
        let mut s = Scheduler::new(Limits::default()).unwrap();
        let before = s.snapshot_for_persistence();
        assert_eq!(s.restore_snapshot(input), Err(expected));
        assert_eq!(s.snapshot_for_persistence(), before);
        assert!(s.drain_events().is_empty());
        assert!(s.dispatch().is_empty());
        assert!(s.restore_snapshot(recovery(vec![good.clone()])).is_ok());
    }
}

#[test]
fn restore_rejects_collisions_and_nonpristine_without_changing_events() {
    let mut s = Scheduler::new(Limits::default()).unwrap();
    let key = queued(&mut s, "existing", "one.test");
    let before = s.snapshot_for_persistence();
    assert_eq!(
        s.restore_snapshot(recovery(vec![persisted("existing", TaskState::Running)])),
        Err(SchedulerError::DuplicateTask)
    );
    assert_eq!(
        s.restore_snapshot(recovery(vec![persisted("other", TaskState::Running)])),
        Err(SchedulerError::RegistryNotPristine)
    );
    assert_eq!(s.snapshot_for_persistence(), before);
    assert_eq!(s.drain_events().len(), 2);
    assert_eq!(s.dispatch()[0].lease.key, key);
}

#[test]
fn empty_restore_preserves_sequence_floor_without_events() {
    let mut s = Scheduler::new(Limits::default()).unwrap();
    let result = s.restore_snapshot(recovery(vec![])).unwrap();
    assert!(result.snapshots.is_empty());
    assert_eq!(result.sequence, 100);
    assert!(s.drain_events().is_empty());
    assert!(s.dispatch().is_empty());
    assert_eq!(s.snapshot_for_persistence().last_sequence, 100);
    queued(&mut s, "new", "one.test");
    assert_eq!(s.drain_events()[0].sequence, 101);
}

#[test]
fn discarded_transaction_candidate_cannot_mutate_live_workers_or_events() {
    let mut live = Scheduler::new(Limits {
        max_running: 1,
        per_host: 1,
    })
    .unwrap();
    let key = queued(&mut live, "active", "one.test");
    let worker = live.dispatch().pop().unwrap();
    queued(&mut live, "waiting", "one.test");
    let before = live.snapshot_for_persistence();
    live.drain_events();
    let mut candidate = live.clone();
    candidate.cancel(&key).unwrap();
    candidate
        .worker_finished(&worker.lease, WorkerOutcome::Cancelled)
        .unwrap();
    assert_eq!(candidate.dispatch().len(), 1); // reserved only, never spawned
    drop(candidate); // Simulated store commit failure; live is unchanged.
    assert_eq!(live.snapshot_for_persistence(), before);
    assert_eq!(
        live.worker_control(&worker.lease).unwrap(),
        ControlRequest::Continue
    );
    assert_eq!(live.running_count(), 1);
    assert!(live.drain_events().is_empty());
    let mut candidate = live.clone();
    candidate.pause(&key).unwrap();
    live = candidate; // Host may do this only after successful durable commit.
    assert_eq!(
        live.worker_control(&worker.lease).unwrap(),
        ControlRequest::Pause
    );
    assert_eq!(live.drain_events().len(), 1);
    assert_eq!(live.running_count(), 1);
}

#[test]
fn retry_wait_releases_only_on_ack_and_requeues_at_tail_with_new_attempt() {
    let mut s = Scheduler::new(Limits {
        max_running: 1,
        per_host: 1,
    })
    .unwrap();
    let a = queued(&mut s, "retry", "one.test");
    let old = s.dispatch().pop().unwrap();
    let b = queued(&mut s, "waiting", "one.test");
    s.report_received(&old.lease, 10).unwrap();
    assert!(s.dispatch().is_empty());
    s.worker_finished(
        &old.lease,
        WorkerOutcome::RetryWaiting("temporary safe reason".into()),
    )
    .unwrap();
    assert_eq!(s.running_count(), 0);
    assert_eq!(s.task(&a).unwrap().state, TaskState::RetryWaiting);
    assert_eq!(
        s.task(&a).unwrap().error.as_deref(),
        Some("temporary safe reason")
    );
    assert_eq!(
        s.prepare("retry", file("one.test")),
        Err(SchedulerError::DuplicateTask)
    );
    s.resume(&a).unwrap();
    s.resume(&a).unwrap();
    let first = s.dispatch().pop().unwrap();
    assert_eq!(first.lease.key, b);
    s.worker_finished(&first.lease, WorkerOutcome::Completed)
        .unwrap();
    let next = s.dispatch().pop().unwrap();
    assert_eq!(next.lease.key, a);
    assert_eq!(next.lease.attempt, old.lease.attempt + 1);
    assert_eq!(s.task(&a).unwrap().received_bytes, 10);
    assert_eq!(s.task(&a).unwrap().error, None);
    assert_eq!(
        s.report_received(&old.lease, 9),
        Err(SchedulerError::StaleWorker)
    );
    assert_eq!(
        s.worker_finished(&old.lease, WorkerOutcome::RetryWaiting("late".into())),
        Err(SchedulerError::StaleWorker)
    );
    assert_eq!(s.running_count(), 1);
    s.report_received(&next.lease, 5).unwrap();
    assert_eq!(s.task(&a).unwrap().received_bytes, 15);
}

#[test]
fn retry_wait_respects_late_control_and_cannot_auto_restart() {
    for control in [
        ControlRequest::Continue,
        ControlRequest::Pause,
        ControlRequest::Cancel,
    ] {
        let mut s = Scheduler::new(Limits::default()).unwrap();
        let key = queued(&mut s, "retry", "one.test");
        let w = s.dispatch().pop().unwrap();
        match control {
            ControlRequest::Continue => (),
            ControlRequest::Pause => s.pause(&key).unwrap(),
            ControlRequest::Cancel => s.cancel(&key).unwrap(),
        }
        assert_eq!(s.running_count(), 1);
        s.worker_finished(&w.lease, WorkerOutcome::RetryWaiting("temporary".into()))
            .unwrap();
        let expected = match control {
            ControlRequest::Continue => TaskState::RetryWaiting,
            ControlRequest::Pause => TaskState::Paused,
            ControlRequest::Cancel => TaskState::Cancelled,
        };
        assert_eq!(s.task(&key).unwrap().state, expected);
        assert_eq!(s.running_count(), 0);
        assert!(s.dispatch().is_empty());
        if control != ControlRequest::Continue {
            assert!(s.task(&key).unwrap().error.is_none());
        }
    }
    for pause in [false, true] {
        let mut s = Scheduler::new(Limits::default()).unwrap();
        let key = queued(&mut s, "retry", "one.test");
        let w = s.dispatch().pop().unwrap();
        s.worker_finished(&w.lease, WorkerOutcome::RetryWaiting("temporary".into()))
            .unwrap();
        if pause {
            s.pause(&key).unwrap();
            assert_eq!(s.task(&key).unwrap().state, TaskState::Paused);
        } else {
            s.cancel(&key).unwrap();
            assert_eq!(s.task(&key).unwrap().state, TaskState::Cancelled);
        }
        assert!(s.task(&key).unwrap().error.is_none());
        assert!(s.dispatch().is_empty());
        let mut restored = Scheduler::new(Limits::default()).unwrap();
        restored
            .restore_snapshot(s.snapshot_for_persistence())
            .unwrap();
    }
}

#[test]
fn restart_of_retry_wait_is_paused_and_clears_transient_error() {
    let mut record = persisted("retry", TaskState::RetryWaiting);
    record.error = Some("temporary safe reason".into());
    let mut s = Scheduler::new(Limits::default()).unwrap();
    let receipt = s.restore_snapshot(recovery(vec![record])).unwrap();
    let task = &receipt.snapshots[0];
    assert_eq!(task.state, TaskState::Paused);
    assert_eq!(task.error, None);
    assert_eq!(task.received_bytes, u64::MAX);
    assert_eq!(task.key.generation, 9);
    assert!(s.dispatch().is_empty());
    let mut again = Scheduler::new(Limits::default()).unwrap();
    again
        .restore_snapshot(s.snapshot_for_persistence())
        .unwrap();
}

#[test]
fn wait_retry_only_rearms_paused_without_queueing_or_resetting_identity() {
    let mut s = Scheduler::new(Limits::default()).unwrap();
    let key = queued(&mut s, "suspended", "one.test");
    let old = s.dispatch().pop().unwrap();
    s.report_received(&old.lease, 23).unwrap();
    s.pause(&key).unwrap();
    s.worker_finished(&old.lease, WorkerOutcome::Paused)
        .unwrap();
    s.drain_events();
    s.wait_retry(&key).unwrap();
    let task = s.task(&key).unwrap();
    assert_eq!(task.key, key);
    assert_eq!(task.state, TaskState::RetryWaiting);
    assert_eq!(task.control, ControlRequest::Continue);
    assert_eq!(task.received_bytes, 23);
    assert!(task.error.is_none());
    assert!(s.dispatch().is_empty());
    assert_eq!(s.running_count(), 0);
    assert_eq!(s.drain_events().len(), 1);
    s.resume(&key).unwrap();
    let new = s.dispatch().pop().unwrap();
    assert_eq!(new.lease.attempt, old.lease.attempt + 1);
    assert_eq!(new.lease.key, old.lease.key);
}

#[test]
fn wait_retry_rejects_all_other_states_without_changes() {
    for state in [
        TaskState::Preparing,
        TaskState::Queued,
        TaskState::Running,
        TaskState::RetryWaiting,
        TaskState::Completed,
        TaskState::Failed,
        TaskState::Cancelled,
    ] {
        let mut s = Scheduler::new(Limits::default()).unwrap();
        let key = s.prepare("task", file("one.test")).unwrap();
        if state != TaskState::Preparing {
            s.queue(&key).unwrap();
        }
        if !matches!(state, TaskState::Preparing | TaskState::Queued) {
            let w = s.dispatch().pop().unwrap();
            let outcome = match state {
                TaskState::RetryWaiting => Some(WorkerOutcome::RetryWaiting("temporary".into())),
                TaskState::Completed => Some(WorkerOutcome::Published),
                TaskState::Failed => Some(WorkerOutcome::Failed("failure".into())),
                TaskState::Cancelled => Some(WorkerOutcome::Cancelled),
                _ => None,
            };
            if let Some(outcome) = outcome {
                s.worker_finished(&w.lease, outcome).unwrap();
            }
        }
        let before = s.snapshot_for_persistence();
        s.drain_events();
        let expected = if state == TaskState::Running {
            SchedulerError::WorkerStillRunning
        } else {
            SchedulerError::InvalidTransition
        };
        assert_eq!(s.wait_retry(&key), Err(expected));
        assert_eq!(s.snapshot_for_persistence(), before);
        assert!(s.drain_events().is_empty());
    }
}

#[test]
fn process_global_registry_is_one_mutex_across_threads() {
    let address = global_scheduler() as *const _ as usize;
    let other = std::thread::spawn(|| global_scheduler() as *const _ as usize)
        .join()
        .unwrap();
    assert_eq!(address, other);
}
