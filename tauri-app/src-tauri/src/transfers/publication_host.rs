//! Explicit Unix/Direct host wiring. No fixture Coordinator or second scheduler.
use super::*;
use crate::{persistence::Persistence, publication_adapter as adapter};
use http_transfer::publication as h;
use task_store::publication as s;
#[cfg(test)]
#[path = "publication_host_tests.rs"]
mod tests;

pub(super) fn commit(
    p: &mut Persistence,
    tasks: &[task_store::StoredTask],
    pending: &[Pending],
    segmented: bool,
) -> Result<u64, String> {
    let snapshot = p.publication_snapshot()?;
    let mut bindings = Vec::new();
    for task in tasks {
        if snapshot.tasks.iter().any(|r| r.id == task.id) {
            continue;
        }
        // Binding is filesystem-only, before admission CAS. Require an existing
        // canonical cooperative parent; never create/chmod arbitrary ancestors.
        let parent = task.destination.parent().ok_or("missing parent")?;
        for ancestor in parent.ancestors() {
            if std::fs::symlink_metadata(ancestor)
                .map_err(|e| e.to_string())?
                .file_type()
                .is_symlink()
            {
                return Err("publication parent must not contain symlinks".into());
            }
        }
        if std::fs::canonicalize(parent).map_err(|e| e.to_string())? != parent {
            return Err("publication requires canonical existing parent".into());
        }
        use sha2::Digest;
        use std::os::unix::fs::MetadataExt;
        let m = std::fs::metadata(parent).map_err(|e| e.to_string())?;
        if !m.is_dir() || m.uid() != unsafe { libc::geteuid() } || m.mode() & 0o022 != 0 {
            return Err("publication requires user-owned non-shared parent".into());
        }
        let source_identity = match &task.source {
            task_store::StoredSource::PublicUrl(raw) => {
                format!("{:x}", sha2::Sha256::digest(raw.as_bytes()))
            }
            task_store::StoredSource::NeedsAuthorization {
                source_identity, ..
            } => source_identity.clone(),
        };
        let mut context = h::PublicationContext {
            binding: h::PublicationBinding {
                store_uuid: snapshot.store_uuid.clone(),
                task_uuid: uuid::Uuid::new_v4().to_string(),
                publication_uuid: uuid::Uuid::new_v4().to_string(),
                origin_generation: task.generation,
                metadata_digest: "0".repeat(64),
            },
            destination: task.destination.clone(),
            source_identity,
            expected_size: task.expected_size,
            expected_md5: task.expected_md5.clone(),
            parent_identity: h::FileIdentity::UnixV1 {
                device: m.dev(),
                inode: m.ino(),
            },
        };
        context.binding.metadata_digest =
            s::metadata_digest_v1(&task.id, &adapter::context(&context)?, &task.network_mode)
                .map_err(|e| e.to_string())?;
        bindings.push(s::PublicationCandidateRow {
            task_id: task.id.clone(),
            context: adapter::context(&context)?,
            transition: if segmented {
                s::PublicationTransition::BindSegmentedTwo
            } else {
                s::PublicationTransition::Bind
            },
        });
    }
    let receipts = pending
        .iter()
        .filter_map(|p| {
            p.receipt
                .as_ref()
                .filter(|_| {
                    tasks.iter().any(|t| {
                        t.id == p.lease.key.id
                            && t.generation == p.lease.key.generation
                            && t.state == task_store::TaskState::Completed
                    })
                })
                .map(|r| (p.lease.key.id.clone(), r.clone()))
        })
        .collect::<Vec<_>>();
    p.commit_publication_host(tasks, bindings, &receipts)
}

#[cfg(feature = "experimental-segmented-publication-host")]
pub(super) struct SegmentedOwner {
    session: http_transfer::request_budget_http_adapter::ExperimentalSession,
    staging: http_transfer::budgeted_range_reader::segment_staging_writer::PublicationStagingOwner,
}
#[cfg(feature = "experimental-segmented-publication-host")]
impl SegmentedOwner {
    pub(super) fn open(directory: &std::path::Path) -> Result<Self, String> {
        Ok(Self {
            session: http_transfer::request_budget_http_adapter::ExperimentalSession::new(3, 2, 2).map_err(|e| e.to_string())?,
            staging: http_transfer::budgeted_range_reader::segment_staging_writer::PublicationStagingOwner::open_store(directory).map_err(|e| format!("staging owner rejected: {e:?}"))?,
        })
    }
    async fn download(
        &self,
        download: &DownloadRequest,
        context: &h::PublicationContext,
        token: &CancellationToken,
    ) -> Result<h::PublishedReceipt, String> {
        let task = self
            .staging
            .fresh_task(token)
            .map_err(|e| format!("staging: {e:?}"))?;
        let root = task
            .fresh_root(token)
            .map_err(|e| format!("staging: {e:?}"))?;
        let registered = self
            .session
            .register_resource(&download.url)
            .map_err(|e| e.to_string())?;
        let resource = registered
            .probe(download.size.ok_or("size required")?, token)
            .await
            .map_err(|e| format!("probe: {e:?}"))?;
        let pair = resource
            .stage_two_held(
                &root,
                http_transfer::range_foundation::PlanPolicy {
                    enabled: true,
                    ..Default::default()
                },
                token,
            )
            .await
            .map_err(|e| format!("stage: {e:?}"))?;
        let md5 = download
            .md5
            .as_ref()
            .map(|hex| {
                let mut bytes = [0u8; 16];
                for (i, b) in bytes.iter_mut().enumerate() {
                    *b = u8::from_str_radix(&hex[2 * i..2 * i + 2], 16)
                        .map_err(|_| "invalid md5")?;
                }
                Ok::<_, &str>(bytes)
            })
            .transpose()?;
        let proof = pair
            .assemble(md5, token)
            .map_err(|e| format!("assembly: {e:?}"))?;
        let done = proof
            .publish(download, context, token)
            .map_err(|e| format!("publication: {e:?}"))?;
        Ok(done.receipt)
    }
}

impl TransferService {
    pub(super) fn is_publication(&self) -> bool {
        lock(&self.state)
            .persistence
            .as_ref()
            .is_some_and(|p| p.is_publication())
    }
    pub(super) fn run_publication_worker(
        self: &Arc<Self>,
        lease: &WorkerLease,
        request: &SubmitRequest,
        token: &CancellationToken,
    ) {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let (context, engine) = {
                let state = lock(&self.state);
                lock(self.registry.get())
                    .worker_control(lease)
                    .map_err(|e| e.to_string())?;
                let snapshot = state
                    .persistence
                    .as_ref()
                    .ok_or("missing persistence")?
                    .publication_snapshot()?;
                let row = snapshot
                    .publications
                    .iter()
                    .find(|r| r.task_id == lease.key.id)
                    .ok_or("missing binding")?;
                (adapter::http_context(&row.context)?.clone(), row.engine)
            };
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(|e| e.to_string())?;
            rt.block_on(async {
                if !matches!(request.network_mode, NetworkMode::Direct) { return Err::<h::PublishedReceipt, String>("Direct only".into()); }
                let download = DownloadRequest { url: request.url.clone(), destination: context.destination.clone(), size: request.size, md5: request.md5.clone() };
                let receipt = match engine {
                    s::PublicationEngine::SingleStream => {
                        let downloader = Downloader::new(NetworkRoute::Direct).map_err(|e| e.to_string())?;
                        downloader.download_with_publication(&download, &context, token, |p| self.progress(lease, p)).await
                            .map_err(|_| "PublicationRecoveryRequired: partial/publication retained; no automatic retry".to_string())?.receipt
                    }
                    s::PublicationEngine::SegmentedTwo => {
                        #[cfg(feature = "experimental-segmented-publication-host")]
                        { self.segmented_owner.as_ref().ok_or("SegmentedTwo owner required; resume unsupported")?.download(&download, &context, token).await? }
                        #[cfg(not(feature = "experimental-segmented-publication-host"))]
                        { return Err("SegmentedTwo feature disabled; resume unsupported".into()); }
                    }
                };
                match h::inspect_publication(&context).await.map_err(|e| e.to_string())? {
                    h::RecoveryDecision::OwnedPublished(found) if found == receipt => Ok(receipt),
                    _ => Err("PublicationRecoveryRequired: receipt not confirmed".into()),
                }
            })
        }));
        match result {
            Ok(Ok(receipt)) => {
                #[cfg(test)]
                if let Some(barrier) = lock(&self.published_barrier).clone() {
                    barrier.wait();
                    barrier.wait();
                }
                let _ = self.accept_publication(lease, receipt);
            }
            _ => self.finish(
                lease,
                WorkerOutcome::Failed(
                    "PublicationRecoveryRequired: retained; reopen for offline inspection".into(),
                ),
            ),
        }
    }
    // Only this service's worker can call this private path. Existing scheduler
    // validates generation+attempt before freezing receipt; CAS retry never reissues.
    fn accept_publication(
        self: &Arc<Self>,
        lease: &WorkerLease,
        receipt: h::PublishedReceipt,
    ) -> Result<(), String> {
        {
            let mut state = lock(&self.state);
            let scheduler = lock(self.registry.get());
            scheduler.worker_control(lease).map_err(|e| e.to_string())?;
            let record = state.records.get(&lease.key).ok_or("missing record")?;
            if record.attempt != lease.attempt {
                return Err("stale lease".into());
            }
            if let Some(old) = state.pending.iter().find(|p| p.lease == *lease) {
                if old.receipt.as_ref() != Some(&receipt) {
                    return Err("frozen receipt differs".into());
                }
            } else {
                state.pending.push(Pending {
                    lease: lease.clone(),
                    outcome: WorkerOutcome::Published,
                    retry: None,
                    error_detail: None,
                    receipt: Some(receipt),
                });
            }
        }
        self.retry_persistence()
    }
}
