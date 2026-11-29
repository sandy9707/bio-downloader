//! Pure synthetic tests only: no socket, client, runtime, profile or filesystem.
#![cfg(test)]
#[path = "support/http_header_classifier.rs"]
mod classifier;

use classifier::*;
use sha2::{Digest, Sha256};

#[test]
fn identity_and_legacy_divergence_matrix() {
    for (header, expected, old, count, unknown) in [
        (
            "Accept-Encoding: identity\r\n",
            AcceptEncoding::Identity,
            true,
            1,
            0,
        ),
        (
            "aCcEpT-eNcOdInG: IdEnTiTy\r\n",
            AcceptEncoding::Identity,
            true,
            1,
            0,
        ),
        (
            "Accept-Encoding:  identity \t\r\n",
            AcceptEncoding::Identity,
            false,
            1,
            0,
        ),
        (
            "Accept-Encoding:\tidentity\r\n",
            AcceptEncoding::Identity,
            false,
            1,
            0,
        ),
        (
            "Accept-Encoding:identity\r\n",
            AcceptEncoding::Identity,
            false,
            1,
            0,
        ),
        (
            "Accept-Encoding: identity\r\nAccept-Encoding: gzip\r\n",
            AcceptEncoding::Duplicate,
            true,
            2,
            0,
        ),
        (
            "X-Accept-Encoding: identity\r\n",
            AcceptEncoding::Absent,
            true,
            0,
            1,
        ),
        (
            "X-Other: accept-encoding: identity\r\n",
            AcceptEncoding::Absent,
            true,
            0,
            1,
        ),
        (
            "Accept-Encoding: gzip, identity\r\n",
            AcceptEncoding::Other,
            false,
            1,
            0,
        ),
        (
            "Accept-Encoding: ident\r\nX-Other: ity\r\n",
            AcceptEncoding::Other,
            false,
            1,
            1,
        ),
        ("", AcceptEncoding::Absent, false, 0, 0),
    ] {
        let raw = format!("GET /file HTTP/1.1\r\n{header}\r\n");
        let result = classify(raw.as_bytes());
        assert_eq!(result.accept_encoding_value, expected);
        assert_eq!(result.accept_encoding.count, count);
        assert_eq!(result.accept_encoding.present, count != 0);
        assert_eq!(result.unknown_header_count, unknown);
        assert_eq!(old_identity_substring(raw.as_bytes()), Some(old));
        assert!(old_prefix_match(raw.as_bytes()));
        assert_eq!(result.syntax, Syntax::CleanCompleteLines);
    }
}

#[test]
fn request_line_and_digest_matrix() {
    for (raw, method, protocol, kind, hashed, prefix) in [
        (
            &b"GET /file HTTP/1.1\r\n\r\n"[..],
            Method::Get,
            Protocol::Http11,
            ParseKind::ValidRequestLineShape,
            true,
            true,
        ),
        (
            &b"HEAD /file HTTP/1.0\r\n\r\n"[..],
            Method::Head,
            Protocol::Http10,
            ParseKind::ValidRequestLineShape,
            true,
            false,
        ),
        (
            &b"PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"[..],
            Method::Pri,
            Protocol::OtherVersion,
            ParseKind::ValidRequestLineShape,
            true,
            false,
        ),
        (
            &b"CUSTOM /file HTTP/1.1\r\n\r\n"[..],
            Method::OtherToken,
            Protocol::Http11,
            ParseKind::ValidRequestLineShape,
            true,
            false,
        ),
        (
            &b"G@T /file HTTP/1.1\r\n\r\n"[..],
            Method::Invalid,
            Protocol::Http11,
            ParseKind::InvalidRequestLine,
            false,
            false,
        ),
        (
            &b"GET /file BOGUS\r\n\r\n"[..],
            Method::Get,
            Protocol::Invalid,
            ParseKind::InvalidRequestLine,
            false,
            false,
        ),
        (
            &b"GET /file HTTP/1.1 extra\r\n\r\n"[..],
            Method::Get,
            Protocol::Http11,
            ParseKind::InvalidRequestLine,
            false,
            false,
        ),
        (
            &b"GET /file HTTP/1.1"[..],
            Method::Unavailable,
            Protocol::Unavailable,
            ParseKind::IncompleteRequestLine,
            false,
            false,
        ),
        (
            &b"GET /\xff HTTP/1.1\r\n\r\n"[..],
            Method::Get,
            Protocol::Http11,
            ParseKind::InvalidRequestLine,
            false,
            false,
        ),
    ] {
        let out = classify(raw);
        assert_eq!(out.method, method);
        assert_eq!(out.protocol, protocol);
        assert_eq!(out.parse_kind, kind);
        assert_eq!(out.target_sha256.is_some(), hashed);
        assert_eq!(old_prefix_match(raw), prefix);
    }
    let mixed = classify(b"GET /MiXeD?q=SeCrEt HTTP/1.1\r\n\r\n");
    let expected: [u8; 32] = Sha256::digest(b"/MiXeD?q=SeCrEt").into();
    assert_eq!(mixed.target_sha256, Some(expected));
    assert_ne!(
        mixed.target_sha256,
        classify(b"GET /mixed?q=secret HTTP/1.1\r\n\r\n").target_sha256
    );
}

#[test]
fn framing_truncated_and_oversize_are_independent() {
    let partial = classify(b"GET /file HTTP/1.1\r\nHost: synthetic\r\nAccept-Encoding: identity");
    assert!(!partial.delimiter_complete);
    assert!(partial.target_sha256.is_some());
    assert_eq!(partial.host.count, 1);
    assert_eq!(partial.accept_encoding_value, AcceptEncoding::Absent);
    let body = classify(b"GET /file HTTP/1.1\r\n\r\nAccept-Encoding: identity\r\n");
    assert!(body.delimiter_complete);
    assert_eq!(body.accept_encoding_value, AcceptEncoding::Absent);
    let mut exact = b"GET /file HTTP/1.1\r\nX: ".to_vec();
    exact.resize(MAX_BYTES - 4, b'a');
    exact.extend_from_slice(b"\r\n\r\n");
    assert!(classify(&exact).delimiter_complete);
    assert_eq!(classify(&exact).byte_count as usize, MAX_BYTES);
    exact.push(b'x');
    let over = classify(&exact);
    assert_eq!(over.parse_kind, ParseKind::Oversize);
    assert_eq!(over.byte_count as usize, MAX_BYTES);
    assert!(!over.delimiter_complete);
    assert_eq!(over.target_sha256, None);
    assert_eq!(over.syntax, Syntax::NotInspected);
    assert_eq!(old_identity_substring(&exact), None);
    assert_eq!(classify(b"").parse_kind, ParseKind::IncompleteRequestLine);
}

#[test]
fn header_grammar_allowlist_and_binary() {
    let out = classify(b"GET /file HTTP/1.1\r\nhOsT:a\r\nRANGE:bytes=0-0\r\nIF-RANGE:b\r\n!#$%&'*+-.^_`|~:opaque\r\nBad Name:a\r\n folded\r\nNoColon\r\n\r\n");
    assert_eq!(out.host.count, 1);
    assert_eq!(out.range.count, 1);
    assert_eq!(out.if_range.count, 1);
    assert_eq!(out.unknown_header_count, 1);
    assert_eq!(out.syntax, Syntax::InvalidAndFolded);
    assert_eq!(
        classify(b"GET / HTTP/1.1\r\n folded\r\n\r\n").syntax,
        Syntax::Folded
    );
    assert_eq!(
        classify(b"GET / HTTP/1.1\r\nBad\xff:a\r\n\r\n").syntax,
        Syntax::Invalid
    );
    let binary = b"GET /file HTTP/1.1\r\nAccept-Encoding:\xff\r\nX:a\0b\r\n\r\n";
    assert_eq!(
        classify(binary).accept_encoding_value,
        AcceptEncoding::Other
    );
    assert_eq!(classify(binary).syntax, Syntax::Invalid);
    assert_eq!(old_identity_substring(binary), None);
}

#[test]
fn counts_saturate_without_losing_duplicate_semantics() {
    let raw = format!(
        "GET /file HTTP/1.1\r\n{}\r\n",
        "X:a\r\nHost:a\r\nRange:b\r\nIf-Range:c\r\nAccept-Encoding:identity\r\n".repeat(260)
    );
    assert!(raw.len() <= MAX_BYTES);
    let out = classify(raw.as_bytes());
    for count in [
        out.unknown_header_count,
        out.host.count,
        out.range.count,
        out.if_range.count,
        out.accept_encoding.count,
    ] {
        assert_eq!(count, COUNT_CAP);
    }
    assert_eq!(out.accept_encoding_value, AcceptEncoding::Duplicate);
}

#[test]
fn non_allowlist_secrets_equal_length_and_length_only_oracle() {
    // Correct the independent harness oracle without modifying its failed artifact.
    let first = b"GET /fixture HTTP/1.1\r\nX-Secret-A: SYNTHETIC_MARKER_ALPHA\r\n\r\n";
    let second = b"GET /fixture HTTP/1.1\r\nX-Secret-B: SYNTHETIC_MARKER_BRAVO\r\n\r\n";
    let longer = b"GET /fixture HTTP/1.1\r\nX-Secret-B: SYNTHETIC_MARKER_BRAVO_LONG\r\n\r\n";
    assert_eq!(first.len(), second.len());
    let a = classify(first);
    let b = classify(second);
    assert_eq!(a, b); // Includes target digest: non-allowlist secrets are not hashed.
    let mut c = classify(longer);
    assert_eq!(
        usize::from(c.byte_count - b.byte_count),
        longer.len() - second.len()
    );
    c.byte_count = b.byte_count;
    assert_eq!(b, c); // Unequal lengths differ in byte_count only for these inputs.
    for input in [first.as_slice(), second.as_slice(), longer.as_slice()] {
        let safe = format!("{:?}", classify(input));
        for forbidden in [
            "SYNTHETIC_MARKER_ALPHA",
            "SYNTHETIC_MARKER_BRAVO",
            "SYNTHETIC_MARKER_BRAVO_LONG",
            "X-Secret-A",
            "X-Secret-B",
        ] {
            assert!(!safe.contains(forbidden));
        }
    }
}

#[test]
fn formatted_output_never_contains_synthetic_secrets() {
    // Inspect formatted safe output only; raw buffers are never Debug/serde data.
    let marker = "SYNTHETIC_SECRET_7da91";
    let path = "/private/fixture-only?q=SYNTHETIC_SECRET_7da91";
    let raw = format!("GET {path} HTTP/1.1\r\nAccept-Encoding:{marker}\r\nHost:private-host-value\r\nRange:private-range-value\r\nIf-Range:private-validator\r\n{marker}:private-unknown-value\r\n\r\n");
    for input in [
        raw.as_bytes(),
        b"GET /binary-only HTTP/1.1\r\nX:\xff\xfe\r\n\r\n",
    ] {
        let safe = format!("{:?}", classify(input));
        for forbidden in [
            marker,
            path,
            "/private/fixture-only",
            "/binary-only",
            "private-host-value",
            "private-range-value",
            "private-validator",
            "private-unknown-value",
            "GET ",
            "HTTP/1.1",
            "Accept-Encoding:",
        ] {
            assert!(!safe.contains(forbidden));
        }
    }
}
