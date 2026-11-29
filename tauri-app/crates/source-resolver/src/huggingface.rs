use crate::{
    collections::manifest,
    parse::{file, source},
    Error, Manifest, Resolver, Result,
};
use reqwest::Url;
use serde::Deserialize;
use std::collections::HashSet;

#[derive(Deserialize)]
struct Info {
    id: String,
    sha: String,
    private: bool,
    gated: serde_json::Value,
    siblings: Vec<RepoFile>,
}
#[derive(Deserialize)]
struct RepoFile {
    rfilename: String,
    size: u64,
}

fn invalid() -> Error {
    Error::Schema("invalid public repository metadata".into())
}
fn repo_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 196
        && id.split('/').count() <= 2
        && id.split('/').all(|s| {
            !s.is_empty()
                && !s.starts_with('.')
                && !s.ends_with('.')
                && !s.contains("..")
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b".-_".contains(&b))
        })
}

impl Resolver {
    pub(crate) async fn resolve_huggingface(&self, spec: &str) -> Result<Manifest> {
        let (kind, id) = spec.split_once(':').ok_or(Error::Unsupported)?;
        if !repo_id(id) || !matches!(kind, "auto" | "models" | "datasets") {
            return Err(Error::Unsupported);
        }
        let mut kind = if kind == "auto" { "models" } else { kind };
        let url = |kind: &str| format!("https://huggingface.co/api/{kind}/{id}?blobs=true");
        let info = match self.get(&url(kind)).await {
            Err(
                Error::Denied {
                    status: 401 | 404, ..
                }
                | Error::Status(401 | 404),
            ) if spec.starts_with("auto:") => {
                kind = "datasets";
                self.get(&url(kind)).await?
            }
            other => other?,
        };
        let repo: Info = serde_json::from_str(&info).map_err(|_| invalid())?;
        if !repo.id.eq_ignore_ascii_case(id)
            || !repo_id(&repo.id)
            || repo.sha.len() != 40
            || !repo.sha.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err(invalid());
        }
        let prefix = if kind == "datasets" { "datasets/" } else { "" };
        let home = format!("https://huggingface.co/{prefix}{}", repo.id);
        let mut m = manifest(&format!("{kind}/{}", repo.id), home.clone());
        if repo.private || repo.gated != serde_json::Value::Bool(false) {
            m.access = crate::Access::Controlled;
            m.application_url = Some(home);
            return Ok(m);
        }
        let base = Url::parse(&format!("{home}/resolve/{}/", repo.sha)).map_err(|_| invalid())?;
        let mut names = HashSet::new();
        for item in repo.siblings {
            let path = &item.rfilename;
            if path.len() > 2048
                || path.chars().any(char::is_control)
                || path.contains('\\')
                || path
                    .split('/')
                    .any(|s| s.is_empty() || s == "." || s == "..")
                || !names.insert(path.clone())
            {
                return Err(invalid());
            }
            let mut url = base.clone();
            url.path_segments_mut()
                .map_err(|_| invalid())?
                .pop_if_empty()
                .extend(path.split('/'));
            // Include the repository-relative path in the row so nested files with matching basenames remain distinguishable.
            let (folder, name) = path.rsplit_once('/').unwrap_or(("", path));
            let display = if folder.is_empty() {
                repo.id.clone()
            } else {
                format!("{}/{folder}", repo.id)
            };
            let mut object = file(&display, name, "Hugging Face");
            object.size = Some(item.size);
            let mut candidate = source(url.as_str(), "Hugging Face");
            candidate.pending = false;
            candidate.available = true;
            object.sources.push(candidate);
            m.files.push(object);
        }
        m.expected_files = Some(m.files.len());
        Ok(m)
    }
}
