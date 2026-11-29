$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
$r='C:\Users\we\AppData\Local\Temp\biodl-native-20261122-2058-6c7a9e'
Get-CimInstance Win32_Process | Where-Object {$_.Name -match 'cargo|rustc|rustup|link.exe' -or ($_.CommandLine -like "*$r*" -and $_.Name -notmatch 'powershell')} | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Depth 3
Get-Item "$r\target\release\biodownloader-lite.exe" -ErrorAction SilentlyContinue | Select-Object Length,LastWriteTimeUtc | ConvertTo-Json
exit 0
