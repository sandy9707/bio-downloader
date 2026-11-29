$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
Get-ChildItem C:\ -Directory | ForEach-Object {$_.FullName}
Get-ChildItem 'C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Tools\MSVC' -Directory | ForEach-Object {$_.FullName}
Get-ChildItem 'C:\Users\we\BioLiteQA-Tauri\node_modules' -Directory | ForEach-Object {$_.Name}
Get-ChildItem 'C:\Users\we\AppData\Local\Microsoft\WindowsApps' -Filter '*Python*' | ForEach-Object {$_.FullName}
Get-ChildItem 'C:\Users\we\.cargo\registry' | ForEach-Object {$_.FullName}
Get-CimInstance Win32_Process | Where-Object {$_.Name -eq 'node.exe'} | ForEach-Object {"NODE $($_.ProcessId) $($_.CommandLine)"}
exit 0
