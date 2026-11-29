use source_resolver::{NetworkConfig, Resolver};
use std::time::Duration;
#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let id = std::env::args().nth(1).ok_or("usage: manifest ACCESSION")?;
    let timeout = Duration::from_secs(20);
    let network = if id.starts_with("HF:") { NetworkConfig::system(timeout) } else { NetworkConfig::direct(timeout) };
    let resolver = Resolver::new(network)?;
    let mut manifest = resolver.resolve(&id).await?;
    manifest
        .files
        .sort_by_key(|f| (f.size.unwrap_or(u64::MAX), f.filename.clone()));
    println!("{}", serde_json::to_string_pretty(&manifest)?);
    Ok(())
}
