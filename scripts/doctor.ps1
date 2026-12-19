param(
  [switch]$Fix,
  [int]$Port = 0
)

$ErrorActionPreference = 'Continue'

$PluginDir = Join-Path $env:USERPROFILE '.gemini\config\plugins\agy-ctx-ring'
$AgyDataDir = if ($env:ANTIGRAVITY_APP_DATA_DIR) { $env:ANTIGRAVITY_APP_DATA_DIR } else { Join-Path $env:USERPROFILE '.gemini\antigravity' }
$StatusFile = Join-Path $AgyDataDir 'plugin_data\agy-ctx-ring\status.json'

function Write-Check {
  param([string]$Level, [string]$Title, [string]$Detail)
  $color = switch ($Level) {
    'PASS' { 'Green' }
    'WARN' { 'Yellow' }
    'FAIL' { 'Red' }
    default { 'Cyan' }
  }
  Write-Host ("[{0}] {1}" -f $Level, $Title) -ForegroundColor $color
  if ($Detail) {
    Write-Host ("       {0}" -f $Detail)
  }
}

function Invoke-LoopbackGet {
  param([int]$TargetPort, [string]$Path = '/json/list', [int]$TimeoutMs = 2000)
  foreach ($hostAddr in @('127.0.0.1', '[::1]')) {
    $uri = "http://${hostAddr}:${TargetPort}${Path}"
    try {
      $req = [System.Net.HttpWebRequest]::Create($uri)
      $req.Method = 'GET'
      $req.Timeout = $TimeoutMs
      $req.ReadWriteTimeout = $TimeoutMs
      $req.Proxy = $null
      $resp = $req.GetResponse()
      try {
        $stream = $resp.GetResponseStream()
        $reader = New-Object System.IO.StreamReader($stream)
        $text = $reader.ReadToEnd()
        return @{ Ok = $true; Host = $hostAddr; Text = $text }
      } finally {
        $resp.Close()
      }
    } catch {}
  }
  return @{ Ok = $false; Host = ''; Text = '' }
}

function Get-DevToolsPortCandidates {
  $list = New-Object System.Collections.Generic.List[string]
  if ($env:AGY_CTX_RING_DEVTOOLS_PORT_FILE) { $list.Add($env:AGY_CTX_RING_DEVTOOLS_PORT_FILE) }

  $bases = @($env:APPDATA, $env:LOCALAPPDATA) | Where-Object { $_ -and (Test-Path $_) }
  foreach ($b in $bases) {
    $list.Add((Join-Path $b 'Antigravity\DevToolsActivePort'))
    $list.Add((Join-Path $b 'Antigravity\User Data\DevToolsActivePort'))
    $list.Add((Join-Path $b 'Google\Antigravity\DevToolsActivePort'))
    $list.Add((Join-Path $b 'Google\Antigravity\User Data\DevToolsActivePort'))
    Get-ChildItem -Path $b -Directory -Filter 'Antigravity*' -ErrorAction SilentlyContinue | ForEach-Object {
      $list.Add((Join-Path $_.FullName 'DevToolsActivePort'))
      $list.Add((Join-Path $_.FullName 'User Data\DevToolsActivePort'))
    }
  }
  $list.Add((Join-Path $AgyDataDir 'DevToolsActivePort'))

  $seen = @{}
  $out = @()
  foreach ($p in $list) {
    $k = $p.ToLowerInvariant()
    if (-not $seen.ContainsKey($k)) {
      $seen[$k] = $true
      $out += $p
    }
  }
  return $out
}

function Find-AntigravityExeForFix {
  try {
    $proc = Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue |
      Where-Object { $_.Path -and (Test-Path $_.Path) } |
      Select-Object -First 1
    if ($proc -and $proc.Path) { return $proc.Path }
  } catch {}
  foreach ($lnk in @(
    (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Antigravity (HUD).lnk'),
    (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Antigravity (HUD).lnk')
  )) {
    if (Test-Path $lnk) {
      try {
        $wsh = New-Object -ComObject WScript.Shell
        $tp = $wsh.CreateShortcut($lnk).TargetPath
        if ($tp -and $tp.EndsWith('.exe', [System.StringComparison]::OrdinalIgnoreCase) -and (Test-Path $tp)) {
          return $tp
        }
      } catch {}
    }
  }
  foreach ($cand in @(
    (Join-Path $env:LOCALAPPDATA 'Programs\Antigravity\Antigravity.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\Google\Antigravity\Antigravity.exe'),
    (Join-Path $env:ProgramFiles 'Antigravity\Antigravity.exe'),
    (Join-Path $env:ProgramFiles 'Google\Antigravity\Antigravity.exe')
  )) {
    if ($cand -and (Test-Path $cand)) { return $cand }
  }
  return $null
}

Write-Host "=== agy-ctx-ring Windows 11 Diagnostics ===" -ForegroundColor Cyan
Write-Host ""

# 1. Plugin installation
$PluginJsonPath = Join-Path $PluginDir 'plugin.json'
$MainMjsPath = Join-Path $PluginDir 'sidecars\ctx_ring\main.mjs'
if ((Test-Path $PluginJsonPath) -and (Test-Path $MainMjsPath)) {
  try {
    $meta = Get-Content -Raw -Path $PluginJsonPath | ConvertFrom-Json
    Write-Check 'PASS' "Plugin installed (v$($meta.version))" $PluginDir
  } catch {
    Write-Check 'WARN' 'Plugin files present, failed to parse plugin.json' $PluginJsonPath
  }
} else {
  Write-Check 'FAIL' 'Plugin not installed completely' "Expected: $PluginDir"
}

# 2. Running Antigravity processes & flags
$AgyProcs = @()
$HasDebugFlag = $false
try {
  $AgyProcs = @(Get-CimInstance Win32_Process -Filter "Name='Antigravity.exe'" -ErrorAction SilentlyContinue)
} catch {}

if ($AgyProcs.Count -eq 0) {
  Write-Check 'WARN' 'Antigravity.exe is not currently running' 'Start Antigravity via "Antigravity (HUD)" shortcut.'
} else {
  foreach ($p in $AgyProcs) {
    if ($p.CommandLine -and ($p.CommandLine -match '--remote-debugging-port=\d+')) {
      $HasDebugFlag = $true
    }
  }
  if ($HasDebugFlag) {
    Write-Check 'PASS' "Antigravity.exe running with --remote-debugging-port ($($AgyProcs.Count) processes)"
  } else {
    Write-Check 'FAIL' "Antigravity.exe is running WITHOUT --remote-debugging-port ($($AgyProcs.Count) processes)" `
      'Electron single-instance lock ignores HUD shortcuts while an old instance stays running. Run doctor.ps1 -Fix to restart cleanly.'
  }
}

# 3. Proxy environment check
$ProxyVars = @('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy') |
  Where-Object { [Environment]::GetEnvironmentVariable($_) }
if ($ProxyVars.Count -gt 0) {
  Write-Check 'INFO' ("Proxy env vars detected: " + ($ProxyVars -join ', ')) 'v1.4.0+ uses direct loopback HTTP/WS and bypasses system proxies.'
}

# 4. DevToolsActivePort scan & live CDP probe
$PortCandidates = Get-DevToolsPortCandidates
$FoundPortFiles = @($PortCandidates | Where-Object { Test-Path $_ })
$LiveCdpOk = $false

if ($FoundPortFiles.Count -eq 0) {
  Write-Check 'FAIL' 'No DevToolsActivePort file found in standard Windows directories' `
    ("Checked: " + (($PortCandidates | Select-Object -First 4) -join '; '))
} else {
  foreach ($pf in $FoundPortFiles) {
    $rawFirst = ((Get-Content -Path $pf -TotalCount 1 -ErrorAction SilentlyContinue) -replace '^\uFEFF', '').Trim()
    $parsedPort = 0
    $isInt = [int]::TryParse($rawFirst, [ref]$parsedPort)
    $mtime = (Get-Item $pf).LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss')
    if ($isInt -and $parsedPort -gt 0 -and $parsedPort -le 65535) {
      $probe = Invoke-LoopbackGet -TargetPort $parsedPort -Path '/json/list'
      if ($probe.Ok) {
        $LiveCdpOk = $true
        $pageCount = 0
        $sampleUrls = @()
        try {
          $targets = $probe.Text | ConvertFrom-Json
          $pages = @($targets | Where-Object { $_.type -eq 'page' })
          $pageCount = $pages.Count
          $sampleUrls = @($pages | Select-Object -First 4 | ForEach-Object {
            if ($_.url -like 'data:*') { 'data:...' } else { $_.url }
          })
        } catch {}
        Write-Check 'PASS' "Live CDP endpoint on $($probe.Host):$parsedPort ($pageCount page targets)" `
          "File: $pf (updated $mtime) | URLs: $($sampleUrls -join ', ')"
      } else {
        Write-Check 'WARN' "Stale DevToolsActivePort (port $parsedPort unreachable)" "File: $pf (updated $mtime)"
      }
    } else {
      Write-Check 'WARN' "Unreadable DevToolsActivePort content: '$rawFirst'" "File: $pf"
    }
  }
}

# 5. Sidecar runtime status.json
if (Test-Path $StatusFile) {
  try {
    $st = Get-Content -Raw -Path $StatusFile | ConvertFrom-Json
    $level = if ($st.connected -and $st.mountedCount -gt 0) { 'PASS' } elseif ($st.connected) { 'WARN' } else { 'FAIL' }
    Write-Check $level "Sidecar status (v$($st.version), PID $($st.pid), connected=$($st.connected), mounted=$($st.mountedCount))" `
      "updatedAt=$($st.updatedAt) | port=$($st.port) | lastError=$($st.lastError)"
    if ($st.seenTargetUrls -and $st.seenTargetUrls.Count -gt 0) {
      Write-Host ("       seenTargetUrls: " + ($st.seenTargetUrls -join ', '))
    }
  } catch {
    Write-Check 'WARN' 'Found status.json but failed to parse it' $StatusFile
  }
} else {
  Write-Check 'FAIL' 'Sidecar status.json not found' `
    "Confirm 'agy-ctx-ring' is enabled under Customizations -> Plugins (expected: $StatusFile)."
}

# 6. Local telemetry DB & daemon discovery
$ConvDir = Join-Path $AgyDataDir 'conversations'
$DaemonDir = Join-Path $AgyDataDir 'daemon'
$DbCount = if (Test-Path $ConvDir) { @(Get-ChildItem -Path $ConvDir -Filter '*.db' -ErrorAction SilentlyContinue).Count } else { 0 }
$DaemonCount = if (Test-Path $DaemonDir) { @(Get-ChildItem -Path $DaemonDir -Filter '*.json' -ErrorAction SilentlyContinue).Count } else { 0 }
Write-Check 'INFO' "Telemetry data: $DbCount conversation DBs, $DaemonCount daemon files" $AgyDataDir

# Optional -Fix: cleanly restart Antigravity with --remote-debugging-port
if ($Fix) {
  Write-Host ""
  $exe = Find-AntigravityExeForFix
  if (-not $exe) {
    Write-Check 'FAIL' 'Cannot auto-relaunch: Antigravity.exe not found' 'Re-run install.ps1 or launch Antigravity manually with --remote-debugging-port=0'
    exit 1
  }
  Write-Host "==> Cleanly restarting Antigravity with --remote-debugging-port=$Port ..." -ForegroundColor Cyan
  if ($AgyProcs.Count -gt 0) {
    Stop-Process -Name 'Antigravity' -Force -ErrorAction SilentlyContinue
    for ($i = 0; $i -lt 12; $i++) {
      if (-not (Get-Process -Name 'Antigravity' -ErrorAction SilentlyContinue)) { break }
      Start-Sleep -Milliseconds 500
    }
  }
  Start-Process -FilePath $exe -ArgumentList "--remote-debugging-port=$Port"
  Write-Host "==> Waiting 4 seconds for Antigravity to initialize CDP..."
  Start-Sleep -Seconds 4
  $afterFiles = @(Get-DevToolsPortCandidates | Where-Object { Test-Path $_ })
  $fixedLive = $false
  foreach ($pf in $afterFiles) {
    $rawFirst = ((Get-Content -Path $pf -TotalCount 1 -ErrorAction SilentlyContinue) -replace '^\uFEFF', '').Trim()
    $pnum = 0
    if ([int]::TryParse($rawFirst, [ref]$pnum) -and $pnum -gt 0) {
      $probe = Invoke-LoopbackGet -TargetPort $pnum -Path '/json/list'
      if ($probe.Ok) {
        $fixedLive = $true
        Write-Check 'PASS' "Antigravity relaunched with live CDP on $($probe.Host):$pnum" $pf
        break
      }
    }
  }
  if (-not $fixedLive) {
    Write-Check 'WARN' 'Antigravity relaunched, but DevToolsActivePort is not live yet' 'Wait a few seconds and re-run doctor.ps1.'
  }
}
