$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
$r='C:\Users\we\AppData\Local\Temp\biodl-native-20261123-0738-a41d8f'
Get-CimInstance Win32_Process | Where-Object {$_.Name -match 'biodownloader-lite|powershell|msedgewebview2|runtime' -and ($_.CommandLine -like "*$r*" -or $_.Name -eq 'biodownloader-lite.exe')} | Select-Object ProcessId,ParentProcessId,SessionId,ExecutablePath,CommandLine | ConvertTo-Json -Depth 3
Get-ChildItem $r -File | Select-Object Name,Length | ConvertTo-Json
Get-NetTCPConnection -LocalPort 42958 -ErrorAction SilentlyContinue | Select-Object State,OwningProcess | ConvertTo-Json
exit 0
