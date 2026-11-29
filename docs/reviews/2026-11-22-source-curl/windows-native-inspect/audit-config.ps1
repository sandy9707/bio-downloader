$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
$tool='C:\Users\we\.rustup\toolchains\stable-x86_64-pc-windows-msvc\bin'
foreach($name in @('cargo.exe','rustc.exe','rustdoc.exe')){Get-Item "$tool\$name" | Select-Object FullName,Length,LinkType,Target | ConvertTo-Json;Get-FileHash "$tool\$name" | Format-List}
foreach($base in @('C:\','C:\Users','C:\Users\we','C:\Users\we\AppData','C:\Users\we\AppData\Local','C:\Users\we\AppData\Local\Temp','C:\Users\we\.cargo')) {foreach($suffix in @('.cargo\config','.cargo\config.toml','config','config.toml')){$p=Join-Path $base $suffix;if(Test-Path -LiteralPath $p -PathType Leaf){Write-Output "CONFIG $p";Select-String -LiteralPath $p -Pattern 'rustc','wrapper','rustup','runner','alias' | ForEach-Object {"$($_.LineNumber):$($_.Line)"}}}}
exit 0
