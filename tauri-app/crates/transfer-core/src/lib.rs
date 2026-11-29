//! Pro 3.0.0 transport-independent scheduling core. No HTTP, filesystem I/O,
//! billing, runtime spawning, or automatic recovery is performed by this crate.
//!
//! The host uses [`global_scheduler`] for every batch, locks only around short
//! state transitions, and runs I/O outside the lock. [`Scheduler::dispatch`]
//! reserves slots and returns work. Workers poll [`Scheduler::worker_control`],
//! report actual received byte deltas, and call [`Scheduler::worker_finished`]
//! only after all child I/O and cleanup have stopped (including spawn failure).
//! Neither cancellation nor a pause request releases a running slot early.
//! A lease also fences attempts after pause/resume within one generation.
//!
//! Snapshots are owned per-file metadata, not a disk persistence format. The
//! host must persist history separately; received bytes are network accounting,
//! not validated on-disk coverage and not a resume offset. Completion is never
//! inferred from size. [`WorkerOutcome::Published`] asserts successful irreversible
//! final-file publication after the worker's integrity checks and cleanup; it wins
//! late pause/cancel requests. [`WorkerOutcome::Completed`] retains cancellable
//! completion semantics and must not be used to acknowledge a committed file.

mod scheduler;
pub use scheduler::*;
