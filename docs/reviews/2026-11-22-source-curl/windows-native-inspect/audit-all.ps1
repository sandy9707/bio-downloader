$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
Get-ChildItem 'C:\Users\we\.cargo\registry\src' -Recurse -File -Include '*.rs' | Select-String -SimpleMatch -Pattern 'rustup','rust-src' | ForEach-Object {"$($_.Path):$($_.LineNumber):$($_.Line.Trim())"}
Write-Output 'RUSTC_FILE_METADATA'
Get-Item 'C:\Users\we\.rustup\toolchains\stable-x86_64-pc-windows-msvc\bin\rustc.exe' | Select-Object -ExpandProperty VersionInfo | Select-Object OriginalFilename,FileDescription,ProductName,FileVersion | ConvertTo-Json
exit 0
