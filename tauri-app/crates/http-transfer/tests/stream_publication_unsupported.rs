#![cfg(all(not(unix), feature = "stream-publication-unix"))]
use http_transfer::{publication::*, *};
#[tokio::test]
async fn new_entry_rejects_before_path_or_network_access() {
    let dir = tempfile::tempdir().unwrap();
    let request = DownloadRequest {
        url: "not even a URL".into(),
        destination: dir.path().join("missing").join("file"),
        size: None,
        md5: None,
    };
    let context = PublicationContext {
        binding: PublicationBinding {
            store_uuid: String::new(),
            task_uuid: String::new(),
            publication_uuid: String::new(),
            origin_generation: 0,
            metadata_digest: String::new(),
        },
        destination: request.destination.clone(),
        source_identity: String::new(),
        expected_size: None,
        expected_md5: None,
        parent_identity: FileIdentity::UnixV1 {
            device: 0,
            inode: 0,
        },
    };
    let result = Downloader::new(NetworkRoute::Direct)
        .unwrap()
        .download_with_publication(&request, &context, &CancellationToken::new(), |_| {
            panic!("progress on unsupported platform")
        })
        .await;
    assert!(matches!(
        result,
        Err(PublicationDownloadError::Publication(
            PublicationError::UnsupportedIdentity
        ))
    ));
    let receipt = PublishedReceipt {
        schema: 99,
        context: context.clone(),
        bytes: 0,
        observed_total: None,
        md5_verified: false,
        content_sha256: String::new(),
        anchor_identity: context.parent_identity.clone(),
        stream_cleanup: None,
    };
    assert!(matches!(
        ack_stream_publication(
            &context,
            &CommittedPublicationAck {
                receipt,
                committed_revision: 0,
            }
        )
        .await,
        Err(PublicationError::UnsupportedIdentity)
    ));
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 0);
}
