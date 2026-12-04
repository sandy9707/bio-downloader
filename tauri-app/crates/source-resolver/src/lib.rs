use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Access {
    Public,
    Controlled,
    Withdrawn,
    Unavailable,
    Unknown,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Source {
    pub source_name: String,
    pub url: String,
    pub protocol: String,
    pub pending: bool,
    pub available: bool,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileMetadata {
    pub run: String,
    pub filename: String,
    pub source_name: String,
    pub size: Option<u64>,
    pub md5: Option<String>,
    pub library_layout: Option<String>,
    pub mate: Option<u8>,
    pub sources: Vec<Source>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    #[serde(default, skip_serializing_if="Vec::is_empty")]
    pub remaining_runs: Vec<String>,
    pub accession: String,
    pub access: Access,
    pub official_url: String,
    pub application_url: Option<String>,
    pub runs: Vec<String>,
    pub files: Vec<FileMetadata>,
    pub expected_files: Option<usize>,
    pub partial: bool,
    pub warnings: Vec<String>,
}
/// Internal Rust error classification; never serialized into the IPC protocol.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum DenialReason {
    #[error("non-200 metadata response; redirect not followed")]
    HttpStatus,
    #[error("authentication/challenge response header")]
    ResponseHeader,
    #[error("explicit verification/challenge HTML/body")]
    OtherChallenge,
    #[error("explicit browser verification")]
    BrowserVerification,
}

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("metadata schema: {0}")]
    Schema(String),
    #[error("provider refused metadata: HTTP {0}")]
    Status(u16),
    #[error("provider verification/access challenge")]
    Blocked,
    #[error("metadata denied at {url}: HTTP {status}, {reason}")]
    Denied {
        url: String,
        status: u16,
        reason: DenialReason,
    },
    #[error("metadata exceeds size limit")]
    TooLarge,
    #[error("unsupported accession; supported: SRR/ERR/DRR and HRA projects")]
    Unsupported,
    #[error("HTTP transport: {0}")]
    Http(#[from] reqwest::Error),
}
pub type Result<T> = std::result::Result<T, Error>;
mod collections;
mod gsa;
mod huggingface;
mod http;
mod probe;
mod project_probe;
pub mod sources;
pub use probe::{
    probe_source, probe_source_with_proxy, ProbeError, ProbeRequest, ProbeResult, ProbeValidator,
};
pub use project_probe::{check_run_source, RunSourceCheckResult, RunSourceFile};
pub use sources::{check_run_source_with_context, QueryMode};
pub mod parse;
pub use http::{NetworkConfig, Resolver, Route};
