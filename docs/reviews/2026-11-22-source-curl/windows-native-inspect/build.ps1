$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
$r='C:\Users\we\AppData\Local\Temp\biodl-native-20261122-2058-6c7a9e'; $q='C:\Users\we\BioLiteQA-Tauri'
if((Resolve-Path $r).Path -ne $r){throw 'QA root mismatch'}
$env:TEMP="$r\tmp"; $env:TMP=$env:TEMP; $env:PYTHONUTF8='1'
$env:CARGO_HOME="$r\cargo-home"; $env:CARGO_TARGET_DIR="$r\target"; $env:CARGO_NET_OFFLINE='true'; $env:RUSTUP_HOME='C:\Users\we\.rustup'; $env:Path='C:\Users\we\.cargo\bin;'+$env:Path
Set-Location "$r\source\desktop-tauri"
& 'C:\Users\we\AppData\Local\Python\pythoncore-3.14-64\python.exe' scripts/stage.py --platform win32 --runtime 'C:\Users\we\nodejs\node.exe' --modules "$q\runtime020\app\node_modules" --engines "$q\runtime020\app\src\bin\win32"
if($LASTEXITCODE){throw 'stage failed'}
$eng="$r\source\desktop-tauri\src-tauri\resources\app\src\bin\win32"
New-Item -ItemType Directory -Force -Path 'src-tauri/resources/bin/win32' | Out-Null
foreach($pattern in @('axel.exe','msys-*.dll')) {Copy-Item "$q\runtime020\bin\win32\$pattern" $eng; Copy-Item "$q\runtime020\bin\win32\$pattern" 'src-tauri/resources/bin/win32'}
$env:OPENSSL_MODULES=$eng
foreach($exe in @('aria2c.exe','axel.exe')) {& "$eng\$exe" --version; if($LASTEXITCODE){throw "$exe failed"}}
Set-Location src-tauri
& 'C:\Users\we\.rustup\toolchains\stable-x86_64-pc-windows-msvc\bin\cargo.exe' build --release --offline --locked
if($LASTEXITCODE){throw "cargo failed $LASTEXITCODE"}
Copy-Item resources "$r\target\release\resources" -Recurse
Get-FileHash "$r\target\release\biodownloader-lite.exe" -Algorithm SHA256 | Format-List
Write-Output 'NON-RELEASE NATIVE CANDIDATE BUILT; NO INSTALLER; NO GUI LAUNCHED'
