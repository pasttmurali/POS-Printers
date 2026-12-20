# Removes the program. Bills and backups in the data folder are kept.
$app = $PSScriptRoot
$root = Split-Path $app
Add-Type -AssemblyName System.Windows.Forms
$answer = [System.Windows.Forms.MessageBox]::Show("Remove Print Shop POS?`n`nBills, customers and backups stay in:`n$root\data", 'Print Shop POS', 'YesNo')
if ($answer -ne 'Yes' -or -not (Test-Path "$app\server.js")) { exit }
Set-Location $env:TEMP
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.ExecutablePath -eq "$app\node.exe" } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Start-Sleep -Seconds 1
Remove-Item (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Print Shop POS.lnk') -ErrorAction SilentlyContinue
Remove-Item (Join-Path ([Environment]::GetFolderPath('Programs')) 'Print Shop POS.lnk') -ErrorAction SilentlyContinue
Remove-Item 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\PrintShopPOS' -ErrorAction SilentlyContinue
Remove-Item "$root\app-old" -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item $app -Recurse -Force
[void][System.Windows.Forms.MessageBox]::Show("Print Shop POS was removed.", 'Print Shop POS')
