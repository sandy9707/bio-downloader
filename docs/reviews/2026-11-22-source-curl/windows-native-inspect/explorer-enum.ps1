$ErrorActionPreference='Stop'
$r='C:\Users\we\AppData\Local\Temp\biodl-native-20261123-0738-a41d8f'
$current=[Security.Principal.WindowsIdentity]::GetCurrent().Name
$ep=@(Get-CimInstance Win32_Process -Filter "Name='explorer.exe'" | Where-Object {$_.SessionId -eq 1})
if($ep.Count -ne 1){throw 'Ambiguous Explorer'}
$o=Invoke-CimMethod $ep[0] -MethodName GetOwner
if("$($o.Domain)\$($o.User)" -ine $current -or $current -ine 'they\we'){throw 'Wrong desktop owner'}
$shell=New-Object -ComObject Shell.Application
$windows=$shell.Windows()
Write-Output "shellWindows=$($windows.Count)"
$desktop=$windows.FindWindowSW(0,0,8,[ref]0,1)
if(!$desktop){throw 'Existing Explorer desktop COM unavailable'}
$desktop.Document.Application.ShellExecute('C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe',"-NoProfile -ExecutionPolicy Bypass -File `"$r\desktop-enum.ps1`"",$r,'open',0)
Write-Output 'Existing same-user desktop ShellExecute dispatched'
