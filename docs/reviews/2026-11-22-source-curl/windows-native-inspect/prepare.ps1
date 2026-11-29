$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
$r='C:\Users\we\AppData\Local\Temp\biodl-native-20261122-2058-6c7a9e'
if(Test-Path -LiteralPath $r){throw 'Unique QA directory already exists'}
New-Item -ItemType Directory -Path $r | Out-Null
foreach($d in @('tmp','cargo-home','target','profile','webview')){New-Item -ItemType Directory -Path "$r\$d" | Out-Null}
Copy-Item 'C:\Users\we\.cargo\registry' "$r\cargo-home\registry" -Recurse
Write-Output "CREATED $r; copied Cargo registry only; existing cache unchanged"
& 'C:\Users\we\AppData\Local\Python\pythoncore-3.14-64\python.exe' --version
& 'C:\Users\we\nodejs\node.exe' --version
& 'C:\Users\we\BioLiteQA-Tauri\runtime020\app\src\bin\win32\aria2c.exe' --version
& 'C:\Users\we\BioLiteQA-Tauri\runtime020\bin\win32\axel.exe' --version
exit $LASTEXITCODE
