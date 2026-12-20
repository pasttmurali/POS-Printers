# Builds dist\PrintShopPOS-Setup-<version>.exe. Only the files listed here go in, so this shop's data can never be included.
# -Test builds without a support number, for trying the installer only.
param([switch]$Test)
$ErrorActionPreference = 'Stop'
$project = Split-Path $PSScriptRoot
$dist = Join-Path $project 'dist'
$number = (Get-Content "$project\seller.json" -Raw | ConvertFrom-Json).whatsapp
if (-not $Test -and $number -notmatch '^[1-9]\d{9,14}$') {
  throw 'Put your WhatsApp number in seller.json first: digits only with country code, for example 94771234567.'
}
$version = (Get-Content "$project\package.json" -Raw | ConvertFrom-Json).version
$work = Join-Path $env:TEMP "pos-build-$([guid]::NewGuid().ToString('N'))"
$stage = Join-Path $work 'app'
New-Item -ItemType Directory -Force $dist, "$stage\public\zxing" | Out-Null

Copy-Item "$project\server.js", "$project\db.js", "$project\license.js", "$project\license-public.pem", "$project\seller.json", "$project\package.json" $stage
foreach ($f in 'index.html', 'app.js', 'pricing.js', 'style.css', 'zxing\reader.js', 'zxing\reader.wasm', 'zxing\LICENSE.txt') { Copy-Item "$project\public\$f" "$stage\public\$f" }
Copy-Item "$PSScriptRoot\start.ps1", "$PSScriptRoot\uninstall.ps1" $stage
$node = (Get-Command node).Source
Copy-Item $node "$stage\node.exe"
# Node.js may be given to others as long as its licence goes with it.
$nodeVersion = & $node --version
$licence = Join-Path $PSScriptRoot "node-LICENSE-$nodeVersion.txt"
if (-not (Test-Path $licence)) {
  Invoke-WebRequest -UseBasicParsing "https://raw.githubusercontent.com/nodejs/node/$nodeVersion/LICENSE" -OutFile $licence
}
Copy-Item $licence "$stage\node-LICENSE.txt"

Compress-Archive "$stage\*" "$work\app.zip"
Copy-Item "$PSScriptRoot\install.ps1" $work
$exe = Join-Path $dist "PrintShopPOS-Setup-$version$(if ($Test) { '-TEST' }).exe"
$sed = @"
[Version]
Class=IEXPRESS
SEDVersion=3
[Options]
PackagePurpose=InstallApp
ShowInstallProgramWindow=0
HideExtractAnimation=0
UseLongFileName=1
InsideCompressed=0
CAB_FixedSize=0
CAB_ResvCodeSigning=0
RebootMode=N
InstallPrompt=
DisplayLicense=
FinishMessage=
TargetName=$exe
FriendlyName=Print Shop POS $version
AppLaunched=powershell.exe -NoProfile -ExecutionPolicy Bypass -File install.ps1
PostInstallCmd=<None>
AdminQuietInstCmd=
UserQuietInstCmd=
SourceFiles=SourceFiles
[Strings]
FILE0="app.zip"
FILE1="install.ps1"
[SourceFiles]
SourceFiles0=$work\
[SourceFiles0]
%FILE0%=
%FILE1%=
"@
Set-Content "$work\setup.sed" $sed -Encoding ASCII
$started = Get-Date
Start-Process "$env:SystemRoot\System32\iexpress.exe" -ArgumentList '/N', '/Q', "$work\setup.sed" -Wait
if (-not (Test-Path $exe) -or (Get-Item $exe).LastWriteTime -lt $started) { throw 'IExpress did not create the setup file.' }
Write-Host "Created $exe ($([math]::Round((Get-Item $exe).Length / 1MB)) MB)"
Write-Host "Build files: $work"
