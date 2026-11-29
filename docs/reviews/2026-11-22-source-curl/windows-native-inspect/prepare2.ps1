$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
$r='C:\Users\we\AppData\Local\Temp\biodl-native-20261123-0738-a41d8f'
Get-Date -Format o;hostname;whoami
Get-Process explorer,BioDownloader,node -ErrorAction SilentlyContinue | Select-Object Id,ProcessName,SessionId,Path | ConvertTo-Json
if(Test-Path -LiteralPath $r){throw 'Unique root already exists'}
New-Item -ItemType Directory -Path $r | Out-Null
foreach($d in @('tmp','cargo-home','rustup-home','target','profile','webview','toolchain')){New-Item -ItemType Directory -Path "$r\$d" | Out-Null}
Copy-Item 'C:\Users\we\.cargo\registry' "$r\cargo-home\registry" -Recurse
Copy-Item 'C:\Users\we\.rustup\toolchains\stable-x86_64-pc-windows-msvc\*' "$r\toolchain" -Recurse
Write-Output 'ISOLATED_TOOLCHAIN_COPIED'
