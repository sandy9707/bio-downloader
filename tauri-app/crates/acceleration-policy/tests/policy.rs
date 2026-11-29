use acceleration_policy::*;

fn id(n: u8) -> OpaqueId {
    OpaqueId::new([n; 16]).unwrap()
}
fn input(route: Route) -> Admission {
    Admission {
        route,
        fence: Fence {
            task: id(1),
            generation: 1,
            account_epoch: 2,
            owner_epoch: 3,
        },
        account: Some(id(2)),
        publication: id(3),
        idempotency_key: id(4),
        original_size: 100,
        contract: Contract::VerifiedCompletedFileSizeV1 {
            server_dedupe_verified: false,
        },
    }
}
fn event(s: &State, kind: EventKind) -> Event {
    Event {
        fence: s.fence(),
        kind,
    }
}
fn step(s: &mut State, kind: EventKind) -> Vec<Effect> {
    let tx = s.reduce(event(s, kind)).unwrap();
    let receipt = tx.required_receipt();
    tx.commit(s, receipt).unwrap()
}
fn published(s: &mut State) -> Vec<Effect> {
    step(
        s,
        EventKind::Published {
            publication: id(3),
            completed_size: 100,
            network_bytes: 900,
        },
    )
}
fn sending() -> State {
    let mut s = State::admit(input(Route::Proxy)).unwrap();
    published(&mut s);
    let revision = s.revision();
    let effects = step(
        &mut s,
        EventKind::IntentPersisted {
            intent: id(4),
            revision,
        },
    );
    assert!(matches!(
        effects.as_slice(),
        [Effect::SendConsume { bytes: 100, .. }]
    ));
    s
}

#[test]
fn direct_never_plans_billing_or_network() {
    let mut a = input(Route::Direct);
    a.account = None;
    a.contract = Contract::Unsupported;
    let mut s = State::admit(a).unwrap();
    assert!(published(&mut s).is_empty());
    assert!(step(&mut s, EventKind::StopRequested).is_empty());
    assert_eq!(s.billing(), BillingState::Ineligible);
}
#[test]
fn admission_requires_identity_and_verified_contract() {
    let mut a = input(Route::Proxy);
    a.account = None;
    assert_eq!(State::admit(a).unwrap_err(), PolicyError::MissingIdentity);
    let mut a = input(Route::Proxy);
    a.contract = Contract::Unsupported;
    assert_eq!(
        State::admit(a).unwrap_err(),
        PolicyError::UnsupportedContract
    );
    assert!(!State::admit(input(Route::Proxy))
        .unwrap()
        .exactly_once_guaranteed());
}
#[test]
fn candidate_isolation_and_durable_cas_gate() {
    let mut s = State::admit(input(Route::Proxy)).unwrap();
    let tx = s
        .reduce(event(
            &s,
            EventKind::Published {
                publication: id(3),
                completed_size: 100,
                network_bytes: 999,
            },
        ))
        .unwrap();
    assert_eq!(s.file(), FileState::Pending);
    let mut wrong = tx.required_receipt();
    wrong.revision += 1;
    assert_eq!(
        tx.commit(&mut s, wrong).unwrap_err(),
        PolicyError::DurableReceiptMismatch
    );
    assert_eq!(s.file(), FileState::Pending);
    let tx = s.reduce(event(&s, EventKind::PauseRequested)).unwrap();
    let receipt = tx.required_receipt();
    step(&mut s, EventKind::CancelRequested);
    assert_eq!(
        tx.commit(&mut s, receipt).unwrap_err(),
        PolicyError::Conflict
    );
}
#[test]
fn publication_is_required_and_amount_is_not_network_sum() {
    let mut s = State::admit(input(Route::Proxy)).unwrap();
    assert!(step(
        &mut s,
        EventKind::IntentPersisted {
            intent: id(4),
            revision: 0
        }
    )
    .is_empty());
    assert_eq!(s.billing(), BillingState::AwaitingCompletion);
    let effects = published(&mut s);
    assert!(matches!(
        effects.as_slice(),
        [Effect::PersistIntent { bytes: 100, .. }]
    ));
    assert!(published(&mut s).is_empty());
    assert_eq!(s.network_bytes(), 900);
    assert_eq!(s.file(), FileState::Published);
}
#[test]
fn send_once_then_two_phase_ack() {
    let mut s = sending();
    let revision = s.revision();
    assert!(step(
        &mut s,
        EventKind::IntentPersisted {
            intent: id(4),
            revision
        }
    )
    .is_empty());
    let effects = step(
        &mut s,
        EventKind::SettlementReply {
            intent: id(4),
            reply: Reply::Http {
                status: 200,
                business_success: Some(true),
                verified_no_charge: false,
            },
        },
    );
    assert!(matches!(effects.as_slice(), [Effect::PersistAck { .. }]));
    assert_eq!(s.billing(), BillingState::AckPending);
    let revision = s.revision();
    step(
        &mut s,
        EventKind::AckPersisted {
            intent: id(4),
            revision,
        },
    );
    assert_eq!(s.billing(), BillingState::Settled);
    assert!(published(&mut s).is_empty());
}
#[test]
fn non_success_is_not_settled_or_replayed() {
    for reply in [
        Reply::Http {
            status: 200,
            business_success: Some(false),
            verified_no_charge: false,
        },
        Reply::Http {
            status: 401,
            business_success: Some(true),
            verified_no_charge: false,
        },
        Reply::Http {
            status: 500,
            business_success: Some(true),
            verified_no_charge: false,
        },
        Reply::Http {
            status: 200,
            business_success: None,
            verified_no_charge: false,
        },
        Reply::Timeout,
        Reply::LostAck,
        Reply::Unknown,
    ] {
        let mut s = sending();
        step(
            &mut s,
            EventKind::SettlementReply {
                intent: id(4),
                reply,
            },
        );
        assert_eq!(s.billing(), BillingState::Uncertain);
        assert!(!s.admission_open());
        assert_eq!(s.file(), FileState::Published);
        assert!(published(&mut s).is_empty());
    }
}
#[test]
fn only_contract_proven_no_charge_is_rejected() {
    let mut s = sending();
    step(
        &mut s,
        EventKind::SettlementReply {
            intent: id(4),
            reply: Reply::Http {
                status: 400,
                business_success: Some(false),
                verified_no_charge: true,
            },
        },
    );
    assert_eq!(s.billing(), BillingState::Rejected);
    assert!(published(&mut s).is_empty());
}
#[test]
fn recovery_and_failed_ack_preserve_uncertain() {
    for ack in [false, true] {
        let mut s = sending();
        if ack {
            step(
                &mut s,
                EventKind::SettlementReply {
                    intent: id(4),
                    reply: Reply::Http {
                        status: 204,
                        business_success: Some(true),
                        verified_no_charge: false,
                    },
                },
            );
        }
        step(&mut s, EventKind::StartupRecovered);
        assert_eq!(s.billing(), BillingState::Uncertain);
        assert!(step(
            &mut s,
            EventKind::IntentPersisted {
                intent: id(4),
                revision: 0
            }
        )
        .is_empty());
    }
    let mut s = sending();
    step(&mut s, EventKind::PersistenceFailed);
    assert_eq!(s.billing(), BillingState::Uncertain);
}
#[test]
fn stale_fences_and_intent_callbacks_are_ignored() {
    let s = sending();
    for field in 0..4 {
        let mut e = event(&s, EventKind::PersistenceFailed);
        match field {
            0 => e.fence.task = id(9),
            1 => e.fence.generation += 1,
            2 => e.fence.account_epoch += 1,
            _ => e.fence.owner_epoch += 1,
        }
        let mut copy = s.clone();
        let tx = copy.reduce(e).unwrap();
        let r = tx.required_receipt();
        assert!(tx.commit(&mut copy, r).unwrap().is_empty());
        assert_eq!(copy, s);
    }
    let mut copy = s.clone();
    assert!(step(
        &mut copy,
        EventKind::SettlementReply {
            intent: id(9),
            reply: Reply::LostAck
        }
    )
    .is_empty());
    assert_eq!(copy, s);
}
#[test]
fn pause_cancel_stop_do_not_drop_worker_ownership() {
    for control in [
        EventKind::PauseRequested,
        EventKind::CancelRequested,
        EventKind::StopRequested,
    ] {
        let mut s = State::admit(input(Route::Proxy)).unwrap();
        step(&mut s, EventKind::WorkerStarted { worker: id(5) });
        let effects = step(&mut s, control);
        assert!(matches!(effects.as_slice(), [Effect::CancelWorker { .. }]));
        assert!(s.has_inflight_io());
        step(&mut s, EventKind::SidecarStopped);
        assert!(s.has_inflight_io());
        step(&mut s, EventKind::WorkerStopped { worker: id(9) });
        assert!(s.has_inflight_io());
        step(&mut s, EventKind::WorkerStopped { worker: id(5) });
        assert!(!s.has_inflight_io());
    }
}
#[test]
fn invalid_publication_and_size_are_rejected_without_mutation() {
    let s = State::admit(input(Route::Proxy)).unwrap();
    for (publication, completed_size) in [(id(8), 100), (id(3), 99)] {
        assert_eq!(
            s.reduce(event(
                &s,
                EventKind::Published {
                    publication,
                    completed_size,
                    network_bytes: 100
                }
            ))
            .unwrap_err(),
            PolicyError::InvalidCompletion
        );
    }
    assert_eq!(s.file(), FileState::Pending);
}
#[test]
fn typed_json_rejects_secret_structures_and_has_no_secret_payload_slots() {
    let a = input(Route::Proxy);
    let mut value = serde_json::to_value(a).unwrap();
    value["secrets"] = serde_json::json!({"authorization":"synthetic"});
    assert!(serde_json::from_value::<Admission>(value).is_err());
    let json = serde_json::to_string(&sending()).unwrap();
    for key in ["token", "authorization", "cookie", "secret", "url"] {
        assert!(!json.contains(key));
    }
    assert!(OpaqueId::new([0; 16]).is_err());
    let mut value = serde_json::to_value(input(Route::Proxy)).unwrap();
    value["fence"]["secrets"] = serde_json::json!({"cookie": "synthetic"});
    assert!(serde_json::from_value::<Admission>(value).is_err());
}

#[test]
fn direct_remains_ineligible_for_every_callback() {
    let mut s = State::admit(input(Route::Direct)).unwrap();
    for kind in [
        EventKind::WorkerStarted { worker: id(5) },
        EventKind::PauseRequested,
        EventKind::CancelRequested,
        EventKind::StopRequested,
        EventKind::SidecarStopped,
        EventKind::PersistenceFailed,
        EventKind::StartupRecovered,
        EventKind::Published {
            publication: id(3),
            completed_size: 100,
            network_bytes: 999,
        },
        EventKind::IntentPersisted {
            intent: id(4),
            revision: 1,
        },
        EventKind::SettlementReply {
            intent: id(4),
            reply: Reply::Unknown,
        },
        EventKind::AckPersisted {
            intent: id(4),
            revision: 1,
        },
    ] {
        assert!(step(&mut s, kind).is_empty());
    }
    assert_eq!(s.billing(), BillingState::Ineligible);
}

#[test]
fn failed_ack_freezes_and_late_success_cannot_repair_ledger() {
    let mut s = sending();
    let success = EventKind::SettlementReply {
        intent: id(4),
        reply: Reply::Http {
            status: 200,
            business_success: Some(true),
            verified_no_charge: false,
        },
    };
    step(&mut s, success);
    let ack_revision = s.revision();
    step(&mut s, EventKind::PersistenceFailed);
    assert_eq!(s.billing(), BillingState::Uncertain);
    assert!(step(
        &mut s,
        EventKind::AckPersisted {
            intent: id(4),
            revision: ack_revision
        }
    )
    .is_empty());
    assert!(step(&mut s, success).is_empty());
    assert_eq!(s.billing(), BillingState::Uncertain);
}

#[test]
fn worker_control_does_not_invalidate_prior_intent_receipt() {
    let mut s = State::admit(input(Route::Proxy)).unwrap();
    step(&mut s, EventKind::WorkerStarted { worker: id(5) });
    published(&mut s);
    let revision = s.revision();
    step(&mut s, EventKind::PauseRequested);
    step(&mut s, EventKind::WorkerStopped { worker: id(5) });
    let effects = step(
        &mut s,
        EventKind::IntentPersisted {
            intent: id(4),
            revision,
        },
    );
    assert!(matches!(
        effects.as_slice(),
        [Effect::SendConsume { bytes: 100, .. }]
    ));
    let value = serde_json::to_value(effects).unwrap();
    for key in ["token", "authorization", "cookie", "secret", "url"] {
        assert!(!value.to_string().contains(key));
    }
}
