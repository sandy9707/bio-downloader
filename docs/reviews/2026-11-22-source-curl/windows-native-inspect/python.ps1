$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
foreach($p in @('HKCU:\Software\Python\PythonCore','HKLM:\Software\Python\PythonCore','C:\Users\we\AppData\Local\Python','C:\Users\we\AppData\Local\Programs\Python')) {if(Test-Path $p){Get-ChildItem $p -Recurse | Select-Object -First 25 | ForEach-Object {$_.Name}}}
Get-ChildItem C:\Users\we\.rustup\toolchains | ForEach-Object {$_.FullName}
Get-Volume -DriveLetter C | Select-Object SizeRemaining,Size | ConvertTo-Json
exit 0
