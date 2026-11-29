#![cfg(unix)]
use http_transfer::{publication::*, *};
use std::io::Write;
#[test]
fn synthetic_schema2_cross_crate_golden_is_exact_and_strict() {
    // Serialization contract only: invented identities/digests do NOT prove ownership.
    let raw = include_str!("fixtures/stream-receipt-v2.json").trim_end();
    let r: PublishedReceipt = serde_json::from_str(raw).unwrap();
    assert_eq!(serde_json::to_string(&r).unwrap(), raw);
    assert_eq!(r.schema, 2);
    let proof = r.stream_cleanup.as_ref().unwrap();
    assert_eq!(proof.part_identity, r.anchor_identity);
    assert_ne!(proof.receipt_identity, r.anchor_identity);
    for place in ["root", "proof", "identity"] {
        let mut value: serde_json::Value = serde_json::from_str(raw).unwrap();
        match place {
            "root" => value["unknown"] = true.into(),
            "proof" => value["stream_cleanup"]["unknown"] = true.into(),
            _ => value["stream_cleanup"]["receipt_identity"]["unknown"] = true.into(),
        }
        assert!(serde_json::from_value::<PublishedReceipt>(value).is_err());
    }
}
async fn helper() -> (tempfile::TempDir, CommittedPublicationAck) {
    let d = tempfile::tempdir().unwrap();
    let c = PublicationContext::bind(
        PublicationBinding {
            store_uuid: "11111111-1111-4111-8111-111111111111".into(),
            task_uuid: "22222222-2222-4222-8222-222222222222".into(),
            publication_uuid: "33333333-3333-4333-8333-333333333333".into(),
            origin_generation: 1,
            metadata_digest: "a".repeat(64),
        },
        &DownloadRequest {
            url: "http://127.0.0.1:1/".into(),
            destination: d.path().join("file"),
            size: Some(6),
            md5: None,
        },
    )
    .await
    .unwrap();
    let mut w = OwnedPublication::create(c.clone()).unwrap();
    w.write_all(b"abcdef").unwrap();
    let receipt = w.prepare(Some(6)).unwrap();
    publish_prepared(&c, &CancellationToken::new())
        .await
        .unwrap();
    (
        d,
        CommittedPublicationAck {
            receipt,
            committed_revision: 1,
        },
    )
}
#[tokio::test]
async fn helper_json_bytes_keep_original_field_order_and_omit_none() {
    let (_d, ack) = helper().await;
    let r = &ack.receipt;
    let expected = format!("{{\"schema\":1,\"context\":{},\"bytes\":6,\"observed_total\":6,\"md5_verified\":false,\"content_sha256\":\"bef57ec7f53a6d40beb640a780a639c83bc29ac8a9816f1fc6c5c6dcd93c4721\",\"anchor_identity\":{}}}",serde_json::to_string(&r.context).unwrap(),serde_json::to_string(&r.anchor_identity).unwrap());
    assert_eq!(serde_json::to_vec(r).unwrap(), expected.as_bytes());
    assert!(r.stream_cleanup.is_none());
}
#[tokio::test]
async fn old_ack_zero_revision_schema2_and_stream_leftovers_fail_before_unlink() {
    for case in 0..4 {
        let (_d, mut ack) = helper().await;
        let c = ack.receipt.context.clone();
        match case {
            0 => ack.committed_revision = 0,
            1 => ack.receipt.schema = 2,
            n => {
                let (p, j) = sidecar_paths(&c.destination);
                std::fs::write(if n == 2 { p } else { j }, b"legacy").unwrap();
            }
        }
        let result = ack_publication(&ack).await;
        if case == 0 {
            assert!(matches!(result, Err(PublicationError::InvalidAck)));
        } else {
            assert!(matches!(result, Err(PublicationError::UnsupportedReceipt)));
        }
        assert!(c.anchor_path().exists() && c.receipt_path().exists());
        assert_eq!(std::fs::read(&c.destination).unwrap(), b"abcdef");
    }
}
