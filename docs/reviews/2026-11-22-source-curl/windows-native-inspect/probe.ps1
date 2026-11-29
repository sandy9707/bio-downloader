$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
$q='C:\Users\we\BioLiteQA-Tauri'
foreach($d in @("$q\rust020","$q\prepare022","$q\runtime020","$q\runtime020\app\src\bin\win32",'C:\Users\we\.cargo','C:\Program Files (x86)\Microsoft Visual Studio\Installer')) { Write-Output "DIR $d"; if(Test-Path $d){Get-ChildItem $d | ForEach-Object {$_.FullName}} }
Get-Process | Where-Object {$_.ProcessName -like '*biodownloader-lite*'} | ForEach-Object {"LITE $($_.Id) $($_.Path)"}
Get-ScheduledTask | Where-Object {$_.TaskName -like '*bio*'} | ForEach-Object {"TASK $($_.TaskName) $($_.Principal.UserId) $($_.Principal.LogonType) $($_.Actions.Execute) $($_.Actions.Arguments)"}
& 'C:\Program Files (x86)\Microsoft Visual Studio\Installer\vswhere.exe' -latest -property installationPath
exit 0
