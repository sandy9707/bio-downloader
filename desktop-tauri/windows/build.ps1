param(
  [Parameter(Mandatory=$true)][string]$Runtime,
  [Parameter(Mandatory=$true)][string]$Modules,
  [Parameter(Mandatory=$true)][string]$AriaDirectory,
  [Parameter(Mandatory=$true)][string]$AxelDirectory,
  [string]$Tauri = 'tauri.cmd',
  [string]$Python = 'python.exe'
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$Runtime = (Resolve-Path $Runtime).Path
$Modules = (Resolve-Path $Modules).Path
$AriaDirectory = (Resolve-Path $AriaDirectory).Path
$AxelDirectory = (Resolve-Path $AxelDirectory).Path
$cli = (Get-Command $Tauri).Source
$env:PYTHONUTF8 = '1'
Push-Location $root
try {
  & $Python scripts/stage.py --platform win32 --runtime $Runtime --modules $Modules --engines $AriaDirectory
  if ($LASTEXITCODE) { throw 'Windows resource staging failed' }
  $engineDirectory = (Resolve-Path 'src-tauri/resources/app/src/bin/win32').Path
  $axelPayload = New-Item -ItemType Directory -Path 'src-tauri/resources/bin/win32' -Force
  foreach ($name in @('axel.exe','msys-*.dll')) {
    Copy-Item (Join-Path $AxelDirectory $name) $engineDirectory -Force
    Copy-Item (Join-Path $AxelDirectory $name) $axelPayload.FullName -Force
  }
  $env:OPENSSL_MODULES = $engineDirectory
  foreach ($name in @('aria2c.exe','axel.exe')) {
    & (Join-Path $engineDirectory $name) --version
    if ($LASTEXITCODE) { throw "$name failed to start" }
  }
  Copy-Item ../icons/icon.ico src-tauri/icons/icon.ico -Force
  $config = Get-Content -Raw -Encoding UTF8 updater/stable.conf.json | ConvertFrom-Json
  $config.bundle.createUpdaterArtifacts = $false
  $json = $config | ConvertTo-Json -Depth 16
  $tempConfig = Join-Path ([System.IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString() + '.json')
  try {
    [System.IO.File]::WriteAllText($tempConfig, $json, [System.Text.UTF8Encoding]::new($false))
    & $cli build --bundles nsis --config $tempConfig
    if ($LASTEXITCODE) { throw 'Tauri build failed' }
  } finally {
    if (Test-Path -LiteralPath $tempConfig) { Remove-Item -LiteralPath $tempConfig }
  }
} finally { Pop-Location }
