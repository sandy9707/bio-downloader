use super::*;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::thread;

// All credentials below are synthetic. No DNS, real account or backend is used.
fn mock(status: u16, body: &str) -> (AccountClient, thread::JoinHandle<(String, Value)>) {
    mock_gated(status, body, None)
}
fn mock_gated(
    status: u16,
    body: &str,
    gate: Option<(std::sync::mpsc::Sender<()>, std::sync::mpsc::Receiver<()>)>,
) -> (AccountClient, thread::JoinHandle<(String, Value)>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let body = body.to_owned();
    let job = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut bytes = Vec::new();
        let (head_end, size) = loop {
            let mut buf = [0; 4096];
            let n = stream.read(&mut buf).unwrap();
            assert!(n > 0);
            bytes.extend_from_slice(&buf[..n]);
            if let Some(p) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                let head = String::from_utf8_lossy(&bytes[..p]);
                let size = head
                    .lines()
                    .find_map(|line| {
                        line.to_ascii_lowercase()
                            .strip_prefix("content-length: ")
                            .and_then(|s| s.parse::<usize>().ok())
                    })
                    .unwrap_or(0);
                break (p + 4, size);
            }
        };
        while bytes.len() < head_end + size {
            let mut buf = [0; 4096];
            let n = stream.read(&mut buf).unwrap();
            assert!(n > 0);
            bytes.extend_from_slice(&buf[..n]);
        }
        let line = String::from_utf8_lossy(&bytes)
            .lines()
            .next()
            .unwrap()
            .to_string();
        let request =
            serde_json::from_slice(&bytes[head_end..head_end + size]).unwrap_or(Value::Null);
        if let Some((entered, release)) = gate {
            entered.send(()).unwrap();
            release.recv_timeout(Duration::from_secs(5)).unwrap();
        }
        write!(stream, "HTTP/1.1 {status} Mock\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        (line, request)
    });
    (AccountClient::for_test(&base), job)
}

#[tokio::test]
async fn login_keeps_token_private_and_preserves_source() {
    let (mut client, job) = mock(
        200,
        r#"{"success":true,"token":"synthetic-secret","user":{"token":"nested-secret","name":"alice"}}"#,
    );
    let action = ApiAction::Login {
        username: "alice".into(),
        password: "synthetic-password".into(),
    };
    assert!(!format!("{action:?}").contains("synthetic-password"));
    let response = client.execute(action).await.unwrap();
    assert!(client.is_authenticated());
    assert_eq!(response.data()["user"]["name"], "alice");
    assert!(response.data().get("token").is_none());
    assert!(response.data()["user"].get("token").is_none());
    assert!(!format!("{client:?} {response:?}").contains("synthetic-secret"));
    let (line, body) = job.join().unwrap();
    assert_eq!(line, "POST /api/auth/login HTTP/1.1");
    assert_eq!(
        body,
        json!({"username":"alice","password":"synthetic-password","source":"desktop"})
    );
    client.logout();
    assert!(!client.is_authenticated());
}

#[tokio::test]
async fn info_query_encodes_token_and_fixes_version() {
    let (mut client, job) = mock(200, r#"{"success":true}"#);
    client.session.token = Some("fake &?/token".into());
    client.execute(ApiAction::Info {}).await.unwrap();
    let (line, _) = job.join().unwrap();
    assert_eq!(
        line,
        format!("GET /api/user/info?token=fake+%26%3F%2Ftoken&version={CLIENT_VERSION} HTTP/1.1")
    );
}

#[tokio::test]
async fn http_and_business_errors_do_not_authenticate() {
    for status in [200, 401] {
        let (mut client, job) = mock(
            status,
            r#"{"success":false,"error":"denied","token":"not-valid"}"#,
        );
        let response = client
            .execute(ApiAction::Login {
                username: "a".into(),
                password: "b".into(),
            })
            .await
            .unwrap();
        assert!(!client.is_authenticated());
        assert_eq!(response.status(), status);
        assert_eq!(response.data()["error"], "denied");
        assert!(response.data().get("token").is_none());
        job.join().unwrap();
    }
}

#[tokio::test]
async fn all_action_contracts() {
    let fixtures = vec![
        (
            json!({"action":"register","username":"a","password":"p","email":"a@example.invalid","inviteCode":"i"}),
            "POST /api/auth/register",
            json!({"username":"a","password":"p","email":"a@example.invalid","inviteCode":"i","source":"desktop"}),
        ),
        (
            json!({"action":"redeem","code":"c"}),
            "POST /api/user/redeem",
            json!({"token":"fake","code":"c"}),
        ),
        (
            json!({"action":"requestEmailBindCode","email":"e"}),
            "POST /api/user/email/request-code",
            json!({"token":"fake","email":"e"}),
        ),
        (
            json!({"action":"confirmEmailBind","email":"e","code":"c"}),
            "POST /api/user/email/confirm",
            json!({"token":"fake","email":"e","code":"c"}),
        ),
        (
            json!({"action":"requestPasswordReset","email":"e"}),
            "POST /api/auth/password-reset/request",
            json!({"email":"e"}),
        ),
        (
            json!({"action":"confirmPasswordReset","email":"e","code":"c","newPassword":"p"}),
            "POST /api/auth/password-reset/confirm",
            json!({"email":"e","code":"c","newPassword":"p"}),
        ),
        (
            json!({"action":"packages"}),
            "GET /api/pay/packages",
            Value::Null,
        ),
        (
            json!({"action":"createOrder","packageId":2,"payType":"alipay","quantity":3}),
            "POST /api/pay/create",
            json!({"token":"fake","packageId":2,"payType":"alipay","quantity":3}),
        ),
        (
            json!({"action":"checkin"}),
            "POST /api/user/checkin",
            json!({"token":"fake"}),
        ),
        (
            json!({"action":"balanceRecharge","amount":12.5}),
            "POST /api/balance/recharge",
            json!({"token":"fake","amount":12.5}),
        ),
        (
            json!({"action":"orders"}),
            "GET /api/user/orders?token=fake",
            Value::Null,
        ),
        (
            json!({"action":"devices"}),
            "GET /api/user/device?token=fake",
            Value::Null,
        ),
        (
            json!({"action":"loginLog"}),
            "GET /api/user/login-log?token=fake",
            Value::Null,
        ),
        (
            json!({"action":"resetToken"}),
            "POST /api/user/token/reset",
            json!({"token":"fake"}),
        ),
        (
            json!({"action":"updateDevice","deviceId":"d","deviceName":"n"}),
            "POST /api/user/device",
            json!({"token":"fake","deviceId":"d","deviceName":"n"}),
        ),
        (
            json!({"action":"reportDevice","deviceId":"d","deviceName":"n"}),
            "POST /api/user/device",
            json!({"token":"fake","deviceId":"d","deviceName":"n"}),
        ),
        (
            json!({"action":"inviteCopy"}),
            "POST /api/user/invite/copy",
            json!({"token":"fake"}),
        ),
    ];
    for (action, route, expected) in fixtures {
        let (mut client, job) = mock(200, r#"{"success":true}"#);
        client.session.token = Some("fake".into());
        client
            .execute(serde_json::from_value(action).unwrap())
            .await
            .unwrap();
        let (line, body) = job.join().unwrap();
        assert_eq!(line, format!("{route} HTTP/1.1"));
        assert_eq!(body, expected);
    }
}

#[test]
fn no_arbitrary_paths_tokens_or_consume_action() {
    for payload in [
        json!({"action":"get","path":"https://bad.invalid"}),
        json!({"action":"info","token":"injected"}),
        json!({"action":"consume","bytes":2}),
        json!({"action":"packages","url":"https://bad.invalid"}),
    ] {
        assert!(serde_json::from_value::<ApiAction>(payload).is_err());
    }
    assert_eq!(BACKEND_BASE_URL, "https://biodown.ye.aimeals.cn");
}

async fn authenticate(client: &mut AccountClient, token: &str) {
    let (endpoint, job) = mock(200, &json!({"success":true,"token":token}).to_string());
    client.base = endpoint.base;
    let action = serde_json::from_value(
        json!({"action":"login","username":"fixture","password":"synthetic"}),
    )
    .unwrap();
    client.execute(action).await.unwrap();
    job.join().unwrap();
}
async fn authenticated(token: &str) -> AccountClient {
    let mut client = AccountClient::for_test("http://127.0.0.1:1");
    authenticate(&mut client, token).await;
    client
}

#[tokio::test]
async fn consumption_binding_rejects_rotated_and_cross_client_tickets() {
    let mut client = authenticated("old-synthetic").await;
    let binding = client.consumption_session().unwrap();
    let frozen = client
        .consume_transfer(&binding, 7, Some("fixture"))
        .unwrap();
    authenticate(&mut client, "new-synthetic").await;
    assert_eq!(
        client.consume_transfer(&binding, 7, None).unwrap_err(),
        ApiError::NotAuthenticated
    );
    assert_eq!(frozen.send().await.unwrap_err(), ApiError::NotAuthenticated);
    let other = authenticated("new-synthetic").await;
    let current = client.consumption_session().unwrap();
    assert_eq!(
        other.consume_transfer(&current, 7, None).unwrap_err(),
        ApiError::NotAuthenticated
    );
    client.logout();
    assert_eq!(
        client.consumption_session().unwrap_err(),
        ApiError::NotAuthenticated
    );
}

#[tokio::test]
async fn consumption_inflight_freezes_old_token_without_blocking_rotation() {
    let mut client = authenticated("old-synthetic").await;
    let binding = client.consumption_session().unwrap();
    let (entered_tx, entered_rx) = std::sync::mpsc::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel();
    let (endpoint, job) = mock_gated(200, r#"{"success":true}"#, Some((entered_tx, release_rx)));
    client.base = endpoint.base;
    let request = client
        .consume_transfer(&binding, 17, Some("old-transfer"))
        .unwrap();
    let worker = thread::spawn(move || {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(request.send())
    });
    entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    client.logout();
    authenticate(&mut client, "new-synthetic").await;
    release_tx.send(()).unwrap();
    assert_eq!(worker.join().unwrap().unwrap().status(), 200);
    let (_, body) = job.join().unwrap();
    assert_eq!(
        body,
        json!({"token":"old-synthetic","bytes":17,"dedupeKey":"native:old-transfer"})
    );
    assert!(client.consumption_session().is_ok());
}

#[tokio::test]
async fn consumption_failed_rotation_revokes_without_claiming_logout() {
    for action in ["login", "register", "resetToken"] {
        let mut client = authenticated("old-synthetic").await;
        let binding = client.consumption_session().unwrap();
        let frozen = client.consume_transfer(&binding, 1, None).unwrap();
        let (endpoint, job) = mock(500, r#"{"success":false}"#);
        client.base = endpoint.base;
        let payload = if action == "resetToken" {
            json!({"action":action})
        } else {
            json!({"action":action,"username":"fixture","password":"synthetic"})
        };
        client
            .execute(serde_json::from_value(payload).unwrap())
            .await
            .unwrap();
        job.join().unwrap();
        assert_eq!(client.is_authenticated(), action == "resetToken");
        assert_eq!(
            client.consumption_session().unwrap_err(),
            ApiError::NotAuthenticated
        );
        assert_eq!(frozen.send().await.unwrap_err(), ApiError::NotAuthenticated);
    }
}

#[tokio::test]
async fn consume_is_explicit_and_preserves_native_dedupe() {
    for id in [None, Some("transfer-1")] {
        let (mut client, job) = mock(200, r#"{"success":true}"#);
        let base = client.base.clone();
        client = authenticated("fake").await;
        client.base = base;
        let binding = client.consumption_session().unwrap();
        client
            .consume_transfer(&binding, 123, id)
            .unwrap()
            .send()
            .await
            .unwrap();
        let (line, body) = job.join().unwrap();
        assert_eq!(line, "POST /api/user/consume HTTP/1.1");
        let mut expected = json!({"token":"fake","bytes":123});
        if id.is_some() {
            expected["dedupeKey"] = json!("native:transfer-1");
        }
        assert_eq!(body, expected);
    }
}

// Construction-only fixtures: no listener, authentication HTTP, or send.
fn consumption_input_fixture() -> (AccountClient, ConsumptionSession) {
    let mut client = AccountClient::for_test("http://127.0.0.1:1");
    client.session = Session {
        token: Some("synthetic-input-token".into()),
        epoch: Some(Arc::new(AtomicBool::new(true))),
    };
    let binding = client.consumption_session().unwrap();
    (client, binding)
}

#[test]
fn consumption_input_byte_boundaries() {
    let (client, binding) = consumption_input_fixture();
    let limit = 100 * 1024_u64.pow(4);
    for bytes in [0, limit] {
        let request = client.consume_transfer(&binding, bytes, None).unwrap();
        assert_eq!(
            request.body,
            json!({"token":"synthetic-input-token","bytes":bytes})
        );
    }
    for bytes in [limit + 1, (1_u64 << 53) - 1, 1_u64 << 53, u64::MAX] {
        let error = client.consume_transfer(&binding, bytes, None).unwrap_err();
        assert_eq!(error, ApiError::InvalidInput);
        assert_eq!(format!("{error:?}"), "InvalidInput");
        assert_eq!(error.to_string(), "请求参数无效");
        assert_eq!(serde_json::to_value(error).unwrap(), json!("InvalidInput"));
    }
}

#[test]
fn consumption_input_ids_and_unicode_scalar_limit() {
    let (client, binding) = consumption_input_fixture();
    for id in [
        "",
        " ",
        "\t\n",
        "\u{2003}",
        " leading",
        "trailing ",
        "\u{a0}id",
        "id\u{2003}",
        "a\0b",
        "a\nb",
        "a\tb",
        "a\u{7f}b",
        "a\u{85}b",
    ] {
        assert_eq!(
            client.consume_transfer(&binding, 1, Some(id)).unwrap_err(),
            ApiError::InvalidInput
        );
    }
    // Seven ASCII scalars in `native:` leave 249 scalars, not bytes or UTF-16 units.
    for unit in ["a", "界", "😀"] {
        let id = unit.repeat(249);
        let request = client.consume_transfer(&binding, 1, Some(&id)).unwrap();
        assert_eq!(request.body["dedupeKey"], format!("native:{id}"));
        let too_long = unit.repeat(250);
        assert_eq!(
            client
                .consume_transfer(&binding, 1, Some(&too_long))
                .unwrap_err(),
            ApiError::InvalidInput
        );
    }
    // Combining sequences are counted as scalars, not grapheme clusters; no normalization.
    let id = format!("{}x", "e\u{301}".repeat(124));
    assert!(client.consume_transfer(&binding, 1, Some(&id)).is_ok());
    let too_long = "e\u{301}".repeat(125);
    assert_eq!(
        client
            .consume_transfer(&binding, 1, Some(&too_long))
            .unwrap_err(),
        ApiError::InvalidInput
    );
}

#[tokio::test]
async fn consumption_input_exact_payload_preserves_epoch() {
    let mut client = authenticated("synthetic-exact-token").await;
    let binding = client.consumption_session().unwrap();
    let epoch = client.session.epoch.as_ref().unwrap().clone();
    assert_eq!(
        client
            .consume_transfer(&binding, 1, Some(" invalid"))
            .unwrap_err(),
        ApiError::InvalidInput
    );
    assert!(Arc::ptr_eq(client.session.epoch.as_ref().unwrap(), &epoch));
    assert!(epoch.load(Ordering::SeqCst));
    let (endpoint, job) = mock(
        200,
        r#"{"success":true,"trafficLimit":100,"trafficConsumed":17}"#,
    );
    client.base = endpoint.base;
    let id = "事件 e\u{301} 😀";
    let request = client.consume_transfer(&binding, 17, Some(id)).unwrap();
    assert!(Arc::ptr_eq(&request.epoch, &epoch));
    let response = request.send().await.unwrap();
    let (line, body) = job.join().unwrap();
    assert_eq!(line, "POST /api/user/consume HTTP/1.1");
    assert_eq!(
        body,
        json!({"token":"synthetic-exact-token","bytes":17,"dedupeKey":format!("native:{id}")})
    );
    assert_eq!(response.status(), 200);
    assert_eq!(
        serde_json::to_value(response).unwrap(),
        json!({"success":true,"trafficLimit":100,"trafficConsumed":17})
    );
    let frozen = client.consume_transfer(&binding, 0, None).unwrap();
    client.logout();
    assert!(!epoch.load(Ordering::SeqCst));
    assert_eq!(frozen.send().await.unwrap_err(), ApiError::NotAuthenticated);
    // Authorization retains precedence, even when both fields are invalid.
    assert_eq!(
        client
            .consume_transfer(&binding, u64::MAX, Some(""))
            .unwrap_err(),
        ApiError::NotAuthenticated
    );
    let missing = AccountClient::for_test("http://127.0.0.1:1");
    assert_eq!(
        missing
            .consume_transfer(&binding, u64::MAX, Some(""))
            .unwrap_err(),
        ApiError::NotAuthenticated
    );
}

#[tokio::test]
async fn missing_session_fails_before_network() {
    let mut client = AccountClient::for_test("http://127.0.0.1:1");
    assert_eq!(
        client.execute(ApiAction::Info {}).await.unwrap_err(),
        ApiError::NotAuthenticated
    );
    assert_eq!(
        client.consumption_session().unwrap_err(),
        ApiError::NotAuthenticated
    );
}

#[tokio::test]
async fn reset_rotates_session_and_redacts_echoes() {
    let (mut client, job) = mock(
        200,
        r#"{"success":true,"token":"new-synthetic","message":"old-synthetic new-synthetic","nested":[{"access_token":"nested-synthetic"}],"url":"https://invalid/?token=unknown"}"#,
    );
    client.session.token = Some("old-synthetic".into());
    let response = client.execute(ApiAction::ResetToken {}).await.unwrap();
    assert_eq!(client.session.token.as_deref(), Some("new-synthetic"));
    let text = serde_json::to_string(&response).unwrap();
    for secret in [
        "old-synthetic",
        "new-synthetic",
        "nested-synthetic",
        "token=",
    ] {
        assert!(!text.contains(secret));
    }
    job.join().unwrap();
}

#[tokio::test]
async fn malformed_response_and_oversize_are_safe() {
    let (mut client, job) = mock(502, "not json ?token=secret");
    assert_eq!(
        client.execute(ApiAction::Packages {}).await.unwrap_err(),
        ApiError::InvalidResponse
    );
    job.join().unwrap();
    // Test declared oversize without sending a giant body that races socket closure.
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let mut client = AccountClient::for_test(&format!("http://{}", listener.local_addr().unwrap()));
    let job = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut buf = [0; 4096];
        assert!(stream.read(&mut buf).unwrap() > 0);
        write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            MAX_RESPONSE + 1
        )
        .unwrap();
    });
    assert_eq!(
        client.execute(ApiAction::Packages {}).await.unwrap_err(),
        ApiError::ResponseTooLarge
    );
    job.join().unwrap();
}

#[tokio::test]
async fn failures_never_expose_query_tokens() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let mut client = AccountClient::for_test(&format!("http://{}", listener.local_addr().unwrap()));
    drop(listener);
    client.session.token = Some("secret-in-url".into());
    let error = client.execute(ApiAction::Info {}).await.unwrap_err();
    assert!(!format!("{error:?} {error}").contains("secret-in-url"));
    assert!(!format!("{error}").contains("?token="));
}
