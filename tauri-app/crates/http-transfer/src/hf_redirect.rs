use reqwest::{redirect::Policy, Url};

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

pub(crate) fn policy() -> Policy {
    Policy::custom(|attempt| {
        let url = attempt.url();
        let allowed_authority = matches!(
            url.authority(),
            "huggingface.co"
                | "cas-bridge.xethub.hf.co"
                | "cdn-lfs.hf.co"
                | "cdn-lfs-us-1.hf.co"
                | "cdn-lfs-eu-1.hf.co"
                | "cdn-lfs-us-1.huggingface.co"
                | "cdn-lfs.huggingface.co"
        );
        if attempt.previous().len() <= 4
            && attempt.previous().first().is_some_and(pinned_file)
            && url.scheme() == "https"
            && allowed_authority
        {
            attempt.follow()
        } else {
            attempt.stop()
        }
    })
}
