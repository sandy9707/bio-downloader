#[path = "../../../../src-tauri/src/update_policy.rs"]
mod policy;
use policy::{newest, Candidate, Channel, Policy};
use std::{env, fs, path::PathBuf};
use tauri::{test::{mock_builder, mock_context, noop_assets}, Url};
use tauri_plugin_updater::UpdaterExt;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = env::args().skip(1).collect();
    if args.len() != 4 && args.len() != 6 { return Err("expected loopback URL, test public key, disposable app executable, installed version [, stable|advanced, action]".into()); }
    let url: Url = args[0].parse()?;
    if url.scheme() != "http" || url.host_str() != Some("127.0.0.1") || url.port().is_none() { return Err("use the loopback QA feed".into()); }
    let key = PathBuf::from(&args[1]);
    let executable = PathBuf::from(&args[2]);
    let mut context = mock_context(noop_assets());
    context.package_info_mut().version = args[3].parse()?;
    context.config_mut().plugins.0.insert("updater".into(), serde_json::json!({
        "pubkey": fs::read_to_string(&key)?.trim(), "requireSignedVersion": true,
        "endpoints": [url.as_str()], "dangerousInsecureTransportProtocol": true
    }));
    let app = mock_builder().plugin(tauri_plugin_updater::Builder::new().build()).build(context)?;
    tauri::async_runtime::block_on(async {
        if args.len() == 4 {
            let updater = app.handle().updater_builder().executable_path(executable).build()?;
            if let Some(update) = updater.check().await? {
                println!("Installing {}", update.version);
                update.download_and_install(|_, _| {}, || {}).await?;
            } else { println!("Already current"); }
            return Ok(());
        }
        let advanced = match args[4].as_str() { "stable" => false, "advanced" => true, _ => return Err("invalid mode".into()) };
        let action = args[5].as_str();
        let policy = Policy::load(key.with_extension("opt-in"));
        let mode = policy.set(advanced, policy.mode().revision)?;
        let mut lease = policy.lease(mode.revision)?;
        let origin = url.origin();
        let fetch = |channel: Channel| {
            let executable = executable.clone();
            let app = app.handle();
            let origin = &origin;
            async move {
                let official: Url = channel.endpoint().parse().unwrap();
                let endpoint = format!("{}{}", origin.ascii_serialization(), official.path()).parse().unwrap();
                let updater = app.updater_builder().executable_path(executable).endpoints(vec![endpoint]).map_err(|e| e.to_string())?
                    .version_comparator(move |current, remote| channel.accepts(&remote.version) && remote.version.cmp_precedence(&current).is_gt())
                    .build().map_err(|e| e.to_string())?;
                let Some(update) = updater.check().await.map_err(|e| e.to_string())? else { return Ok(None); };
                let version = update.version.parse().map_err(|_| "invalid version")?;
                let fixture = &update.download_url;
                // Only the host/port is remapped in QA. Exercise the production asset path gate.
                let public = official.join(fixture.path()).map_err(|_| "invalid fixture path")?;
                if &fixture.origin() != origin || fixture.query().is_some() || fixture.fragment().is_some() || !channel.accepts_asset(&public, &version) {
                    return Err("fixture asset not in its official channel/version directory".into());
                }
                Ok(Some(Candidate {channel, version, value:update}))
            }
        };
        let result = lease.until_changed(newest(advanced, fetch)).await?;
        let Some(candidate) = result else { println!("Already current"); return Ok(()); };
        println!("Offer {:?} {}", candidate.channel, candidate.version);
        if action == "check" { return Ok(()); }
        let update = candidate.value;
        let mut revoked = false;
        let download = async {
            update.download(|_, _| {
                if action == "revoke-downloading" && !revoked { policy.set(false, mode.revision).unwrap(); revoked = true; }
            }, || {}).await.map_err(|e| e.to_string())
        };
        let bytes = lease.until_changed(download).await?;
        if action == "revoke-verified" { policy.set(false, mode.revision)?; }
        if !matches!(action, "install" | "revoke-downloading" | "revoke-verified") { return Err("invalid action".into()); }
        lease.commit(|| update.install(bytes).map_err(|e| e.to_string()))?;
        println!("Installed {}", update.version);
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use semver::Version;

    #[test]
    fn published_versions_and_asset_origins() {
        let stable = Channel::Stable;
        let preview = Channel::Preview;
        let versions: Vec<Version> = ["0.2.2", "0.2.3-preview.1", "0.2.3-preview.2", "0.2.3-preview.10", "0.2.3"]
            .iter().map(|s| s.parse().unwrap()).collect();
        assert!(versions.windows(2).all(|pair| pair[0].cmp_precedence(&pair[1]).is_lt()));
        assert!(!stable.accepts(&versions[1]));
        assert!(!preview.accepts(&versions[4]));
        assert!(!preview.accepts(&"0.2.3-rc.1".parse().unwrap()));
        assert!(!stable.accepts(&"0.2.3+1".parse().unwrap()));
        let url = "https://biodown.ye.aimeals.cn/downloads/lite/tauri/preview/0.2.3-preview.1/Lite.exe";
        assert!(preview.accepts_asset(&url.parse().unwrap(), &versions[1]));
        for invalid in [url.replace("https:", "http:"), url.replace("biodown.", "other."), url.replace("/preview/", "/stable/"),
                        url.replace("-preview.1/", "-preview.2/"), format!("{url}?cache=1"), url.replace("Lite.exe", "%2Fother.exe")] {
            assert!(!preview.accepts_asset(&invalid.parse().unwrap(), &versions[1]));
        }
    }

    #[test]
    fn mode_revision_fences_old_requests_after_reenable() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("opt-in");
        let policy = Policy::load(path.clone());
        assert!(!policy.mode().advanced);
        let enabled = policy.set(true, 0).unwrap();
        let old = policy.lease(enabled.revision).unwrap();
        assert!(Policy::load(path.clone()).mode().advanced);
        let off = policy.set(false, enabled.revision).unwrap();
        assert!(!Policy::load(path.clone()).mode().advanced);
        assert!(policy.set(true, enabled.revision).is_err());
        policy.set(true, off.revision).unwrap();
        assert!(policy.lease(enabled.revision).is_err());
        assert!(old.commit::<()>(|| panic!("obsolete install must not run")).is_err());
        fs::write(&path, b"invalid").unwrap();
        assert!(!Policy::load(path).mode().advanced);
    }
}
