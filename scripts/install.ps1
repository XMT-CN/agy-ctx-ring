param(
  [int]$Port = 0,
  [switch]$Relaunch
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {}

$ZipUrl = 'https://github.com/XMT-CN/agy-ctx-ring/archive/refs/heads/main.zip'
$PluginDir = Join-Path $env:USERPROFILE '.gemini\config\plugins\agy-ctx-ring'

function Copy-TreeInPlace {
  param([string]$Src, [string]$Dst)
  if (-not (Test-Path $Src)) { return }
  New-Item -ItemType Directory -Force -Path $Dst | Out-Null
  $srcRoot = (Resolve-Path $Src).Path.TrimEnd('\', '/')
  Get-ChildItem -Path $Src -Recurse -Force | ForEach-Object {
    $rel = $_.FullName.Substring($srcRoot.Length).TrimStart('\', '/')
    if (-not $rel) { return }
    $target = Join-Path $Dst $rel
    if ($_.PSIsContainer) {
      New-Item -ItemType Directory -Force -Path $target | Out-Null
    } else {
      $parent = Split-Path -Parent $target
      if ($parent) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
      Copy-Item -Force $_.FullName $target
    }
  }
}

function Copy-PluginBundle {
  param([string]$Src, [string]$Dst)
  New-Item -ItemType Directory -Force -Path $Dst | Out-Null
  foreach ($sub in @('assets', 'sidecars', 'scripts')) {
    $subSrc = Join-Path $Src $sub
    if (Test-Path $subSrc) {
      Copy-TreeInPlace -Src $subSrc -Dst (Join-Path $Dst $sub)
    }
  }
  foreach ($file in @('plugin.json', 'README.md', 'README.zh-CN.md', 'LICENSE')) {
    $fileSrc = Join-Path $Src $file
    if (Test-Path $fileSrc) {
      Copy-Item -Force $fileSrc (Join-Path $Dst $file)
    }
  }
}

function Resolve-ExeFromPath {
  param([string]$RawPath)
  if ([string]::IsNullOrWhiteSpace($RawPath)) { return $null }
  $clean = $RawPath.Trim().Trim('"')
  if ($clean -match '^(.+?\.exe)(?:,|\s|$)') {
    $clean = $Matches[1]
  }
  if ($clean -and $clean.EndsWith('.exe', [System.StringComparison]::OrdinalIgnoreCase) -and (Test-Path $clean)) {
    return (Resolve-Path $clean).Path
  }
  if ($clean -and (Test-Path $clean)) {
    $dir = Split-Path -Parent $clean
    for ($depth = 0; $depth -lt 5 -and $dir; $depth++) {
      $candidate = Join-Path $dir 'Antigravity.exe'
      if (Test-Path $candidate) { return (Resolve-Path $candidate).Path }
      $dir = Split-Path -Parent $dir
    }
  }
  return $null
}

function Find-AntigravityExe {
  # 1. Running Antigravity process (most reliable when installed to a custom drive/folder)
  try {
    $proc = Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue |
      Where-Object { $_.Path -and (Test-Path $_.Path) } |
      Select-Object -First 1
    if ($proc -and $proc.Path) { return $proc.Path }
  } catch {}

  # 2. Existing Desktop / Start Menu shortcuts
  try {
    $wsh = New-Object -ComObject WScript.Shell
    $shortcutDirs = @(
      [Environment]::GetFolderPath('Desktop'),
      [Environment]::GetFolderPath('CommonDesktopDirectory'),
      (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'),
      (Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs')
    ) | Where-Object { $_ -and (Test-Path $_) }

    foreach ($sdir in $shortcutDirs) {
      $links = Get-ChildItem -Path $sdir -Filter '*Antigravity*.lnk' -Recurse -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -notlike '*HUD*' }
      foreach ($lnk in $links) {
        try {
          $sc = $wsh.CreateShortcut($lnk.FullName)
          $exe = Resolve-ExeFromPath $sc.TargetPath
          if ($exe) { return $exe }
        } catch {}
      }
    }
  } catch {}

  # 3. Standard installation locations
  $candidates = @()
  if ($env:LOCALAPPDATA) {
    $candidates += (Join-Path $env:LOCALAPPDATA 'Programs\Antigravity\Antigravity.exe')
    $candidates += (Join-Path $env:LOCALAPPDATA 'Programs\Google\Antigravity\Antigravity.exe')
    $candidates += (Join-Path $env:LOCALAPPDATA 'Antigravity\Antigravity.exe')
  }
  if ($env:ProgramFiles) {
    $candidates += (Join-Path $env:ProgramFiles 'Antigravity\Antigravity.exe')
    $candidates += (Join-Path $env:ProgramFiles 'Google\Antigravity\Antigravity.exe')
  }
  if (${env:ProgramFiles(x86)}) {
    $candidates += (Join-Path ${env:ProgramFiles(x86)} 'Antigravity\Antigravity.exe')
    $candidates += (Join-Path ${env:ProgramFiles(x86)} 'Google\Antigravity\Antigravity.exe')
  }
  foreach ($cand in $candidates) {
    if ($cand -and (Test-Path $cand)) { return (Resolve-Path $cand).Path }
  }

  # 4. Windows Registry (Uninstall & App Paths)
  $regRoots = @(
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
  )
  foreach ($root in $regRoots) {
    try {
      $entries = Get-ItemProperty -Path $root -ErrorAction SilentlyContinue |
        Where-Object { $_.DisplayName -like '*Antigravity*' }
      foreach ($e in $entries) {
        $exe = Resolve-ExeFromPath $e.DisplayIcon
        if ($exe) { return $exe }
        if ($e.InstallLocation) {
          $locExe = Join-Path $e.InstallLocation 'Antigravity.exe'
          if (Test-Path $locExe) { return (Resolve-Path $locExe).Path }
        }
      }
    } catch {}
  }

  foreach ($appKey in @(
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\App Paths\Antigravity.exe',
    'HKLM:\Software\Microsoft\Windows\CurrentVersion\App Paths\Antigravity.exe'
  )) {
    try {
      $val = (Get-ItemProperty -Path $appKey -ErrorAction SilentlyContinue).'(default)'
      $exe = Resolve-ExeFromPath $val
      if ($exe) { return $exe }
    } catch {}
  }

  # 5. PATH command (resolve antigravity.cmd wrapper back to Antigravity.exe)
  try {
    $cmd = Get-Command antigravity -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) {
      $exe = Resolve-ExeFromPath $cmd.Source
      if ($exe) { return $exe }
    }
  } catch {}

  return $null
}

function New-HudShortcut {
  param(
    [string]$ShortcutPath,
    [string]$TargetExe,
    [int]$DebugPort
  )
  $parent = Split-Path -Parent $ShortcutPath
  if ($parent) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
  $wsh = New-Object -ComObject WScript.Shell
  $sc = $wsh.CreateShortcut($ShortcutPath)
  $sc.TargetPath = $TargetExe
  $sc.Arguments = "--remote-debugging-port=$DebugPort"
  $sc.WorkingDirectory = Split-Path -Parent $TargetExe
  $sc.IconLocation = "$TargetExe,0"
  $sc.Description = 'Launch Antigravity with agy-ctx-ring HUD support'
  $sc.Save()
}

$LocalRepo = $null
if (-not [string]::IsNullOrEmpty($PSScriptRoot)) {
  $Candidate = Split-Path -Parent $PSScriptRoot
  if ((Test-Path (Join-Path $Candidate 'plugin.json')) -and (Test-Path (Join-Path $Candidate 'sidecars\ctx_ring'))) {
    $LocalRepo = $Candidate
  }
}

New-Item -ItemType Directory -Force -Path (Split-Path -Parent $PluginDir) | Out-Null

if ($LocalRepo -and ($LocalRepo -ne $PluginDir)) {
  Write-Host "==> Installing agy-ctx-ring from local checkout: $LocalRepo"
  Copy-PluginBundle -Src $LocalRepo -Dst $PluginDir
} else {
  $TmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("agy-ctx-ring-" + [System.Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Force -Path $TmpDir | Out-Null
  try {
    $ZipPath = Join-Path $TmpDir 'repo.zip'
    Write-Host "==> Downloading agy-ctx-ring from $ZipUrl"
    Invoke-WebRequest -Uri $ZipUrl -OutFile $ZipPath -UseBasicParsing
    $ExtractDir = Join-Path $TmpDir 'unzipped'
    Expand-Archive -Path $ZipPath -DestinationPath $ExtractDir -Force
    $Root = Get-ChildItem -Path $ExtractDir -Directory | Select-Object -First 1
    if (-not $Root) { throw 'Failed to locate extracted repository root.' }
    Copy-PluginBundle -Src $Root.FullName -Dst $PluginDir
  } finally {
    if (Test-Path $TmpDir) { Remove-Item -Recurse -Force $TmpDir -ErrorAction SilentlyContinue }
  }
}

$AgyExe = Find-AntigravityExe
$DesktopShortcut = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Antigravity (HUD).lnk'
$StartMenuShortcut = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Antigravity (HUD).lnk'

if ($AgyExe) {
  Write-Host "==> Located Antigravity.exe: $AgyExe"
  New-HudShortcut -ShortcutPath $DesktopShortcut -TargetExe $AgyExe -DebugPort $Port
  Write-Host "==> Created Desktop shortcut: $DesktopShortcut"
  try {
    New-HudShortcut -ShortcutPath $StartMenuShortcut -TargetExe $AgyExe -DebugPort $Port
    Write-Host "==> Created Start Menu shortcut: $StartMenuShortcut"
  } catch {}
} else {
  Write-Host "==> WARNING: Antigravity.exe was not found automatically." -ForegroundColor Yellow
  Write-Host "    Launch Antigravity manually with: --remote-debugging-port=$Port"
}

$RunningWithoutDebug = $false
$RunningAny = $false
try {
  $procs = Get-CimInstance Win32_Process -Filter "Name='Antigravity.exe'" -ErrorAction SilentlyContinue
  if ($procs) {
    $RunningAny = $true
    $hasDebug = $false
    foreach ($p in $procs) {
      if ($p.CommandLine -and ($p.CommandLine -match '--remote-debugging-port=\d+')) {
        $hasDebug = $true
      }
    }
    if (-not $hasDebug) {
      $RunningWithoutDebug = $true
    }
  }
} catch {}

if ($Relaunch -and $AgyExe) {
  if ($RunningAny) {
    Write-Host "==> Stopping running Antigravity processes so --remote-debugging-port=$Port takes effect..."
    Stop-Process -Name 'Antigravity' -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
  }
  Write-Host "==> Launching Antigravity with --remote-debugging-port=$Port ..."
  Start-Process -FilePath $AgyExe -ArgumentList "--remote-debugging-port=$Port"
}

Write-Host ""
Write-Host "Installation complete: $PluginDir" -ForegroundColor Green
if ($RunningWithoutDebug -and (-not $Relaunch)) {
  Write-Host ""
  Write-Host "[IMPORTANT] Antigravity is currently running WITHOUT --remote-debugging-port." -ForegroundColor Yellow
  Write-Host "  On Windows 11, double-clicking 'Antigravity (HUD)' while an old instance is still"
  Write-Host "  in the background/system tray will silently ignore --remote-debugging-port=0."
  Write-Host "  Run the command below to restart Antigravity cleanly and verify HUD status:"
  Write-Host "    powershell -ExecutionPolicy Bypass -File `"$PluginDir\scripts\doctor.ps1`" -Fix" -ForegroundColor Cyan
}
Write-Host ""
Write-Host "Next steps:"
Write-Host "  1. Completely quit Antigravity (check system tray / Task Manager for lingering Antigravity.exe)."
Write-Host "  2. Start Antigravity via the 'Antigravity (HUD)' Desktop or Start Menu shortcut."
Write-Host "  3. Confirm 'agy-ctx-ring' is enabled under Customizations -> Plugins."
Write-Host "  4. If the bottom bar still does not appear, run the Windows diagnostic script:"
Write-Host "     powershell -ExecutionPolicy Bypass -File `"$PluginDir\scripts\doctor.ps1`""
