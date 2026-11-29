$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
$r='C:\Users\we\AppData\Local\Temp\biodl-native-20261123-0738-a41d8f'
$resolved=(Resolve-Path -LiteralPath $r).Path
if($resolved -cne $r){throw 'Refuse unexpected path'}
$processes=@(Get-CimInstance Win32_Process | Where-Object {($_.ExecutablePath -like "$r\*" -or $_.CommandLine -like "*$r*") -and $_.ProcessId -ne $PID -and $_.Name -ne 'powershell.exe'})
if($processes.Count){$processes | Select-Object ProcessId,Name,ExecutablePath | ConvertTo-Json;throw 'QA process still active; no deletion'}
$reparse=@(Get-Item -LiteralPath $r;Get-ChildItem -LiteralPath $r -Recurse -Force) | Where-Object {$_.Attributes -band [IO.FileAttributes]::ReparsePoint}
if($reparse){throw 'Reparse item found; refuse recursive deletion'}
Write-Output "Verified exact path $resolved; QA processes=0; reparse=0"
Remove-Item -LiteralPath $r -Recurse -Force
Write-Output "RemainingPath=$(Test-Path -LiteralPath $r)"
Get-Process BioDownloader,node -ErrorAction SilentlyContinue | ForEach-Object {"PRESERVED $($_.Id) $($_.ProcessName) $($_.Path)"}
exit 0
