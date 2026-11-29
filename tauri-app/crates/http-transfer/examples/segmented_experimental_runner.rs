//! Normal, default-off synthetic CLI. No production wiring or publication.
#[cfg(unix)]
mod runner {
    use http_transfer::{
        budgeted_range_reader::segment_staging_writer::{
            ExperimentalOutputError, Md5Evidence, SyntheticTempOwner,
        },
        range_foundation::PlanPolicy,
        request_budget_http_adapter::ExperimentalSession,
        CancellationToken,
    };
    use serde_json::{json, Value};
    use sha2::{Digest, Sha256};
    use std::{ffi::OsString, path::PathBuf, time::Duration};

    #[derive(Clone, Copy)]
    enum Failure {
        Arguments,
        Url,
        Size,
        Md5,
        UnsafePath,
        Output,
        Runtime,
        Session,
        Probe,
        Stage,
        Timeout,
        Assembly,
    }
    impl Failure {
        fn code(self) -> &'static str {
            match self {
                Self::Arguments => "invalid_arguments",
                Self::Url => "invalid_url",
                Self::Size => "invalid_size",
                Self::Md5 => "invalid_md5",
                Self::UnsafePath => "unsafe_path",
                Self::Output => "output_rejected",
                Self::Runtime => "runtime_failed",
                Self::Session => "session_failed",
                Self::Probe => "probe_failed",
                Self::Stage => "stage_failed",
                Self::Timeout => "network_timeout",
                Self::Assembly => "assembly_failed",
            }
        }
        fn phase(self) -> &'static str {
            match self {
                Self::Arguments | Self::Url | Self::Size | Self::Md5 => "arguments",
                Self::UnsafePath | Self::Output => "output",
                Self::Runtime | Self::Session => "setup",
                Self::Probe | Self::Stage | Self::Timeout => "network",
                Self::Assembly => "assembly",
            }
        }
    }
    struct Options {
        parent: PathBuf,
        // Validated once, private and never replaced; registration parses these
        // same bytes and then holds its immutable parsed locator for every GET.
        url: String,
        bytes: u64,
        md5: Option<[u8; 16]>,
    }
    fn decimal(s: &str) -> bool {
        !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
    }
    fn url(raw: String) -> Result<String, Failure> {
        // Exact anchored grammar: ^http://127[.]0[.]0[.]1:[0-9]+/synthetic$
        // No regex dependency: strip exact prefix/suffix, then ASCII decimal only.
        let port = raw
            .strip_prefix("http://127.0.0.1:")
            .and_then(|s| s.strip_suffix("/synthetic"))
            .filter(|s| decimal(s))
            .ok_or(Failure::Url)?;
        let port: u16 = port.parse().map_err(|_| Failure::Url)?;
        if port == 0 {
            return Err(Failure::Url);
        }
        let parsed = reqwest::Url::parse(&raw).map_err(|_| Failure::Url)?;
        if parsed.scheme() != "http"
            || parsed.host_str() != Some("127.0.0.1")
            || parsed.port_or_known_default() != Some(port)
            || parsed.path() != "/synthetic"
            || !parsed.username().is_empty()
            || parsed.query().is_some()
            || parsed.fragment().is_some()
            || parsed.as_str()
                != format!(
                    "http://127.0.0.1{}/synthetic",
                    if port == 80 {
                        String::new()
                    } else {
                        format!(":{port}")
                    }
                )
        {
            return Err(Failure::Url);
        }
        Ok(raw)
    }
    fn parse(args: Vec<OsString>) -> Result<Options, Failure> {
        let mut parent = None;
        let mut locator = None;
        let mut bytes = None;
        let mut md5 = None;
        let mut iter = args.into_iter();
        while let Some(flag) = iter.next() {
            let value = iter.next().ok_or(Failure::Arguments)?;
            let slot = match flag.to_str() {
                Some("--experimental-output-parent") => &mut parent,
                Some("--url") => &mut locator,
                Some("--expected-bytes") => &mut bytes,
                Some("--expected-md5") => &mut md5,
                _ => return Err(Failure::Arguments),
            };
            if slot.replace(value).is_some() {
                return Err(Failure::Arguments);
            }
        }
        let parent = PathBuf::from(parent.ok_or(Failure::Arguments)?);
        let raw = parent.as_os_str().as_encoded_bytes();
        if raw.len() > 4096
            || !raw.starts_with(b"/")
            || raw.len() < 2
            || raw[1..].split(|b| *b == b'/').count() > 64
            || raw[1..]
                .split(|b| *b == b'/')
                .any(|c| c.is_empty() || c == b"." || c == b".." || c.contains(&0))
        {
            return Err(Failure::Arguments);
        }
        let locator = url(locator
            .ok_or(Failure::Arguments)?
            .into_string()
            .map_err(|_| Failure::Url)?)?;
        let size = bytes
            .ok_or(Failure::Arguments)?
            .into_string()
            .map_err(|_| Failure::Size)?;
        if !decimal(&size) {
            return Err(Failure::Size);
        }
        let bytes = size.parse().map_err(|_| Failure::Size)?;
        if !(16 * 1024 * 1024..=32 * 1024 * 1024).contains(&bytes) {
            return Err(Failure::Size);
        }
        let md5 = md5
            .map(|s| {
                let s = s.into_string().map_err(|_| Failure::Md5)?;
                if s.len() != 32 || !s.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return Err(Failure::Md5);
                }
                let mut result = [0u8; 16];
                for (i, value) in result.iter_mut().enumerate() {
                    *value =
                        u8::from_str_radix(&s[2 * i..2 * i + 2], 16).map_err(|_| Failure::Md5)?;
                }
                Ok(result)
            })
            .transpose()?;
        Ok(Options {
            parent,
            url: locator,
            bytes,
            md5,
        })
    }
    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }
    fn execute(
        o: Options,
        leaf: &mut Option<String>,
        object: &mut Option<String>,
    ) -> Result<Value, Failure> {
        let owner =
            SyntheticTempOwner::create_experimental_output(&o.parent).map_err(|e| match e {
                ExperimentalOutputError::UnsafePath => Failure::UnsafePath,
                _ => Failure::Output,
            })?;
        *leaf = Some(owner.experimental_leaf_label().to_owned());
        let mut identity = Sha256::new();
        identity.update(b"segmented-experimental-object-v1");
        // Decode only the internally generated nonce, never locator/path/headers.
        let nonce_hex = owner
            .experimental_leaf_label()
            .trim_start_matches("segmented-experiment-");
        let mut nonce = [0u8; 16];
        for (i, byte) in nonce.iter_mut().enumerate() {
            *byte = u8::from_str_radix(&nonce_hex[2 * i..2 * i + 2], 16)
                .map_err(|_| Failure::Output)?;
        }
        identity.update(nonce);
        *object = Some(hex(&identity.finalize()));
        let token = CancellationToken::new();
        let root = owner.fresh_root(&token).map_err(|_| Failure::Output)?;
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|_| Failure::Runtime)?;
        runtime.block_on(async {
            let session = ExperimentalSession::new(2, 2, 2).map_err(|_| Failure::Session)?;
            let registered = session.register_resource(&o.url).map_err(|_| Failure::Session)?;
            // One deadline covers probe + both ranges. Synchronous filesystem
            // syscalls may block polling; this is not syscall interruption.
            let deadline = tokio::time::Instant::now() + Duration::from_secs(45);
            let resource = match tokio::time::timeout_at(deadline, registered.probe(o.bytes, &token)).await {
                Ok(r) => r.map_err(|_| Failure::Probe)?,
                Err(_) => { token.cancel(); return Err(Failure::Timeout); }
            };
            let pair = match tokio::time::timeout_at(deadline, resource.stage_two_held(&root, PlanPolicy { enabled: true, ..Default::default() }, &token)).await {
                Ok(r) => r.map_err(|_| Failure::Stage)?,
                Err(_) => { token.cancel(); return Err(Failure::Timeout); }
            };
            let proof = pair.assemble(o.md5, &token).map_err(|_| Failure::Assembly)?;
            let (md5_status, actual_md5) = match proof.md5_evidence() {
                Md5Evidence::NotRequested => ("not_requested", None),
                Md5Evidence::Verified { actual } => ("verified", Some(hex(&actual))),
            };
            Ok(json!({"schema":1,"status":"assembly_verified_unpublished","object_id_sha256":object,"leaf":leaf,"bytes":proof.total(),"whole_sha256":hex(proof.sha256()),"md5_status":md5_status,"actual_md5":actual_md5,"published":false,"production_owner":false}))
        })
    }
    pub fn main() -> std::process::ExitCode {
        // Do not allow a panic payload to disclose input. OS termination need not
        // emit JSON; no signal handler or cooperative Ctrl-C claim is made.
        std::panic::set_hook(Box::new(|_| eprintln!("runner_internal_failure")));
        let args: Vec<_> = std::env::args_os().skip(1).collect();
        if args.len() == 1 && args[0] == "--help" {
            println!("Experimental synthetic runner: --experimental-output-parent ABSOLUTE_DIRECTORY --url LOOPBACK_SYNTHETIC_URL --expected-bytes N [--expected-md5 HEX32]");
            return std::process::ExitCode::SUCCESS;
        }
        let mut leaf = None;
        let mut object = None;
        match parse(args).and_then(|o| execute(o, &mut leaf, &mut object)) {
            Ok(value) => {
                println!("{value}");
                std::process::ExitCode::SUCCESS
            }
            Err(e) => {
                println!(
                    "{}",
                    json!({"schema":1,"status":"failed","phase":e.phase(),"error_code":e.code(),"object_id_sha256":object,"leaf":leaf,"partial_may_exist":true,"published":false,"production_owner":false})
                );
                std::process::ExitCode::FAILURE
            }
        }
    }
}
#[cfg(unix)]
fn main() -> std::process::ExitCode {
    runner::main()
}
#[cfg(not(unix))]
fn main() -> std::process::ExitCode {
    println!("{{\"schema\":1,\"status\":\"failed\",\"error_code\":\"unsupported_platform\",\"published\":false}}");
    std::process::ExitCode::FAILURE
}
