$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
& 'C:\Program Files (x86)\Microsoft Visual Studio\Installer\vswhere.exe' -all -products '*' -format json
& C:\Users\we\.cargo\bin\rustup.exe show
Get-ChildItem 'C:\Users\we\BioLiteQA-Tauri\prepare022\desktop-tauri' | ForEach-Object {$_.FullName}
Get-ChildItem 'C:\Users\we\BioLiteQA-Tauri\runtime020\bin' -Recurse -File | ForEach-Object {$_.FullName}
Get-ChildItem 'C:\Users\we\AppData\Local\Programs' -Directory | ForEach-Object {$_.FullName}
Get-ChildItem 'C:\Program Files' -Directory | Where-Object {$_.Name -match 'Python|Visual|LLVM'} | ForEach-Object {$_.FullName}
& C:\Users\we\nodejs\node.exe -e "console.log(require.resolve('playwright',{paths:['C:/Users/we/BioLiteQA-Tauri']}))"
exit $LASTEXITCODE
