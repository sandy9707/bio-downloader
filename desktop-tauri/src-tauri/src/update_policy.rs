use futures_util::future::{join, select, Either};
use semver::Version;
use serde::{Deserialize, Serialize};
use std::{fs, future::Future, io::ErrorKind, path::PathBuf, pin::pin};
use tokio::sync::watch;

pub const CHANGED: &str = "更新设置已变化，请重新检查";
const OFFICIAL_ROOT: &str = "https://biodown.ye.aimeals.cn/downloads/lite/tauri";

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Channel { Stable, Preview }

impl Channel {
    fn name(self) -> &'static str {
        match self { Self::Stable => "stable", Self::Preview => "preview" }
    }
    pub fn endpoint(self) -> String { format!("{OFFICIAL_ROOT}/{}/latest.json", self.name()) }
    pub fn accepts(self, v: &Version) -> bool {
        v.build.is_empty() && match self {
            Self::Stable => v.pre.is_empty(),
            Self::Preview => v.pre.as_str().strip_prefix("preview.").is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())),
        }
    }
    pub fn accepts_asset(self, url: &tauri::Url, version: &Version) -> bool {
        let prefix = format!("{OFFICIAL_ROOT}/{}/{version}/", self.name());
        let Some(file) = url.as_str().strip_prefix(&prefix) else { return false; };
        let lower = file.to_ascii_lowercase();
        !file.is_empty() && !file.contains('/') && url.query().is_none() && url.fragment().is_none()
            && !["%2f", "%5c", "%00"].iter().any(|escape| lower.contains(escape))
    }
}

pub struct Candidate<T> { pub channel: Channel, pub version: Version, pub value: T }

pub async fn newest<T, F, Fut>(advanced: bool, fetch: F) -> Result<Option<Candidate<T>>, String>
where F: Fn(Channel) -> Fut, Fut: Future<Output = Result<Option<Candidate<T>>, String>> {
    if !advanced { return fetch(Channel::Stable).await; }
    let (stable, preview) = join(fetch(Channel::Stable), fetch(Channel::Preview)).await;
    match (stable, preview) {
        (Ok(Some(s)), Ok(Some(p))) => Ok(Some(if p.version.cmp_precedence(&s.version).is_gt() { p } else { s })),
        (Ok(Some(candidate)), _) | (_, Ok(Some(candidate))) => Ok(Some(candidate)),
        (Err(error), _) | (_, Err(error)) => Err(error),
        (Ok(None), Ok(None)) => Ok(None),
    }
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq)]
pub struct Mode { pub advanced: bool, pub revision: u64 }

pub struct Policy { marker: PathBuf, state: watch::Sender<Mode> }

impl Policy {
    pub fn load(marker: PathBuf) -> Self {
        let advanced = fs::read(&marker).is_ok_and(|bytes| bytes == b"preview\n");
        Self { marker, state: watch::channel(Mode { advanced, revision: 0 }).0 }
    }
    pub fn mode(&self) -> Mode { *self.state.borrow() }
    pub fn set(&self, advanced: bool, revision: u64) -> Result<Mode, String> {
        let mut result = Ok(());
        // Serialize the preference write with the revision change and final install (Lease::commit).
        self.state.send_if_modified(|mode| {
            if mode.revision != revision { result = Err(CHANGED.into()); return false; }
            if mode.advanced == advanced { return false; }
            let write = if advanced {
                fs::create_dir_all(self.marker.parent().expect("preference directory"))
                    .and_then(|_| fs::write(&self.marker, b"preview\n"))
            } else {
                match fs::remove_file(&self.marker) {
                    Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
                    other => other,
                }
            };
            if write.is_err() {
                result = Err("无法保存高级模式设置，请检查配置目录权限".into());
                if advanced { return false; }
            }
            *mode = Mode { advanced, revision: revision + 1 };
            true
        });
        result.map(|_| self.mode())
    }
    pub fn lease(&self, revision: u64) -> Result<Lease, String> {
        let state = self.state.subscribe();
        let mode = *state.borrow();
        if mode.revision != revision { return Err(CHANGED.into()); }
        Ok(Lease { mode, state })
    }
}

pub struct Lease { pub mode: Mode, state: watch::Receiver<Mode> }
impl Lease {
    pub async fn until_changed<T>(&mut self, work: impl Future<Output = Result<T, String>>) -> Result<T, String> {
        // Dropping the losing future aborts an in-flight manifest or artifact request.
        match select(pin!(self.state.changed()), pin!(work)).await {
            Either::Left(_) => Err(CHANGED.into()),
            Either::Right((result, _)) => result,
        }
    }
    pub fn commit<T>(&self, apply: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
        let current = self.state.borrow();
        if *current != self.mode { return Err(CHANGED.into()); }
        let result = apply();
        drop(current);
        result
    }
}
