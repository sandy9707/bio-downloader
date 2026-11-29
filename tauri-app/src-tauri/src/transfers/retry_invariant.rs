//! Test-only causal receipts. These observe, never authorize or suppress I/O.
use super::*;

#[derive(Clone, Debug)]
pub(super) struct Commit {
    pub revision: u64,
    pub tasks: Vec<task_store::StoredTask>,
}
#[derive(Clone, Debug)]
pub(super) struct Admission {
    pub service: u64,
    pub lease: WorkerLease,
    pub commit: Commit,
    pub consumed: Option<task_store::RetryReservation>,
    pub spawns: usize,
    pub invokes: usize,
}
#[derive(Default)]
pub(super) struct Oracle {
    pub admissions: Vec<Admission>,
    pub violations: Vec<String>,
}
pub(super) type Gate = (std::sync::mpsc::Sender<()>, std::sync::mpsc::Receiver<()>);

pub(super) fn observe(service: &TransferService, lease: &WorkerLease, invoke: bool) {
    let state = lock(&service.state);
    let scheduler = lock(service.registry.get());
    let mut oracle = lock(&service.retry_oracle);
    // Non-durable legacy test services have no successful CAS to witness.
    if state.persistence.is_none() {
        return;
    }
    let active = scheduler.worker_control(lease).is_ok()
        && state
            .records
            .get(&lease.key)
            .is_some_and(|r| r.attempt == lease.attempt);
    let matches: Vec<_> = oracle
        .admissions
        .iter()
        .enumerate()
        .filter(|(_, a)| a.service == service.trace_id && a.lease == *lease)
        .map(|(i, _)| i)
        .collect();
    if matches.len() != 1 {
        oracle.violations.push(format!(
            "receipt cardinality {} for {lease:?}",
            matches.len()
        ));
        return;
    }
    let a = &mut oracle.admissions[matches[0]];
    if invoke {
        a.invokes += 1;
    } else {
        a.spawns += 1;
    }
    let committed = a
        .commit
        .tasks
        .iter()
        .find(|t| t.id == lease.key.id && t.generation == lease.key.generation);
    let latest = state.retry_commits.last().and_then(|c| {
        c.tasks
            .iter()
            .find(|t| t.id == lease.key.id && t.generation == lease.key.generation)
    });
    let valid = active
        && a.spawns == 1
        && a.invokes <= 1
        && state.persistence.as_ref().unwrap().revision >= a.commit.revision
        && committed.is_some_and(|t| {
            t.state == task_store::TaskState::Running
                && t.retry.as_ref().is_none_or(|r| r.reservation.is_none())
        })
        && committed.zip(latest).is_some_and(|(a, b)| {
            a.state == b.state
                && a.retry.as_ref().map(|r| &r.budget) == b.retry.as_ref().map(|r| &r.budget)
        })
        && committed.is_some_and(|t| {
            state.records.get(&lease.key).is_some_and(|r| {
                t.retry.as_ref().map(|r| &r.budget) == r.retry.as_ref().map(|r| &r.budget)
            })
        });
    if !valid {
        oracle.violations.push(format!(
            "invalid active/committed witness invoke={invoke} lease={lease:?}"
        ));
    }
}
