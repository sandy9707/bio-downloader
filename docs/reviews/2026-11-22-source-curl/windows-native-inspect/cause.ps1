$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
$r='C:\Users\we\AppData\Local\Temp\biodl-native-20261122-2058-6c7a9e'
$paths=@('C:\rust-toolchain','C:\rust-toolchain.toml','C:\Users\rust-toolchain','C:\Users\rust-toolchain.toml','C:\Users\we\rust-toolchain','C:\Users\we\rust-toolchain.toml','C:\Users\we\AppData\rust-toolchain','C:\Users\we\AppData\rust-toolchain.toml','C:\Users\we\AppData\Local\rust-toolchain','C:\Users\we\AppData\Local\rust-toolchain.toml','C:\Users\we\AppData\Local\Temp\rust-toolchain','C:\Users\we\AppData\Local\Temp\rust-toolchain.toml')
foreach($p in $paths){if(Test-Path -LiteralPath $p){Write-Output "FOUND $p"; Copy-Item -LiteralPath $p -Destination "$r\cause-$([IO.Path]::GetFileName($p))"}}
Get-ChildItem "$r\source" -Recurse -File -Filter 'rust-toolchain*' | ForEach-Object {$_.FullName}
Get-Item 'C:\Users\we\.rustup\toolchains\stable-x86_64-pc-windows-msvc\bin\rustc.exe','C:\Users\we\.cargo\bin\rustc.exe' | Select-Object FullName,Length,LinkType,Target | ConvertTo-Json
Get-FileHash 'C:\Users\we\.rustup\toolchains\stable-x86_64-pc-windows-msvc\bin\rustc.exe','C:\Users\we\.cargo\bin\rustc.exe' | Format-List
Get-CimInstance Win32_Process | Where-Object {$_.Name -match 'cargo|rustc|rustup|link.exe'} | Select-Object ProcessId,Name | ConvertTo-Json
exit 0
