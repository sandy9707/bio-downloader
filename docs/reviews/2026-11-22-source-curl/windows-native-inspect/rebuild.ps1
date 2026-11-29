$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
$r='C:\Users\we\AppData\Local\Temp\biodl-native-20261122-2058-6c7a9e'; $tool='C:\Users\we\.rustup\toolchains\stable-x86_64-pc-windows-msvc\bin'
$env:TEMP="$r\tmp"; $env:TMP=$env:TEMP; $env:CARGO_HOME="$r\cargo-home"; $env:CARGO_TARGET_DIR="$r\target"; $env:CARGO_NET_OFFLINE='true'
$env:RUSTUP_AUTO_INSTALL='0'; $env:RUSTUP_TOOLCHAIN='stable-x86_64-pc-windows-msvc'
$env:RUSTC="$tool\rustc.exe"; $env:RUSTDOC="$tool\rustdoc.exe"; $env:Path="$tool;"+(($env:Path -split ';' | Where-Object {$_ -notmatch '\.cargo\\bin'}) -join ';')
& $env:RUSTC --version
Set-Location "$r\source\desktop-tauri\src-tauri"
& "$tool\cargo.exe" build --release --offline --locked
if($LASTEXITCODE){throw "cargo failed $LASTEXITCODE"}
Copy-Item resources "$r\target\release\resources" -Recurse
Get-FileHash "$r\target\release\biodownloader-lite.exe" -Algorithm SHA256 | Format-List
Write-Output 'NON-RELEASE NATIVE CANDIDATE BUILT; NO INSTALLER; NO GUI LAUNCHED'
