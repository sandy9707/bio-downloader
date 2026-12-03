use reqwest::{redirect::Policy, Url};
use std::net::IpAddr;

#[allow(dead_code)]
pub(crate) fn pinned_file(url: &Url) -> bool {
    if url.scheme() != "https"
        || url.authority() != "huggingface.co"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return false;
    }
    let parts: Vec<_> = url.path_segments().into_iter().flatten().collect();
    parts.iter().enumerate().any(|(index, part)| {
        (1..=3).contains(&index)
            && *part == "resolve"
            && parts.len() > index + 2
            && parts[index + 1].len() == 40
            && parts[index + 1].bytes().all(|b| b.is_ascii_hexdigit())
    })
}

fn is_disallowed_redirect_host(host: &str) -> bool {
    let clean = host.trim_matches(|c| c == '[' || c == ']').to_ascii_lowercase();
    if clean.is_empty()
        || clean == "localhost"
        || clean.ends_with(".localhost")
        || clean.ends_with(".local")
        || clean.ends_with(".internal")
    {
        return true;
    }
    if let Ok(ip) = clean.parse::<IpAddr>() {
        return match ip {
            IpAddr::V4(v4) => {
                v4.is_loopback()
                    || v4.is_private()
                    || v4.is_link_local()
                    || v4.is_unspecified()
                    || v4.is_broadcast()
                    || (v4.octets()[0] == 100 && (v4.octets()[1] & 0b1100_0000) == 0b0100_0000)
            }
            IpAddr::V6(v6) => {
                v6.is_loopback()
                    || v6.is_unspecified()
                    || (v6.segments()[0] & 0xfe00) == 0xfc00
                    || (v6.segments()[0] & 0xffc0) == 0xfe80
            }
        };
    }
    false
}

pub(crate) fn policy() -> Policy {
    Policy::custom(|attempt| {
        if attempt.previous().len() > 5 {
            return attempt.stop();
        }
        let url = attempt.url();
        if !url.username().is_empty() || url.password().is_some() {
            return attempt.stop();
        }
        let Some(host) = url.host_str() else {
            return attempt.stop();
        };
        if is_disallowed_redirect_host(host) {
            return attempt.stop();
        }
        let started_https = attempt
            .previous()
            .first()
            .is_some_and(|u| u.scheme() == "https");
        let scheme_ok = if started_https {
            url.scheme() == "https"
        } else {
            matches!(url.scheme(), "http" | "https")
        };
        if scheme_ok {
            attempt.follow()
        } else {
            attempt.stop()
        }
    })
}
