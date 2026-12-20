# Opens the POS. Starts the server first if it is not running. Used by the desktop shortcut.
param([int]$Port = 4000, [switch]$NoBrowser)
$app = $PSScriptRoot
$data = Join-Path (Split-Path $app) 'data'
$url = "http://localhost:$Port"

function Test-Pos {
  # 127.0.0.1, not localhost: Windows tries IPv6 first for localhost and loses 2 seconds.
  try { return [bool](Invoke-RestMethod "http://127.0.0.1:$Port/api/state" -TimeoutSec 5).settings } catch { return $false }
}

if (-not (Test-Pos)) {
  New-Item -ItemType Directory -Force $data | Out-Null
  $env:POS_DATA = $data
  $env:PORT = $Port
  $server = Start-Process -PassThru -FilePath (Join-Path $app 'node.exe') -ArgumentList 'server.js' -WorkingDirectory $app -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $data 'pos.log') -RedirectStandardError (Join-Path $data 'pos-error.log')
  for ($i = 0; $i -lt 40 -and -not $server.HasExited -and -not (Test-Pos); $i++) { Start-Sleep -Milliseconds 500 }
  if (-not (Test-Pos)) {
    if ($NoBrowser) { exit 1 }
    Add-Type -AssemblyName System.Windows.Forms
    [void][System.Windows.Forms.MessageBox]::Show("The POS could not start. Restart the computer and try again.`n`nDetails are in:`n$data\pos-error.log", 'Print Shop POS')
    exit 1
  }
}
if (-not $NoBrowser) { Start-Process $url }
