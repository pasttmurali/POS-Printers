# Installs the POS, or updates it. Shop data lives in <Root>\data and is never replaced.
# -Root, -Port and -Test exist so the installer can be tried without touching a real installation.
param([string]$Root = (Join-Path $env:LOCALAPPDATA 'PrintShopPOS'), [int]$Port = 4000, [switch]$Test)
$ErrorActionPreference = 'Stop'
$app = Join-Path $Root 'app'
$old = Join-Path $Root 'app-old'
$new = Join-Path $Root 'app-new'
$data = Join-Path $Root 'data'

function Show-Message($text) {
  Write-Host $text
  if (-not $Test) {
    Add-Type -AssemblyName System.Windows.Forms
    [void][System.Windows.Forms.MessageBox]::Show($text, 'Print Shop POS')
  }
}
function Get-Version($folder) { [version](Get-Content (Join-Path $folder 'package.json') -Raw | ConvertFrom-Json).version }
function Stop-Pos {
  # Only the POS's own node.exe, never another program that uses Node.
  $exe = Join-Path $app 'node.exe'
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.ExecutablePath -eq $exe } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
  Start-Sleep -Seconds 1
}
# Windows or a virus scanner can hold files for a moment after the POS stops, so try for up to 30 seconds.
function Invoke-Retry([scriptblock]$Action) {
  for ($try = 1; ; $try++) {
    try { & $Action; return } catch { if ($try -ge 30) { throw } }
    Start-Sleep -Seconds 1
  }
}
function Start-Pos([switch]$Open) {
  $a = "-NoProfile -ExecutionPolicy Bypass -File `"$app\start.ps1`" -Port $Port"
  if (-not $Open) { $a += ' -NoBrowser' }
  $p = Start-Process powershell.exe -ArgumentList $a -WindowStyle Hidden -PassThru
  # Not -Wait: that also waits for the server this starts, which never ends.
  # Reading Handle first makes ExitCode available afterwards.
  [void]$p.Handle
  $p.WaitForExit()
  $p.ExitCode
}

try {
  Write-Host 'Installing Print Shop POS. Please wait...'
  New-Item -ItemType Directory -Force $Root | Out-Null
  if (Test-Path $new) { Remove-Item $new -Recurse -Force }
  Expand-Archive (Join-Path $PSScriptRoot 'app.zip') $new
  $version = Get-Version $new
  $update = Test-Path (Join-Path $app 'package.json')
  if ($update) {
    $current = Get-Version $app
    if ($current -gt $version) {
      Remove-Item $new -Recurse -Force
      Show-Message "This computer already has a newer version ($current). Nothing was changed."
      exit 2
    }
    Stop-Pos
    try {
      if (Test-Path (Join-Path $data 'pos.db')) {
        $copy = Join-Path $data "before-update\$(Get-Date -Format 'yyyy-MM-dd-HHmmss')-v$current"
        New-Item -ItemType Directory -Force $copy | Out-Null
        Invoke-Retry { Copy-Item (Join-Path $data 'pos.db*') $copy }
      }
      Invoke-Retry { if (Test-Path $old) { Remove-Item $old -Recurse -Force } }
      Invoke-Retry { Rename-Item $app 'app-old' }
    } catch {
      # Nothing was replaced yet: start the version that is here again, so the shop can keep working.
      [void](Start-Pos)
      throw "$($_.Exception.Message) The earlier version is still in use and your data is safe. Restart the computer and try again."
    }
  }
  try {
    Invoke-Retry { Rename-Item $new 'app' }
    if ((Start-Pos) -ne 0) { throw 'The new version did not start.' }
  } catch {
    if ($update) {
      # Go back to the version that worked.
      Stop-Pos
      Invoke-Retry { if (Test-Path $app) { Remove-Item $app -Recurse -Force } }
      Invoke-Retry { Rename-Item $old 'app' }
      [void](Start-Pos)
      throw "$($_.Exception.Message) The earlier version was put back and your data is safe."
    }
    throw
  }

  if (-not $Test) {
    $shell = New-Object -ComObject WScript.Shell
    foreach ($folder in [Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs')) {
      $link = $shell.CreateShortcut((Join-Path $folder 'Print Shop POS.lnk'))
      $link.TargetPath = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
      $link.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$app\start.ps1`""
      $link.WorkingDirectory = $app
      $link.WindowStyle = 7
      $link.IconLocation = "$env:SystemRoot\System32\shell32.dll,16"
      $link.Save()
    }
    $key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\PrintShopPOS'
    New-Item $key -Force | Out-Null
    Set-ItemProperty $key DisplayName 'Print Shop POS'
    Set-ItemProperty $key DisplayVersion "$version"
    Set-ItemProperty $key InstallLocation $Root
    Set-ItemProperty $key UninstallString "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$app\uninstall.ps1`""
    Set-ItemProperty $key NoModify 1 -Type DWord
    Set-ItemProperty $key NoRepair 1 -Type DWord
    [void](Start-Pos -Open)
  }
  if ($update) { Show-Message "Updated from version $current to $version. Your bills and customers are unchanged." }
  else { Show-Message "Version $version is installed. Use the 'Print Shop POS' icon on the desktop to open it." }
} catch {
  Show-Message "Installation did not finish.`n`n$($_.Exception.Message)"
  exit 1
}
