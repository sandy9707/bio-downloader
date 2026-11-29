//! Host adapter: the existing State/Scheduler remain the only execution owner.
use super::{publication_transaction as tx, Persistence, Storage};
use crate::publication_adapter as adapter;
use http_transfer::publication as h;
use task_store::{publication as s, StoredTask};

impl Persistence {
    pub(crate) fn publication_snapshot(&self) -> Result<s::PublicationSnapshot, String> {
        match &self.store {
            Storage::Publication { snapshot, .. } => Ok(snapshot.clone()),
            _ => Err("publication owner required".into()),
        }
    }

    /// A complete tasks+ledger candidate. No second store, scheduler or revision.
    pub(crate) fn commit_publication_host(
        &mut self,
        tasks: &[StoredTask],
        bindings: Vec<s::PublicationCandidateRow>,
        receipts: &[(String, h::PublishedReceipt)],
    ) -> Result<u64, String> {
        #[cfg(test)]
        if self.fail_commits || self.fail_at_revision == Some(self.revision) {
            return Err("injected publication commit failure".into());
        }
        let Storage::Publication { store, snapshot } = &mut self.store else {
            return Err("publication owner required".into());
        };
        let mut rows: Vec<_> = snapshot
            .publications
            .iter()
            .map(|row| s::PublicationCandidateRow {
                task_id: row.task_id.clone(),
                context: row.context.clone(),
                transition: s::PublicationTransition::Keep,
            })
            .collect();
        rows.extend(bindings);
        for (id, receipt) in receipts {
            let row = rows
                .iter_mut()
                .find(|r| &r.task_id == id)
                .ok_or("missing binding")?;
            if row.context != adapter::context(&receipt.context)? {
                return Err("foreign receipt context".into());
            }
            row.transition = s::PublicationTransition::Commit {
                receipt: adapter::to_store(receipt)?,
            };
        }
        let candidate = s::PublicationCandidate {
            tasks: tasks.to_vec(),
            publications: rows,
        };
        let committed = store
            .commit(self.revision, &candidate)
            .map_err(|e| e.to_string())?;
        snapshot.tasks = candidate.tasks;
        snapshot.publications = committed.publications;
        snapshot.revision = committed.revision;
        self.revision = committed.revision;
        Ok(committed.revision)
    }

    /// Offline only. A scoped runtime also works when startup is called inside Tokio.
    pub(crate) fn recover_publication_host(&mut self) -> Result<Vec<StoredTask>, String> {
        std::thread::scope(|scope| {
            scope
                .spawn(|| {
                    let rt = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                        .map_err(|e| e.to_string())?;
                    rt.block_on(async {
                        let snapshot = self.publication_snapshot()?;
                        for row in snapshot.publications {
                            let generation = snapshot
                                .tasks
                                .iter()
                                .find(|t| t.id == row.task_id)
                                .ok_or("missing task")?
                                .generation;
                            let context = adapter::http_context(&row.context)?;
                            if let Some(commit) = row.committed {
                                let _ = tx::cleanup(
                                    self,
                                    &row.task_id,
                                    &context,
                                    commit.committed_revision,
                                )
                                .await;
                                continue;
                            }
                            match h::inspect_publication(&context).await {
                                Ok(h::RecoveryDecision::OwnedPublished(_)) => {}
                                Ok(_) | Err(h::PublicationError::IncompletePublication) => continue,
                                Err(error) => {
                                    return Err(format!(
                                        "PublicationRecoveryRequired: {error}; data retained"
                                    ))
                                }
                            }
                            if let tx::Reconciled::Committed(revision) =
                                tx::reconcile(self, &row.task_id, generation, &context).await?
                            {
                                // Cleanup failure never reverses a durable completion. Its ledger
                                // flag stays pending; later explicit reopen can retry exact ACK.
                                let _ = tx::cleanup(self, &row.task_id, &context, revision).await;
                            }
                        }
                        let mut tasks = self.publication_snapshot()?.tasks;
                        let ledger = self.publication_snapshot()?;
                        for task in &mut tasks {
                            if !matches!(
                                task.state,
                                task_store::TaskState::Completed
                                    | task_store::TaskState::Failed
                                    | task_store::TaskState::Cancelled
                            ) && task.desired_control != task_store::DesiredControl::Cancel
                                && ledger
                                    .publications
                                    .iter()
                                    .any(|r| r.task_id == task.id && r.committed.is_none())
                            {
                                task.state = task_store::TaskState::Paused;
                                task.desired_control = task_store::DesiredControl::Pause;
                            }
                        }
                        Ok(tasks)
                    })
                })
                .join()
                .map_err(|_| "offline recovery worker panicked".to_string())?
        })
    }

    pub(crate) fn cleanup_publication_host(
        &mut self,
        id: &str,
        context: &h::PublicationContext,
        revision: u64,
    ) -> Result<(), String> {
        std::thread::scope(|scope| {
            scope
                .spawn(|| {
                    let rt = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                        .map_err(|e| e.to_string())?;
                    rt.block_on(tx::cleanup(self, id, context, revision))
                })
                .join()
                .map_err(|_| "cleanup worker panicked".to_string())?
        })
    }
}
