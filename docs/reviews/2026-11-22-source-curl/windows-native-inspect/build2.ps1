$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
$r='C:\Users\we\AppData\Local\Temp\biodl-native-20261123-0738-a41d8f';$q='C:\Users\we\BioLiteQA-Tauri';$tool="$r\toolchain\bin"
try {
$env:RUSTUP_HOME="$r\rustup-home";$env:CARGO_HOME="$r\cargo-home";$env:CARGO_TARGET_DIR="$r\target";$env:TEMP="$r\tmp";$env:TMP=$env:TEMP;$env:PYTHONUTF8='1'
$env:RUSTUP_TOOLCHAIN="$r\toolchain";$env:RUSTUP_AUTO_INSTALL='0';$env:CARGO_NET_OFFLINE='true';$env:RUSTC="$tool\rustc.exe";$env:RUSTDOC="$tool\rustdoc.exe"
$env:Path="$tool;"+(($env:Path -split ';' | Where-Object {$_ -notmatch '\.cargo\\bin|\.rustup'}) -join ';')
Remove-Item Env:RUSTC_WRAPPER,Env:RUSTC_WORKSPACE_WRAPPER -ErrorAction SilentlyContinue
if(!(Test-Path "$r\source")){Expand-Archive -LiteralPath "$r\source.zip" -DestinationPath "$r\source"}
Set-Location "$r\source\desktop-tauri"
& 'C:\Users\we\AppData\Local\Python\pythoncore-3.14-64\python.exe' scripts/stage.py --platform win32 --runtime 'C:\Users\we\nodejs\node.exe' --modules "$q\runtime020\app\node_modules" --engines "$q\runtime020\app\src\bin\win32"
if($LASTEXITCODE){throw 'stage failed'}
$eng="$r\source\desktop-tauri\src-tauri\resources\app\src\bin\win32"
New-Item -ItemType Directory -Force -Path 'src-tauri/resources/bin/win32' | Out-Null
foreach($pattern in @('axel.exe','msys-*.dll')){Copy-Item "$q\runtime020\bin\win32\$pattern" $eng;Copy-Item "$q\runtime020\bin\win32\$pattern" 'src-tauri/resources/bin/win32'}
Copy-Item '../icons/icon.ico' 'src-tauri/icons/icon.ico'
$env:OPENSSL_MODULES=$eng
foreach($exe in @('aria2c.exe','axel.exe')){& "$eng\$exe" --version;if($LASTEXITCODE){throw "$exe failed"}}
$env:TAURI_CONFIG='{"plugins":{"updater":{"pubkey":"","endpoints":[]}},"bundle":{"createUpdaterArtifacts":false}}'
Set-Location src-tauri
& $env:RUSTC --version
$ErrorActionPreference='Continue'
& "$tool\cargo.exe" build --release --offline --locked
$code=$LASTEXITCODE
$ErrorActionPreference='Stop'
if($code){throw "cargo failed $code"}
Copy-Item resources "$r\target\release\resources" -Recurse
Get-FileHash "$r\target\release\biodownloader-lite.exe" | Format-List
'0' | Set-Content "$r\build-exit.txt"
Write-Output 'NATIVE_CANDIDATE_SUCCESS_NO_INSTALLER'
} catch { '1' | Set-Content "$r\build-exit.txt"; Write-Error $_; exit 1 }
