//! Private, lossless wire boundary; not evidence of filesystem ownership or a CAS.
// B2a has no worker/ACK caller. These pure converters are reserved for B2b.
#![allow(dead_code)]
use http_transfer::publication as h;
use task_store::publication as s;
type Result<T> = std::result::Result<T, &'static str>;
fn identity(i: &h::FileIdentity) -> Result<s::StoredFileIdentity> {
    match i {
        h::FileIdentity::UnixV1 { device, inode } => Ok(s::StoredFileIdentity::UnixV1 {
            device: *device,
            inode: *inode,
        }),
        _ => Err("unsupported identity"),
    }
}
fn http_identity(i: &s::StoredFileIdentity) -> Result<h::FileIdentity> {
    match i {
        s::StoredFileIdentity::UnixV1 { device, inode } => Ok(h::FileIdentity::UnixV1 {
            device: *device,
            inode: *inode,
        }),
        _ => Err("unsupported identity"),
    }
}
fn hex(v: &str, n: usize) -> bool {
    v.len() == n
        && v.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn valid_uuid(v: &str) -> bool {
    uuid::Uuid::parse_str(v).is_ok_and(|u| {
        u.get_version_num() == 4
            && u.get_variant() == uuid::Variant::RFC4122
            && u.hyphenated().to_string() == v
    })
}
pub(crate) fn context(c: &h::PublicationContext) -> Result<s::StoredPublicationContext> {
    let b = &c.binding;
    if ![&b.store_uuid, &b.task_uuid, &b.publication_uuid]
        .into_iter()
        .all(|s| valid_uuid(s))
        || b.store_uuid == b.task_uuid
        || b.store_uuid == b.publication_uuid
        || b.task_uuid == b.publication_uuid
        || b.origin_generation > i64::MAX as u64
        || !hex(&b.metadata_digest, 64)
        || !hex(&c.source_identity, 64)
        || c.expected_md5.as_ref().is_some_and(|m| !hex(m, 32))
        || c.expected_size.is_some_and(|n| n > i64::MAX as u64)
    {
        return Err("noncanonical context");
    }
    let path = c.destination.to_str().ok_or("nonutf8 destination")?;
    if !path.starts_with('/')
        || path.len() > 16384
        || path.chars().any(char::is_control)
        || path.split('/').any(|p| p == "." || p == "..")
        || c.destination.file_name().is_none()
    {
        return Err("noncanonical destination");
    }
    Ok(s::StoredPublicationContext {
        binding: s::StoredPublicationBinding {
            store_uuid: b.store_uuid.clone(),
            task_uuid: b.task_uuid.clone(),
            publication_uuid: b.publication_uuid.clone(),
            origin_generation: b.origin_generation,
            metadata_digest: b.metadata_digest.clone(),
        },
        destination: c.destination.clone(),
        source_identity: c.source_identity.clone(),
        expected_size: c.expected_size,
        expected_md5: c.expected_md5.clone(),
        parent_identity: identity(&c.parent_identity)?,
    })
}
pub(crate) fn http_context(c: &s::StoredPublicationContext) -> Result<h::PublicationContext> {
    let b = &c.binding;
    let result = h::PublicationContext {
        binding: h::PublicationBinding {
            store_uuid: b.store_uuid.clone(),
            task_uuid: b.task_uuid.clone(),
            publication_uuid: b.publication_uuid.clone(),
            origin_generation: b.origin_generation,
            metadata_digest: b.metadata_digest.clone(),
        },
        destination: c.destination.clone(),
        source_identity: c.source_identity.clone(),
        expected_size: c.expected_size,
        expected_md5: c.expected_md5.clone(),
        parent_identity: http_identity(&c.parent_identity)?,
    };
    context(&result)?;
    Ok(result)
}
pub(crate) fn to_store(r: &h::PublishedReceipt) -> Result<s::StoredStreamReceipt> {
    let p = r.stream_cleanup.as_ref().ok_or("missing stream proof")?;
    if r.schema != 2 || p.version != 1 {
        return Err("unsupported receipt");
    }
    if !hex(&r.content_sha256, 64)
        || !hex(&p.journal_sha256, 64)
        || !(1..=65536).contains(&p.journal_len)
        || r.bytes > i64::MAX as u64
        || r.observed_total.is_some_and(|n| n != r.bytes)
        || r.context.expected_size.is_some_and(|n| n != r.bytes)
        || r.md5_verified != r.context.expected_md5.is_some()
    {
        return Err("invalid receipt fields");
    }
    let h::FileIdentity::UnixV1 { device, .. } = r.context.parent_identity else {
        return Err("unsupported identity");
    };
    for i in [
        &r.anchor_identity,
        &p.part_identity,
        &p.journal_identity,
        &p.receipt_identity,
    ] {
        if !matches!(i, h::FileIdentity::UnixV1 { device: d, .. } if *d == device)
            || i == &r.context.parent_identity
        {
            return Err("invalid identity");
        }
    }
    if p.part_identity != r.anchor_identity
        || p.journal_identity == p.part_identity
        || p.receipt_identity == p.part_identity
        || p.receipt_identity == p.journal_identity
    {
        return Err("aliased proof");
    }
    Ok(s::StoredStreamReceipt {
        schema: r.schema,
        context: context(&r.context)?,
        bytes: r.bytes,
        observed_total: r.observed_total,
        md5_verified: r.md5_verified,
        content_sha256: r.content_sha256.clone(),
        anchor_identity: identity(&r.anchor_identity)?,
        stream_cleanup: s::StoredStreamCleanupProof {
            version: p.version,
            part_identity: identity(&p.part_identity)?,
            journal_identity: identity(&p.journal_identity)?,
            journal_len: p.journal_len,
            journal_sha256: p.journal_sha256.clone(),
            receipt_identity: identity(&p.receipt_identity)?,
        },
    })
}
pub(crate) fn to_http(r: &s::StoredStreamReceipt) -> Result<h::PublishedReceipt> {
    let p = &r.stream_cleanup;
    let result = h::PublishedReceipt {
        schema: r.schema,
        context: http_context(&r.context)?,
        bytes: r.bytes,
        observed_total: r.observed_total,
        md5_verified: r.md5_verified,
        content_sha256: r.content_sha256.clone(),
        anchor_identity: http_identity(&r.anchor_identity)?,
        stream_cleanup: Some(h::StreamCleanupProof {
            version: p.version,
            part_identity: http_identity(&p.part_identity)?,
            journal_identity: http_identity(&p.journal_identity)?,
            journal_len: p.journal_len,
            journal_sha256: p.journal_sha256.clone(),
            receipt_identity: http_identity(&p.receipt_identity)?,
        }),
    };
    to_store(&result)?;
    Ok(result)
}
/// The snapshot must be freshly read from the owned store, never caller JSON.
/// This is a ledger gate; the HTTP ACK still performs the real filesystem checks.
pub(crate) fn committed_ack(
    snapshot: &s::PublicationSnapshot,
    task_id: &str,
    expected: &h::PublicationContext,
    committed_revision: u64,
) -> Result<h::CommittedPublicationAck> {
    let row = snapshot
        .publications
        .iter()
        .find(|p| p.task_id == task_id)
        .ok_or("missing ledger")?;
    let c = row.committed.as_ref().ok_or("uncommitted ledger")?;
    if snapshot.store_uuid != expected.binding.store_uuid
        || row.context != context(expected)?
        || c.receipt.context != row.context
        || committed_revision == 0
        || c.committed_revision != committed_revision
        || committed_revision > snapshot.revision
    {
        return Err("committed tuple differs");
    }
    Ok(h::CommittedPublicationAck {
        receipt: to_http(&c.receipt)?,
        committed_revision,
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    const GOLDEN: &str =
        include_str!("../../crates/task-store/tests/fixtures/stream-receipt-v2.json");
    #[test]
    fn shared_golden_roundtrip() {
        let h: http_transfer::publication::PublishedReceipt = serde_json::from_str(GOLDEN).unwrap();
        let s = to_store(&h).unwrap();
        assert_eq!(
            serde_json::to_value(&s).unwrap(),
            serde_json::from_str::<serde_json::Value>(GOLDEN).unwrap()
        );
        assert_eq!(to_http(&s).unwrap(), h);
        assert_eq!(
            s::metadata_digest_v1("golden-task", &s.context, &task_store::NetworkMode::Direct)
                .unwrap(),
            s.context.binding.metadata_digest
        );
    }
    #[test]
    fn canonical_types_and_options_are_not_normalized() {
        let h: h::PublishedReceipt = serde_json::from_str(GOLDEN).unwrap();
        let mut zero = h.clone();
        zero.bytes = 0;
        zero.observed_total = None;
        zero.context.expected_size = None;
        zero.context.expected_md5 = None;
        zero.md5_verified = false;
        let none = to_store(&zero).unwrap();
        assert_eq!(to_http(&none).unwrap(), zero);
        zero.observed_total = Some(0);
        zero.context.expected_size = Some(0);
        let some = to_store(&zero).unwrap();
        assert_ne!(some, none);
        assert_eq!(to_http(&some).unwrap(), zero);
        for pointer in [
            "/context/parent_identity",
            "/anchor_identity",
            "/stream_cleanup/part_identity",
            "/stream_cleanup/journal_identity",
            "/stream_cleanup/receipt_identity",
        ] {
            let mut j = serde_json::to_value(&h).unwrap();
            *j.pointer_mut(pointer).unwrap() = serde_json::json!({"kind":"WindowsV1","volume_serial":1,"file_id":[0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]});
            let bad: h::PublishedReceipt = serde_json::from_value(j.clone()).unwrap();
            assert!(to_store(&bad).is_err());
            let bad: s::StoredStreamReceipt = serde_json::from_value(j).unwrap();
            assert!(to_http(&bad).is_err());
        }
        for (pointer, value) in [
            (
                "/context/binding/store_uuid",
                serde_json::json!("11111111-1111-1111-8111-111111111111"),
            ),
            (
                "/context/binding/task_uuid",
                serde_json::json!("22222222-2222-4222-C222-222222222222"),
            ),
            (
                "/context/source_identity",
                serde_json::json!("B".repeat(64)),
            ),
            (
                "/context/destination",
                serde_json::json!("/synthetic/../file"),
            ),
            ("/context/expected_md5", serde_json::json!("E".repeat(32))),
            ("/content_sha256", serde_json::json!("A".repeat(64))),
            ("/stream_cleanup/journal_len", serde_json::json!(0)),
        ] {
            let mut j = serde_json::to_value(&h).unwrap();
            *j.pointer_mut(pointer).unwrap() = value;
            assert!(to_store(&serde_json::from_value(j.clone()).unwrap()).is_err());
            assert!(to_http(&serde_json::from_value(j).unwrap()).is_err());
        }
        for value in [
            serde_json::json!(-1),
            serde_json::json!(1.5),
            serde_json::json!("6"),
            serde_json::Value::Null,
        ] {
            let mut j = serde_json::to_value(&h).unwrap();
            j["bytes"] = value;
            assert!(serde_json::from_value::<h::PublishedReceipt>(j.clone()).is_err());
            assert!(serde_json::from_value::<s::StoredStreamReceipt>(j).is_err());
        }
    }
    #[test]
    fn reject_helper_missing_proof_and_unknown_fields() {
        let h: http_transfer::publication::PublishedReceipt = serde_json::from_str(GOLDEN).unwrap();
        let mut bad = h.clone();
        bad.schema = 1;
        assert!(to_store(&bad).is_err());
        let mut bad = h.clone();
        bad.stream_cleanup = None;
        assert!(to_store(&bad).is_err());
        let mut bad = h.clone();
        bad.stream_cleanup.as_mut().unwrap().version = 2;
        assert!(to_store(&bad).is_err());
        for pointer in [
            "",
            "/context",
            "/context/binding",
            "/context/parent_identity",
            "/anchor_identity",
            "/stream_cleanup",
            "/stream_cleanup/part_identity",
            "/stream_cleanup/journal_identity",
            "/stream_cleanup/receipt_identity",
        ] {
            let mut json: serde_json::Value = serde_json::from_str(GOLDEN).unwrap();
            json.pointer_mut(pointer).unwrap()["unknown"] = true.into();
            assert!(
                serde_json::from_value::<http_transfer::publication::PublishedReceipt>(
                    json.clone()
                )
                .is_err()
            );
            assert!(serde_json::from_value::<s::StoredStreamReceipt>(json).is_err());
        }
    }
}
