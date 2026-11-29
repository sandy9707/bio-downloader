//! Allowlisted diagnostics: no raw Display/Debug strings from transport sources.
use serde::Serialize;
use std::error::Error;

#[derive(Clone, Debug, Serialize)]
pub struct TransportDiagnostics {
    pub is_timeout: bool,
    pub is_connect: bool,
    pub is_request: bool,
    pub is_body: bool,
    pub status: Option<u16>,
    pub sources: Vec<SourceDiagnostic>,
    pub chain_truncated: bool,
}
#[derive(Clone, Debug, Serialize)]
pub struct SourceDiagnostic {
    pub depth: usize,
    /// Fixed vocabulary only; unknown wrappers remain unknown, not string-matched.
    pub category: &'static str,
}
impl TransportDiagnostics {
    pub fn from_reqwest(error: &reqwest::Error) -> Self {
        let mut sources = Vec::new();
        let mut source = error.source();
        let mut depth = 1;
        while let Some(current) = source {
            if depth > 16 {
                break;
            }
            sources.push(SourceDiagnostic {
                depth,
                category: classify(current),
            });
            source = current.source();
            depth += 1;
        }
        Self {
            is_timeout: error.is_timeout(),
            is_connect: error.is_connect(),
            is_request: error.is_request(),
            is_body: error.is_body(),
            status: error.status().map(|s| s.as_u16()),
            sources,
            chain_truncated: source.is_some(),
        }
    }
}
fn classify(error: &(dyn Error + 'static)) -> &'static str {
    if let Some(tls) = error.downcast_ref::<rustls::Error>() {
        return match tls {
            rustls::Error::InvalidCertificate(_) => "tls_certificate_validation",
            rustls::Error::NoCertificatesPresented => "tls_no_peer_certificate",
            rustls::Error::AlertReceived(_) => "tls_peer_alert",
            rustls::Error::PeerIncompatible(_) => "tls_peer_incompatible",
            rustls::Error::PeerMisbehaved(_) => "tls_peer_misbehaved",
            _ => "tls_other",
        };
    }
    if let Some(io) = error.downcast_ref::<std::io::Error>() {
        // Some TLS stacks store rustls as io::Error's inner custom payload rather
        // than an independently exposed source. Inspect only its concrete type.
        if let Some(inner) = io.get_ref() {
            if inner.is::<rustls::Error>() {
                return classify(inner);
            }
        }
        return match io.kind() {
            std::io::ErrorKind::TimedOut => "io_timeout",
            std::io::ErrorKind::ConnectionRefused => "io_connection_refused",
            std::io::ErrorKind::ConnectionReset => "io_connection_reset",
            std::io::ErrorKind::ConnectionAborted => "io_connection_aborted",
            std::io::ErrorKind::UnexpectedEof => "io_unexpected_eof",
            std::io::ErrorKind::NotConnected => "io_not_connected",
            std::io::ErrorKind::BrokenPipe => "io_broken_pipe",
            _ => "io_other",
        };
    }
    "opaque_transport_source"
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn certificate_errors_are_typed_not_raw() {
        let error = rustls::Error::InvalidCertificate(rustls::CertificateError::UnknownIssuer);
        assert_eq!(classify(&error), "tls_certificate_validation");
        let wrapped = std::io::Error::other(error);
        assert_eq!(classify(&wrapped), "tls_certificate_validation");
    }
    #[test]
    fn unknown_payload_never_becomes_diagnostic_text() {
        let error = std::io::Error::other("https://private.invalid/token?secret=never");
        assert_eq!(classify(&error), "io_other");
    }
}
