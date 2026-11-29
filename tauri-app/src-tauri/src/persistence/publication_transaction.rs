//! Private experimental coordinator. No host callers, network or path factory.
//! One existing Persistence owner, borrowed exclusively; no second durable ledger.
#![allow(dead_code)]
use super::{Persistence, Storage};
use crate::publication_adapter as adapter;
use http_transfer::publication as h;
use sha2::Digest;
use task_store::{publication as s, DesiredControl, StoredTask, TaskState, Verification};
use transfer_core::{Scheduler, WorkerLease, WorkerOutcome};

type Result<T> = std::result::Result<T, String>;

/// Not Clone, constructible only by this owner's real dispatch. No lease getter.
pub(super) struct Ticket {
    instance: uuid::Uuid,
    issuance: uuid::Uuid,
    lease: WorkerLease,
}
struct Issued {
    nonce: uuid::Uuid,
    lease: WorkerLease,
    pending: Option<h::PublishedReceipt>,
}
/// Exclusive lifetime binding to the existing store; scheduler cannot be replaced.
pub(super) struct Coordinator<'p> {
    persistence: &'p mut Persistence,
    scheduler: Scheduler,
    instance: uuid::Uuid,
    issued: Option<Issued>,
}
impl<'p> Coordinator<'p> {
    pub(super) fn new(persistence: &'p mut Persistence) -> Self {
        Self {
            persistence,
            scheduler: Scheduler::new(transfer_core::Limits::default()).expect("valid limits"),
            instance: uuid::Uuid::new_v4(),
            issued: None,
        }
    }
    /// Fresh tasks only. Existing durable tasks require offline reconcile, never re-mint.
    pub(super) fn dispatch_new(
        &mut self,
        task: StoredTask,
        context: &h::PublicationContext,
        file: transfer_core::FileSnapshot,
    ) -> Result<Ticket> {
        if self.issued.is_some() {
            return Err("active issuance exists".into());
        }
        let (_, snapshot) = parts(self.persistence)?;
        if snapshot.tasks.iter().any(|t| t.id == task.id)
            || self.scheduler.tasks().iter().any(|t| t.key.id == task.id)
            || task.generation != 1
            || context.binding.origin_generation != 1
            || task.state != TaskState::Running
            || file.destination != task.destination.to_string_lossy()
            || file.expected_bytes != task.expected_size
            || file.expected_md5 != task.expected_md5
            || format!("{:x}", sha2::Sha256::digest(file.source.as_bytes()))
                != context.source_identity
        {
            return Err("not a fresh matching task".into());
        }
        let mut scheduler = self.scheduler.clone();
        let key = scheduler
            .prepare(task.id.clone(), file)
            .map_err(|e| e.to_string())?;
        scheduler.queue(&key).map_err(|e| e.to_string())?;
        let lease = scheduler.dispatch().pop().ok_or("no dispatch")?.lease;
        if lease.key.generation != task.generation {
            return Err("generation differs".into());
        }
        bind(self.persistence, task, context)?;
        self.scheduler = scheduler;
        let nonce = uuid::Uuid::new_v4();
        self.issued = Some(Issued {
            nonce,
            lease: lease.clone(),
            pending: None,
        });
        Ok(Ticket {
            instance: self.instance,
            issuance: nonce,
            lease,
        })
    }
    fn validate(&self, ticket: &Ticket) -> Result<()> {
        let issued = self.issued.as_ref().ok_or("no active issuance")?;
        if ticket.instance != self.instance
            || ticket.issuance != issued.nonce
            || ticket.lease != issued.lease
        {
            return Err("foreign owner or issuance".into());
        }
        self.scheduler
            .worker_control(&issued.lease)
            .map_err(|e| e.to_string())?;
        Ok(())
    }
    pub(super) fn control(&mut self, ticket: &Ticket, cancel: bool) -> Result<()> {
        self.validate(ticket)?;
        if cancel {
            self.scheduler.cancel(&ticket.lease.key)
        } else {
            self.scheduler.pause(&ticket.lease.key)
        }
        .map_err(|e| e.to_string())
    }
    pub(super) fn tasks(&self) -> Vec<transfer_core::TaskSnapshot> {
        self.scheduler.tasks()
    }
    pub(super) fn drain_events(&mut self) -> Vec<transfer_core::Event> {
        self.scheduler.drain_events()
    }
    pub(super) fn snapshot(&mut self) -> Result<s::PublicationSnapshot> {
        Ok(parts(self.persistence)?.1.clone())
    }
    pub(super) fn refresh(&mut self) -> Result<()> {
        refresh(self.persistence)
    }
    pub(super) fn ledger_ack(
        &mut self,
        id: &str,
        c: &h::PublicationContext,
        revision: u64,
    ) -> Result<h::CommittedPublicationAck> {
        ledger_ack(self.persistence, id, c, revision)
    }
    pub(super) async fn cleanup(
        &mut self,
        id: &str,
        c: &h::PublicationContext,
        revision: u64,
    ) -> Result<()> {
        cleanup(self.persistence, id, c, revision).await
    }
    pub(super) async fn reconcile(
        &mut self,
        id: &str,
        generation: u64,
        c: &h::PublicationContext,
    ) -> Result<Reconciled> {
        reconcile(self.persistence, id, generation, c).await
    }
    #[cfg(test)]
    pub(super) fn fail_commits(&mut self, value: bool) {
        self.persistence.fail_commits = value;
    }
}
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Reconciled {
    NoEvidence,
    Prepared,
    Committed(u64),
}

fn parts(p: &mut Persistence) -> Result<(&mut s::PublicationStore, &mut s::PublicationSnapshot)> {
    match &mut p.store {
        Storage::Publication { store, snapshot } => Ok((store, snapshot)),
        _ => Err("publication owner required".into()),
    }
}
fn candidate(snapshot: &s::PublicationSnapshot) -> s::PublicationCandidate {
    s::PublicationCandidate {
        tasks: snapshot.tasks.clone(),
        publications: snapshot
            .publications
            .iter()
            .map(|r| s::PublicationCandidateRow {
                task_id: r.task_id.clone(),
                context: r.context.clone(),
                transition: s::PublicationTransition::Keep,
            })
            .collect(),
    }
}
fn install(p: &mut Persistence, c: s::PublicationCandidate) -> Result<u64> {
    #[cfg(test)]
    if p.fail_commits || p.fail_at_revision == Some(p.revision) {
        return Err("injected commit failure".into());
    }
    let revision = p.revision;
    let (store, snapshot) = parts(p)?;
    if snapshot.revision != revision {
        return Err("owner revision differs".into());
    }
    let committed = store.commit(revision, &c).map_err(|e| e.to_string())?;
    snapshot.tasks = c.tasks;
    snapshot.publications = committed.publications;
    snapshot.revision = committed.revision;
    p.revision = committed.revision;
    Ok(committed.revision)
}
pub(super) fn refresh(p: &mut Persistence) -> Result<()> {
    let (store, snapshot) = parts(p)?;
    let fresh = store.snapshot().map_err(|e| e.to_string())?;
    let revision = fresh.revision;
    *snapshot = fresh;
    p.revision = revision;
    Ok(())
}
pub(super) fn bind(
    p: &mut Persistence,
    task: StoredTask,
    context: &h::PublicationContext,
) -> Result<u64> {
    let (_, snapshot) = parts(p)?;
    let mut c = candidate(snapshot);
    c.publications.push(s::PublicationCandidateRow {
        task_id: task.id.clone(),
        context: adapter::context(context).map_err(str::to_owned)?,
        transition: s::PublicationTransition::Bind,
    });
    c.tasks.push(task);
    install(p, c)
}
fn exact<'a>(
    snapshot: &'a s::PublicationSnapshot,
    id: &str,
    generation: u64,
    context: &h::PublicationContext,
) -> Result<&'a s::StoredPublication> {
    let row = snapshot
        .publications
        .iter()
        .find(|r| r.task_id == id)
        .ok_or("missing ledger")?;
    let task = snapshot
        .tasks
        .iter()
        .find(|r| r.id == id)
        .ok_or("missing task")?;
    if snapshot.store_uuid != context.binding.store_uuid
        || row.context != adapter::context(context).map_err(str::to_owned)?
        || task.generation != generation
    {
        return Err("stale generation or foreign context".into());
    }
    Ok(row)
}
fn completion_candidate(
    snapshot: &s::PublicationSnapshot,
    id: &str,
    receipt: &h::PublishedReceipt,
) -> Result<s::PublicationCandidate> {
    let mut c = candidate(snapshot);
    let task = c
        .tasks
        .iter_mut()
        .find(|t| t.id == id)
        .ok_or("missing task")?;
    task.state = TaskState::Completed;
    task.desired_control = DesiredControl::Continue;
    task.coverage_bytes = receipt.bytes;
    task.observed_total = receipt.observed_total;
    task.verification = match &receipt.context.expected_md5 {
        Some(digest) => Verification::Md5Verified {
            digest: digest.clone(),
        },
        None => Verification::Unchecked,
    };
    task.last_error = None;
    if let Some(retry) = &mut task.retry {
        retry.reservation = None;
    }
    c.publications
        .iter_mut()
        .find(|r| r.task_id == id)
        .ok_or("missing ledger")?
        .transition = s::PublicationTransition::Commit {
        receipt: adapter::to_store(receipt).map_err(str::to_owned)?,
    };
    Ok(c)
}
/// Receipt must be a successful stream result, not an uncertain outcome.
/// Re-inspection supplies actual inode/content/directory-sync evidence before CAS.
impl Coordinator<'_> {
    pub(super) async fn complete(
        &mut self,
        ticket: &Ticket,
        receipt: &h::PublishedReceipt,
    ) -> Result<u64> {
        self.validate(ticket)?;
        if self
            .issued
            .as_ref()
            .and_then(|i| i.pending.as_ref())
            .is_some_and(|r| r != receipt)
        {
            return Err("pending receipt differs".into());
        }
        let (_, snapshot) = parts(self.persistence)?;
        let row = exact(
            snapshot,
            &ticket.lease.key.id,
            ticket.lease.key.generation,
            &receipt.context,
        )?;
        if row.committed.is_some() {
            return Err("duplicate completion".into());
        }
        match h::inspect_publication(&receipt.context)
            .await
            .map_err(|e| e.to_string())?
        {
            h::RecoveryDecision::OwnedPublished(found) if found == *receipt => {}
            _ => return Err("publication not durably confirmed".into()),
        }
        // Freeze the first verified receipt before attempting CAS. Never reticket on failure.
        self.issued.as_mut().expect("validated issuance").pending = Some(receipt.clone());
        let mut next = self.scheduler.clone();
        next.worker_finished(&ticket.lease, WorkerOutcome::Published)
            .map_err(|e| e.to_string())?;
        let (_, snapshot) = parts(self.persistence)?;
        let c = completion_candidate(snapshot, &ticket.lease.key.id, receipt)?;
        let revision = install(self.persistence, c)?;
        self.scheduler = next;
        self.issued = None;
        Ok(revision)
    }
}
/// Restart path requires explicit current generation and exact persisted context.
/// No worker token is accepted, restored or minted, and no Prepared final is created.
pub(super) async fn reconcile(
    p: &mut Persistence,
    id: &str,
    generation: u64,
    context: &h::PublicationContext,
) -> Result<Reconciled> {
    refresh(p)?;
    let (_, snapshot) = parts(p)?;
    let row = exact(snapshot, id, generation, context)?;
    if let Some(commit) = &row.committed {
        let revision = commit.committed_revision;
        // ACK is the authoritative verifier when sidecars are partially/all removed.
        // On failure keep the committed historical fact and report conflict.
        cleanup(p, id, context, revision).await?;
        return Ok(Reconciled::Committed(revision));
    }
    match h::inspect_publication(context)
        .await
        .map_err(|e| e.to_string())?
    {
        h::RecoveryDecision::NoEvidence => Ok(Reconciled::NoEvidence),
        h::RecoveryDecision::PreparedNotPublished(_) => Ok(Reconciled::Prepared),
        h::RecoveryDecision::OwnedPublished(receipt) => {
            let (_, snapshot) = parts(p)?;
            let c = completion_candidate(snapshot, id, &receipt)?;
            Ok(Reconciled::Committed(install(p, c)?))
        }
    }
}
/// Freshly read ledger is required even if a successful commit reply was lost.
/// Returning an ACK object alone is never a filesystem-completion assertion.
pub(super) fn ledger_ack(
    p: &mut Persistence,
    id: &str,
    context: &h::PublicationContext,
    revision: u64,
) -> Result<h::CommittedPublicationAck> {
    let (store, _) = parts(p)?;
    let fresh = store.snapshot().map_err(|e| e.to_string())?;
    adapter::committed_ack(&fresh, id, context, revision).map_err(str::to_owned)
}
pub(super) async fn cleanup(
    p: &mut Persistence,
    id: &str,
    context: &h::PublicationContext,
    revision: u64,
) -> Result<()> {
    let ack = ledger_ack(p, id, context, revision)?;
    h::ack_stream_publication(context, &ack)
        .await
        .map_err(|e| e.to_string())?;
    // Use the owner's expected revision: a cleanup CAS conflict must stay pending.
    // Never refresh-and-retry blindly over competing tasks/ledger.
    let (_, snapshot) = parts(p)?;
    let row = snapshot
        .publications
        .iter()
        .find(|r| r.task_id == id)
        .ok_or("missing ledger")?;
    let committed = row.committed.as_ref().ok_or("uncommitted owner snapshot")?;
    if committed.receipt != adapter::to_store(&ack.receipt).map_err(str::to_owned)?
        || committed.committed_revision != revision
    {
        return Err("owner committed tuple differs".into());
    }
    if !committed.cleanup_pending {
        return Ok(());
    }
    let mut c = candidate(snapshot);
    c.publications
        .iter_mut()
        .find(|r| r.task_id == id)
        .ok_or("missing ledger")?
        .transition = s::PublicationTransition::CleanupDone;
    install(p, c)?;
    Ok(())
}
