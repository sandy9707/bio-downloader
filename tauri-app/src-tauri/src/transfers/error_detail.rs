//! Display-only typed facts. Never inspect source chains or format raw errors here.
use http_transfer::{Error, TransportDiagnostics};
use retry_policy::{ErrorClass, Failure, Transient};
use serde::Serialize;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ErrorDetailDto {
    version: u8,
    category: Category,
    http_status: Option<u16>,
    transport_code: Option<TransportCode>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Category {
    Tls,
    Timeout,
    UnexpectedEof,
    ConnectionRefused,
    ConnectionReset,
    ConnectionAborted,
    BrokenPipe,
    TransportUnknown,
    HttpStatus,
    SizeMismatch,
    Md5Mismatch,
    ResumeRejected,
    DestinationExists,
    DestinationBusy,
    JournalInvalid,
    InvalidRequest,
    Filesystem,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum TransportCode {
    TlsCertificateValidation,
    TlsNoPeerCertificate,
    TlsPeerAlert,
    TlsPeerIncompatible,
    TlsPeerMisbehaved,
    TlsOther,
    IoTimeout,
    IoConnectionRefused,
    IoConnectionReset,
    IoConnectionAborted,
    IoUnexpectedEof,
    IoBrokenPipe,
}
impl ErrorDetailDto {
    fn new(category: Category) -> Self {
        Self {
            version: 1,
            category,
            http_status: None,
            transport_code: None,
        }
    }
}
pub(super) fn from_http(error: &Error, failure: Failure) -> Option<ErrorDetailDto> {
    let category = match error {
        Error::Transport(error) => {
            return Some(from_transport(
                failure,
                &TransportDiagnostics::from_reqwest(error),
            ))
        }
        Error::Retryable { status, .. } | Error::HttpStatus(status) => {
            if !(100..=599).contains(status) {
                return None;
            }
            let mut detail = ErrorDetailDto::new(Category::HttpStatus);
            detail.http_status = Some(*status);
            return Some(detail);
        }
        Error::DestinationExists => Category::DestinationExists,
        Error::Busy => Category::DestinationBusy,
        Error::Cancelled { .. } => return None,
        Error::ResumeRejected(_) => Category::ResumeRejected,
        Error::InvalidRequest(_) => Category::InvalidRequest,
        Error::SizeMismatch { .. } => Category::SizeMismatch,
        Error::Md5Mismatch { .. } => Category::Md5Mismatch,
        Error::Io(_) => Category::Filesystem,
        Error::Journal(_) => Category::JournalInvalid,
    };
    Some(ErrorDetailDto::new(category))
}
fn from_transport(failure: Failure, diagnostics: &TransportDiagnostics) -> ErrorDetailDto {
    let category = if failure.tls_failure || failure.class == ErrorClass::Tls {
        Category::Tls
    } else {
        match failure.class {
            ErrorClass::Transient(t) => match t {
                Transient::Timeout => Category::Timeout,
                Transient::UnexpectedEof => Category::UnexpectedEof,
                Transient::Refused => Category::ConnectionRefused,
                Transient::Reset => Category::ConnectionReset,
                Transient::Aborted => Category::ConnectionAborted,
                Transient::BrokenPipe => Category::BrokenPipe,
            },
            _ => Category::TransportUnknown,
        }
    };
    let mut detail = ErrorDetailDto::new(category);
    detail.transport_code = diagnostics.sources.iter().find_map(|source| {
        use Category as C;
        use TransportCode as T;
        Some(match (category, source.category) {
            (C::Tls, "tls_certificate_validation") => T::TlsCertificateValidation,
            (C::Tls, "tls_no_peer_certificate") => T::TlsNoPeerCertificate,
            (C::Tls, "tls_peer_alert") => T::TlsPeerAlert,
            (C::Tls, "tls_peer_incompatible") => T::TlsPeerIncompatible,
            (C::Tls, "tls_peer_misbehaved") => T::TlsPeerMisbehaved,
            (C::Tls, "tls_other") => T::TlsOther,
            (C::Timeout, "io_timeout") => T::IoTimeout,
            (C::UnexpectedEof, "io_unexpected_eof") => T::IoUnexpectedEof,
            (C::ConnectionRefused, "io_connection_refused") => T::IoConnectionRefused,
            (C::ConnectionReset, "io_connection_reset") => T::IoConnectionReset,
            (C::ConnectionAborted, "io_connection_aborted") => T::IoConnectionAborted,
            (C::BrokenPipe, "io_broken_pipe") => T::IoBrokenPipe,
            _ => return None,
        })
    });
    detail
}

#[cfg(test)]
mod tests {
    use super::*;
    const SECRET: &str = "SYNTHETIC_SECRET https://user:pass@private.invalid/path?token=PRIVATE /private/file <script>reason</script>";
    fn facts(codes: &[&'static str]) -> TransportDiagnostics {
        TransportDiagnostics {
            is_timeout: true,
            is_connect: true,
            is_request: true,
            is_body: true,
            status: Some(401),
            chain_truncated: true,
            sources: codes
                .iter()
                .enumerate()
                .map(|(depth, category)| http_transfer::SourceDiagnostic { depth, category })
                .collect(),
        }
    }
    fn failure(class: ErrorClass) -> Failure {
        Failure {
            class,
            tls_failure: false,
        }
    }
    #[test]
    fn safe_diagnostic_http_variants_and_secrets() {
        let errors = [
            (Error::DestinationExists, "destination_exists"),
            (Error::Busy, "destination_busy"),
            (Error::ResumeRejected(SECRET.into()), "resume_rejected"),
            (Error::InvalidRequest(SECRET.into()), "invalid_request"),
            (
                Error::SizeMismatch {
                    expected: 42,
                    actual: 1,
                },
                "size_mismatch",
            ),
            (
                Error::Md5Mismatch {
                    expected: SECRET.into(),
                    actual: SECRET.into(),
                },
                "md5_mismatch",
            ),
            (
                Error::Io(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    Error::Io(std::io::Error::other(Error::InvalidRequest(SECRET.into()))),
                )),
                "filesystem",
            ),
            (
                Error::Journal(serde_json::from_str::<serde_json::Value>(SECRET).unwrap_err()),
                "journal_invalid",
            ),
        ];
        for (error, category) in errors {
            let detail = from_http(&error, crate::retries::classify(&error)).unwrap();
            let json = serde_json::to_value(&detail).unwrap();
            assert_eq!(
                json,
                serde_json::json!({"version":1,"category":category,"http_status":null,"transport_code":null})
            );
            for text in [
                serde_json::to_string(&detail).unwrap(),
                super::super::safe_error(&error),
            ] {
                for marker in [
                    "SYNTHETIC_SECRET",
                    "private.invalid",
                    "PRIVATE",
                    "/private/file",
                    "<script>",
                    "user:pass",
                ] {
                    assert!(!text.contains(marker));
                }
            }
        }
        assert!(from_http(
            &Error::Cancelled { bytes: 9 },
            failure(ErrorClass::Permanent)
        )
        .is_none());
    }
    #[test]
    fn safe_diagnostic_real_transport_builder_never_emits_payload() {
        // Existing public constructor: invalid proxy URL fails during build, no send.
        let error = match http_transfer::Downloader::new(http_transfer::NetworkRoute::Proxy(
            "http://[SYNTHETIC_SECRET.invalid/path?token=PRIVATE".into(),
        )) {
            Err(error) => error,
            Ok(_) => panic!("invalid synthetic proxy unexpectedly accepted"),
        };
        assert!(matches!(error, Error::Transport(_)));
        let detail = from_http(&error, crate::retries::classify(&error)).unwrap();
        assert_eq!(detail, ErrorDetailDto::new(Category::TransportUnknown));
        assert_eq!(
            super::super::safe_error(&error),
            "HTTP transport failed (URL redacted)"
        );
    }
    #[test]
    fn safe_diagnostic_status_is_not_challenge_or_auth() {
        for status in [100, 200, 301, 401, 403, 429, 503, 599] {
            for error in [
                Error::HttpStatus(status),
                Error::Retryable {
                    status,
                    retry_after: Some(http_transfer::RetryAfter::Invalid(SECRET.into())),
                },
            ] {
                let value =
                    serde_json::to_value(from_http(&error, crate::retries::classify(&error)))
                        .unwrap();
                assert_eq!(
                    value,
                    serde_json::json!({"version":1,"category":"http_status","http_status":status,"transport_code":null})
                );
            }
        }
        for status in [0, 99, 600, u16::MAX] {
            assert!(
                from_http(&Error::HttpStatus(status), failure(ErrorClass::Permanent)).is_none()
            );
        }
    }
    #[test]
    fn safe_diagnostic_synthetic_deep_facts_do_not_reclassify() {
        // Synthetic typed facts, NOT a real reqwest source-chain integration test.
        let facts = facts(&["io_timeout", "tls_certificate_validation", SECRET]);
        assert_eq!(
            from_transport(failure(ErrorClass::Unknown), &facts),
            ErrorDetailDto::new(Category::TransportUnknown)
        );
        let tls = from_transport(
            Failure {
                class: ErrorClass::Transient(Transient::Timeout),
                tls_failure: true,
            },
            &facts,
        );
        assert_eq!(tls.category, Category::Tls);
        assert_eq!(
            tls.transport_code,
            Some(TransportCode::TlsCertificateValidation)
        );
        let tls = from_transport(
            failure(ErrorClass::Tls),
            &self::facts(&["io_timeout", SECRET]),
        );
        assert_eq!(tls.category, Category::Tls);
        assert_eq!(tls.transport_code, None);
        let eof = from_transport(
            failure(ErrorClass::Transient(Transient::UnexpectedEof)),
            &facts,
        );
        assert_eq!(eof.category, Category::UnexpectedEof);
        assert_eq!(eof.transport_code, None);
    }
    #[test]
    fn safe_diagnostic_transport_codes_are_closed_and_compatible() {
        for (transient, category, code) in [
            (Transient::Timeout, Category::Timeout, "io_timeout"),
            (
                Transient::UnexpectedEof,
                Category::UnexpectedEof,
                "io_unexpected_eof",
            ),
            (
                Transient::Refused,
                Category::ConnectionRefused,
                "io_connection_refused",
            ),
            (
                Transient::Reset,
                Category::ConnectionReset,
                "io_connection_reset",
            ),
            (
                Transient::Aborted,
                Category::ConnectionAborted,
                "io_connection_aborted",
            ),
            (
                Transient::BrokenPipe,
                Category::BrokenPipe,
                "io_broken_pipe",
            ),
        ] {
            let detail = from_transport(
                failure(ErrorClass::Transient(transient)),
                &facts(&[SECRET, "opaque_transport_source", code]),
            );
            assert_eq!(detail.category, category);
            assert_eq!(
                serde_json::to_value(detail).unwrap()["transport_code"],
                code
            );
        }
        for code in [
            "tls_certificate_validation",
            "tls_no_peer_certificate",
            "tls_peer_alert",
            "tls_peer_incompatible",
            "tls_peer_misbehaved",
            "tls_other",
        ] {
            let detail = from_transport(failure(ErrorClass::Tls), &facts(&[code]));
            assert_eq!(
                serde_json::to_value(detail).unwrap()["transport_code"],
                code
            );
        }
    }
}
