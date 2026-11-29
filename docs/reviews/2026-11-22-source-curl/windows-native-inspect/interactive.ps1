$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
whoami /priv
Get-Process -Id $PID | Select-Object Id,SessionId | ConvertTo-Json
Get-CimInstance Win32_Service | Where-Object {$_.Name -eq 'sshd'} | Select-Object Name,StartName,State | ConvertTo-Json
Get-ChildItem 'C:\Users\we\BioLiteQA-Tauri' -File | Where-Object {$_.Name -match 'launch|desktop|session|psexec'} | ForEach-Object {$_.FullName}
exit 0
