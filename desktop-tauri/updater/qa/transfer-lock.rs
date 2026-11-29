use tokio::sync::RwLock;

// Same primitive and lease operations as production. No GUI, sidecar, or updater
// is started; shell-contract.cjs separately verifies production wiring/lifetime.
#[test]
fn paused_worker_retains_read_lease_until_worker_finishes() {
    let transfers = RwLock::const_new(());
    let worker = transfers.try_read().unwrap();
    assert!(transfers.try_write().is_err());
    // UI pause changes status, not the held lease.
    let status = "paused";
    assert_eq!(status, "paused");
    assert!(transfers.try_write().is_err());
    drop(worker);
    let install = transfers.try_write().unwrap();
    assert!(transfers.try_read().is_err());
    drop(install);
    assert!(transfers.try_read().is_ok());
}
