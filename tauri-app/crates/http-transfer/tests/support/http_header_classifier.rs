//! Standalone test-only evidence classifier; not an HTTP validator or a gate.
//! No source strings/bytes survive in the returned schema. Never wire this into
//! existing fixtures without separate authorization. Digest is not authentication.
#![cfg(test)]

use sha2::{Digest, Sha256};

pub const MAX_BYTES: usize = 16 * 1024;
pub const COUNT_CAP: u8 = u8::MAX;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Method {
    Get,
    Head,
    Pri,
    OtherToken,
    Invalid,
    Unavailable,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Protocol {
    Http10,
    Http11,
    OtherVersion,
    Invalid,
    Unavailable,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ParseKind {
    ValidRequestLineShape,
    InvalidRequestLine,
    IncompleteRequestLine,
    Oversize,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Syntax {
    CleanCompleteLines,
    Invalid,
    Folded,
    InvalidAndFolded,
    NotInspected,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AcceptEncoding {
    Absent,
    Identity,
    Other,
    Duplicate,
}
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct HeaderCount {
    pub present: bool,
    pub count: u8,
}
impl HeaderCount {
    fn increment(&mut self) {
        self.present = true;
        self.count = self.count.saturating_add(1);
    }
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Classification {
    pub method: Method,
    pub protocol: Protocol,
    pub parse_kind: ParseKind,
    /// Framing only: not a claim of HTTP validity. First delimiter wins.
    pub delimiter_complete: bool,
    pub byte_count: u16,
    pub target_sha256: Option<[u8; 32]>,
    pub accept_encoding: HeaderCount,
    pub range: HeaderCount,
    pub if_range: HeaderCount,
    pub host: HeaderCount,
    pub unknown_header_count: u8,
    pub syntax: Syntax,
    pub accept_encoding_value: AcceptEncoding,
}

fn tchar(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b)
}
fn crlf(bytes: &[u8]) -> Option<usize> {
    bytes.windows(2).position(|w| w == b"\r\n")
}
fn trim_ows(mut value: &[u8]) -> &[u8] {
    while matches!(value.first(), Some(b' ' | b'\t')) {
        value = &value[1..];
    }
    while matches!(value.last(), Some(b' ' | b'\t')) {
        value = &value[..value.len() - 1];
    }
    value
}

pub fn classify(raw: &[u8]) -> Classification {
    let mut out = Classification {
        method: Method::Unavailable,
        protocol: Protocol::Unavailable,
        parse_kind: ParseKind::IncompleteRequestLine,
        delimiter_complete: false,
        byte_count: raw.len().min(MAX_BYTES) as u16,
        target_sha256: None,
        accept_encoding: HeaderCount::default(),
        range: HeaderCount::default(),
        if_range: HeaderCount::default(),
        host: HeaderCount::default(),
        unknown_header_count: 0,
        syntax: Syntax::NotInspected,
        accept_encoding_value: AcceptEncoding::Absent,
    };
    // Reject before scanning/hashing/copying. No unbounded work on oversize input.
    if raw.len() > MAX_BYTES {
        out.parse_kind = ParseKind::Oversize;
        return out;
    }
    let delimiter = raw.windows(4).position(|w| w == b"\r\n\r\n");
    out.delimiter_complete = delimiter.is_some();
    let Some(line_end) = crlf(raw) else {
        return out;
    };
    let mut fields = raw[..line_end].split(|b| *b == b' ');
    let method = fields.next().unwrap_or_default();
    let target = fields.next().unwrap_or_default();
    let version = fields.next().unwrap_or_default();
    let three_fields = fields.next().is_none();
    let method_valid = !method.is_empty() && method.iter().copied().all(tchar);
    out.method = if !method_valid {
        Method::Invalid
    } else {
        match method {
            b"GET" => Method::Get,
            b"HEAD" => Method::Head,
            b"PRI" => Method::Pri,
            _ => Method::OtherToken,
        }
    };
    let version_valid = version.len() == 8
        && version.starts_with(b"HTTP/")
        && version[5].is_ascii_digit()
        && version[6] == b'.'
        && version[7].is_ascii_digit();
    out.protocol = match version {
        b"HTTP/1.0" => Protocol::Http10,
        b"HTTP/1.1" => Protocol::Http11,
        _ if version_valid => Protocol::OtherVersion,
        _ => Protocol::Invalid,
    };
    // Conservative shape only, not URI validation. Never hash an ambiguous,
    // incomplete, binary or invalid request line, even if target looks valid.
    if three_fields
        && method_valid
        && version_valid
        && !target.is_empty()
        && target.iter().all(|b| (0x21..=0x7e).contains(b))
    {
        out.parse_kind = ParseKind::ValidRequestLineShape;
        out.target_sha256 = Some(Sha256::digest(target).into());
    } else {
        out.parse_kind = ParseKind::InvalidRequestLine;
    }

    let end = delimiter.map_or(raw.len(), |n| n + 2);
    let mut remaining = &raw[(line_end + 2).min(end)..end];
    let mut invalid = false;
    let mut folded = false;
    while let Some(n) = crlf(remaining) {
        let line = &remaining[..n];
        remaining = &remaining[n + 2..];
        if matches!(line.first(), Some(b' ' | b'\t')) {
            folded = true;
            continue;
        }
        let Some(colon) = line.iter().position(|b| *b == b':') else {
            invalid = true;
            continue;
        };
        let name = &line[..colon];
        if name.is_empty() || !name.iter().copied().all(tchar) {
            invalid = true;
            continue;
        }
        let value = &line[colon + 1..];
        // obs-text (including invalid UTF-8) is byte data, never converted.
        if value
            .iter()
            .any(|b| (*b < 0x20 && *b != b'\t') || *b == 0x7f)
        {
            invalid = true;
        }
        // ASCII-normalized comparison, no allocation and no substring search.
        if name.eq_ignore_ascii_case(b"accept-encoding") {
            out.accept_encoding.increment();
            out.accept_encoding_value = if out.accept_encoding.count > 1 {
                AcceptEncoding::Duplicate
            } else if trim_ows(value).eq_ignore_ascii_case(b"identity") {
                AcceptEncoding::Identity
            } else {
                AcceptEncoding::Other
            };
        } else if name.eq_ignore_ascii_case(b"range") {
            out.range.increment();
        } else if name.eq_ignore_ascii_case(b"if-range") {
            out.if_range.increment();
        } else if name.eq_ignore_ascii_case(b"host") {
            out.host.increment();
        } else {
            out.unknown_header_count = out.unknown_header_count.saturating_add(1);
        }
    }
    // Incomplete trailing bytes are intentionally not counted as a header.
    // Consult delimiter_complete independently of syntax of complete lines.
    out.syntax = match (invalid, folded) {
        (false, false) => Syntax::CleanCompleteLines,
        (true, false) => Syntax::Invalid,
        (false, true) => Syntax::Folded,
        (true, true) => Syntax::InvalidAndFolded,
    };
    out
}

/// Exact local_http historical assertion; not a relaxed replacement gate.
pub fn old_prefix_match(raw: &[u8]) -> bool {
    raw.starts_with(b"GET /file HTTP/1.1\r\n")
}

/// Exact historical UTF-8 + ASCII lowercase + substring predicate.
/// None means the UTF-8 precondition failed (the old helper would panic),
/// or input exceeded this module's cap. Never retain/format its raw input.
pub fn old_identity_substring(raw: &[u8]) -> Option<bool> {
    if raw.len() > MAX_BYTES || std::str::from_utf8(raw).is_err() {
        return None;
    }
    Some(
        raw.windows(b"accept-encoding: identity\r\n".len())
            .any(|w| w.eq_ignore_ascii_case(b"accept-encoding: identity\r\n")),
    )
}
