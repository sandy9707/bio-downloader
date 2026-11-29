//! Offline, single-task policy. All effects are inert plans, never I/O.
//! A trusted caller must persist the exact candidate by CAS before `commit`.
use serde::{Deserialize, Serialize};

/// A caller-provided stable non-secret identifier, never a token hash.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "[u8; 16]")]
pub struct OpaqueId([u8; 16]);
impl OpaqueId {
    pub fn new(bytes: [u8; 16]) -> Result<Self, PolicyError> {
        if bytes == [0; 16] {
            Err(PolicyError::MissingIdentity)
        } else {
            Ok(Self(bytes))
        }
    }
}
impl TryFrom<[u8; 16]> for OpaqueId {
    type Error = PolicyError;
    fn try_from(value: [u8; 16]) -> Result<Self, Self::Error> {
        Self::new(value)
    }
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Route {
    Direct,
    Proxy,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub enum Contract {
    Unsupported,
    /// A trusted adapter assertion, not evidence that production was verified.
    VerifiedCompletedFileSizeV1 {
        server_dedupe_verified: bool,
    },
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Fence {
    pub task: OpaqueId,
    pub generation: u64,
    pub account_epoch: u64,
    pub owner_epoch: u64,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Admission {
    pub route: Route,
    pub fence: Fence,
    pub account: Option<OpaqueId>,
    pub publication: OpaqueId,
    pub idempotency_key: OpaqueId,
    pub original_size: u64,
    pub contract: Contract,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum FileState {
    Pending,
    Published,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum BillingState {
    Ineligible,
    AwaitingCompletion,
    IntentPending,
    Sending,
    AckPending,
    Settled,
    Rejected,
    Uncertain,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum Control {
    Running,
    Paused,
    Cancelled,
    Stopping,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub enum Reply {
    Http {
        status: u16,
        business_success: Option<bool>,
        /// Only true with independently verified contract proof of no charge.
        /// Never infer this flag from HTTP status or `success: false` alone.
        verified_no_charge: bool,
    },
    Timeout,
    LostAck,
    Unknown,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Event {
    pub fence: Fence,
    pub kind: EventKind,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub enum EventKind {
    Published {
        publication: OpaqueId,
        completed_size: u64,
        network_bytes: u64,
    },
    IntentPersisted {
        intent: OpaqueId,
        revision: u64,
    },
    SettlementReply {
        intent: OpaqueId,
        reply: Reply,
    },
    AckPersisted {
        intent: OpaqueId,
        revision: u64,
    },
    WorkerStarted {
        worker: OpaqueId,
    },
    WorkerStopped {
        worker: OpaqueId,
    },
    PauseRequested,
    CancelRequested,
    StopRequested,
    SidecarStopped,
    PersistenceFailed,
    StartupRecovered,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub enum Effect {
    PersistIntent {
        fence: Fence,
        account: OpaqueId,
        intent: OpaqueId,
        publication: OpaqueId,
        bytes: u64,
        revision: u64,
    },
    SendConsume {
        fence: Fence,
        account: OpaqueId,
        intent: OpaqueId,
        bytes: u64,
    },
    PersistAck {
        fence: Fence,
        intent: OpaqueId,
        revision: u64,
    },
    RequireReview {
        fence: Fence,
    },
    CancelWorker {
        fence: Fence,
        worker: OpaqueId,
    },
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PolicyError {
    MissingIdentity,
    UnsupportedContract,
    InvalidCompletion,
    DurableReceiptMismatch,
    Conflict,
    RevisionOverflow,
}
impl std::fmt::Display for PolicyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}
impl std::error::Error for PolicyError {}

/// Immutable identity/amount bindings. No arbitrary JSON or secret strings.
/// Deliberately not Deserialize: arbitrary persisted state is not trusted recovery.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct State {
    admission: Admission,
    revision: u64,
    file: FileState,
    billing: BillingState,
    control: Control,
    worker: Option<OpaqueId>,
    sidecar_stopped: bool,
    frozen: bool,
    network_bytes: u64,
    intent_revision: Option<u64>,
    ack_revision: Option<u64>,
}
impl State {
    pub fn admit(admission: Admission) -> Result<Self, PolicyError> {
        if admission.route == Route::Proxy {
            if admission.account.is_none() {
                return Err(PolicyError::MissingIdentity);
            }
            if admission.contract == Contract::Unsupported {
                return Err(PolicyError::UnsupportedContract);
            }
        }
        let billing = if admission.route == Route::Direct {
            BillingState::Ineligible
        } else {
            BillingState::AwaitingCompletion
        };
        Ok(Self {
            admission,
            revision: 0,
            file: FileState::Pending,
            billing,
            control: Control::Running,
            worker: None,
            sidecar_stopped: false,
            frozen: false,
            network_bytes: 0,
            intent_revision: None,
            ack_revision: None,
        })
    }
    pub fn fence(&self) -> Fence {
        self.admission.fence
    }
    pub fn revision(&self) -> u64 {
        self.revision
    }
    pub fn file(&self) -> FileState {
        self.file
    }
    pub fn billing(&self) -> BillingState {
        self.billing
    }
    pub fn network_bytes(&self) -> u64 {
        self.network_bytes
    }
    pub fn has_inflight_io(&self) -> bool {
        self.worker.is_some()
    }
    pub fn admission_open(&self) -> bool {
        !self.frozen
            && self.control == Control::Running
            && !self.sidecar_stopped
            && self.file == FileState::Pending
    }
    /// Even a verified dedupe flag does not prove distributed exactly-once.
    pub fn exactly_once_guaranteed(&self) -> bool {
        false
    }
    pub fn reduce(&self, event: Event) -> Result<Transaction, PolicyError> {
        let mut next = self.clone();
        let mut effects = Vec::new();
        if event.fence == self.fence() {
            next.apply(event.kind, &mut effects)?;
        }
        if next != *self {
            next.revision = self
                .revision
                .checked_add(1)
                .ok_or(PolicyError::RevisionOverflow)?;
        }
        Ok(Transaction {
            base: self.clone(),
            candidate: next,
            effects,
        })
    }
    fn apply(&mut self, kind: EventKind, effects: &mut Vec<Effect>) -> Result<(), PolicyError> {
        let fence = self.fence();
        let intent = self.admission.idempotency_key;
        let proxy = self.admission.route == Route::Proxy;
        match kind {
            EventKind::Published {
                publication,
                completed_size,
                network_bytes,
            } => {
                if publication != self.admission.publication
                    || completed_size != self.admission.original_size
                {
                    return Err(PolicyError::InvalidCompletion);
                }
                if self.file == FileState::Published {
                    return Ok(());
                }
                self.file = FileState::Published;
                self.network_bytes = network_bytes;
                if proxy && self.billing == BillingState::AwaitingCompletion && !self.frozen {
                    self.billing = BillingState::IntentPending;
                    let revision = self
                        .revision
                        .checked_add(1)
                        .ok_or(PolicyError::RevisionOverflow)?;
                    self.intent_revision = Some(revision);
                    effects.push(Effect::PersistIntent {
                        fence,
                        account: self.admission.account.ok_or(PolicyError::MissingIdentity)?,
                        intent,
                        publication,
                        bytes: self.admission.original_size,
                        revision,
                    });
                }
            }
            EventKind::IntentPersisted {
                intent: key,
                revision,
            } if key == intent
                && self.intent_revision == Some(revision)
                && self.billing == BillingState::IntentPending
                && !self.frozen =>
            {
                self.billing = BillingState::Sending;
                effects.push(Effect::SendConsume {
                    fence,
                    account: self.admission.account.ok_or(PolicyError::MissingIdentity)?,
                    intent,
                    bytes: self.admission.original_size,
                });
            }
            EventKind::SettlementReply { intent: key, reply }
                if key == intent && self.billing == BillingState::Sending =>
            {
                match reply {
                    Reply::Http {
                        status: 200..=299,
                        business_success: Some(true),
                        verified_no_charge: false,
                    } => {
                        self.billing = BillingState::AckPending;
                        let revision = self
                            .revision
                            .checked_add(1)
                            .ok_or(PolicyError::RevisionOverflow)?;
                        self.ack_revision = Some(revision);
                        effects.push(Effect::PersistAck {
                            fence,
                            intent,
                            revision,
                        });
                    }
                    Reply::Http {
                        business_success: Some(false),
                        verified_no_charge: true,
                        ..
                    } => {
                        self.billing = BillingState::Rejected;
                        self.frozen = true;
                        effects.push(Effect::RequireReview { fence });
                    }
                    _ => self.uncertain(effects),
                }
            }
            EventKind::AckPersisted {
                intent: key,
                revision,
            } if key == intent
                && self.ack_revision == Some(revision)
                && self.billing == BillingState::AckPending =>
            {
                self.billing = BillingState::Settled
            }
            EventKind::WorkerStarted { worker }
                if proxy && self.admission_open() && self.worker.is_none() =>
            {
                self.worker = Some(worker)
            }
            EventKind::WorkerStopped { worker } if self.worker == Some(worker) => {
                self.worker = None
            }
            EventKind::PauseRequested | EventKind::CancelRequested | EventKind::StopRequested => {
                self.control = match kind {
                    EventKind::PauseRequested => Control::Paused,
                    EventKind::CancelRequested => Control::Cancelled,
                    _ => Control::Stopping,
                };
                if proxy {
                    if let Some(worker) = self.worker {
                        effects.push(Effect::CancelWorker { fence, worker });
                    }
                }
            }
            EventKind::SidecarStopped => {
                self.sidecar_stopped = true;
                self.frozen = true;
            }
            EventKind::PersistenceFailed | EventKind::StartupRecovered => {
                self.frozen = true;
                self.control = Control::Paused;
                if proxy {
                    if matches!(
                        self.billing,
                        BillingState::Sending | BillingState::AckPending
                    ) {
                        self.uncertain(effects);
                    } else {
                        effects.push(Effect::RequireReview { fence });
                    }
                }
            }
            _ => {}
        }
        Ok(())
    }
    fn uncertain(&mut self, effects: &mut Vec<Effect>) {
        self.billing = BillingState::Uncertain;
        self.frozen = true;
        effects.push(Effect::RequireReview {
            fence: self.fence(),
        });
    }
}

/// Linear, non-Clone candidate. Nothing executes during reduce or commit.
#[derive(Debug)]
pub struct Transaction {
    base: State,
    candidate: State,
    effects: Vec<Effect>,
}
/// Caller attestation, NOT cryptographic proof or an actual storage transaction.
#[derive(Debug)]
pub struct DurableReceipt {
    pub revision: u64,
    candidate: State,
}
impl Transaction {
    /// Persist this exact candidate under a single-writer full-state/revision CAS.
    pub fn candidate(&self) -> &State {
        &self.candidate
    }
    /// Construct only after durable commit succeeded. Synthetic tests use this as a mock.
    pub fn required_receipt(&self) -> DurableReceipt {
        DurableReceipt {
            revision: self.candidate.revision,
            candidate: self.candidate.clone(),
        }
    }
    /// Releases an inert, one-shot effect plan after caller persistence attestation.
    pub fn commit(
        self,
        current: &mut State,
        receipt: DurableReceipt,
    ) -> Result<Vec<Effect>, PolicyError> {
        if receipt.revision != self.candidate.revision || receipt.candidate != self.candidate {
            return Err(PolicyError::DurableReceiptMismatch);
        }
        if *current != self.base {
            return Err(PolicyError::Conflict);
        }
        *current = self.candidate;
        Ok(self.effects)
    }
}
