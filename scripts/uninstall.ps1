$ErrorActionPreference = 'Stop'

$PluginDir = Join-Path $env:USERPROFILE '.gemini\config\plugins\agy-ctx-ring'
$AgyDataDir = if ($env:ANTIGRAVITY_APP_DATA_DIR) { $env:ANTIGRAVITY_APP_DATA_DIR } else { Join-Path $env:USERPROFILE '.gemini\antigravity' }
$StatusDir = Join-Path $AgyDataDir 'plugin_data\agy-ctx-ring'
$DesktopShortcut = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Antigravity (HUD).lnk'
$StartMenuShortcut = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Antigravity (HUD).lnk'

if (Test-Path $PluginDir) {
  try {
    Remove-Item -Recurse -Force $PluginDir
    Write-Host "==> Removed plugin directory: $PluginDir"
  } catch {
    Write-Host "==> WARNING: Could not remove $PluginDir because a sidecar process is still using it." -ForegroundColor Yellow
    Write-Host "    Disable 'agy-ctx-ring' in Customizations -> Plugins or quit Antigravity, then re-run uninstall.ps1."
  }
} else {
  Write-Host "==> Plugin directory not found: $PluginDir"
}

foreach ($sc in @($DesktopShortcut, $StartMenuShortcut)) {
  if (Test-Path $sc) {
    Remove-Item -Force $sc -ErrorAction SilentlyContinue
    Write-Host "==> Removed shortcut: $sc"
  }
}

if (Test-Path $StatusDir) {
  Remove-Item -Recurse -Force $StatusDir -ErrorAction SilentlyContinue
  Write-Host "==> Removed runtime status dir: $StatusDir"
}

Write-Host ""
Write-Host "Uninstall complete. Antigravity.exe and ~/.gemini/config/config.json were not modified."
