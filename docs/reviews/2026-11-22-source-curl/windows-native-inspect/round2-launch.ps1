$ErrorActionPreference='Stop'
$r='C:\Users\we\AppData\Local\Temp\biodl-native-20261123-0738-a41d8f'
$exe="$r\target\release\biodownloader-lite.exe"
if((Resolve-Path $r).Path -ne $r -or !(Test-Path -LiteralPath $exe)){throw 'Candidate path mismatch'}
$env:BIODL_LITE_DATA_DIR="$r\profile"
$env:WEBVIEW2_USER_DATA_FOLDER="$r\webview"
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS='--remote-debugging-port=42958 --remote-debugging-address=127.0.0.1'
$env:TEMP="$r\tmp"; $env:TMP=$env:TEMP
$p=Start-Process -FilePath $exe -WorkingDirectory "$r\target\release" -PassThru
$p.Id | Set-Content -Encoding ASCII "$r\candidate.pid"
