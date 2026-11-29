#![cfg(feature = "budgeted-range-reader")]
use http_transfer::{
    budgeted_range_reader::ReaderError, range_foundation::ByteRange,
    request_budget_http_adapter::ExperimentalSession, CancellationToken,
};
use std::{future::Future, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};
async fn bounded<F: Future>(f: F) -> F::Output {
    tokio::time::timeout(Duration::from_secs(8), f)
        .await
        .expect("fixture watchdog")
}
fn wire(status: u16, headers: &[u8], body: &[u8]) -> Vec<u8> {
    let mut v = format!("HTTP/1.1 {status} Synthetic\r\nConnection: close\r\n").into_bytes();
    v.extend_from_slice(headers);
    v.extend_from_slice(b"\r\n");
    v.extend_from_slice(body);
    v
}
fn probe() -> Vec<u8> {
    wire(
        206,
        b"Content-Range: bytes 0-0/3\r\nETag: \"v\"\r\nContent-Length: 1\r\n",
        b"a",
    )
}
async fn server(listener: TcpListener, responses: Vec<Vec<u8>>) -> Vec<Vec<u8>> {
    let mut requests = vec![];
    for response in responses {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut request = vec![];
        while !request.ends_with(b"\r\n\r\n") {
            request.push(socket.read_u8().await.unwrap());
            assert!(request.len() < 8192);
        }
        requests.push(request);
        // Rejection can close before this synthetic response is entirely delivered.
        let _ = socket.write_all(&response).await;
        let _ = socket.shutdown().await;
    }
    requests
}
fn contains(bytes: &[u8], part: &[u8]) -> bool {
    bytes.windows(part.len()).any(|v| v == part)
}
#[tokio::test]
async fn c1_c2_actual_targets_and_exact_headers() {
    bounded(async {
        for target in ["/a?q=a", "/b?q=a", "/a?q=b"] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!(
                "http://127.0.0.1:{}{target}",
                listener.local_addr().unwrap().port()
            );
            let session = ExperimentalSession::new(1, 1, 1).unwrap();
            let token = CancellationToken::new();
            let client = async {
                let owner = session
                    .register_resource(&url)
                    .unwrap()
                    .probe(3, &token)
                    .await
                    .unwrap();
                let done = owner
                    .read_segment(ByteRange::new(0, 3).unwrap(), &token)
                    .await
                    .unwrap();
                assert_eq!(done.observed_body_length(), 3);
                assert_eq!(
                    done.actual_segment_sha256(),
                    &[
                        0xba, 0x78, 0x16, 0xbf, 0x8f, 0x01, 0xcf, 0xea, 0x41, 0x41, 0x40, 0xde,
                        0x5d, 0xae, 0x22, 0x23, 0xb0, 0x03, 0x61, 0xa3, 0x96, 0x17, 0x7a, 0x9c,
                        0xb4, 0x10, 0xff, 0x61, 0xf2, 0x00, 0x15, 0xad
                    ]
                );
            };
            let (_, requests) = tokio::join!(
                client,
                server(
                    listener,
                    vec![
                        probe(),
                        wire(
                            206,
                            b"Content-Range: bytes 0-2/3\r\nETag: \"v\"\r\nContent-Length: 3\r\n",
                            b"abc"
                        )
                    ]
                )
            );
            assert_eq!(requests.len(), 2);
            for request in &requests {
                assert!(request.starts_with(format!("GET {target} HTTP/1.1\r\n").as_bytes()));
                assert!(contains(request, b"accept-encoding: identity\r\n"));
            }
            assert!(contains(&requests[0], b"range: bytes=0-0\r\n"));
            assert!(!contains(&requests[0], b"if-range:"));
            assert!(contains(&requests[1], b"range: bytes=0-2\r\n"));
            assert!(contains(&requests[1], b"if-range: \"v\"\r\n"));
        }
    })
    .await;
}
#[tokio::test]
async fn c3_raw_validator_and_duplicate_wire_rejection() {
    bounded(async {
        let listener=TcpListener::bind("127.0.0.1:0").await.unwrap(); let url=format!("http://127.0.0.1:{}/raw",listener.local_addr().unwrap().port());
        let token=CancellationToken::new();let s=ExperimentalSession::new(1,1,1).unwrap();
        let client=async {let owner=s.register_resource(&url).unwrap().probe(3,&token).await.unwrap();owner.read_segment(ByteRange::new(0,3).unwrap(),&token).await.unwrap();};
        let (_,requests)=tokio::join!(client,server(listener,vec![wire(206,b"Content-Range: bytes 0-0/3\r\nETag: \"\x80\xff\"\r\nContent-Length: 1\r\n",b"a"),wire(206,b"Content-Range: bytes 0-2/3\r\nETag: \"\x80\xff\"\r\nContent-Length: 3\r\n",b"abc")]));
        assert!(contains(&requests[1],b"if-range: \"\x80\xff\"\r\n"));
        for extra in [b"Content-Range: bytes 0-0/3\r\n".as_slice(),b"ETag: \"v\"\r\n",b"Content-Encoding: identity\r\nContent-Encoding: identity\r\n",b"Content-Length: 1\r\n"] {
            let mut headers=b"Content-Range: bytes 0-0/3\r\nETag: \"v\"\r\nContent-Length: 1\r\n".to_vec();headers.extend_from_slice(extra);
            let listener=TcpListener::bind("127.0.0.1:0").await.unwrap();let url=format!("http://127.0.0.1:{}/dup",listener.local_addr().unwrap().port());
            let (result,requests)=tokio::join!(s.register_resource(&url).unwrap().probe(3,&token),server(listener,vec![wire(206,&headers,b"a")]));
            assert!(matches!(result,Err(ReaderError::Metadata|ReaderError::Transport)));assert_eq!(requests.len(),1);
        }
    }).await;
}
#[tokio::test]
async fn c4_probe_body_must_finish() {
    bounded(async {
        for body in [b"0\r\n\r\n".as_slice(),b"2\r\nab\r\n0\r\n\r\n",b"1\r\na\r\nZ\r\n"] {
            let listener=TcpListener::bind("127.0.0.1:0").await.unwrap();let url=format!("http://127.0.0.1:{}/probe",listener.local_addr().unwrap().port());
            let s=ExperimentalSession::new(1,1,1).unwrap();let token=CancellationToken::new();
            let (result,requests)=tokio::join!(s.register_resource(&url).unwrap().probe(3,&token),server(listener,vec![wire(206,b"Content-Range: bytes 0-0/3\r\nETag: \"v\"\r\nTransfer-Encoding: chunked\r\n",body)]));
            assert!(matches!(result,Err(ReaderError::Body|ReaderError::Transport)));assert_eq!(requests.len(),1);
        }
        let s=ExperimentalSession::new(1,1,1).unwrap();
        assert!(matches!(s.register_resource("http://127.0.0.1:9/zero").unwrap().probe(0,&CancellationToken::new()).await,Err(ReaderError::Range)));
    }).await;
}
#[tokio::test]
async fn c5_segment_metadata_rejection_no_fallback() {
    bounded(async {
        let good=b"Content-Range: bytes 0-2/3\r\nETag: \"v\"\r\nContent-Length: 3\r\n";
        let mut cases=vec![];
        for status in [200,302,401,403,407,416] {cases.push(wire(status,good,b"abc"));}
        for headers in [
            b"Content-Range: bytes 1-2/3\r\nETag: \"v\"\r\n".as_slice(),
            b"Content-Range: bytes 0-2/4\r\nETag: \"v\"\r\n",
            b"Content-Range: bytes 0-2/3\r\nETag: W/\"v\"\r\n",
            b"Content-Range: bytes 0-2/3\r\nETag: \"changed\"\r\n",
            b"Content-Range: bytes 0-2/3\r\nETag: \"v\"\r\nContent-Encoding: gzip\r\n",
            b"Content-Range: bytes 0-2/3\r\nETag: \"v\"\r\nContent-Encoding: identity\r\nContent-Encoding: identity\r\n",
            b"Content-Range: bytes 0-2/3\r\nETag: \"v\"\r\nContent-Length: 2\r\n",
            b"Content-Range: bytes 0-2/3\r\nETag: \"v\"\r\nWWW-Authenticate: synthetic\r\n",
            b"Content-Range: bytes 0-2/3\r\nETag: \"v\"\r\nProxy-Authenticate: synthetic\r\n",
        ] {cases.push(wire(206,headers,b"abc"));}
        for response in cases {
            let listener=TcpListener::bind("127.0.0.1:0").await.unwrap();let url=format!("http://127.0.0.1:{}/metadata",listener.local_addr().unwrap().port());let token=CancellationToken::new();let s=ExperimentalSession::new(1,1,1).unwrap();
            let client=async {let owner=s.register_resource(&url).unwrap().probe(3,&token).await.unwrap();assert!(matches!(owner.read_segment(ByteRange::new(0,3).unwrap(),&token).await,Err(ReaderError::Metadata)));};
            let (_,requests)=tokio::join!(client,server(listener,vec![probe(),response]));assert_eq!(requests.len(),2);
        }
    }).await;
}
#[tokio::test]
async fn c6_segment_short_overlong_extra_and_read_error() {
    bounded(async {
        for body in [b"2\r\nab\r\n0\r\n\r\n".as_slice(),b"4\r\nabcd\r\n0\r\n\r\n",b"3\r\nabc\r\n1\r\nx\r\n0\r\n\r\n",b"3\r\nabc\r\nZ\r\n"] {
            let listener=TcpListener::bind("127.0.0.1:0").await.unwrap();let url=format!("http://127.0.0.1:{}/body",listener.local_addr().unwrap().port());let token=CancellationToken::new();let s=ExperimentalSession::new(1,1,1).unwrap();
            let client=async {let owner=s.register_resource(&url).unwrap().probe(3,&token).await.unwrap();assert!(matches!(owner.read_segment(ByteRange::new(0,3).unwrap(),&token).await,Err(ReaderError::Body|ReaderError::Transport)));};
            let (_,requests)=tokio::join!(client,server(listener,vec![probe(),wire(206,b"Content-Range: bytes 0-2/3\r\nETag: \"v\"\r\nTransfer-Encoding: chunked\r\n",body)]));assert_eq!(requests.len(),2);
        }
    }).await;
}
