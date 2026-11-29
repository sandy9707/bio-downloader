$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
$r='C:\Users\we\AppData\Local\Temp\biodl-native-20261122-2058-6c7a9e'
Expand-Archive -LiteralPath "$r\source.zip" -DestinationPath "$r\source"
foreach($f in @('main.js','renderer.js','index.html')) {Get-FileHash "$r\source\$f" -Algorithm SHA256 | Format-List}
