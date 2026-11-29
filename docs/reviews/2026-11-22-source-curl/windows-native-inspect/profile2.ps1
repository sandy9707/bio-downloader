$ErrorActionPreference='Stop';$r='C:\Users\we\AppData\Local\Temp\biodl-native-20261123-0738-a41d8f'
Get-ChildItem "$r\profile" -File | Select-Object Name,Length | ConvertTo-Json
Get-Process -Id 29092 | Select-Object Id,SessionId,MainWindowTitle,MainWindowHandle,Path | ConvertTo-Json
exit 0
