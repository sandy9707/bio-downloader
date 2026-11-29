$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
$registry='C:\Users\we\.cargo\registry\src'
$dirs=Get-ChildItem $registry -Directory | ForEach-Object {Get-ChildItem $_.FullName -Directory | Where-Object {$_.Name -match '^(tauri|winres|embed-resource|rustc_version|rustversion|proc-macro2|quote|anyhow|wry|webview2|static_vcruntime|vswhom)'}}
foreach($dir in $dirs){Get-ChildItem $dir.FullName -Recurse -File -Include '*.rs','Cargo.toml' | Select-String -Pattern 'rustup','rust-src','--print.*sysroot','Command::new\("rustc"' | ForEach-Object {"$($_.Path):$($_.LineNumber):$($_.Line.Trim())"}}
Write-Output 'ENVIRONMENT_RUST_ONLY'
Get-ChildItem Env: | Where-Object {$_.Name -match '^(RUST|CARGO)'} | ForEach-Object {"$($_.Name)=$($_.Value)"}
Write-Output 'COMMAND_PATHS_ONLY'
Get-Command rustc,rustup,cargo -All -ErrorAction SilentlyContinue | Select-Object Name,Source | ConvertTo-Json
exit 0
