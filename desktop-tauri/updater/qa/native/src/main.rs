use std::{env, fs, path::PathBuf};
use tauri::test::{mock_builder, mock_context, noop_assets};
use tauri_plugin_updater::UpdaterExt;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = env::args().skip(1).collect();
    if args.len() != 4 { return Err("expected URL, public key, disposable app executable, installed version".into()); }
    let url = &args[0];
    if !url.starts_with("http://127.0.0.1:") { return Err("use the loopback QA feed".into()); }
    let mut context = mock_context(noop_assets());
    context.package_info_mut().version = args[3].parse()?;
    context.config_mut().plugins.0.insert("updater".into(), serde_json::json!({
        "pubkey": fs::read_to_string(&args[1])?.trim(), "requireSignedVersion": true,
        "endpoints": [url], "dangerousInsecureTransportProtocol": true
    }));
    let app = mock_builder().plugin(tauri_plugin_updater::Builder::new().build()).build(context)?;
    tauri::async_runtime::block_on(async {
        let updater = app.handle().updater_builder().executable_path(PathBuf::from(&args[2])).build()?;
        if let Some(update) = updater.check().await? {
            println!("Installing {}", update.version);
            update.download_and_install(|_, _| {}, || {}).await?;
        } else { println!("Already current"); }
        Ok(())
    })
}
