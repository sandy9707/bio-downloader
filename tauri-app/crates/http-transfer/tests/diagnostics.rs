use http_transfer::TransportDiagnostics;
use tokio::net::TcpListener;

#[tokio::test]
async fn timeout_diagnostics_do_not_include_signed_url() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!(
        "http://{}/private?token=NEVER_PRINT_THIS",
        listener.local_addr().unwrap()
    );
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(std::time::Duration::from_millis(30))
        .build()
        .unwrap();
    let error = client.get(url).send().await.unwrap_err();
    let diagnostic = TransportDiagnostics::from_reqwest(&error);
    assert!(diagnostic.is_timeout);
    assert!(diagnostic.is_request);
    let json = serde_json::to_string(&diagnostic).unwrap();
    assert!(!json.contains("NEVER_PRINT_THIS"));
    assert!(!json.contains("127.0.0.1"));
    assert!(!json.contains("private"));
}

#[tokio::test]
async fn connect_diagnostics_are_structured() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    drop(listener);
    let error = reqwest::Client::builder()
        .no_proxy()
        .build()
        .unwrap()
        .get(format!("http://{address}/?token=PRIVATE"))
        .send()
        .await
        .unwrap_err();
    let diagnostic = TransportDiagnostics::from_reqwest(&error);
    assert!(diagnostic.is_connect);
    assert!(!diagnostic.is_body);
    assert_eq!(diagnostic.status, None);
    assert!(!serde_json::to_string(&diagnostic)
        .unwrap()
        .contains("PRIVATE"));
}
