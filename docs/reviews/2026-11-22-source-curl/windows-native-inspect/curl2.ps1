$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
$r='C:\Users\we\AppData\Local\Temp\biodl-native-20261123-0738-a41d8f'
$app="$r\target\release\resources\app"
New-Item -ItemType Directory -Force -Path "$app\tests" | Out-Null
Copy-Item "$r\curl-range-loopback.test.cjs" "$app\tests\curl-range-loopback.test.cjs"
$env:TEMP="$r\tmp";$env:TMP=$env:TEMP
Set-Location $app
$ErrorActionPreference='Continue'
& "$r\target\release\resources\runtime.exe" --test tests/curl-range-loopback.test.cjs
$code=$LASTEXITCODE
$code | Set-Content "$r\curl-exit.txt"
exit $code
