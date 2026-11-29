#![cfg(feature = "two-segment-discard")]
use http_transfer::{
    budgeted_range_reader::{OwnedProbedResource, TwoSegmentPreparation},
    range_foundation::PlanPolicy,
    request_budget_http_adapter::ExperimentalSession,
    CancellationToken,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

async fn request(l: &TcpListener) -> (TcpStream, String) {
    let (mut s, _) = l.accept().await.unwrap();
    let mut b = Vec::new();
    while !b.ends_with(b"\r\n\r\n") {
        b.push(s.read_u8().await.unwrap());
        assert!(b.len() < 8192);
    }
    (s, String::from_utf8(b).unwrap().to_ascii_lowercase())
}
// Legal borrowed future: does not require 'static or spawn.
async fn borrowed(owner: &OwnedProbedResource, token: &CancellationToken) {
    let TwoSegmentPreparation::Ready(p) = owner
        .prepare_two_segments(PlanPolicy {
            enabled: true,
            min_chunk_size: 2,
            max_connections: 2,
        })
        .unwrap()
    else {
        panic!("not ready")
    };
    let complete = p.run(token).await.unwrap();
    assert_eq!(complete.observed_body_length(), 5);
    assert_eq!(complete.ranges().len(), 2);
}
#[tokio::test]
async fn public_borrowed_two_headers_body_barrier() {
    tokio::time::timeout(std::time::Duration::from_secs(8),async {
        let l=TcpListener::bind("127.0.0.1:0").await.unwrap();
        let session=ExperimentalSession::new(2,2,2).unwrap();
        let resource=session.register_resource(&format!("http://127.0.0.1:{}/object",l.local_addr().unwrap().port())).unwrap();
        let token=CancellationToken::new();
        let (owner,())=tokio::join!(resource.probe(5,&token),async {
            let (mut s,h)=request(&l).await;assert!(h.contains("range: bytes=0-0\r\n"));
            s.write_all(b"HTTP/1.1 206 Synthetic\r\nETag: \"v\"\r\nContent-Range: bytes 0-0/5\r\nContent-Length: 1\r\nConnection: close\r\n\r\na").await.unwrap();
        });let owner=owner.unwrap();
        tokio::join!(borrowed(&owner,&token),async {
            let (mut a,ha)=request(&l).await;let (mut b,hb)=request(&l).await;
            assert_ne!(ha,hb);
            for h in [&ha,&hb] {assert!(h.contains("if-range: \"v\"\r\n"));assert!(h.contains("accept-encoding: identity\r\n"));}
            for (socket,h) in [(&mut a,&ha),(&mut b,&hb)] {
                let (range,body)=if h.contains("range: bytes=0-2\r\n") {("0-2","abc")} else {assert!(h.contains("range: bytes=3-4\r\n"));("3-4","de")};
                socket.write_all(format!("HTTP/1.1 206 Synthetic\r\nETag: \"v\"\r\nContent-Range: bytes {range}/5\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).as_bytes()).await.unwrap();
            }
        });
    }).await.expect("fixture watchdog");
}
